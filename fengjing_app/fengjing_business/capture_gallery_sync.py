import hashlib
import json
from pathlib import PurePath

import frappe
from frappe.utils import get_datetime

from .capture_search import json_object
from .doctype.fengjing_product_capture import fengjing_product_capture as b2b
from .doctype.ozon_product_capture import ozon_product_capture as ozon


EVENT = "fengjing_capture_gallery_sync"
GALLERIES = {"detail": "详情图", "review": "评论图"}
TARGET_TYPES = {b2b.DOCTYPE: ozon.DOCTYPE, ozon.DOCTYPE: b2b.DOCTYPE}


def _source_key(doc):
	raw = json_object(doc.raw_json)
	mode = "b2b" if doc.doctype == b2b.DOCTYPE else "ozon"
	if raw.get("captureMode") != mode or not raw.get("siteKey") or not doc.source_product_id:
		return None
	return str(raw["siteKey"]), doc.source_product_id


def _target_block_reason(doc):
	if not doc.has_permission("write"):
		return "没有对应商品的编辑权限。"
	if doc.doctype == ozon.DOCTYPE:
		if (json_object(doc.workbench_edits).get("template") or {}).get("file"):
			return "对应 Ozon 商品已上传模板。"
	elif b2b.active_shopify_links(doc) or b2b.shopify_push_label(doc) == "已推送":
		return "对应 B2B 商品已推送到 Shopify。"
	elif b2b.push_active(doc):
		return "对应 B2B 商品正在推送到 Shopify。"
	if not doc.upload_complete:
		return "对应商品还在采集上传中。"
	return ""


def _target(source):
	key = _source_key(source)
	if not key or source.owner != frappe.session.user:
		return None, "当前商品没有可匹配的来源编号。"
	if not source.upload_complete:
		return None, "当前商品还在采集上传中。"
	doctype = TARGET_TYPES[source.doctype]
	if not frappe.has_permission(doctype, "read"):
		return None, "没有对应工作台的查看权限。"
	candidates = frappe.get_list(doctype, filters={"owner": source.owner, "source_product_id": key[1]},
		fields=["name", "raw_json"], limit_page_length=0)
	mode = "b2b" if doctype == b2b.DOCTYPE else "ozon"
	matches = []
	for row in candidates:
		raw = json_object(row.raw_json)
		if raw.get("captureMode") == mode and raw.get("siteKey") == key[0]:
			matches.append(row.name)
	if len(matches) != 1:
		return None, "有多条对应商品，无法确定同步目标。" if matches else "没有找到对应的商品。"
	return frappe.get_doc(doctype, matches[0]), ""


def gallery_sync_status(source):
	target, reason = _target(source)
	if target:
		reason = _target_block_reason(target)
	return {"enabled": not reason, "reason": reason,
		"name": target.name if target else None, "modified": target.modified if target else None}


@frappe.whitelist(methods=["GET"])
def get_gallery_sync_status(source_type, name):
	return gallery_sync_status(_read_source(source_type, name))


def _read_source(doctype, name):
	if doctype not in TARGET_TYPES:
		frappe.throw("商品采集来源无效。")
	source = frappe.get_doc(doctype, name)
	source.check_permission("read")
	if source.owner != frappe.session.user:
		frappe.throw("只能同步自己采集的商品。", frappe.PermissionError)
	return source


def _gallery_names(doc, group):
	groups = json_object(doc.image_groups)
	if doc.doctype == b2b.DOCTYPE:
		return groups.get(group, [])
	edits = json_object(doc.workbench_edits)
	return [name for _, name in ozon._visible_image_slots({group: groups.get(group, [])}, edits)[group]]


def _copy_gallery(source, target, group, names):
	sources = {row.name: row for row in b2b._images(source.name, source.doctype)}
	existing = {row.file_name: row for row in b2b._images(target.name, target.doctype)}
	copied = []
	for index, name in enumerate(names):
		row = sources.get(name)
		if not row:
			frappe.throw("有图片附件已变更，请刷新后重试。")
		suffix = PurePath(row.file_name).suffix.lstrip(".").lower()
		if suffix not in {"jpg", "jpeg", "png", "webp", "gif"}:
			frappe.throw("有图片格式无法同步。")
		key = hashlib.sha256(f"{source.doctype}:{source.name}:{group}:{index}:{name}".encode()).hexdigest()
		file_name = f"gallery-sync-{key}.{suffix}"
		saved = existing.get(file_name)
		if not saved:
			content = frappe.get_doc("File", name).get_content()
			saved = b2b._insert_image(target, content, row.content_hash, suffix, file_name=file_name)
			existing[file_name] = saved
		copied.append(saved.name)
	return copied


def _replace_gallery(doc, group, copies):
	groups = json_object(doc.image_groups)
	if doc.doctype == b2b.DOCTYPE:
		previous = dict(groups)
		groups[group] = list(dict.fromkeys(copies))
		b2b._preserve_removed_images(groups, previous, set(groups.get(b2b.REDRAW_ORIGINALS, [])))
		edits = json_object(doc.draft_image_edits)
		removed = b2b.REMOVED_IMAGE_PREFIX + group
		removed_states = {**edits.get(removed, {}), **edits.pop(group, {})}
		remaining = {name: removed_states[name] for name in groups.get(removed, []) if name in removed_states}
		if remaining:
			edits[removed] = remaining
		else:
			edits.pop(removed, None)
		doc.draft_image_edits = json.dumps(edits) if edits else None
		doc.image_groups = json.dumps(groups)
	else:
		edits = json_object(doc.workbench_edits)
		originals = edits.get("detail_images", groups.get(group, [])) if group == "detail" else groups.get(group, [])
		edits.setdefault("removed_images", {})[group] = list(range(len(originals)))
		edits.get("image_replacements", {}).pop(group, None)
		edits.setdefault("pasted_images", {})[group] = copies
		doc.workbench_edits = json.dumps(edits, ensure_ascii=False)
	doc.save()


@frappe.whitelist(methods=["POST"])
def sync_capture_gallery(source_type, name, group, source_modified, target_name, target_modified):
	if group not in GALLERIES:
		frappe.throw("只能同步详情图和评论图。")
	source = _read_source(source_type, name)
	target, reason = _target(source)
	if reason:
		frappe.throw(reason)
	if target.name != target_name:
		frappe.throw("对应商品已变更，请刷新后重试。")

	# Both directions take the row locks in the same order.
	keys = [(source.doctype, source.name), (target.doctype, target.name)]
	documents = {key: frappe.get_doc(*key, for_update=True) for key in sorted(keys)}
	source, target = (documents[key] for key in keys)
	source.check_permission("read")
	target.check_permission("write")
	if (source.owner != frappe.session.user or target.owner != source.owner or not _source_key(source)
		or _source_key(source) != _source_key(target)):
		frappe.throw("商品来源或权限已变更，请刷新后重试。")
	if reason := _target_block_reason(target):
		frappe.throw(reason)
	if (not source.upload_complete or get_datetime(source_modified) != get_datetime(source.modified)
		or get_datetime(target_modified) != get_datetime(target.modified)):
		frappe.throw("商品已变更，请刷新后重新同步。", frappe.TimestampMismatchError)

	names = _gallery_names(source, group)
	if not names:
		frappe.throw(f"当前商品没有可同步的{GALLERIES[group]}。")
	copies = _copy_gallery(source, target, group, names)
	_replace_gallery(target, group, copies)
	frappe.publish_realtime(EVENT, {"doctype": target.doctype, "name": target.name, "group": group},
		user=target.owner, after_commit=True)
	return {"count": len(copies), "modified": target.modified}
