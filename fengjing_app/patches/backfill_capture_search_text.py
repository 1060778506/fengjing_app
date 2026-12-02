import frappe

from fengjing_app.fengjing_business.doctype.fengjing_product_capture.fengjing_product_capture import (
	DOCTYPE as B2B_CAPTURE, b2b_capture_search_text,
)
from fengjing_app.fengjing_business.doctype.ozon_product_capture.ozon_product_capture import (
	DOCTYPE as OZON_CAPTURE, ozon_capture_search_text,
)


def execute():
	updated = {}
	for doctype, build_text in ((B2B_CAPTURE, b2b_capture_search_text), (OZON_CAPTURE, ozon_capture_search_text)):
		updated[doctype] = 0
		cursor = ""
		while names := frappe.get_all(doctype, filters={"name": [">", cursor]}, pluck="name",
			order_by="name asc", limit_page_length=100):
			for name in names:
				doc = frappe.get_doc(doctype, name, for_update=True)
				text = build_text(doc)
				if text != (doc.capture_search_text or ""):
					frappe.db.set_value(doctype, name, "capture_search_text", text, update_modified=False)
					updated[doctype] += 1
			cursor = names[-1]
	return updated
