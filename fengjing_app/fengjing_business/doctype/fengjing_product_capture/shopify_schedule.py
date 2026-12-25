"""One daily Shopify publication per store. The capture row is the durable queue."""

import json
import secrets
import time
from datetime import datetime, timedelta
from uuid import uuid4

import frappe
from frappe.utils import get_datetime, now_datetime
from frappe.utils.background_jobs import is_job_enqueued
from frappe.utils.scheduler import get_scheduler_tick

from .fengjing_product_capture import DOCTYPE, push_active

DAY = timedelta(days=1)
LATE_LIMIT = timedelta(minutes=5)
MAX_LEAD = 245
RETRY_MINUTES = (10, 30, 60)


def after_failure(doc, store, domain, image_ids, location, message, now):
	"""Advance once per failed push. HTTP retries and video polling don't count."""
	retry = json.loads(doc.push_retry_state or "{}")
	count = retry.get("count", 0)
	if not retry:
		retry = {
			"store": store,
			"domain": domain,
			"image_ids": image_ids,
			"location": location,
			"scheduled_by": frappe.session.user,
			"modified": str(doc.modified),
		}
	if count >= len(RETRY_MINUTES):
		retry["failed_on"] = now.date().isoformat()
		return {
			"push_status": "失败",
			"push_scheduled_at": None,
			"push_message": f"自动重试 {count} 次后仍失败。{message}",
			"push_retry_state": json.dumps(retry),
		}
	retry["count"] = count + 1
	when = now.replace(microsecond=0) + timedelta(minutes=RETRY_MINUTES[count])
	return {
		"push_task": uuid4().hex,
		"push_status": "排队中",
		"push_scheduled_at": when,
		"push_schedule_domain": domain,
		"push_retry_state": json.dumps(retry),
		"push_message": f"等待第 {count + 1}/{len(RETRY_MINUTES)} 次自动重试。{message}",
	}


def lock_queue():
	# Cross-worker transaction mutex even when the queue has no rows yet.
	# Never hold it across a timer or a Shopify request.
	frappe.db.get_value("DocType", DOCTYPE, "name", for_update=True)


def _random_slot(day, now, *, missed=False):
	start = datetime.combine(day, datetime.min.time())
	end = start + DAY
	if day == now.date():
		# Recovery must not burst-publish overdue products on startup.
		start = now.replace(microsecond=0) + timedelta(seconds=300 if missed else 10)
		if start >= end:
			return _random_slot(day + DAY, now)
	seconds = int((end - start).total_seconds())
	return start + timedelta(seconds=secrets.randbelow(seconds))


def _slots(rows, now, occupied):
	"""Rows are already FIFO ordered. Preserve assigned times on unaffected days."""
	day = now.date() + DAY if occupied else now.date()
	for row in rows:
		old = get_datetime(row.push_scheduled_at) if row.push_scheduled_at else None
		missed = bool(old and (old.date() < now.date() or old < now - LATE_LIMIT))
		if old and old.date() == day and not missed:
			slot = old
		else:
			slot = _random_slot(day, now, missed=missed)
		yield row, slot
		day = slot.date() + DAY


def _store_rows(domain, now):
	# Locking reads also see assignments committed while this transaction waited.
	t = frappe.qb.DocType(DOCTYPE)
	midnight = now.replace(hour=0, minute=0, second=0, microsecond=0)
	rows = (
		frappe.qb.from_(t)
		.select(
			t.name,
			t.push_task,
			t.push_status,
			t.push_requested_at,
			t.push_completed_at,
			t.push_scheduled_at,
			t.push_schedule_domain,
			t.push_retry_state,
			t.shopify_state,
		)
		.where(
			(
				(t.push_schedule_domain == domain)
				& (
					t.push_status.isin(["排队中", "推送中"])
					| (t.push_completed_at >= midnight)
					| ((t.push_status == "失败") & t.push_retry_state.isnotnull())
				)
			)
			| (
				t.push_schedule_domain.isnull()
				& (t.push_status == "成功")
				& (t.push_requested_at >= midnight)
			)
		)
		.orderby(t.push_scheduled_at)
		.orderby(t.name)
		.for_update()
		.run(as_dict=True)
	)
	waiting = []
	retries = []
	occupied = False
	for row in rows:
		if not row.push_schedule_domain:
			# Legacy pushes only recorded the request time.
			if any(link.get("domain") == domain for link in json.loads(row.shopify_state or "{}").values()):
				occupied = True
			continue
		if row.push_completed_at and get_datetime(row.push_completed_at) >= midnight:
			occupied = True
		if row.push_status == "排队中" and row.push_scheduled_at:
			if row.push_retry_state:
				retries.append(row)
				occupied = True
			else:
				waiting.append(row)
		elif row.push_status == "失败" and row.push_retry_state:
			if json.loads(row.push_retry_state).get("failed_on") == now.date().isoformat():
				occupied = True
		elif push_active(row):
			occupied = True
	return waiting, retries, occupied


def _reflow(domain, now, append=None):
	rows, retries, occupied = _store_rows(domain, now)
	# Preserve retry deadlines across daily queue changes and reserve the current day.
	for retry in retries:
		target = get_datetime(retry.push_scheduled_at)
		if target.date() < now.date() or target < now - LATE_LIMIT:
			retry.push_scheduled_at = _random_slot(now.date(), now, missed=True)
			frappe.db.set_value(
				DOCTYPE, retry.name, "push_scheduled_at", retry.push_scheduled_at, update_modified=False
			)
	retries.sort(key=lambda row: row.push_scheduled_at)
	if append:
		rows.append(append)
	for row, slot in _slots(rows, now, occupied):
		if row.push_scheduled_at != slot:
			frappe.db.set_value(DOCTYPE, row.name, "push_scheduled_at", slot, update_modified=False)
			row.push_scheduled_at = slot
	return retries + rows


def _wake(head, now):
	# RQ's delayed-job scheduler is disabled in this bench. Only the next slot may
	# use a short, bounded timer; future days never occupy Redis jobs or workers.
	from .shopify_push import VIDEO_PUSH_TIMEOUT

	lead = min(get_scheduler_tick() + 5, MAX_LEAD)
	if get_datetime(head.push_scheduled_at) > now + timedelta(seconds=lead):
		return
	job_id = f"product-capture-{head.push_task}"
	if not is_job_enqueued(job_id):
		frappe.enqueue(
			run_scheduled,
			queue="long",
			timeout=VIDEO_PUSH_TIMEOUT + lead + 30,
			job_id=job_id,
			deduplicate=True,
			enqueue_after_commit=True,
			name=head.name,
			task=head.push_task,
			slot=str(head.push_scheduled_at),
		)


def schedule(doc, store, state):
	now = now_datetime()
	pending = state[store]["pending_publish"]
	pending["scheduled_by"] = frappe.session.user
	domain = pending["domain"]
	item = frappe._dict(name=doc.name, push_task=uuid4().hex, push_scheduled_at=None)
	rows = _reflow(domain, now, append=item)
	frappe.db.set_value(
		DOCTYPE,
		doc.name,
		{
			"push_task": item.push_task,
			"push_status": "排队中",
			"push_schedule_domain": domain,
			"push_requested_at": now,
			"push_message": None,
			"push_video_resume": None,
			"push_retry_state": None,
			"shopify_state": json.dumps(state),
		},
		update_modified=False,
	)
	_wake(rows[0], now)
	return {"status": "排队中", "scheduled_at": str(item.push_scheduled_at)}


def dispatch_due():
	domains = frappe.get_all(
		DOCTYPE,
		filters={
			"push_status": "排队中",
			"push_scheduled_at": ["is", "set"],
		},
		pluck="push_schedule_domain",
		distinct=True,
		order_by="push_schedule_domain asc",
	)
	for domain in domains:
		if not domain:
			continue
		lock_queue()
		now = now_datetime()
		rows = _reflow(domain, now)
		if rows:
			_wake(rows[0], now)
		frappe.db.commit()


def _pending(doc):
	if doc.push_retry_state:
		retry = json.loads(doc.push_retry_state)
		return retry["store"], retry
	for store, link in json.loads(doc.shopify_state or "{}").items():
		pending = link.get("pending_publish")
		if pending and pending.get("domain") == doc.push_schedule_domain and pending.get("scheduled_by"):
			return store, pending
	frappe.throw("排队商品缺少原店铺的发布信息。")


def run_scheduled(name, task, slot):
	from .shopify_push import run_push

	target = get_datetime(slot)
	seconds = (target - now_datetime()).total_seconds()
	# Release the long worker promptly when a manual push supersedes this timer.
	while seconds > 0:
		if seconds > MAX_LEAD + 1:
			return
		current = frappe.db.get_value(DOCTYPE, name, ["push_task", "push_scheduled_at"])
		frappe.db.rollback()
		if not current or current[0] != task or current[1] != target:
			return
		time.sleep(min(5, seconds))
		seconds = (target - now_datetime()).total_seconds()
	lock_queue()
	now = now_datetime()
	doc = frappe.get_doc(DOCTYPE, name, for_update=True)
	if doc.push_task != task or doc.push_status != "排队中" or doc.push_scheduled_at != target:
		return
	rows = _reflow(doc.push_schedule_domain, now)
	if not rows or rows[0].name != name or rows[0].push_scheduled_at != target or target > now:
		return
	store, pending = _pending(doc)
	user = pending["scheduled_by"]
	if not frappe.db.get_value("User", user, "enabled"):
		frappe.db.set_value(
			DOCTYPE,
			name,
			{
				"push_status": "失败",
				"push_message": "提交排队的账号已停用。请检查后手动重试。",
				"push_scheduled_at": None,
			},
			update_modified=False,
		)
		return
	frappe.set_user(user)
	run_push(name, task, store, pending["domain"], pending["image_ids"], pending["location"], scheduled=True)


@frappe.whitelist(methods=["POST"])
def push_now(name):
	from .shopify_push import _domain, _enqueue_push, _store

	lock_queue()
	doc = frappe.get_doc(DOCTYPE, name, for_update=True)
	doc.check_permission("write")
	if (
		doc.workbench_draft
		or doc.push_retry_state
		or doc.push_status != "排队中"
		or not doc.push_scheduled_at
	):
		frappe.throw("该商品已开始推送或不在每日队列中。请刷新。")
	store, pending = _pending(doc)
	shop = _store(store)
	if _domain(shop.shop_domain) != pending["domain"]:
		frappe.throw("Shopify 店铺配置已更改。不能立即推送。")
	# Replacing the task ID invalidates a timer already waiting in a worker.
	result = _enqueue_push(
		doc, shop, store, pending["image_ids"], pending["location"], json.loads(doc.shopify_state)
	)
	_reflow(pending["domain"], now_datetime())
	return result
