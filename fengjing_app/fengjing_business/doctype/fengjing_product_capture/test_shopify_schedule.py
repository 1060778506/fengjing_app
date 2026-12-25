"""Exercise the Shopify queue without contacting Shopify or adding any RQ jobs."""

import json
import unittest
from datetime import datetime, timedelta
from unittest.mock import patch
from uuid import uuid4

import frappe

from . import fengjing_product_capture as capture
from . import shopify_push as push
from . import shopify_schedule as schedule


class TestShopifySchedule(unittest.TestCase):
	def test_rollover(self):
		now = datetime(2026, 12, 31, 23, 59, 58)
		rows = [frappe._dict(push_scheduled_at=None) for _ in range(3)]
		with patch.object(schedule.secrets, "randbelow", return_value=0):
			slots = [slot for _, slot in schedule._slots(rows, now, False)]
		self.assertEqual(slots, [datetime(2027, 1, day) for day in (1, 2, 3)])

	def test_early_operator(self):
		when = datetime(2026, 12, 25, 12)
		with (
			patch.object(schedule, "now_datetime", return_value=when),
			patch.object(frappe.db, "get_value", return_value=("changed", when)),
			patch.object(frappe.db, "rollback"),
			patch.object(schedule.time, "sleep") as sleep,
			patch.object(push, "run_push") as start,
		):
			schedule.run_scheduled("test", "previous", str(when + timedelta(seconds=120)))
			sleep.assert_not_called()
			start.assert_not_called()

	def test_daily_publication(self):
		self.addCleanup(frappe.db.rollback)
		domain = uuid4().hex + ".myshopify.com"
		shop = frappe._dict(shop_domain=domain)
		self.now = datetime(2026, 12, 24, 9)
		with (
			patch.object(frappe.db, "commit"),
			patch.object(frappe, "enqueue") as enqueue,
			patch.object(push, "_store", return_value=shop),
			patch.object(push, "require_idle_workbench_for_shopify"),
			patch.object(schedule, "now_datetime", side_effect=lambda: self.now),
			patch.object(capture, "now_datetime", side_effect=lambda: self.now),
			patch.object(push, "now_datetime", side_effect=lambda: self.now),
			patch.object(push, "ShopifyClient") as client,
			patch.object(push, "_push_manual", side_effect=self._publish) as publish,
			patch.object(push.requests.Session, "request", side_effect=AssertionError("no network")),
		):
			client.return_value.sales_channels.return_value = ["a", "b"]
			first, second, third, last = [self._queue() for _ in range(4)]
			original = self._times(first, second, third, last)
			self.assertEqual(
				[t.date() for t in original], [self.now.date() + timedelta(days=i) for i in range(4)]
			)
			self.assertGreater(original[0], self.now)
			self.assertEqual(capture.shopify_push_label(self._doc(last)), "排队中")
			publish.assert_not_called()
			self.now = original[0]
			first_task = self._doc(first).push_task
			with patch.object(frappe, "get_all", return_value=[domain]):
				schedule.dispatch_due()
			self.assertTrue(any(c.kwargs.get("task") == first_task for c in enqueue.call_args_list))
			for _ in range(2):
				schedule.run_scheduled(first, first_task, str(original[0]))
			self.assertEqual(self._doc(first).push_completed_at, self.now)
			self.assertEqual(publish.call_count, 1)
			self.assertEqual(client.return_value.publish_to_channels.call_count, 1)
			self.assertEqual(self._times(second, third, last), original[1:])

			# An outage skips the second day. Do not publish the overdue item on startup.
			self.now = datetime(2026, 12, 26, 10)
			with patch.object(frappe, "get_all", return_value=[domain]):
				schedule.dispatch_due()
			recovered = self._times(second, third, last)
			self.assertGreaterEqual(recovered[0], self.now + timedelta(minutes=5))
			self.assertEqual([t.day for t in recovered], [26, 27, 28])
			self.assertEqual(publish.call_count, 1)

			old_task = self._doc(third).push_task
			schedule.push_now(third)
			new_task = self._doc(third).push_task
			self.assertNotEqual(new_task, old_task)
			self.assertIsNone(self._doc(third).push_scheduled_at)
			self.assertEqual([t.day for t in self._times(second, last)], [27, 28])
			push.run_push(third, new_task, "test", domain, [], "gid://shopify/Location/888")
			self.assertEqual(publish.call_count, 2)
			self.assertEqual(self._doc(self._queue()).push_scheduled_at.day, 29)
			self.now = recovered[1]
			schedule.run_scheduled(third, old_task, str(recovered[1]))
			self.assertEqual(publish.call_count, 2)

	def _doc(self, name):
		return frappe.get_doc(capture.DOCTYPE, name)

	def _times(self, *names):
		return [self._doc(name).push_scheduled_at for name in names]

	def _queue(self, publish_all=1):
		name = "fj-test-" + uuid4().hex
		doc = frappe.get_doc(
			doctype=capture.DOCTYPE,
			name=name,
			identity_key=name,
			source_title="TEST",
			publish_title="TEST",
			publish_price="10",
			platform="manual",
			sku_rows=json.dumps([{"name": "test", "id": uuid4().hex, "quantity": "3", "price": "10"}]),
			workbench_draft=0,
		)
		doc.db_insert()
		push.queue_push(name, "test", [], self._doc(name).modified, "gid://shopify/Location/888", publish_all)
		return name

	@staticmethod
	def _publish(client, doc, rows, image_ids, attached, state, store, *args):
		state.setdefault(store, {})["product_id"] = "gid://shopify/Product/1"

	def test_retry_exhaustion_and_manual_retry(self):
		self.addCleanup(frappe.db.rollback)
		domain = uuid4().hex + ".myshopify.com"
		self.now = datetime(2026, 12, 24, 10)
		with (
			patch.object(frappe.db, "commit"),
			patch.object(frappe, "enqueue") as enqueue,
			patch.object(push, "_store", return_value=frappe._dict(shop_domain=domain)),
			patch.object(push, "require_idle_workbench_for_shopify"),
			patch.object(schedule, "now_datetime", side_effect=lambda: self.now),
			patch.object(capture, "now_datetime", side_effect=lambda: self.now),
			patch.object(push, "now_datetime", side_effect=lambda: self.now),
			patch.object(schedule.secrets, "randbelow", return_value=10),
			patch.object(push, "ShopifyClient") as client,
			patch.object(push, "_push_manual", side_effect=self._publish) as upload,
			patch.object(push.requests.Session, "request", side_effect=AssertionError("no network")),
		):
			client.return_value.sales_channels.return_value = ["web"]
			publish = client.return_value.publish_to_channels
			publish.side_effect = push.ShopifyPushError("test failure")
			first, second = self._queue(), self._queue()
			for attempt, delay in enumerate([10, 30, 60, None], 1):
				row = self._doc(first)
				self.now = row.push_scheduled_at
				schedule.run_scheduled(first, row.push_task, str(self.now))
				schedule.run_scheduled(first, row.push_task, str(self.now))
				self.assertEqual(publish.call_count, attempt)
				self.assertEqual(upload.call_count, 1)
				current = self._doc(first)
				self.assertEqual(self._doc(second).push_scheduled_at.day, 25)
				if delay:
					self.assertEqual(capture.shopify_push_label(current), "等待重试")
					self.assertEqual(capture.push_times(current)["push_retry_count"], attempt)
					self.assertNotEqual(row.push_task, current.push_task)
					self.assertEqual(current.push_scheduled_at, self.now + timedelta(minutes=delay))
					self.assertEqual(schedule._reflow(domain, self.now)[0].name, first)
				else:
					self.assertEqual(capture.shopify_push_label(current), "推送失败")
					self.assertIsNone(current.push_scheduled_at)
					self.assertEqual(capture.push_times(current)["push_retry_store"], "test")
					self.assertEqual([r.name for r in schedule._reflow(domain, self.now)], [second])
					self.assertEqual(self._doc(second).push_scheduled_at.day, 25)
			publish.side_effect = None
			push.retry_shopify_publication(first, "test")
			self.assertIsNone(self._doc(first).push_retry_state)
			push.run_push(
				first, enqueue.call_args.kwargs["task"], "test", domain, [], "gid://shopify/Location/888"
			)
			self.assertEqual(self._doc(first).push_status, "成功")
			self.assertEqual(upload.call_count, 1)

	def test_midnight_draft_retry(self):
		self.addCleanup(frappe.db.rollback)
		domain = uuid4().hex + ".myshopify.com"
		self.now = datetime(2026, 12, 24, 23, 56)
		with (
			patch.object(frappe.db, "commit"),
			patch.object(frappe, "enqueue"),
			patch.object(push, "_store", return_value=frappe._dict(shop_domain=domain)),
			patch.object(push, "require_idle_workbench_for_shopify"),
			patch.object(schedule, "now_datetime", side_effect=lambda: self.now),
			patch.object(capture, "now_datetime", side_effect=lambda: self.now),
			patch.object(push, "now_datetime", side_effect=lambda: self.now),
			patch.object(schedule.secrets, "randbelow", return_value=30),
			patch.object(push, "ShopifyClient") as client,
			patch.object(push, "_push_manual", side_effect=push.ShopifyPushError("test failure")) as upload,
			patch.object(push.requests.Session, "request", side_effect=AssertionError("no network")),
		):
			first, second = self._queue(publish_all=0), self._queue()
			push.run_push(first, self._doc(first).push_task, "test", domain, [], "gid://shopify/Location/888")
			failed = self._doc(first)
			self.assertEqual(failed.push_scheduled_at, datetime(2026, 12, 25, 0, 6))
			self.now = failed.push_scheduled_at
			upload.side_effect = self._publish
			schedule.run_scheduled(first, failed.push_task, str(self.now))
			self.assertEqual(self._doc(first).push_status, "成功")
			self.assertIsNone(self._doc(first).push_retry_state)
			client.return_value.publish_to_channels.assert_not_called()
			self.assertEqual(self._doc(second).push_scheduled_at.day, 26)
