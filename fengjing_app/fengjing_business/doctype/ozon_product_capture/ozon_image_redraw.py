import base64
import io
import json
import re
import time
from concurrent.futures import ThreadPoolExecutor, as_completed
from itertools import chain
from math import ceil
from urllib.parse import urlsplit
from uuid import uuid4

import frappe
import requests
from frappe.utils import now_datetime
from frappe.utils.file_manager import get_max_file_size
from PIL import Image, ImageOps

from ...ai_reference_images import resize_ai_redraw_reference
from ...capture_redraw_queues import OZON_REDRAW_QUEUE, redraw_queue
from ..fengjing___product_corresponding_platform___configuration.fengjing___product_corresponding_platform___configuration import (
	CONFIG_DOCTYPE, TeamorouterRequestError, _get_teamorouter_config, _teamorouter_json, get_configured_teamorouter_models,
)
from ..fengjing_product_capture_settings.fengjing_product_capture_settings import (
	get_ozon_image_settings, validate_ozon_redraw_size,
)
from ..ozon_capture_ai_task.ozon_capture_ai_task import (
	DOCTYPE as TASK_DOCTYPE,
	REDRAW_RETRY_NOTICE, OzonAITaskCancelled, create_task, enqueue_task, ensure_task_active, schedule_redraw_retry,
	start_task, update_task,
)
from .ozon_ai_temp_assets import (
	OzonTemporaryImage, ShopifyTemporaryImageError, cleanup_temporary_images, shopify_domain, shopify_temporary_stores,
)
from .ozon_product_capture import (
	DOCTYPE, _capture, _check_modified, _editable_image, _image_files, _redraw_preset, _redraw_sku_groups, _save_redraw_result,
	save_ozon_task_original,
)


REDRAW_TTL = 1800
REDRAW_TIMEOUT = 540
QUEUE_TIMEOUT = 600
REDRAW_PARALLEL = 5
MAX_TASK_IMAGES = 300
IMAGE_MODEL = re.compile(r"gpt-image-(?:1|2)(?:[.-][a-z0-9.-]+)?")
RESULT_HOST = "download.xmimage2.cc.cd"
IMAGE_MIME = {"JPEG": "image/jpeg", "PNG": "image/png", "WEBP": "image/webp", "GIF": "image/gif"}


class OzonRedrawError(Exception):
	pass


def _configuration():
	config = frappe.get_single(CONFIG_DOCTYPE)
	config.check_permission("read")
	return config


def _models(config, preferred):
	routes = get_configured_teamorouter_models(config, preferred)
	return {model: row for model, row in routes.items() if IMAGE_MODEL.fullmatch(model) and "upscale" not in model}


@frappe.whitelist(methods=["GET"])
def ozon_redraw_options():
	frappe.has_permission(DOCTYPE, "write", throw=True)
	settings = get_ozon_image_settings()
	config = frappe.get_single(CONFIG_DOCTYPE)
	if not config.has_permission("read"):
		return {"settings": settings, "models": [], "shops": []}
	configured = get_configured_teamorouter_models(config)
	missing_model = next((row["model"] for row in settings["drawing_presets"] if row["model"] not in configured), None)
	return {
		"settings": settings,
		"models": list(_models(config, missing_model)),
		"shops": [{"id": key, "label": row.get("shop_alias") or shopify_domain(row.shop_domain)}
			for key, row in shopify_temporary_stores(config).items()],
	}


def _key(task, part):
	return f"ozon-capture-redraw:{task}:{part}"


def _read(task, part):
	return frappe.cache.get_value(_key(task, part), expires=True, use_local_cache=False)


def _write(task, part, value):
	frappe.cache.set_value(_key(task, part), value, expires_in_sec=REDRAW_TTL)


def _redraw_sources(doc, preset, group, slot, source, references=None):
	combined = references is not None
	if combined and not preset:
		frappe.throw("合并参考图时请选择绘图预设。")
	selected = frappe.parse_json(references) if combined else [{"group": group, "slot": slot, "source": source}]
	if not isinstance(selected, list) or not selected or any(
		not isinstance(item, dict) or not isinstance(item.get("group"), str)
		or not isinstance(item.get("source"), str) for item in selected
	):
		frappe.throw("请选择要参与 AI 的参考图。")
	source_names = []
	for item in selected:
		image_group = item["group"]
		_editable_image(doc, image_group, item.get("slot"), item["source"])
		if image_group.startswith("redraw_ref_") and (not preset or image_group != "redraw_ref_" + preset["id"]):
			frappe.throw("这张参考图不属于当前绘图预设。")
		source_names.append(item["source"])
	attachments = _image_files({"attached_to_name": doc.name, "name": ["in", source_names]})
	if {file.name for file in attachments} != set(source_names):
		frappe.throw("原图已移除，请重新打开商品。")
	return {
		"group": group, "slot": slot, "source": source,
		"reference_names": source_names if combined else None,
		"reference_groups": [item["group"] for item in selected] if combined else None,
	}


def _redraw_prompt(prompt):
	prompt = str(prompt or "").strip()
	if not prompt or len(prompt) > 24000:
		frappe.throw("请填写绘图提示词，最多 24000 字。")
	return prompt


def _redraw_options(model, shop, prompt, width, height):
	prompt = _redraw_prompt(prompt)
	if not all(re.fullmatch(r"[0-9]{1,4}", str(value)) for value in (width, height)):
		frappe.throw("请填写有效的生成尺寸。")
	width, height = int(width), int(height)
	validate_ozon_redraw_size(width, height)
	config = _configuration()
	row = _models(config, model).get(model)
	if not row or shop not in shopify_temporary_stores(config):
		frappe.throw("请选择已配置的图像模型和图片暂存店铺。")
	return {"shop": shop, "model": model, "row": row, "prompt": prompt, "width": width, "height": height}


def _enqueue_redraw(method, tasks, **kwargs):
	for task in tasks:
		_write(task, "state", {"owner": frappe.session.user, "status": "queued", "at": time.time()})
	try:
		frappe.enqueue(method, queue=redraw_queue(OZON_REDRAW_QUEUE), timeout=REDRAW_TIMEOUT,
			job_id=f"ozon-redraw-{tasks[0]}", **kwargs)
	except Exception:
		for task in tasks:
			frappe.cache.delete_value(_key(task, "state"))
		raise


@frappe.whitelist(methods=["POST"])
def start_ozon_redraw(name, modified, group, slot, source, model, shop, prompt, width, height, preset=None, references=None):
	doc = _capture(name, "write")
	_check_modified(doc, modified)
	preset = _redraw_preset(preset) if preset else None
	sources = _redraw_sources(doc, preset, group, slot, source, references)
	options = _redraw_options(model, shop, prompt, width, height)
	task = uuid4().hex
	_enqueue_redraw(run_ozon_redraw, [task], task=task, name=name, preset=preset, **options, **sources)
	return {"task": task}


@frappe.whitelist(methods=["POST"])
def start_ozon_redraw_batch(name, modified, preset, model, shop, prompt, width, height, jobs):
	doc = _capture(name, "write")
	_check_modified(doc, modified)
	preset = _redraw_preset(preset)
	jobs = frappe.parse_json(jobs)
	if not isinstance(jobs, list) or not 1 <= len(jobs) <= REDRAW_PARALLEL or any(
		not isinstance(job, dict) for job in jobs
	):
		frappe.throw(f"每批可以同时处理 1 至 {REDRAW_PARALLEL} 张重绘图。")
	options = _redraw_options(model, shop, prompt, width, height)
	batch = [
		{
			"task": uuid4().hex,
			**_redraw_sources(doc, preset, job.get("group"), job.get("slot"), job.get("source"), job.get("references")),
			"prompt": _redraw_prompt(job.get("prompt", options["prompt"])),
			"prompt_name": str(job.get("prompt_name") or "").strip()[:160],
		}
		for job in jobs
	]
	tasks = [job["task"] for job in batch]
	_enqueue_redraw(run_ozon_redraw_batch, tasks, name=name, preset=preset, options=options, jobs=batch)
	return {"tasks": tasks}


@frappe.whitelist(methods=["POST"])
def queue_ozon_redraw(name, preset, jobs, model=None, shop=None, prompt=None, width=None, height=None):
	doc = _capture(name, "write")
	preset = _redraw_preset(preset)
	jobs = frappe.parse_json(jobs)
	if not isinstance(jobs, list) or not jobs or any(not isinstance(job, dict) for job in jobs):
		frappe.throw("请选择要处理的图片。")
	counts = [job.get("count", 1) for job in jobs]
	if any(type(count) is not int or count < 1 for count in counts) or sum(counts) > MAX_TASK_IMAGES:
		frappe.throw(f"每个任务可以处理 1 至 {MAX_TASK_IMAGES} 张图片。")
	options = _redraw_options(model, shop, prompt, width, height) if any(not job.get("keep_original") for job in jobs) else {}
	operations = []
	for job, count in zip(jobs, counts, strict=True):
		group, slot, source = job.get("group"), job.get("slot"), job.get("source")
		if job.get("keep_original"):
			_redraw_sources(doc, preset, group, slot, source)
			if count != 1:
				frappe.throw("每张原图只保留一次。")
			operations.append({"group": group, "slot": slot, "source": source, "keep_original": True, "result_id": uuid4().hex})
			continue
		sources = _redraw_sources(doc, preset, group, slot, source, job.get("references"))
		instructions = _redraw_prompt(job.get("prompt", options["prompt"]))
		prompt_name = str(job.get("prompt_name") or "").strip()[:160]
		for _ in range(count):
			operations.append({**sources, "prompt": instructions, "prompt_name": prompt_name, "result_id": uuid4().hex})
	task = _queue_redraw_operations(doc, preset, options, operations)
	return {"task": task, "result_ids": [operation["result_id"] for operation in operations]}


def _queue_redraw_operations(doc, preset, options, operations):
	batch = f"{now_datetime()}|{uuid4().hex}"
	for position, operation in enumerate(operations):
		operation.setdefault("result_order", [batch, position])
	retry_data = {"preset": preset["id"], "options": {key: value for key, value in options.items() if key != "row"},
		"operations": operations}
	task = create_task(doc, "redraw", "AI 绘图已加入队列。", total=len(operations), preset_name=preset["preset_name"],
		retry_data=retry_data)
	_enqueue_redraw_job(task, doc, preset, options, operations)
	return task


def _enqueue_redraw_job(task, doc, preset, options, operations, *, resume=False):
	timeout = REDRAW_TIMEOUT * ceil(len(operations) / REDRAW_PARALLEL) + 60
	enqueue_task(task, run_ozon_capture_redraw_task, timeout, queue=redraw_queue(OZON_REDRAW_QUEUE), name=doc.name,
		preset=preset, options=options, operations=operations, automatic_retry=resume, resume=resume)


def retry_redraw_operations(doc, retry_data, completed):
	completed = set(completed) | set(frappe.parse_json(doc.workbench_edits or "{}").get("redraw_results", {}))
	operations = [op for op in retry_data["operations"] if op["result_id"] not in completed]
	if not operations:
		return None
	preset = _redraw_preset(retry_data["preset"])
	options = _redraw_options(**retry_data["options"]) if any(not op.get("keep_original") for op in operations) else {}
	return _queue_redraw_operations(doc, preset, options, operations)


def enqueue_redraw_retry(task, doc, retry_data):
	preset = _redraw_preset(retry_data["preset"])
	operations = retry_data["operations"]
	options = _redraw_options(**retry_data["options"]) if any(not op.get("keep_original") for op in operations) else {}
	frappe.db.set_value(TASK_DOCTYPE, task, {"status": "queued", "failed_count": 0, "message": "未完成的图片已重新排队。"})
	_enqueue_redraw_job(task, doc, preset, options, operations, resume=True)


def run_ozon_capture_redraw_task(task, name, preset, options, operations, *, resume=False):
	if not start_task(task, "正在处理图片…"):
		return
	site, sites_path, user = frappe.local.site, frappe.local.sites_path, frappe.session.user

	def process(operation):
		operation = dict(operation)
		image_task = operation.pop("result_id", None) or uuid4().hex
		try:
			frappe.init(site=site, sites_path=sites_path)
			frappe.connect()
			frappe.set_user(user)
			if operation.get("keep_original"):
				ensure_task_active(task, for_update=True)
				save_ozon_task_original(name, preset, operation["group"], operation["slot"], operation["source"],
					result_id=image_task, result_order=operation.get("result_order"))
				frappe.db.commit()
				return {"status": "ready"}
			return run_ozon_redraw(task=image_task, name=name, preset=preset, managed=True, capture_task=task,
				**{**options, **operation})
		except OzonAITaskCancelled:
			frappe.db.rollback()
			return {"status": "cancelled"}
		except (frappe.ValidationError, frappe.PermissionError) as error:
			frappe.db.rollback()
			return {"status": "failed", "error": str(error)}
		except Exception:
			frappe.db.rollback()
			frappe.log_error(title="Ozon AI 绘图任务失败")
			return {"status": "failed", "error": "图片处理失败，请查看错误日志。"}
		finally:
			frappe.destroy()

	total = len(operations)
	previous = set()
	if resume:
		recorded = frappe.db.get_value(TASK_DOCTYPE, task, "completed_operations")
		saved = frappe.db.get_value(DOCTYPE, name, "workbench_edits")
		previous = set(json.loads(recorded or "[]")) | set(json.loads(saved or "{}").get("redraw_results", {}))
	completed = [op["result_id"] for op in operations if op.get("result_id") in previous]
	pending = [op for op in operations if op.get("result_id") not in previous]
	succeeded, failed = len(completed), 0
	kept = sum(bool(op.get("keep_original")) for op in operations if op.get("result_id") in previous)
	error = warning = ""
	with ThreadPoolExecutor(max_workers=REDRAW_PARALLEL) as pool:
		futures = {pool.submit(process, operation): operation for operation in pending if not operation.get("keep_original")}
		generated = ((futures[future], future.result()) for future in as_completed(futures))
		# Keep originals after the AI requests finish, so they cannot jump ahead while the batch is processing.
		originals = ((operation, pool.submit(process, operation).result())
			for operation in pending if operation.get("keep_original"))
		for operation, result in chain(generated, originals):
			if result["status"] == "cancelled":
				continue
			if result["status"] == "ready":
				succeeded += 1
				kept += bool(operation.get("keep_original"))
				if operation.get("result_id"):
					completed.append(operation["result_id"])
			else:
				failed += 1
				error = error or result.get("error") or "图片处理失败。"
			warning = warning or result.get("warning") or ""
			if not update_task(task, succeeded=succeeded, failed_count=failed, completed_operations=json.dumps(completed),
				message=f"已处理 {succeeded + failed}/{total} 张。"):
				return
	message = f"重绘 {succeeded - kept} 张，保留原图 {kept} 张。"
	if failed:
		message += f"失败 {failed} 张。{error}"
	if warning:
		message += " " + warning
	if failed:
		message += " " + REDRAW_RETRY_NOTICE
	saved = update_task(task, status=("partial" if succeeded else "failed") if failed else "ready", message=message,
		succeeded=succeeded, failed_count=failed, completed_operations=json.dumps(completed))
	if saved and failed:
		schedule_redraw_retry(task)


def _owned_state(task):
	state = _read(task, "state") if re.fullmatch(r"[0-9a-f]{32}", str(task or "")) else None
	if not state or state["owner"] != frappe.session.user:
		frappe.throw("重绘任务已过期或无权查看。", frappe.PermissionError)
	return state


@frappe.whitelist(methods=["GET"])
def ozon_redraw_status(task, name=None):
	valid_task = re.fullmatch(r"[0-9a-f]{32}", str(task or ""))
	state = _read(task, "state") if valid_task else None
	if state and state["owner"] != frappe.session.user:
		frappe.throw("无权查看此重绘任务。", frappe.PermissionError)
	if name and valid_task and (not state or state["status"] == "failed"):
		doc = _capture(name, "read")
		row = frappe.parse_json(doc.workbench_edits or "{}").get("redraw_results", {}).get(task)
		if row:
			files = _image_files({"attached_to_name": name, "name": row["name"]})
			if files:
				return {"status": "ready", "modified": str(doc.modified), "result": {
					**row, "sku_groups": row.get("sku_groups") or _redraw_sku_groups([row.get("group")]),
					"url": files[0].file_url, "id": task,
				}}
	if not state:
		frappe.throw("重绘任务已过期或无权查看。", frappe.PermissionError)
	status = state["status"]
	limit = {"queued": QUEUE_TIMEOUT, "running": REDRAW_TIMEOUT + 5}.get(status)
	if limit and time.time() - state["at"] > limit:
		return {"status": "failed", "error": "重绘任务等待超时，请重试。"}
	return {key: state.get(key) for key in ("status", "error", "warning", "result", "modified")}


@frappe.whitelist(methods=["GET"])
def ozon_redraw_result(task):
	state = _owned_state(task)
	content = _read(task, "image") if state["status"] == "ready" else None
	if not content:
		frappe.throw("重绘结果尚未生成或已过期。")
	frappe.response.update(type="download", filecontent=content, content_type="image/webp",
		filename="ozon-redraw.webp", display_content_as="inline")


def _result_bytes(response, session):
	for item in response.get("data") or []:
		if item.get("b64_json"):
			return base64.b64decode(item["b64_json"], validate=True)
		if url := item.get("url"):
			parsed = urlsplit(url)
			if parsed.scheme != "https" or parsed.netloc != RESULT_HOST:
				raise OzonRedrawError("重绘服务返回了无法验证的图片地址。")
			with session.get(url, timeout=(10, 45), stream=True, allow_redirects=False) as download:
				if download.status_code != 200:
					raise OzonRedrawError("重绘图片下载失败。")
				buffer = bytearray()
				for chunk in download.iter_content(chunk_size=65536):
					buffer.extend(chunk)
					if len(buffer) > 25 * 1024 * 1024:
						raise OzonRedrawError("重绘结果过大，请缩小生成尺寸。")
				return bytes(buffer)
	raise OzonRedrawError("模型没有返回图片。")


def run_ozon_redraw_batch(name, preset, options, jobs):
	site, sites_path, user = frappe.local.site, frappe.local.sites_path, frappe.session.user

	def run(job):
		try:
			frappe.init(site=site, sites_path=sites_path)
			frappe.connect()
			frappe.set_user(user)
			run_ozon_redraw(name=name, preset=preset, **{**options, **job})
		finally:
			frappe.destroy()

	with ThreadPoolExecutor(max_workers=REDRAW_PARALLEL) as pool:
		for _ in pool.map(run, jobs):
			pass


def run_ozon_redraw(task, name, source, shop, model, row, prompt, width, height, preset=None, group=None, slot=None,
	reference_names=None, reference_groups=None, prompt_name=None, managed=False, capture_task=None, result_order=None):
	state = None if managed else _read(task, "state")
	if not managed and not state:
		return
	final = {"status": "failed", "error": "重绘失败，请检查模型配置后重试。"}
	warning = None
	try:
		if capture_task:
			ensure_task_active(capture_task)
		if state and time.time() - state["at"] > QUEUE_TIMEOUT:
			raise OzonRedrawError("重绘任务排队超时，请重试。")
		if state:
			_write(task, "state", {**state, "status": "running", "at": time.time()})
		source_names = reference_names if reference_names is not None else [source]
		attachments = _image_files({"attached_to_name": name, "name": ["in", source_names]})
		if {file.name for file in attachments} != set(source_names):
			raise OzonRedrawError("原图已移除。")
		key, base_url, _ = _get_teamorouter_config(row)
		with requests.Session() as session:
			session.trust_env = False
			store = shopify_temporary_stores(_configuration()).get(shop)
			if not store:
				raise OzonRedrawError("图片暂存店铺已变更。")
			temporary = OzonTemporaryImage(session, store)
			try:
				images = []
				for file_name in source_names:
					content, image_format = resize_ai_redraw_reference(frappe.get_doc("File", file_name).get_content())
					mime = IMAGE_MIME.get(image_format)
					if not mime:
						raise OzonRedrawError("原图格式不支持重绘。")
					url = temporary.upload(content, mime)
					images.append({"image_url": url})
				if capture_task:
					ensure_task_active(capture_task)
				response = _teamorouter_json("POST", f"{base_url}/images/edits", key, request_timeout=(10, 300),
					json={"model": model, "prompt": prompt, "images": images,
						"size": f"{width}x{height}", "output_format": "webp"})
				result = _result_bytes(response, session)
			finally:
				warning = cleanup_temporary_images(temporary, store)
		with Image.open(io.BytesIO(result)) as image:
			output = ImageOps.pad(image.convert("RGBA"), (width, height), Image.Resampling.LANCZOS, color=(0, 0, 0, 0))
			buffer = io.BytesIO()
			output.save(buffer, "WEBP", quality=92)
		if buffer.tell() > get_max_file_size():
			raise OzonRedrawError("重绘结果超过文件大小限制。")
		if preset:
			if capture_task:
				ensure_task_active(capture_task, for_update=True)
			stored = _save_redraw_result(name, task, preset, group, slot, source, buffer.getvalue(),
				combined=reference_names is not None, reference_groups=reference_groups, prompt_name=prompt_name,
				result_order=result_order)
			frappe.db.commit()
			final = {"status": "ready", **stored}
		else:
			_write(task, "image", buffer.getvalue())
			final = {"status": "ready"}
	except (OzonRedrawError, ShopifyTemporaryImageError, TeamorouterRequestError, frappe.ValidationError) as error:
		frappe.db.rollback()
		final["error"] = str(error)
	except (requests.RequestException, ValueError, OSError, KeyError):
		frappe.db.rollback()
	finally:
		if state:
			_write(task, "state", {**state, **final, "warning": warning})
	return {**final, "warning": warning}
