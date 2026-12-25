import hashlib
import html
import io
import json
import mimetypes
import re
import time
from datetime import timedelta
from pathlib import Path
from urllib.parse import urlsplit
from unicodedata import normalize
from uuid import NAMESPACE_URL, uuid4, uuid5

import frappe
import requests
from frappe.utils import cint, get_datetime, now_datetime
from PIL import Image, ImageOps, UnidentifiedImageError
from urllib3.filepost import choose_boundary, encode_multipart_formdata

from ...ai_reference_images import AI_REFERENCE_WIDTH, ai_temporary_image_filename, ai_temporary_image_label, limit_ai_reference_width
from .fengjing_product_capture import (
	DOCTYPE, MANUAL_PLATFORM, MAX_IMAGES, _amount, _images, _uploaded_images, active_shopify_links,
	manual_sku_rows, push_active, require_editable_capture, require_idle_workbench_for_shopify, shopify_video_file,
)
from . import shopify_schedule
from .shopify_taxonomy import ai_category_candidates, category_lineage, category_page, category_paths


CONFIGURATION = "Fengjing - Product Corresponding Platform - Configuration"
API_VERSION = "2026-10"
TIMEOUT = 480
VIDEO_PUSH_TIMEOUT = 900
VIDEO_WAIT_LIMIT = timedelta(minutes=30)
VIDEO_RECHECK_AFTER = timedelta(minutes=1)
RETRYABLE_HTTP = {429, 500, 502, 503, 504}
PRODUCT_FIELDS = "id handle status variants(first: 2) { nodes { id } }"
LOCATION_ID = re.compile(r"gid://shopify/Location/[0-9]+")
VARIANT_OPTION = "Pack"
AI_IMAGE_MANIFEST_TTL = 24 * 60 * 60


class ShopifyPushError(Exception):
	pass


class ShopifyVideoProcessing(ShopifyPushError):
	def __init__(self, video_id):
		self.video_id = video_id
		super().__init__("Shopify 正在处理视频，就绪后会自动继续推送。")


ALL_PRODUCTS_COLLECTION = "All Products"


def _domain(value):
	raw = (value or "").strip().lower()
	try:
		parsed = urlsplit(raw if "://" in raw else "https://" + raw)
	except ValueError:
		return ""
	if parsed.scheme == "https" and re.fullmatch(r"[a-z0-9][a-z0-9-]*\.myshopify\.com", parsed.netloc):
		return parsed.netloc
	return ""


def shopify_stores():
	if not frappe.has_permission(CONFIGURATION, "read"):
		return []
	config = frappe.get_single(CONFIGURATION)
	return [{"id": row.name, "domain": row.shop_domain, "alias": str(row.get("shop_alias") or "").strip(),
		"available": bool(_domain(row.shop_domain))}
		for row in config.shopify_configurations]


def _store(name):
	config = frappe.get_single(CONFIGURATION)
	config.check_permission("read")
	row = next((item for item in config.shopify_configurations if item.name == name), None)
	if not row or not _domain(row.shop_domain) or not row.client_id or not row.client_secret:
		frappe.throw("请在配置丰境app填写 Shopify 的 myshopify.com 域名和应用凭据。")
	return row


class _ShopifyVideoUpload:
	def __init__(self, stream, size, fields, filename, mime):
		boundary = choose_boundary()
		form, self.content_type = encode_multipart_formdata([*fields.items(), ("file", (filename, b"", mime))], boundary)
		self.footer = ("\r\n--" + boundary + "--\r\n").encode()
		self.header = form.removesuffix(self.footer)
		self.stream = stream
		self.size = len(self.header) + size + len(self.footer)

	def __len__(self):
		return self.size

	def __iter__(self):
		self.stream.seek(0)
		yield self.header
		yield from iter(lambda: self.stream.read(1024 * 1024), b"")
		yield self.footer


class ShopifyClient:
	def __init__(self, session, store):
		self.session = session
		self.domain = _domain(store.shop_domain)
		self.base = f"https://{self.domain}"
		token = self._response(self._post(
			self.base + "/admin/oauth/access_token", step="认证", retry=True,
			data={"grant_type": "client_credentials", "client_id": store.client_id.strip(), "client_secret": store.client_secret.strip()},
		), "认证")
		scopes = {value.strip() for value in str(token.get("scope", "")).split(",")}
		if not token.get("access_token") or "write_products" not in scopes:
			raise ShopifyPushError("Shopify 应用需要商品写入权限 write_products。")
		self.token = token["access_token"]
		self.can_write_files = bool(scopes & {"write_files", "write_images", "write_themes"})
		self.can_delete_files = "write_files" in scopes
		self.can_publish = "write_publications" in scopes

	def _post(self, url, *, step, retry=False, timeout=(6, 25), **kwargs):
		tries = 3 if retry else 1
		for attempt in range(tries):
			try:
				response = self.session.post(url, timeout=timeout, allow_redirects=False, **kwargs)
			except (requests.Timeout, requests.ConnectionError) as error:
				reason = "连接超时" if isinstance(error, requests.Timeout) else "连接中断"
				if isinstance(error, requests.exceptions.SSLError):
					raise ShopifyPushError(f"Shopify {step}失败（TLS 连接失败）。") from None
				if attempt + 1 == tries:
					raise ShopifyPushError(f"Shopify {step}失败（{reason}）。") from None
				time.sleep(attempt + 1)
			except requests.RequestException:
				raise ShopifyPushError(f"Shopify {step}失败（网络请求异常）。") from None
			else:
				if attempt + 1 == tries or response.status_code not in RETRYABLE_HTTP:
					return response
				delay = response.headers.get("Retry-After")
				delay = cint(delay) if delay else attempt + 1
				if delay > 15:
					return response
				response.close()
				time.sleep(max(1, delay))

	def _response(self, response, step):
		try:
			body = response.json()
		except ValueError:
			body = {}
		if not response.ok or not isinstance(body, dict) or body.get("error"):
			code = body.get("error") if isinstance(body, dict) else ""
			detail = f" · {code}" if isinstance(code, str) and re.fullmatch(r"[a-z_]{1,60}", code) else ""
			raise ShopifyPushError(f"Shopify {step}失败（HTTP {response.status_code}{detail}）。")
		return body

	def graphql(self, query, variables, field):
		data = self._response(self._post(
			f"{self.base}/admin/api/{API_VERSION}/graphql.json", step=field,
			retry=query.startswith("query") or field == "stagedUploadsCreate",
			headers={"X-Shopify-Access-Token": self.token},
			json={"query": query, "variables": variables},
		), field)
		if data.get("errors") or not isinstance(data.get("data"), dict) or field not in data["data"]:
			raise ShopifyPushError(f"Shopify 拒绝了 {field} 请求，请核对应用权限和店铺配置。")
		result = data["data"][field]
		if isinstance(result, dict) and result.get("userErrors"):
			message = str(result["userErrors"][0].get("message", ""))[:300]
			raise ShopifyPushError(f"Shopify {field}：{message}")
		return result

	def product(self, identifier):
		return self.graphql(
			"query($id: ProductIdentifierInput!) { productByIdentifier(identifier: $id) {" + PRODUCT_FIELDS + "} }",
			{"id": identifier}, "productByIdentifier",
		)

	def sales_channels(self):
		if not self.can_publish:
			raise ShopifyPushError("Shopify 应用需要渠道发布权限 write_publications。")
		channels = {}
		cursor = None
		while True:
			page = self.graphql(
				"query($cursor: String) { publications(first: 100, after: $cursor, catalogType: APP) { "
				"nodes { id catalog { title status } } pageInfo { hasNextPage endCursor } } }",
				{"cursor": cursor}, "publications",
			)
			channels.update({row["id"]: row["catalog"]["title"] for row in page["nodes"]
				if row.get("catalog") and row["catalog"]["status"] == "ACTIVE"})
			if not page["pageInfo"]["hasNextPage"]:
				break
			cursor = page["pageInfo"]["endCursor"]
		if not channels:
			raise ShopifyPushError("选中的 Shopify 店铺没有已启用的销售渠道。")
		return channels

	def publish_to_channels(self, product_id, channels):
		product = self.product({"id": product_id})
		if not product or product["id"] != product_id:
			raise ShopifyPushError("找不到要上架的 Shopify 商品。")
		if product["status"] != "ACTIVE":
			result = self.graphql(
				"mutation($product: ProductUpdateInput!) { productUpdate(product: $product) { "
				"product { status } userErrors { message } } }",
				{"product": {"id": product_id, "status": "ACTIVE"}}, "productUpdate",
			)
			if ((result or {}).get("product") or {}).get("status") != "ACTIVE":
				raise ShopifyPushError("Shopify 未确认商品已上架。")

		published = set()
		cursor = None
		while True:
			product = self.graphql(
				"query($id: ID!, $cursor: String) { product(id: $id) { resourcePublicationsV2("
				"first: 100, after: $cursor, catalogType: APP, onlyPublished: true) { "
				"nodes { publication { id } } pageInfo { hasNextPage endCursor } } } }",
				{"id": product_id, "cursor": cursor}, "product",
			)
			if not product:
				raise ShopifyPushError("无法确认商品在 Shopify 的销售渠道。")
			page = product["resourcePublicationsV2"]
			published.update(row["publication"]["id"] for row in page["nodes"])
			if not page["pageInfo"]["hasNextPage"]:
				break
			cursor = page["pageInfo"]["endCursor"]

		failures = []
		for channel_id, title in channels.items():
			if channel_id in published:
				continue
			try:
				result = self.graphql(
					"mutation($id: ID!, $input: [PublicationInput!]!, $channel: ID!) { "
					"publishablePublish(id: $id, input: $input) { "
					"publishable { publishedOnPublication(publicationId: $channel) } userErrors { message } } }",
					{"id": product_id, "input": [{"publicationId": channel_id}], "channel": channel_id},
					"publishablePublish",
				)
				if not ((result or {}).get("publishable") or {}).get("publishedOnPublication"):
					raise ShopifyPushError("Shopify 尚未确认该渠道已发布。")
			except ShopifyPushError as error:
				failures.append(f"{title}（{error}）")
		if failures:
			raise ShopifyPushError("部分销售渠道尚未发布 · " + "，".join(failures))

	def product_variants(self, identifier):
		return self.graphql(
			"query($id: ProductIdentifierInput!) { productByIdentifier(identifier: $id) { "
			"id status options { name } variants(first: 101) { nodes { id sku title } pageInfo { hasNextPage } } } }",
			{"id": identifier}, "productByIdentifier",
		)

	def available_category(self, category_id):
		candidates = category_lineage(category_id)
		nodes = self.graphql(
			"query($ids: [ID!]!) { nodes(ids: $ids) { ... on TaxonomyCategory { id isArchived } } }",
			{"ids": candidates}, "nodes",
		)
		available = {node["id"] for node in nodes if node and node.get("isArchived") is False}
		for candidate in candidates:
			if candidate in available:
				return candidate
		raise ShopifyPushError("目标 Shopify 店铺找不到商品类目及其上级类目。")

	def put_product(self, identifier, values, fields=PRODUCT_FIELDS):
		data = self.graphql(
			"mutation($id: ProductSetIdentifiers!, $input: ProductSetInput!) { "
			"productSet(identifier: $id, input: $input, synchronous: true) { product {" + fields +
			"} userErrors { message } } }", {"id": identifier, "input": values}, "productSet",
		)
		if not data or not data.get("product"):
			raise ShopifyPushError("Shopify 没有返回商品，请重新推送。")
		return data["product"]

	def join_collection(self, product_id, collection_id):
		collection = self.graphql(
			"query($collection: ID!, $product: ID!) { collection(id: $collection) { hasProduct(id: $product) } }",
			{"collection": collection_id, "product": product_id}, "collection",
		)
		if not collection:
			raise ShopifyPushError("找不到所选 Shopify 产品系列，请重新选择。")
		if not collection["hasProduct"]:
			self.graphql(
				"mutation($product: ProductUpdateInput!) { productUpdate(product: $product) { userErrors { message } } }",
				{"product": {"id": product_id, "collectionsToJoin": [collection_id]}}, "productUpdate",
			)

	def collections(self):
		cursor = None
		while True:
			page = self.graphql(
				"query($cursor: String) { collections(first: 100, after: $cursor, sortKey: TITLE) { "
				"nodes { id title ruleSet { appliedDisjunctively } } pageInfo { hasNextPage endCursor } } }",
				{"cursor": cursor}, "collections",
			)
			yield from page["nodes"]
			if not page["pageInfo"]["hasNextPage"]:
				return
			cursor = page["pageInfo"]["endCursor"]

	def ensure_manual_collection(self, title, allow_automatic=False):
		key = _collection_title_key(title)
		lock = hashlib.sha256(f"{self.domain}:{key}".encode()).hexdigest()
		cache = frappe.cache
		with cache.lock(cache.make_key(f"shopify-collection:{lock}"), timeout=120, blocking_timeout=35):
			matches = [row for row in self.collections() if _collection_title_key(row["title"]) == key]
			if matches:
				manual = [row for row in matches if row["ruleSet"] is None]
				if len(manual) == 1:
					return manual[0]
				if allow_automatic and len(matches) == 1:
					return matches[0]
				raise ShopifyPushError("找到了同名自动系列或多个同名系列，请核对目标系列。")
			result = self.graphql(
				"mutation($input: CollectionInput!) { collectionCreate(input: $input) { "
				"collection { id title } userErrors { message } } }",
				{"input": {"title": " ".join(title.split())}}, "collectionCreate",
			)
			if not result or not result.get("collection"):
				raise ShopifyPushError("Shopify 未返回新建的产品系列。")
			return result["collection"]

	def set_draft_handle(self, product_id, handle):
		self.graphql(
			"mutation($product: ProductUpdateInput!) { productUpdate(product: $product) { userErrors { message } } }",
			{"product": {"id": product_id, "handle": handle, "redirectNewHandle": False}}, "productUpdate",
		)

	def set_price(self, product, sku, price):
		variants = product["variants"]["nodes"]
		if len(variants) != 1:
			raise ShopifyPushError("Shopify 商品已有多个规格，请到 Shopify 后台维护各规格售价。")
		variant = {"id": variants[0]["id"], "price": price}
		if sku:
			variant["inventoryItem"] = {"sku": sku}
		self.graphql(
			"mutation($id: ID!, $variants: [ProductVariantsBulkInput!]!) { "
			"productVariantsBulkUpdate(productId: $id, variants: $variants) { userErrors { message } } }",
			{"id": product["id"], "variants": [variant]}, "productVariantsBulkUpdate",
		)

	def _file(self, filename):
		result = self.graphql(
			"query($query: String!) { files(first: 1, query: $query) { nodes { id fileStatus ... on MediaImage { image { url } } } } }",
			{"query": f"filename:{filename}"}, "files",
		)
		return next(iter(result["nodes"]), None)

	def _upload_file(self, content, filename, title, *, video_size=None):
		mime = mimetypes.guess_type(filename)[0]
		media_type = "VIDEO" if video_size is not None else "IMAGE"
		label = "视频" if video_size is not None else "图片"
		params = {"filename": filename, "mimeType": mime, "resource": media_type, "httpMethod": "POST"}
		if video_size is not None:
			params["fileSize"] = str(video_size)
		staged = self.graphql(
			"mutation($input: [StagedUploadInput!]!) { stagedUploadsCreate(input: $input) { "
			"stagedTargets { url resourceUrl parameters { name value } } userErrors { message } } }",
			{"input": [params]}, "stagedUploadsCreate",
		)
		target = next(iter(staged["stagedTargets"]), None)
		if not target or urlsplit(target.get("url") or "").scheme != "https" or not target.get("resourceUrl"):
			raise ShopifyPushError(f"Shopify 没有返回有效的{label}上传地址。")
		body = {item["name"]: item["value"] for item in target["parameters"]}
		if video_size is not None:
			multipart = _ShopifyVideoUpload(content, video_size, body, filename, mime)
			response = self._post(target["url"], step="视频传输", retry=True, timeout=(45, 120),
				data=multipart, headers={"Content-Type": multipart.content_type})
		else:
			response = self._post(target["url"], step="图片传输", retry=True, timeout=(30, 60),
				data=body, files={"file": (filename, content, mime)})
		if not response.ok:
			raise ShopifyPushError(f"Shopify {label}上传失败（HTTP {response.status_code}）。")
		files = self.graphql(
			"mutation($input: [FileCreateInput!]!) { fileCreate(files: $input) { "
			"files { id fileStatus } userErrors { message } } }",
			{"input": [{"filename": filename, "contentType": media_type, "alt": title,
				"originalSource": target["resourceUrl"], "duplicateResolutionMode": "RAISE_ERROR"}]}, "fileCreate",
		)
		uploaded = next(iter(files["files"]), None)
		if not uploaded:
			raise ShopifyPushError(f"Shopify 没有返回{label}记录。")
		return uploaded

	def upload_product_video(self, doc, video, remote_id=None):
		if not self.can_write_files:
			raise ShopifyPushError("Shopify 应用需要视频上传权限 write_files。")
		suffix = Path(video.file_name).suffix.lower()
		if not video.content_hash or suffix not in {".mp4", ".mov", ".webm"}:
			raise ShopifyPushError("独立站视频无效，请重新上传。")
		filename = f"fj-{doc.name[:12]}-video-{video.content_hash}{suffix}"
		remote = self._video_file(remote_id) if remote_id else self._file(filename)
		if not remote and not remote_id:
			file = frappe.get_doc("File", video.name)
			try:
				path = Path(file.get_full_path())
				size = path.stat().st_size
				if not size or size != video.file_size:
					raise ShopifyPushError("独立站视频文件已变更，请重新上传。")
				with path.open("rb") as stream:
					remote = self._upload_file(stream, filename, doc.publish_title, video_size=size)
			except OSError:
				raise ShopifyPushError("无法读取独立站视频，请重新上传。") from None
		checks = 1 if remote_id else 19
		for attempt in range(checks):
			if not remote or not remote.get("id", "").startswith("gid://shopify/Video/") or remote["fileStatus"] == "FAILED":
				raise ShopifyPushError("Shopify 视频处理失败，请检查视频格式后重新上传。")
			if remote["fileStatus"] == "READY":
				return remote["id"]
			if attempt + 1 == checks:
				raise ShopifyVideoProcessing(remote["id"])
			time.sleep(5)
			remote = self._video_file(remote["id"])

	def _video_file(self, file_id):
		return self.graphql("query($id: ID!) { node(id: $id) { ... on Video { id fileStatus } } }", {"id": file_id}, "node")

	def upload_images(self, doc, images):
		files_by_filename = {}
		attachment_filenames = {}
		for image in images:
			suffix = image["file_name"].rsplit(".", 1)[-1].lower()
			digest = image["content_hash"]
			if not digest or suffix not in {"jpg", "jpeg", "png", "webp", "gif"}:
				raise ShopifyPushError("图片记录无效，请重新上传。")
			filename = f"fj-{doc.name[:12]}-{digest}.{suffix}"
			if filename not in files_by_filename:
				remote = self._file(filename)
				if not remote:
					file = frappe.get_doc("File", image["name"])
					remote = self._upload_file(file.get_content(), filename, doc.publish_title)
				files_by_filename[filename] = remote
			attachment_filenames[image["name"]] = filename
		ready = self._wait_for_images(files_by_filename)
		return {name: ready[filename] for name, filename in attachment_filenames.items()}

	def _wait_for_images(self, files):
		for _ in range(12):
			if any(file["fileStatus"] == "FAILED" for file in files.values()):
				raise ShopifyPushError("Shopify 图片处理失败，请检查图片。")
			pending = {file["id"]: name for name, file in files.items()
				if file["fileStatus"] != "READY" or not (file.get("image") or {}).get("url")}
			if not pending:
				return files
			time.sleep(1.5)
			nodes = self.graphql(
				"query($ids: [ID!]!) { nodes(ids: $ids) { ... on MediaImage { id fileStatus image { url } } } }",
				{"ids": list(pending)}, "nodes",
			)
			for file in nodes:
				if file and file.get("id") in pending:
					files[pending[file["id"]]] = file
		raise ShopifyPushError("Shopify 仍在处理图片，稍后可重试推送。")

	def delete_ai_images(self, file_ids):
		if not self.can_delete_files:
			raise ShopifyPushError("清理 AI 临时图片需要 Shopify 的 write_files 权限。")
		nodes = self.graphql(
			"query($ids: [ID!]!) { nodes(ids: $ids) { ... on MediaImage { id } } }",
			{"ids": file_ids}, "nodes",
		)
		existing = [node["id"] for node in nodes if node and node.get("id") in file_ids]
		if not existing:
			return
		result = self.graphql(
			"mutation($ids: [ID!]!) { fileDelete(fileIds: $ids) { deletedFileIds userErrors { message } } }",
			{"ids": existing}, "fileDelete",
		)
		if not result or set(existing) - set(result.get("deletedFileIds") or []):
			raise ShopifyPushError("Shopify 未确认清理所有 AI 临时图片。")

	def link_images(self, product, file_ids):
		if file_ids:
			self.graphql(
				"mutation($input: [FileUpdateInput!]!) { fileUpdate(files: $input) { userErrors { message } } }",
				{"input": [{"id": fid, "referencesToAdd": [product["id"]]} for fid in dict.fromkeys(file_ids)]}, "fileUpdate",
			)

	def attach_images(self, doc, product, images):
		files = self.upload_images(doc, images)
		ids = [file["id"] for file in files.values()]
		self.link_images(product, ids)
		return ids

	def reorder_media(self, product_id, media_ids):
		if media_ids:
			self.graphql(
				"mutation($id: ID!, $moves: [MoveInput!]!) { productReorderMedia(id: $id, moves: $moves) { userErrors { message } } }",
				{"id": product_id, "moves": [{"id": media_id, "newPosition": str(index)}
					for index, media_id in enumerate(dict.fromkeys(media_ids))]}, "productReorderMedia",
			)


def _resize_for_ai(content):
	try:
		with Image.open(io.BytesIO(content)) as source:
			image = ImageOps.exif_transpose(source)
			if round(image.height * min(image.width, AI_REFERENCE_WIDTH) / image.width) > 12000:
				raise ShopifyPushError("主图比例超出范围，请更换图片。")
			image = limit_ai_reference_width(image).convert("RGBA")
			background = Image.new("RGB", image.size, "white")
			background.paste(image, mask=image.getchannel("A"))
			output = io.BytesIO()
			background.save(output, format="JPEG", quality=83, optimize=True)
			return output.getvalue()
	except (UnidentifiedImageError, OSError, ValueError, Image.DecompressionBombError):
		raise ShopifyPushError("主图无法转换成 AI 用缩图，请更换图片。") from None


def _ai_image_manifest_key(store, run_id):
	if not re.fullmatch(r"[0-9a-f]{32}", str(run_id or "")):
		frappe.throw("AI 临时图片批次无效，请重新生成。")
	batch = hashlib.sha256(f"{frappe.session.user}:{store}:{run_id}".encode()).hexdigest()[:32]
	return f"shopify-ai-images:{batch}", batch


@frappe.whitelist(methods=["POST"])
def prepare_ai_images(store, sources, document=None, draft_token=None, run_id=None):
	cache_key, batch = _ai_image_manifest_key(store, run_id)
	sources = frappe.parse_json(sources)
	if not isinstance(sources, list) or not 1 <= len(sources) <= 3 or any(
		value is not None and not isinstance(value, str) for value in sources
	):
		frappe.throw("每次可上传 1 至 3 张 AI 临时图片。")
	if document:
		doc = frappe.get_doc(DOCTYPE, document)
		doc.check_permission("write")
		require_editable_capture(doc)
		if doc.platform != MANUAL_PLATFORM:
			frappe.throw("请选择手工新建的商品。")
		attached = {image["name"] for image in _images(doc.name)}
	else:
		frappe.has_permission(DOCTYPE, "create", throw=True)
		if not re.fullmatch(r"[0-9a-f]{32}", str(draft_token or "")):
			frappe.throw("草稿标识无效，请重新打开工作台。")
		attached = set()
	if any(name is not None and name not in attached for name in sources):
		frappe.throw("请选择当前商品的图片。")
	shop = _store(store)
	uploads = frappe.request.files.getlist("images")
	if len(uploads) != sources.count(None):
		frappe.throw("上传的图片数量有误，请重新选择。")
	new_images = iter(_uploaded_images(uploads, unique=False))
	cache = frappe.cache
	domain = _domain(shop.shop_domain)
	try:
		with cache.lock(cache.make_key(cache_key + ":lock"), timeout=480, blocking_timeout=10), requests.Session() as session:
			manifest = cache.get_value(cache_key, expires=True) or {"domain": domain, "files": {}}
			if manifest["domain"] != domain:
				raise ShopifyPushError("Shopify 店铺配置已更改，请重新生成。")
			session.trust_env = False
			client = ShopifyClient(session, shop)
			if not client.can_delete_files:
				raise ShopifyPushError("上传和清理 AI 临时图片需要 Shopify 的 write_files 权限。")
			files, filenames = {}, []
			for name in sources:
				content = frappe.get_doc("File", name).get_content() if name else next(new_images)[0]
				image = _resize_for_ai(content)
				digest = hashlib.sha256(image).hexdigest()[:32]
				# In-flight runs may still have an attachment under the old naming scheme.
				legacy_name = f"fj-ai-temp-{batch}-{digest}.jpg"
				filename = legacy_name if legacy_name in manifest["files"] else ai_temporary_image_filename(
					"jpg", identifier=uuid5(NAMESPACE_URL, f"fengjing/shopify/ai-images/{batch}/{digest}"),
				)
				filenames.append(filename)
				if filename not in files:
					tracked_id = manifest["files"].get(filename)
					if tracked_id:
						files[filename] = {"id": tracked_id, "fileStatus": "PROCESSING"}
					else:
						file = client._upload_file(image, filename, ai_temporary_image_label(filename))
						manifest["files"][filename] = file["id"]
						cache.set_value(cache_key, manifest, expires_in_sec=AI_IMAGE_MANIFEST_TTL)
						files[filename] = file
			ready = client._wait_for_images(files)
			return {
				"files": [{"id": ready[name]["id"], "url": ready[name]["image"]["url"], "filename": name} for name in filenames],
				"files_page": f"{client.base}/admin/content/files",
			}
	except ShopifyPushError as error:
		frappe.throw(str(error))


@frappe.whitelist(methods=["POST"])
def cleanup_ai_images(store, run_id):
	if not (frappe.has_permission(DOCTYPE, "create") or frappe.has_permission(DOCTYPE, "write")):
		frappe.throw("无权清理 AI 临时图片。", frappe.PermissionError)
	cache_key, _ = _ai_image_manifest_key(store, run_id)
	cache = frappe.cache
	try:
		with cache.lock(cache.make_key(cache_key + ":lock"), timeout=180, blocking_timeout=10):
			manifest = cache.get_value(cache_key, expires=True)
			if not manifest:
				return {"cleaned": True}
			shop = _store(store)
			if manifest["domain"] != _domain(shop.shop_domain):
				raise ShopifyPushError("Shopify 店铺配置已更改，无法清理本次临时图片。")
			with requests.Session() as session:
				session.trust_env = False
				client = ShopifyClient(session, shop)
				client.delete_ai_images(list(dict.fromkeys(manifest["files"].values())))
			cache.delete_value(cache_key)
			return {"cleaned": True}
	except ShopifyPushError as error:
		frappe.throw(str(error))


@frappe.whitelist(methods=["POST"])
def search_categories(search=None, parent=None, cursor=None):
	if not frappe.has_permission(DOCTYPE, "read"):
		frappe.throw("无权读取商品资料。", frappe.PermissionError)
	search = str(search or "").strip()[:500]
	parent = str(parent or "")
	if parent and not re.fullmatch(r"gid://shopify/TaxonomyCategory/[a-z0-9-]+", parent):
		frappe.throw("Shopify 类目无效，请重新选择。")
	return category_page(search, parent, max(0, cint(cursor)))


@frappe.whitelist(methods=["POST"])
def find_ai_category_candidates(text="", selected=None):
	frappe.has_permission(DOCTYPE, "read", throw=True)
	return ai_category_candidates(str(text or "")[:4000], str(selected or ""))


@frappe.whitelist(methods=["GET"])
def list_collections(store):
	frappe.has_permission(DOCTYPE, "read", throw=True)
	configured_store = _store(store)
	with requests.Session() as session:
		session.trust_env = False
		client = ShopifyClient(session, configured_store)
		return [{"id": row["id"], "title": row["title"], "automatic": row["ruleSet"] is not None}
			for row in client.collections()]


def _collection_title_key(title):
	return " ".join(normalize("NFKC", title).casefold().split())


def _push_collections(client, doc, store):
	default = client.ensure_manual_collection(ALL_PRODUCTS_COLLECTION, allow_automatic=True)
	optional = None
	if doc.shopify_collection_store == store:
		title = (doc.shopify_collection_title or "").strip()
		if _collection_title_key(title) != _collection_title_key(ALL_PRODUCTS_COLLECTION):
			if doc.shopify_collection_id:
				optional = {"id": doc.shopify_collection_id, "title": title}
			elif title:
				optional = client.ensure_manual_collection(title)
	collection_ids = [] if default.get("ruleSet") is not None else [default["id"]]
	if optional and optional["id"] != default["id"]:
		collection_ids.append(optional["id"])
	return collection_ids, optional


@frappe.whitelist(methods=["POST"])
def stock_locations(store):
	if not frappe.has_permission(DOCTYPE, "read"):
		frappe.throw("无权读取商品资料。", frappe.PermissionError)
	with requests.Session() as session:
		client = ShopifyClient(session, _store(store))
		return client.graphql(
			"query { locations(first: 100) { nodes { id name isActive } } }", {}, "locations",
		)["nodes"]


def _validate_skus(rows, location):
	if not rows or any(not row["sku"] or row["price"] == "" for row in rows):
		frappe.throw("推送前，请填写每行的 SKU 编号和售价。")
	names = [(row["name"] or row["sku"]).casefold() for row in rows]
	if len(set(names)) != len(rows):
		frappe.throw("推送前，请为每个 SKU 填写不同的名称。")
	if any(row["quantity"] != "" for row in rows) and not LOCATION_ID.fullmatch(location):
		frappe.throw("有库存数量时，请选择 Shopify 库存地点。")


def _state(doc, state):
	frappe.db.set_value(DOCTYPE, doc.name, "shopify_state", json.dumps(state), update_modified=False)
	frappe.db.commit()


@frappe.whitelist(methods=["GET"])
def get_shopify_storefront_url(name, store):
	doc = frappe.get_doc(DOCTYPE, name)
	doc.check_permission("read")
	link = active_shopify_links(doc).get(store)
	if not link:
		return {"error": "这款商品没有有效的 Shopify 关联。"}
	config = _store(store)
	if _domain(config.shop_domain) != link.get("domain"):
		return {"error": "Shopify 店铺配置与绑定的店铺不一致。"}
	try:
		with requests.Session() as session:
			session.trust_env = False
			client = ShopifyClient(session, config)
			product = client.graphql("query($id: ID!) { product(id: $id) { id onlineStoreUrl } }",
				{"id": link["product_id"]}, "product")
	except ShopifyPushError as error:
		return {"error": str(error)}
	if not product or product.get("id") != link["product_id"]:
		return {"error": "这款 Shopify 商品已找不到，请先核验 Shopify 状态。"}
	url = product.get("onlineStoreUrl")
	if not url:
		return {"error": "这款商品尚未发布到 Shopify 在线商店，暂无前台链接。"}
	parsed = urlsplit(url)
	if parsed.scheme != "https" or not parsed.hostname or parsed.username or parsed.password:
		return {"error": "Shopify 返回的商品前台链接无效。"}
	return {"url": url}


@frappe.whitelist(methods=["POST"])
def verify_product_links(name):
	doc = frappe.get_doc(DOCTYPE, name)
	doc.check_permission("write")
	frappe.has_permission(CONFIGURATION, "read", throw=True)
	active = active_shopify_links(doc)
	result = {"present": 0, "deleted": 0, "unknown": 0}
	missing = {}
	for store, link in active.items():
		try:
			config = _store(store)
			if _domain(config.shop_domain) != link.get("domain"):
				raise ShopifyPushError("店铺配置与原绑定不一致。")
			with requests.Session() as session:
				session.trust_env = False
				client = ShopifyClient(session, config)
				remote = client.graphql("query($id: ID!) { product(id: $id) { id } }",
					{"id": link["product_id"]}, "product")
			if remote is None:
				missing[store] = link
			elif remote.get("id") == link["product_id"]:
				result["present"] += 1
			else:
				result["unknown"] += 1
		except (ShopifyPushError, frappe.ValidationError, frappe.PermissionError):
			result["unknown"] += 1
	if missing:
		doc = frappe.get_doc(DOCTYPE, name, for_update=True)
		state = json.loads(doc.shopify_state or "{}")
		for store, link in missing.items():
			if state.get(store) != link or push_active(doc):
				result["unknown"] += 1
				continue
			state[store]["deleted_at"] = str(now_datetime())
			state[store].pop("pending_publish", None)
			result["deleted"] += 1
		if result["deleted"]:
			_state(doc, state)
	return result


def _previous_product_ids(state, store):
	link = state.get(store) or {}
	previous = link.get("previous_product_ids") or []
	return [*previous, link["product_id"]] if link.get("deleted_at") else previous


def _product_link(client, state, store, product_id):
	link = {"domain": client.domain, "product_id": product_id,
		"admin_url": f"https://{client.domain}/admin/products/{product_id.rsplit('/', 1)[-1]}",
		"previous_product_ids": _previous_product_ids(state, store)}
	if pending := state.get(store, {}).get("pending_publish"):
		link["pending_publish"] = pending
	return link


def _shopify_variant_price(price):
	return "1" if price == 0 else format(price, "f")


def _variant_inputs(rows, current, linked):
	remote = current["variants"]["nodes"] if current else []
	if current and (current["variants"]["pageInfo"]["hasNextPage"] or
		[option["name"] for option in current["options"]] not in ([VARIANT_OPTION], ["Title"])):
		raise ShopifyPushError("Shopify 已有其他规格结构，请先核对关联商品。")
	by_sku = {item["sku"]: item["id"] for item in remote}
	remote_ids = {item["id"] for item in remote}
	saved_ids = linked.get("variants", {})
	selected_ids = set()
	variants = []
	for index, row in enumerate(rows):
		remote_id = saved_ids.get(row["id"])
		if remote_id not in remote_ids:
			remote_id = by_sku.get(row["sku"])
		if not remote_id and index == 0 and len(remote) == 1 and remote[0]["title"] == "Default Title":
			remote_id = remote[0]["id"]
		if remote_id in selected_ids:
			raise ShopifyPushError("本地 SKU 与 Shopify 变体存在冲突，请核对 SKU 编号。")
		price = _amount(row["price"], "Shopify 售价")
		item = {"sku": row["sku"], "price": _shopify_variant_price(price),
			"optionValues": [{"optionName": VARIANT_OPTION, "name": row["name"] or row["sku"]}]}
		if remote_id:
			item["id"] = remote_id
			selected_ids.add(remote_id)
		inventory = {}
		if row["country"]:
			inventory["countryCodeOfOrigin"] = row["country"]
		if row["weight"]:
			inventory["measurement"] = {"weight": {"value": float(row["weight"]), "unit": "KILOGRAMS"}}
		if row["quantity"] != "":
			inventory["tracked"] = True
		if inventory:
			item["inventoryItem"] = inventory
		variants.append(item)
	if remote_ids - selected_ids:
		raise ShopifyPushError("Shopify 有未匹配的 SKU，请核对两边的 SKU 列表后再推送。")
	return variants


def _save_stock(client, doc, row, variant_id, location):
	item = client.graphql(
		"query($id: ID!, $location: ID!) { productVariant(id: $id) { inventoryItem { id "
		"inventoryLevel(locationId: $location) { quantities(names: [\"available\"]) { quantity } } } } }",
		{"id": variant_id, "location": location}, "productVariant",
	)["inventoryItem"]
	quantity = int(row["quantity"])
	level = item["inventoryLevel"]
	if not level:
		client.graphql(
			"mutation($item: ID!, $location: ID!, $quantity: Int!, $key: String!) { "
			"inventoryActivate(inventoryItemId: $item, locationId: $location, available: $quantity) "
			"@idempotent(key: $key) { userErrors { message } } }",
			{"item": item["id"], "location": location, "quantity": quantity, "key": uuid4().hex}, "inventoryActivate",
		)
	elif level["quantities"][0]["quantity"] != quantity:
		client.graphql(
			"mutation($input: InventorySetQuantitiesInput!, $key: String!) { "
			"inventorySetQuantities(input: $input) @idempotent(key: $key) { userErrors { message } } }",
			{"input": {"name": "available", "reason": "correction",
				"referenceDocumentUri": f"erpnext://product-capture/{doc.name}",
				"quantities": [{"inventoryItemId": item["id"], "locationId": location,
				"quantity": quantity, "changeFromQuantity": level["quantities"][0]["quantity"]}]},
			 "key": uuid4().hex}, "inventorySetQuantities",
		)


def _detail_publish_images(doc, groups):
	edits = json.loads(doc.draft_image_edits or "{}")
	review = [name for name in groups.get("review", []) if edits.get("review", {}).get(name, {}).get("publish_with_detail") is not False]
	detail = groups.get("detail", [])
	cards = [*(("review", name) for name in review), *(("detail", name) for name in detail)]

	def order(card):
		group, name = card
		position = edits.get(group, {}).get(name, {}).get("publish_order")
		return position if type(position) is int else -1 if group == "review" else float("inf")

	# A placement controls the sequence of gallery types, never the order inside each gallery.
	sources = {"review": iter(review), "detail": iter(detail)}
	return [next(sources[group]) for group, _ in sorted(cards, key=order)]


def _detail_image_html(names, files):
	return "".join(f'<p><img src="{html.escape(files[name]["image"]["url"], quote=True)}" alt=""></p>' for name in names)


def _push_manual(client, doc, rows, image_ids, attached, state, store, linked, identifier, location, remote_video_id=None):
	_validate_skus(rows, location)
	if doc.product_category and not doc.shopify_category_id:
		raise ShopifyPushError("请在商品采集工作台选择 Shopify 官方类目后再推送。")
	category_id = client.available_category(doc.shopify_category_id) if doc.shopify_category_id else None
	current = client.product_variants(identifier)
	if linked.get("product_id") and not current:
		raise ShopifyPushError("关联的 Shopify 商品已找不到，请检查 Shopify 后台。")
	handle = doc.seo_handle
	if handle and handle != identifier.get("handle"):
		existing = client.product({"handle": handle})
		if existing and (not current or existing["id"] != current["id"]):
			raise ShopifyPushError("这个 URL 名称已被其他 Shopify 商品使用，请更换名称后再推送。")
	variants = _variant_inputs(rows, current, linked)
	groups = json.loads(doc.image_groups or "{}")
	main_images = image_ids
	detail_images = _detail_publish_images(doc, groups)
	sku_images = {row["id"]: groups.get(f"sku_{row['id']}", []) for row in rows}
	image_names = list(dict.fromkeys([*main_images, *detail_images, *(name for images in sku_images.values() for name in images)]))
	if set(image_names) - attached.keys():
		raise ShopifyPushError("有商品图片已被移除，请重新打开商品检查。")
	if image_names and not client.can_write_files:
		raise ShopifyPushError("Shopify 应用需要图片上传权限 write_files。")
	video = shopify_video_file(doc, for_push=True)
	video_id = client.upload_product_video(doc, video, remote_id=remote_video_id) if video else None
	collection_ids, collection = _push_collections(client, doc, store)
	remote_files = client.upload_images(doc, [attached[name] for name in image_names])
	description = html.escape(doc.description_en or doc.description_zh or "").replace("\n", "<br>")
	detail_html = _detail_image_html(detail_images, remote_files)
	values = {"title": doc.publish_title, "descriptionHtml": description + detail_html, "variants": variants,
		"productOptions": [{"name": VARIANT_OPTION, "values": [
			{"name": row["name"] or row["sku"]} for row in rows]}]}
	if category_id:
		values["category"] = category_id
	seo = {key: value for key, value in {"title": doc.seo_title, "description": doc.seo_description}.items() if value}
	if seo:
		values["seo"] = seo
	if not current:
		values.update(handle=identifier["handle"], status="DRAFT")
		if collection_ids:
			values["collections"] = collection_ids
	product = client.put_product({"id": current["id"]} if current else identifier, values,
		"id variants(first: 100) { nodes { id sku } }")
	remote_by_sku = {item["sku"]: item["id"] for item in product["variants"]["nodes"]}
	product_id = product["id"]
	stock = linked.get("stock", {})
	state[store] = {**_product_link(client, state, store, product_id), "category_id": category_id,
		"variants": {row["id"]: remote_by_sku[row["sku"]] for row in rows if row["sku"] in remote_by_sku},
		"stock": stock}
	_state(doc, state)
	if video_id:
		client.link_images(product, [video_id])
	if current:
		for collection_id in collection_ids:
			client.join_collection(product_id, collection_id)
	if collection:
		frappe.db.set_value(DOCTYPE, doc.name, {
			"shopify_collection_id": collection["id"], "shopify_collection_title": collection["title"],
		}, update_modified=False)
	if any(row["sku"] not in remote_by_sku for row in rows):
		raise ShopifyPushError("Shopify 已创建商品，但返回的 SKU 不完整，请到 Shopify 后台检查。")
	gallery = list(dict.fromkeys([*main_images, *(name for images in sku_images.values() for name in images)]))
	client.link_images(product, [remote_files[name]["id"] for name in gallery])
	variant_media = [{"id": remote_by_sku[row["sku"]], "mediaId": remote_files[sku_images[row["id"]][0]]["id"]}
		for row in rows if sku_images[row["id"]]]
	if variant_media:
		client.graphql(
			"mutation($id: ID!, $variants: [ProductVariantsBulkInput!]!) { "
			"productVariantsBulkUpdate(productId: $id, variants: $variants) { userErrors { message } } }",
			{"id": product_id, "variants": variant_media}, "productVariantsBulkUpdate",
		)
	client.reorder_media(product_id, [*([video_id] if video_id else []), *(remote_files[name]["id"] for name in main_images)])
	measurements = [{"ownerId": remote_by_sku[row["sku"]], "namespace": "custom", "key": field,
		"type": field_type, "value": json.dumps({"value": float(row[field]), "unit": unit})}
		for row in rows for field, field_type, unit in (
			("length", "dimension", "centimeters"), ("width", "dimension", "centimeters"),
			("height", "dimension", "centimeters"), ("weight", "weight", "kilograms"),
		) if row[field]]
	for index in range(0, len(measurements), 25):
		client.graphql(
			"mutation($fields: [MetafieldsSetInput!]!) { metafieldsSet(metafields: $fields) { userErrors { message } } }",
			{"fields": measurements[index:index + 25]}, "metafieldsSet",
		)
	if location:
		for row in rows:
			variant_id = remote_by_sku[row["sku"]]
			stock_key = f"{location}/{variant_id}"
			if row["quantity"] != "" and stock.get(stock_key) != row["quantity"]:
				_save_stock(client, doc, row, variant_id, location)
				stock[stock_key] = row["quantity"]
				_state(doc, state)
	if handle and handle != identifier.get("handle"):
		client.set_draft_handle(product_id, handle)
	return bool(current)


@frappe.whitelist(methods=["POST"])
def queue_push(name, store, image_ids, modified, location="", publish_all=0):
	shopify_schedule.lock_queue()
	doc = frappe.get_doc(DOCTYPE, name, for_update=True)
	doc.check_permission("write")
	if cint(publish_all):
		require_idle_workbench_for_shopify()
	if doc.workbench_draft:
		frappe.throw("请先保存工作台草稿，再推送到 Shopify。")
	shop = _store(store)
	if get_datetime(modified) != get_datetime(doc.modified):
		frappe.throw("记录已更新，请刷新后再推送。", frappe.TimestampMismatchError)
	require_editable_capture(doc)
	rows = manual_sku_rows(doc)
	location = str(location or "")
	if rows is not None:
		_validate_skus(rows, location)
	elif not doc.publish_title or _amount(doc.publish_price, "Shopify 售价") is None:
		frappe.throw("请先保存发布标题和 Shopify 售价。")
	ids = frappe.parse_json(image_ids)
	if not isinstance(ids, list) or any(not isinstance(value, str) for value in ids) or len(ids) > MAX_IMAGES:
		frappe.throw(f"请选取最多 {MAX_IMAGES} 张图片。")
	available = {row.name for row in _images(name)}
	if set(ids) - available:
		frappe.throw("请选择当前商品的图片。")
	ids = list(dict.fromkeys(ids))
	state = json.loads(doc.shopify_state or "{}")
	for link in state.values():
		link.pop("pending_publish", None)
	if cint(publish_all):
		state.setdefault(store, {})["pending_publish"] = {
			"domain": _domain(shop.shop_domain), "image_ids": ids, "location": location,
		}
		return shopify_schedule.schedule(doc, store, state)
	return _enqueue_push(doc, shop, store, ids, location, state)


@frappe.whitelist(methods=["POST"])
def retry_shopify_publication(name, store):
	shopify_schedule.lock_queue()
	doc = frappe.get_doc(DOCTYPE, name, for_update=True)
	doc.check_permission("write")
	state = json.loads(doc.shopify_state or "{}")
	pending = state.get(store, {}).get("pending_publish")
	retry = json.loads(doc.push_retry_state or "{}")
	if not pending and retry.get("store") == store and retry.get("failed_on") and doc.push_status == "失败":
		if retry["modified"] != str(doc.modified):
			frappe.throw("商品内容已更改，请重新选择推送。")
		pending = retry
	if doc.workbench_draft or not pending or push_active(doc) or set(active_shopify_links(doc)) - {store}:
		frappe.throw("该商品目前没有可重试的 Shopify 发布任务。")
	shop = _store(store)
	if _domain(shop.shop_domain) != pending["domain"]:
		frappe.throw("Shopify 店铺配置已更改，无法继续这次发布。")
	ids = pending["image_ids"]
	if not pending.get("content_ready") and manual_sku_rows(doc) is not None:
		ids = json.loads(doc.image_groups or "{}").get("main", [])
		if len(ids) > MAX_IMAGES:
			frappe.throw(f"每个商品最多推送 {MAX_IMAGES} 张主图。")
	return _enqueue_push(doc, shop, store, ids, pending["location"], state)


def _enqueue_push(doc, shop, store, image_ids, location, state):
	task = uuid4().hex
	frappe.db.set_value(DOCTYPE, doc.name, {
		"push_task": task, "push_status": "排队中", "push_requested_at": now_datetime(), "push_message": None,
		"push_video_resume": None, "shopify_state": json.dumps(state),
		"push_scheduled_at": None, "push_schedule_domain": _domain(shop.shop_domain), "push_retry_state": None,
	}, update_modified=False)
	frappe.enqueue(
		run_push, queue="long", timeout=VIDEO_PUSH_TIMEOUT if shopify_video_file(doc, for_push=True) else TIMEOUT,
		enqueue_after_commit=True, job_id=f"product-capture-{task}",
		name=doc.name, task=task, store=store, domain=_domain(shop.shop_domain), image_ids=image_ids, location=location,
	)
	return {"status": "排队中"}


def resume_waiting_shopify_pushes():
	waiting = frappe.get_all(DOCTYPE, filters={
		"push_status": "推送中", "push_video_resume": ["is", "set"],
		"push_requested_at": ["<=", now_datetime() - VIDEO_RECHECK_AFTER],
	}, fields=["name", "push_task"], order_by="push_requested_at asc", limit_page_length=20)
	for row in waiting:
		frappe.enqueue(run_push, queue="long", timeout=VIDEO_PUSH_TIMEOUT, job_id=f"product-capture-{row.push_task}",
			deduplicate=True, name=row.name, task=row.push_task, resume_video=True)
	shopify_schedule.dispatch_due()


def run_push(name, task, store=None, domain=None, image_ids=None, location="", *, resume_video=False, scheduled=False):
	doc = frappe.get_doc(DOCTYPE, name, for_update=True)
	if doc.push_task != task:
		return
	video_resume = {}
	now = now_datetime()
	if resume_video:
		if doc.push_status != "推送中" or not doc.push_video_resume or get_datetime(doc.push_requested_at) > now - VIDEO_RECHECK_AFTER:
			return
		video_resume = json.loads(doc.push_video_resume)
		frappe.set_user(video_resume["user"])
		store, domain, image_ids, location = (video_resume[key] for key in ("store", "domain", "image_ids", "location"))
	elif doc.push_status != "排队中" or bool(doc.push_scheduled_at) != scheduled:
		return
	frappe.db.set_value(DOCTYPE, name, {
		"push_status": "推送中", "push_requested_at": now, "push_scheduled_at": None,
	}, update_modified=False)
	frappe.db.commit()
	next_resume = None
	published = False
	try:
		doc.check_permission("write")
		if video_resume and now >= get_datetime(video_resume["deadline"]):
			raise ShopifyPushError("Shopify 视频超过 30 分钟仍未处理完成，请在 Shopify 文件中检查后重试。")
		shop = _store(store)
		if _domain(shop.shop_domain) != domain:
			raise ShopifyPushError("Shopify 店铺配置已更改，请重新选择店铺。")
		state = json.loads(doc.shopify_state or "{}")
		prior = state.get(store) or {}
		pending = prior.get("pending_publish")
		linked = prior if not prior.get("deleted_at") else {}
		if linked.get("domain") and linked["domain"] != domain:
			linked = {}
		handle = f"fj-{doc.name}"
		if prior.get("deleted_at"):
			handle += "-" + prior["product_id"].rsplit("/", 1)[-1]
		identifier = {"id": linked["product_id"]} if linked.get("product_id") else {"handle": handle}
		with requests.Session() as session:
			session.trust_env = False
			client = ShopifyClient(session, shop)
			channels = client.sales_channels() if pending else None
			if not pending or not pending.get("content_ready"):
				attached = {row.name: row for row in _images(name)}
				if set(image_ids) - attached.keys():
					raise ShopifyPushError("选中的图片已变化，请重新选择。")
				rows = manual_sku_rows(doc)
				remote_video_id = video_resume.get("video_id")
				if rows is not None:
					current = _push_manual(client, doc, rows, image_ids, attached, state, store, linked, identifier, location, remote_video_id)
				else:
					current = _push_single(client, doc, image_ids, attached, state, store, linked, identifier, remote_video_id)
				if pending:
					pending["content_ready"] = True
					_state(doc, state)
			if channels is not None:
				client.publish_to_channels(state[store]["product_id"], channels)
				state[store].pop("pending_publish")
				published = True
				message = f"Shopify 商品已上架并发布到全部 {len(channels)} 个销售渠道。"
			else:
				message = "Shopify 商品已更新。" if current else "已创建 Shopify 草稿。"
		category_id = state[store].get("category_id")
		if category_id and category_id != doc.shopify_category_id:
			path = category_paths("zh-CN").get(category_id, category_id)
			message += f" 原类目暂不可用，已采用上级类目「{path.rsplit(' > ', 1)[-1]}」。"
		status = "成功"
	except ShopifyVideoProcessing as error:
		status, message = "推送中", str(error)
		next_resume = json.dumps({"user": frappe.session.user, "store": store, "domain": domain, "image_ids": image_ids,
			"location": location, "video_id": error.video_id,
			"deadline": video_resume.get("deadline") or str(now_datetime() + VIDEO_WAIT_LIMIT)})
	except (ShopifyPushError, frappe.ValidationError, frappe.PermissionError) as error:
		status, message = "失败", str(error)
	except Exception as error:
		frappe.logger("product_capture", allow_site=True).error("Shopify push failed: %s", type(error).__name__)
		status, message = "失败", "推送失败，请重试。"
	if frappe.db.get_value(DOCTYPE, name, "push_task", for_update=True) == task:
		updates = {"push_status": status, "push_message": message, "push_video_resume": next_resume}
		if status == "成功":
			updates["push_completed_at"] = now_datetime()
			updates["push_retry_state"] = None
		elif status == "失败":
			updates.update(shopify_schedule.after_failure(doc, store, domain, image_ids, location, message, now_datetime()))
		if next_resume:
			updates["push_requested_at"] = now_datetime()
		if published:
			updates["shopify_state"] = json.dumps(state)
		frappe.db.set_value(DOCTYPE, name, updates, update_modified=False)
	frappe.db.commit()


def _push_single(client, doc, image_ids, attached, state, store, linked, identifier, remote_video_id=None):
	draft_price = _amount(doc.publish_price, "Shopify 售价")
	if draft_price is None:
		raise ShopifyPushError("请先保存 Shopify 售价。")
	price = _shopify_variant_price(draft_price)
	groups = json.loads(doc.image_groups or "{}")
	detail_images = _detail_publish_images(doc, groups)
	if set(detail_images) - attached.keys():
		raise ShopifyPushError("有商品图片已被移除，请重新打开商品检查。")
	if (image_ids or detail_images) and not client.can_write_files:
		raise ShopifyPushError("Shopify 应用需要图片上传权限 write_files。")
	current = client.product(identifier)
	if linked.get("product_id") and not current:
		raise ShopifyPushError("关联的 Shopify 商品已找不到，请检查 Shopify 后台。")
	video = shopify_video_file(doc, for_push=True)
	video_id = client.upload_product_video(doc, video, remote_id=remote_video_id) if video else None
	collection_ids, collection = _push_collections(client, doc, store)
	values = {"title": doc.publish_title, "descriptionHtml": html.escape(doc.publish_description or "").replace("\n", "<br>")}
	if detail_images:
		remote_files = client.upload_images(doc, [attached[name] for name in dict.fromkeys(detail_images)])
		values["descriptionHtml"] += _detail_image_html(detail_images, remote_files)
	if not current:
		values.update(
			handle=identifier["handle"], status="DRAFT",
			productOptions=[{"name": "Title", "values": [{"name": "Default Title"}]}],
			variants=[{"optionValues": [{"optionName": "Title", "name": "Default Title"}], "price": price}],
		)
		if collection_ids:
			values["collections"] = collection_ids
	elif len(current["variants"]["nodes"]) != 1:
		raise ShopifyPushError("Shopify 商品已有多个规格，请到 Shopify 后台维护。")
	product = client.put_product({"id": current["id"]} if current else identifier, values)
	product_id = product["id"]
	state[store] = _product_link(client, state, store, product_id)
	_state(doc, state)
	if video_id:
		client.link_images(product, [video_id])
	if current:
		for collection_id in collection_ids:
			client.join_collection(product_id, collection_id)
	if collection and not doc.shopify_collection_id:
		frappe.db.set_value(DOCTYPE, doc.name, {
			"shopify_collection_id": collection["id"], "shopify_collection_title": collection["title"],
		}, update_modified=False)
	client.set_price(product, doc.publish_sku, price)
	image_media = client.attach_images(doc, product, [attached[fid] for fid in image_ids])
	if video_id:
		client.reorder_media(product_id, [video_id, *image_media])
	return bool(current)
