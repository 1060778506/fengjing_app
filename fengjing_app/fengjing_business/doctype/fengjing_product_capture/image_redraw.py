import base64
import io
import math
import re
import time
from urllib.parse import urlsplit
from uuid import UUID, uuid4

import frappe
import requests
from frappe.utils import cint
from frappe.utils.file_manager import get_max_file_size
from PIL import Image, ImageOps

from ...ai_reference_images import ai_temporary_image_filename, ai_temporary_image_label, resize_ai_redraw_reference
from ...capture_redraw_queues import B2B_REDRAW_QUEUE, redraw_queue
from ..fengjing___product_corresponding_platform___configuration.fengjing___product_corresponding_platform___configuration import (
	CONFIG_DOCTYPE, TeamorouterRequestError, _get_teamorouter_config, _teamorouter_json,
)
from .fengjing_product_capture import DOCTYPE, _uploaded_images, hold_workbench_group
from .shopify_push import ShopifyClient, ShopifyPushError, _store


TTL = 1800
MAX_QUEUE_WAIT = 600
REDRAW_TIMEOUT = 540
SHOPIFY_CLEANUP_WARNING = "Shopify 没有确认删除本次重绘的临时图，请检查 Shopify 文件。"
# TeamoRouter can return a signed result URL from its image-generation CDN.
REDRAW_RESULT_HOSTS = {"download.xmimage2.cc.cd"}
MAX_REDRAW_DOWNLOAD = 25 * 1024 * 1024
MIME_TYPES = {"PNG": "image/png", "JPEG": "image/jpeg", "WEBP": "image/webp", "GIF": "image/gif"}
INPUT_MIME_TYPES = {"jpg": "image/jpeg", "png": "image/png", "webp": "image/webp", "gif": "image/gif"}
GEMINI_RATIOS = ("1:1", "2:3", "3:2", "3:4", "4:3", "4:5", "5:4", "9:16", "16:9", "21:9")


def _key(task, part):
	return f"product-capture-redraw:{task}:{part}"


def _get(task, part):
	return frappe.cache.get_value(_key(task, part), expires=True, use_local_cache=False)


def _set(task, part, value):
	frappe.cache.set_value(_key(task, part), value, expires_in_sec=TTL)


def _kind(model):
	if re.fullmatch(r"gpt-image-2(?:[.-][a-z0-9.-]+)?", model) and "upscale" not in model:
		return "gpt"
	if re.fullmatch(r"gemini-(?:[a-z0-9.-]+-image(?:-[a-z0-9.-]+)?|nano-banana-[a-z0-9.-]+)", model):
		return "gemini"
	frappe.throw("请选择支持重绘的 GPT Image 2 系列或 Gemini 图像模型。")


def _dimensions(width, height, kind):
	w, h = cint(width), cint(height)
	if not (1 <= w <= 4096 and 1 <= h <= 4096 and w * h <= 8_294_400):
		frappe.throw("生成尺寸需要为正整数，单边最多 4096 像素，总面积最多约 829 万像素。")
	if kind == "gpt" and (w % 16 or h % 16 or max(w, h) > 3840 or max(w, h) > min(w, h) * 3
	                      or w * h < 655_360):
		frappe.throw("GPT Image 重绘要求宽高为 16 的倍数，最长边不超过 3840，宽高比在 1:3 到 3:1 之间，且至少 655360 像素。")
	return w, h


def _gpt_source_size(width, height):
	long_edge, short_edge = max(width, height), min(width, height)
	short_edge = max(short_edge, long_edge / 3)
	area = long_edge * short_edge
	scale = min(3840 / long_edge, math.sqrt(max(655360, min(area, 8294400)) / area))
	long_px = min(3840, math.ceil(long_edge * scale / 16) * 16)
	min_short = math.ceil(max(long_px / 3, 655360 / long_px) / 16) * 16
	max_short = math.floor(min(long_px, 8294400 / long_px) / 16) * 16
	short_px = min(max_short, max(min_short, round(short_edge * scale / 16) * 16))
	return (long_px, short_px) if width >= height else (short_px, long_px)


def _provider_row(model):
	frappe.has_permission(CONFIG_DOCTYPE, "read", throw=True)
	rows = [row for row in frappe.get_doc(CONFIG_DOCTYPE).get("丰境_ai配置页面") or []
	        if row.get("丰境_ai来源") == "Teamorouter" and (row.get("丰境_ai秘钥") or "").strip()]
	if not rows:
		frappe.throw("请先配置 Teamorouter，再执行图片重绘。")
	row = next((row for row in rows if row.get("中转站模型") == model or
	            f'"{model}"' in (row.get("中转站模型列表_json") or "")), rows[0])
	_get_teamorouter_config(row.name)
	return row.name


@frappe.whitelist(methods=["POST"])
def start_redraw(model, prompt, width, height, store, group=None):
	frappe.has_permission(DOCTYPE, "create", throw=True)
	_store(store)
	model = str(model or "").strip()
	prompt = str(prompt or "").strip()
	if not prompt or len(prompt) > 24000:
		frappe.throw("请填写绘图提示词，最多 24000 字。")
	kind = _kind(model)
	width, height = _dimensions(width, height, kind)
	row_name = _provider_row(model)
	uploads = frappe.request.files.getlist("images")
	if len(uploads) != 1:
		frappe.throw("每项重绘任务需要一张原图。")
	source, _, suffix = _uploaded_images(uploads)[0]
	task = uuid4().hex
	state = {"owner": frappe.session.user, "status": "queued", "created": time.time()}
	if group:
		hold_workbench_group(group, task)
		state["group"] = group
	try:
		_set(task, "state", state)
		_set(task, "source", (source, suffix))
		frappe.enqueue(run_redraw, queue=redraw_queue(B2B_REDRAW_QUEUE), timeout=REDRAW_TIMEOUT, job_id=f"product-redraw-{task}",
		               task=task, row_name=row_name, model=model, prompt=prompt, width=width, height=height, kind=kind,
		               store=store)
	except Exception:
		frappe.cache.delete_value([_key(task, "source"), _key(task, "state")])
		_release_group(state, task)
		raise
	return {"task": task}


def _owned_state(task):
	if not isinstance(task, str) or not re.fullmatch(r"[0-9a-f]{32}", task):
		frappe.throw("重绘任务编号无效。")
	state = _get(task, "state")
	if not state or state["owner"] != frappe.session.user:
		frappe.throw("重绘任务已过期或无权查看。", frappe.PermissionError)
	return state


@frappe.whitelist(methods=["GET"])
def redraw_status(task):
	state = _owned_state(task)
	if state["status"] == "queued" and time.time() - state["created"] > MAX_QUEUE_WAIT:
		return {"status": "failed", "error": "重绘任务排队超时，请重试。"}
	if state["status"] == "running" and time.time() - state["started"] > REDRAW_TIMEOUT + 5:
		return {"status": "failed", "error": "重绘服务处理超时，请重试。"}
	return {"status": state["status"], "error": state.get("error"), "warning": state.get("warning")}


@frappe.whitelist(methods=["GET"])
def redraw_image(task):
	state = _owned_state(task)
	image = _get(task, "result") if state["status"] == "ready" else None
	if not image:
		frappe.throw("重绘结果尚未生成或已过期。")
	content, mime = image
	frappe.response.update(type="download", filecontent=content, content_type=mime,
	                       filename=f"redraw.{mime.split('/')[1]}", display_content_as="inline")


def _download_result(url):
	parsed = urlsplit(url)
	if parsed.scheme != "https" or parsed.netloc not in REDRAW_RESULT_HOSTS:
		raise TeamorouterRequestError("Teamorouter 返回的图片下载地址来自未识别的域名。")
	try:
		with requests.Session() as session:
			session.trust_env = False
			with session.get(url, timeout=(10, 45), stream=True, allow_redirects=False) as response:
				if response.status_code != 200:
					raise TeamorouterRequestError(f"Teamorouter 图片下载失败（HTTP {response.status_code}）。")
				content = bytearray()
				for chunk in response.iter_content(chunk_size=65536):
					content.extend(chunk)
					if len(content) > MAX_REDRAW_DOWNLOAD:
						raise TeamorouterRequestError("重绘图片超过下载大小限制，请缩小生成尺寸。")
				return bytes(content)
	except requests.RequestException as error:
		raise TeamorouterRequestError("Teamorouter 已完成重绘，但图片下载失败，请稍后重试。") from error


def _provider_edit(kind, model, prompt, source_url, mime, width, height, key, base_url):
	if kind == "gpt":
		data = _teamorouter_json("POST", f"{base_url}/images/edits", key, request_timeout=(10, 300),
			json={"model": model, "prompt": prompt, "images": [{"image_url": source_url}],
				"size": "auto" if width is None else f"{width}x{height}", "output_format": "webp"})
		for item in data.get("data") or []:
			if item.get("b64_json"):
				return base64.b64decode(item["b64_json"], validate=True)
			if item.get("url"):
				return _download_result(item["url"])
		return None

	config = {"responseModalities": ["IMAGE"]}
	if width is not None:
		ratio = min(GEMINI_RATIOS, key=lambda pair: abs(width / height - int(pair.split(":")[0]) / int(pair.split(":")[1])))
		config["imageConfig"] = {
			"aspectRatio": ratio, "imageSize": "1K" if max(width, height) <= 1024 else "2K" if max(width, height) <= 2048 else "4K",
		}
	data = _teamorouter_json("POST", f"{base_url.removesuffix('/v1')}/v1beta/models/{model}:generateContent",
		key, request_timeout=(10, 300), json={
			"contents": [{"parts": [{"text": prompt}, {"fileData": {"mimeType": mime, "fileUri": source_url}}]}],
			"generationConfig": config,
		})
	for candidate in data.get("candidates") or []:
		for part in (candidate.get("content") or {}).get("parts") or []:
			image = part.get("inlineData") or part.get("inline_data") or {}
			if image.get("data"):
				return base64.b64decode(image["data"], validate=True)
	return None


def _output_image(content, width, height):
	if not content:
		raise TeamorouterRequestError("模型没有返回图片，请检查模型和提示词后重试。")
	with Image.open(io.BytesIO(content)) as image:
		if width is None:
			if image.format not in {"PNG", "JPEG", "WEBP"}:
				raise TeamorouterRequestError("模型返回的图片格式不受支持。")
			if len(content) > get_max_file_size():
				raise TeamorouterRequestError("AI 生成的原尺寸图片超过上传大小限制。")
			image.verify()
			return content, MIME_TYPES[image.format]
		if image.size == (width, height) and image.format in {"PNG", "JPEG", "WEBP"} and len(content) <= get_max_file_size():
			image.verify()
			return content, MIME_TYPES[image.format]
		mode = "RGBA" if "A" in image.getbands() else "RGB"
		result = ImageOps.pad(image.convert(mode), (width, height), Image.Resampling.LANCZOS,
		                      color=(0, 0, 0, 0) if mode == "RGBA" else "white")
		buffer = io.BytesIO()
		result.save(buffer, "WEBP", quality=90)
		if buffer.tell() > get_max_file_size():
			raise TeamorouterRequestError("重绘结果超过上传文件限制，请缩小生成尺寸。")
		return buffer.getvalue(), "image/webp"


def _delete_redraw_source(client, filename, file_id):
	for _ in range(2):
		try:
			if not file_id:
				file_id = (client._file(filename) or {}).get("id")
			if file_id:
				client.delete_ai_images([file_id])
			return None
		except ShopifyPushError:
			continue
	frappe.log_error(title="重绘临时图片清理失败", message=f"{client.domain} · {filename}")
	return SHOPIFY_CLEANUP_WARNING


def _release_group(state, task):
	if state.get("group"):
		try:
			hold_workbench_group(state["group"], task, owner=state["owner"], release=True)
		except Exception:
			frappe.log_error(title="AI 绘图商品组释放失败")


def render_redraw(task, content, suffix, row_name, model, prompt, width, height, kind, store, use_source_size=False):
	if use_source_size:
		with Image.open(io.BytesIO(content)) as original:
			width, height = original.size
			if original.getexif().get(274) in {5, 6, 7, 8}:
				width, height = height, width
		prompt += f"\n原图画布尺寸为 {width} × {height} 像素。以此为画布尺寸参考，不要把这组像素数写到图上。"
		if kind == "gpt":
			width, height = _gpt_source_size(width, height)
	content, _ = resize_ai_redraw_reference(content)
	key, base_url, _ = _get_teamorouter_config(row_name)
	filename = ai_temporary_image_filename(suffix, identifier=UUID(task))
	with requests.Session() as session:
		session.trust_env = False
		client = ShopifyClient(session, _store(store))
		if not client.can_delete_files:
			raise ShopifyPushError("重绘暂存和清理原图需要 Shopify 的 write_files 权限。")
		file_id = None
		try:
			file = client._upload_file(content, filename, ai_temporary_image_label(filename))
			file_id = file["id"]
			ready = client._wait_for_images({filename: file})
			source_url = ready[filename]["image"]["url"]
			if urlsplit(source_url).netloc != "cdn.shopify.com" or not source_url.startswith("https://"):
				raise ShopifyPushError("Shopify 未返回有效的原图 CDN 链接。")
			rendered = _provider_edit(kind, model, prompt, source_url, INPUT_MIME_TYPES[suffix],
			                         width, height, key, base_url)
		finally:
			warning = _delete_redraw_source(client, filename, file_id)
	if use_source_size:
		return _output_image(rendered, None, None), warning
	return _output_image(rendered, width, height), warning


def run_redraw(task, row_name, model, prompt, width, height, kind, store):
	state = _get(task, "state")
	if not state:
		return
	warning = None
	final = {"status": "failed"}
	try:
		if time.time() - state["created"] > MAX_QUEUE_WAIT:
			raise TeamorouterRequestError("重绘任务排队超时，请重试。")
		source = _get(task, "source")
		if not source:
			raise TeamorouterRequestError("原图暂存已过期，请重试。")
		content, suffix = source
		_set(task, "state", {**state, "status": "running", "started": time.time()})
		result, warning = render_redraw(task, content, suffix, row_name, model, prompt, width, height, kind, store)
		_set(task, "result", result)
		final = {"status": "ready"}
	except (ShopifyPushError, TeamorouterRequestError, frappe.ValidationError) as error:
		final["error"] = str(error)
	except Exception:
		final["error"] = "重绘失败，模型返回的图片无法处理或服务暂不可用。"
	finally:
		if warning:
			final["warning"] = warning
			if final["status"] == "failed":
				final["error"] = f"{final['error']} {warning}"
		try:
			_set(task, "state", {**state, **final})
			frappe.cache.delete_value(_key(task, "source"))
		finally:
			_release_group(state, task)
