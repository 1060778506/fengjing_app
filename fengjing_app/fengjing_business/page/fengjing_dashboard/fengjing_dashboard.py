"""Personal dashboard. Business records are read using the signed-in user's permissions."""
import json
from collections import Counter, defaultdict
from datetime import timedelta
from decimal import Decimal

import frappe
from frappe.utils import get_first_day, getdate

from fengjing_app.fengjing_business.doctype.fengjing_dashboard_settings.fengjing_dashboard_settings import (
	PERIODS, checked_layout, default_layout,
)


SETTINGS = "Fengjing Dashboard Settings"
WHITEBOARD = "Fengjin Excalidraw whiteboard storage"
PLATFORMS = {
	"amazon": ("Amazon order synchronization", "purchase_date",
		"store amazon_order_id marketplace_id order_status currency_code order_total quantity_ordered"),
	"ozon": ("Ozon order storage", "order_created_at",
		"store order_id order_number posting_number ozon_status is_cancelled currency_code line_amount quantity"),
	"tiktok": ("TikTok Order Record", "created_at",
		"tiktok_store source_order_id status currency amount"),
	"temu": ("Temu Transaction Settlement Detail", "accounting_time",
		"reconciliation_batch transaction_type currency amount"),
}


def _settings(lock=False):
	return frappe.db.get_value(SETTINGS, {"user": frappe.session.user},
		["name", "period", "layout_json", "modified"], as_dict=True, for_update=lock)


@frappe.whitelist()
def get_settings():
	frappe.has_permission(SETTINGS, "read", throw=True)
	row = _settings()
	# The original table still accepts the same grid coordinates. Only upgrade
	# untouched default layouts, including those saved by a period change.
	original = default_layout()
	layout = checked_layout(row.layout_json) if row else original
	defaults = default_layout()
	for box in defaults:
		box["y"] = {0: 0, 3: 4, 8: 11}[box["y"]]
		box["h"] = 4 if box["id"] in PLATFORMS else 7
	# Do not override a layout the user has rearranged.
	previous = [dict(box) for box in defaults]
	for box in defaults:
		if box["id"] == "inventory":
			box["x"] = 0
		elif box["id"] == "whiteboard":
			box["x"] = 5
	defaults.sort(key=lambda box: (box["y"], box["x"]))
	return {
		"layout": defaults if layout in (original, previous) else layout,
		"defaults": defaults,
		"period": row.period if row else "近30天",
		"periods": PERIODS,
		"version": str(row.modified) if row else "",
	}


@frappe.whitelist(methods=["POST"])
def save_settings(layout, period, version=""):
	frappe.has_permission(SETTINGS, "read", throw=True)
	if period not in PERIODS:
		frappe.throw("请选择平台统计时间")
	layout = checked_layout(layout)
	row = _settings(lock=True)
	if (str(row.modified) if row else "") != version:
		frappe.throw("另一窗口已保存布局，请重新加载页面后调整。")
	if row:
		doc = frappe.get_doc(SETTINGS, row.name)
		doc.check_permission("write")
	else:
		frappe.has_permission(SETTINGS, "create", throw=True)
		doc = frappe.new_doc(SETTINGS)
	doc.user = frappe.session.user
	doc.period = period
	doc.layout_json = json.dumps(layout)
	doc.save()
	return {"version": str(doc.modified)}


def _dates(period):
	today = getdate()
	first = get_first_day(today)
	if period == "上月":
		last = first - timedelta(days=1)
		return get_first_day(last), last
	if period == "本月":
		return first, today
	return today - timedelta(days={"今日": 0, "近7天": 6, "近30天": 29}[period]), today


def _platform(key, period):
	from ..amazon_order_display.amazon_order_display import CURRENCY_BY_MARKETPLACE

	doctype, stamp, fields = PLATFORMS[key]
	start, end = _dates(period)
	filters = [[stamp, ">=", str(start)], [stamp, "<", str(end + timedelta(days=1))]]
	if key == "temu":
		batches = frappe.get_list("Temu Financial Reconciliation Batch", pluck="name", limit_page_length=0)
		filters.append(["reconciliation_batch", "in", batches])
	rows = frappe.get_list(doctype, fields=["name", stamp, *fields.split()],
		filters=filters, order_by=stamp + " asc, name asc", limit_page_length=0)
	counts = [0] * ((end - start).days + 1)
	totals = defaultdict(Decimal)
	seen, cancelled = set(), set()
	statuses = Counter()
	units = 0
	daily = [defaultdict(Decimal) for _ in counts]
	for row in rows:
		day = (getdate(row[stamp]) - start).days
		currency = row.get("currency_code") or row.get("currency")
		if key == "temu":
			counts[day] += 1
			value = row.amount
			statuses[row.transaction_type or "其他"] += 1
		else:
			if key == "amazon":
				identity = (row.store, row.amazon_order_id or row.name)
				status, value = row.order_status, row.order_total
				currency = currency or CURRENCY_BY_MARKETPLACE.get(row.marketplace_id)
			elif key == "ozon":
				identity = (row.store, row.order_id or row.order_number or row.posting_number or row.name)
				status, value = row.ozon_status, row.line_amount
			else:
				identity = (row.tiktok_store, row.source_order_id or row.name)
				status, value = row.status, row.amount
			if row.get("is_cancelled") or "CANCEL" in (status or "").upper():
				cancelled.add(identity)
				continue
			units += int(row.get("quantity_ordered") or row.get("quantity") or 0)
			# Amazon repeats the full order price on SKU rows. Ozon prices are per line.
			if identity not in seen:
				seen.add(identity)
				statuses[status or "未知状态"] += 1
				counts[day] += 1
			elif key != "ozon":
				continue
		if currency or value:
			code = currency or "未知币种"
			amount = Decimal(str(value or 0))
			totals[code] += amount
			daily[day][code] += amount
	return {
		"from": str(start), "to": str(end), "counts": counts, "count": sum(counts),
		"cancelled": len(cancelled - seen), "statuses": dict(statuses.most_common()),
		"units": units, "daily": [{k: str(v) for k, v in a.items()} for a in daily],
		"amounts": {code: str(total) for code, total in sorted(totals.items())},
	}


def _calendar():
	from ..fengjin_team_calenda.fengjin_team_calenda import get_calendar_events

	frappe.has_permission("Event", "read", throw=True)
	today = getdate()
	days = [str(today + timedelta(days=n)) for n in range(7)]
	events = get_calendar_events(days[0], days[-1])
	return {"days": days, "events": [
		{"title": e["title"], "start": e["start"], "end": e["end"], "allDay": e["allDay"],
		 "color": e["color"], "done": e["extendedProps"]["status"] in ("Completed", "Closed")}
		for e in sorted(events, key=lambda event: event["start"])
	]}


def _ideas():
	from ..fengjing_idea_board.fengjing_idea_board import DOCTYPE, STATUSES

	rows = frappe.get_list(DOCTYPE, fields=["status", "priority", "title", "details", "target_date", "modified"],
		order_by="modified desc", limit_page_length=0)
	counts = Counter(r.status for r in rows)
	for r in rows[:8]:
		r.details = (r.details or "")[:160]
		r.modified = str(r.modified)[:16]
	return {"counts": {s: counts[s] for s in STATUSES}, "recent": rows[:8]}


def _note_text(blocks):
	for block in blocks:
		if not isinstance(block, dict):
			continue
		content = block.get("content")
		if isinstance(content, list):
			text = "".join(p.get("text", "") for p in content if isinstance(p, dict)).strip()
			if text:
				yield text
		yield from _note_text(block.get("children") or [])


def _sheet_text(book):
	sheets = book.get("sheets") or {}
	for sheet_id in book.get("sheetOrder") or sheets:
		sheet = sheets.get(sheet_id, {})
		yield sheet.get("name") or "工作表"
		cells = sheet.get("cellData") or {}
		for line in sorted(cells, key=int):
			for col in sorted(cells[line], key=int):
				value = cells[line][col].get("v")
				if value is not None and str(value).strip():
					yield str(value).strip()
		break


def _notes():
	from itertools import islice

	result = []
	for dt, kind, field in (("Fengjing Note", "笔记", "blocks"), ("Fengjing Spreadsheet", "表格", "workbook")):
		if not frappe.has_permission(dt, "read"):
			continue
		for row in frappe.get_list(dt, fields=["name", "title", "modified", field],
			filters={"owner": frappe.session.user}, order_by="modified desc", limit_page_length=10):
			preview = ""
			try:
				data = json.loads(row[field] or "null")
				if data:
					parts = _note_text(data) if field == "blocks" else _sheet_text(data)
					preview = " · ".join(islice(parts, 5))[:120]
			except (TypeError, ValueError, AttributeError):
				pass
			result.append(dict(name=row.name, title=row.title, kind=kind, modified=str(row.modified), preview=preview))
	return sorted(result, key=lambda row: row["modified"], reverse=True)[:10]


def _inventory():
	from ..amazon_inventory import amazon_inventory as inventory

	# Shared inventory can appear in multiple marketplaces. Never sum across them.
	inventory._read_permission()
	markets = {}
	for platform, dt, fields in (
		("FBA", inventory.FBA_DOCTYPE, inventory.FBA_FIELDS),
		("AWD", inventory.AWD_DOCTYPE, inventory.AWD_FIELDS),
	):
		raw = inventory._load_rows(dt, fields, inventory._filters())
		rows = inventory._latest_per_item(raw, platform)
		decorate = inventory._decorate_fba if platform == "FBA" else inventory._decorate_awd
		for r in decorate(rows, {}):
			market = markets.setdefault(r.country or r.marketplace_id or "未标注", {})
			group = market.setdefault(platform, {"latest": "", "summary": Counter(), "items": []})
			group["latest"] = max(group["latest"], str(r.snapshot_at or "")[:16])
			for key in ("available", "reserved", "inbound", "total", "unavailable", "replenishment",
					"reserved_customer_orders", "reserved_transshipment", "reserved_fc_processing"):
				group["summary"][key] += r.get(key) or 0
			if any((r.total, r.inbound, r.replenishment, r.reserved, r.available)):
				group["items"].append({
					"sku": r.seller_sku, "title": r.item_name or r.product_name,
					"available": r.available, "total": r.total, "inbound": r.inbound,
					"reserved": r.reserved, "replenishment": r.replenishment,
				})
	for market in markets.values():
		for group in market.values():
			group["items"].sort(key=lambda item: -item["total"])
			group["items"] = group["items"][:12]
	return markets


def _captures():
	result = {}
	for key, dt, field, tasks in (
		("b2b", "Fengjing Product Capture", "workbench_draft", "Fengjing Capture Redraw Task"),
		("ozon", "Ozon Product Capture", "upload_complete", "Ozon Capture AI Task"),
	):
		if not frappe.has_permission(dt, "read"):
			continue
		filters = {"owner": frappe.session.user}
		fields = [field, "push_status"] if key == "b2b" else [field]
		rows = frappe.get_list(dt, filters=filters, fields=[*fields, {"COUNT": "name", "as": "qty"}],
			group_by=", ".join(fields), order_by="", limit_page_length=0)
		info = {"总计": sum(r.qty for r in rows)}
		if key == "b2b":
			info["草稿"] = sum(r.qty for r in rows if r.workbench_draft)
			info["推送成功"] = sum(r.qty for r in rows if r.push_status == "成功")
			info["推送失败"] = sum(r.qty for r in rows if r.push_status == "失败")
		else:
			info["已传完"] = sum(r.qty for r in rows if r.upload_complete)
			info["未传完"] = info["总计"] - info["已传完"]
		if frappe.has_permission(tasks, "read"):
			active = frappe.get_list(tasks, filters={**filters, "status": ["in", ["queued", "running"]]},
				fields=[{"COUNT": "name", "as": "qty"}], order_by="")
			info["进行中任务"] = active[0].qty if active else 0
		result[key] = info
	return result


def _whiteboard():
	from .preview import thumbnail

	rows = frappe.get_list(WHITEBOARD, fields=["name", "whiteboard_title", "folder_name", "revision", "modified"],
		order_by="modified desc", limit_page_length=6)
	for row in rows:
		row.modified = str(row.modified)[:16]
		if not row.whiteboard_title:
			row.whiteboard_title = "未命名白板"
	if rows:
		doc = frappe.get_doc(WHITEBOARD, rows[0].name)
		doc.check_permission("read")
		rows[0].preview = thumbnail(doc)
	return rows


@frappe.whitelist()
def get_widget(widget, period="近30天"):
	frappe.has_permission(SETTINGS, "read", throw=True)
	if period not in PERIODS:
		frappe.throw("请选择平台统计时间")
	if widget == "health":
		from .sync_health import get_health

		return {"data": get_health()}
	readers = {"calendar": _calendar, "ideas": _ideas, "notes": _notes,
		"inventory": _inventory, "whiteboard": _whiteboard, "captures": _captures}
	if widget not in PLATFORMS and widget not in readers:
		frappe.throw("未知总览模块")
	try:
		data = _platform(widget, period) if widget in PLATFORMS else readers[widget]()
	except frappe.PermissionError:
		frappe.clear_messages()
		return {"denied": True}
	return {"data": data}
