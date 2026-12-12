import json

import frappe
from frappe.model.document import Document


PERIODS = ("今日", "近7天", "近30天", "本月", "上月")
# Coordinates are zero-based on a 12-column grid.
DEFAULTS = {
	"amazon": (0, 0, 3, 3),
	"ozon": (3, 0, 3, 3),
	"tiktok": (6, 0, 3, 3),
	"temu": (9, 0, 3, 3),
	"calendar": (0, 3, 5, 5),
	"ideas": (5, 3, 3, 5),
	"notes": (8, 3, 4, 5),
	"whiteboard": (0, 8, 7, 5),
	"inventory": (7, 8, 5, 5),
}


def default_layout():
	return [dict(id=key, x=x, y=y, w=w, h=h) for key, (x, y, w, h) in DEFAULTS.items()]


def checked_layout(value):
	if isinstance(value, str):
		value = frappe.parse_json(value)
	if not isinstance(value, list) or len(value) > len(DEFAULTS):
		frappe.throw("总览布局格式有误")
	seen, cells, layout = set(), set(), []
	for item in value:
		key = item.get("id") if isinstance(item, dict) else None
		if not isinstance(key, str) or key not in DEFAULTS or key in seen:
			frappe.throw("总览模块无效或重复")
		seen.add(key)
		box = [item.get(k) for k in ("x", "y", "w", "h")]
		if any(type(n) is not int for n in box):
			frappe.throw("模块位置与尺寸须为整数")
		x, y, w, h = box
		if not (0 <= x and 3 <= w <= 12 - x and 0 <= y and 3 <= h <= 12 and y + h <= 120):
			frappe.throw("模块位置或尺寸超出范围")
		area = {(i, j) for i in range(x, x + w) for j in range(y, y + h)}
		if not cells.isdisjoint(area):
			frappe.throw("模块有重叠，请调整位置")
		cells.update(area)
		layout.append(dict(id=key, x=x, y=y, w=w, h=h))
	return layout


class FengjingDashboardSettings(Document):
	def validate(self):
		if self.user != frappe.session.user or self.owner != frappe.session.user:
			frappe.throw("只能保存自己的总览布局", frappe.PermissionError)
		self.layout_json = json.dumps(checked_layout(self.layout_json))
