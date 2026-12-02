import io
import json
from types import SimpleNamespace

import frappe

from fengjing_app.fengjing_business.doctype.ozon_product_capture.ozon_product_capture import DOCTYPE
from fengjing_app.fengjing_business.doctype.ozon_product_capture.ozon_template import read_ozon_template


def execute():
	updated = 0
	cursor = ""
	while names := frappe.get_all(DOCTYPE, filters={"name": [">", cursor], "workbench_edits": ["is", "set"]},
		pluck="name", order_by="name asc", limit_page_length=100):
		for name in names:
			doc = frappe.get_doc(DOCTYPE, name, for_update=True)
			edits = frappe.parse_json(doc.workbench_edits or "{}")
			template = edits.get("template") or {}
			fields = template.get("fields") or []
			if not fields or any(field.get("sheet") for field in fields):
				continue
			file_name = frappe.db.get_value("File", {"name": template.get("file"), "attached_to_doctype": DOCTYPE,
				"attached_to_name": name, "is_private": 1, "file_url": ["like", "/private/files/%"]})
			if not file_name:
				continue
			try:
				file = frappe.get_doc("File", file_name)
				parsed, _ = read_ozon_template(SimpleNamespace(filename=template["filename"],
					read=io.BytesIO(file.get_content()).read))
			except (OSError, frappe.DoesNotExistError, frappe.ValidationError):
				continue
			existing_keys = {field["key"] for field in fields}
			missing = [field for field in parsed["fields"] if field.get("sheet") and field["key"] not in existing_keys]
			if missing:
				template["fields"] = fields + missing
				frappe.db.set_value(DOCTYPE, name, "workbench_edits", json.dumps(edits, ensure_ascii=False))
				updated += 1
		cursor = names[-1]
	return updated
