"""Server operations for the business idea board."""

import json
from io import BytesIO

import frappe
from PIL import Image
from frappe import _
from frappe.utils.file_manager import get_max_file_size


DOCTYPE = "Fengjing Business Idea"
STATUSES = ("收集箱", "待评估", "待做", "进行中", "已完成")
PRIORITIES = ("普通", "重要", "紧急")
FIELDS = ("title", "details", "status", "priority")

IMAGE_MARK = "[图片]"
IMAGE_TYPES = {"PNG": "png", "JPEG": "jpg", "WEBP": "webp", "GIF": "gif"}


def _check(permission, doc=None):
	if doc:
		doc.check_permission(permission)
	elif not frappe.has_permission(DOCTYPE, permission):
		frappe.throw(_("没有操作经营蓝图的权限"), frappe.PermissionError)


def _attachments(names):
	# Only resolve private files attached to the visible cards, never arbitrary URLs.
	if not names:
		return {}
	rows = frappe.get_all("File", filters={
		"attached_to_doctype": DOCTYPE, "attached_to_name": ["in", names],
		"attached_to_field": "detail_images", "is_private": 1,
	}, fields=["name", "file_url", "attached_to_name"])
	return {(row.attached_to_name, row.name): row.file_url for row in rows
		if (row.file_url or "").startswith("/private/files/")}


def _body(doc, files):
	text = doc.details or ""
	parts, cursor = [], 0
	for offset, name in json.loads(doc.detail_images or "[]"):
		url = files.get((doc.name, name))
		if url and offset >= cursor and text.startswith(IMAGE_MARK, offset):
			parts.extend([text[cursor:offset], {"name": name, "url": url}])
			cursor = offset + len(IMAGE_MARK)
	return [*parts, text[cursor:]]


def _description(parts):
	chunks, positions, offset = [], [], 0
	for part in parts:
		if isinstance(part, str):
			chunks.append(part)
			offset += len(part)
		elif isinstance(part, dict):
			positions.append((offset, part))
			chunks.append(IMAGE_MARK)
			offset += len(IMAGE_MARK)
		else:
			frappe.throw(_("说明格式不正确"))
	return "".join(chunks), positions


def _upload_image(doc, key, remaining):
	upload = frappe.request.files.get(key)
	if not upload:
		frappe.throw(_("未收到图片，请重新粘贴"))
	limit = min(get_max_file_size(), remaining)
	content = upload.read(limit + 1)
	if len(content) > limit:
		frappe.throw(_("图片超出站点上传限制"))
	try:
		with Image.open(BytesIO(content), formats=list(IMAGE_TYPES)) as image:
			extension = IMAGE_TYPES[image.format]
			image.verify()
	except (OSError, ValueError, SyntaxError, Image.DecompressionBombError):
		frappe.throw(_("请粘贴有效的 PNG、JPEG、WebP 或 GIF 图片"))
	return frappe.get_doc({
		"doctype": "File", "attached_to_doctype": DOCTYPE, "attached_to_name": doc.name,
		"attached_to_field": "detail_images", "is_private": 1,
		"file_name": f"idea-{frappe.generate_hash(length=16)}.{extension}", "content": content,
	}).insert()


def _save_images(doc, positions):
	files = _attachments([doc.name])
	old = {name for _, name in json.loads(doc.detail_images or "[]") if (doc.name, name) in files}
	uploads, saved = {}, []
	remaining = 50 * 1024 * 1024
	for offset, part in positions:
		key = part.get("upload")
		if isinstance(key, str) and key.startswith("image_"):
			if key not in uploads:
				file = _upload_image(doc, key, remaining)
				remaining -= file.file_size
				uploads[key] = file.name
				files[doc.name, file.name] = file.file_url
			name = uploads[key]
		else:
			name = part.get("name")
			if not isinstance(name, str) or name not in old:
				frappe.throw(_("说明图片已失效，请重新打开卡片"))
		saved.append((offset, name))
	if saved or doc.detail_images:
		doc.db_set("detail_images", json.dumps(saved) if saved else "", update_modified=False)
	for name in old - {name for _, name in saved}:
		frappe.delete_doc("File", name, ignore_permissions=True)
	return files


def _normalize(data):
	if isinstance(data, str):
		data = frappe.parse_json(data)
	data = data or {}
	if not isinstance(data, dict):
		frappe.throw(_("卡片数据格式不正确"))
	result = {field: data.get(field) for field in FIELDS}
	result["title"] = str(result["title"] or "").strip()
	result["details"] = str(result["details"] or "").strip()
	result["status"] = result["status"] or STATUSES[0]
	result["priority"] = result["priority"] or PRIORITIES[0]
	if not result["title"]:
		frappe.throw(_("请填写想法标题"))
	if result["status"] not in STATUSES or result["priority"] not in PRIORITIES:
		frappe.throw(_("状态或优先级不正确"))
	positions = None
	if "body" in data:
		if not isinstance(data["body"], list):
			frappe.throw(_("说明格式不正确"))
		result["details"], positions = _description(data["body"])
	return result, positions


def _as_card(doc, files):
	return {
		"id": doc.name,
		"label": doc.title,
		"description": doc.details or "",
		"body": _body(doc, files),
		"column": doc.status,
		"priority": doc.priority or "普通",
		"creation": str(doc.creation)[:16] if doc.creation else "",
		"modified": str(doc.modified)[:16] if doc.modified else "",
	}


@frappe.whitelist()
def get_cards():
	_check("read")
	docs = frappe.get_list(
		DOCTYPE,
		fields=["name", *FIELDS, "detail_images", "creation", "modified"],
		order_by="sort_order asc, creation asc",
		limit_page_length=0,
	)
	files = _attachments([doc.name for doc in docs if doc.detail_images])
	return [_as_card(doc, files) for doc in docs]


@frappe.whitelist(methods=["POST"])
def save_card(data, name=None):
	values, positions = _normalize(data)
	if name:
		doc = frappe.get_doc(DOCTYPE, name, for_update=True)
		_check("write", doc)
		if positions is None and doc.detail_images and values["details"] != doc.details:
			frappe.throw(_("经营蓝图已更新，请刷新后再编辑图文说明"))
		# Column changes go through move_card so every affected order is saved.
		values.pop("status")
		doc.update(values)
		doc.save()
	else:
		_check("create")
		last = frappe.get_list(
			DOCTYPE,
			filters={"status": values["status"]},
			fields=["sort_order"],
			order_by="sort_order desc",
			limit_page_length=1,
		)
		order = (last[0].sort_order if last else 0) + 10
		doc = frappe.get_doc({"doctype": DOCTYPE, **values, "sort_order": order})
		doc.insert()
	files = _save_images(doc, positions) if positions is not None else _attachments([doc.name])
	return _as_card(doc, files)


@frappe.whitelist()
def move_card(name, column, before=None):
	if before in ("", "null", "None"):
		before = None
	if column not in STATUSES:
		frappe.throw(_("目标列不正确"))
	doc = frappe.get_doc(DOCTYPE, name)
	_check("write", doc)
	old_column = doc.status
	# Lock board rows while rebuilding order to avoid overlapping drags losing positions.
	frappe.db.sql(
		"SELECT name FROM `tabFengjing Business Idea` WHERE status IN %s FOR UPDATE",
		((old_column, column),),
	)
	def names_for(status):
		return [row.name for row in frappe.get_list(
			DOCTYPE,
			filters={"status": status},
			fields=["name"],
			order_by="sort_order asc, creation asc",
			limit_page_length=0,
		)]

	old_names = [item for item in names_for(old_column) if item != name]
	new_names = old_names if column == old_column else names_for(column)
	if before and before not in new_names:
		frappe.throw(_("目标卡片不在指定列中，请刷新后重试"))
	position = new_names.index(before) if before else len(new_names)
	new_names.insert(position, name)
	if old_column != column:
		doc.status = column
		doc.save()
	groups = ((column, new_names),) if old_column == column else ((old_column, old_names), (column, new_names))
	for status, names in groups:
		for index, item in enumerate(names, 1):
			frappe.db.set_value(DOCTYPE, item, "sort_order", index * 10, update_modified=False)
	return {"name": name, "column": column, "modified": str(doc.modified)[:16] if doc.modified else ""}


@frappe.whitelist()
def delete_card(name):
	doc = frappe.get_doc(DOCTYPE, name)
	_check("delete", doc)
	frappe.delete_doc(DOCTYPE, name)
	return {"name": name}
