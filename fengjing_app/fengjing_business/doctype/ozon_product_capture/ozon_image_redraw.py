import base64
import io
import json
import re
import time
from urllib.parse import urlsplit
from uuid import uuid4

import frappe
import requests
from frappe.utils.file_manager import get_max_file_size
from PIL import Image, ImageOps

from ..fengjing___product_corresponding_platform___configuration.fengjing___product_corresponding_platform___configuration import (
	CONFIG_DOCTYPE, TeamorouterRequestError, _get_teamorouter_config, _teamorouter_json,
)
from .ozon_product_capture import DOCTYPE, _capture, _check_modified, _editable_image, _image_files


REDRAW_TTL = 1800
REDRAW_TIMEOUT = 540
QUEUE_TIMEOUT = 600
SHOPIFY_API_VERSION = "2026-10"
SHOP_DOMAIN = re.compile(r"[a-z0-9][a-z0-9-]*\.myshopify\.com")
IMAGE_MODEL = re.compile(r"gpt-image-(?:1|2)(?:[.-][a-z0-9.-]+)?")
RESULT_HOST = "download.xmimage2.cc.cd"
IMAGE_MIME = {"JPEG": "image/jpeg", "PNG": "image/png", "WEBP": "image/webp", "GIF": "image/gif"}


class OzonRedrawError(Exception):
	pass


def _configuration():
	config = frappe.get_single(CONFIG_DOCTYPE)
	config.check_permission("read")
	return config


def _shop_domain(value):
	text = str(value or "").strip().lower().rstrip("/")
	return text.removeprefix("https://")


def _models(config):
	available = {}
	for row in config.get("丰境_ai配置页面") or []:
		if row.get("丰境_ai来源") != "Teamorouter" or not row.get("丰境_ai秘钥"):
			continue
		try:
			cached = json.loads(row.get("中转站模型列表_json") or "[]")
		except ValueError:
			cached = []
		for model in [row.get("中转站模型"), *(cached if isinstance(cached, list) else [])]:
			if isinstance(model, str) and IMAGE_MODEL.fullmatch(model) and "upscale" not in model:
				available.setdefault(model, row.name)
	return available


def _shops(config):
	return {row.name: row for row in config.get("shopify_configurations") or []
		if SHOP_DOMAIN.fullmatch(_shop_domain(row.shop_domain)) and row.client_id and row.client_secret}


@frappe.whitelist(methods=["GET"])
def ozon_redraw_options():
	frappe.has_permission(DOCTYPE, "write", throw=True)
	config = _configuration()
	return {
		"models": list(_models(config)),
		"shops": [{"id": key, "label": row.get("shop_alias") or _shop_domain(row.shop_domain)}
			for key, row in _shops(config).items()],
	}


def _key(task, part):
	return f"ozon-capture-redraw:{task}:{part}"


def _read(task, part):
	return frappe.cache.get_value(_key(task, part), expires=True, use_local_cache=False)


def _write(task, part, value):
	frappe.cache.set_value(_key(task, part), value, expires_in_sec=REDRAW_TTL)


@frappe.whitelist(methods=["POST"])
def start_ozon_redraw(name, modified, group, slot, source, model, shop, prompt, width, height):
	doc = _capture(name, "write")
	_check_modified(doc, modified)
	_editable_image(doc, group, slot, source)
	if not _image_files({"attached_to_name": name, "name": source}):
		frappe.throw("原图已移除，请重新打开商品。")
	prompt = str(prompt or "").strip()
	if not prompt or len(prompt) > 24000:
		frappe.throw("请填写绘图提示词，最多 24000 字。")
	if not all(re.fullmatch(r"[0-9]{1,4}", str(value)) for value in (width, height)):
		frappe.throw("请填写有效的生成尺寸。")
	width, height = int(width), int(height)
	if (min(width, height) < 16 or max(width, height) > 3840 or width % 16 or height % 16
		or max(width, height) > min(width, height) * 3 or not 655360 <= width * height <= 8294400):
		frappe.throw("生成宽高需为 16 的倍数，最长边不超过 3840，宽高比在 1:3 到 3:1 之间。")
	config = _configuration()
	row = _models(config).get(model)
	if not row or shop not in _shops(config):
		frappe.throw("请选择已配置的图像模型和图片暂存店铺。")
	task = uuid4().hex
	_write(task, "state", {"owner": frappe.session.user, "status": "queued", "at": time.time()})
	try:
		frappe.enqueue(run_ozon_redraw, queue="long", timeout=REDRAW_TIMEOUT, job_id=f"ozon-redraw-{task}",
			task=task, name=name, source=source, shop=shop, model=model, row=row, prompt=prompt, width=width, height=height)
	except Exception:
		frappe.cache.delete_value(_key(task, "state"))
		raise
	return {"task": task}


def _owned_state(task):
	state = _read(task, "state") if re.fullmatch(r"[0-9a-f]{32}", str(task or "")) else None
	if not state or state["owner"] != frappe.session.user:
		frappe.throw("重绘任务已过期或无权查看。", frappe.PermissionError)
	return state


@frappe.whitelist(methods=["GET"])
def ozon_redraw_status(task):
	state = _owned_state(task)
	status = state["status"]
	limit = {"queued": QUEUE_TIMEOUT, "running": REDRAW_TIMEOUT + 5}.get(status)
	if limit and time.time() - state["at"] > limit:
		return {"status": "failed", "error": "重绘任务等待超时，请重试。"}
	return {key: state.get(key) for key in ("status", "error", "warning")}


@frappe.whitelist(methods=["GET"])
def ozon_redraw_result(task):
	state = _owned_state(task)
	content = _read(task, "image") if state["status"] == "ready" else None
	if not content:
		frappe.throw("重绘结果尚未生成或已过期。")
	frappe.response.update(type="download", filecontent=content, content_type="image/webp",
		filename="ozon-redraw.webp", display_content_as="inline")


class OzonTemporaryImage:
	def __init__(self, session, shop):
		self.session = session
		self.base = "https://" + _shop_domain(shop.shop_domain)
		response = session.post(self.base + "/admin/oauth/access_token", data={
			"grant_type": "client_credentials", "client_id": shop.client_id.strip(), "client_secret": shop.client_secret.strip(),
		}, timeout=(10, 25), allow_redirects=False)
		response.raise_for_status()
		data = response.json()
		if not response.ok or not data.get("access_token") or "write_files" not in data.get("scope", "").split(","):
			raise OzonRedrawError("Shopify 临时上传需要 write_files 权限。")
		self.token = data["access_token"]
		self.file_id = None

	def graphql(self, field, query, variables):
		response = self.session.post(f"{self.base}/admin/api/{SHOPIFY_API_VERSION}/graphql.json",
			headers={"X-Shopify-Access-Token": self.token}, json={"query": query, "variables": variables},
			timeout=(10, 25), allow_redirects=False)
		response.raise_for_status()
		data = response.json()
		result = (data.get("data") or {}).get(field)
		if not response.ok or data.get("errors") or not result or result.get("userErrors"):
			raise OzonRedrawError(f"Shopify 暂存图片失败（{field}）。")
		return result

	def upload(self, task, content, mime):
		filename = f"fj-ozon-ai-{task}.{mime.split('/')[-1]}"
		staged = self.graphql("stagedUploadsCreate",
			"mutation($input: [StagedUploadInput!]!) { stagedUploadsCreate(input: $input) { "
			"stagedTargets { url resourceUrl parameters { name value } } userErrors { message } } }",
			{"input": [{"filename": filename, "mimeType": mime, "resource": "IMAGE", "httpMethod": "POST"}]})
		target = next(iter(staged["stagedTargets"]), None)
		if not target or urlsplit(target["url"]).scheme != "https":
			raise OzonRedrawError("Shopify 没有返回有效的暂存地址。")
		response = self.session.post(target["url"], data={item["name"]: item["value"] for item in target["parameters"]},
			files={"file": (filename, content, mime)}, timeout=(10, 30), allow_redirects=False)
		if not 200 <= response.status_code < 300:
			raise OzonRedrawError("Shopify 未接收暂存图片。")
		created = self.graphql("fileCreate",
			"mutation($input: [FileCreateInput!]!) { fileCreate(files: $input) { files { id } userErrors { message } } }",
			{"input": [{"filename": filename, "contentType": "IMAGE", "originalSource": target["resourceUrl"],
				"duplicateResolutionMode": "RAISE_ERROR"}]})
		remote = next(iter(created["files"]), None)
		if not remote:
			raise OzonRedrawError("Shopify 没有返回暂存图片。")
		self.file_id = remote["id"]
		for _ in range(12):
			node = self.graphql("node",
				"query($id: ID!) { node(id: $id) { ... on MediaImage { fileStatus image { url } } } }",
				{"id": self.file_id})
			if node["fileStatus"] == "FAILED":
				break
			url = (node.get("image") or {}).get("url", "")
			if node["fileStatus"] == "READY" and url.startswith("https://cdn.shopify.com/"):
				return url
			time.sleep(1.5)
		raise OzonRedrawError("Shopify 暂存图片尚未就绪，请重试。")

	def close(self):
		if not self.file_id:
			return
		result = self.graphql("fileDelete",
			"mutation($ids: [ID!]!) { fileDelete(fileIds: $ids) { deletedFileIds userErrors { message } } }",
			{"ids": [self.file_id]})
		if self.file_id not in result["deletedFileIds"]:
			raise OzonRedrawError("Shopify 未确认删除临时图片。")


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


def run_ozon_redraw(task, name, source, shop, model, row, prompt, width, height):
	state = _read(task, "state")
	if not state:
		return
	final = {"status": "failed", "error": "重绘失败，请检查模型配置后重试。"}
	warning = None
	try:
		if time.time() - state["at"] > QUEUE_TIMEOUT:
			raise OzonRedrawError("重绘任务排队超时，请重试。")
		_write(task, "state", {**state, "status": "running", "at": time.time()})
		if not _image_files({"attached_to_name": name, "name": source}):
			raise OzonRedrawError("原图已移除。")
		file = frappe.get_doc("File", source)
		content = file.get_content()
		with Image.open(io.BytesIO(content)) as image:
			mime = IMAGE_MIME.get(image.format)
		if not mime:
			raise OzonRedrawError("原图格式不支持重绘。")
		key, base_url, _ = _get_teamorouter_config(row)
		with requests.Session() as session:
			session.trust_env = False
			store = _shops(_configuration()).get(shop)
			if not store:
				raise OzonRedrawError("图片暂存店铺已变更。")
			temporary = OzonTemporaryImage(session, store)
			try:
				url = temporary.upload(task, content, mime)
				response = _teamorouter_json("POST", f"{base_url}/images/edits", key, request_timeout=(10, 300),
					json={"model": model, "prompt": prompt, "images": [{"image_url": url}],
						"size": f"{width}x{height}", "output_format": "webp"})
				result = _result_bytes(response, session)
			finally:
				try:
					temporary.close()
				except (OzonRedrawError, requests.RequestException, ValueError, KeyError):
					warning = "Shopify 临时图未确认清理，请检查店铺文件。"
		with Image.open(io.BytesIO(result)) as image:
			output = ImageOps.pad(image.convert("RGBA"), (width, height), Image.Resampling.LANCZOS, color=(0, 0, 0, 0))
			buffer = io.BytesIO()
			output.save(buffer, "WEBP", quality=92)
		if buffer.tell() > get_max_file_size():
			raise OzonRedrawError("重绘结果超过文件大小限制。")
		_write(task, "image", buffer.getvalue())
		final = {"status": "ready"}
	except (OzonRedrawError, TeamorouterRequestError, frappe.ValidationError) as error:
		final["error"] = str(error)
	except (requests.RequestException, ValueError, OSError, KeyError):
		pass
	finally:
		_write(task, "state", {**state, **final, "warning": warning})
