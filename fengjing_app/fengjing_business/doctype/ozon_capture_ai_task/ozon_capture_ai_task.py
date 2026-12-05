import json

import frappe
from frappe.model.document import Document
from frappe.utils import cint


DOCTYPE = "Ozon Capture AI Task"
ACTIVE_STATUSES = ("queued", "running")
FAILED_STATUSES = ("failed", "partial")
TASK_FIELDS = ("name", "capture", "product_title", "task_type", "preset_name", "status", "message", "total",
	"succeeded", "failed_count", "creation", "modified")
PAGE_SIZE = 25


class OzonCaptureAITask(Document):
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
	frappe.db.set_value(DOCTYPE, task, values)
	frappe.db.commit()


def start_task(task, message):
	if frappe.db.get_value(DOCTYPE, task, "status", for_update=True) != "queued":
		frappe.db.rollback()
		return False
	update_task(task, status="running", message=message)
	return True


def enqueue_task(task, method, timeout, *, queue="long", **kwargs):
	def after_commit():
		try:
			frappe.enqueue(method, queue=queue, timeout=timeout, job_id=f"ozon-capture-ai-{task}",
				on_failure=fail_queued_job, task=task, **kwargs)
		except Exception:
			update_task(task, status="failed", message="无法加入后台队列，请重新提交。")
			frappe.log_error(title="Ozon AI 任务入队失败")

	frappe.db.after_commit.add(after_commit)


def fail_queued_job(job, connection, exc_type, exc_value, traceback):
	task = job.kwargs["kwargs"]["task"]
	try:
		frappe.init(site=job.kwargs["site"])
		frappe.connect()
		if frappe.db.get_value(DOCTYPE, task, "status", for_update=True) in ACTIVE_STATUSES:
			succeeded, total = frappe.db.get_value(DOCTYPE, task, ("succeeded", "total"))
			update_task(task, status="partial" if succeeded else "failed", failed_count=total - succeeded,
				message="后台任务中断，已完成的结果可在商品中查看。" if succeeded else "后台任务中断，请重新提交。")
	finally:
		frappe.destroy()


@frappe.whitelist(methods=["GET"])
def list_ozon_ai_tasks(page=1, capture=None, expanded=0):
	frappe.has_permission("Ozon Product Capture", "read", throw=True)
	expanded = bool(cint(expanded))
	page = 1 if expanded else max(1, cint(page))
	owner = {"owner": frappe.session.user, "dismissed": 0}
	rows = frappe.get_all(DOCTYPE, filters={**owner, "status": ["!=", "ready"]},
		fields=[*TASK_FIELDS, "retry_data"], order_by="creation desc, name desc",
		limit_start=(page - 1) * PAGE_SIZE, limit_page_length=0 if expanded else PAGE_SIZE + 1)
	for row in rows:
		row.can_retry = bool(row.pop("retry_data")) and row.status in FAILED_STATUSES
	current = frappe.get_all(DOCTYPE, filters={**owner, "capture": capture}, fields=TASK_FIELDS,
		order_by="creation desc, name desc", limit_page_length=PAGE_SIZE) if capture else []
	return {
		"rows": rows if expanded else rows[:PAGE_SIZE], "more": not expanded and len(rows) > PAGE_SIZE,
		"page": page, "capture_tasks": current,
		"active": frappe.db.count(DOCTYPE, {**owner, "status": ["in", ACTIVE_STATUSES]}),
	}


def _failed_task(task):
	frappe.has_permission("Ozon Product Capture", "read", throw=True)
	row = frappe.db.get_value(DOCTYPE, {"name": task, "owner": frappe.session.user},
		("name", "capture", "task_type", "status", "dismissed", "retry_data", "completed_operations"),
		as_dict=True, for_update=True)
	if not row or row.status not in FAILED_STATUSES:
		frappe.throw("只能处理自己的失败任务。", frappe.PermissionError)
	return row


@frappe.whitelist(methods=["POST"])
def dismiss_ozon_ai_task(task: str):
	row = _failed_task(task)
	if not row.dismissed:
		frappe.db.set_value(DOCTYPE, row.name, "dismissed", 1)


@frappe.whitelist(methods=["POST"])
def retry_ozon_ai_task(task: str):
	from ..ozon_product_capture.ozon_product_capture import _capture

	row = _failed_task(task)
	if row.dismissed or not row.retry_data:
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
