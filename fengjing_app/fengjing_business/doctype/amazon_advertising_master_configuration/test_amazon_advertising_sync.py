"""Offline checks for ad history, reconciliation, and deferred report processing."""

from datetime import date, datetime, timedelta
from unittest import TestCase
from unittest.mock import patch

import frappe

from . import amazon_advertising_sync as sync
from .amazon_advertising_storage import REPORT_DOCTYPES, _report_values


class TestAdvertisingSync(TestCase):
	def setUp(self):
		self.site = frappe._dict(
			name="demo", profile_id="test", currency_code="USD", sponsored_products_enabled=1,
			sponsored_brands_enabled=1, sponsored_display_enabled=1,
		)
		self.master = frappe._dict(
			name="demo", history_start_date="2025-04-01", history_segment_days=30,
			sync_structure=1, sync_invoices=1, sync_billing_details=1, sync_interval_hours=24,
			routine_lookback_days=7, **{d["flag"]: 1 for d in sync.REPORT_DEFINITIONS},
		)
		for days, interval in zip(sync.RECHECK_DAYS, (1, 7, 14, 30, 30)):
			self.master[f"recheck_{days}_interval_days"] = interval

	@patch.object(sync, "_as_of", return_value=date(2026, 12, 14))
	def test_history_inclusive_limits_and_switches(self, _today):
		plan = sync._make_plan(self.site, self.master, "history")
		for key in sync.daily.DIMENSIONS:
			tasks = [t for t in plan["tasks"] if t.get("key") == key]
			first = date(2025, 4, 1)
			self.assertEqual(tasks[0]["end"], "2026-12-14")
			for task in reversed(tasks):
				self.assertEqual(task["api"], "v1")
				self.assertEqual(len(task["products"]), 3)
				self.assertEqual(task["start"], str(first))
				self.assertLess((date.fromisoformat(task["end"]) - first).days, 30)
				first = date.fromisoformat(task["end"]) + timedelta(days=1)
		self.master.sync_search_term_daily = 0
		keys = {t.get("key") for t in sync._make_plan(self.site, self.master, "history")["tasks"]}
		self.assertIn("targeting", keys)
		self.assertNotIn("search_term", keys)

	def test_recheck_intervals(self):
		now = datetime(2026, 12, 14, 9)
		self.assertEqual(sync._due_windows(self.site, self.master, now), [7, 14, 30, 60, 90])
		for days in sync.RECHECK_DAYS:
			self.site[f"recheck_{days}_last_at"] = now
		self.assertEqual(sync._due_windows(self.site, self.master, now + timedelta(days=1)), [7])
		self.assertEqual(sync._due_windows(self.site, self.master, now + timedelta(days=7)), [7, 14])
		self.master.recheck_7_interval_days = 0
		self.assertEqual(sync._due_windows(self.site, self.master, now + timedelta(days=14)), [14, 30])

	@patch.object(sync, "check_v3_report", return_value=None)
	@patch.object(sync, "create_v3_report")
	def test_pending_report_reuses_request(self, create, check):
		task = dict(kind="report", report_id="existing", submitted=sync.time.time())
		done = sync._step(task, {"mode": "history"}, self.site, self.master, None)
		self.assertFalse(done)
		self.assertGreater(task["after"], sync.time.time())
		create.assert_not_called()
		check.assert_called_once()

	@patch.object(sync, "frappe")
	def test_throttle_respects_retry_after(self, _frappe):
		task = {"kind": "report"}
		plan = {"tasks": [task], "errors": []}
		error = sync.AmazonAdvertisingAPIError("throttled", status_code=429, retry_after=300)
		sync._record_error(task, plan, error, self.master)
		self.assertEqual(plan["errors"], [])
		self.assertGreater(task["after"] - sync.time.time(), 295)
		self.assertEqual(_frappe.cache.set.call_args.kwargs["ex"], 300)

	@patch.object(sync, "frappe")
	def test_duplicate_report_uses_prior_id(self, _frappe):
		rid = "12345678-aaaa-bbbb-cccc-123456789012"
		task = dict(kind="report", product="SPONSORED_PRODUCTS", key="campaign",
			start="2026-12-01", end="2026-12-07")
		exc = sync.AmazonAdvertisingAPIError("duplicate", status_code=425, response_text=rid)
		with patch.object(sync, "create_v3_report", side_effect=exc):
			self.assertFalse(sync._step(task, {"mode": "history"}, self.site, self.master, None))
		self.assertEqual(task["report_id"], rid)

	def test_same_search_term_different_targets(self):
		self.assertNotEqual(REPORT_DOCTYPES["targeting"], REPORT_DOCTYPES["search_term"])
		row = dict(date="2026-12-01", campaignId="c", adGroupId="g", searchTerm="planter")
		def key(keyword):
			values = _report_values(self.site, "search_term", dict(row, keywordId=keyword),
				"test", "近期核对", "SPONSORED_PRODUCTS")
			return values["unique_key"]
		self.assertEqual(key("1"), key("1"))
		self.assertNotEqual(key("1"), key("2"))

	@patch.object(sync, "_as_of", return_value=date(2026, 12, 15))
	def test_v1_limit_and_routine(self, _as_of):
		self.master.history_start_date = "2020-01-01"
		self.master.history_segment_days = 180
		def dates(mode, days=None):
			return [(t["start"], t["end"]) for t in sync._make_plan(self.site, self.master, mode, days)["tasks"]
				if t.get("key") == "campaign"]
		self.assertEqual(dates("history")[-1], ("2026-08-18", "2026-12-15"))
		self.assertEqual(dates("history")[0][0], "2024-12-16")
		self.assertEqual(dates("latest"), [("2026-12-09", "2026-12-15")])
		self.assertEqual(dates("recheck", 90), [("2026-09-17", "2026-12-15")])

	def test_v1_daily_identity_and_validation(self):
		task = dict(key="campaign", start="2026-12-01", end="2026-12-07", products=["SPONSORED_PRODUCTS"])
		row = {"advertiserAccount.id": "test", "campaign.country": "US", "campaign.id": "123",
			"date.value": "2026-12-01", "adProduct.value": "Sponsored Products", "budgetCurrency.value": "USD",
			"metric.purchases": "3", "metric.unitsSold": "4", "metric.sales": "38.01", "metric.totalCost": "2.55"}
		def parse(rows):
			return sync.daily._records(self.site, task, rows, "test", "US", "batch", "历史同步")
		old = _report_values(self.site, "campaign", dict(date="2026-12-01", campaignId=123),
			"old", "历史同步", "SPONSORED_PRODUCTS")
		current = parse([row, {**row, "campaign.country": "CA"}])
		self.assertEqual(list(current), [old["unique_key"]])
		self.assertEqual(current[old["unique_key"]]["cost"], 2.55)
		self.assertEqual(current[old["unique_key"]]["purchases_7d"], 3)
		for change in ({"date.value": "2026-12-08"}, {"metric.sales": "NaN"},
				{"advertiserAccount.id": "other"}, {"budgetCurrency.value": "EUR"}, {}):
			with self.assertRaises(sync.daily.ReportingError):
				parse([row, {**row, **change}])

	def test_v1_search_asin_and_original_response(self):
		row = {"campaign.id": "123", "date.value": "2026-12-01", "adProduct.value": "Sponsored Products",
			"budgetCurrency.value": "USD", "adGroup.id": "45", "adGroupTarget.id": "678",
			"targetingMatchType.value": "TARGETING_EXPRESSION_PREDEFINED", "targeting.value": "substitutes",
			"searchTerm.value": "B0DTGPL5JM", "metric.purchases": "0", "metric.unitsSold": "0", "metric.sales": "0"}
		old = _report_values(self.site, "search_term", dict(date="2026-12-01", campaignId=123, adGroupId=45,
			keywordId=678, searchTerm="b0dtgpl5jm", matchType="TARGETING_EXPRESSION_PREDEFINED"),
			"old", "日常同步", "SPONSORED_PRODUCTS")
		new = sync.daily._values(self.site, "search_term", row, "batch", "近期核对")
		self.assertEqual(old["unique_key"], new["unique_key"])
		self.assertEqual(sync.json.loads(new["raw_json"]), row)

	@patch.object(sync.daily, "frappe")
	def test_reuse_v1_report_across_countries(self, frappe_mock):
		cache = {}
		redis = frappe_mock.cache
		redis.make_key.side_effect = lambda key: key
		redis.get.side_effect = cache.get
		redis.set.side_effect = lambda key, value, ex: cache.update({key: value.encode()})
		redis.delete.side_effect = cache.pop
		task = dict(key="campaign", start="2026-08-18", end="2026-12-15")
		def submit(key):
			return sync.daily._shared_id(None, self.master, "account", dict(task, key=key))
		with patch.object(sync.daily.reporting, "create_report", side_effect=["first", "second"]) as create:
			ref = submit("campaign")
			self.assertEqual(ref["report_id"], "first")
			self.assertEqual(submit("campaign"), ref)
			self.assertIsNone(submit("product"))
			create.assert_called_once()
			sync.daily._release(self.master, dict(task, **ref), "account")
			self.assertEqual(submit("product")["report_id"], "second")
			self.assertEqual(submit("campaign"), ref)

	def test_v1_retry_does_not_loop_on_failed_files(self):
		task = dict(kind="report", api="v1", key="campaign", start="2026-08-18", end="2026-12-15")
		plan = dict(mode="history", report_account=["account", "US"], country="US", tasks=[task], errors=[])
		error = sync.daily.ReportingError("报表失败")
		with patch.object(sync.daily, "_release"), patch.object(sync.daily.reporting, "retrieve_report", side_effect=error):
			for _ in range(4):
				task.update(report_id="bad", submitted=0)
				task.pop("tries", None)
				with self.assertRaises(sync.daily.ReportingError):
					sync._step(task, plan, self.site, self.master, None)
				self.assertNotIn("report_id", task)
				sync._record_error(task, plan, error, self.master)
		self.assertEqual(len(plan["errors"]), 1)
		self.assertFalse(plan["tasks"])

	def test_v1_reconcile_only_terms_in_returned_target(self):
		row = {"campaign.id": "123", "date.value": "2026-12-01", "adProduct.value": "Sponsored Products",
			"budgetCurrency.value": "USD", "adGroup.id": "45", "adGroupTarget.id": "678",
			"targetingMatchType.value": "EXACT", "targeting.value": "planter", "searchTerm.value": "planter",
			"metric.purchases": "0", "metric.unitsSold": "0", "metric.sales": "0", "metric.totalCost": "1.10",
			"campaign.country": "US", "advertiserAccount.id": "account"}
		task = dict(key="search_term", products=["SPONSORED_PRODUCTS"], start="2026-12-01", end="2026-12-07")
		def previous(name, term, target):
			old = {**row, "searchTerm.value": term, "adGroupTarget.id": target}
			return frappe._dict(sync.daily._values(self.site, "search_term", old, "old", "日常同步"), name=name)
		existing = [previous("a", "planter", "678"), previous("b", "removed", "678"), previous("c", "other", "111")]
		with patch.object(sync.daily, "frappe") as db:
			db.get_all.return_value = existing
			args = self.site, task, [row], "account", "US", "batch", "近期核对"
			self.assertEqual(sync.daily.save_daily(*args), 1)
			db.db.bulk_insert.assert_not_called()
			updates = {k: v for c in db.db.bulk_update.call_args_list for k, v in c.args[1].items()}
			self.assertEqual(set(updates), {"a", "b"})
			self.assertEqual(updates["b"]["cost"], 0)
			self.assertNotIn("raw_json", updates["b"])
			self.assertNotIn("cost", updates["a"])

	def test_v1_completed_but_empty_country(self):
		plan = dict(mode="history", country="CA", report_account=["account", "CA"], rows=0, reports=0, id="test")
		task = dict(kind="report", api="v1", report_id="complete", submitted=0, key="product",
			start="2026-08-18", end="2026-12-15")
		with patch.object(sync.daily, "_release"), patch.object(sync.daily.reporting, "retrieve_report", return_value=[]):
			self.assertTrue(sync._step(task, plan, self.site, self.master, None))
		self.assertEqual((plan["rows"], plan["reports"]), (0, 1))
