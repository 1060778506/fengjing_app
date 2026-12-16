"""Login with Amazon authorization for the ERPNext advertising configuration."""

import base64
import hashlib
import json
import re
import secrets
from html import escape
from urllib.parse import quote, urlencode, urlsplit

import frappe
import requests
from frappe.utils import get_url
from werkzeug.wrappers import Response

from fengjing_app.fengjing_business.doctype.amazon_advertising_master_configuration.amazon_advertising_api import (
	ADS_ENDPOINTS,
)
from fengjing_app.fengjing_business.doctype.amazon_advertising_master_configuration.amazon_advertising_sync import (
	MASTER_DOCTYPE,
	save_advertising_profiles,
)
from fengjing_app.fengjing_business.doctype.amazon_store_configuration.amazon_store_configuration import (
	TOKEN_URL,
	get_store,
)

CALLBACK_PATH = "/api/method/fengjing_app.api.amazon_ads.callback"
SCOPE = "advertising::campaign_management"
AUTHORIZE_URLS = {
	"North America": "https://www.amazon.com/ap/oa",
	"Europe": "https://eu.account.amazon.com/ap/oa",
	"Far East": "https://apac.account.amazon.com/ap/oa",
}


class AuthorizationError(Exception):
	pass


@frappe.whitelist(methods=["GET"])
def callback_url():
	frappe.only_for("System Manager")
	url = get_url(CALLBACK_PATH, allow_header_override=False)
	if urlsplit(url).scheme != "https":
		frappe.throw("请先为 ERPNext 站点设置 HTTPS 公网地址。")
	return url


def _state_key(state):
	# Only the initiating ERPNext login can consume this one-time grant.
	session = hashlib.sha256(f"{frappe.session.user}|{frappe.session.sid}".encode()).hexdigest()
	return frappe.cache.make_key(f"amazon-ads-oauth:{session}:{state}")


def _configuration(name, *, lock=False):
	frappe.only_for("System Manager")
	doc = frappe.get_doc(MASTER_DOCTYPE, name, for_update=lock)
	doc.check_permission("write")
	return doc


def _binding(doc):
	values = (doc.credential_store, doc.api_region, doc.advertising_client_id,
		doc.get_password("advertising_client_secret", raise_exception=False),
		doc.get_password("advertising_refresh_token", raise_exception=False))
	return hashlib.sha256(json.dumps(values).encode()).hexdigest()


@frappe.whitelist(methods=["POST"])
def start_authorization(name: str):
	doc = _configuration(name)
	if not doc.advertising_client_id or not doc.get_password("advertising_client_secret", raise_exception=False):
		frappe.throw("请先填写并保存广告 API Client ID 和 Client Secret。")
	store = get_store(doc.credential_store, require_enabled=False)
	if not store.enabled or not store.seller_id:
		frappe.throw("请先启用请求凭证店铺并核对卖家编号。")
	redirect = callback_url()
	state = secrets.token_hex(32)
	verifier = secrets.token_urlsafe(48)
	challenge = base64.urlsafe_b64encode(hashlib.sha256(verifier.encode()).digest()).decode().rstrip("=")
	frappe.cache.set(_state_key(state), json.dumps({
		"name": doc.name, "binding": _binding(doc), "redirect": redirect, "verifier": verifier,
	}), ex=1200)
	return {"url": AUTHORIZE_URLS[doc.api_region] + "?" + urlencode({
		"client_id": doc.advertising_client_id, "scope": SCOPE, "response_type": "code",
		"redirect_uri": redirect, "state": state, "code_challenge": challenge, "code_challenge_method": "S256",
	})}


def _authorize(pending, code):
	doc = _configuration(pending["name"])
	if _binding(doc) != pending["binding"] or callback_url() != pending["redirect"]:
		raise AuthorizationError("广告配置已变更，请从总配置重新授权。")
	try:
		response = requests.post(TOKEN_URL, data={
			"grant_type": "authorization_code", "redirect_uri": pending["redirect"], "code": code,
			"client_id": doc.advertising_client_id, "client_secret": doc.get_password("advertising_client_secret"),
			"code_verifier": pending["verifier"],
		}, timeout=(5, 15), allow_redirects=False)
		tokens = response.json()
	except (requests.RequestException, ValueError):
		raise AuthorizationError("连接亚马逊授权服务失败，请重新发起授权。") from None
	if response.status_code != 200 or not isinstance(tokens, dict):
		raise AuthorizationError(f"兑换授权码失败（HTTP {response.status_code}）。请核对应用凭证和回调地址后重新授权。")
	access, refresh = tokens.get("access_token"), tokens.get("refresh_token")
	if not all(isinstance(token, str) and token.strip() for token in (access, refresh)):
		raise AuthorizationError("亚马逊未返回完整令牌，请确认应用已获广告 API 权限并重新授权。")

	# Verify the consenting advertiser before replacing any existing credentials.
	try:
		response = requests.get(ADS_ENDPOINTS[doc.api_region] + "/v2/profiles", headers={
			"Authorization": f"Bearer {access}", "Amazon-Advertising-API-ClientId": doc.advertising_client_id,
			"Accept": "application/json",
		}, timeout=(5, 20), allow_redirects=False)
		profiles = response.json() if response.status_code == 200 else None
	except (requests.RequestException, ValueError):
		raise AuthorizationError("暂时无法读取广告站点，请稍后重新授权。") from None
	if not isinstance(profiles, list):
		raise AuthorizationError(f"获取广告站点失败（HTTP {response.status_code}），请核对广告 API 权限和区域。")

	doc = _configuration(pending["name"], lock=True)
	if _binding(doc) != pending["binding"]:
		raise AuthorizationError("广告配置已变更，请重新发起授权。")
	store = get_store(doc.credential_store)
	result = save_advertising_profiles(doc, store, profiles)
	if not result["created"] and not result["updated"]:
		raise AuthorizationError("未找到匹配的广告站点。请确认登录的广告账号、卖家编号及区域，并检查店铺是否已启用。")
	# Frappe Password fields are encrypted in __Auth and masked on the document.
	doc.advertising_refresh_token = refresh
	doc.save()
	return f"已保存广告授权，新建 {len(result['created'])} 个站点，更新 {len(result['updated'])} 个站点。"


def _page(message, name="", success=False):
	target = "/desk/amazon-advertising-master-configuration"
	if name:
		target += "/" + quote(name, safe="")
	title = "亚马逊广告授权成功" if success else "亚马逊广告授权未完成"
	return Response(
		f'<!doctype html><html lang="zh-CN"><meta charset="utf-8"><title>{title}</title>'
		f'<main><h2>{title}</h2><p>{escape(message)}</p><a href="{target}">返回亚马逊广告总配置</a></main></html>',
		status=200 if success else 400, mimetype="text/html",
		headers={"Cache-Control": "no-store", "Referrer-Policy": "no-referrer",
			"Content-Security-Policy": "default-src 'none'; frame-ancestors 'none'; base-uri 'none'"},
	)


@frappe.whitelist(allow_guest=True, methods=["GET"])
def callback(state=None, code=None, error=None):
	if frappe.session.user == "Guest" or not isinstance(state, str) or not re.fullmatch(r"[a-f0-9]{64}", state):
		return _page("请在已登录 ERPNext 的浏览器中，从广告总配置重新发起授权。")
	raw = frappe.cache.getdel(_state_key(state))
	if not raw:
		return _page("授权链接已过期、已使用，或登录会话已变更。请返回总配置查看或重新授权。")
	pending = json.loads(raw)
	if error or not isinstance(code, str) or not 0 < len(code) <= 4096:
		return _page("未获得广告授权，原配置已保留。", pending["name"])
	try:
		message = _authorize(pending, code)
		frappe.db.commit()
	except AuthorizationError as exc:
		frappe.db.rollback()
		return _page(str(exc), pending["name"])
	except Exception as exc:
		frappe.db.rollback()
		frappe.logger("amazon_ads", allow_site=True).error("Authorization failed: %s", type(exc).__name__)
		return _page("无法保存授权，请检查配置权限和广告站点信息后重新授权。", pending["name"])
	return _page(message, pending["name"], success=True)
