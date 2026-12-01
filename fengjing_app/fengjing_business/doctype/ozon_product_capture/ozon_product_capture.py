import hashlib
import json
import re

import frappe
from frappe.model.document import Document
from frappe.utils import cint, get_datetime
from frappe.utils.file_manager import get_max_file_size

from ..fengjing_product_capture.fengjing_product_capture import (
	CAPTURE_JSON_LIMIT,
	DRAFT_KEY,
	_capture_image_plan,
	_capture_sku_id,
	_folder,
	_images,
	_insert_image,
	_text,
	_uploaded_images,
	_url,
)


DOCTYPE = "Ozon Product Capture"
FOLDER_ROOT = "Ozon 商品采集图片"
CAPTURE_EVENT = "fengjing_ozon_product_capture"
SOURCE_FIELDS = ("identity_key", "source_site", "source_product_id", "source_title", "source_url", "raw_json")


class OzonProductCapture(Document):
	def validate(self):
		if self.flags.capture_upload:
			return
		protected_fields = (*SOURCE_FIELDS, "upload_complete", "image_folder", "image_groups")
		if self.is_new() or any(self.has_value_changed(field) for field in protected_fields):
			frappe.throw("采集原始资料和图片由采集接口写入。")


def _capture(name, permission, *, for_update=False):
	if not re.fullmatch(r"[0-9a-f]{64}", str(name or "")):
		frappe.throw("商品采集编号无效。")
	doc = frappe.get_doc(DOCTYPE, name, for_update=for_update)
	doc.check_permission(permission)
	if doc.owner != frappe.session.user:
		frappe.throw("只能处理自己采集的商品。", frappe.PermissionError)
	return doc


def _upload_progress(doc, plan, images):
	pending = [
		{"group": group, "index": index, "url": url}
		for group, urls in plan.items()
		for index, url in enumerate(urls)
		if not doc.upload_complete and index >= len(images.get(group, []))
	]
	return {"name": doc.name, "complete": bool(doc.upload_complete),
		"max_file_size": get_max_file_size(), "pending": pending}


def _upload_state(doc):
	data = frappe.parse_json(doc.raw_json)
	plan = _capture_image_plan(data, doc.name)
	images = frappe.parse_json(doc.image_groups or "{}")
	if doc.upload_complete and "review" not in images:
		plan.pop("review", None)
	return plan, images


@frappe.whitelist(methods=["POST"])
def begin_ozon_capture(capture_id, product):
	frappe.has_permission(DOCTYPE, "create", throw=True)
	if not DRAFT_KEY.fullmatch(str(capture_id or "")):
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
		return _upload_progress(doc, *_upload_state(doc))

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
		return _upload_progress(doc, *_upload_state(doc))
	frappe.publish_realtime(CAPTURE_EVENT, {"name": doc.name}, user=owner, after_commit=True)
	return _upload_progress(doc, plan, {})


@frappe.whitelist(methods=["POST"])
def upload_ozon_capture_image(name, group, index):
	doc = _capture(name, "write", for_update=True)
	plan, images = _upload_state(doc)
	if not re.fullmatch(r"[0-9]+", str(index)):
		frappe.throw("图片位置无效。")
	index = cint(index, default=-1)
	if group not in plan or not 0 <= index < len(plan[group]):
		frappe.throw("图片分组或位置无效。")
	slots = images.setdefault(group, [])
	if index < len(slots):
		return {"name": slots[index]}
	if doc.upload_complete or index != len(slots):
		frappe.throw("请重新读取进度，再按顺序上传图片。")
	files = frappe.request.files.getlist("image")
	if len(files) != 1:
		frappe.throw("每次请选择一张图片。")
	content, digest, suffix = _uploaded_images(files)[0]
	existing = next((row.name for row in _images(doc.name, DOCTYPE) if row.content_hash == digest), None)
	file_name = existing or _insert_image(doc, content, digest, suffix).name
	slots.append(file_name)
	doc.image_groups = json.dumps(images)
	doc.flags.capture_upload = True
	doc.save()
	return {"name": file_name}


@frappe.whitelist(methods=["POST"])
def finish_ozon_capture(name):
	doc = _capture(name, "write", for_update=True)
	if not doc.upload_complete:
		if _upload_progress(doc, *_upload_state(doc))["pending"]:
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
		"name", "source_title", "product_title", "source_site", "source_product_id", "upload_complete", "creation",
	], or_filters=[[field, "like", f"%{needle}%"] for field in (
		"source_title", "product_title", "source_product_id",
	)] if needle else None, order_by="creation desc, name desc", limit_start=(page - 1) * 30, limit_page_length=31)
	return {"rows": rows[:30], "more": len(rows) > 30, "page": page}


@frappe.whitelist(methods=["GET"])
def get_ozon_capture(name):
	doc = _capture(name, "read")
	plan, groups = _upload_state(doc)
	files = {row.name: {"name": row.name, "url": row.file_url} for row in _images(name, DOCTYPE)}
	data = frappe.parse_json(doc.raw_json)
	skus = [{
		"name": _text(row.get("name"), 140),
		"price": _text(row.get("rawPrice") or row.get("foreignRegularPrice") or row.get("price"), 80),
		"group": f"sku_{_capture_sku_id(name, index)}",
	} for index, row in enumerate(data.get("skus", []))]
	return {
		"record": {key: doc.get(key) for key in (
			"name", "source_title", "product_title", "notes", "source_site", "source_product_id",
			"source_url", "upload_complete", "creation", "modified",
		)},
		"can_delete": doc.has_permission("delete"),
		"can_edit": doc.has_permission("write"),
		"upload": {"expected": sum(map(len, plan.values())),
			"received": sum(min(len(urls), len(groups.get(group, []))) for group, urls in plan.items())},
		"images": {group: [files[file] for file in names if file in files] for group, names in groups.items()},
		"skus": skus,
		"raw_json": doc.raw_json,
	}


@frappe.whitelist(methods=["POST"])
def save_ozon_capture_details(name, modified, title="", notes=""):
	doc = _capture(name, "write", for_update=True)
	_check_modified(doc, modified)
	doc.product_title = _text(title, 140)
	doc.notes = _text(notes, 2000)
	doc.save()
	return {"name": doc.name, "modified": doc.modified, "product_title": doc.product_title, "notes": doc.notes}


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
