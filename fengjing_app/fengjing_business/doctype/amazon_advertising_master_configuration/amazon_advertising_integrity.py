"""Check Ads V1 daily coverage independently from the last successful scheduler run."""

import json
from collections import defaultdict
from datetime import date, datetime, timedelta
from decimal import Decimal
from zoneinfo import ZoneInfo

import frappe
from frappe.utils import cint, getdate, now_datetime

from . import amazon_advertising_daily as daily
from .amazon_advertising_storage import REPORT_DOCTYPES

LABELS = dict(campaign="广告活动", product="商品", targeting="定向", search_term="搜索词",
	placement="广告位置", purchased_product="实际购买商品")
MAX_ATTEMPTS = 3
MAX_TASKS = 6


def dates(left, right):
	for day in range((right - left).days + 1):
		yield left + timedelta(days=day)


def totals(site, keys, products, start, end):
	# Table names come only from the fixed collection schema. Compare integer cents.
	result = defaultdict(dict)
	if start > end or not products:
		return result
	for key in keys:
		amount = "0" if key == "purchased_product" else "ROUND(SUM(cost)*100)"
		for day, product, cost, orders in frappe.db.sql(f"""
			SELECT report_date, ad_product, {amount}, SUM(purchases)
			FROM `tab{REPORT_DOCTYPES[key]}`
			WHERE site_configuration=%s AND currency_code=%s AND ad_product IN %s
			AND report_date BETWEEN %s AND %s GROUP BY report_date, ad_product
			""", (site.name, site.currency_code, tuple(products), start, end)):
			result[(day, product)][key] = (int(cost or 0), int(orders or 0))
	return result


def issues(rows, keys, tracked, start, end):
	"""An absent day across a whole country is not evidence of a missed request."""
	missing, differences = defaultdict(set), {}
	spend_keys = set(keys) - {"purchased_product"}
	for (day, product), reports in rows.items():
		active = spend_keys.intersection(reports)
		if active:
			for key in spend_keys - active:
				missing[key].add(day)
			if ("purchased_product" in keys and "purchased_product" not in reports
					and any(reports[key][1] > 0 for key in active)):
				missing["purchased_product"].add(day)
			amounts = [reports[k][0] for k in active]
			if min(amounts) != max(amounts):
				differences[day] = differences.get(day, 0) + max(amounts) - min(amounts)
		elif reports.get("purchased_product", (0, 0))[1]:
			for key in spend_keys:
				missing[key].add(day)
	# Preserve previously observed dates even if all reports disappear together.
	seen = defaultdict(set)
	for (day, product), reports in rows.items():
		for key in reports:
			seen[key].add(day)
	for key in keys:
		known = {date.fromisoformat(v) for v in tracked.get(key, [])}
		missing[key].update(d for d in known if start <= d <= end and d not in seen[key])
		tracked[key] = sorted(str(d) for d in known | seen[key] if start <= d <= end)
	return missing, differences


def ranges(days, size):
	"""Group nearby dates, including inactive days, without requesting the full history."""
	left = last = None
	for day in sorted(days):
		if left and ((day - left).days >= size or (day - last).days > 7):
			yield left, last
			left = None
		left = left or day
		last = day
	if left:
		yield left, last


def token(key, day):
	return f"{key}:{day}"


def record_task(plan, task, failed=False):
	# Only track fully consumed files. Empty country slices are valid successes.
	if task.get("api") == "v1" and task["start"] <= task["end"]:
		plan.setdefault("file_results", []).append([task["key"], task["start"], task["end"], failed])


def state_for(site, products):
	state = json.loads(site.get("integrity_state") or "{}")
	scope = [site.master_configuration, site.profile_id, site.currency_code, sorted(products)]
	return state if state.get("scope") == scope else {"scope": scope}


def unresolved(state, plan, keys, start, end):
	# Remember failed API windows even when the other five reports returned zero rows.
	failed = set(state.get("failed", []))
	for key, left, right, error in plan.get("file_results", []):
		names = {token(key, day) for day in dates(getdate(left), getdate(right))}
		if error:
			failed.update(names)
		else:
			failed.difference_update(names)
	result = defaultdict(set)
	for name in failed:
		key, day = name.split(":")
		if key in keys and start <= getdate(day) <= end:
			result[key].add(getdate(day))
	state["failed"] = sorted(failed)
	return result


def summarize(days):
	ordered = sorted(days)
	return f"{len(days)} 天（{ordered[0]} 至 {ordered[-1]}）" if len(days) > 1 else str(ordered[0])


def build_tasks(needed, attempts, products, size):
	tasks = []
	for key, days in needed.items():
		retry = {d for d in days if attempts.get(token(key, d), 0) < MAX_ATTEMPTS}
		for left, right in ranges(retry, size):
			tasks.append(dict(kind="report", api="v1", key=key, products=products,
				start=str(left), end=str(right)))
	return sorted(tasks, key=lambda t: (t["start"], t["key"]))[:MAX_TASKS]


def audit(site, master, products, as_of, plan=None):
	"""Return persisted diagnostics and a bounded queue of only the missing V1 windows."""
	plan = plan or {}
	now = now_datetime()
	state = state_for(site, products)
	if plan.get("mode") == "history":
		state["other_error"] = plan.get("other_error")
	first = getdate(master.history_start_date)
	cutoff = daily._earliest(as_of)
	start = max(first, cutoff)
	local = datetime.now(ZoneInfo(site.timezone or "UTC")).date()
	end = min(local - timedelta(days=1), as_of, getdate(master.history_end_date) if master.history_end_date else as_of)
	keys = [k for k in LABELS if master.get(f"sync_{k}_daily") and products]
	expired = ""
	if first < cutoff and first <= end:
		expired = f"{first} 至 {min(end, cutoff - timedelta(days=1))} 已超出日报回溯范围，保留已有记录，不再请求。"
	data = totals(site, keys, products, start, end)
	missing, diffs = issues(data, keys, state.setdefault("seen", {}), start, end)
	failures = unresolved(state, plan, keys, start, end)
	needed, notes = {}, []
	for key in keys:
		if missing[key]:
			notes.append(f"{LABELS[key]}缺 {summarize(missing[key])}")
		if failures[key]:
			notes.append(f"{LABELS[key]}请求失败 {summarize(failures[key])}")
		needed[key] = missing[key] | failures[key]
		if key != "purchased_product":
			needed[key].update(diffs)
	if diffs:
		notes.append(f"花费不一致 {summarize(diffs)}，累计差额 {site.currency_code} {Decimal(sum(diffs.values())) / 100:.2f}")
		for day in sorted(diffs, reverse=True)[:3]:
			amounts = defaultdict(list)
			for (record_date, product), reports in data.items():
				if record_date != day:
					continue
				costs = {key: amount for key, (amount, _) in reports.items() if key != "purchased_product"}
				if len(set(costs.values())) > 1:
					for key, amount in costs.items():
						amounts[(product, amount)].append(LABELS[key])
			detail = "，".join(f"{'/'.join(labels)} {Decimal(amount) / 100:.2f}" for (_, amount), labels in amounts.items())
			notes.append(f"{day} {detail}")
	attempts = {token(k, d): state.get("attempts", {}).get(token(k, d), 0)
		for k, days in needed.items() for d in days}
	if plan.get("repair"):
		for name in plan["repair"]:
			if name in attempts:
				attempts[name] += 1
	state["attempts"] = attempts
	size = min(max(cint(master.history_segment_days), 1), daily.MAX_DAYS)
	tasks = build_tasks(needed, attempts, products, size)
	# Count only the days actually covered by this bounded pass.
	requested = [token(t["key"], d) for t in tasks for d in needed[t["key"]]
		if t["start"] <= str(d) <= t["end"] and attempts[token(t["key"], d)] < MAX_ATTEMPTS]
	paused = any(n >= MAX_ATTEMPTS for n in attempts.values())
	delay = timedelta(days=1)
	if tasks:
		status = "待补抓"
		count = min(attempts[name] for name in requested)
		delay = timedelta(hours=(0, 2, 12)[count])
		notes.append(f"下批 {len(tasks)} 项，单项最多自动补抓 {MAX_ATTEMPTS} 次")
	elif paused:
		status = "待人工核对"
	elif start > end or not keys:
		status = "无可核对日期" if keys else "未启用日报"
	elif not data:
		status = "暂无投放记录"
	else:
		status = "核对通过"
		notes.append(f"{start} 至 {end} · {len({d for d, _ in data})} 个有记录日期 · {len(keys)} 类日报")
	if paused:
		notes.append("部分日期已达重试上限，请核对原始报表")
	if not data and not notes and keys and start <= end:
		notes.append(f"{start} 至 {end} 没有可对比的投放数据")
	if plan.get("repair") and plan["errors"]:
		state["error"] = "补抓遇到错误，详见广告站点配置。"
	elif not attempts or plan.get("repair"):
		state.pop("error", None)
	if state.get("error"):
		notes.append(state["error"])
	if state.get("other_error"):
		notes.append(state["other_error"])
		if not tasks:
			status = "历史任务异常"
	values = dict(integrity_status=status, integrity_result="；".join(notes), integrity_expired=expired,
		integrity_checked_at=now, integrity_next_at=now + delay,
		integrity_state=json.dumps(state, ensure_ascii=False, separators=(",", ":")))
	return values, tasks, requested


def interrupted(site, plan, products):
	"""Keep failed windows across a later successful daily run, even if the worker aborted."""
	state = state_for(site, products)
	unresolved(state, plan, LABELS, date.min, date.max)
	if plan.get("other_error"):
		state["other_error"] = plan["other_error"]
	for name in plan.get("repair", []):
		attempts = state.setdefault("attempts", {})
		attempts[name] = attempts.get(name, 0) + 1
	result = plan["errors"][-1]
	values = dict(integrity_status="历史任务异常", integrity_result=result,
		integrity_state=json.dumps(state, ensure_ascii=False), integrity_next_at=now_datetime() + timedelta(hours=2))
	if plan["mode"] == "history":
		values["history_sync_result"] = result
	return values
