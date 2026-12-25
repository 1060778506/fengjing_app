import frappe
from frappe.model.document import Document


class FengjingDeviceLog(Document):
	def validate(self):
		if not self.flags.fj_device_service or not self.is_new():
			frappe.throw("请通过电脑管理工作台操作", frappe.PermissionError)

	def on_trash(self):
		frappe.throw("请通过电脑管理工作台操作", frappe.PermissionError)
