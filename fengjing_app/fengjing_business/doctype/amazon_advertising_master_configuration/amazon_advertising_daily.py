"""Unified Ads Reporting v1 daily reports; one country per ERPNext site configuration."""

from __future__ import annotations

import json
import re
import time
from datetime import datetime, timedelta, timezone
from decimal import Decimal, InvalidOperation

import frappe
from dateutil.relativedelta import relativedelta
from frappe.utils import cint, getdate

from . import amazon_advertising_reporting as reporting
from .amazon_advertising_reporting import ReportingError
from .amazon_advertising_storage import (
	REPORT_DOCTYPES,
	_metrics,
	_report_values,
	digest,
	raw_hash,
	row_json,
)

# Keep campaign totals independent of the product, placement and search dimensions.
BASE = "advertiserAccount.id campaign.country date.value adProduct.value campaign.id campaign.name budgetCurrency.value"
METRICS = "metric.impressions metric.clicks metric.totalCost metric.purchases metric.unitsSold metric.sales"
DIMENSIONS = {
	"campaign": "campaign.budgetAmount campaign.budgetType campaign.deliveryStatus",
	"product": "adGroup.id adGroup.name ad.id advertisedProduct.id advertisedProduct.sku advertisedProductMarketplace.value campaign.deliveryStatus",
	"targeting": "adGroup.id adGroup.name adGroupTarget.id adGroupTarget.targetType targeting.value targetingMatchType.value",
	"search_term": "adGroup.id adGroup.name adGroupTarget.id adGroupTarget.targetType targeting.value targetingMatchType.value searchTerm.value",
	"placement": "placementClassification.value campaign.budgetAmount campaign.budgetType campaign.deliveryStatus",
	"purchased_product": "adGroup.id adGroup.name advertisedProduct.id advertisedProduct.sku advertisedProductMarketplace.value convertedProduct.id convertedProductMarketplace.value convertedProduct.name convertedProduct.category",
}
MAX_DAYS = 120


def report_fields(key):
	metrics = "metric.purchases metric.unitsSold metric.sales" if key == "purchased_product" else METRICS
	return f"{BASE} {DIMENSIONS[key]} {metrics}".split()


def _earliest(as_of):
	return as_of - relativedelta(months=24) + timedelta(days=1)


def report_tasks(master, start, end, products, as_of):
	# Amazon accepts an inclusive 24 calendar months, up to 120 dates in a single file.
	first = max(start, _earliest(as_of))
	size = min(max(cint(master.history_segment_days), 1), MAX_DAYS)
	tasks = []
	last = min(end, as_of)
	while first <= last:
		left = max(first, last - timedelta(days=size - 1))
		for key in DIMENSIONS:
			if products and cint(master.get(f"sync_{key}_daily")):
				tasks.append({"kind": "report", "api": "v1", "key": key, "products": products,
					"start": str(left), "end": str(last)})
		last = left - timedelta(days=1)
	# Prioritize days about to expire if a configuration covers the full retention period.
	if first <= _earliest(as_of) + timedelta(days=1):
		tasks.sort(key=lambda task: task["start"])
	return tasks


def _shared_id(store, master, account, task):
	"""Coalesce requests for sibling profiles; never put tokens or download URLs in Redis."""
	fields = report_fields(task["key"])
	identity = digest(master.name, account, fields, task["start"], task["end"])
	key = frappe.cache.make_key("ads-v1-report:" + identity)
	slot = frappe.cache.make_key("ads-v1-active:" + master.name)
	lock = frappe.cache.lock("ads-v1-submit:" + master.name, timeout=120, blocking_timeout=1)
	if not lock.acquire():
		return None
	try:
		cached = frappe.cache.get(key)
		if cached:
			return json.loads(cached)
		# Reserve capacity for the independent hourly job. Expire the gate if a worker goes away.
		if frappe.cache.get(slot):
			return None
		rid = reporting.create_report(store, [account], fields, task["start"], task["end"])
		ref = {"report_id": rid, "submitted": time.time()}
		frappe.cache.set(key, json.dumps(ref), ex=5400)
		frappe.cache.set(slot, rid, ex=900)
		return ref
	finally:
		lock.release()


def _release(master, task, account, *, failed=False):
	slot = frappe.cache.make_key("ads-v1-active:" + master.name)
	lock = frappe.cache.lock("ads-v1-submit:" + master.name, timeout=120, blocking_timeout=1)
	if not lock.acquire():
		return
	try:
		if frappe.cache.get(slot) == task["report_id"].encode():
			frappe.cache.delete(slot)
		if failed:
			identity = digest(master.name, account, report_fields(task["key"]), task["start"], task["end"])
			key = frappe.cache.make_key("ads-v1-report:" + identity)
			if json.loads(frappe.cache.get(key) or "{}").get("report_id") == task["report_id"]:
				frappe.cache.delete(key)
	finally:
		lock.release()


def step(task, plan, site, master, store, mode):
	if not plan.get("report_account"):
		plan["report_account"] = reporting.accounts(store, [site])[site.name]
	account, country = plan["report_account"]
	if country != plan["country"]:
		raise ReportingError("广告站点与统一报表账户国家不一致。")
	if not task.get("report_id"):
		# A long-running history job may cross UTC midnight while queued.
		task["start"] = max(task["start"], str(_earliest(datetime.now(timezone.utc).date())))
		if task["start"] > task["end"]:
			return True
		ref = _shared_id(store, master, account, task)
		if ref:
			task.update(ref)
			frappe.db.set_value(site.doctype, site.name, "last_report_request_id", task["report_id"], update_modified=False)
		task["after"] = time.time() + (120 if ref else 180)
		return False
	try:
		parts = reporting.retrieve_report(store, task["report_id"], task["start"], task["end"], task["submitted"])
	except ReportingError:
		_release(master, task, account, failed=True)
		task["failed_reports"] = task.get("failed_reports", 0) + 1
		task["tries"] = max(task.get("tries", 0), task["failed_reports"] - 1)
		task.pop("report_id")
		task.pop("submitted")
		raise
	if parts is None:
		task["after"] = time.time() + 180
		return False
	_release(master, task, account)
	rows = reporting.report_rows(parts, report_fields(task["key"]))
	plan["rows"] += save_daily(site, task, rows, account, country, plan["id"], mode)
	plan["reports"] += 1
	return True


def _values(site, key, row, batch, mode):
	product = reporting.ad_product(row)
	if not row["campaign.id"] or not site.currency_code or row["budgetCurrency.value"] != site.currency_code:
		raise ReportingError("日报活动编号缺失或币种与站点配置不匹配。")
	for field, value in row.items():
		if field.startswith("metric.") and value:
			try:
				if not Decimal(value).is_finite():
					raise InvalidOperation
			except InvalidOperation:
				raise ReportingError(f"日报数值格式不正确（{field}）。") from None

	# Preserve the business keys of the v3 rows, including the original target and match type.
	normalized = dict(row, date=row["date.value"], campaignStatus=row.get("campaign.deliveryStatus"),
		campaignBudgetAmount=row.get("campaign.budgetAmount"), campaignBudgetType=row.get("campaign.budgetType"),
		adGroupId=row.get("adGroup.id"), adGroupName=row.get("adGroup.name"), adId=row.get("ad.id"),
		advertisedAsin=row.get("advertisedProduct.id"), advertisedSku=row.get("advertisedProduct.sku"),
		placementClassification=row.get("placementClassification.value") or "未指定位置",
		purchasedAsin=row.get("convertedProduct.id"), productName=row.get("convertedProduct.name"),
		productCategory=row.get("convertedProduct.category"), purchases=row["metric.purchases"],
		sales=row["metric.sales"], unitsSold=row["metric.unitsSold"])
	if product == "SPONSORED_PRODUCTS":
		normalized["purchases7d"] = row["metric.purchases"]
	if key in ("targeting", "search_term"):
		normalized.update(matchType=row["targetingMatchType.value"], targeting=row["targeting.value"],
			searchTerm=row.get("searchTerm.value"))
		if product == "SPONSORED_DISPLAY":
			normalized["targetingId"] = row["adGroupTarget.id"]
		else:
			normalized.update(keywordId=row["adGroupTarget.id"], keyword=row["targeting.value"])
	# V3 returned lower-case ASINs. Preserve their identity and keep the original V1 CSV in raw_json.
	if key == "search_term" and re.fullmatch(r"B0[A-Z0-9]{8}", normalized["searchTerm"] or ""):
		normalized["searchTerm"] = normalized["searchTerm"].lower()
	values = _report_values(site, key, normalized, batch, mode, product)
	values.update(raw_json=row_json(row), raw_json_hash=raw_hash(row))
	return values


def _combine_placement(site, first, row, batch, mode):
	"""Some unclassified placements split traffic and conversions into separate CSV rows."""
	previous = json.loads(first["raw_json"])
	parts = previous.get("_source_rows", [previous])
	metrics = METRICS.split()
	# Only coalesce exactly matching dimensions and disjoint nonzero measures.
	def dimensions(r):
		return {k: v for k, v in r.items() if k not in metrics and k != "_source_rows"}
	if dimensions(previous) != dimensions(row) or row in parts:
		raise ReportingError("广告位置日报维度冲突或重复，已停止本批写入。")
	combined = dict(previous)
	for key in metrics:
		old, new = Decimal(previous.get(key) or 0), Decimal(row.get(key) or 0)
		if old and new:
			raise ReportingError("同一广告位置出现重叠指标，已停止本批写入。")
		combined[key] = str(old + new)
	combined["_source_rows"] = sorted([*parts, row], key=row_json)
	return _values(site, "placement", combined, batch, mode)


def _records(site, task, rows, account, country, batch, mode):
	records = {}
	for row in rows:
		if row["advertiserAccount.id"] != account or not row["campaign.country"] or not row["adProduct.value"]:
			raise ReportingError("日报缺少站点、广告类型或全球账户与授权不符。")
		if row["campaign.country"] != country or reporting.ad_product(row) not in task["products"]:
			continue
		date = row["date.value"]
		if not (task["start"] <= date <= task["end"] and str(getdate(date)) == date):
			raise ReportingError("广告日报日期超出请求范围。")
		if task["key"] == "purchased_product" and not row["convertedProduct.id"]:
			if any(row[k] and Decimal(row[k]) for k in ("metric.purchases", "metric.unitsSold", "metric.sales")):
				raise ReportingError("购买商品日报缺少成交商品编号。")
			continue
		values = _values(site, task["key"], row, batch, mode)
		key = values["unique_key"]
		if key in records:
			if task["key"] != "placement":
				raise ReportingError("日报维度出现重复，已停止本批写入。")
			values = _combine_placement(site, records[key], row, batch, mode)
		records[key] = values
	return records


def save_daily(site, task, rows, account, country, batch, mode):
	"""Validate the full file before writing. The caller commits it together with its checkpoint."""
	records = _records(site, task, rows, account, country, batch, mode)
	if not records:
		return 0
	dt = REPORT_DOCTYPES[task["key"]]
	search = task["key"] == "search_term"
	fields = ["name", "unique_key", "raw_json_hash"]
	if search:
		fields.extend(["report_date", "campaign_id", "ad_product", "ad_group_id", "keyword_id",
			"match_type", "impressions", "clicks", "cost", "purchases", "units_sold", "sales"])
	existing = {r.unique_key: r for r in frappe.get_all(dt,
		filters={"site_configuration": site.name, "report_date": ["between", [task["start"], task["end"]]]},
		fields=fields)}
	new, changed, seen = [], {}, {}
	user = frappe.session.user
	for key, values in records.items():
		old = existing.get(key)
		if not old:
			now = values["fetched_at"]
			new.append(dict(values, name=frappe.generate_hash(length=12), owner=user, creation=now,
				modified=now, modified_by=user, docstatus=0, idx=0))
		elif old.raw_json_hash == values["raw_json_hash"]:
			seen[old.name] = {k: values[k] for k in ("sync_batch_id", "sync_type", "fetched_at")}
		else:
			changed[old.name] = values
	if search:
		# A revised search report can retract a term after click validation. Only reconcile
		# targets returned in this complete file. Keep the last raw row for audit and
		# invalidate its comparison hash so an identical row can be restored on reappearance.
		def target(r):
			return tuple(r[k] for k in ("report_date", "ad_product", "campaign_id", "ad_group_id", "keyword_id", "match_type"))
		covered = {target(r) for r in records.values() if r["keyword_id"]}
		retracted = {}
		for key in existing.keys() - records.keys():
			r = existing[key]
			if target(r) in covered and any(r[k] for k in ("impressions", "clicks", "cost", "purchases", "units_sold", "sales")):
				retracted[r.name] = dict(_metrics({}), raw_json_hash="", sync_batch_id=batch,
					sync_type=mode, fetched_at=frappe.utils.now_datetime())
		if retracted:
			frappe.db.bulk_update(dt, retracted)
	if new:
		fields = list(new[0])
		frappe.db.bulk_insert(dt, fields, ([r[k] for k in fields] for r in new), chunk_size=200)
	if changed:
		frappe.db.bulk_update(dt, changed, chunk_size=50)
	if seen:
		frappe.db.bulk_update(dt, seen, update_modified=False)
	return len(records)
