import hashlib
import io
import json
import re
from datetime import timedelta
from decimal import Decimal, InvalidOperation
from urllib.parse import urlsplit
from uuid import uuid4

import frappe
from frappe import defaults
from frappe.model.document import Document
from frappe.utils import cint, get_datetime, now_datetime
from frappe.utils.file_manager import check_max_file_size, get_content_hash, get_max_file_size
from PIL import Image, UnidentifiedImageError

from .shopify_taxonomy import CHINESE, category_paths, search_category_ids

DOCTYPE = "Fengjing Product Capture"
MAX_IMAGES = 20
MAX_SKUS = 100
PUSH_BUSY = {"排队中", "推送中"}
PUSH_STALE_AFTER = timedelta(minutes=30)
FOLDER_ROOT = "商品采集图片"
MANUAL_PLATFORM = "manual"
IMAGE_GROUPS = ("main", "detail")
IMAGE_SUFFIXES = {"JPEG": "jpg", "PNG": "png", "WEBP": "webp", "GIF": "gif"}
AI_PROMPT_KEYS = {
	"product_quantity": "fengjing_product_capture_ai_quantity_prompt",
	"sku_details": "fengjing_product_capture_ai_prompt",
}
MAX_AI_PROMPT_LENGTH = 12000


class FengjingProductCapture(Document):
	pass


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


def _images(name):
	return frappe.get_all("File", filters={
		"attached_to_doctype": DOCTYPE, "attached_to_name": name, "is_folder": 0,
		"is_private": 1, "file_url": ["like", "/private/files/%"],
	}, fields=["name", "file_name", "file_url", "content_hash"], order_by="creation asc, name asc")


def _insert_image(doc, content, digest, suffix):
	return frappe.get_doc(
		doctype="File", file_name=f"{digest[:16]}.{suffix}", content=content, is_private=1,
		attached_to_doctype=DOCTYPE, attached_to_name=doc.name, folder=doc.image_folder,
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
			"name_zh": _text(row.get("name_zh", saved.get("name_zh")), 140), **_fixed_sku_fields(key, saved)}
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
			and not any(entry[field] for field in ("name", "name_zh", "length", "width", "height", "weight"))
			and not Decimal(entry["price"] or "0")
		)
		normalized.append(entry)
	return normalized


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
	if not title:
		frappe.throw("请填写商品标题。")

	name = _text(data.get("name"), 140)
	doc = frappe.get_doc(DOCTYPE, name, for_update=True) if name else frappe.new_doc(DOCTYPE)
	doc.check_permission("write" if name else "create")
	if name:
		if doc.platform != MANUAL_PLATFORM:
			frappe.throw("请选择手工新建的商品。")
		if push_active(doc):
			frappe.throw("这款商品正在推送，请等候结果。")
		if not data.get("modified") or get_datetime(data["modified"]) != get_datetime(doc.modified):
			frappe.throw("商品已更新，请重新打开后再编辑。", frappe.TimestampMismatchError)

	attached = _images(name) if name else []
	known_names = {row.name for row in attached}
	sku_rows = _sku_rows(data["sku_rows"], doc) if "sku_rows" in data else None
	groups = [*IMAGE_GROUPS, *(f"sku_{row['id']}" for row in sku_rows or [])]
	grouped = {}
	uploads = _manual_image_uploads(frappe.request.files, groups, data.get("image_upload_groups"))
	for group in groups:
		retained = data.get(f"{group}_images", [])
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
		identity = uuid4().hex
		doc.update({
			"identity_key": identity, "platform": MANUAL_PLATFORM, "market": "自建",
			"source_product_id": identity, "captured_at": now_datetime(),
			"image_folder": _folder(_folder("Home", FOLDER_ROOT), f"手工-{identity}"),
		})
	doc.update({
		"source_title": title, "product_category": category,
		"source_title_zh": _text(data.get("title_zh", doc.source_title_zh), 140),
		"shopify_category_id": category_id,
		"shopify_collection_id": collection_id,
		"shopify_collection_store": collection_store if collection_id else "",
		"shopify_collection_title": _text(data.get("collection_title", doc.shopify_collection_title), 140) if collection_id else "",
		"collection_title_zh": _text(data.get("collection_title_zh", doc.collection_title_zh), 140),
		"description_zh": _text(data.get("description_zh"), 50000), "description_en": english,
		"natural_language": _text(data.get("natural_language", doc.natural_language), 50000),
		"publish_title": title, "publish_description": english,
	})
	if not name:
		doc.insert()
	by_hash = {row.content_hash: row.name for row in attached}
	for group in groups:
		for content, digest, suffix in uploads[group]:
			if digest not in by_hash:
				by_hash[digest] = _insert_image(doc, content, digest, suffix).name
			image_name = by_hash[digest]
			if image_name not in grouped[group]:
				grouped[group].append(image_name)
	if sku_rows is None:
		previous_groups = frappe.parse_json(doc.image_groups or "{}")
		previous_groups.update(grouped)
		grouped = previous_groups
	doc.image_groups = json.dumps(grouped)
	doc.save()
	return {"name": doc.name}


@frappe.whitelist(methods=["GET"])
def list_captures(search=None, platform=None, page=1):
	filters = {"platform": platform} if platform else {}
	needle = _text(search, 100)
	or_filters = [[field, "like", f"%{needle}%"] for field in (
		"source_title", "source_title_zh", "source_product_id", "market", "product_category",
	)] if needle else None
	if CHINESE.search(needle):
		category_ids = search_category_ids(needle)
		if category_ids:
			or_filters.append(["shopify_category_id", "in", category_ids])
	page = max(1, min(cint(page), 10000))
	rows = frappe.get_list(
		DOCTYPE, fields=["name", "source_title", "source_title_zh", "platform", "market", "source_product_id", "product_category",
			"shopify_category_id", "captured_at", "push_status"],
		filters=filters, or_filters=or_filters, limit_start=(page - 1) * 30, limit_page_length=31,
		order_by="captured_at desc, name desc",
	)
	for row in rows:
		if row.shopify_category_id:
			row.product_category = category_paths("zh-CN").get(row.shopify_category_id, row.product_category)
	return {"rows": rows[:30], "more": len(rows) > 30, "page": page}


@frappe.whitelist(methods=["GET"])
def get_capture(name):
	from .shopify_push import shopify_stores

	doc = frappe.get_doc(DOCTYPE, name)
	doc.check_permission("read")
	fields = (
		"name", "modified", "source_title", "source_title_zh", "source_product_id", "market", "platform", "source_url",
		"source_price", "source_currency", "publish_title", "publish_sku", "publish_price",
		"publish_description", "push_status", "push_message", "product_category", "shopify_category_id",
		"shopify_collection_id", "shopify_collection_title", "shopify_collection_store", "collection_title_zh",
		"description_zh", "description_en", "natural_language",
	)
	record = {field: doc.get(field) for field in fields}
	if doc.shopify_category_id:
		record["product_category"] = category_paths("zh-CN").get(doc.shopify_category_id, doc.product_category)
	if doc.push_status in PUSH_BUSY and not push_active(doc):
		record.update(push_status="失败", push_message="上次推送超时，可以重新推送。")
	images = {row.name: {"name": row.name, "file_url": row.file_url} for row in _images(doc.name)}
	image_groups = frappe.parse_json(doc.image_groups or "{}")
	return {"record": record, "sku_rows": manual_sku_rows(doc),
		"images": list(images.values()), "image_groups": {
		group: [images[file_name] for file_name in group_items if file_name in images]
		for group, group_items in image_groups.items()
	}, "stores": shopify_stores(), "shopify": {
		store: {"product_id": value.get("product_id"), "admin_url": value.get("admin_url")}
		for store, value in json.loads(doc.shopify_state or "{}").items()
	}}


@frappe.whitelist(methods=["GET"])
def get_ai_prompt(sections=0):
	frappe.has_permission(DOCTYPE, "read", throw=True)
	saved = defaults.get_defaults_for(frappe.session.user)
	prompts = {field: saved.get(key) or "" for field, key in AI_PROMPT_KEYS.items()}
	return prompts if cint(sections) else prompts["sku_details"]


@frappe.whitelist(methods=["POST"])
def save_ai_prompt(prompt=None, product_quantity=None, sku_details=None):
	frappe.has_permission(DOCTYPE, "read", throw=True)
	prompts = {
		field: str(value)
		for field, value in {"product_quantity": product_quantity, "sku_details": sku_details if sku_details is not None else prompt}.items()
		if value is not None
	}
	if any(len(value) > MAX_AI_PROMPT_LENGTH for value in prompts.values()):
		frappe.throw(f"每项提示词最多可以保存 {MAX_AI_PROMPT_LENGTH} 个字符。")
	for field, value in prompts.items():
		defaults.set_user_default(AI_PROMPT_KEYS[field], value if value.strip() else None)


@frappe.whitelist(methods=["GET"])
def workbench_options():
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
	return {"stores": shopify_stores(), "models": models}


def push_active(doc):
	return bool(doc.push_status in PUSH_BUSY and doc.push_requested_at
		and get_datetime(doc.push_requested_at) > now_datetime() - PUSH_STALE_AFTER)


@frappe.whitelist(methods=["POST"])
def save_draft(name, modified, title, description=None, sku=None, price=None):
	doc = frappe.get_doc(DOCTYPE, name, for_update=True)
	doc.check_permission("write")
	if push_active(doc):
		frappe.throw("这条记录正在推送，请等候结果。")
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
