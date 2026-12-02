import base64
import io
import re
import time
from concurrent.futures import ThreadPoolExecutor
from urllib.parse import urlsplit
from uuid import uuid4

import frappe
import requests
from frappe.utils.file_manager import get_max_file_size
from PIL import Image, ImageOps

from ..fengjing___product_corresponding_platform___configuration.fengjing___product_corresponding_platform___configuration import (
	CONFIG_DOCTYPE, TeamorouterRequestError, _get_teamorouter_config, _teamorouter_json, get_configured_teamorouter_models,
)
from ..fengjing_product_capture_settings.fengjing_product_capture_settings import (
	get_ozon_image_settings, validate_ozon_redraw_size,
)
from .ozon_ai_temp_assets import (
	OzonTemporaryImage, ShopifyTemporaryImageError, cleanup_temporary_images, shopify_domain, shopify_temporary_stores,
)
from .ozon_product_capture import (
	DOCTYPE, _capture, _check_modified, _editable_image, _image_files, _redraw_preset, _redraw_sku_groups, _save_redraw_result,
)


REDRAW_TTL = 1800
REDRAW_TIMEOUT = 540
QUEUE_TIMEOUT = 600
REDRAW_PARALLEL = 3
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


def _redraw_options(model, shop, prompt, width, height):
	prompt = str(prompt or "").strip()
	if not prompt or len(prompt) > 24000:
		frappe.throw("请填写绘图提示词，最多 24000 字。")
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
		frappe.enqueue(method, queue="long", timeout=REDRAW_TIMEOUT, job_id=f"ozon-redraw-{tasks[0]}", **kwargs)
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
		{"task": uuid4().hex, **_redraw_sources(doc, preset, job.get("group"), job.get("slot"), job.get("source"),
			job.get("references"))}
		for job in jobs
	]
	tasks = [job["task"] for job in batch]
	_enqueue_redraw(run_ozon_redraw_batch, tasks, name=name, preset=preset, options=options, jobs=batch)
	return {"tasks": tasks}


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
			run_ozon_redraw(name=name, preset=preset, **options, **job)
		finally:
			frappe.destroy()

	with ThreadPoolExecutor(max_workers=REDRAW_PARALLEL) as pool:
		for _ in pool.map(run, jobs):
			pass


def run_ozon_redraw(task, name, source, shop, model, row, prompt, width, height, preset=None, group=None, slot=None,
	reference_names=None, reference_groups=None):
	state = _read(task, "state")
	if not state:
		return
	final = {"status": "failed", "error": "重绘失败，请检查模型配置后重试。"}
	warning = None
	try:
		if time.time() - state["at"] > QUEUE_TIMEOUT:
			raise OzonRedrawError("重绘任务排队超时，请重试。")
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
				for index, file_name in enumerate(source_names, 1):
					content = frappe.get_doc("File", file_name).get_content()
					with Image.open(io.BytesIO(content)) as image:
						mime = IMAGE_MIME.get(image.format)
					if not mime:
						raise OzonRedrawError("原图格式不支持重绘。")
					url = temporary.upload(f"{task}-{index}", content, mime)
					images.append({"image_url": url})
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
			stored = _save_redraw_result(name, task, preset, group, slot, source, buffer.getvalue(),
				combined=reference_names is not None, reference_groups=reference_groups)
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
		_write(task, "state", {**state, **final, "warning": warning})
