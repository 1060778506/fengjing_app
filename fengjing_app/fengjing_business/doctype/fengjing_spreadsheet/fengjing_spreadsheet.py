import json

import frappe
from frappe.model.document import Document


class FengjingSpreadsheet(Document):
	def validate(self):
		if not self.workbook:
			return
		try:
			workbook = json.loads(self.workbook)
		except (TypeError, ValueError):
			frappe.throw("工作簿内容格式不正确")

		sheets = workbook.get("sheets") if isinstance(workbook, dict) else None
		order = workbook.get("sheetOrder") if isinstance(workbook, dict) else None
		if (
			not isinstance(sheets, dict) or not isinstance(order, list) or not order
			or any(not isinstance(key, str) or not isinstance(sheets.get(key), dict) for key in order)
			or len(set(order)) != len(order)
		):
			frappe.throw("工作簿内容格式不正确")
