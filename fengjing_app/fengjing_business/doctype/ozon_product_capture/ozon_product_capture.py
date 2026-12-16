import hashlib
import io
import json
import re
from urllib.parse import urlsplit
from uuid import uuid4

import frappe
from frappe.model.document import Document
from frappe.utils import cint, get_datetime, get_url, now_datetime, nowdate
from frappe.utils.file_manager import check_max_file_size, get_content_hash, get_max_file_size
from PIL import Image, UnidentifiedImageError

from ...capture_search import json_object, search_pattern, search_text, variant_search_values
from ...capture_videos import (
	VIDEO_FIELD, _stored_video_files, save_capture_video, store_video_upload, stored_capture_video_groups,
	video_upload_limit, video_upload_progress,
)
from ..fengjing_product_capture_settings.fengjing_product_capture_settings import OZON, get_drawing_presets
from .ozon_template import (
	OFFER_LABELS, combine_ozon_rich_content, export_ozon_template, read_ozon_template, update_ozon_old_price,
	with_ozon_field_defaults,
)
from .ozon_template_images import ozon_additional_image_links, ozon_export_image_urls, ozon_sku_template_images


DOCTYPE = "Ozon Product Capture"
FOLDER_ROOT = "Ozon 商品采集图片"
CAPTURE_EVENT = "fengjing_ozon_product_capture"
SOURCE_FIELDS = ("identity_key", "source_site", "source_product_id", "source_title", "source_url", "raw_json")
CAPTURE_KEY = re.compile(r"[0-9a-f]{32}")
CAPTURE_JSON_LIMIT = 5 * 1024 * 1024
MAX_SKUS = 100
PRODUCT_GALLERIES = ("main", "detail", "review")
PASTED_IMAGE_LIMIT = 50 * 1024 * 1024
SKU_VIDEO_LIMIT = 89_000_000
# Keep pasted slots stable even if the browser plugin is still uploading its original images.
FIRST_PASTED_IMAGE_SLOT = 1_000_000
IMAGE_SUFFIXES = {"JPEG": "jpg", "PNG": "png", "WEBP": "webp", "GIF": "gif"}
SEARCHABLE_TEMPLATE_KEYS = {"name", "offer_id", "sku", "attr_9048"}
SEARCHABLE_TEMPLATE_LABELS = ("商品名称", "产品名称", "型号名称", "模型名称", "название товара",
	"наименование товара", "название модели", "product name", "product title", "model name")


class OzonProductCapture(Document):
	def validate(self):
		if self.is_new() or not self.capture_search_text or any(self.has_value_changed(field) for field in (
			"source_title", "source_product_id", "product_title", "raw_json", "workbench_edits", "capture_search_text",
		)):
			self.capture_search_text = ozon_capture_search_text(self)
		if self.flags.capture_upload:
			return
		protected_fields = (*SOURCE_FIELDS, "upload_complete", "image_folder", "image_groups", VIDEO_FIELD)
		if self.is_new() or any(self.has_value_changed(field) for field in protected_fields):
			frappe.throw("采集原始资料和图片由采集接口写入。")


def ozon_capture_search_text(doc):
	source = json_object(doc.raw_json)
	edits = json_object(doc.workbench_edits)
	template = edits.get("template") or {}
	fields = template.get("fields") or []
	keys = set()
	for field in fields:
		if field.get("sheet"):
			continue
		label = field["label"].casefold()
		if field["key"] in SEARCHABLE_TEMPLATE_KEYS or label in OFFER_LABELS or label.startswith(SEARCHABLE_TEMPLATE_LABELS):
			keys.add(field["key"])
	if not fields:
		keys = SEARCHABLE_TEMPLATE_KEYS
	keys = sorted(keys)
	active_skus = _active_skus(doc, edits, source)
	sku_values = []
	for group, _ in active_skus:
		sku = (edits.get("skus") or {}).get(group, {})
		values = sku.get("template_values") or {}
		sku_values.extend((sku.get("name"), *(values.get(key) for key in keys)))
	return search_text((
		doc.source_title, doc.product_title, doc.source_product_id, source.get("title"),
		*variant_search_values([row for _, row in active_skus]), *sku_values,
	))


def _text(value, limit):
	return str(value or "").strip()[:limit]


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


def _image_files(filters):
	return frappe.get_all("File", filters={
		"attached_to_doctype": DOCTYPE, "is_folder": 0,
		"attached_to_field": ["!=", VIDEO_FIELD],
		"is_private": 1, "file_url": ["like", "/private/files/%"], **filters,
	}, fields=["name", "file_url", "content_hash", "attached_to_name"], order_by="creation asc, name asc")


def _read_image(upload, *, max_size=None):
	content = upload.read((get_max_file_size() if max_size is None else max_size) + 1)
	if max_size is None:
		check_max_file_size(content)
	elif len(content) > max_size:
		frappe.throw(f"单张图片不能超过 {max_size / 1048576:g} MB。")
	try:
		with Image.open(io.BytesIO(content)) as image:
			suffix = IMAGE_SUFFIXES.get(image.format)
			image.verify()
	except (UnidentifiedImageError, OSError, SyntaxError, ValueError, Image.DecompressionBombError):
		frappe.throw("有文件无法识别为有效图片。")
	if not suffix:
		frappe.throw("图片支持 JPG、PNG、WebP 和 GIF。")
	return content, get_content_hash(content), suffix


def _store_image(doc, content, digest, suffix):
	existing = next(iter(_image_files({"attached_to_name": doc.name, "content_hash": digest})), None)
	if existing:
		return existing
	file = frappe.get_doc(
		doctype="File", file_name=f"{digest[:16]}.{suffix}", content=content, is_private=1,
		attached_to_doctype=DOCTYPE, attached_to_name=doc.name, folder=doc.image_folder,
	).insert(ignore_permissions=True)
	return frappe._dict(name=file.name, file_url=file.file_url)


def _sku_group(name, index):
	return "sku_" + hashlib.sha256(f"{name}:{index}".encode()).hexdigest()[:32]


def _active_skus(doc, edits, raw=None):
	raw = frappe.parse_json(doc.raw_json or "{}") if raw is None else raw
	removed = set(edits.get("removed_skus", []))
	return [(group, row) for index, row in enumerate(raw.get("skus") or [])
		if (group := _sku_group(doc.name, index)) not in removed]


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
		if image_url := _url(row.get("image")):
			groups[_sku_group(name, index)] = [image_url]
	reviews = data.get("reviews")
	if isinstance(reviews, list):
		groups["review"] = urls([
			value for row in reviews if isinstance(row, dict) and isinstance(row.get("images"), list)
			for value in row["images"]
		])
	return groups


def _capture(name, permission, *, for_update=False):
	if not re.fullmatch(r"[0-9a-f]{64}", str(name or "")):
		frappe.throw("商品采集编号无效。")
	doc = frappe.get_doc(DOCTYPE, name, for_update=for_update)
	doc.check_permission(permission)
	if doc.owner != frappe.session.user:
		frappe.throw("只能处理自己采集的商品。", frappe.PermissionError)
	return doc


def _upload_progress(doc, plan, images, data):
	pending = [
		{"group": group, "index": index, "url": url}
		for group, urls in plan.items()
		for index, url in enumerate(urls)
		if not doc.upload_complete and index >= len(images.get(group, []))
	]
	videos = video_upload_progress(doc, data)
	return {"name": doc.name, "complete": bool(doc.upload_complete) and not videos["pending_videos"],
		"max_file_size": get_max_file_size(), "pending": pending, **videos}


def _upload_state(doc, data=None):
	if data is None:
		data = frappe.parse_json(doc.raw_json)
	plan = _capture_image_plan(data, doc.name)
	images = frappe.parse_json(doc.image_groups or "{}")
	if doc.upload_complete and "review" not in images:
		plan.pop("review", None)
	return plan, images


def _visible_image_slots(groups, edits):
	removed = edits.get("removed_images", {})
	replacements = edits.get("image_replacements", {})
	sku_main = edits.get("sku_main_images", {})
	originals = edits.get("sku_original_images", {})
	removed_skus = set(edits.get("removed_skus", []))
	groups = {**groups, **{group: [name] for group, name in {**sku_main, **originals}.items()}, **edits.get("sku_gallery_images", {}),
		**edits.get("redraw_reference_images", {})}
	visible = {}
	pasted = edits.get("pasted_images", {})
	for group in dict.fromkeys((*groups, *pasted)):
		if _redraw_sku_group(group) in removed_skus:
			continue
		names = groups.get(group, [])
		if group == "detail":
			names = edits.get("detail_images", names)
		hidden = set(removed.get(group, []))
		current = replacements.get(group, {})
		slots = (*enumerate(names), *enumerate(pasted.get(group, []), FIRST_PASTED_IMAGE_SLOT))
		visible[group] = [(index, current.get(str(index), name)) for index, name in slots if index not in hidden]
	return visible


def _original_product_image_slots(groups):
	return {group: list(enumerate(groups.get(group, []))) for group in PRODUCT_GALLERIES}


@frappe.whitelist(methods=["POST"])
def begin_ozon_capture(capture_id, product):
	frappe.has_permission(DOCTYPE, "create", throw=True)
	if not CAPTURE_KEY.fullmatch(str(capture_id or "")):
		frappe.throw("采集任务编号无效。")
	data = frappe.parse_json(product)
	if not isinstance(data, dict) or data.get("captureMode") != "ozon":
		frappe.throw("此接口只接收 Ozon 模式的商品。")
	site = str(data.get("siteKey") or "")
	if not re.fullmatch(r"[A-Za-z0-9_-]{1,40}", site):
		frappe.throw("来源平台标识无效。")
	raw = json.dumps(data, ensure_ascii=False, separators=(",", ":"))
	if len(raw.encode()) > CAPTURE_JSON_LIMIT:
		frappe.throw("商品采集 JSON 最大为 5 MB。")
	owner = frappe.session.user
	name = hashlib.sha256(f"ozon:{owner}:{capture_id}".encode()).hexdigest()
	if frappe.db.exists(DOCTYPE, name):
		doc = _capture(name, "write")
		stored = frappe.parse_json(doc.raw_json)
		return _upload_progress(doc, *_upload_state(doc, stored), stored)

	plan = _capture_image_plan(data, name)
	title = _text(data.get("title"), 140)
	doc = frappe.new_doc(DOCTYPE)
	doc.update({
		"identity_key": name,
		"source_site": _text(data.get("siteLabel") or site, 40),
		"source_product_id": _text(data.get("sourceProductId") or capture_id, 100),
		"source_title": title or "未命名商品",
		"source_url": _url(data.get("url")),
		"product_title": title,
		"raw_json": raw,
		"image_groups": json.dumps({group: [] for group in plan}),
	})
	doc.flags.capture_upload = True
	frappe.db.savepoint("ozon_capture_insert")
	try:
		doc.image_folder = _folder(_folder("Home", FOLDER_ROOT), name[:24])
		doc.insert()
	except frappe.DuplicateEntryError:
		frappe.db.rollback(save_point="ozon_capture_insert")
		doc = _capture(name, "write", for_update=True)
		stored = frappe.parse_json(doc.raw_json)
		return _upload_progress(doc, *_upload_state(doc, stored), stored)
	frappe.publish_realtime(CAPTURE_EVENT, {"name": doc.name}, user=owner, after_commit=True)
	return _upload_progress(doc, plan, {}, data)


@frappe.whitelist(methods=["POST"])
def upload_ozon_capture_image(name, group, index):
	doc = _capture(name, "write", for_update=True)
	plan, images = _upload_state(doc)
	if not re.fullmatch(r"[0-9]+", str(index)):
		frappe.throw("图片位置无效。")
	index = cint(index, default=-1)
	if group not in plan or not 0 <= index < len(plan[group]):
		frappe.throw("图片分组或位置无效。")
	first_attachment = not any(images.values())
	slots = images.setdefault(group, [])
	if index < len(slots):
		return {"name": slots[index]}
	if doc.upload_complete or index != len(slots):
		frappe.throw("请重新读取进度，再按顺序上传图片。")
	files = frappe.request.files.getlist("image")
	if len(files) != 1:
		frappe.throw("每次请选择一张图片。")
	file_name = _store_image(doc, *_read_image(files[0])).name
	slots.append(file_name)
	doc.image_groups = json.dumps(images)
	doc.flags.capture_upload = True
	doc.save()
	if first_attachment:
		frappe.publish_realtime(CAPTURE_EVENT, {"name": doc.name}, user=doc.owner, after_commit=True)
	return {"name": file_name}


@frappe.whitelist(methods=["POST"])
def upload_ozon_capture_video(name, group, index=None, template_key=None, modified=None, remove=0):
	doc = _capture(name, "write", for_update=True)
	if template_key is not None:
		# Use the same disk-backed upload route for plugin and SKU videos.
		_check_modified(doc, modified)
		return _save_sku_video(doc, group, template_key, cint(remove))
	return save_capture_video(doc, frappe.parse_json(doc.raw_json), group, index)


def _sku_video_context(doc, group, template_key):
	edits = frappe.parse_json(doc.workbench_edits or "{}")
	sku_groups = {key for key, _ in _active_skus(doc, edits)}
	if group not in sku_groups:
		frappe.throw("SKU 已变更，请刷新后再试。")
	fields = with_ozon_field_defaults((edits.get("template") or {}).get("fields", []))
	if not any(field["key"] == template_key and field.get("video_kind") == "video" for field in fields):
		frappe.throw("视频链接字段已变更，请刷新后再试。")
	return sku_groups, edits


def _save_sku_video(doc, group, template_key, remove):
	_sku_video_context(doc, group, template_key)
	groups = frappe.parse_json(doc.get(VIDEO_FIELD) or "{}")
	slot = f"template_{group}"
	videos = groups.setdefault(slot, {})
	file_url = None
	if remove:
		videos.pop(template_key, None)
		if not videos:
			groups.pop(slot)
	else:
		hashes = {row.name: row.content_hash for row in _stored_video_files(doc, public=True)}
		attachment = store_video_upload(doc, f"ozon-sku-video-{uuid4().hex}", hashes,
			public=True, exclusive_limit=SKU_VIDEO_LIMIT)
		videos[template_key] = attachment
		file_url = frappe.db.get_value("File", attachment, "file_url")
	doc.set(VIDEO_FIELD, json.dumps(groups))
	doc.flags.capture_upload = True
	doc.save()
	return {"modified": doc.modified, "url": file_url}


@frappe.whitelist(methods=["POST"])
def sync_ozon_sku_video(name, modified, group, template_key):
	doc = _capture(name, "write", for_update=True)
	_check_modified(doc, modified)
	sku_groups, edits = _sku_video_context(doc, group, template_key)
	videos = frappe.parse_json(doc.get(VIDEO_FIELD) or "{}")
	attachment = videos.get(f"template_{group}", {}).get(template_key)
	file_url = _sku_video_files(doc).get(attachment) if attachment else None
	if not file_url:
		frappe.throw("当前 SKU 的视频附件已变更，请刷新后重试。")

	skus = edits.setdefault("skus", {})
	link = skus.get(group, {}).get("template_values", {}).get(template_key, "")
	targets = sorted(sku_groups - {group})
	if targets:
		for target in targets:
			videos.setdefault(f"template_{target}", {})[template_key] = attachment
			if link.strip():
				_merge_sku_template_values(skus.setdefault(target, {}), {template_key: link})
		doc.set(VIDEO_FIELD, json.dumps(videos))
		doc.workbench_edits = json.dumps(edits, ensure_ascii=False)
		doc.flags.capture_upload = True
		doc.save()
	return {"modified": doc.modified, "url": file_url, "link": link, "groups": targets}


def _sku_video_files(doc):
	return {row.name: row.file_url for public in (False, True) for row in _stored_video_files(doc, public=public)}


@frappe.whitelist(methods=["POST"])
def finish_ozon_capture(name):
	doc = _capture(name, "write", for_update=True)
	data = frappe.parse_json(doc.raw_json)
	progress = _upload_progress(doc, *_upload_state(doc, data), data)
	if progress["pending_videos"]:
		frappe.throw("还有视频尚未上传。")
	if not doc.upload_complete:
		if progress["pending"]:
			frappe.throw("还有图片尚未上传。")
		doc.upload_complete = 1
		doc.flags.capture_upload = True
		doc.save()
		frappe.publish_realtime(CAPTURE_EVENT, {"name": doc.name}, user=doc.owner, after_commit=True)
	return {"name": doc.name, "complete": True}


@frappe.whitelist(methods=["GET"])
def list_ozon_captures(search="", page=1):
	frappe.has_permission(DOCTYPE, "read", throw=True)
	needle = _text(search, 100)
	page = max(1, min(cint(page), 10000))
	rows = frappe.get_list(DOCTYPE, filters={"owner": frappe.session.user}, fields=[
		"name", "source_title", "product_title", "source_site", "source_product_id", "upload_complete", "creation", "image_groups",
		"workbench_edits",
	], or_filters=[["capture_search_text", "like", search_pattern(needle)]] if needle else None,
		order_by="creation desc, name desc", limit_start=(page - 1) * 30, limit_page_length=31)
	visible = rows[:30]
	thumbnail_ids = {}
	legacy_templates = {}
	for row in visible:
		edits = frappe.parse_json(row.pop("workbench_edits") or "{}")
		groups = _visible_image_slots(frappe.parse_json(row.pop("image_groups") or "{}"), edits)
		template = edits.get("template") or {}
		row.has_template = bool(template.get("file"))
		row.template_uploaded_at = template.get("uploaded_at")
		if row.has_template and not row.template_uploaded_at:
			legacy_templates[row.name] = template["file"]
		sku_images = next((images for group, images in groups.items() if group.startswith("sku_") and images), [])
		images = groups.get("main") or sku_images or groups.get("detail") or groups.get("review") or []
		if images:
			thumbnail_ids[row.name] = images[0][1]
	# Older captures only stored the attachment ID. Resolve the page in one query.
	legacy_times = {}
	if legacy_templates:
		for file in frappe.get_all("File", filters={
			"attached_to_doctype": DOCTYPE, "attached_to_name": ["in", list(legacy_templates)],
			"name": ["in", list(legacy_templates.values())], "is_private": 1,
		}, fields=["name", "creation", "attached_to_name"]):
			if legacy_templates.get(file.attached_to_name) == file.name:
				legacy_times[file.attached_to_name] = str(file.creation)[:19]
	thumbnails = {}
	if thumbnail_ids:
		for file in _image_files({"name": ["in", list(thumbnail_ids.values())],
			"attached_to_name": ["in", list(thumbnail_ids)]}):
			if thumbnail_ids.get(file.attached_to_name) == file.name:
				thumbnails[file.attached_to_name] = file.file_url
	for row in visible:
		row.thumbnail = thumbnails.get(row.name)
		if row.name in legacy_times:
			row.template_uploaded_at = legacy_times[row.name]
	return {"rows": visible, "more": len(rows) > 30, "page": page}


@frappe.whitelist(methods=["GET"])
def get_ozon_capture(name):
	from ...capture_gallery_sync import gallery_sync_status

	doc = _capture(name, "read")
	plan, groups = _upload_state(doc)
	image_files = _image_files({"attached_to_name": name})
	export_urls = ozon_export_image_urls(doc, image_files)
	files = {row.name: {"name": row.name, "url": row.file_url, "export_url": export_urls.get(row.name)}
		for row in image_files}
	data = frappe.parse_json(doc.raw_json)
	edits = frappe.parse_json(doc.workbench_edits or "{}")
	sku_edits = edits.get("skus", {})
	video_slots = frappe.parse_json(doc.get(VIDEO_FIELD) or "{}")
	sku_video_files = _sku_video_files(doc) if any(
		key.startswith("template_sku_") for key in video_slots
	) else {}
	skus = []
	for group, row in _active_skus(doc, edits, data):
		source_value = next((row[key] for key in ("rawPrice", "foreignRegularPrice", "price")
			if row.get(key) not in (None, "")), "")
		source_price = _text(str(source_value), 80)
		skus.append({
			"name": _text(row.get("name"), 140),
			"price": source_price,
			**sku_edits.get(group, {}),
			"source_price": source_price,
			"source_price_currency": "USD" if data.get("siteKey") == "amazon" else
				"CNY" if data.get("siteKey") in {"1688", "taobao", "tmall", "pdd", "pddPifa"} else "",
			"group": group,
			"template_videos": {key: sku_video_files[file] for key, file in video_slots.get(f"template_{group}", {}).items()
				if file in sku_video_files},
		})
	return {
		"record": {key: doc.get(key) for key in (
			"name", "source_title", "product_title", "notes", "source_site", "source_product_id",
			"source_url", "upload_complete", "creation", "modified",
		)},
		"can_delete": doc.has_permission("delete"),
		"can_edit": doc.has_permission("write"),
		"gallery_sync": gallery_sync_status(doc),
		"upload": {"expected": sum(map(len, plan.values())),
			"received": sum(min(len(urls), len(groups.get(group, []))) for group, urls in plan.items())},
		"images": {group: [{**files[file], "slot": slot} for slot, file in slots if file in files]
			for group, slots in _visible_image_slots(groups, edits).items()},
		"original_images": {group: [{**files[file], "slot": slot} for slot, file in slots if file in files]
			for group, slots in _original_product_image_slots(groups).items()},
		"videos": stored_capture_video_groups(doc),
		"max_video_file_size": min(video_upload_limit(getattr(frappe.local, "request", None)), SKU_VIDEO_LIMIT - 1),
		"sku_video_size_limit": SKU_VIDEO_LIMIT,
		"max_pasted_image_size": PASTED_IMAGE_LIMIT,
		"redraw_results": [{**_visible_redraw_result(row, edits), **files[row["name"]], "id": key}
			for key, row in edits.get("redraw_results", {}).items() if row["name"] in files],
		"skus": skus,
		"template": _template_with_download(doc, edits.get("template")),
		"raw_json": doc.raw_json,
	}


@frappe.whitelist(methods=["GET"])
def get_ozon_capture_price_exchange(name):
	_capture(name, "read")
	from ...page.ozon_freight_calcula.ozon_freight_calcula import default_config

	rates = frappe.get_all("Currency Exchange", filters={
		"from_currency": "RUB", "to_currency": "CNY", "date": ["<=", nowdate()], "exchange_rate": [">", 0],
	}, fields=["date", "exchange_rate"], order_by="date desc, modified desc", limit=1)
	fields = (
		"name", "fixed", "rate", "min_weight", "max_weight", "min_exclusive",
		"min_value", "max_value", "value_exclusive", "divisor", "ogl_service_pct", "ogl_min_rub", "ogl_max_rub",
	)
	tariffs = [{key: row.get(key) for key in fields} for row in default_config()["routes"]
		if row["id"].startswith("OGL-20260824-") and row.get("enabled") and row.get("value_currency") == "CNY"]
	return {**(rates[0] if rates else {}), "tariffs": tariffs}


@frappe.whitelist(methods=["POST"])
def save_ozon_capture_details(name, modified, title="", notes=None):
	doc = _capture(name, "write", for_update=True)
	_check_modified(doc, modified)
	doc.product_title = _text(title, 140)
	if notes is not None:
		doc.notes = _text(notes, 2000)
	doc.save()
	return {"name": doc.name, "modified": doc.modified, "product_title": doc.product_title, "notes": doc.notes}


@frappe.whitelist(methods=["POST"])
def paste_ozon_capture_images(name, modified, group):
	doc = _capture(name, "write", for_update=True)
	_check_modified(doc, modified)
	if group not in PRODUCT_GALLERIES:
		frappe.throw("请选择要添加图片的图库。")
	uploads = frappe.request.files.getlist("image")
	if not 1 <= len(uploads) <= 20:
		frappe.throw("每次可粘贴 1 至 20 张图片。")
	edits = frappe.parse_json(doc.workbench_edits or "{}")
	names = edits.setdefault("pasted_images", {}).setdefault(group, [])
	start = FIRST_PASTED_IMAGE_SLOT + len(names)
	files = [_store_image(doc, *_read_image(upload, max_size=PASTED_IMAGE_LIMIT)) for upload in uploads]
	names.extend(file.name for file in files)
	doc.workbench_edits = json.dumps(edits, ensure_ascii=False)
	doc.save()
	return {"modified": doc.modified, "images": [
		{"name": file.name, "url": file.file_url, "slot": slot} for slot, file in enumerate(files, start)
	]}


@frappe.whitelist(methods=["POST"])
def remove_ozon_capture_image(name, modified, group, slot):
	doc = _capture(name, "write", for_update=True)
	_check_modified(doc, modified)
	if group not in PRODUCT_GALLERIES or not re.fullmatch(r"[0-9]+", str(slot)):
		frappe.throw("请选择要移除的商品图片。")
	slot = cint(slot)
	groups = frappe.parse_json(doc.image_groups or "{}")
	edits = frappe.parse_json(doc.workbench_edits or "{}")
	if slot not in dict(_visible_image_slots({group: groups.get(group, [])}, edits)[group]):
		frappe.throw("图片已变更，请刷新后再试。")
	removed = edits.setdefault("removed_images", {}).setdefault(group, [])
	if slot not in removed:
		removed.append(slot)
		doc.workbench_edits = json.dumps(edits, ensure_ascii=False)
		doc.save()
	return {"modified": doc.modified}


@frappe.whitelist(methods=["POST"])
def save_ozon_sku_main_image(name, modified, group, remove=0):
	if not re.fullmatch(r"sku_main_[0-9a-f]{32}", str(group or "")):
		frappe.throw("请选择当前商品的 SKU 主图。")
	result = save_ozon_sku_gallery(name, modified, group, "remove" if cint(remove) else "upload", slot=0)
	return {"modified": result["modified"], "image": result["images"][0] if result["images"] else None}


@frappe.whitelist(methods=["POST"])
def save_ozon_sku_gallery(name, modified, group, action, slot=None, sources=None):
	doc = _capture(name, "write", for_update=True)
	_check_modified(doc, modified)
	match = re.fullmatch(r"sku_(main|detail)_([0-9a-f]{32})", str(group or ""))
	edits = frappe.parse_json(doc.workbench_edits or "{}")
	if not match or "sku_" + match[2] not in {key for key, _ in _active_skus(doc, edits)}:
		frappe.throw("请选择当前商品的 SKU 图片区域。")
	groups = frappe.parse_json(doc.image_groups or "{}")
	visible = _visible_image_slots(groups, edits)
	slots = dict(visible.get(group, []))
	names = list(slots.values())
	added = None
	if slot is not None:
		if not re.fullmatch(r"[0-9]+", str(slot)) or cint(slot) >= max(1, len(names)):
			frappe.throw("SKU 图片已变更，请刷新后重试。")
		slot = cint(slot)
	if action == "remove":
		if slot is None:
			frappe.throw("请选择要移除的 SKU 图片。")
		if names:
			names.pop(slot)
	elif action == "copy":
		selected = frappe.parse_json(sources or "[]")
		source_slots = dict(visible.get(match[1], []))
		if not isinstance(selected, list) or not selected or any(
			not isinstance(item, dict) or type(item.get("slot")) is not int
			or not isinstance(item.get("name"), str) or source_slots.get(item["slot"]) != item["name"]
			for item in selected
		):
			frappe.throw("所选图片与目标图库类型不符，或图片已变更。")
		names = list(dict.fromkeys([*names, *(item["name"] for item in selected)]))
	elif action == "prepend_review":
		selected = frappe.parse_json(sources or "[]")
		review_slots = dict(visible.get("review", []))
		if match[1] != "detail" or not isinstance(selected, list) or len(selected) != 1:
			frappe.throw("请选择一张评论图和目标 SKU 详情图。")
		item = selected[0]
		if (not isinstance(item, dict) or type(item.get("slot")) is not int
			or not isinstance(item.get("name"), str) or review_slots.get(item["slot"]) != item["name"]):
			frappe.throw("评论图已变更，请刷新后重试。")
		names = list(dict.fromkeys([item["name"], *names]))
	elif action == "add_redraw_results":
		previous_count = len(names)
		names.extend(file for file in _redraw_gallery_files(edits, sources) if file not in names)
		added = len(names) - previous_count
	elif action == "reorder":
		order = frappe.parse_json(sources or "[]")
		if (not isinstance(order, list) or len(order) != len(slots)
			or any(type(index) is not int for index in order) or set(order) != slots.keys()):
			frappe.throw("SKU 图片顺序已变更，请刷新后重试。")
		names = [slots[index] for index in order]
	elif action == "upload":
		uploads = frappe.request.files.getlist("image")
		if not uploads or (slot is not None and len(uploads) != 1):
			frappe.throw("请选择要添加的图片，替换时请选择一张。")
		uploaded = [_store_image(doc, *_read_image(upload)).name for upload in uploads]
		if slot is None:
			names.extend(uploaded)
		else:
			names[slot:slot + 1] = uploaded
	else:
		frappe.throw("SKU 图片操作无效。")

	images = _save_sku_galleries(doc, edits, {group: names})
	response = {"images": images[group], "modified": doc.modified}
	if added is not None:
		response["added"] = added
	return response


def _redraw_gallery_files(edits, selected):
	selected = frappe.parse_json(selected or "[]")
	results = edits.get("redraw_results", {})
	if not isinstance(selected, list) or not selected or any(
		not isinstance(result_id, str) or result_id not in results for result_id in selected
	):
		frappe.throw("有重绘结果已移除，请重新打开图片编辑器。")
	return list(dict.fromkeys(results[result_id]["name"] for result_id in selected))


def _save_sku_galleries(doc, edits, galleries):
	names = {file for files in galleries.values() for file in files}
	attachments = _image_files({"attached_to_name": doc.name, "name": ["in", list(names)]}) if names else []
	urls = {row.name: row.file_url for row in attachments}
	if any(file not in urls for file in names):
		frappe.throw("有 SKU 图片附件已不存在，请刷新后重试。")
	edits.setdefault("sku_gallery_images", {}).update(galleries)
	for key in ("sku_main_images", "image_replacements", "removed_images"):
		for group in galleries:
			edits.get(key, {}).pop(group, None)
	doc.workbench_edits = json.dumps(edits, ensure_ascii=False)
	doc.save()
	return {group: [{"name": file, "url": urls[file], "slot": index} for index, file in enumerate(files)]
		for group, files in galleries.items()}


@frappe.whitelist(methods=["POST"])
def add_ozon_redraw_to_all_skus(name, modified, gallery, result_ids, sku_groups=None):
	doc = _capture(name, "write", for_update=True)
	_check_modified(doc, modified)
	edits = frappe.parse_json(doc.workbench_edits or "{}")
	skus = _active_skus(doc, edits)
	if gallery not in ("main", "detail") or not skus:
		frappe.throw("请选择当前商品的 SKU 主图或详情页。")
	if sku_groups is not None:
		sku_groups = frappe.parse_json(sku_groups)
		valid = {sku for sku, _ in skus}
		if not isinstance(sku_groups, list) or not sku_groups or any(
			not isinstance(sku, str) or sku not in valid for sku in sku_groups
		):
			frappe.throw("所选 SKU 已变更，请重新打开图片编辑器。")
		requested = set(sku_groups)
		skus = [(sku, data) for sku, data in skus if sku in requested]
	selected = _redraw_gallery_files(edits, result_ids)
	visible = _visible_image_slots(frappe.parse_json(doc.image_groups or "{}"), edits)
	galleries = {}
	added = 0
	for sku, _ in skus:
		group = f"sku_{gallery}_{sku[4:]}"
		names = [file for _, file in visible.get(group, [])]
		new_names = [file for file in selected if file not in names]
		galleries[group] = names + new_names
		added += len(new_names)
	images = _save_sku_galleries(doc, edits, galleries)
	return {"modified": doc.modified, "galleries": images, "added": added}


def _editable_image(doc, group, slot, source):
	if not re.fullmatch(r"(?:main|detail|review|sku_(?:(?:main|detail)_)?[0-9a-f]{32}|redraw_ref_[a-zA-Z0-9_-]{1,64})",
		str(group or "")) or not re.fullmatch(r"[0-9]+", str(slot)):
		frappe.throw("请选择要编辑的商品图片。")
	edits = frappe.parse_json(doc.workbench_edits or "{}")
	groups = frappe.parse_json(doc.image_groups or "{}")
	current = dict(_visible_image_slots({group: groups.get(group, [])}, edits).get(group, [])).get(cint(slot))
	if not current or current != source:
		frappe.throw("图片已变更，请关闭窗口后重新打开。", frappe.TimestampMismatchError)
	return edits


def _redraw_preset(preset):
	row = next((row for row in get_drawing_presets(OZON) if row["id"] == preset), None)
	if not row or not re.fullmatch(r"[a-zA-Z0-9_-]{1,64}", str(preset)):
		frappe.throw("绘图预设已变更，请重新打开图片编辑器。")
	return row


def _redraw_sku_group(group):
	if match := re.fullmatch(r"sku_(?:(?:main|detail)_)?([0-9a-f]{32})", group or ""):
		return "sku_" + match[1]
	return None


def _redraw_sku_groups(groups):
	return list(dict.fromkeys(sku for group in groups if (sku := _redraw_sku_group(group))))


def _visible_redraw_result(row, edits):
	removed = set(edits.get("removed_skus", []))
	result = {**row, "sku_groups": [sku for sku in (row.get("sku_groups") or _redraw_sku_groups([row.get("group")]))
		if sku not in removed]}
	if result.get("source_sku") in removed:
		result.pop("source_sku")
	return result


def _add_redraw_result(edits, result_id, preset, group, slot, source, file, *, original=False, combined=False,
	reference_groups=None, prompt_name=None, result_order=None):
	results = edits.setdefault("redraw_results", {})
	row = results[result_id] = {"name": file.name, "preset": preset["id"], "preset_name": preset["preset_name"]}
	if result_order:
		row["result_order"] = result_order
	if prompt_name:
		row["prompt_name"] = prompt_name
	if combined:
		row["combined"] = True
	else:
		row.update(group=group, slot=cint(slot), source=source)
	sources = reference_groups or [group]
	source_skus = _redraw_sku_groups(sources)
	row["sku_groups"] = [sku for sku in source_skus if sku not in edits.get("removed_skus", [])]
	if len(source_skus) == len(row["sku_groups"]) == 1 and all(_redraw_sku_group(source_group) for source_group in sources):
		row["source_sku"] = row["sku_groups"][0]
	if original:
		row["original"] = True
	return {**row, "url": file.file_url, "id": result_id}


def _save_redraw_result(name, task, preset, group, slot, source, content, *, combined=False, reference_groups=None,
	prompt_name=None, result_order=None):
	doc = _capture(name, "write", for_update=True)
	edits = frappe.parse_json(doc.workbench_edits or "{}")
	existing = edits.get("redraw_results", {}).get(task)
	if existing:
		files = _image_files({"attached_to_name": name, "name": existing["name"]})
		if files:
			return {"result": {**_visible_redraw_result(existing, edits), "url": files[0].file_url, "id": task},
				"modified": str(doc.modified)}
	file = _store_image(doc, content, get_content_hash(content), "webp")
	row = _add_redraw_result(edits, task, preset, group, slot, source, file, combined=combined,
		reference_groups=reference_groups, prompt_name=prompt_name, result_order=result_order)
	if sku := row.get("source_sku"):
		sources = reference_groups or [group]
		gallery = "detail" if all(source_group.startswith("sku_detail_") for source_group in sources) else "main"
		destination = f"sku_{gallery}_{sku[4:]}"
		slots = _visible_image_slots(frappe.parse_json(doc.image_groups or "{}"), edits)
		names = [file_name for _, file_name in slots.get(destination, [])]
		if file.name not in names:
			names.append(file.name)
		_save_sku_galleries(doc, edits, {destination: names})
	else:
		doc.workbench_edits = json.dumps(edits, ensure_ascii=False)
		doc.save()
	return {"result": row, "modified": str(doc.modified)}


def _keep_redraw_original(doc, edits, preset, source_group, slot, source, *, result_id=None, result_order=None):
	_editable_image(doc, source_group, slot, source)
	if source_group.startswith("redraw_ref_") and source_group != "redraw_ref_" + preset["id"]:
		frappe.throw("这张参考图不属于当前绘图预设。")
	file = next(iter(_image_files({"attached_to_name": doc.name, "name": source})), None)
	if not file:
		frappe.throw("原图附件已不存在，请重新打开。")
	return _add_redraw_result(edits, result_id or uuid4().hex, preset, source_group, slot, source, file,
		original=True, result_order=result_order)


def save_ozon_task_original(name, preset, group, slot, source, *, result_id=None, result_order=None):
	doc = _capture(name, "write", for_update=True)
	edits = frappe.parse_json(doc.workbench_edits or "{}")
	_keep_redraw_original(doc, edits, preset, group, slot, source, result_id=result_id, result_order=result_order)
	doc.workbench_edits = json.dumps(edits, ensure_ascii=False)
	doc.save()


@frappe.whitelist(methods=["POST"])
def edit_ozon_redraw_gallery(name, modified, action, preset=None, slot=None, result_id=None, source_group=None, source=None):
	doc = _capture(name, "write", for_update=True)
	_check_modified(doc, modified)
	edits = frappe.parse_json(doc.workbench_edits or "{}")
	response = {}
	if action in ("upload_reference", "remove_reference"):
		group = "redraw_ref_" + _redraw_preset(preset)["id"]
		names = edits.setdefault("redraw_reference_images", {}).setdefault(group, [])
		if action == "upload_reference":
			uploads = frappe.request.files.getlist("image")
			if not 1 <= len(uploads) <= 20:
				frappe.throw("每次请选择 1 至 20 张参考图。")
			names.extend(_store_image(doc, *_read_image(file)).name for file in uploads)
		else:
			if not re.fullmatch(r"[0-9]+", str(slot)) or cint(slot) >= len(names):
				frappe.throw("参考图已变更，请重新打开。")
			removed = edits.setdefault("removed_images", {}).setdefault(group, [])
			if cint(slot) not in removed:
				removed.append(cint(slot))
		visible = _visible_image_slots({}, edits)[group]
		attachments = _image_files({"attached_to_name": name, "name": ["in", [file for _, file in visible]]}) if visible else []
		urls = {row.name: row.file_url for row in attachments}
		response = {"group": group, "images": [{"name": file, "url": urls[file], "slot": index}
			for index, file in visible if file in urls]}
	elif action == "keep_original":
		preset = _redraw_preset(preset)
		response["result"] = _keep_redraw_original(doc, edits, preset, source_group, slot, source)
	elif action in ("remove_result", "apply_result"):
		if not re.fullmatch(r"[0-9a-f]{32}", str(result_id or "")):
			frappe.throw("请选择有效的重绘结果。")
		result = edits.get("redraw_results", {}).get(result_id)
		if not result:
			frappe.throw("重绘结果已移除，请重新打开。")
		if action == "remove_result":
			del edits["redraw_results"][result_id]
		else:
			if result.get("original"):
				frappe.throw("这张图片已保留原图，无需应用重绘结果。")
			if result.get("combined"):
				frappe.throw("合并生成的图片已保存在重绘结果区。")
			group, index, source = (result[field] for field in ("group", "slot", "source"))
			_editable_image(doc, group, index, source)
			file = next(iter(_image_files({"attached_to_name": name, "name": result["name"]})), None)
			if not file:
				frappe.throw("重绘图片附件已不存在。")
			edits.setdefault("image_replacements", {}).setdefault(group, {})[str(index)] = file.name
			response = {"group": group, "image": {"name": file.name, "url": file.file_url, "slot": index}}
			result["applied"] = True
	else:
		frappe.throw("AI 绘图图片操作无效。")
	doc.workbench_edits = json.dumps(edits, ensure_ascii=False)
	doc.save()
	return {**response, "modified": doc.modified}


@frappe.whitelist(methods=["POST"])
def save_ozon_edited_image(name, modified, group, slot, source):
	doc = _capture(name, "write", for_update=True)
	_check_modified(doc, modified)
	edits = _editable_image(doc, group, slot, source)
	files = frappe.request.files.getlist("image")
	if len(files) != 1:
		frappe.throw("请选择一张编辑完成的图片。")
	file = _store_image(doc, *_read_image(files[0]))
	edits.setdefault("image_replacements", {}).setdefault(group, {})[str(cint(slot))] = file.name
	doc.workbench_edits = json.dumps(edits, ensure_ascii=False)
	doc.save()
	return {"modified": doc.modified, "image": {"name": file.name, "url": file.file_url, "slot": cint(slot)}}


@frappe.whitelist(methods=["POST"])
def save_ozon_detail_crop(name, modified, sources):
	doc = _capture(name, "write", for_update=True)
	_check_modified(doc, modified)
	if not doc.upload_complete:
		frappe.throw("请等待详情图上传完成后再裁切。")
	edits = frappe.parse_json(doc.workbench_edits or "{}")
	groups = frappe.parse_json(doc.image_groups or "{}")
	visible = _visible_image_slots({"detail": groups.get("detail", [])}, edits)["detail"]
	sources = frappe.parse_json(sources)
	if not visible or sources != [file for _, file in visible]:
		frappe.throw("详情图已变更，请重新打开裁切窗口。", frappe.TimestampMismatchError)
	uploads = frappe.request.files.getlist("images")
	if not 1 <= len(uploads) <= 20:
		frappe.throw("请保留 1 至 20 张详情图。")
	files = [_store_image(doc, *_read_image(upload)) for upload in uploads]
	edits["detail_images"] = [file.name for file in files]
	for key in ("removed_images", "image_replacements", "pasted_images"):
		if key in edits:
			edits[key].pop("detail", None)
	doc.workbench_edits = json.dumps(edits, ensure_ascii=False)
	doc.save()
	return {
		"modified": doc.modified,
		"images": [
			{"name": file.name, "url": file.file_url, "slot": slot} for slot, file in enumerate(files)
		],
	}


@frappe.whitelist(methods=["POST"])
def upload_ozon_sku_template(name, modified):
	doc = _capture(name, "write")
	_check_modified(doc, modified)
	files = frappe.request.files.getlist("template")
	if len(files) != 1:
		frappe.throw("请选择一个 Ozon 模板文件。")
	template, content = read_ozon_template(files[0])
	doc = _capture(name, "write", for_update=True)
	_check_modified(doc, modified)
	digest = get_content_hash(content)
	existing = frappe.db.get_value("File", {
		"attached_to_doctype": DOCTYPE, "attached_to_name": doc.name, "is_private": 1, "content_hash": digest,
		"file_url": ["like", "/private/files/%"],
	})
	if existing:
		template["file"] = existing
	else:
		template["file"] = frappe.get_doc(
			doctype="File", file_name=template["filename"], content=content, is_private=1,
			attached_to_doctype=DOCTYPE, attached_to_name=doc.name, folder=doc.image_folder,
		).insert(ignore_permissions=True).name
	edits = frappe.parse_json(doc.workbench_edits or "{}")
	# Re-uploading the same workbook reuses its File but is still a new upload.
	template["uploaded_at"] = now_datetime().strftime("%Y-%m-%d %H:%M:%S")
	edits["template"] = template
	doc.workbench_edits = json.dumps(edits, ensure_ascii=False)
	doc.save()
	return {"modified": doc.modified, "template": _template_with_download(doc, template)}


def _template_with_download(doc, template):
	if not template:
		return template
	template = {**template, "fields": with_ozon_field_defaults(template.get("fields", []))}
	if not template.get("file"):
		return template
	url = frappe.db.get_value("File", {
		"name": template["file"], "attached_to_doctype": DOCTYPE, "attached_to_name": doc.name,
		"is_private": 1, "file_url": ["like", "/private/files/%"],
	}, "file_url")
	return {**template, "file_url": url}


@frappe.whitelist(methods=["POST"])
def save_ozon_template_values(name, modified, updates):
	doc = _capture(name, "write", for_update=True)
	_check_modified(doc, modified)
	return _save_template_values(doc, frappe.parse_json(updates))


def _merge_sku_template_values(sku, values, translations=None, fields=()):
	current = sku.setdefault("template_values", {})
	price_fields = [field for field in fields if field.get("price_multiplier") and
		(field["source_key"] in values or field["key"] in values)]
	if price_fields:
		updated = {**current, **values}
		update_ozon_old_price(price_fields, updated)
		values = {**values, **{field["key"]: updated[field["key"]] for field in price_fields if field["key"] in updated}}
	stored = sku.get("ai_translations")
	if stored:
		for key, value in values.items():
			if value != current.get(key):
				stored.pop(key, None)
	current.update(values)
	if translations:
		sku.setdefault("ai_translations", {}).update(translations)


def _save_template_values(doc, updates, measurements=None, translations=None):
	edits = frappe.parse_json(doc.workbench_edits or "{}")
	groups = {key for key, _ in _active_skus(doc, edits)}
	fields = with_ozon_field_defaults((edits.get("template") or {}).get("fields", []))
	keys = {field["key"] for field in fields if field.get("media_role") != "primary"}
	if not isinstance(updates, dict) or updates.keys() - groups or any(
		not isinstance(values, dict) or values.keys() - keys or any(
			not isinstance(value, str) or len(value) > 32767 for value in values.values()
		) for values in updates.values()
	):
		frappe.throw("SKU 或模板字段已变更，或者字段内容过长。")
	skus = edits.setdefault("skus", {})
	for group, values in updates.items():
		_merge_sku_template_values(skus.setdefault(group, {}), values, (translations or {}).get(group), fields)
	for group, values in (measurements or {}).items():
		skus.setdefault(group, {}).setdefault("ai_measurements", {}).update(values)
	doc.workbench_edits = json.dumps(edits, ensure_ascii=False)
	doc.save()
	return {"modified": doc.modified}


@frappe.whitelist(methods=["GET", "POST"])
def download_filled_ozon_template(name):
	publish = getattr(getattr(frappe.local, "request", None), "method", None) == "POST"
	doc = _capture(name, "write" if publish else "read", for_update=publish)
	edits = frappe.parse_json(doc.workbench_edits or "{}")
	template = _template_with_download(doc, edits.get("template"))
	if not template or not template.get("file_url"):
		frappe.throw("请先上传 Ozon 原始模板。")
	groups = [group for group, _ in _active_skus(doc, edits)]
	if not groups:
		frappe.throw("当前商品没有可导出的 SKU。")
	sku_edits = edits.get("skus", {})
	media_fields = [field for field in template["fields"] if field.get("media_role")]
	video_keys = {field["key"] for field in template["fields"] if field.get("video_kind") == "video"}
	video_slots = frappe.parse_json(doc.get(VIDEO_FIELD) or "{}")
	public_videos = {file.name: get_url(file.file_url) for file in _stored_video_files(doc, public=True)} if video_keys and any(
		slot.startswith("template_sku_") for slot in video_slots
	) else {}
	has_primary = any(field["media_role"] == "primary" for field in media_fields)
	has_additional = any(field["media_role"] == "additional" for field in media_fields)
	has_rich = any(field["media_role"] == "rich" for field in media_fields)
	visible = _visible_image_slots(frappe.parse_json(doc.image_groups or "{}"), edits)
	sku_media = [ozon_sku_template_images(visible, group) for group in groups]
	required = set()
	for main, detail in sku_media:
		if has_additional:
			required.update(main)
		elif has_primary:
			required.update(main[:1])
		if has_rich:
			required.update(detail)
	images = _image_files({"attached_to_name": name, "name": ["in", sorted(required)]}) if required else []
	if required - {image.name for image in images}:
		frappe.throw("部分主图或详情图附件已变更，请刷新商品后再下载模板。")
	values = []
	for group in groups:
		row = dict(sku_edits.get(group, {}).get("template_values", {}))
		for key, file in video_slots.get(f"template_{group}", {}).items():
			if key in video_keys and file in public_videos and not (row.get(key) or "").strip():
				row[key] = public_videos[file]
		row.setdefault("name", doc.product_title or doc.source_title)
		values.append(row)
	# Validate the saved rich text before publishing any JPEG copies.
	for index, row in enumerate(values, 1):
		for field in media_fields:
			if field["media_role"] == "rich":
				key = field["key"]
				row[key] = combine_ozon_rich_content(row.get(key, ""), [], index, field["label"])
	urls = ozon_export_image_urls(doc, images, publish=publish)
	if required - urls.keys():
		frappe.throw("请从工作台按下「下载 Ozon 模板」，生成主图和详情图链接。")
	for index, (row, (main, detail)) in enumerate(zip(values, sku_media, strict=True), 1):
		primary_url = urls.get(main[0], "") if has_primary and main else ""
		for field in media_fields:
			key = field["key"]
			if field["media_role"] == "primary":
				row[key] = primary_url
			elif field["media_role"] == "additional":
				row[key] = ozon_additional_image_links(field, [urls[file] for file in main[int(has_primary):]],
					row.get(key) or "", primary_url, index)
			elif detail:
				row[key] = combine_ozon_rich_content(row[key], [urls[file] for file in detail], index, field["label"])
	file = frappe.get_doc("File", template["file"])
	content = export_ozon_template(file.get_content(), values, template["fields"])
	frappe.response.update(type="download", filecontent=content,
		content_type="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
		filename=template["filename"].rsplit(".", 1)[0] + "_已填写.xlsx")


@frappe.whitelist(methods=["POST"])
def save_ozon_capture_sku(name, modified, group, sku_name="", price="", template_values=None):
	doc = _capture(name, "write", for_update=True)
	_check_modified(doc, modified)
	edits = frappe.parse_json(doc.workbench_edits or "{}")
	if group not in {key for key, _ in _active_skus(doc, edits)}:
		frappe.throw("SKU 已变更，请刷新后再试。")
	sku = edits.setdefault("skus", {}).setdefault(group, {})
	sku.update(name=_text(sku_name, 140), price=_text(price, 80))
	if template_values is not None:
		values = frappe.parse_json(template_values)
		fields = with_ozon_field_defaults((edits.get("template") or {}).get("fields", []))
		if not isinstance(values, dict) or values.keys() - {field["key"] for field in fields
			if field.get("media_role") != "primary"} or any(
			not isinstance(value, str) or len(value) > 50000 for value in values.values()
		):
			frappe.throw("模板字段已变更或内容过长，请核对后重试。")
		_merge_sku_template_values(sku, values, fields=fields)
	doc.workbench_edits = json.dumps(edits, ensure_ascii=False)
	doc.save()
	return {"modified": doc.modified, "sku": {"group": group, **sku}}


@frappe.whitelist(methods=["POST"])
def remove_ozon_capture_sku(name, modified, group):
	from ..ozon_capture_ai_task.ozon_capture_ai_task import active_task

	doc = _capture(name, "write", for_update=True)
	_check_modified(doc, modified)
	edits = frappe.parse_json(doc.workbench_edits or "{}")
	if group not in {key for key, _ in _active_skus(doc, edits)}:
		frappe.throw("SKU 已变更，请刷新后再试。")
	if active_task(name, "product_ai"):
		frappe.throw("请等商品 AI 处理完成后再移除 SKU。")
	edits.setdefault("removed_skus", []).append(group)
	doc.workbench_edits = json.dumps(edits, ensure_ascii=False)
	doc.save()
	return {"modified": doc.modified}


@frappe.whitelist(methods=["POST"])
def replace_ozon_sku_original(name, modified, group, source_group, source_slot, source):
	doc = _capture(name, "write", for_update=True)
	_check_modified(doc, modified)
	edits = frappe.parse_json(doc.workbench_edits or "{}")
	if group not in {key for key, _ in _active_skus(doc, edits)}:
		frappe.throw("SKU 已变更，请刷新后再试。")
	if source_group not in PRODUCT_GALLERIES or not re.fullmatch(r"[0-9]+", str(source_slot)):
		frappe.throw("请选择当前商品的原始主图、详情图或评论图。")
	groups = frappe.parse_json(doc.image_groups or "{}")
	if not source or dict(_original_product_image_slots(groups)[source_group]).get(cint(source_slot)) != source:
		frappe.throw("原始图片已变更，请刷新后再试。", frappe.TimestampMismatchError)
	files = _image_files({"attached_to_name": name, "name": source})
	if not files:
		frappe.throw("所选图片已变更，请刷新后再试。")
	edits.setdefault("sku_original_images", {})[group] = source
	for field in ("image_replacements", "removed_images"):
		edits.get(field, {}).pop(group, None)
	doc.workbench_edits = json.dumps(edits, ensure_ascii=False)
	doc.save()
	url = ozon_export_image_urls(doc, files).get(source)
	return {"modified": doc.modified, "image": {"name": source, "url": files[0].file_url, "export_url": url, "slot": 0}}


@frappe.whitelist(methods=["POST"])
def delete_ozon_capture(name, modified):
	doc = _capture(name, "delete", for_update=True)
	_check_modified(doc, modified)
	folder = doc.image_folder
	doc.delete(delete_permanently=True)
	if folder and frappe.db.exists("File", folder) and not frappe.db.exists("File", {"folder": folder}):
		frappe.delete_doc("File", folder, ignore_permissions=True, delete_permanently=True)


def _check_modified(doc, modified):
	if not modified or get_datetime(modified) != get_datetime(doc.modified):
		frappe.throw("商品记录有更新，请刷新后再试。", frappe.TimestampMismatchError)
