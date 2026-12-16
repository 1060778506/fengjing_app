"""Unified reporting v1. One hourly request per master, separately from daily reports."""

from __future__ import annotations

import json
import time
from collections import Counter
from datetime import datetime, timedelta, timezone
from decimal import Decimal, InvalidOperation

import frappe
import requests
from frappe.utils import get_datetime, now_datetime

from . import amazon_advertising_reporting as reporting
from .amazon_advertising_api import AmazonAdvertisingAPIError
from .amazon_advertising_reporting import ReportingError as HourlyError, accounts as _accounts, ad_product as _product
from .amazon_advertising_storage import _metrics, _resolve_item, _upsert, common_values, digest
from .amazon_advertising_sync import MASTER_DOCTYPE, SITE_DOCTYPE, _enabled_ad_products, load_context

HOURLY = "Amazon Advertising Hourly"
FIELDS = (
	"advertiserAccount.id campaign.country date.value hour.value timeZone.value adProduct.value "
	"campaign.id campaign.name campaign.currencyCode adGroup.id adGroup.name ad.id "
	"advertisedProduct.id advertisedProduct.sku metric.impressions metric.clicks metric.totalCost "
	"metric.purchases metric.unitsSold metric.sales budgetCurrency.value advertisedProductMarketplace.value"
).split()


def _create(store, plan):
	accounts = sorted({pair[0] for pair in plan["mapping"].values()})
	return reporting.create_report(store, accounts, FIELDS, plan["start"], plan["end"])


def _retrieve(store, plan):
	return reporting.retrieve_report(store, plan["id"], plan["start"], plan["end"], plan["started"])


def _rows(parts):
	return reporting.report_rows(parts, FIELDS)


def _hour_values(site, row, plan):
	date = row["date.value"]
	hour = row["hour.value"]
	if not (plan["start"] <= date <= plan["end"] and hour.isdigit() and 0 <= int(hour) < 24):
		raise HourlyError("小时报表的日期或小时超出请求范围。")
	currency = row["budgetCurrency.value"] or row["campaign.currencyCode"]
	if not row["campaign.id"] or not currency or currency != site.currency_code:
		raise HourlyError("小时报表的活动编号缺失或币种与站点配置不匹配。")
	for key in FIELDS:
		if key.startswith("metric.") and row[key]:
			try:
				if not Decimal(row[key]).is_finite():
					raise InvalidOperation
			except InvalidOperation:
				raise HourlyError(f"小时报表数值格式不正确（{key}）。") from None
	sku = row["advertisedProduct.sku"]
	asin = row["advertisedProduct.id"]
	item = _resolve_item(site, sku, asin) if sku or asin else {}
	values = common_values(site, plan["id"], "小时核对" if plan["check"] else "小时同步", row)
	values.pop("source_updated_at")
	values.update(_metrics(row))
	values.update(
		unique_key=digest(site.profile_id, row["advertiserAccount.id"], row["campaign.country"], date,
			int(hour), _product(row), row["campaign.id"], row["adGroup.id"], row["ad.id"],
			sku, asin, row["advertisedProductMarketplace.value"]),
		report_date=date, report_hour=int(hour), report_timezone=row["timeZone.value"] or site.timezone,
		ad_product=_product(row), country_code=row["campaign.country"], currency_code=currency,
		global_account_id=row["advertiserAccount.id"], product_marketplace=row["advertisedProductMarketplace.value"],
		campaign_id=row["campaign.id"], campaign_name=row["campaign.name"],
		ad_group_id=row["adGroup.id"], ad_group_name=row["adGroup.name"], ad_id=row["ad.id"],
		seller_sku=sku, asin=asin, item_code=item.get("item_code"), item_name=item.get("item_name"),
		item_image=item.get("image"),
	)
	return values


def _save(sites, plan, parts):
	by_country = {tuple(plan["mapping"][site.name]): site for site in sites}
	counts = Counter()
	seen = set()
	for row in _rows(parts):
		if not all(row.get(key) for key in ("advertiserAccount.id", "campaign.country", "adProduct.value")):
			raise HourlyError("小时报表缺少全球账户、站点或广告类型。")
		site = by_country.get((row["advertiserAccount.id"], row["campaign.country"]))
		if not site or _product(row) not in _enabled_ad_products(site):
			# A global account can include marketplaces that are not enabled in ERPNext.
			continue
		values = _hour_values(site, row, plan)
		key = values["unique_key"]
		if key in seen:
			raise HourlyError("小时报表中出现重复的广告与时段，已停止本批写入。")
		seen.add(key)
		_upsert(HOURLY, key, values)
		counts[site.name] += 1
	return counts


def _new_plan(store, sites, now):
	# Amazon limits hour.value to 14 calendar dates inclusive. Include yesterday on
	# short refreshes so western time zones and late activity cross midnight safely.
	end = datetime.now(timezone.utc).date()
	check = any(not site.hourly_checked_at or get_datetime(site.hourly_checked_at).date() < now.date()
		for site in sites)
	return {
		"start": str(end - timedelta(days=13 if check else 1)), "end": str(end),
		"check": check, "mapping": _accounts(store, sites),
		"profiles": {site.name: site.profile_id for site in sites}, "started": time.time(),
	}


def _set(master, sites, plan, due, result, *, error=None, counts=None):
	updates = {"hourly_error": error}
	if counts is not None:
		updates["hourly_last_at"] = now_datetime()
		if plan["check"]:
			updates["hourly_checked_at"] = updates["hourly_last_at"]
	for site in sites:
		label = result if counts is None else f"{result} · {counts[site.name]} 行"
		frappe.db.set_value(SITE_DOCTYPE, site.name, dict(updates, hourly_result=label), update_modified=False)
	if counts is not None:
		result += f" · 共 {sum(counts.values())} 行"
	frappe.db.set_value(MASTER_DOCTYPE, master.name, dict(updates, hourly_result=result,
		hourly_next_at=due, hourly_plan=json.dumps(plan) if plan and counts is None else None),
		update_modified=False)


def _error_message(exc):
	if isinstance(exc, HourlyError):
		return str(exc)
	if isinstance(exc, AmazonAdvertisingAPIError) and exc.status_code:
		return f"亚马逊广告小时接口 HTTP {exc.status_code}"
	# Do not persist exception strings containing pre-signed URLs.
	return f"小时报表处理异常（{type(exc).__name__}）"


def _enabled_sites(name):
	return [frappe.get_doc(SITE_DOCTYPE, key) for key in frappe.get_all(SITE_DOCTYPE,
		filters={"enabled": 1, "master_configuration": name}, pluck="name", order_by="name")]


def run_hourly(master_name):
	lock = frappe.cache.lock("amazon-ads-hourly:" + master_name, timeout=930, blocking_timeout=1)
	if not lock.acquire():
		return
	try:
		master = frappe.get_doc(MASTER_DOCTYPE, master_name)
		now = now_datetime()
		if not master.enabled or not master.sync_hourly or (master.hourly_next_at and get_datetime(master.hourly_next_at) > now):
			return
		sites = _enabled_sites(master_name)
		if not sites:
			return
		plan = {}
		try:
			plan = json.loads(master.hourly_plan or "{}")
			_, _, store = load_context(sites[0].name)
			profiles = {site.name: site.profile_id for site in sites}
			stale_request = not plan.get("id") and plan.get("end") != str(datetime.now(timezone.utc).date())
			if plan.get("profiles") != profiles or stale_request:
				plan = _new_plan(store, sites, now)
			label = ("14 天逐小时核对" if plan["check"] else "小时同步") + f" · {plan['start']} 至 {plan['end']}"
			if not plan.get("id"):
				plan["id"] = _create(store, plan)
				plan["started"] = time.time()
				parts = None
			else:
				parts = _retrieve(store, plan)
			if parts is None:
				plan.pop("retries", None)
				_set(master, sites, plan, now_datetime() + timedelta(minutes=1), label + " · 等待生成")
			else:
				counts = _save(sites, plan, parts)
				# Batch rows and checkpoints commit together, including legitimate zero-row sites.
				next_hour = now_datetime().replace(minute=0, second=0, microsecond=0) + timedelta(hours=1)
				_set(master, sites, plan, next_hour, label + " · 完成", counts=counts)
		except Exception as exc:
			frappe.db.rollback()
			retries = plan.get("retries", 0) + 1
			retry = retries < 5 and not isinstance(exc, HourlyError) and getattr(exc, "status_code", None) not in (400, 401, 403)
			delay = max(getattr(exc, "retry_after", 0), min(240 * 2 ** min(retries - 1, 4), 3600) if retry else 3600)
			plan["retries"] = retries
			_set(master, sites, plan if retry else None, now_datetime() + timedelta(seconds=delay),
				"小时报表待重试" if retry else "小时报表失败，稍后重新申请", error=_error_message(exc))
		frappe.db.commit()
	finally:
		lock.release()


def schedule_hourly():
	now = now_datetime()
	for master in frappe.get_all(MASTER_DOCTYPE, filters={"enabled": 1, "sync_hourly": 1},
			fields=["name", "hourly_next_at"]):
		if not master.hourly_next_at or get_datetime(master.hourly_next_at) <= now:
			frappe.enqueue(run_hourly, queue="default", timeout=900, enqueue_after_commit=True,
				deduplicate=True, job_id="amazon-ads-hourly-" + digest(master.name)[:20], master_name=master.name)
