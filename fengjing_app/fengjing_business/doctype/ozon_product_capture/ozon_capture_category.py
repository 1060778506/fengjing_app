import frappe
import requests

from ..ozon_store_configuration.ozon_store_configuration import DOCTYPE as STORE_DOCTYPE, ozon_seller_request
from .ozon_product_capture import DOCTYPE, _capture
from .ozon_template import get_saved_template_category_id


@frappe.whitelist(methods=["GET"])
def list_ozon_capture_stores():
	frappe.has_permission(DOCTYPE, "read", throw=True)
	if not frappe.has_permission(STORE_DOCTYPE, "read"):
		return []
	return frappe.get_list(
		STORE_DOCTYPE, filters={"enabled": 1}, fields=["name", "store_name"],
		order_by="store_name asc", limit_page_length=0,
	)


@frappe.whitelist(methods=["GET"])
def get_ozon_capture_category(name, store, template_file):
	doc = _capture(name, "read")
	template = frappe.parse_json(doc.workbench_edits or "{}").get("template") or {}
	if not template.get("file") or template["file"] != template_file:
		frappe.throw("模板已更换，请刷新商品后重试。", frappe.TimestampMismatchError)
	shop = frappe.get_doc(STORE_DOCTYPE, store)
	shop.check_permission("read")
	if not shop.enabled:
		return {"message": "当前 Ozon 店铺已停用，请选择其他店铺。"}

	category_id = template.get("description_category_id")
	if "description_category_id" not in template:
		file = frappe.get_doc("File", template_file)
		if (file.attached_to_doctype != DOCTYPE or file.attached_to_name != doc.name
			or not file.is_private or not (file.file_url or "").startswith("/private/files/")):
			frappe.throw("原始模板附件不可用。")
		category_id = get_saved_template_category_id(file.get_content())

	try:
		tree = _category_tree(shop)
	except (requests.RequestException, ValueError):
		return {"message": "当前店铺未能读取 Ozon 类目树，请核对 API 配置或稍后重试。"}
	path, matched_by = _match_category(tree, category_id, template.get("category"))
	if not path:
		return {"message": "当前店铺的 Ozon 类目树中未找到可确认的完整路径。"}
	return {"path": list(path), "matched_by": matched_by}


def _category_tree(shop):
	key = f"ozon-capture-category-tree:{shop.name}:{shop.modified}"
	tree = frappe.cache.get_value(key)
	if tree is not None:
		return tree
	response = ozon_seller_request(
		shop, "POST", "/v1/description-category/tree", json_data={"language": "ZH_HANS"},
		timeout=10, max_retries=0,
	)
	response.raise_for_status()
	payload = response.json()
	tree = payload.get("result") if isinstance(payload, dict) else None
	if not isinstance(tree, list):
		raise ValueError("Missing category tree")
	frappe.cache.set_value(key, tree, expires_in_sec=24 * 60 * 60)
	return tree


def _category_nodes(nodes, parents=()):
	for node in nodes:
		if not isinstance(node, dict):
			continue
		label = str(node.get("category_name") or node.get("type_name") or "").strip()
		path = (*parents, label) if label else parents
		yield node, path
		yield from _category_nodes(node.get("children") or [], path)


def _match_category(tree, category_id, template_name):
	name = (template_name or "").strip().casefold()
	candidate = None
	match_by_name = []
	for node, path in _category_nodes(tree):
		node_id = node.get("description_category_id")
		if category_id and node_id and str(node_id) == str(category_id):
			candidate = (node, path)
			break
		if name and any(str(node.get(key) or "").strip().casefold() == name for key in ("type_name", "category_name")):
			match_by_name.append(path)
	if candidate:
		node, path = candidate
		types = [type_path for child, type_path in _category_nodes(node.get("children") or [], path)
			if name and str(child.get("type_name") or "").strip().casefold() == name]
		return (types[0] if len(types) == 1 else path), "id"
	if len(match_by_name) == 1:
		return match_by_name[0], "name"
	return (), ""
