# Copyright (c) 2026, Fengjing E-Commerce and contributors
# For license information, please see license.txt

"""Amazon广告结构、历史日报和日常回看同步。"""

from __future__ import annotations

import json
import re
import time
from datetime import datetime, timedelta, timezone

import frappe
import requests
from frappe import _
from frappe.utils import cint, getdate, get_datetime, now_datetime, today

from fengjing_app.fengjing_business.doctype.amazon_store_configuration.amazon_store_configuration import (
	get_region,
	get_store,
)

from . import amazon_advertising_daily as daily
from . import amazon_advertising_integrity as integrity
from .amazon_advertising_api import (
	AmazonAdvertisingAPIError,
	create_v3_report,
	check_v3_report,
	iter_unified_entities,
	list_profiles,
)
from .amazon_advertising_billing import invoice_page, invoice_payload, save_invoice
from .amazon_advertising_storage import (
	save_report_rows,
	save_structure_entities,
)


SITE_DOCTYPE = "Amazon Advertising Site Configuration"
MASTER_DOCTYPE = "Amazon Advertising Master Configuration"
BUSY_STATUSES = {"排队中", "运行中"}


def _definition(key, ad_product, report_type_id, group_by, columns, retention_days, flag):
	return {
		"key": key,
		"ad_product": ad_product,
		"report_type_id": report_type_id,
		"group_by": group_by,
		"columns": columns,
		"retention_days": retention_days,
		"flag": flag,
	}


# Legacy definitions are only used to drain v3 plans created before the upgrade.
COMMON_METRICS = ["impressions", "clicks", "cost", "purchases7d", "unitsSoldClicks7d", "sales7d"]
BRAND_DISPLAY_METRICS = ["impressions", "clicks", "cost", "purchases", "unitsSold", "sales"]
REPORT_DEFINITIONS = [
	_definition(
		"campaign", "SPONSORED_PRODUCTS", "spCampaigns", ["campaign"],
		["date", "campaignId", "campaignName", "campaignStatus", "campaignBudgetAmount", "campaignBudgetType", "campaignBudgetCurrencyCode", *COMMON_METRICS],
		95, "sync_campaign_daily",
	),
	_definition(
		"product", "SPONSORED_PRODUCTS", "spAdvertisedProduct", ["advertiser"],
		["date", "campaignId", "campaignName", "campaignStatus", "adGroupId", "adGroupName", "adId", "advertisedSku", "advertisedAsin", *COMMON_METRICS],
		95, "sync_product_daily",
	),
	_definition(
		"targeting", "SPONSORED_PRODUCTS", "spTargeting", ["targeting"],
		["date", "campaignId", "campaignName", "adGroupId", "adGroupName", "keywordId", "keyword", "keywordType", "matchType", "targeting", *COMMON_METRICS],
		95, "sync_targeting_daily",
	),
	_definition(
		"search_term", "SPONSORED_PRODUCTS", "spSearchTerm", ["searchTerm"],
		["date", "campaignId", "campaignName", "adGroupId", "adGroupName", "keywordId", "keyword", "searchTerm", "matchType", *COMMON_METRICS],
		65, "sync_search_term_daily",
	),
	_definition(
		"placement", "SPONSORED_PRODUCTS", "spCampaigns", ["campaignPlacement"],
		["date", "campaignId", "campaignName", "campaignStatus", "placementClassification", "campaignBudgetAmount", "campaignBudgetType", *COMMON_METRICS],
		95, "sync_placement_daily",
	),
	_definition(
		"purchased_product", "SPONSORED_PRODUCTS", "spPurchasedProduct", ["asin"],
		["date", "campaignId", "campaignName", "adGroupId", "adGroupName", "advertisedSku", "advertisedAsin", "purchasedAsin", "purchases7d", "unitsSoldClicks7d", "sales7d"],
		95, "sync_purchased_product_daily",
	),
	_definition(
		"campaign", "SPONSORED_BRANDS", "sbCampaigns", ["campaign"],
		["date", "campaignId", "campaignName", "campaignStatus", "campaignBudgetCurrencyCode", *BRAND_DISPLAY_METRICS],
		60, "sync_campaign_daily",
	),
	_definition(
		"targeting", "SPONSORED_BRANDS", "sbTargeting", ["targeting"],
		["date", "campaignId", "campaignName", "adGroupId", "adGroupName", "keywordId", "keywordText", "matchType", "targetingExpression", *BRAND_DISPLAY_METRICS],
		60, "sync_targeting_daily",
	),
	_definition(
		"search_term", "SPONSORED_BRANDS", "sbSearchTerm", ["searchTerm"],
		["date", "campaignId", "campaignName", "adGroupId", "adGroupName", "keywordId", "keywordText", "searchTerm", "matchType", *BRAND_DISPLAY_METRICS],
		60, "sync_search_term_daily",
	),
	_definition(
		"placement", "SPONSORED_BRANDS", "sbCampaignPlacement", ["campaignPlacement"],
		["date", "campaignId", "campaignName", "campaignStatus", "placementClassification", *BRAND_DISPLAY_METRICS],
		60, "sync_placement_daily",
	),
	_definition(
		"purchased_product", "SPONSORED_BRANDS", "sbPurchasedProduct", ["purchasedAsin"],
		["date", "campaignBudgetCurrencyCode", "campaignName", "adGroupName", "attributionType", "purchasedAsin", "productName", "productCategory", "sales14d", "orders14d", "unitsSold14d", "newToBrandSales14d", "newToBrandPurchases14d", "newToBrandUnitsSold14d"],
		731, "sync_purchased_product_daily",
	),
	_definition(
		"campaign", "SPONSORED_DISPLAY", "sdCampaigns", ["campaign"],
		["date", "campaignId", "campaignName", "campaignStatus", "campaignBudgetCurrencyCode", *BRAND_DISPLAY_METRICS],
		65, "sync_campaign_daily",
	),
	_definition(
		"product", "SPONSORED_DISPLAY", "sdAdvertisedProduct", ["advertiser"],
		["date", "campaignId", "campaignName", "adGroupId", "adGroupName", "adId", "promotedSku", "promotedAsin", *BRAND_DISPLAY_METRICS],
		65, "sync_product_daily",
	),
	_definition(
		"targeting", "SPONSORED_DISPLAY", "sdTargeting", ["targeting"],
		["date", "campaignId", "campaignName", "adGroupId", "adGroupName", "targetingId", "targetingExpression", *BRAND_DISPLAY_METRICS],
		65, "sync_targeting_daily",
	),
]


def load_context(site_name, *, require_enabled=True):
	site = frappe.get_doc(SITE_DOCTYPE, site_name)
	master = frappe.get_doc(MASTER_DOCTYPE, site.master_configuration)
	if require_enabled and (not cint(site.enabled) or not cint(master.enabled)):
		raise ValueError("广告站点配置或广告总配置未启用。")
	store = get_store(site.amazon_store, require_enabled=require_enabled)
	store._advertising_master = master
	site.master_api_region = master.api_region
	return site, master, store


def test_site_access(site_name):
	site, master, store = load_context(site_name, require_enabled=False)
	profiles = list_profiles(store, master.api_region)
	matched = [row for row in profiles if str(row.get("profileId") or "") == str(site.profile_id or "")]
	if not matched:
		raise ValueError(f"当前授权返回{len(profiles)}个广告Profile，但没有找到Profile ID {site.profile_id}。")
	return matched[0]


def discover_profiles(master_name):
	master = frappe.get_doc(MASTER_DOCTYPE, master_name)
	master.check_permission("write")
	store = get_store(master.credential_store)
	store._advertising_master = master
	profiles = list_profiles(store, master.api_region)
	return save_advertising_profiles(master, store, profiles)


def save_advertising_profiles(master, store, profiles):
	"""Only bind seller profiles for this seller and region. The caller owns the transaction."""
	seller_id = (store.seller_id or "").strip().upper()
	if not seller_id or get_region(store) != master.api_region:
		frappe.throw(_("请核对广告总配置的卖家编号和 API 区域。"))
	created = []
	updated = []
	for profile in profiles:
		account = profile.get("accountInfo") or {}
		if (str(account.get("type") or "").lower() != "seller"
				or str(account.get("id") or "").strip().upper() != seller_id):
			continue
		marketplace_id = str(account.get("marketplaceStringId") or profile.get("marketplaceId") or "").strip()
		profile_id = str(profile.get("profileId") or "").strip()
		if not marketplace_id or not profile_id:
			continue
		stores = frappe.get_all("Amazon Store Configuration", filters={
			"marketplace_id": marketplace_id, "seller_id": seller_id, "enabled": 1,
		}, pluck="name", limit_page_length=2)
		if len(stores) != 1:
			continue
		amazon_store = stores[0]
		store_doc = get_store(amazon_store)
		if get_region(store_doc) != master.api_region:
			continue
		existing = frappe.db.get_value(SITE_DOCTYPE, {"profile_id": profile_id},
			["name", "master_configuration", "amazon_store"], as_dict=True)
		if existing and (existing.master_configuration != master.name or existing.amazon_store != amazon_store):
			continue
		values = {
			"master_configuration": master.name,
			"amazon_store": amazon_store,
			"company": store_doc.company,
			"cost_center": store_doc.cost_center,
			"profile_id": profile_id,
			"advertiser_id": str(account.get("id") or ""),
			"seller_id": store_doc.seller_id,
			"account_name": account.get("name") or store_doc.store_name,
			"marketplace_id": marketplace_id,
			"country": store_doc.country,
			"currency_code": profile.get("currencyCode"),
			"timezone": profile.get("timezone") or "Asia/Shanghai",
		}
		if existing:
			frappe.db.set_value(SITE_DOCTYPE, existing.name, values)
			updated.append(existing.name)
		else:
			configuration_name = f"{store_doc.store_name}-广告配置"
			if frappe.db.exists(SITE_DOCTYPE, configuration_name):
				configuration_name = f"{store_doc.store_name[:100]}-广告配置-{profile_id}"
			doc = frappe.get_doc({"doctype": SITE_DOCTYPE, "configuration_name": configuration_name,
				"enabled": cint(master.enabled), **values})
			doc.insert()
			created.append(doc.name)
	return {"profiles": profiles, "created": created, "updated": updated}


def _enabled_ad_products(site):
	products = []
	if cint(site.sponsored_products_enabled):
		products.append("SPONSORED_PRODUCTS")
	if cint(site.sponsored_brands_enabled):
		products.append("SPONSORED_BRANDS")
	if cint(site.sponsored_display_enabled):
		products.append("SPONSORED_DISPLAY")
	return products


def _as_of():
	return min(getdate(today()), datetime.now(timezone.utc).date())


def _requested_range(master, mode, days, as_of=None):
	end = as_of or getdate(today())
	if mode == "history":
		start = getdate(master.history_start_date)
		end = min(getdate(master.history_end_date), end) if master.history_end_date else end
	elif mode == "recheck":
		days = max(cint(days), 1)
		start = end - timedelta(days=days - 1)
	else:
		lookback = max(cint(master.routine_lookback_days), 1)
		start = end - timedelta(days=lookback - 1)
	return start, end


def _flatten_entity(resource, row):
	"""把统一结构API返回的嵌套对象转换成存储层能识别的通用键。"""
	result = dict(row)
	result["adProduct"] = row.get("adProduct")
	result["servingStatus"] = _nested(row, "status", "deliveryStatus")
	if resource == "campaigns":
		result.update({
			"campaignId": row.get("campaignId") or row.get("id"),
			"campaignName": row.get("name"),
			"campaignStatus": row.get("state"),
			"campaignStartDate": row.get("startDateTime") or row.get("startDate"),
			"campaignEndDate": row.get("endDateTime") or row.get("endDate"),
			"portfolioId": row.get("portfolioId"),
		})
		budgets = row.get("budgets") or []
		if budgets:
			budget = budgets[0]
			result["campaignBudgetType"] = budget.get("recurrenceTimePeriod") or budget.get("budgetType")
			result["campaignBudgetAmount"] = _nested(budget, "budgetValue", "monetaryBudgetValue", "monetaryBudget", "value")
	elif resource == "adGroups":
		result.update({
			"campaignId": row.get("campaignId"),
			"adGroupId": row.get("adGroupId") or row.get("id"),
			"adGroupName": row.get("name"),
			"adGroupStatus": row.get("state"),
			"defaultBid": _nested(row, "bid", "defaultBid") or _nested(row, "defaultBid", "value") or row.get("defaultBid"),
		})
	elif resource == "ads":
		product = _nested(row, "creative", "productCreative", "productCreativeSettings", "advertisedProduct") or {}
		result.update({
			"campaignId": row.get("campaignId"),
			"adGroupId": row.get("adGroupId"),
			"adId": row.get("adId") or row.get("id"),
			"adStatus": row.get("state"),
			"advertisedAsin": product.get("productId") if product.get("productIdType") == "ASIN" else product.get("resolvedProductId"),
			"advertisedSku": product.get("productId") if product.get("productIdType") == "SKU" else None,
		})
	elif resource == "targets":
		result.update({
			"campaignId": row.get("campaignId"),
			"adGroupId": row.get("adGroupId"),
			"targetingId": row.get("targetId") or row.get("id"),
			"targetingStatus": row.get("state"),
			"targetingBid": _nested(row, "bid", "bid"),
			"targeting": json.dumps(row.get("targetDetails") or {}, ensure_ascii=False),
			"keyword": _nested(row, "targetDetails", "keywordTarget", "keyword"),
			"matchType": _nested(row, "targetDetails", "keywordTarget", "matchType"),
		})
	return result


def _nested(value, *keys):
	for key in keys:
		if not isinstance(value, dict):
			return None
		value = value.get(key)
	return value


def _profile_backfill(site, profile):
	account = profile.get("accountInfo") or {}
	values = {
		"advertiser_id": str(account.get("id") or site.advertiser_id or ""),
		"account_name": account.get("name") or site.account_name,
		"currency_code": profile.get("currencyCode") or site.currency_code,
		"timezone": profile.get("timezone") or site.timezone,
	}
	frappe.db.set_value(SITE_DOCTYPE, site.name, values, update_modified=False)
	for key, value in values.items():
		setattr(site, key, value)


def _update_site(name, **values):
	frappe.db.set_value(SITE_DOCTYPE, name, values, update_modified=False)


def _update_master(name, **values):
	frappe.db.set_value(MASTER_DOCTYPE, name, values, update_modified=False)


RECHECK_DAYS = (7, 14, 30, 60, 90)
SYNC_TYPES = {"structure": "结构同步", "history": "历史同步", "latest": "日常同步", "recheck": "近期核对"}
DEFINITIONS = {(d["ad_product"], d["key"]): d for d in REPORT_DEFINITIONS}


def _make_plan(site, master, mode, days=None, windows=()):
	if mode not in SYNC_TYPES or (mode == "recheck" and cint(days) not in RECHECK_DAYS):
		frappe.throw(_("不支持的广告同步方式或核对周期。"))
	as_of = _as_of()
	start, end = _requested_range(master, mode, days, as_of)
	if start > end:
		frappe.throw(_("广告同步开始日期超过结束日期。"))
	products = _enabled_ad_products(site)
	tasks = []
	if mode in ("structure", "history", "latest") and (mode == "structure" or master.sync_structure):
		for product in products:
			for resource in ("campaigns", "adGroups", "ads", "targets"):
				tasks.append({"kind": "structure", "product": product, "resource": resource})
	if mode != "structure":
		if master.sync_invoices or master.sync_billing_details:
			# Only reporting v1 uses a UTC request cutoff. Keep the billing API on the site calendar.
			bill_start, bill_end = _requested_range(master, mode, days)
			tasks.append({"kind": "billing", "start": str(bill_start), "end": str(bill_end)})
		tasks.extend(daily.report_tasks(master, start, end, products, as_of))
	if not tasks:
		frappe.throw(_("所选日期没有可同步的广告数据类型，请核对报告开关和日期。"))
	return {
		"id": frappe.generate_hash(length=20), "mode": mode, "windows": list(windows or ([days] if days else [])),
		"profile": site.profile_id, "master": master.name, "end": str(end), "tasks": tasks,
		"errors": [], "done": 0, "rows": 0, "step": 0, "reports": 0,
	}


def _queue_step(name, plan):
	frappe.enqueue(
		run_site_sync, queue="default", timeout=900, enqueue_after_commit=True, deduplicate=True,
		job_id=f"amazon-ads-{plan['id']}-{plan['step']}", site_name=name, batch=plan["id"], step=plan["step"],
	)


def _begin(site, master, plan):
	mode = plan["mode"]
	label = mode if mode != "recheck" else "recheck_" + "_".join(map(str, plan["windows"]))
	started = now_datetime()
	if plan.get("repair"):
		label = "repair"
	_update_site(site.name, sync_plan=json.dumps(plan), sync_status="排队中", current_job=label,
		started_at=started, completed_at=None, sync_resume_at=started, next_sync_at=None, last_error=None,
		last_sync_result=f"{SYNC_TYPES[mode]} · 已安排 {len(plan['tasks'])} 项")
	_update_master(master.name, sync_status="排队中", current_job=label, started_at=started, last_error=None)
	_queue_step(site.name, plan)
	return {"message": f"{site.configuration_name}已安排{SYNC_TYPES[mode]}。"}


def start_site_sync(site_name, mode="latest", days=None, windows=()):
	site = frappe.get_doc(SITE_DOCTYPE, site_name, for_update=True)
	if site.sync_plan or site.sync_status in BUSY_STATUSES:
		return {"message": f"{site.configuration_name}已有广告同步任务，正在处理。"}
	site, master, _ = load_context(site.name)
	return _begin(site, master, _make_plan(site, master, mode, days, windows))


def _due_windows(site, master, now):
	due = []
	for days in RECHECK_DAYS:
		interval = cint(master.get(f"recheck_{days}_interval_days"))
		last = site.get(f"recheck_{days}_last_at")
		if interval > 0 and (not last or get_datetime(last) + timedelta(days=interval) <= now):
			due.append(days)
	return due


def _check_and_repair(name, now):
	# Serialize with Desk actions. Never replace an existing plan or its checkpoints.
	site = frappe.get_doc(SITE_DOCTYPE, name, for_update=True)
	if site.sync_plan or site.sync_status in BUSY_STATUSES or not site.enabled:
		return False
	if site.integrity_next_at and get_datetime(site.integrity_next_at) > now:
		return False
	master = frappe.get_doc(MASTER_DOCTYPE, site.master_configuration)
	if not master.enabled:
		return False
	values, tasks, requested = integrity.audit(site, master, _enabled_ad_products(site), _as_of())
	if not tasks:
		_update_site(name, **values)
		return False
	plan = dict(id=frappe.generate_hash(length=20), mode="recheck", windows=[], profile=site.profile_id,
		master=master.name, end=max(t["end"] for t in tasks), tasks=tasks, repair=requested,
		errors=[], done=0, rows=0, step=0, reports=0)
	values["integrity_status"] = "补抓中"
	values["integrity_next_at"] = None
	_update_site(name, **values)
	_begin(site, master, plan)
	return True


def run_scheduled_sync():
	now = now_datetime()
	queued = []
	for name in frappe.get_all(SITE_DOCTYPE, filters={"enabled": 1}, pluck="name"):
		try:
			site = frappe.get_doc(SITE_DOCTYPE, name)
			master = frappe.get_doc(MASTER_DOCTYPE, site.master_configuration)
			if not master.enabled:
				continue
			if site.sync_plan:
				if not site.sync_resume_at or get_datetime(site.sync_resume_at) <= now:
					_queue_step(name, json.loads(site.sync_plan))
					queued.append(name)
				continue
			if site.next_sync_at and get_datetime(site.next_sync_at) > now:
				if (not site.integrity_next_at or get_datetime(site.integrity_next_at) <= now) and _check_and_repair(name, now):
					queued.append(name)
				continue
			due = _due_windows(site, master, now)
			if not site.last_daily_at or get_datetime(site.last_daily_at) + timedelta(hours=max(1, float(master.sync_interval_hours))) <= now:
				start_site_sync(name, "latest")
			elif due:
				start_site_sync(name, "recheck", max(due), due)
			elif not _check_and_repair(name, now):
				continue
			queued.append(name)
		except Exception:
			frappe.log_error(title=f"广告调度失败：{name}", message=frappe.get_traceback(with_context=False))
	return queued


def _rate_key(master, task):
	# Share the backoff across profiles, keeping report creation separate from polling.
	operation = task["kind"]
	if operation == "report" and task.get("report_id"):
		operation = "poll"
	return frappe.cache.make_key(f"amazon-ads-cooldown:{master.name}:{operation}")


def _step(task, plan, site, master, store):
	"""Complete one page, one invoice or one report operation, without blocking on report generation."""
	mode = SYNC_TYPES[plan["mode"]]
	if task["kind"] == "structure":
		page, cursor = next(iter_unified_entities(store, site, task["resource"],
			ad_product=task["product"], cursor=task.get("cursor")))
		if cursor and cursor == task.get("cursor"):
			raise ValueError("广告结构分页标记重复。")
		rows = [_flatten_entity(task["resource"], row) for row in page]
		save_structure_entities(site, rows, plan["id"], ad_product=task["product"], sync_type=mode)
		plan["rows"] += len(rows)
		if cursor:
			task["cursor"] = cursor
		return not cursor
	if task["kind"] == "billing":
		rows, cursor = invoice_page(store, site, task["start"], task["end"], task.get("cursor"))
		if cursor and cursor == task.get("cursor"):
			raise ValueError("广告发票分页标记重复。")
		if any((row.get("country") or {}).get("code") != plan["country"] for row in rows):
			raise ValueError("广告发票站点与授权账户不一致。")
		plan["tasks"].extend({"kind": "invoice", "row": row} for row in rows)
		if cursor:
			task["cursor"] = cursor
		return not cursor
	if task["kind"] == "invoice":
		row = task["row"]
		payload = invoice_payload(store, site, row["id"])
		lines = save_invoice(site, master, row, payload, plan["id"], mode)
		plan["rows"] += int(bool(master.sync_invoices)) + lines
		return True
	if task.get("api") == "v1":
		return daily.step(task, plan, site, master, store, mode)
	if not task.get("report_id"):
		d = DEFINITIONS[task["product"], task["key"]]
		try:
			report_id = create_v3_report(store, site, d, task["start"], task["end"])
		except AmazonAdvertisingAPIError as exc:
			# Amazon returns the previous request ID for an identical report still being generated.
			match = re.search(r"[0-9a-fA-F]{8}(?:-[0-9a-fA-F]{4}){3}-[0-9a-fA-F]{12}", exc.response_text or "")
			if exc.status_code != 425 or not match:
				raise
			report_id = match.group()
		task.update(report_id=report_id, after=time.time() + 120, submitted=time.time())
		_update_site(site.name, last_report_request_id=report_id)
		return False
	rows = check_v3_report(store, site, task["report_id"])
	if rows is None:
		if time.time() - task["submitted"] > 86400:
			raise ValueError("亚马逊报表超过 24 小时仍未生成。")
		task["after"] = time.time() + 180
		return False
	if any(not task["start"] <= str(row.get("date") or "") <= task["end"] for row in rows):
		raise ValueError("广告日报缺少日期或超出请求日期范围。")
	save_report_rows(site, task["key"], rows, plan["id"], mode, ad_product=task["product"])
	plan["rows"] += len(rows)
	plan["reports"] += 1
	return True


def _progress(plan):
	pending = sum(1 for t in plan["tasks"] if t.get("report_id"))
	retrying = sum(1 for t in plan["tasks"] if t.get("tries"))
	label = "完整性补抓" if plan.get("repair") else ("新版日报补抓" if plan.get("backfill_only") else SYNC_TYPES[plan["mode"]])
	current = plan["tasks"][0] if plan["tasks"] else {}
	period = f" · {current['start']} 至 {current['end']}" if current.get("api") == "v1" else ""
	return (f"{label}{period} · 已完成 {plan['done']} 项，剩余 {len(plan['tasks'])} 项，"
		f"等待报表 {pending} 份，已处理 {plan['rows']} 行，待重试 {retrying} 项，异常 {len(plan['errors'])} 项。")


def _finish(site, master, plan):
	now = now_datetime()
	errors = plan["errors"]
	status = ("部分成功" if plan["done"] else "失败") if errors else "成功"
	mode = plan["mode"]
	values = dict(sync_status=status, current_job=None, completed_at=now,
		last_sync_result=_progress(plan), last_error="\n".join(errors)[:3800] or None)
	if not errors:
		if not plan.get("repair"):
			values["last_success_at"] = now
		if not plan.get("backfill_only") and mode in ("structure", "history", "latest") and (master.sync_structure or mode == "structure"):
			values["last_structure_sync_at"] = now
		if plan["reports"] and not plan.get("repair"):
			values["last_report_date"] = max(plan["end"], str(site.last_report_date or ""))
		if mode == "history":
			values["history_completed_at"] = now
		if mode == "latest":
			values["last_daily_at"] = now
			# A successful daily refresh already reconciles its full lookback window.
			for n in _due_windows(site, master, now):
				if n <= cint(master.routine_lookback_days):
					values[f"recheck_{n}_last_at"] = now
		for n in plan["windows"]:
			values[f"recheck_{n}_last_at"] = now
	if mode == "latest":
		values["daily_sync_result"] = f"{status} · {_progress(plan)}"
	if mode == "history":
		values["history_sync_result"] = f"{str(now)[:16]} · {status} · {_progress(plan)}"
	if mode != "structure":
		check, _, _ = integrity.audit(site, master, _enabled_ad_products(site), _as_of(), plan)
		values.update(check)
	site.update(values)
	due = _due_windows(site, master, now)
	daily_due = get_datetime(site.last_daily_at) + timedelta(hours=max(1, float(master.sync_interval_hours))) if site.last_daily_at else now
	next_at = min([daily_due] + [
		get_datetime(site.get(f"recheck_{n}_last_at")) + timedelta(days=cint(master.get(f"recheck_{n}_interval_days")))
		if site.get(f"recheck_{n}_last_at") else now
		for n in RECHECK_DAYS if cint(master.get(f"recheck_{n}_interval_days")) > 0
	])
	if errors:
		next_at = now + timedelta(hours=1)
	_update_site(site.name, sync_plan=None, sync_resume_at=None, next_sync_at=next_at, **values)
	if not errors and mode == "history" and not plan.get("backfill_only"):
		_begin(site, master, _make_plan(site, master, "latest"))
	elif not errors and mode == "latest" and due:
		_begin(site, master, _make_plan(site, master, "recheck", max(due), due))
	else:
		# Keep the shared status active until the other countries have finished.
		siblings = frappe.get_all(SITE_DOCTYPE, filters={"master_configuration": master.name, "enabled": 1},
			fields=["sync_status", "last_error", "country", "next_sync_at"])
		problems = [f"{r.country}：{r.last_error}" for r in siblings if r.last_error]
		busy = any(r.sync_status in BUSY_STATUSES for r in siblings)
		_update_master(master.name, sync_status="运行中" if busy else ("部分成功" if problems else "成功"),
			current_job="多站点同步" if busy else None, completed_at=None if busy else now,
			last_error="\n".join(problems)[:3800] or None,
			last_sync_result=values["last_sync_result"], next_sync_at=min((r.next_sync_at for r in siblings if r.next_sync_at), default=next_at),
			last_success_at=now if not busy and not problems else master.last_success_at)


def _record_error(task, plan, exc, master):
	task["tries"] = task.get("tries", 0) + 1
	code = getattr(exc, "status_code", None)
	task["reason"] = f"HTTP {code}" if code else type(exc).__name__
	if code == 429 and task["tries"] < 32:
		wait = max(exc.retry_after, min(60 * 2 ** min(task["tries"] - 1, 5), 1800))
		task["after"] = time.time() + wait
		frappe.cache.set(_rate_key(master, task), "1", ex=wait)
		return
	if task["tries"] < 4 and code not in (400, 401, 403):
		task["after"] = time.time() + min(60 * task["tries"], 900)
		return
	label = "/".join(str(task[k]) for k in ("kind", "product", "resource", "key", "start", "end") if k in task)
	if isinstance(exc, requests.RequestException):
		reason = "网络或下载异常 " + type(exc).__name__
	else:
		reason = re.sub(r"https?://\S+", "[链接]", str(exc))[:190]
	integrity.record_task(plan, task, failed=True)
	if task.get("api") != "v1" and plan.get("mode") == "history":
		plan["other_error"] = f"历史同步 {label} 异常，请重新执行历史同步"
	plan["errors"].append(f"{label}：{type(exc).__name__} {reason}")
	plan["tasks"].remove(task)


def run_site_sync(site_name, batch, step):
	"""Short RQ slices. Each checkpoint is committed with the rows it describes."""
	lock = frappe.cache.lock("amazon-ads-sync:" + site_name, timeout=930, blocking_timeout=1)
	if not lock.acquire():
		return
	again = False
	try:
		site, master, store = load_context(site_name)
		plan = json.loads(site.sync_plan or "{}")
		if plan.get("id") != batch or plan.get("step") != step:
			return
		if plan["profile"] != site.profile_id or plan["master"] != master.name:
			raise ValueError("站点授权已更换，请重新发起同步。")
		if not plan.get("country"):
			profile = test_site_access(site_name)
			account = profile["accountInfo"]
			if (str(account.get("id")) != site.seller_id or account.get("marketplaceStringId") != site.marketplace_id
					or account.get("type") != "seller" or not profile.get("countryCode")):
				raise ValueError("广告账户与站点不匹配。")
			plan["country"] = profile["countryCode"]
			_profile_backfill(site, profile)
		_update_site(site_name, next_sync_at=None)
		_update_master(master.name, sync_status="运行中", current_job=site.current_job)
		frappe.db.commit()
		deadline = time.monotonic() + 18
		while True:
			task = None
			cooldowns = {}
			# One v1 submission at a time per account. The four countries follow
			# the same file in the same order, leaving room for hourly requests.
			candidates = plan["tasks"]
			if candidates and candidates[0].get("api") == "v1":
				candidates = candidates[:1]
			for candidate in candidates:
				if candidate.get("after", 0) > time.time():
					continue
				key = _rate_key(master, candidate)
				if key not in cooldowns:
					cooldowns[key] = frappe.cache.ttl(key)
				if cooldowns[key] > 0:
					candidate["after"] = time.time() + cooldowns[key]
					continue
				task = candidate
				break
			if task:
				try:
					done = _step(task, plan, site, master, store)
					plan["tasks"].remove(task)
					if done:
						integrity.record_task(plan, task)
						plan["done"] += 1
					else:
						task.pop("tries", None)
						task.pop("reason", None)
						if task.get("cursor") or task.get("api") == "v1":
							plan["tasks"].insert(0, task)
						else:
							plan["tasks"].append(task)
				except Exception as exc:
					frappe.db.rollback()
					frappe.clear_messages()
					_record_error(task, plan, exc, master)
			if not plan["tasks"]:
				_finish(site, master, plan)
				break
			plan["step"] += 1
			first = plan["tasks"][0]
			due = first.get("after", 0) if first.get("api") == "v1" else min(t.get("after", 0) for t in plan["tasks"])
			wait = max(0, due - time.time())
			_update_site(site_name, sync_status="运行中", sync_plan=json.dumps(plan, ensure_ascii=False),
				sync_resume_at=now_datetime() + timedelta(seconds=wait),
				last_sync_result=_progress(plan), last_error="\n".join(plan["errors"])[:3800] or None)
			frappe.db.commit()
			if wait or time.monotonic() >= deadline:
				again = not wait
				break
	except Exception as exc:
		frappe.db.rollback()
		if frappe.db.exists(SITE_DOCTYPE, site_name):
			site = frappe.get_doc(SITE_DOCTYPE, site_name)
			plan = json.loads(site.sync_plan or "{}")
			if plan.get("id") == batch:
				plan["failures"] = plan.get("failures", 0) + 1
				failed = plan["failures"] >= 4
				extra = {}
				if failed and (plan.get("repair") or plan.get("mode") == "history"):
					for task in plan["tasks"]:
						integrity.record_task(plan, task, failed=True)
					if any(t.get("api") != "v1" for t in plan["tasks"]):
						plan["other_error"] = "历史任务中断，请重新执行历史同步"
					plan["errors"].append("广告任务异常：" + type(exc).__name__)
					extra = integrity.interrupted(site, plan, _enabled_ad_products(site))
				_update_site(site_name, **extra, sync_plan=None if failed else json.dumps(plan),
					sync_status="失败" if failed else "运行中", last_error="广告任务异常：" + type(exc).__name__,
					current_job=None if failed else site.current_job,
					next_sync_at=now_datetime() + timedelta(hours=1),
					sync_resume_at=now_datetime() + timedelta(minutes=5))
				frappe.db.commit()
		raise
	finally:
		lock.release()
	if again:
		_queue_step(site_name, plan)
