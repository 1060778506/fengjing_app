import hashlib
import io
import json
import re
from datetime import timedelta
from decimal import Decimal, InvalidOperation
from urllib.parse import urlsplit

import frappe
from frappe.model.document import Document
from frappe.utils import cint, get_datetime, now_datetime
from frappe.utils.file_manager import check_max_file_size, get_content_hash, get_max_file_size
from PIL import Image, UnidentifiedImageError

DOCTYPE = "Fengjing Product Capture"
MAX_IMAGES = 20
PUSH_BUSY = {"排队中", "推送中"}
PUSH_STALE_AFTER = timedelta(minutes=30)
FOLDER_ROOT = "商品采集图片"
IMAGE_SUFFIXES = {"JPEG": "jpg", "PNG": "png", "WEBP": "webp", "GIF": "gif"}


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


def _uploaded_images():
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
		if digest not in seen:
			images.append((content, digest, suffix))
			seen.add(digest)
	return images


def _images(name):
	return frappe.get_all("File", filters={
		"attached_to_doctype": DOCTYPE, "attached_to_name": name, "is_folder": 0,
		"is_private": 1, "file_url": ["like", "/private/files/%"],
	}, fields=["name", "file_name", "file_url", "content_hash"], order_by="creation asc, name asc")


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
		frappe.get_doc(
			doctype="File", file_name=f"{digest[:16]}.{suffix}", content=content, is_private=1,
			attached_to_doctype=DOCTYPE, attached_to_name=doc.name, folder=doc.image_folder,
		).insert(ignore_permissions=True)
		prior.add(digest)
	return {"name": doc.name, "created": not existing, "image_count": len(prior)}


@frappe.whitelist(methods=["GET"])
def list_captures(search=None, platform=None, page=1):
	filters = {"platform": platform} if platform else {}
	needle = _text(search, 100)
	or_filters = [[field, "like", f"%{needle}%"] for field in ("source_title", "source_product_id", "market")] if needle else None
	page = max(1, min(cint(page), 10000))
	rows = frappe.get_list(
		DOCTYPE, fields=["name", "source_title", "platform", "market", "source_product_id", "captured_at", "push_status"],
		filters=filters, or_filters=or_filters, limit_start=(page - 1) * 30, limit_page_length=31,
		order_by="captured_at desc, name desc",
	)
	return {"rows": rows[:30], "more": len(rows) > 30, "page": page}


@frappe.whitelist(methods=["GET"])
def get_capture(name):
	from .shopify_push import shopify_stores

	doc = frappe.get_doc(DOCTYPE, name)
	doc.check_permission("read")
	fields = (
		"name", "modified", "source_title", "source_product_id", "market", "platform", "source_url",
		"source_price", "source_currency", "publish_title", "publish_sku", "publish_price",
		"publish_description", "push_status", "push_message",
	)
	record = {field: doc.get(field) for field in fields}
	if doc.push_status in PUSH_BUSY and not push_active(doc):
		record.update(push_status="失败", push_message="上次推送超时，可以重新推送。")
	return {"record": record, "images": [
		{"name": row.name, "file_url": row.file_url} for row in _images(doc.name)
	], "stores": shopify_stores(), "shopify": {
		store: {"product_id": value.get("product_id"), "admin_url": value.get("admin_url")}
		for store, value in json.loads(doc.shopify_state or "{}").items()
	}}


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
