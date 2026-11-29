import html
import json
import mimetypes
import re
import time
from urllib.parse import urlsplit
from uuid import uuid4

import frappe
import requests
from frappe.utils import get_datetime, now_datetime

from .fengjing_product_capture import DOCTYPE, MAX_IMAGES, _amount, _images, push_active


CONFIGURATION = "Fengjing - Product Corresponding Platform - Configuration"
API_VERSION = "2026-10"
TIMEOUT = 480
PRODUCT_FIELDS = "id handle status variants(first: 2) { nodes { id } }"


class ShopifyPushError(Exception):
	pass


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
	return [{"id": row.name, "domain": row.shop_domain, "available": bool(_domain(row.shop_domain))}
		for row in config.shopify_configurations]


def _store(name):
	config = frappe.get_single(CONFIGURATION)
	config.check_permission("read")
	row = next((item for item in config.shopify_configurations if item.name == name), None)
	if not row or not _domain(row.shop_domain) or not row.client_id or not row.client_secret:
		frappe.throw("请在配置丰境app填写 Shopify 的 myshopify.com 域名和应用凭据。")
	return row


class ShopifyClient:
	def __init__(self, session, store):
		self.session = session
		self.domain = _domain(store.shop_domain)
		self.base = f"https://{self.domain}"
		token = self._response(self._post(
			self.base + "/admin/oauth/access_token",
			data={"grant_type": "client_credentials", "client_id": store.client_id.strip(), "client_secret": store.client_secret.strip()},
		), "认证")
		scopes = {value.strip() for value in str(token.get("scope", "")).split(",")}
		if not token.get("access_token") or "write_products" not in scopes:
			raise ShopifyPushError("Shopify 应用需要商品写入权限 write_products。")
		self.token = token["access_token"]
		self.can_write_files = bool(scopes & {"write_files", "write_images", "write_themes"})

	def _post(self, url, **kwargs):
		try:
			return self.session.post(url, timeout=(6, 25), allow_redirects=False, **kwargs)
		except requests.RequestException:
			raise ShopifyPushError("连接 Shopify 超时或失败，可以重新推送。") from None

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
			f"{self.base}/admin/api/{API_VERSION}/graphql.json",
			headers={"X-Shopify-Access-Token": self.token},
			json={"query": query, "variables": variables},
		), "请求")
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

	def put_product(self, identifier, values):
		data = self.graphql(
			"mutation($id: ProductSetIdentifiers!, $input: ProductSetInput!) { "
			"productSet(identifier: $id, input: $input, synchronous: true) { product {" + PRODUCT_FIELDS +
			"} userErrors { message } } }", {"id": identifier, "input": values}, "productSet",
		)
		if not data or not data.get("product"):
			raise ShopifyPushError("Shopify 没有返回商品，请重新推送。")
		return data["product"]

	def set_price(self, product, sku, price):
		variants = product["variants"]["nodes"]
		if len(variants) != 1:
			raise ShopifyPushError("Shopify 商品已有多个规格，请到 Shopify 后台维护各规格售价。")
		variant = {"id": variants[0]["id"], "price": format(price, "f")}
		if sku:
			variant["inventoryItem"] = {"sku": sku}
		self.graphql(
			"mutation($id: ID!, $variants: [ProductVariantsBulkInput!]!) { "
			"productVariantsBulkUpdate(productId: $id, variants: $variants) { userErrors { message } } }",
			{"id": product["id"], "variants": [variant]}, "productVariantsBulkUpdate",
		)

	def _file(self, filename):
		result = self.graphql(
			"query($query: String!) { files(first: 1, query: $query) { nodes { id fileStatus } } }",
			{"query": f"filename:{filename}"}, "files",
		)
		return next(iter(result["nodes"]), None)

	def _upload_file(self, file, filename, title):
		mime = mimetypes.guess_type(filename)[0]
		params = {"filename": filename, "mimeType": mime, "resource": "IMAGE", "httpMethod": "POST"}
		staged = self.graphql(
			"mutation($input: [StagedUploadInput!]!) { stagedUploadsCreate(input: $input) { "
			"stagedTargets { url resourceUrl parameters { name value } } userErrors { message } } }",
			{"input": [params]}, "stagedUploadsCreate",
		)
		target = next(iter(staged["stagedTargets"]), None)
		if not target or urlsplit(target["url"]).scheme != "https":
			raise ShopifyPushError("Shopify 没有返回有效的图片上传地址。")
		body = {item["name"]: item["value"] for item in target["parameters"]}
		response = self._post(target["url"], data=body, files={"file": (filename, file.get_content(), mime)})
		if not response.ok:
			raise ShopifyPushError(f"Shopify 图片上传失败（HTTP {response.status_code}）。")
		files = self.graphql(
			"mutation($input: [FileCreateInput!]!) { fileCreate(files: $input) { "
			"files { id fileStatus } userErrors { message } } }",
			{"input": [{"filename": filename, "contentType": "IMAGE", "alt": title,
				"originalSource": target["resourceUrl"], "duplicateResolutionMode": "RAISE_ERROR"}]}, "fileCreate",
		)
		uploaded = next(iter(files["files"]), None)
		if not uploaded:
			raise ShopifyPushError("Shopify 没有返回图片记录。")
		return uploaded

	def attach_images(self, doc, product, images):
		ready = []
		files = []
		for image in images:
			file = frappe.get_doc("File", image["name"])
			suffix = file.file_name.rsplit(".", 1)[-1].lower()
			digest = image["content_hash"]
			if not digest or suffix not in {"jpg", "jpeg", "png", "webp", "gif"}:
				raise ShopifyPushError("图片记录无效，请重新上传。")
			filename = f"fj-{doc.name[:12]}-{digest}.{suffix}"
			remote = self._file(filename) or self._upload_file(file, filename, doc.publish_title)
			files.append(remote)
		for _ in range(12):
			if not files:
				break
			for file in files:
				if file["fileStatus"] == "FAILED":
					raise ShopifyPushError("Shopify 图片处理失败，请检查图片。")
				if file["fileStatus"] == "READY":
					ready.append(file["id"])
			files = [file for file in files if file["fileStatus"] != "READY"]
			if not files:
				break
			time.sleep(1.5)
			ids = [file["id"] for file in files]
			nodes = self.graphql(
				"query($ids: [ID!]!) { nodes(ids: $ids) { ... on File { id fileStatus } } }",
				{"ids": ids}, "nodes",
			)
			files = [file for file in nodes if file and file.get("id")]
		if len(ready) != len(images):
			raise ShopifyPushError("Shopify 仍在处理图片，稍后可重试推送。")
		if ready:
			self.graphql(
				"mutation($input: [FileUpdateInput!]!) { fileUpdate(files: $input) { userErrors { message } } }",
				{"input": [{"id": fid, "referencesToAdd": [product["id"]]} for fid in ready]}, "fileUpdate",
			)


@frappe.whitelist(methods=["POST"])
def queue_push(name, store, image_ids, modified):
	doc = frappe.get_doc(DOCTYPE, name, for_update=True)
	doc.check_permission("write")
	shop = _store(store)
	if get_datetime(modified) != get_datetime(doc.modified):
		frappe.throw("记录已更新，请刷新后再推送。", frappe.TimestampMismatchError)
	if push_active(doc):
		frappe.throw("这条记录已有推送任务，请等候结果。")
	if not doc.publish_title or _amount(doc.publish_price, "Shopify 售价") is None:
		frappe.throw("请先保存发布标题和 Shopify 售价。")
	ids = frappe.parse_json(image_ids)
	if not isinstance(ids, list) or any(not isinstance(value, str) for value in ids) or len(ids) > MAX_IMAGES:
		frappe.throw(f"请选取最多 {MAX_IMAGES} 张图片。")
	available = {row.name for row in _images(name)}
	if set(ids) - available:
		frappe.throw("请选择当前商品的图片。")
	task = uuid4().hex
	frappe.db.set_value(DOCTYPE, name, {
		"push_task": task, "push_status": "排队中", "push_requested_at": now_datetime(), "push_message": None,
	}, update_modified=False)
	frappe.enqueue(
		run_push, queue="long", timeout=TIMEOUT, enqueue_after_commit=True, job_id=f"product-capture-{task}",
		name=name, task=task, store=store, domain=_domain(shop.shop_domain), image_ids=list(dict.fromkeys(ids)),
	)
	return {"status": "排队中"}


def run_push(name, task, store, domain, image_ids):
	doc = frappe.get_doc(DOCTYPE, name, for_update=True)
	if doc.push_task != task or doc.push_status != "排队中":
		return
	frappe.db.set_value(DOCTYPE, name, "push_status", "推送中", update_modified=False)
	frappe.db.commit()
	try:
		shop = _store(store)
		if _domain(shop.shop_domain) != domain:
			raise ShopifyPushError("Shopify 店铺配置已更改，请重新选择店铺。")
		attached = {row.name: row for row in _images(name)}
		if set(image_ids) - attached.keys():
			raise ShopifyPushError("选中的图片已变化，请重新选择。")
		price = _amount(doc.publish_price, "Shopify 售价")
		if price is None:
			raise ShopifyPushError("请先保存 Shopify 售价。")
		state = json.loads(doc.shopify_state or "{}")
		linked = state.get(store) or {}
		if linked.get("domain") and linked["domain"] != domain:
			linked = {}
		handle = f"fj-{doc.name}"
		identifier = {"id": linked["product_id"]} if linked.get("product_id") else {"handle": handle}
		with requests.Session() as session:
			session.trust_env = False
			client = ShopifyClient(session, shop)
			if image_ids and not client.can_write_files:
				raise ShopifyPushError("Shopify 应用需要图片上传权限 write_files。")
			current = client.product(identifier)
			if linked.get("product_id") and not current:
				raise ShopifyPushError("关联的 Shopify 商品已找不到，请检查 Shopify 后台。")
			values = {"title": doc.publish_title, "descriptionHtml": html.escape(doc.publish_description or "").replace("\n", "<br>")}
			if not current:
				values.update(
					handle=handle, status="DRAFT",
					productOptions=[{"name": "Title", "values": [{"name": "Default Title"}]}],
					variants=[{"optionValues": [{"optionName": "Title", "name": "Default Title"}], "price": format(price, "f")}],
				)
			elif len(current["variants"]["nodes"]) != 1:
				raise ShopifyPushError("Shopify 商品已有多个规格，请到 Shopify 后台维护。")
			product = client.put_product({"id": current["id"]} if current else {"handle": handle}, values)
			product_id = product["id"]
			state[store] = {"domain": domain, "product_id": product_id, "admin_url": f"https://{domain}/admin/products/{product_id.rsplit('/', 1)[-1]}"}
			frappe.db.set_value(DOCTYPE, name, "shopify_state", json.dumps(state), update_modified=False)
			frappe.db.commit()
			client.set_price(product, doc.publish_sku, price)
			client.attach_images(doc, product, [attached[fid] for fid in image_ids])
		message = "已创建 Shopify 草稿。" if not current else "Shopify 商品已更新。"
		status = "成功"
	except ShopifyPushError as error:
		status, message = "失败", str(error)
	except Exception as error:
		frappe.logger("product_capture", allow_site=True).error("Shopify push failed: %s", type(error).__name__)
		status, message = "失败", "推送失败，请重试。"
	if frappe.db.get_value(DOCTYPE, name, "push_task", for_update=True) == task:
		frappe.db.set_value(DOCTYPE, name, {"push_status": status, "push_message": message}, update_modified=False)
	frappe.db.commit()
