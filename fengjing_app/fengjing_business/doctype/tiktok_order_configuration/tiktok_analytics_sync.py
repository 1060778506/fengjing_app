from datetime import date, timedelta

import frappe

from .tiktok_api import TikTokAPIError
from .tiktok_storage import amount, save_record, source_id


INVALID_DATE_RANGE = 28001022
PERFORMANCE_DOCTYPE = "TikTok Shop Performance Record"
PENDING_RETRY_LIMIT = 7


def _request_performance(client, start, end):
	return client.request("GET", "/analytics/202609/shop/performance", query={
		"start_date_ge": start.isoformat(),
		"end_date_lt": end.isoformat(),
		"granularity": "1D",
		"currency": "LOCAL",
	})


def find_earliest_performance_date(client, rejected_start, today):
	def accepts(day):
		try:
			_request_performance(client, day, day + timedelta(days=1))
		except TikTokAPIError as error:
			if error.code != INVALID_DATE_RANGE:
				raise
			return False
		return True

	if accepts(rejected_start):
		return None
	# Search between a rejected day and a recent accepted day. Use completed shop dates only.
	for days_ago in (1, 2, 3, 7):
		recent = today - timedelta(days=days_ago)
		if recent > rejected_start and accepts(recent):
			break
	else:
		return None

	earliest = recent
	while (earliest - rejected_start).days > 1:
		middle = rejected_start + (earliest - rejected_start) // 2
		if accepts(middle):
			earliest = middle
		else:
			rejected_start = middle
	return earliest


def _performance_rows(client, start, end, counts):
	data = _request_performance(client, start, end)
	counts["pages"] += 1
	performance = data.get("performance")
	intervals = performance.get("intervals") if isinstance(performance, dict) else None
	if not isinstance(intervals, list):
		raise TikTokAPIError("TikTok 店铺表现缺少每日明细。")
	rows = {}
	for row in intervals:
		day = date.fromisoformat(source_id(row, "start_date"))
		if start <= day < end:
			rows[day] = row
	return rows


def _save_performance_day(client, day, row, counts):
	sales = row.get("sales") or {}
	total, currency = amount(sales.get("gmv"))
	counts[save_record(PERFORMANCE_DOCTYPE, client.store.name, day.isoformat(), row, {
		"report_date": day,
		"amount": total,
		"currency": currency,
		"order_count": sales.get("orders_count", sales.get("orders", sales.get("order_count"))),
	})] += 1


def missing_performance_dates(store, days):
	if not days:
		return []
	iso_days = [day.isoformat() for day in days]
	existing = frappe.get_all(
		PERFORMANCE_DOCTYPE, filters={"tiktok_store": store, "report_date": ["in", iso_days]},
		pluck="report_date",
	)
	known = {str(day) for day in existing}
	return [day for day in days if day.isoformat() not in known]


def retry_performance_dates(client, days, counts):
	pending = []
	for day in days:
		try:
			rows = _performance_rows(client, day, day + timedelta(days=1), counts)
		except TikTokAPIError as error:
			# Preserve days the platform does not currently accept for the next check.
			if error.code != INVALID_DATE_RANGE:
				raise
			rows = {}
		if day in rows:
			_save_performance_day(client, day, rows[day], counts)
		else:
			pending.append(day)
	return pending


def sync_shop_performance(client, window, counts):
	start, end = window.start_date, window.end_date
	rows = _performance_rows(client, start, end, counts)
	days = {start + timedelta(days=i) for i in range((end - start).days)}
	for day, row in rows.items():
		_save_performance_day(client, day, row, counts)
	missing = missing_performance_dates(client.store.name, sorted(days - rows.keys()))
	# A one-day window already is the fallback request.
	pending = retry_performance_dates(client, missing, counts) if len(days) > 1 else missing
	return days, pending
