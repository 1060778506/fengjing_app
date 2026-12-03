import io
import re
import time
from contextlib import contextmanager
from urllib.parse import urlsplit
from uuid import uuid4

import frappe
import requests
from PIL import Image, ImageOps

from ...ai_reference_images import ai_temporary_image_filename, ai_temporary_image_label, limit_ai_reference_width
from ..fengjing___product_corresponding_platform___configuration.fengjing___product_corresponding_platform___configuration import CONFIG_DOCTYPE
from .ozon_product_capture import DOCTYPE


SHOPIFY_API_VERSION = "2026-10"
SHOP_DOMAIN = re.compile(r"[a-z0-9][a-z0-9-]*\.myshopify\.com")


class OzonProductAiError(Exception):
	pass


class ShopifyTemporaryImageError(Exception):
	pass


def shopify_domain(value):
	return str(value or "").strip().lower().rstrip("/").removeprefix("https://")


def shopify_temporary_stores(config):
	return {row.name: row for row in config.get("shopify_configurations") or []
		if SHOP_DOMAIN.fullmatch(shopify_domain(row.shop_domain)) and row.client_id and row.client_secret}


def temporary_site_config(shop=None):
	config = frappe.get_single(CONFIG_DOCTYPE)
	config.check_permission("read")
	stores = shopify_temporary_stores(config)
	store = stores.get(shop) if shop else next(iter(stores.values()), None)
	if not store:
		raise OzonProductAiError("请在「配置丰境app」的 Shopify 子表配置可用的店铺。")
	return store


class OzonTemporaryImage:
	def __init__(self, session, shop):
		self.session = session
		self.base = "https://" + shopify_domain(shop.shop_domain)
		response = session.post(self.base + "/admin/oauth/access_token", data={
			"grant_type": "client_credentials", "client_id": shop.client_id.strip(), "client_secret": shop.client_secret.strip(),
		}, timeout=(10, 25), allow_redirects=False)
		response.raise_for_status()
		data = response.json()
		if not response.ok or not data.get("access_token") or "write_files" not in data.get("scope", "").split(","):
			raise ShopifyTemporaryImageError("Shopify 临时上传需要 write_files 权限。")
		self.token = data["access_token"]
		self.file_ids = []
		self.cleanup_warning = ""

	def graphql(self, field, query, variables):
		response = self.session.post(f"{self.base}/admin/api/{SHOPIFY_API_VERSION}/graphql.json",
			headers={"X-Shopify-Access-Token": self.token}, json={"query": query, "variables": variables},
			timeout=(10, 25), allow_redirects=False)
		response.raise_for_status()
		data = response.json()
		result = (data.get("data") or {}).get(field)
		if not response.ok or data.get("errors") or result is None or (isinstance(result, dict) and result.get("userErrors")):
			raise ShopifyTemporaryImageError(f"Shopify 暂存图片失败（{field}）。")
		return result

	def upload(self, content, mime):
		extension = "jpg" if mime == "image/jpeg" else mime.split("/")[-1]
		filename = ai_temporary_image_filename(extension)
		staged = self.graphql("stagedUploadsCreate",
			"mutation($input: [StagedUploadInput!]!) { stagedUploadsCreate(input: $input) { "
			"stagedTargets { url resourceUrl parameters { name value } } userErrors { message } } }",
			{"input": [{"filename": filename, "mimeType": mime, "resource": "IMAGE", "httpMethod": "POST"}]})
		target = next(iter(staged["stagedTargets"]), None)
		if not target or urlsplit(target["url"]).scheme != "https":
			raise ShopifyTemporaryImageError("Shopify 没有返回有效的暂存地址。")
		response = self.session.post(target["url"], data={item["name"]: item["value"] for item in target["parameters"]},
			files={"file": (filename, content, mime)}, timeout=(10, 30), allow_redirects=False)
		if not 200 <= response.status_code < 300:
			raise ShopifyTemporaryImageError("Shopify 未接收暂存图片。")
		created = self.graphql("fileCreate",
			"mutation($input: [FileCreateInput!]!) { fileCreate(files: $input) { files { id } userErrors { message } } }",
			{"input": [{"filename": filename, "contentType": "IMAGE", "alt": ai_temporary_image_label(filename),
				"originalSource": target["resourceUrl"],
				"duplicateResolutionMode": "RAISE_ERROR"}]})
		remote = next(iter(created["files"]), None)
		if not remote:
			raise ShopifyTemporaryImageError("Shopify 没有返回暂存图片。")
		file_id = remote["id"]
		self.file_ids.append(file_id)
		for _ in range(12):
			node = self.graphql("node",
				"query($id: ID!) { node(id: $id) { ... on MediaImage { fileStatus image { url } } } }",
				{"id": file_id})
			if node["fileStatus"] == "FAILED":
				break
			url = (node.get("image") or {}).get("url", "")
			if node["fileStatus"] == "READY" and url.startswith("https://cdn.shopify.com/"):
				return url
			time.sleep(1.5)
		raise ShopifyTemporaryImageError("Shopify 暂存图片尚未就绪，请重试。")

	def _remaining_files(self):
		nodes = self.graphql("nodes", "query($ids: [ID!]!) { nodes(ids: $ids) { id } }", {"ids": self.file_ids})
		if not isinstance(nodes, list) or len(nodes) != len(self.file_ids) or any(
			row is not None and (not isinstance(row, dict) or row.get("id") not in self.file_ids) for row in nodes
		):
			raise ShopifyTemporaryImageError("Shopify 未返回完整的临时图片状态。")
		self.file_ids = [row["id"] for row in nodes if row and row.get("id") in self.file_ids]

	def close(self, delays=(1, 3)):
		last_error = None
		for delay in (0, *delays):
			if not self.file_ids:
				return
			if delay:
				time.sleep(delay)
			try:
				self._remaining_files()
				if not self.file_ids:
					return
				self.graphql("fileDelete",
					"mutation($ids: [ID!]!) { fileDelete(fileIds: $ids) { deletedFileIds userErrors { message } } }",
					{"ids": self.file_ids})
				self._remaining_files()
			except (ShopifyTemporaryImageError, requests.RequestException, ValueError, KeyError) as exc:
				last_error = exc
		if self.file_ids:
			raise ShopifyTemporaryImageError("Shopify 未确认删除全部临时图片。") from last_error


def cleanup_temporary_images(temporary, shop):
	try:
		temporary.close()
	except ShopifyTemporaryImageError:
		try:
			frappe.enqueue(retry_temporary_image_cleanup, queue="short", timeout=420,
				job_id=f"ozon-ai-image-cleanup-{uuid4().hex}", shop=shop.name, domain=shopify_domain(shop.shop_domain),
				file_ids=list(temporary.file_ids))
			temporary.cleanup_warning = "Shopify 临时图清理正在后台重试。"
		except Exception:
			temporary.cleanup_warning = "Shopify 临时图未确认删除，请查看店铺文件。"
			frappe.log_error(title="Ozon AI 临时图片清理未能加入队列")
	return temporary.cleanup_warning


def retry_temporary_image_cleanup(shop, domain, file_ids):
	store = temporary_site_config(shop)
	if shopify_domain(store.shop_domain) != domain:
		raise ShopifyTemporaryImageError("Shopify 店铺地址已变更，无法核对本次临时图片。")
	with requests.Session() as session:
		session.trust_env = False
		temporary = OzonTemporaryImage(session, store)
		temporary.file_ids = list(file_ids)
		temporary.close(delays=(5, 15, 30))


def _compressed_file(capture_name, file_id):
	file = frappe.get_doc("File", file_id)
	if (file.attached_to_doctype != DOCTYPE or file.attached_to_name != capture_name
		or not file.is_private or not (file.file_url or "").startswith("/private/files/")):
		raise OzonProductAiError("商品图片附件已变更，请刷新后重试。")
	try:
		with Image.open(io.BytesIO(file.get_content())) as source:
			image = ImageOps.exif_transpose(source)
			rgba = limit_ai_reference_width(image).convert("RGBA")
			background = Image.new("RGB", rgba.size, "white")
			background.paste(rgba, mask=rgba.getchannel("A"))
	except (OSError, ValueError, Image.DecompressionBombError) as exc:
		raise OzonProductAiError("有商品图片无法读取，请检查该商品的图片后重试。") from exc
	output = io.BytesIO()
	background.save(output, format="JPEG", quality=87, optimize=True)
	return output.getvalue()


@contextmanager
def temporary_image_session(shop):
	with requests.Session() as session:
		session.trust_env = False
		try:
			temporary = OzonTemporaryImage(session, shop)
		except (requests.RequestException, ShopifyTemporaryImageError, ValueError) as exc:
			raise OzonProductAiError("Shopify 临时图片店铺认证失败，请检查店铺配置和文件权限。") from exc
		try:
			yield temporary
		finally:
			cleanup_temporary_images(temporary, shop)


def upload_temporary_images(capture_name, file_ids, temporary):
	links = {}
	for file_id in file_ids:
		try:
			links[file_id] = temporary.upload(_compressed_file(capture_name, file_id), "image/jpeg")
		except ShopifyTemporaryImageError as exc:
			raise OzonProductAiError(str(exc)) from exc
		except (requests.RequestException, ValueError, KeyError) as exc:
			raise OzonProductAiError("Shopify 临时图片上传失败，请核对店铺配置或稍后重试。") from exc
	return links
