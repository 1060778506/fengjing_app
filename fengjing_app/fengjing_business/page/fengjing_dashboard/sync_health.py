"""Read the existing collectors' last state. Never enqueue, retry or change a task."""
import hashlib
import json
import re
from datetime import timedelta
from zoneinfo import ZoneInfo

import frappe
from frappe.utils import get_datetime, get_system_timezone, now_datetime
from frappe.utils.background_jobs import get_job

from ..amazon_configuration.amazon_configuration import SECTIONS as AMAZON
from ..ozon_configuration_p.ozon_configuration_p import SECTIONS as OZON
from ...doctype.tiktok_order_configuration.tiktok_sync import SYNC_TYPES


SUCCESS = {"Success", "Completed", "成功", "完成", "已完成", "已处理"}
FAILED = {"Failed", "失败", "处理失败"}
BUSY = {"Running", "Waiting", "运行中", "等待中", "排队中", "进行中", "待续跑"}
MASTERS = {
	"advertising": "Amazon Advertising Master Configuration",
	"balances": "Amazon Balance Master Configuration",
	"fba_ledger": "Amazon FBA Inventory Ledger Master Configuration",
	"fba_inbound": "Amazon FBA Inbound Shipment Master Configuration",
	"awd_inbound": "Amazon AWD Inbound Shipment Master Configuration",
}
FIELDS = """
	name enabled master_configuration sync_started last_error history_status history_last_error
	current_execution_type current_job task_id task_mode started_at current_task_started_at task_started_at
	task_requested_at last_success_at current_task_completed_at completed_at permission_status
	integrity_status integrity_checked_at integrity_next_at integrity_result integrity_expired hourly_error hourly_last_at hourly_result
	summary_status detail_status pending_performance_dates active_start_hour active_end_hour last_fetch_result last_record_result
""".split()
PRIORITY = ("failed", "warning", "unknown", "running", "idle", "ok", "off")


def _stamp(value):
	return str(value)[:16] if value else ""


def _reason(error):
	# Provider responses may contain credentials, query strings or tracebacks.
	text = str(error or "").lower()
	for pattern, message in (
		("abandonedjoberror", "后台任务中断"),
		("locknotownederror", "任务锁已失效"),
		("429|throttl|限流|rate limit", "接口限流"),
		("401|403|unauthor|forbidden|凭证|授权|权限|token", "授权或权限异常"),
		("timeout|timed out|超时", "请求超时"),
		("connect|network|ssl|连接|网络", "连接失败"),
		("502|503|504|service unavailable", "平台服务暂不可用"),
	):
		if re.search(pattern, text):
			return message
	return "请到配置中心查看错误详情"


def _job_id(platform, key, row):
	"""Resolve a specific running job, never match a different site or task by title."""
	name = row.name
	mode = row.get("current_execution_type") or row.get("current_job")
	if platform == "tiktok":
		return f"tiktok-sync-{row.task_id}" if row.get("task_id") else None
	if platform == "ozon":
		prefix = {"orders": "order", "finances": "financial", "prices": "price",
			"settlements": "settlement", "ranking": "ranking"}.get(key)
		if prefix and (key == "prices" or mode):
			token = name if key == "prices" else f"{name}|{mode}"
			return f"ozon-{prefix}-config-{hashlib.sha256(token.encode()).hexdigest()[:20]}"
		return None
	if key in ("fba_inventory", "awd_inventory"):
		return f"amazon-{key[:3]}-inventory-{name}"
	if not mode:
		return None
	if key == "ranking":
		return f"amazon-ranking-{mode}-{name}"
	prefix = {"orders": "order-config", "finances": "financial-config", "fba_returns": "fba-returns",
		"fba_shipments": "fba-shipments", "fba_shipment_sales": "fba-customer-sales"}.get(key)
	if prefix:
		return f"amazon-{prefix}-{name}-{mode}"
	if key == "advertising":
		plan = json.loads(row.get("sync_plan") or "{}")
		if plan.get("id"):
			return f"amazon-ads-{plan['id']}-{plan.get('step', 0)}"
		return None
	if key in {"balances", "fba_inbound", "awd_inbound"} and row.get("master_configuration"):
		digest = hashlib.sha256(row.master_configuration.encode()).hexdigest()[:16]
		group = "balance" if key == "balances" else key.replace("_", "-")
		return f"amazon-{group}-{digest}-{mode}-0"


def _queue_problem(job_id, started):
	if not job_id:
		return None
	try:
		job = get_job(job_id)
		if job and job.get_status(refresh=False) in ("failed", "stopped", "canceled"):
			# Recurring collectors reuse job IDs. Reject older attempts.
			if started and job.started_at:
				when = job.started_at.astimezone(ZoneInfo(get_system_timezone())).replace(tzinfo=None)
				if when < get_datetime(started) - timedelta(minutes=1):
					return None
			return "failed", "任务中断", "队列已标记失败，配置状态尚未更新"
	except Exception:
		return "unknown", "待核实", "暂时无法核对任务队列"


def _state(platform, key, row, status, started, due, now):
	if not row.enabled or row.get("sync_started") == 0:
		return "off", "未启用", ""
	if status in FAILED:
		return "failed", "失败", _reason(row.get("last_error"))
	if status == "部分成功":
		return "warning", "部分成功", _reason(row.get("last_error"))
	if status in BUSY:
		problem = _queue_problem(_job_id(platform, key, row), started)
		if problem:
			return problem
		if started and now - get_datetime(started) > timedelta(hours=1):
			return "warning", "耗时较长", "已超过 1 小时，请核对任务进度"
		return "running", {"Running": "运行中", "Waiting": "等待中"}.get(status, status), ""
	if row.get("permission_status") == "Unavailable":
		return "failed", "权限异常", "接口权限不可用"
	if row.get("history_status") in FAILED:
		return "failed", "历史补抓失败", _reason(row.get("history_last_error"))
	if row.get("detail_status") in FAILED or row.get("summary_status") in FAILED:
		return "failed", "分类账异常", "汇总或明细抓取失败"
	if row.get("last_error"):
		return "warning", "有错误记录", _reason(row.last_error)
	if status in ("Paused", "已暂停"):
		return "off", "已暂停", ""
	if row.get("pending_performance_dates"):
		missing = json.loads(row.pending_performance_dates)
		if missing:
			return "warning", "待补抓", f"店铺表现还有 {len(missing)} 天待补"
	if key == "prices" and status in SUCCESS and row.get("last_record_result"):
		try:
			failed = int(json.loads(row.last_record_result).get("failed") or 0)
		except (ValueError, TypeError, AttributeError):
			failed = 0
		if failed:
			return "warning", "部分失败", f"{failed} 个商品价格未保存"
	if key == "ranking" and re.search(r"失败\s*[1-9]", row.get("last_fetch_result") or ""):
		return "warning", "部分失败", "部分商品排名未成功采集"
	if due and now - get_datetime(due) > timedelta(minutes=30):
		if (row.get("active_start_hour") or 0) <= now.hour < (row.get("active_end_hour") or 24):
			return "warning", "已延迟", "超过计划时间 30 分钟，请检查调度"
	if status in SUCCESS:
		return "ok", "成功", ""
	if status in ("Idle", "Not Started", "未开始", "未运行", "", None):
		return "idle", "未运行" if not started else "空闲", ""
	return "unknown", "待核实", "未识别的任务状态"


def _rows(platform, key, section, now):
	dt = section["doctype"]
	label = section["title"].removesuffix("配置").strip()
	if not frappe.has_permission(dt, "read"):
		return [{"label": label, "level": "unknown", "status": "无查看权限"}]
	meta = frappe.get_meta(dt)
	fields = list(dict.fromkeys(f for f in FIELDS + [section["primary_field"], section["status_field"],
		section["last_field"], section["next_field"]] if f and (f == "name" or meta.has_field(f))))
	if key == "advertising":
		fields.append("sync_plan")
	records = frappe.get_list(dt, fields=fields, order_by="name asc", limit_page_length=0)
	if not records:
		return [{"label": label, "level": "idle", "status": "无可见配置"}]
	parents = {}
	if platform == "amazon" and key in MASTERS:
		parents = {p.name: p.enabled for p in frappe.get_list(MASTERS[key],
			fields=["name", "enabled"], limit_page_length=0)}
	result = []
	for row in records:
		status = row.get(section["status_field"])
		start = row.get("current_task_started_at") or row.get("started_at") or row.get("task_started_at") or row.get("task_requested_at")
		due = row.get(section["next_field"])
		# Some collectors also advance last_sync_at on an unsuccessful attempt.
		last = row.get("last_success_at")
		if status in SUCCESS:
			last = last or row.get("current_task_completed_at") or row.get(section["last_field"])
		elif platform == "amazon" and section["last_field"] == "incremental_last_at":
			last = row.get("incremental_last_at")
		if row.get("master_configuration") and row.master_configuration in parents and not parents[row.master_configuration]:
			level, state, note = "off", "总配置停用", ""
		else:
			level, state, note = _state(platform, key, row, status, start, due, now)
		if status in BUSY and start:
			note = f"{_stamp(start)} 启动" + (f" · {note}" if note else "")
		elif status in FAILED:
			at = row.get("current_task_completed_at") or row.get("completed_at") or start
			if at:
				note = f"{_stamp(at)} · {note}"
		result.append({"label": label, "store": row.get(section["primary_field"]) or row.name, "level": level,
			"status": state, "last": _stamp(last), "next": _stamp(due), "note": note})
		if key == "advertising" and level != "off":
			check = row.integrity_status or "待检查"
			severity = {"历史任务异常": "failed", "待人工核对": "warning", "待补抓": "warning",
				"补抓中": "running", "待检查": "idle"}.get(check, "ok")
			result.append(dict(label="广告历史完整性", store=row.get(section["primary_field"]) or row.name,
				level=severity, status=check, last=_stamp(row.integrity_checked_at) if severity == "ok" else "",
				next=_stamp(row.integrity_next_at), note=" · ".join(filter(None, [row.integrity_result, row.integrity_expired]))))
			if row.hourly_error:
				result.append(dict(label="广告小时报表", store=row.get(section["primary_field"]) or row.name,
					level="warning", status="小时同步异常", last=_stamp(row.hourly_last_at), note=_reason(row.hourly_error)))
	return result


def _imports():
	batches = frappe.get_list("Temu Financial Reconciliation Batch", fields=["start_date", "end_date",
		"cost_center", "status", "file_count"], order_by="end_date desc, modified desc", limit_page_length=12)
	return [{"label": str(b.start_date)[:10] + " 至 " + str(b.end_date)[:10], "store": b.cost_center,
		"status": b.status or "未处理", "level": "failed" if b.status in FAILED else
		"ok" if b.status in SUCCESS or b.status == "已归档" else "idle", "note": f"{b.file_count or 0} 个文件"}
		for b in batches]


def get_health():
	now = now_datetime()
	tiktok = {key: {"doctype": task.configuration, "title": task.label, "primary_field": "tiktok_store",
		"status_field": "task_status", "last_field": "last_success_at", "next_field": "next_sync_at"}
		for key, task in SYNC_TYPES.items()}
	groups = {}
	for platform, sections in (("amazon", AMAZON), ("ozon", OZON), ("tiktok", tiktok)):
		rows = []
		for key, section in sections.items():
			if key == "stores":
				continue
			try:
				rows.extend(_rows(platform, key, section, now))
			except frappe.PermissionError:
				frappe.clear_messages()
				rows.append({"label": section["title"], "level": "unknown", "status": "无查看权限"})
			except Exception:
				frappe.clear_messages()
				rows.append({"label": section["title"], "level": "unknown", "status": "读取失败"})
		groups[platform] = sorted(rows, key=lambda row: PRIORITY.index(row["level"]))
	try:
		groups["temu"] = _imports()
	except frappe.PermissionError:
		frappe.clear_messages()
		groups["temu"] = [{"label": "文件导入", "level": "unknown", "status": "无查看权限"}]
	return {"checked": _stamp(now), "groups": groups}
