import hashlib
import io
import json
import re
import time
from contextlib import contextmanager
from datetime import timedelta
from decimal import Decimal, InvalidOperation
from urllib.parse import urlsplit
from uuid import uuid4

import frappe
from frappe import defaults
from frappe.model.document import Document
from frappe.utils import cint, get_datetime, now_datetime
from frappe.utils.background_jobs import is_job_enqueued
from frappe.utils.file_manager import check_max_file_size, get_content_hash, get_max_file_size
from PIL import Image, UnidentifiedImageError

from ...capture_search import json_object, object_rows, search_pattern, search_text, variant_search_values
from ...capture_videos import (
	VIDEO_FIELD, _stored_video_files, save_capture_video, store_video_upload, stored_capture_video_groups,
	video_upload_limit, video_upload_progress,
)
from ..fengjing_product_capture_settings.fengjing_product_capture_settings import (
	DEFAULT_WORKBENCH,
	LISTING_PROMPT,
	MAX_PROMPT_LENGTH,
	get_drawing_presets,
	get_product_capture_settings,
	settings_key,
)
from .shopify_taxonomy import CHINESE, category_paths, search_category_ids

DOCTYPE = "Fengjing Product Capture"
MAX_IMAGES = 20
MAX_SKUS = 100
MAX_SKU_DESCRIPTION = 1000
PUSH_BUSY = {"排队中", "推送中"}
PUSH_STALE_AFTER = timedelta(minutes=30)
FOLDER_ROOT = "商品采集图片"
MANUAL_PLATFORM = "manual"
IMAGE_GROUPS = ("main", "detail", "review")
REDRAW_ORIGINALS = "redraw_originals"
REMOVED_IMAGE_PREFIX = "removed_"
PRODUCT_IMAGE_GROUP = re.compile(r"(?:main|detail|review|sku_[0-9a-f]{32})")
IMAGE_SUFFIXES = {"JPEG": "jpg", "PNG": "png", "WEBP": "webp", "GIF": "gif"}
AI_PROMPT_KEYS = {
	"product_quantity": "fengjing_product_capture_ai_quantity_prompt",
	"sku_details": "fengjing_product_capture_ai_prompt",
}
MAX_AI_PROMPT_LENGTH = 12000
AI_INSTRUCTIONS_KEY = "fengjing_product_capture_ai_instructions"
SEO_HANDLE = re.compile(r"[a-z0-9]+(?:-[a-z0-9]+)*")
DRAFT_KEY = re.compile(r"[0-9a-f]{32}")
UNTITLED_DRAFT = "未命名商品"


class FengjingProductCapture(Document):
	def validate(self):
		before = self.get_doc_before_save()
		for field in ("push_scheduled_at", "push_completed_at", "push_schedule_domain", "push_retry_state"):
			if (before and self.has_value_changed(field)) or (not before and self.get(field)):
				frappe.throw("Shopify 推送计划与完成时间由工作台维护。")
		if (before or self.upload_complete) and self.has_value_changed("upload_complete") and not self.flags.capture_upload:
			frappe.throw("上传完成状态由采集接口写入。")
		if before:
			require_editable_capture(before)
			if self.has_value_changed(VIDEO_FIELD) and not self.flags.capture_upload:
				frappe.throw("采集视频由视频上传接口写入。")
			if self.has_value_changed("shopify_state"):
				frappe.throw("Shopify 关联由推送和核验功能更新。")
		if self.seo_handle and (len(self.seo_handle) > 140 or not SEO_HANDLE.fullmatch(self.seo_handle)):
			frappe.throw("URL 名称只可使用小写英文字母、数字及单个连字符。请填写名称，不要填写完整网址。")
		if len(self.seo_title or "") > 70 or len(self.seo_description or "") > 160:
			frappe.throw("SEO 页面标题最多 70 字符，元描述最多 160 字符。")
		if len(self.seo_title_zh or "") > 70 or len(self.seo_description_zh or "") > 160:
			frappe.throw("SEO 中文页面标题最多 70 字符，中文元描述最多 160 字符。")
		if self.is_new() or not self.capture_search_text or any(self.has_value_changed(field) for field in (
			"source_title", "source_title_zh", "source_product_id", "publish_title", "publish_sku",
			"market", "product_category", "sku_rows", "raw_json", "capture_search_text",
		)):
			self.capture_search_text = b2b_capture_search_text(self)

	def on_trash(self):
		if not capture_can_delete(self):
			frappe.throw("只能删除尚未推送到 Shopify、且当前未在推送中的商品。")
		from ..fengjing_capture_redraw_task.fengjing_capture_redraw_task import delete_capture_tasks
		delete_capture_tasks(self.name)


def _text(value, limit):
	return str(value or "").strip()[:limit]


def _amount(value, label):
	if value in (None, ""):
		return None
	try:
		number = Decimal(str(value))
	except InvalidOperation:
		frappe.throw(f"{label}应为数字。")
	if not number.is_finite() or number < 0 or number >= 10**12:
		frappe.throw(f"{label}超出有效范围。")
	return number


def _url(value):
	value = _text(value, 2000)
	try:
		parsed = urlsplit(value)
	except ValueError:
		return ""
	return value if parsed.scheme in {"http", "https"} and parsed.hostname and not parsed.username and not parsed.password else ""


def _folder(parent, label):
	name = f"{parent}/{label}"
	if not frappe.db.exists("File", {"name": name, "is_folder": 1}):
		try:
			frappe.get_doc(doctype="File", file_name=label, folder=parent, is_folder=1).insert(ignore_permissions=True)
		except frappe.DuplicateEntryError:
			if not frappe.db.exists("File", {"name": name, "is_folder": 1}):
				raise
	return name


def _uploaded_images(uploads=None, *, unique=True):
	if uploads is None:
		uploads = frappe.request.files.getlist("images") if frappe.request else []
	if len(uploads) > MAX_IMAGES:
		frappe.throw(f"每次最多上传 {MAX_IMAGES} 张图片。")
	images = []
	seen = set()
	for upload in uploads:
		content = upload.read(get_max_file_size() + 1)
		check_max_file_size(content)
		try:
			with Image.open(io.BytesIO(content)) as image:
				suffix = IMAGE_SUFFIXES.get(image.format)
				image.verify()
		except (UnidentifiedImageError, OSError, SyntaxError, ValueError, Image.DecompressionBombError):
			frappe.throw("有文件无法识别为有效图片。")
		if not suffix:
			frappe.throw("图片支持 JPG、PNG、WebP 和 GIF。")
		digest = get_content_hash(content)
		if not unique or digest not in seen:
			images.append((content, digest, suffix))
			seen.add(digest)
	return images


def _manual_image_uploads(files, groups, upload_groups):
	if upload_groups is None:
		uploads = {group: files.getlist(f"{group}_images") for group in groups}
		if sum(map(len, uploads.values())) > MAX_IMAGES:
			frappe.throw(f"每次最多上传 {MAX_IMAGES} 张图片。")
		return {group: _uploaded_images(items) for group, items in uploads.items()}

	if not isinstance(upload_groups, dict) or upload_groups.keys() - set(groups):
		frappe.throw("图片分组有误，请重新选择。")
	images = _uploaded_images(files.getlist("images"), unique=False)
	uploads = {}
	for group in groups:
		indices = upload_groups.get(group, [])
		if not isinstance(indices, list) or any(type(index) is not int or not 0 <= index < len(images) for index in indices):
			frappe.throw("图片分组有误，请重新选择。")
		uploads[group] = [images[index] for index in dict.fromkeys(indices)]
	return uploads


def _images(name, doctype=DOCTYPE):
	return frappe.get_all("File", filters={
		"attached_to_doctype": doctype, "attached_to_name": name, "is_folder": 0,
		"attached_to_field": ["!=", VIDEO_FIELD],
		"is_private": 1, "file_url": ["like", "/private/files/%"],
	}, fields=["name", "file_name", "file_url", "content_hash"], order_by="creation asc, name asc")


def _insert_image(doc, content, digest, suffix, *, file_name=None):
	return frappe.get_doc(
		doctype="File", file_name=file_name or f"{digest[:16]}.{suffix}", content=content, is_private=1,
		attached_to_doctype=doc.doctype, attached_to_name=doc.name, folder=doc.image_folder,
	).insert(ignore_permissions=True)


def _fixed_sku_fields(key, saved):
	quantity = saved.get("quantity")
	return {
		"sku": _text(saved.get("sku"), 140) or f"FJ-{key[:20].upper()}",
		"country": saved.get("country") or "CN",
		"quantity": "3" if quantity in (None, "") else str(quantity),
	}


def manual_sku_rows(doc):
	if doc.platform != MANUAL_PLATFORM or not doc.sku_rows:
		return None
	return [{**row, **_fixed_sku_fields(row["id"], row)} for row in frappe.parse_json(doc.sku_rows)]


def b2b_capture_search_text(doc):
	source = json_object(doc.raw_json)
	try:
		saved_skus = object_rows(json.loads(doc.sku_rows or "[]"))
	except (TypeError, ValueError):
		saved_skus = []
	manual_codes = (_fixed_sku_fields(row["id"], row)["sku"] for row in saved_skus if isinstance(row.get("id"), str))
	return search_text((
		doc.source_title, doc.source_title_zh, doc.source_product_id, doc.publish_title, doc.publish_sku,
		doc.market, doc.product_category, source.get("title"),
		*variant_search_values(source.get("skus")), *variant_search_values(saved_skus), *manual_codes,
	))


def _sku_rows(rows, doc):
	if not isinstance(rows, list) or len(rows) > MAX_SKUS:
		frappe.throw(f"一个商品最多可保存 {MAX_SKUS} 个 SKU。")
	previous_rows = manual_sku_rows(doc)
	existing = {row["id"]: row for row in previous_rows or []}
	normalized = []
	ids = set()
	codes = set()
	for index, row in enumerate(rows):
		if not isinstance(row, dict):
			frappe.throw("SKU 资料格式有误。")
		key = _text(row.get("id"), 32)
		if not re.fullmatch(r"[0-9a-f]{32}", key) or key in ids:
			frappe.throw("SKU 标识有误，请重新打开商品。")
		ids.add(key)
		saved = existing.get(key, {})
		if previous_rows is None and index == 0:
			saved = {"sku": doc.publish_sku}
		entry = {"id": key, "name": _text(row.get("name"), 140),
			"name_zh": _text(row.get("name_zh", saved.get("name_zh")), 140),
			"natural_language": _text(row.get("natural_language", saved.get("natural_language")), MAX_SKU_DESCRIPTION),
			**_fixed_sku_fields(key, saved)}
		code = entry["sku"]
		if code.casefold() in codes:
			frappe.throw(f"SKU 编号重复：{code}")
		codes.add(code.casefold())
		for field, label in (
			("length", "长度"), ("width", "宽度"), ("height", "高度"), ("weight", "重量"),
			("price", "售价"),
		):
			value = _amount(row.get(field), label)
			entry[field] = format(value, "f") if value is not None else ""
		entry["initial_sku"] = (
			row.get("initial_sku", saved.get("initial_sku")) is True
			and not any(entry[field] for field in ("name", "name_zh", "natural_language", "length", "width", "height", "weight"))
			and not Decimal(entry["price"] or "0")
		)
		normalized.append(entry)
	return normalized


CAPTURE_JSON_LIMIT = 5 * 1024 * 1024
WORKBENCH_LEASE_SECONDS = 1800
WORKBENCH_STATE_SECONDS = 86400
B2B_IMPORTED_EVENT = "fengjing_b2b_capture"


@contextmanager
def _workbench_state(owner):
	key = f"fengjing-capture-workbench:{owner}"
	with frappe.cache.lock(frappe.cache.make_key(key + ":lock"), timeout=15, blocking_timeout=5):
		state = frappe.cache.get_value(key, use_local_cache=False) or {}
		now = time.time()
		busy = state.setdefault("busy", {})
		for group, leases in list(busy.items()):
			remaining = {token: expires for token, expires in leases.items() if expires > now}
			if remaining:
				busy[group] = remaining
			else:
				del busy[group]
		yield state
		frappe.cache.set_value(key, state, expires_in_sec=WORKBENCH_STATE_SECONDS)


def hold_workbench_group(group, token, *, owner=None, release=False):
	if not DRAFT_KEY.fullmatch(str(group or "")) or not DRAFT_KEY.fullmatch(str(token or "")):
		frappe.throw("商品组或任务标识无效。")
	with _workbench_state(owner or frappe.session.user) as state:
		if release:
			leases = state["busy"].get(group, {})
			leases.pop(token, None)
			if not leases:
				state["busy"].pop(group, None)
		else:
			state["busy"].setdefault(group, {})[token] = time.time() + WORKBENCH_LEASE_SECONDS


@frappe.whitelist(methods=["POST"])
def set_capture_workbench_state(group, action, token=None):
	frappe.has_permission(DOCTYPE, "write", throw=True)
	if not DRAFT_KEY.fullmatch(str(group or "")):
		frappe.throw("商品组标识无效。")
	if action == "active":
		with _workbench_state(frappe.session.user) as state:
			state["active"] = group
	elif action in {"busy", "idle"}:
		hold_workbench_group(group, token, release=action == "idle")
	else:
		frappe.throw("不支持的商品组操作。")


def require_idle_workbench_for_shopify():
	owner = frappe.session.user
	with _workbench_state(owner) as state:
		busy = bool(state["busy"])
	if busy or frappe.db.exists("Fengjing Capture Redraw Task", {"owner": owner, "status": ("in", ("queued", "running"))}):
		frappe.throw("B2B 工作台有后台任务正在排队或运行，请处理完后再全部推送到 Shopify。")


@frappe.whitelist(methods=["GET"])
def check_workbench_shopify_batch():
	frappe.has_permission(DOCTYPE, "write", throw=True)
	require_idle_workbench_for_shopify()


def _capture_sku_id(name, index):
	return hashlib.sha256(f"{name}:{index}".encode()).hexdigest()[:32]


def _b2b_price(row, amazon):
	value = row.get("foreignRegularPrice") if amazon else row.get("price")
	value = re.sub(r"^(?:US\$|USD|CNY|RMB|[￥¥$])\s*", "", str(value or "").strip(), flags=re.I)
	if not re.fullmatch(r"(?:\d{1,12}|\d{1,3}(?:,\d{3}){1,3})(?:\.\d{1,4})?", value):
		return ""
	number = Decimal(value.replace(",", ""))
	return format(number, "f") if number < 10**12 else ""


def _capture_image_plan(data, name):
	def urls(values):
		if not isinstance(values, list):
			frappe.throw("商品图片字段必须是列表。")
		return list(dict.fromkeys(url for value in values if (url := _url(value))))

	skus = data.get("skus", [])
	if not isinstance(skus, list) or len(skus) > MAX_SKUS or any(not isinstance(row, dict) for row in skus):
		frappe.throw(f"SKU 资料无效，一个商品最多支持 {MAX_SKUS} 个 SKU。")
	groups = {"main": urls(data.get("mainImages", [])), "detail": urls(data.get("detailImages", []))}
	for index, row in enumerate(skus):
		image_url = _url(row.get("image"))
		if image_url:
			groups[f"sku_{_capture_sku_id(name, index)}"] = [image_url]
	reviews = data.get("reviews")
	if data.get("captureMode") in {"b2b", "ozon"} and isinstance(reviews, list):
		groups["review"] = urls([
			value for row in reviews if isinstance(row, dict) and isinstance(row.get("images"), list)
			for value in row["images"]
		])
	return groups


def _b2b_document(name, *, for_update=False):
	if not re.fullmatch(r"[0-9a-f]{64}", str(name or "")):
		frappe.throw("采集编号有误。")
	doc = frappe.get_doc(DOCTYPE, name, for_update=for_update)
	doc.check_permission("write")
	if doc.owner != frappe.session.user or not doc.raw_json or doc.platform != MANUAL_PLATFORM:
		frappe.throw("只能处理自己上传的商品。", frappe.PermissionError)
	data = frappe.parse_json(doc.raw_json)
	if not isinstance(data, dict) or data.get("captureMode") != "b2b":
		frappe.throw("记录不是 B2B 采集。")
	return doc, data


def _pending_b2b_images(doc, data):
	plan = _capture_image_plan(data, doc.name)
	current = frappe.parse_json(doc.image_groups or "{}")
	attached = {row.name for row in _images(doc.name)} if any(current.values()) else set()
	if (doc.draft_group or not doc.workbench_draft) and _legacy_b2b_images_present(plan, current, attached):
		return []
	return [
		{"group": group, "index": index, "url": url}
		for group, urls in plan.items()
		for index, url in enumerate(urls)
		if index >= len(current.get(group, [])) or current[group][index] not in attached
	]


def _legacy_b2b_images_present(plan, groups, attached):
	def saved(group):
		names = [*groups.get(group, []), *groups.get(REMOVED_IMAGE_PREFIX + group, [])]
		return [name for name in names if name in attached]

	main_files = saved("main")
	# The old finish step removed main images already represented by a SKU image.
	shared_urls = {
		urls[0] for group, urls in plan.items() if group.startswith("sku_") and urls
		if any(name not in main_files for name in saved(group))
	}
	main_count = len(main_files) + len(shared_urls.intersection(plan["main"]))
	return main_count >= len(plan["main"]) and all(
		len(saved(group)) >= len(urls) for group, urls in plan.items() if group != "main"
	)


def _b2b_progress(doc, data):
	complete = bool(doc.upload_complete)
	videos = video_upload_progress(doc, {} if complete else data)
	return {
		"name": doc.name,
		"complete": complete,
		"max_file_size": get_max_file_size(),
		"pending": [] if complete else _pending_b2b_images(doc, data),
		**videos,
	}


@frappe.whitelist(methods=["POST"])
def begin_b2b_capture(capture_id, product):
	frappe.has_permission(DOCTYPE, "create", throw=True)
	if not DRAFT_KEY.fullmatch(str(capture_id or "")):
		frappe.throw("采集任务编号无效。")
	data = frappe.parse_json(product)
	if not isinstance(data, dict) or data.get("captureMode") != "b2b":
		frappe.throw("此接口仅接收 B2B 商品。")
	if data.get("siteKey") not in {"taobao", "tmall", "1688", "pdd", "pddPifa", "amazon"}:
		frappe.throw("不支持这个商品来源。")
	raw = json.dumps(data, ensure_ascii=False, separators=(",", ":"))
	if len(raw.encode()) > CAPTURE_JSON_LIMIT:
		frappe.throw("商品采集 JSON 最大为 5 MB。")
	owner = frappe.session.user
	name = hashlib.sha256(f"b2b:{owner}:{capture_id}".encode()).hexdigest()
	if frappe.db.exists(DOCTYPE, name):
		doc, stored = _b2b_document(name)
		return _b2b_progress(doc, stored)

	plan = _capture_image_plan(data, name)
	amazon = data["siteKey"] == "amazon"
	rows = [
		{
			"id": _capture_sku_id(name, index),
			"natural_language": _text(row.get("name"), MAX_SKU_DESCRIPTION),
			"price": _b2b_price(row, amazon),
		}
		for index, row in enumerate(data.get("skus", []))
	]
	source_price = next((row["price"] for row in rows if row["price"]), "")
	title = _text(data.get("title"), 50000)
	doc = frappe.new_doc(DOCTYPE)
	doc.update({
		"identity_key": name,
		"platform": MANUAL_PLATFORM,
		"market": _text(data.get("siteLabel") or data["siteKey"], 30),
		"source_product_id": _text(data.get("sourceProductId") or capture_id, 100),
		"source_title": _text(title, 140) or UNTITLED_DRAFT,
		"source_url": _url(data.get("url")),
		"source_price": source_price or None,
		"source_currency": "USD" if amazon else "CNY",
		"captured_at": now_datetime(),
		"raw_json": raw,
		"workbench_draft": 1,
		"upload_complete": 0,
		"natural_language": title,
		"image_groups": json.dumps({group: [] for group in plan}),
	})
	doc.sku_rows = json.dumps(_sku_rows(rows, doc), ensure_ascii=False)
	frappe.db.savepoint("b2b_capture_insert")
	try:
		doc.image_folder = _folder(_folder("Home", FOLDER_ROOT), f"B2B-{name[:24]}")
		doc.insert()
	except frappe.DuplicateEntryError:
		frappe.db.rollback(save_point="b2b_capture_insert")
		doc, data = _b2b_document(name, for_update=True)
	else:
		frappe.publish_realtime(B2B_IMPORTED_EVENT, {"name": doc.name}, user=doc.owner, after_commit=True)
	return _b2b_progress(doc, data)


@frappe.whitelist(methods=["POST"])
def upload_b2b_capture_image(name, group, index):
	doc, data = _b2b_document(name, for_update=True)
	index = cint(index, default=-1)
	plan = _capture_image_plan(data, doc.name)
	if group not in plan or not 0 <= index < len(plan[group]):
		frappe.throw("图片分组或位置无效。")
	groups = frappe.parse_json(doc.image_groups or "{}")
	slots = groups.setdefault(group, [])
	attached = {row.name: row for row in _images(doc.name)}
	if index < len(slots) and slots[index] in attached:
		return {"name": slots[index]}
	if doc.upload_complete or index > len(slots):
		frappe.throw("请按顺序上传图片，或重新读取图片进度。")

	files = frappe.request.files.getlist("image")
	if len(files) != 1:
		frappe.throw("请选择一张图片。")
	content, digest, suffix = _uploaded_images(files)[0]
	existing = next((row.name for row in attached.values() if row.content_hash == digest), None)
	file_name = existing or _insert_image(doc, content, digest, suffix).name
	slots[index:index + 1] = [file_name]
	doc.image_groups = json.dumps(groups)
	doc.save()
	return {"name": file_name}


@frappe.whitelist(methods=["POST"])
def upload_b2b_capture_video(name, group, index):
	doc, data = _b2b_document(name, for_update=True)
	return save_capture_video(doc, data, group, index)


def shopify_video_file(doc, *, for_push=False):
	if doc.platform != MANUAL_PLATFORM:
		return None
	groups = frappe.parse_json(doc.get(VIDEO_FIELD) or "{}")
	slot = groups.get("shopify", {})
	if for_push and slot.get("skip_upload"):
		return None
	name = slot.get("0")
	if not name:
		return None
	filters = {"name": name, "attached_to_doctype": DOCTYPE, "attached_to_name": doc.name,
		"attached_to_field": VIDEO_FIELD, "is_private": 1, "is_folder": 0,
		"file_url": ["like", "/private/files/%"]}
	return frappe.db.get_value("File", filters, ["name", "file_name", "file_url", "file_size", "content_hash"], as_dict=True)


@frappe.whitelist(methods=["POST"])
def set_shopify_video(name, modified, remove=0, skip_upload=None):
	doc = frappe.get_doc(DOCTYPE, name, for_update=True)
	doc.check_permission("write")
	if doc.platform != MANUAL_PLATFORM or (doc.workbench_draft and (doc.owner != frappe.session.user or not doc.draft_group)):
		frappe.throw("请选择自己可编辑的 B2B 商品。", frappe.PermissionError)
	require_editable_capture(doc)
	if not modified or get_datetime(modified) != get_datetime(doc.modified):
		frappe.throw("商品已更新，请重新打开后再编辑。", frappe.TimestampMismatchError)
	groups = frappe.parse_json(doc.get(VIDEO_FIELD) or "{}")
	previous = shopify_video_file(doc)
	slot = groups.get("shopify", {})
	if cint(remove):
		groups.pop("shopify", None)
	elif skip_upload is not None:
		if not previous:
			frappe.throw("请先添加独立站视频。")
		slot["skip_upload"] = bool(cint(skip_upload))
	else:
		hashes = {file.name: file.content_hash for file in _stored_video_files(doc)}
		attachment = store_video_upload(doc, "shopify-video", hashes, shopify=True)
		groups["shopify"] = {"0": attachment, "skip_upload": bool(slot.get("skip_upload"))}
	doc.set(VIDEO_FIELD, json.dumps(groups))
	doc.flags.capture_upload = True
	doc.save()
	if previous and all(previous.name not in slots.values() for slots in groups.values()):
		frappe.delete_doc("File", previous.name, ignore_permissions=True, delete_permanently=True)
	video = shopify_video_file(doc)
	return {"modified": doc.modified, "url": video.file_url if video else None,
		"skip_upload": bool(groups.get("shopify", {}).get("skip_upload"))}


@frappe.whitelist(methods=["POST"])
def finish_b2b_capture(name):
	doc, data = _b2b_document(name, for_update=True)
	if doc.upload_complete:
		return {"name": doc.name, "group": doc.draft_group, "complete": True}
	progress = _b2b_progress(doc, data)
	if progress["pending_videos"]:
		frappe.throw("还有视频尚未上传。")
	if progress["pending"]:
		frappe.throw("还有图片尚未上传。")
	doc.upload_complete = 1
	doc.flags.capture_upload = True
	if doc.workbench_draft and not doc.draft_group:
		groups = frappe.parse_json(doc.image_groups or "{}")
		_drop_b2b_sku_main_images(groups, data, doc.name)
		doc.image_groups = json.dumps(groups)
		with _workbench_state(doc.owner) as state:
			group = state.get("active")
			if not group or state["busy"].get(group):
				group = uuid4().hex
			doc.draft_group = state["active"] = group
			doc.save()
	else:
		doc.save()
	frappe.publish_realtime(B2B_IMPORTED_EVENT, {"name": doc.name}, user=doc.owner, after_commit=True)
	return {"name": doc.name, "group": doc.draft_group, "complete": True}


def _drop_b2b_sku_main_images(groups, data, name):
	sku_images = {image for index in range(len(data.get("skus") or []))
		for image in groups.get(f"sku_{_capture_sku_id(name, index)}", [])}
	main = groups.get("main", [])
	groups["main"] = [image for image in main if image not in sku_images]
	return len(main) - len(groups["main"])


def _copy_manual_image(doc, source_name, token, attachments):
	source = frappe.get_doc("File", source_name)
	filename = f"sku-image-{token}.{source.file_name.rsplit('.', 1)[-1]}"
	existing = attachments.get(filename)
	if existing:
		if existing.file_url != source.file_url:
			frappe.throw("SKU 图片副本标识已被使用。")
		return existing.name
	attachment = frappe.copy_doc(source)
	attachment.file_name = filename
	attachment.folder = doc.image_folder
	attachment.flags.copy_from_existing_file = True
	attachment.insert(ignore_permissions=True)
	attachments[filename] = attachment
	return attachment.name


@frappe.whitelist(methods=["POST"])
def save_capture(product):
	"""Accept a product JSON object and repeated binary `images` multipart fields."""
	data = frappe.parse_json(product)
	if not isinstance(data, dict):
		frappe.throw("请传入商品 JSON。")
	platform = _text(data.get("platform"), 50).lower()
	market = _text(data.get("market"), 30).upper()
	product_id = _text(data.get("product_id"), 100)
	title = _text(data.get("title"), 140)
	if not all((platform, market, product_id, title)):
		frappe.throw("平台、站点、商品编号和标题都需要填写。")
	if platform == MANUAL_PLATFORM:
		frappe.throw("请从商品采集工作台新建手工商品。")
	doc_check = "write" if frappe.has_permission(DOCTYPE, "write") else "create"
	if not frappe.has_permission(DOCTYPE, doc_check):
		frappe.throw("无权保存商品采集记录。", frappe.PermissionError)
	raw_json = json.dumps(data, ensure_ascii=False)
	if len(raw_json.encode()) > 1024 * 1024:
		frappe.throw("商品 JSON 最大为 1 MB，图片请按文件上传。")
	identity = hashlib.sha256(json.dumps([platform, market, product_id], ensure_ascii=False).encode()).hexdigest()
	values = {
		"source_title": title, "source_url": _url(data.get("url")),
		"source_price": _amount(data.get("price"), "采集价"),
		"source_currency": _text(data.get("currency"), 12).upper(),
		"captured_at": now_datetime(), "raw_json": raw_json,
	}
	existing = frappe.db.exists(DOCTYPE, identity)
	doc = frappe.get_doc(DOCTYPE, identity, for_update=True) if existing else frappe.new_doc(DOCTYPE)
	doc.check_permission("write" if existing else "create")
	images = _uploaded_images()
	if not existing:
		label = "-".join(re.sub(r"[\\/\x00-\x1f]", "-", value).strip(" .")[:limit]
			for value, limit in ((platform, 18), (market, 10), (product_id, 35)))
		folder = _folder(_folder("Home", FOLDER_ROOT), f"{label}-{identity[:10]}")
		doc.update({
			"identity_key": identity, "platform": platform, "market": market, "source_product_id": product_id,
			"publish_title": title, "publish_description": _text(data.get("description"), 50000),
			"publish_sku": _text(data.get("sku"), 140), "image_folder": folder,
		})
	doc.update(values)
	doc.save()

	prior = {row.content_hash for row in _images(doc.name)}
	for content, digest, suffix in images:
		if digest in prior:
			continue
		_insert_image(doc, content, digest, suffix)
		prior.add(digest)
	return {"name": doc.name, "created": not existing, "image_count": len(prior)}


@frappe.whitelist(methods=["POST"])
def save_manual_product(product):
	data = frappe.parse_json(product)
	if not isinstance(data, dict):
		frappe.throw("商品资料格式有误。")
	title = _text(data.get("title"), 140)
	keep_draft = data.get("keep_draft") is True
	name = _text(data.get("name"), 140)
	group_key = str(data.get("draft_group") or "")
	draft_token = str(data.get("draft_token") or "")
	if keep_draft and not name:
		if not DRAFT_KEY.fullmatch(group_key) or not DRAFT_KEY.fullmatch(draft_token):
			frappe.throw("商品组或草稿标识有误。")
		frappe.has_permission(DOCTYPE, "create", throw=True)
		existing = frappe.db.get_value(DOCTYPE, draft_token, ["owner", "workbench_draft", "draft_group"], as_dict=True)
		if existing:
			if existing.owner != frappe.session.user or not existing.workbench_draft or existing.draft_group != group_key:
				frappe.throw("草稿标识已被使用。", frappe.PermissionError)
			doc = frappe.get_doc(DOCTYPE, draft_token)
			doc.check_permission("read")
			return _saved_manual_product(doc)
	if not title and not keep_draft:
		frappe.throw("请填写商品标题。")

	doc = frappe.get_doc(DOCTYPE, name, for_update=True) if name else frappe.new_doc(DOCTYPE)
	doc.check_permission("write" if name else "create")
	if data.get("shopify_batch") is True and not keep_draft:
		require_idle_workbench_for_shopify()
	was_draft = bool(doc.workbench_draft)
	crop_detail = data.get("crop_detail") is True
	if crop_detail and not (name and was_draft and keep_draft):
		frappe.throw("只能裁切工作台草稿的详情图。")
	if name:
		if doc.platform != MANUAL_PLATFORM:
			frappe.throw("请选择手工新建的商品。")
		require_editable_capture(doc)
		if not data.get("modified") or get_datetime(data["modified"]) != get_datetime(doc.modified):
			frappe.throw("商品已更新，请重新打开后再编辑。", frappe.TimestampMismatchError)
		if (keep_draft and not was_draft) or (was_draft and doc.owner != frappe.session.user):
			frappe.throw("只能更新自己的工作台草稿。", frappe.PermissionError)
		if was_draft and not doc.draft_group:
			frappe.throw("请先在采集插件完成 B2B 商品上传。")

	attached = _images(name) if name else []
	known_names = {row.name for row in attached}
	sku_rows = _sku_rows(data["sku_rows"], doc) if "sku_rows" in data else None
	groups = [*IMAGE_GROUPS, *(f"sku_{row['id']}" for row in sku_rows or [])]
	image_order = data.get("image_order")
	if image_order is not None:
		if not isinstance(image_order, dict):
			frappe.throw("图片顺序有误，请重新选择。")
		groups.extend(group for group in image_order if group.startswith(REMOVED_IMAGE_PREFIX)
			and PRODUCT_IMAGE_GROUP.fullmatch(group.removeprefix(REMOVED_IMAGE_PREFIX)))
		if set(image_order) - set(groups):
			frappe.throw("图片顺序有误，请重新选择。")
	grouped = {}
	uploads = _manual_image_uploads(frappe.request.files, groups, data.get("image_upload_groups"))
	replacements = data.get("image_replacements", {})
	if not isinstance(replacements, dict) or any(
		not PRODUCT_IMAGE_GROUP.fullmatch(group) or group not in uploads or not isinstance(indices, list)
		or any(type(index) is not int or not 0 <= index < len(uploads[group]) for index in indices)
		for group, indices in replacements.items()
	):
		frappe.throw("替换图片的位置有误。")
	original_uploads = _uploaded_images(frappe.request.files.getlist(REDRAW_ORIGINALS), unique=False)
	previous_groups = frappe.parse_json(doc.image_groups or "{}")
	for group in groups:
		retained = data.get(f"{group}_images", [])
		if group == "review" and "review_images" not in data and "review" not in (image_order or {}) and not uploads[group]:
			retained = previous_groups.get(group, [])
		if not isinstance(retained, list) or any(
			not isinstance(file_name, str) or file_name not in known_names for file_name in retained
		):
			frappe.throw("请选择当前商品的图片。")
		grouped[group] = list(dict.fromkeys(retained))
		if group.startswith("sku_") and len(grouped[group]) + len(uploads[group]) > 1:
			frappe.throw("每个 SKU 可以选择一张图片。")

	category = _text(data.get("category"), 140)
	category_id = _text(data.get("category_id"), 140)
	if "category_id" not in data and doc.product_category == category:
		category_id = doc.shopify_category_id
	if category_id and not re.fullmatch(r"gid://shopify/TaxonomyCategory/[a-z0-9-]+", category_id):
		frappe.throw("请重新选择 Shopify 类目。")
	collection_id = _text(data.get("collection_id", doc.shopify_collection_id), 140)
	collection_store = _text(data.get("collection_store", doc.shopify_collection_store), 140)
	if collection_id and (not re.fullmatch(r"gid://shopify/Collection/[0-9]+", collection_id) or not collection_store):
		frappe.throw("请重新选择 Shopify 产品系列。")
	suggestion = frappe.parse_json(data.get("collection_suggestion", doc.shopify_collection_suggestion) or "{}")
	if not isinstance(suggestion, dict):
		frappe.throw("待创建的 Shopify 产品系列无效。")
	suggested_title = _text(suggestion.get("title"), 140)
	suggested_store = _text(suggestion.get("store"), 140)
	if sku_rows is None:
		price = _amount(data.get("price"), "Shopify 售价")
		if not doc.sku_rows:
			doc.publish_sku = _text(data.get("sku"), 140)
			doc.publish_price = format(price, "f") if price is not None else None
	else:
		for row in sku_rows:
			group = f"sku_{row['id']}"
			if grouped[group] or uploads[group]:
				row["initial_sku"] = False
		doc.sku_rows = json.dumps(sku_rows, ensure_ascii=False)
		first = next(iter(sku_rows), {})
		doc.publish_sku = first.get("sku")
		doc.publish_price = first.get("price") or None
	english = _text(data.get("description_en"), 50000)
	if not name:
		identity = draft_token if keep_draft else uuid4().hex
		doc.update({
			"identity_key": identity, "platform": MANUAL_PLATFORM, "market": "自建",
			"source_product_id": identity, "captured_at": now_datetime(),
			"image_folder": _folder(_folder("Home", FOLDER_ROOT), f"手工-{identity}"),
		})
	doc.update({
		"source_title": title or UNTITLED_DRAFT, "product_category": category,
		"source_title_zh": _text(data.get("title_zh", doc.source_title_zh), 140),
		"shopify_category_id": category_id,
		"shopify_collection_id": collection_id,
		"shopify_collection_store": collection_store,
		"shopify_collection_title": _text(data.get("collection_title", doc.shopify_collection_title), 140) if collection_store else "",
		"shopify_collection_suggestion": json.dumps({"store": suggested_store, "title": suggested_title}, ensure_ascii=False)
			if suggested_store and suggested_title else None,
		"collection_title_zh": _text(data.get("collection_title_zh", doc.collection_title_zh), 140),
		"description_zh": _text(data.get("description_zh"), 50000), "description_en": english,
		"natural_language": _text(data.get("natural_language", doc.natural_language), 50000),
		"publish_title": title, "publish_description": english,
		"seo_title": str(data.get("seo_title", doc.seo_title) or "").strip(),
		"seo_title_zh": str(data.get("seo_title_zh", doc.seo_title_zh) or "").strip(),
		"seo_description": str(data.get("seo_description", doc.seo_description) or "").strip(),
		"seo_description_zh": str(data.get("seo_description_zh", doc.seo_description_zh) or "").strip(),
		"seo_handle": str(data.get("seo_handle", doc.seo_handle) or "").strip(),
	})
	doc.workbench_draft = int(keep_draft)
	doc.draft_group = (doc.draft_group or group_key) if keep_draft else None
	if data.get("ai_fill_completed") is True:
		doc.ai_fill_completed = 1
	if not name:
		doc.insert()
	by_hash = {}
	for row in attached:
		by_hash.setdefault(row.content_hash, row.name)
	attachments = {row.file_name: row for row in attached}
	image_slots = {}
	copy_sources = {}
	for group in groups:
		added = []
		for position, (content, digest, suffix) in enumerate(uploads[group]):
			if (crop_detail and group == "detail") or position in replacements.get(group, []):
				# Repeated slices or replacements may share pixels but need their own attachment slots.
				image = _insert_image(doc, content, digest, suffix, file_name=f"capture-{uuid4().hex}.{suffix}")
				added.append(image.name)
				continue
			if digest not in by_hash:
				by_hash[digest] = _insert_image(doc, content, digest, suffix).name
			image_name = by_hash[digest]
			added.append(image_name)
		order = (image_order or {}).get(group)
		if order is None:
			image_slots[group] = [*grouped[group], *added]
		else:
			if not isinstance(order, list):
				frappe.throw("图片顺序有误，请重新选择。")
			image_slots[group] = []
			for slot in order:
				copy_token = slot.get("copy") if isinstance(slot, dict) else None
				if isinstance(slot, dict):
					target = group.removeprefix(REMOVED_IMAGE_PREFIX)
					if not DRAFT_KEY.fullmatch(str(copy_token or "")) or not (target in IMAGE_GROUPS or target.startswith("sku_")):
						frappe.throw("图片副本有误，请重新选择。")
					slot = slot.get("source")
				if type(slot) is int and 0 <= slot < len(added):
					image = added[slot]
				elif isinstance(slot, str) and slot in grouped[group]:
					image = slot
				else:
					frappe.throw("图片顺序有误，请重新选择。")
				if copy_token:
					source = image
					image = _copy_manual_image(doc, source, copy_token, attachments)
					copy_sources[image] = source
				image_slots[group].append(image)
		grouped[group] = list(dict.fromkeys(image_slots[group]))
	originals = list(previous_groups.get(REDRAW_ORIGINALS) or [])
	original_slots = []
	for content, digest, suffix in original_uploads:
		if digest not in by_hash:
			by_hash[digest] = _insert_image(doc, content, digest, suffix).name
		original_slots.append(by_hash[digest])
	originals = list(dict.fromkeys([*originals, *original_slots]))
	if "image_edits" in data or copy_sources:
		edit_state = _manual_image_edit_state(data.get("image_edits", {}), image_slots, known_names, original_slots)
		for states in edit_state.values():
			for state in states.values():
				for key in ("original_name", "redraw_original_name"):
					if state.get(key) and state[key] not in originals:
						originals.append(state[key])
		for group, names in image_slots.items():
			for image in names:
				if image in copy_sources:
					edit_state.setdefault(group, {}).setdefault(image, {})["copied_from"] = copy_sources[image]
		doc.draft_image_edits = json.dumps(edit_state) if edit_state else None
	if originals:
		grouped[REDRAW_ORIGINALS] = originals
	if sku_rows is None:
		grouped = {**previous_groups, **grouped}
	_preserve_removed_images(grouped, previous_groups, set(originals))
	doc.image_groups = json.dumps(grouped)
	doc.save()
	return _saved_manual_product(doc, image_slots)


def _preserve_removed_images(groups, previous_groups, originals):
	gallery_images = {name for group in IMAGE_GROUPS for name in groups.get(group, [])}
	for group, names in previous_groups.items():
		if group.startswith(REMOVED_IMAGE_PREFIX):
			groups.setdefault(group, names)
		elif PRODUCT_IMAGE_GROUP.fullmatch(group):
			remaining = (gallery_images if group in IMAGE_GROUPS else set(groups.get(group, []))) | originals
			removed = [name for name in names if name not in remaining]
			if removed:
				groups.setdefault(REMOVED_IMAGE_PREFIX + group, []).extend(removed)
	for group in list(groups):
		if not group.startswith(REMOVED_IMAGE_PREFIX):
			continue
		active = set(groups.get(group.removeprefix(REMOVED_IMAGE_PREFIX), []))
		groups[group] = list(dict.fromkeys(name for name in groups[group] if name not in active))
		if not groups[group]:
			del groups[group]


def _manual_image_edit_state(submitted, image_slots, known_names, original_slots):
	if not isinstance(submitted, dict) or submitted.keys() - image_slots.keys():
		frappe.throw("图片编辑记录有误。")
	result = {}
	for group, states in submitted.items():
		if not isinstance(states, list) or len(states) != len(image_slots[group]):
			frappe.throw("图片编辑记录有误。")
		for image_name, state in zip(image_slots[group], states):
			if not state:
				continue
			if not isinstance(state, dict):
				frappe.throw("图片编辑记录有误。")
			normalized = {}
			if group in {"review", REMOVED_IMAGE_PREFIX + "review"} and type(state.get("publish_with_detail")) is bool:
				normalized["publish_with_detail"] = state["publish_with_detail"]
			publish_order = state.get("publish_order")
			if group.removeprefix(REMOVED_IMAGE_PREFIX) in {"review", "detail"} and type(publish_order) is int and publish_order >= 0:
				normalized["publish_order"] = publish_order
			copied_from = state.get("copied_from")
			if isinstance(copied_from, str) and copied_from in known_names:
				normalized["copied_from"] = copied_from
			for key in ("original_name", "redraw_original_name"):
				source = state.get(key)
				if source is None:
					continue
				if type(source) is int and 0 <= source < len(original_slots):
					source = original_slots[source]
				elif not isinstance(source, str) or source not in known_names:
					frappe.throw("请选择当前商品的原图。")
				normalized[key] = source
			crop = state.get("crop")
			if isinstance(crop, dict) and all(type(crop.get(key)) is int for key in ("x", "y")) and all(
				type(crop.get(key)) is int and crop[key] > 0 for key in ("w", "h", "outputW", "outputH")
			):
				normalized["crop"] = {key: crop[key] for key in ("x", "y", "w", "h", "outputW", "outputH")}
				rotation = crop.get("rotation")
				if type(rotation) is int and rotation in (0, 90, 180, 270):
					normalized["crop"]["rotation"] = rotation
			if normalized:
				result.setdefault(group, {})[image_name] = normalized
	return result


def _manual_image_groups(doc):
	images = {row.name: {"name": row.name, "file_url": row.file_url, "file_name": row.file_name} for row in _images(doc.name)}
	groups = frappe.parse_json(doc.image_groups or "{}")
	states = frappe.parse_json(doc.draft_image_edits or "{}")
	result = {}
	for group, names in groups.items():
		if group == REDRAW_ORIGINALS:
			continue
		result[group] = []
		for name in names:
			if name not in images:
				continue
			state = states.get(group, {}).get(name, {})
			image = {**images[name], **state}
			if state.get("original_name") in images:
				image["original_url"] = images[state["original_name"]]["file_url"]
			result[group].append(image)
	return result


def _saved_manual_product(doc, image_slots=None):
	groups = frappe.parse_json(doc.image_groups or "{}")
	result = {"name": doc.name, "modified": doc.modified, "image_ids": groups.get("main", []),
		"ai_fill_completed": bool(doc.ai_fill_completed)}
	if doc.workbench_draft:
		result.update(image_groups=_manual_image_groups(doc), image_slots=image_slots)
	return result


@frappe.whitelist(methods=["GET"])
def list_workbench_drafts():
	names = frappe.get_list(DOCTYPE, filters={"owner": frappe.session.user, "workbench_draft": 1},
		pluck="name", order_by="creation asc, name asc", limit_page_length=0)
	return [_capture_data(frappe.get_doc(DOCTYPE, name)) for name in names]


@frappe.whitelist(methods=["POST"])
def discard_workbench_draft(name, modified):
	doc = frappe.get_doc(DOCTYPE, name, for_update=True)
	doc.check_permission("delete")
	if not doc.workbench_draft or doc.owner != frappe.session.user:
		frappe.throw("只能移除自己的工作台草稿。", frappe.PermissionError)
	if not modified or get_datetime(modified) != get_datetime(doc.modified):
		frappe.throw("草稿已在其他窗口更新，请刷新后再移除。", frappe.TimestampMismatchError)
	folder = doc.image_folder
	doc.delete(delete_permanently=True)
	if folder and frappe.db.exists("File", folder) and not frappe.db.exists("File", {"folder": folder}):
		frappe.delete_doc("File", folder, ignore_permissions=True, delete_permanently=True)


@frappe.whitelist(methods=["GET"])
def list_captures(search=None, platform=None, page=1, include_drafts=0):
	needle = _text(search, 100)
	search_drafts = bool(needle and cint(include_drafts))
	filters = {} if search_drafts else {"workbench_draft": 0}
	if platform:
		filters["platform"] = platform
	or_filters = [["capture_search_text", "like", search_pattern(needle)]] if needle else None
	if CHINESE.search(needle):
		category_ids = search_category_ids(needle)
		if category_ids:
			or_filters.append(["shopify_category_id", "in", category_ids])
	page = max(1, min(cint(page), 10000))
	rows = frappe.get_list(
		DOCTYPE, fields=["name", "source_title", "source_title_zh", "platform", "market", "source_product_id", "product_category",
			"shopify_category_id", "captured_at", "push_status", "push_requested_at", "push_task", "shopify_state", "image_groups",
			"push_scheduled_at", "push_completed_at", "push_retry_state",
			"upload_complete", "workbench_draft"],
		filters=filters, or_filters=or_filters, limit_start=(page - 1) * 30, limit_page_length=31,
		order_by="creation desc, name desc", run=not search_drafts,
	)
	if search_drafts:
		capture = frappe.qb.DocType(DOCTYPE)
		rows = rows.where((capture.workbench_draft == 0) | (capture.owner == frappe.session.user)).run(as_dict=True)
	page_rows = rows[:30]
	first_images, files = {}, {}
	if page_rows:
		for file in frappe.get_all("File", filters={
			"attached_to_doctype": DOCTYPE, "attached_to_name": ["in", [row.name for row in page_rows]],
			"attached_to_field": ["!=", VIDEO_FIELD],
			"is_folder": 0, "is_private": 1, "file_url": ["like", "/private/files/%"],
		}, fields=["name", "attached_to_name", "file_url"], order_by="creation asc, name asc"):
			files[file.name] = file
			first_images.setdefault(file.attached_to_name, file.file_url)
	for row in page_rows:
		row.shopify_push_label = shopify_push_label(row)
		row.pop("shopify_state", None)
		row.update(push_times(row))
		row.pop("push_requested_at", None)
		row.pop("push_task", None)
		row.pop("push_retry_state", None)
		main = (frappe.parse_json(row.pop("image_groups") or "{}").get("main") or [])
		row.thumbnail = next((files[name].file_url for name in main
			if name in files and files[name].attached_to_name == row.name), None)
		if not row.thumbnail and row.platform != MANUAL_PLATFORM:
			row.thumbnail = first_images.get(row.name)
		if row.shopify_category_id:
			row.product_category = category_paths("zh-CN").get(row.shopify_category_id, row.product_category)
	return {"rows": page_rows, "more": len(rows) > 30, "page": page}


@frappe.whitelist(methods=["GET"])
def get_capture(name):
	doc = frappe.get_doc(DOCTYPE, name)
	doc.check_permission("read")
	return _capture_data(doc)


@frappe.whitelist(methods=["GET"])
def get_capture_review(name):
	doc = frappe.get_doc(DOCTYPE, name)
	doc.check_permission("read")
	if doc.workbench_draft and doc.owner != frappe.session.user:
		frappe.throw("只能查看自己的工作台草稿。", frappe.PermissionError)
	groups = frappe.parse_json(doc.image_groups or "{}")
	originals = set(groups.get(REDRAW_ORIGINALS) or [])
	archive = [{key: row[key] for key in ("name", "file_name", "file_url")}
		for row in _images(doc.name) if row.name in originals] if originals else []
	return {
		"record": {field: doc.get(field) for field in (
			"name", "owner", "creation", "modified", "captured_at", "platform", "market", "source_product_id",
			"source_url", "source_title", "source_price", "source_currency", "workbench_draft", "upload_complete", "push_status", "push_message",
		)},
		"raw_json": doc.raw_json,
		"archive": archive,
		"image_edits": frappe.parse_json(doc.draft_image_edits or "{}"),
		"shopify_links": [
			{"url": link.get("admin_url"), "product_id": link.get("product_id"), "deleted_at": link.get("deleted_at")}
			for link in frappe.parse_json(doc.shopify_state or "{}").values() if link.get("product_id")
		],
	}


def _capture_data(doc):
	from ...capture_gallery_sync import gallery_sync_status
	from .shopify_push import shopify_stores

	fields = (
		"name", "modified", "source_title", "source_title_zh", "source_product_id", "market", "platform", "source_url",
		"source_price", "source_currency", "publish_title", "publish_sku", "publish_price",
		"publish_description", "push_status", "push_message", "product_category", "shopify_category_id",
		"shopify_collection_id", "shopify_collection_title", "shopify_collection_store", "collection_title_zh",
		"shopify_collection_suggestion",
		"description_zh", "description_en", "natural_language", "seo_title", "seo_title_zh",
		"seo_description", "seo_description_zh", "seo_handle", "workbench_draft", "upload_complete", "ai_fill_completed", "draft_group",
	)
	record = {field: doc.get(field) for field in fields}
	if doc.shopify_category_id:
		record["product_category"] = (category_paths("zh-CN").get(doc.shopify_category_id)
			or category_paths("en").get(doc.shopify_category_id) or doc.product_category)
	if doc.workbench_draft and doc.owner != frappe.session.user:
		frappe.throw("只能查看自己的工作台草稿。", frappe.PermissionError)
	record["gallery_sync"] = gallery_sync_status(doc)
	if doc.platform == MANUAL_PLATFORM:
		record["main_video_url"] = next(iter(stored_capture_video_groups(doc).get("main", [])), None)
		video = shopify_video_file(doc)
		record["shopify_video_url"] = video.file_url if video else None
		video_groups = frappe.parse_json(doc.get(VIDEO_FIELD) or "{}")
		record["shopify_video_skip_upload"] = bool(video and video_groups.get("shopify", {}).get("skip_upload"))
		record["max_shopify_video_size"] = video_upload_limit(frappe.request, shopify=True)
	if doc.workbench_draft and not doc.draft_group and doc.raw_json:
		data = frappe.parse_json(doc.raw_json)
		if isinstance(data, dict) and data.get("captureMode") == "b2b":
			plan = _capture_image_plan(data, doc.name)
			groups = frappe.parse_json(doc.image_groups or "{}")
			record["b2b_upload"] = {
				"title": doc.source_title,
				"expected": sum(map(len, plan.values())),
				"received": sum(min(len(urls), len(groups.get(group, []))) for group, urls in plan.items()),
			}
	if doc.workbench_draft and not doc.publish_title:
		record["source_title"] = ""
	if doc.workbench_draft:
		return {"record": record, "sku_rows": manual_sku_rows(doc), "image_groups": _manual_image_groups(doc)}
	record["shopify_locked"] = bool(active_shopify_links(doc))
	record["shopify_push_label"] = shopify_push_label(doc)
	record.update(push_times(doc))
	record["can_delete"] = capture_can_delete(doc) and doc.has_permission("delete")
	if doc.push_status in PUSH_BUSY and not push_active(doc):
		record.update(push_status="失败", push_message="上次推送超时，可以重新推送。")
	images = {row.name: {"name": row.name, "file_url": row.file_url} for row in _images(doc.name)}
	image_groups = frappe.parse_json(doc.image_groups or "{}")
	originals = set(image_groups.pop(REDRAW_ORIGINALS, []))
	removed = {name for group, names in image_groups.items() if group.startswith(REMOVED_IMAGE_PREFIX) for name in names}
	if originals or removed:
		active = {name for group, names in image_groups.items() if not group.startswith(REMOVED_IMAGE_PREFIX) for name in names}
		hidden = (originals | removed) - active
		images = {name: image for name, image in images.items() if name not in hidden}
	return {"record": record, "sku_rows": manual_sku_rows(doc),
		"images": list(images.values()), "image_groups": _manual_image_groups(doc) if doc.platform == MANUAL_PLATFORM else {
		group: [images[file_name] for file_name in group_items if file_name in images]
		for group, group_items in image_groups.items()
	}, "stores": shopify_stores(), "shopify": {
		store: {"product_id": value.get("product_id"), "admin_url": value.get("admin_url"),
			"deleted_at": value.get("deleted_at"), "domain": value.get("domain"),
			"pending_publish": bool(value.get("pending_publish"))}
		for store, value in json.loads(doc.shopify_state or "{}").items()
	}}


@frappe.whitelist(methods=["POST"])
def delete_capture(name, modified):
	doc = frappe.get_doc(DOCTYPE, name, for_update=True)
	doc.check_permission("delete")
	if not modified or get_datetime(modified) != get_datetime(doc.modified):
		frappe.throw("商品已更新，请重新打开后再删除。", frappe.TimestampMismatchError)
	doc.delete()


def _ai_instructions_key(workbench, prompt_key):
	if (workbench, prompt_key) == (DEFAULT_WORKBENCH, LISTING_PROMPT):
		return AI_INSTRUCTIONS_KEY
	return f"{AI_INSTRUCTIONS_KEY}:{settings_key(workbench)}:{settings_key(prompt_key)}"


@frappe.whitelist(methods=["GET"])
def get_ai_prompt(sections=0, workbench=DEFAULT_WORKBENCH, prompt_key=LISTING_PROMPT):
	frappe.has_permission(DOCTYPE, "read", throw=True)
	saved = defaults.get_defaults_for(frappe.session.user)
	uses_legacy = (workbench, prompt_key) == (DEFAULT_WORKBENCH, LISTING_PROMPT)
	prompts = {field: (saved.get(key) or "") if uses_legacy else "" for field, key in AI_PROMPT_KEYS.items()}
	prompts["instructions"] = saved.get(_ai_instructions_key(workbench, prompt_key))
	if prompts["instructions"] is None:
		prompts["instructions"] = "\n\n".join(
			f"## {label}\n{prompts[field].strip()}" for field, label in
			(("product_quantity", "商品资料"), ("sku_details", "SKU 明细")) if prompts[field].strip()
		) or get_product_capture_settings(workbench, prompt_key)["instructions"] or ""
	return prompts if cint(sections) else prompts["sku_details"]


@frappe.whitelist(methods=["POST"])
def save_ai_prompt(prompt=None, product_quantity=None, sku_details=None, instructions=None,
                   workbench=DEFAULT_WORKBENCH, prompt_key=LISTING_PROMPT):
	frappe.has_permission(DOCTYPE, "read", throw=True)
	prompts = {
		field: str(value)
		for field, value in {"product_quantity": product_quantity, "sku_details": sku_details if sku_details is not None else prompt}.items()
		if value is not None
	}
	if any(len(value) > MAX_AI_PROMPT_LENGTH for value in prompts.values()):
		frappe.throw(f"每项提示词最多可以保存 {MAX_AI_PROMPT_LENGTH} 个字符。")
	if prompts and (workbench, prompt_key) != (DEFAULT_WORKBENCH, LISTING_PROMPT):
		frappe.throw("请将提示词保存到正文。")
	if instructions is not None:
		if not isinstance(instructions, str) or len(instructions) > MAX_PROMPT_LENGTH:
			frappe.throw(f"提示词最多可以保存 {MAX_PROMPT_LENGTH} 个字符。")
		defaults.set_user_default(_ai_instructions_key(workbench, prompt_key), instructions)
	for field, value in prompts.items():
		defaults.set_user_default(AI_PROMPT_KEYS[field], value if value.strip() else None)


@frappe.whitelist(methods=["POST"])
def generate_ai_content(model, prompt, image_urls):
	from ..fengjing___product_corresponding_platform___configuration.fengjing___product_corresponding_platform___configuration import (
		TeamorouterRequestError, _get_teamorouter_config, _teamorouter_json,
	)

	if not (frappe.has_permission(DOCTYPE, "create") or frappe.has_permission(DOCTYPE, "write")):
		frappe.throw("无权填写商品资料。", frappe.PermissionError)
	config_id, _, model_name = str(model or "").partition(":")
	if not config_id or not re.fullmatch(r"[a-zA-Z0-9_.:/-]{1,128}", model_name):
		frappe.throw("请选择有效的 AI 模型。")
	key, base_url, _ = _get_teamorouter_config(config_id)
	prompt = str(prompt or "").strip()
	if not prompt or len(prompt) > 120000:
		frappe.throw("商品提示词为空或过长。")
	urls = frappe.parse_json(image_urls)
	if not isinstance(urls, list) or len(urls) > MAX_SKUS + 3 or any(
		not isinstance(url, str) or not re.fullmatch(r"https://cdn\.shopify\.com/[^\s<>\"']{1,1000}", url)
		for url in urls
	):
		frappe.throw("Shopify 临时图片链接无效。")
	content = [{"type": "text", "text": prompt}]
	for url in dict.fromkeys(urls):
		content.extend((
			{"type": "text", "text": f"图片链接：{url}"},
			{"type": "image_url", "image_url": {"url": url}},
		))
	try:
		response = _teamorouter_json("POST", f"{base_url}/chat/completions", key, allow_redirects=False, json={
			"model": model_name, "messages": [{"role": "user", "content": content}],
			"response_format": {"type": "json_object"}, "max_tokens": 16384, "stream": False,
		})
	except TeamorouterRequestError as error:
		frappe.throw(str(error))
	choices = response.get("choices") or []
	answer = (choices[0].get("message") or {}).get("content") if choices else None
	if not isinstance(answer, str):
		frappe.throw("AI 没有返回商品内容，请检查所选模型后重试。")
	try:
		answer = re.sub(r"\A```(?:json)?\s*|\s*```\Z", "", answer.strip())
		result = json.loads(answer)
	except ValueError:
		frappe.throw("AI 返回的内容不是有效的 JSON，请重试。")
	if not isinstance(result, dict):
		frappe.throw("AI 返回的内容格式不正确，请重试。")
	return result


@frappe.whitelist(methods=["GET"])
def workbench_options(workbench=DEFAULT_WORKBENCH):
	from .shopify_push import CONFIGURATION, shopify_stores

	frappe.has_permission(DOCTYPE, "read", throw=True)
	models = []
	if frappe.has_permission(CONFIGURATION, "read"):
		for row in frappe.get_single(CONFIGURATION).get("丰境_ai配置页面") or []:
			provider = row.get("丰境_ai来源")
			if not provider or not row.get("丰境_ai秘钥"):
				continue
			if provider == "Teamorouter":
				try:
					cached = json.loads(row.get("中转站模型列表_json") or "[]")
				except (TypeError, ValueError):
					cached = []
				names = [row.get("中转站模型"), *(cached if isinstance(cached, list) else [])]
			else:
				configured = re.search(r"/models/([a-zA-Z0-9_.-]+)", row.get("丰境_api链接") or "")
				names = [configured.group(1)] if configured else []
			names = dict.fromkeys(model.strip() for model in names if isinstance(model, str) and model.strip())
			models.extend({"id": f"{row.name}:{model}", "provider": provider, "model": model} for model in names)
	settings = get_product_capture_settings(workbench)
	settings.pop("instructions")
	settings["drawing_presets"] = get_drawing_presets()
	return {"stores": shopify_stores(), "models": models, "settings": settings}


def push_times(doc):
	planned = doc.push_scheduled_at if doc.push_status == "排队中" else None
	completed = doc.push_completed_at
	retry = json.loads(doc.push_retry_state or "{}")
	legacy = doc.push_requested_at if doc.push_status == "成功" and not completed else None
	return {
		"push_retry_count": retry.get("count", 0),
		"push_retry_store": retry.get("store") if retry.get("failed_on") and doc.push_status == "失败" else None,
		"push_scheduled_at": str(planned)[:19] if planned else None,
		"push_completed_at": str(completed)[:19] if completed else None,
		"push_legacy_at": str(legacy)[:19] if legacy else None,
	}


def push_active(doc):
	if doc.push_status == "排队中" and doc.get("push_scheduled_at"):
		return True
	if doc.push_status not in PUSH_BUSY:
		return False
	if doc.push_requested_at and get_datetime(doc.push_requested_at) > now_datetime() - PUSH_STALE_AFTER:
		return True
	return bool(doc.push_task and is_job_enqueued(f"product-capture-{doc.push_task}"))


def active_shopify_links(doc):
	return {store: link for store, link in json.loads(doc.shopify_state or "{}").items()
		if link.get("product_id") and not link.get("deleted_at")}


def shopify_push_label(doc):
	if push_active(doc):
		if doc.push_status == "排队中" and doc.get("push_retry_state"):
			return "等待重试"
		return doc.push_status
	if doc.push_status == "失败" and doc.get("push_retry_state"):
		return "推送失败"
	state = json.loads(doc.shopify_state or "{}")
	if any(link.get("pending_publish") for link in state.values()):
		return "发布失败"
	if active_shopify_links(doc):
		return "已推送"
	if any(link.get("deleted_at") for link in state.values()):
		return "Shopify 已删除"
	if doc.push_status == "成功":
		return "已推送"
	if doc.push_status in PUSH_BUSY or doc.push_status == "失败":
		return "推送失败"
	return "未推送"


def capture_can_delete(doc):
	if push_active(doc) or doc.push_status == "成功":
		return False
	return not any(link.get("product_id") or link.get("previous_product_ids")
		for link in json.loads(doc.shopify_state or "{}").values())


def require_editable_capture(doc):
	if push_active(doc):
		frappe.throw("这款商品正在推送，请等候结果。")
	if active_shopify_links(doc):
		frappe.throw("商品已推送，请在 Shopify 编辑。确认已绑定商品删除后，才能在 ERPNext 编辑或重新推送。")


@frappe.whitelist(methods=["POST"])
def save_draft(name, modified, title, description=None, sku=None, price=None):
	doc = frappe.get_doc(DOCTYPE, name, for_update=True)
	doc.check_permission("write")
	require_editable_capture(doc)
	if get_datetime(modified) != get_datetime(doc.modified):
		frappe.throw("记录已更新，请刷新后再编辑。", frappe.TimestampMismatchError)
	title = _text(title, 140)
	if not title:
		frappe.throw("请填写发布标题。")
	price = _amount(price, "Shopify 售价")
	doc.update({
		"publish_title": title,
		"publish_description": _text(description, 50000),
		"publish_sku": _text(sku, 140),
		"publish_price": format(price, "f") if price is not None else None,
	})
	doc.save()
	return doc.modified
