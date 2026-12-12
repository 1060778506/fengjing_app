import json
import time
from uuid import uuid4

import frappe
from frappe.model.document import Document
from frappe.query_builder.functions import Count
from frappe.utils import cint
from pypika import Order
from pypika.terms import Case

from ...capture_redraw_queues import OZON_REDRAW_QUEUE, redraw_queue


DOCTYPE = "Ozon Capture AI Task"
ACTIVE_STATUSES = ("queued", "running")
FAILED_STATUSES = ("failed", "partial")
TASK_FIELDS = ("name", "capture", "product_title", "task_type", "preset_name", "status", "message", "total",
	"succeeded", "failed_count", "creation", "modified")
PAGE_SIZE = 25
REDRAW_RETRY_SECONDS = 10
REDRAW_RETRY_NOTICE = "队列空闲时会自动重试未完成的图片。"


class OzonCaptureAITask(Document):
	pass


class OzonAITaskCancelled(Exception):
	pass


def create_task(capture, task_type, message, *, total=1, preset_name=None, retry_data=None):
	return frappe.get_doc(
		doctype=DOCTYPE, capture=capture.name, product_title=(capture.product_title or capture.source_title or "")[:140],
		task_type=task_type, preset_name=preset_name, status="queued", message=message, total=total,
		retry_data=json.dumps(retry_data, ensure_ascii=False) if retry_data else None,
	).insert(ignore_permissions=True).name


def active_task(capture, task_type):
	return frappe.db.get_value(DOCTYPE, {
		"owner": frappe.session.user, "capture": capture, "task_type": task_type, "status": ["in", ACTIVE_STATUSES],
	}, "name")


def task_status(task, capture):
	return frappe.db.get_value(DOCTYPE, {"name": task, "capture": capture, "owner": frappe.session.user},
		("status", "message"), as_dict=True)


def update_task(task, **values):
	if frappe.db.get_value(DOCTYPE, task, "status", for_update=True) == "cancelled":
		frappe.db.rollback()
		return False
	frappe.db.set_value(DOCTYPE, task, values)
	frappe.db.commit()
	return True


def ensure_task_active(task, *, for_update=False):
	if frappe.db.get_value(DOCTYPE, task, "status", for_update=for_update) not in ACTIVE_STATUSES:
		raise OzonAITaskCancelled


def start_task(task, message):
	if frappe.db.get_value(DOCTYPE, task, "status", for_update=True) != "queued":
		frappe.db.rollback()
		return False
	update_task(task, status="running", message=message)
	return True


def enqueue_task(task, method, timeout, *, queue="long", automatic_retry=False, **kwargs):
	def after_commit():
		try:
			job_id = f"ozon-capture-ai-{task}" + (f"-{uuid4().hex}" if automatic_retry else "")
			frappe.enqueue(method, queue=queue, timeout=timeout, job_id=job_id,
				on_failure=fail_queued_job, task=task, **kwargs)
		except Exception:
			mark_task_interrupted(task, "无法加入后台队列。")
			frappe.log_error(title="Ozon AI 任务入队失败")

	frappe.db.after_commit.add(after_commit)


def fail_queued_job(job, connection, exc_type, exc_value, traceback):
	task = job.kwargs["kwargs"]["task"]
	try:
		frappe.init(site=job.kwargs["site"])
		frappe.connect()
		mark_task_interrupted(task, "后台任务中断。")
	finally:
		frappe.destroy()


def mark_task_interrupted(task, message):
	row = frappe.db.get_value(DOCTYPE, task, ("status", "task_type", "succeeded", "total", "retry_data"),
		as_dict=True, for_update=True)
	if not row or row.status not in ACTIVE_STATUSES:
		frappe.db.rollback()
		return
	retry = row.task_type == "redraw" and bool(row.retry_data)
	if row.succeeded:
		message += "已完成的结果可在商品中查看。"
	update_task(task, status="partial" if row.succeeded else "failed", failed_count=row.total - row.succeeded,
		message=message + (REDRAW_RETRY_NOTICE if retry else "请重新提交。"))
	if retry:
		schedule_redraw_retry(task)


def schedule_redraw_retry(task):
	try:
		frappe.enqueue(check_redraw_retry, task=task, not_before=time.time() + REDRAW_RETRY_SECONDS,
			queue=redraw_queue(OZON_REDRAW_QUEUE), timeout=60)
	except Exception:
		frappe.log_error(title="Ozon 绘图自动重试入队失败")


def check_redraw_retry(task, not_before):
	# Frappe's worker disables the RQ scheduler. A short check on the drawing
	# queue keeps the delay independent of the browser and the scheduler tick.
	time.sleep(max(0, min(REDRAW_RETRY_SECONDS, not_before - time.time())))
	row = frappe.db.get_value(DOCTYPE, task, ("status", "dismissed", "retry_data", "owner", "capture"),
		as_dict=True, for_update=True)
	if not row or row.dismissed or row.status not in FAILED_STATUSES or not row.retry_data:
		return
	if frappe.db.exists(DOCTYPE, {"task_type": "redraw", "status": "queued", "dismissed": 0}):
		frappe.db.rollback()
		schedule_redraw_retry(task)
		return

	from ..ozon_product_capture.ozon_image_redraw import enqueue_redraw_retry
	from ..ozon_product_capture.ozon_product_capture import _capture

	frappe.set_user(row.owner)
	try:
		doc = _capture(row.capture, "write")
	except (frappe.DoesNotExistError, frappe.PermissionError):
		update_task(task, message="商品已删除或无权编辑，自动重试已停止。")
		return
	try:
		enqueue_redraw_retry(task, doc, json.loads(row.retry_data))
	except frappe.PermissionError:
		update_task(task, message="无权访问 AI 绘图配置，自动重试已停止。")
	except frappe.ValidationError as error:
		update_task(task, message=str(error) + " " + REDRAW_RETRY_NOTICE)
		schedule_redraw_retry(task)


@frappe.whitelist(methods=["GET"])
def list_ozon_ai_tasks(page=1, capture=None, expanded=0):
	frappe.has_permission("Ozon Product Capture", "read", throw=True)
	expanded = bool(cint(expanded))
	page = 1 if expanded else max(1, cint(page))
	owner = {"owner": frappe.session.user, "dismissed": 0}
	task = frappe.qb.DocType(DOCTYPE)
	failed_redraw = Case().when((task.task_type == "redraw") & task.status.isin(FAILED_STATUSES), 0).else_(1)
	query = (frappe.qb.from_(task).select(*(task[field] for field in (*TASK_FIELDS, "retry_data")))
		.where((task.owner == owner["owner"]) & (task.dismissed == 0) & (task.status != "ready"))
		.orderby(failed_redraw).orderby(task.creation, task.name, order=Order.desc))
	if not expanded:
		query = query.limit(PAGE_SIZE + 1).offset((page - 1) * PAGE_SIZE)
	rows = query.run(as_dict=True)
	for row in rows:
		row.can_retry = bool(row.pop("retry_data")) and row.status in FAILED_STATUSES
	current = frappe.get_all(DOCTYPE, filters={**owner, "capture": capture}, fields=TASK_FIELDS,
		order_by="creation desc, name desc", limit_page_length=PAGE_SIZE) if capture else []
	active = (frappe.qb.from_(task).select(task.capture, task.task_type, Count(task.name).as_("total"))
		.where((task.owner == owner["owner"]) & (task.dismissed == 0) & task.status.isin(ACTIVE_STATUSES))
		.groupby(task.capture, task.task_type).run(as_dict=True))
	return {
		"rows": rows if expanded else rows[:PAGE_SIZE], "more": not expanded and len(rows) > PAGE_SIZE,
		"page": page, "capture_tasks": current,
		"active": sum(cint(row.total) for row in active),
		"redraw_counts": {row.capture: cint(row.total) for row in active if row.task_type == "redraw"},
	}


def _failed_task(task):
	frappe.has_permission("Ozon Product Capture", "read", throw=True)
	row = frappe.db.get_value(DOCTYPE, {"name": task, "owner": frappe.session.user},
		("name", "capture", "task_type", "status", "dismissed", "retry_data", "completed_operations"),
		as_dict=True, for_update=True)
	if not row or row.status not in (*FAILED_STATUSES, "cancelled"):
		frappe.throw("只能处理自己已停止的任务。", frappe.PermissionError)
	return row


@frappe.whitelist(methods=["POST"])
def dismiss_ozon_ai_task(task: str):
	row = _failed_task(task)
	if not row.dismissed:
		frappe.db.set_value(DOCTYPE, row.name, "dismissed", 1)


@frappe.whitelist(methods=["POST"])
def cancel_ozon_ai_task(task: str):
	frappe.has_permission("Ozon Product Capture", "read", throw=True)
	row = frappe.db.get_value(DOCTYPE, {"name": task, "owner": frappe.session.user},
		("status", "task_type", "dismissed", "retry_data"), as_dict=True, for_update=True)
	if not row or row.dismissed:
		frappe.throw("只能取消自己的任务。", frappe.PermissionError)
	if row.status == "cancelled":
		return {"status": row.status}
	retrying = row.task_type == "redraw" and row.status in FAILED_STATUSES and row.retry_data
	if row.status not in ACTIVE_STATUSES and not retrying:
		frappe.throw("任务已结束，请刷新任务栏。")
	frappe.db.set_value(DOCTYPE, task, {
		"status": "cancelled", "retry_data": None, "message": "已取消。已保存的结果保留。",
	})
	return {"status": "cancelled"}


@frappe.whitelist(methods=["POST"])
def retry_ozon_ai_task(task: str):
	from ..ozon_product_capture.ozon_product_capture import _capture

	row = _failed_task(task)
	if row.status not in FAILED_STATUSES or row.dismissed or not row.retry_data:
		frappe.throw("这条任务已关闭或没有保存重试参数，请重新提交。")
	doc = _capture(row.capture, "write", for_update=True)
	data = json.loads(row.retry_data)
	if row.task_type == "redraw":
		from ..ozon_product_capture.ozon_image_redraw import retry_redraw_operations

		new_task = retry_redraw_operations(doc, data, json.loads(row.completed_operations or "[]"))
	else:
		from ..ozon_product_capture.ozon_product_ai import start_ozon_product_ai

		new_task = start_ozon_product_ai(doc.name, data["model"], str(doc.modified))["task"]
	frappe.db.set_value(DOCTYPE, row.name, "dismissed", 1)
	return {"task": new_task}
