import io
import json
import time
from uuid import uuid4

import frappe
from frappe.model.document import Document
from frappe.utils import get_datetime
from frappe.utils.file_manager import get_content_hash

from ...capture_redraw_queues import B2B_REDRAW_QUEUE, redraw_queue
from ..fengjing_product_capture import fengjing_product_capture as capture
from ..fengjing_product_capture import image_redraw as redraw


DOCTYPE = "Fengjing Capture Redraw Task"
ACTIVE = {"queued", "running"}
MAX_ATTEMPTS = 4
TASK_FIELDS = ("name", "batch", "draft_group", "capture", "gallery", "image_index", "source", "status",
	"attempt", "message", "result_file", "options_json", "modified")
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


def _new_image(row):
	return json.loads(row.options_json or "{}").get("new_image") is True


def _status(name, **fields):
	frappe.db.set_value(DOCTYPE, name, fields)
	frappe.db.commit()


def _enqueue(name):
	try:
		frappe.enqueue(run_task, queue=redraw_queue(B2B_REDRAW_QUEUE), timeout=redraw.REDRAW_TIMEOUT * MAX_ATTEMPTS + 60,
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
		use_source_size = job.get("use_source_size") is True
		width, height = (None, None) if use_source_size or job.get("auto_size") is True else redraw._dimensions(
			job.get("width"), job.get("height"), kind)
		options = {"model": model, "prompt": prompt, "width": width, "height": height, "kind": kind,
			"store": store, "row_name": redraw._provider_row(model), "use_source_size": use_source_size}
		if job.get("new_image") is True:
			options["new_image"] = True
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
		options.pop("new_image", None)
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
		row["options"].update(auto_size=options["width"] is None, use_source_size=options["width"] is None)
		row["options"]["new_image"] = options.get("new_image") is True
		visible.append(row)
	return visible


@frappe.whitelist(methods=["GET"])
def list_new_workbench_redraw_images(draft_group):
	frappe.has_permission(capture.DOCTYPE, "write", throw=True)
	if not capture.DRAFT_KEY.fullmatch(str(draft_group or "")):
		frappe.throw("商品组标识有误。")
	owner = frappe.session.user
	drafts = set(frappe.get_list(capture.DOCTYPE, filters={"owner": owner, "workbench_draft": 1,
		"draft_group": draft_group}, pluck="name", limit_page_length=0))
	if not drafts:
		return []
	rows = frappe.get_all(DOCTYPE, filters={"owner": owner, "draft_group": draft_group, "status": "ready",
		"capture": ("in", sorted(drafts)), "result_file": ("is", "set")},
		fields=("name", "capture", "modified", "options_json"), order_by="modified desc, name desc")
	return [{"name": row.name, "capture": row.capture, "modified": row.modified} for row in rows if _new_image(row)]


@frappe.whitelist(methods=["GET"])
def download_workbench_redraw(task, inline=False):
	row = frappe.db.get_value(DOCTYPE, {"name": task, "owner": frappe.session.user, "status": "ready"},
		("capture", "result_file"), as_dict=True)
	if not row:
		frappe.throw("没有可下载的重绘结果。", frappe.PermissionError)
	_draft(row.capture)
	file = frappe.get_doc("File", row.result_file)
	file_type = {value: key for key, value in RESULT_SUFFIX.items()}[file.file_name.rsplit(".", 1)[-1]]
	frappe.response.update(type="download", filecontent=file.get_content(), content_type=file_type, filename=file.file_name)
	if inline:
		frappe.response.display_content_as = "inline"


@frappe.whitelist(methods=["POST"])
def add_new_workbench_redraw_image(task, gallery, modified):
	if not isinstance(gallery, str):
		frappe.throw("请选择有效的商品图片区。")
	owner = frappe.session.user
	row = frappe.db.get_value(DOCTYPE, {"name": task, "owner": owner}, ("capture",), as_dict=True)
	if not row:
		frappe.throw("找不到这个重绘结果。", frappe.PermissionError)
	doc = _draft(row.capture, for_update=True)
	job = frappe.get_doc(DOCTYPE, task, for_update=True)
	if (job.owner != owner or job.capture != doc.name or job.draft_group != doc.draft_group
		or not _new_image(job) or job.status != "ready" or not job.result_file):
		frappe.throw("请选择已生成的新图片。", frappe.PermissionError)
	if not modified or get_datetime(modified) != get_datetime(doc.modified):
		frappe.throw("商品已更新，请重新打开后再编辑。", frappe.TimestampMismatchError)
	sku = gallery not in {"main", "detail"}
	if sku:
		sku_groups = {f"sku_{row['id']}" for row in capture.manual_sku_rows(doc) or []}
		if gallery not in sku_groups:
			frappe.throw("请选择当前商品的 SKU。")
		if frappe.db.exists(DOCTYPE, {"capture": doc.name, "gallery": gallery, "status": ("in", sorted(ACTIVE))}):
			frappe.throw("这个 SKU 的图片正在重绘，请处理完后再替换。")
	result = frappe.get_doc("File", job.result_file)
	suffix = (result.file_name or "").rsplit(".", 1)[-1].lower()
	if (result.attached_to_doctype != DOCTYPE or result.attached_to_name != job.name or not result.is_private
		or result.is_folder or not (result.file_url or "").startswith("/private/files/") or suffix not in RESULT_SUFFIX.values()):
		frappe.throw("重绘结果文件有误。")

	file_name = f"redraw-{job.name}-{gallery}.{suffix}"
	copy = next((file for file in capture._images(doc.name) if file.file_name == file_name), None)
	if not copy:
		content = result.get_content()
		copy = capture._insert_image(doc, content, get_content_hash(content), suffix, file_name=file_name)
	previous = frappe.parse_json(doc.image_groups or "{}")
	current = previous.get(gallery, [])
	if copy.name not in current:
		groups = {**previous, gallery: [copy.name] if sku else [*current, copy.name]}
		capture._preserve_removed_images(groups, previous, set(groups.get(capture.REDRAW_ORIGINALS, [])))
		archive = capture.REMOVED_IMAGE_PREFIX + gallery
		if sku:
			edits = frappe.parse_json(doc.draft_image_edits or "{}")
			states = {**edits.get(archive, {}), **edits.pop(gallery, {})}
			edits[archive] = {name: states[name] for name in groups.get(archive, []) if name in states}
			doc.draft_image_edits = json.dumps(edits)
		doc.image_groups = json.dumps(groups)
		doc.save()
	images = capture._manual_image_groups(doc)
	return {"modified": doc.modified, "images": images.get(gallery, []),
		"archived": images.get(capture.REMOVED_IMAGE_PREFIX + gallery, []), "file": copy.name}


@frappe.whitelist(methods=["POST"])
def apply_workbench_redraw(batch, tasks, revisions):
	names = frappe.parse_json(tasks)
	revisions = frappe.parse_json(revisions)
	if (not capture.DRAFT_KEY.fullmatch(str(batch or "")) or not isinstance(names, list) or not 1 <= len(names) <= 100
		or any(not isinstance(name, str) or not capture.DRAFT_KEY.fullmatch(name) for name in names)
		or len(set(names)) != len(names) or not isinstance(revisions, dict)):
		frappe.throw("绘图结果标识有误。")

	owner = frappe.session.user
	filters = {"name": ("in", names), "owner": owner, "batch": batch}
	rows = frappe.get_all(DOCTYPE, filters=filters, fields=["name", "capture"])
	if len(rows) != len(names):
		frappe.throw("找不到该批次的绘图结果。", frappe.PermissionError)
	drafts = {name: _draft(name, for_update=True) for name in sorted({row.capture for row in rows})}
	jobs = {name: frappe.get_doc(DOCTYPE, name, for_update=True) for name in sorted(names)}
	groups = {name: frappe.parse_json(doc.image_groups or "{}") for name, doc in drafts.items()}
	edits = {name: frappe.parse_json(doc.draft_image_edits or "{}") for name, doc in drafts.items()}
	changed = set()
	seen = set()
	for name in names:
		job = jobs[name]
		if job.owner != owner or job.batch != batch or job.status != "ready" or not job.result_file:
			frappe.throw("请等选中的绘图结果全部生成后再保存。")
		if _new_image(job):
			frappe.throw("请从顶部的新图片区域选择放置位置。")
		doc = drafts[job.capture]
		slot = (doc.name, job.gallery, job.image_index)
		if job.draft_group != doc.draft_group or slot in seen:
			frappe.throw("绘图结果与当前草稿位置不一致。")
		seen.add(slot)
		gallery = groups[doc.name].get(job.gallery, [])
		result = frappe.get_doc("File", job.result_file, for_update=True)
		if result.is_private != 1 or not (result.file_url or "").startswith("/private/files/") or result.is_folder:
			frappe.throw("绘图结果文件有误。")
		attachment = (result.attached_to_doctype, result.attached_to_name)
		if (attachment == (doc.doctype, doc.name) and job.image_index < len(gallery)
			and gallery[job.image_index] == result.name):
			continue  # The previous save may have succeeded before the response reached the browser.
		if attachment != (DOCTYPE, job.name):
			frappe.throw("绘图结果不属于此任务。", frappe.PermissionError)
		if not revisions.get(doc.name) or get_datetime(revisions[doc.name]) != get_datetime(doc.modified):
			frappe.throw("商品已更新，请重新打开后再编辑。", frappe.TimestampMismatchError)
		_source(doc, job.gallery, job.image_index, job.source)
		states = edits[doc.name].setdefault(job.gallery, {})
		previous = states.get(job.source, {})
		state = {key: previous[key] for key in ("copied_from", "publish_with_detail", "publish_order") if key in previous}
		original = previous.get("redraw_original_name") or previous.get("original_name") or job.source
		state["redraw_original_name"] = original
		originals = groups[doc.name].setdefault(capture.REDRAW_ORIGINALS, [])
		if original not in originals:
			originals.append(original)
		gallery[job.image_index] = result.name
		if job.source not in gallery:
			states.pop(job.source, None)
		states[result.name] = state
		result.update({"attached_to_doctype": doc.doctype, "attached_to_name": doc.name, "folder": doc.image_folder})
		result.save(ignore_permissions=True)
		changed.add(doc.name)

	for name in sorted(changed):
		doc = drafts[name]
		previous = frappe.parse_json(doc.image_groups or "{}")
		capture._preserve_removed_images(groups[name], previous, set(groups[name][capture.REDRAW_ORIGINALS]))
		doc.image_groups = json.dumps(groups[name])
		doc.draft_image_edits = json.dumps(edits[name])
		doc.save()
	images = {name: capture._manual_image_groups(doc) for name, doc in drafts.items()}
	return {
		"revisions": {name: doc.modified for name, doc in drafts.items()},
		"images": [images[job.capture][job.gallery][job.image_index] for job in (jobs[name] for name in names)],
	}


@frappe.whitelist(methods=["POST"])
def clear_workbench_redraw(tasks):
	frappe.has_permission(capture.DOCTYPE, "write", throw=True)
	names = frappe.parse_json(tasks)
	if not isinstance(names, list) or len(names) > 500 or any(not isinstance(name, str) for name in names):
		frappe.throw("绘图任务标识有误。")
	for name in sorted(set(names)):
		row = frappe.db.get_value(DOCTYPE, {"name": name, "owner": frappe.session.user},
			("status", "options_json"), as_dict=True, for_update=True)
		if row and row.status not in ACTIVE and not (row.status == "ready" and _new_image(row)):
			frappe.delete_doc(DOCTYPE, name, ignore_permissions=True, delete_permanently=True)


def delete_capture_tasks(name):
	rows = frappe.get_all(DOCTYPE, filters={"capture": name}, fields=("name", "status"))
	if any(row.status in ACTIVE for row in rows):
		frappe.throw("还有后台绘图任务正在处理这个商品，请等绘图完成后再删除。")
	for row in rows:
		frappe.delete_doc(DOCTYPE, row.name, ignore_permissions=True, delete_permanently=True)
