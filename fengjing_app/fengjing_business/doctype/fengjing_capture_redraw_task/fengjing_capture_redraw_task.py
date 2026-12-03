import io
import json
import time
from uuid import uuid4

import frappe
from frappe.model.document import Document

from ..fengjing_product_capture import fengjing_product_capture as capture
from ..fengjing_product_capture import image_redraw as redraw


DOCTYPE = "Fengjing Capture Redraw Task"
ACTIVE = {"queued", "running"}
MAX_ATTEMPTS = 4
TASK_FIELDS = ("name", "batch", "draft_group", "capture", "gallery", "image_index", "source", "status",
	"attempt", "message", "result_file", "options_json")
RESULT_SUFFIX = {"image/webp": "webp", "image/png": "png", "image/jpeg": "jpg"}


class FengjingCaptureRedrawTask(Document):
	pass


def _draft(name, *, for_update=False):
	doc = frappe.get_doc(capture.DOCTYPE, name, for_update=for_update)
	doc.check_permission("write")
	if doc.owner != frappe.session.user or not doc.workbench_draft or not doc.draft_group:
		frappe.throw("请选择自己的工作台草稿。", frappe.PermissionError)
	capture.require_editable_capture(doc)
	return doc


def _source(doc, gallery, index, source):
	images = frappe.parse_json(doc.image_groups or "{}").get(gallery, [])
	if index >= len(images) or images[index] != source:
		frappe.throw("原图已变更，请重新打开编辑器选图。")
	if not frappe.db.exists("File", {"name": source, "attached_to_doctype": doc.doctype,
		"attached_to_name": doc.name, "is_private": 1, "file_url": ["like", "/private/files/%"]}):
		frappe.throw("原图文件已不存在。")


def _status(name, **fields):
	frappe.db.set_value(DOCTYPE, name, fields)
	frappe.db.commit()


def _enqueue(name):
	try:
		frappe.enqueue(run_task, queue="long", timeout=redraw.REDRAW_TIMEOUT * MAX_ATTEMPTS + 60,
			job_id=f"fengjing-capture-redraw-{name}", task=name, on_failure=fail_worker)
	except Exception:
		_status(name, status="failed", message="无法加入后台队列，请重试。")
		frappe.log_error(title="B2B 绘图任务入队失败")


@frappe.whitelist(methods=["POST"])
def queue_workbench_redraw(batch, jobs, store):
	if not capture.DRAFT_KEY.fullmatch(str(batch or "")):
		frappe.throw("绘图批次标识有误。")
	jobs = frappe.parse_json(jobs)
	if not isinstance(jobs, list) or not 1 <= len(jobs) <= 100 or any(not isinstance(job, dict) for job in jobs):
		frappe.throw("每次请选择 1 至 100 张图片。")
	request_ids = [str(job.get("id") or "") for job in jobs]
	if any(not capture.DRAFT_KEY.fullmatch(name) for name in request_ids) or len(set(request_ids)) != len(jobs):
		frappe.throw("绘图任务标识有误。")
	names = [job.get("capture") for job in jobs]
	if any(not isinstance(name, str) or not name for name in names):
		frappe.throw("商品草稿标识有误。")
	redraw._store(store)
	drafts = {name: _draft(name, for_update=True) for name in sorted(set(names))}
	groups = {doc.draft_group for doc in drafts.values()}
	if len(groups) != 1:
		frappe.throw("每个绘图批次只能属于同一商品组。")
	duplicate_slots = set()
	queued = []
	for name, job in zip(request_ids, jobs, strict=True):
		doc = drafts[job["capture"]]
		gallery, index, source = job.get("gallery"), job.get("index"), job.get("source")
		if (not capture.PRODUCT_IMAGE_GROUP.fullmatch(str(gallery or "")) or type(index) is not int
			or index < 0 or not isinstance(source, str)):
			frappe.throw("请选择有效的商品图片。")
		_source(doc, gallery, index, source)
		slot = (doc.name, gallery, index)
		if slot in duplicate_slots:
			frappe.throw("同一张图片只能提交一次。")
		duplicate_slots.add(slot)
		existing = frappe.db.get_value(DOCTYPE, name, ("owner", "batch", "capture", "gallery", "image_index", "source"), as_dict=True)
		if existing:
			if (existing.owner, existing.batch, existing.capture, existing.gallery, existing.image_index, existing.source) != (
				frappe.session.user, batch, *slot, source,
			):
				frappe.throw("绘图任务标识已被使用。", frappe.PermissionError)
			continue
		if frappe.db.exists(DOCTYPE, {"capture": doc.name, "gallery": gallery, "image_index": index, "source": source,
			"status": ("in", sorted(ACTIVE))}):
			frappe.throw("这张图片已有正在运行的绘图任务。")
		model = str(job.get("model") or "").strip()
		prompt = str(job.get("prompt") or "").strip()
		if not prompt or len(prompt) > 24000:
			frappe.throw("请填写绘图提示词，最多 24000 字。")
		kind = redraw._kind(model)
		width, height = redraw._dimensions(job.get("width"), job.get("height"), kind)
		options = {"model": model, "prompt": prompt, "width": width, "height": height, "kind": kind,
			"store": store, "row_name": redraw._provider_row(model)}
		frappe.get_doc(doctype=DOCTYPE, name=name, batch=batch, draft_group=doc.draft_group, capture=doc.name, gallery=gallery,
			image_index=index, source=source, options_json=json.dumps(options), status="queued").insert(
				ignore_permissions=True, set_name=name)
		queued.append(name)
	for name in queued:
		frappe.db.after_commit.add(lambda task=name: _enqueue(task))
	return {"tasks": request_ids}


def run_task(task):
	row = frappe.get_doc(DOCTYPE, task, for_update=True)
	if row.status != "queued":
		return
	frappe.set_user(row.owner)
	_status(task, status="running")
	try:
		capture.hold_workbench_group(row.draft_group, task)
		doc = _draft(row.capture)
		_source(doc, row.gallery, row.image_index, row.source)
		file = frappe.get_doc("File", row.source)
		content, _, suffix = capture._uploaded_images([io.BytesIO(file.get_content())])[0]
		options = json.loads(row.options_json)
		for attempt in range(1, MAX_ATTEMPTS + 1):
			_status(task, attempt=attempt)
			try:
				(output, mime), warning = redraw.render_redraw(uuid4().hex, content, suffix, **options)
				break
			except (redraw.ShopifyPushError, redraw.TeamorouterRequestError, frappe.ValidationError) as error:
				if attempt == MAX_ATTEMPTS:
					raise
				_status(task, message=str(error))
				time.sleep(2 ** (attempt - 1))
		_draft(row.capture, for_update=True)
		result = frappe.get_doc(doctype="File", file_name=f"{task}.{RESULT_SUFFIX[mime]}", content=output, is_private=1,
			attached_to_doctype=DOCTYPE, attached_to_name=task).insert(ignore_permissions=True)
		_status(task, status="ready", result_file=result.name, message=warning or "")
	except (redraw.ShopifyPushError, redraw.TeamorouterRequestError, frappe.ValidationError, frappe.PermissionError,
		frappe.DoesNotExistError) as error:
		frappe.db.rollback()
		_status(task, status="failed", message=str(error))
	except Exception:
		frappe.db.rollback()
		_status(task, status="failed", message="重绘任务失败，请重试。")
		frappe.log_error(title="B2B 后台重绘失败")
	finally:
		capture.hold_workbench_group(row.draft_group, task, owner=row.owner, release=True)


def fail_worker(job, connection, exc_type, exc_value, traceback):
	task = job.kwargs["kwargs"]["task"]
	try:
		frappe.init(site=job.kwargs["site"])
		frappe.connect()
		row = frappe.db.get_value(DOCTYPE, task, ("status", "owner", "draft_group"), as_dict=True, for_update=True)
		if row and row.status in ACTIVE:
			_status(task, status="failed", message="后台重绘任务中断，请重试。")
			capture.hold_workbench_group(row.draft_group, task, owner=row.owner, release=True)
	finally:
		frappe.destroy()


@frappe.whitelist(methods=["GET"])
def list_workbench_redraw(batch=None):
	frappe.has_permission(capture.DOCTYPE, "write", throw=True)
	filters = {"owner": frappe.session.user}
	if batch:
		filters["batch"] = batch
	rows = frappe.get_all(DOCTYPE, filters=filters, fields=TASK_FIELDS, order_by="creation asc, name asc")
	drafts = set(frappe.get_all(capture.DOCTYPE, filters={"workbench_draft": 1, "owner": frappe.session.user}, pluck="name"))
	visible = []
	for row in rows:
		if row.capture not in drafts:
			continue
		options = json.loads(row.pop("options_json"))
		row["options"] = {key: options[key] for key in ("model", "width", "height", "prompt")}
		visible.append(row)
	return visible


@frappe.whitelist(methods=["GET"])
def download_workbench_redraw(task):
	row = frappe.db.get_value(DOCTYPE, {"name": task, "owner": frappe.session.user, "status": "ready"},
		("capture", "result_file"), as_dict=True)
	if not row:
		frappe.throw("没有可下载的重绘结果。", frappe.PermissionError)
	_draft(row.capture)
	file = frappe.get_doc("File", row.result_file)
	file_type = {value: key for key, value in RESULT_SUFFIX.items()}[file.file_name.rsplit(".", 1)[-1]]
	frappe.response.update(type="download", filecontent=file.get_content(), content_type=file_type, filename=file.file_name)


@frappe.whitelist(methods=["POST"])
def clear_workbench_redraw(tasks):
	frappe.has_permission(capture.DOCTYPE, "write", throw=True)
	names = frappe.parse_json(tasks)
	if not isinstance(names, list) or len(names) > 500 or any(not isinstance(name, str) for name in names):
		frappe.throw("绘图任务标识有误。")
	for name in sorted(set(names)):
		row = frappe.db.get_value(DOCTYPE, {"name": name, "owner": frappe.session.user}, "status", for_update=True)
		if row and row not in ACTIVE:
			frappe.delete_doc(DOCTYPE, name, ignore_permissions=True, delete_permanently=True)


def delete_capture_tasks(name):
	rows = frappe.get_all(DOCTYPE, filters={"capture": name}, fields=("name", "status"))
	if any(row.status in ACTIVE for row in rows):
		frappe.throw("还有后台绘图任务正在处理这个商品，请等绘图完成后再删除。")
	for row in rows:
		frappe.delete_doc(DOCTYPE, row.name, ignore_permissions=True, delete_permanently=True)
