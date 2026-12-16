"""Offline checks for missing data, independent outcomes and bounded repairs."""

from datetime import date, timedelta
from unittest import TestCase
from unittest.mock import patch

import frappe

from . import amazon_advertising_integrity as check
from . import amazon_advertising_sync as sync


class TestIntegrity(TestCase):
	def setUp(self):
		self.day = date(2025, 4, 27)
		self.end = self.day + timedelta(days=119)
		self.master = frappe._dict(history_start_date=str(self.day), history_segment_days=120,
			**{f"sync_{key}_daily": 1 for key in check.LABELS})
		self.site = frappe._dict(master_configuration="master", profile_id="us", currency_code="USD", timezone="UTC")
		self.product = "SPONSORED_PRODUCTS"
		self.reports = {key: (100, 0) for key in check.LABELS if key != "purchased_product"}

	def audit(self, data, plan=None, as_of=None):
		with patch.object(check, "totals", return_value=data):
			values, tasks, names = check.audit(self.site, self.master, [self.product], as_of or self.end, plan)
		self.site.update(values)
		return tasks, names

	def test_unadvertised_and_unconverted_days(self):
		self.assertFalse(self.audit({})[0])
		data = {(self.day, self.product): self.reports}
		self.assertFalse(self.audit(data)[0])
		self.reports["campaign"] = (100, 2)
		self.assertEqual([t["key"] for t in self.audit(data)[0]], ["purchased_product"])

	def test_missing_placement_and_repair(self):
		self.reports.pop("placement")
		data = {(self.day + timedelta(days=d), self.product): self.reports for d in range(95)}
		tasks, names = self.audit(data)
		self.assertEqual([t["key"] for t in tasks], ["placement"])
		self.assertEqual(len(names), 95)
		self.assertIn("95 天", self.site.integrity_result)
		self.reports["placement"] = (100, 0)
		self.assertFalse(self.audit(data, dict(repair=names, errors=[]))[0])
		self.assertEqual(self.site.integrity_status, "核对通过")

	def test_disagreement_limits_retries_and_reopens_after_resolution(self):
		data = {(self.day, self.product): dict(self.reports, campaign=(218, 0)),
			(self.day + timedelta(days=1), self.product): dict(self.reports, campaign=(888, 0))}
		tasks, names = self.audit(data)
		self.assertIn("9.06", self.site.integrity_result)
		self.assertEqual(len(tasks), 5)
		for _ in range(check.MAX_ATTEMPTS):
			tasks, names = self.audit(data, dict(repair=names, errors=[]))
		self.assertFalse(tasks)
		self.assertEqual(self.site.integrity_status, "待人工核对")
		self.audit({d: self.reports for d in data})
		self.assertTrue(self.audit(data)[0])

	def test_lost_all_rows_and_expiration(self):
		self.audit({(self.day, self.product): self.reports})
		self.assertEqual(len(self.audit({})[0]), 5)
		self.assertFalse(self.audit({}, as_of=date(2028, 5, 1))[0])
		self.assertIn("已超出", self.site.integrity_expired)

	def test_failed_slice_survives_unrelated_success(self):
		plan = {"mode": "history"}
		task = dict(api="v1", key="placement", start=str(self.day), end=str(self.day))
		check.record_task(plan, task, failed=True)
		self.audit({}, plan)
		self.assertEqual([t["key"] for t in self.audit({}, {"mode": "latest"})[0]], ["placement"])
		plan = {}
		check.record_task(plan, task)
		self.assertFalse(self.audit({}, plan)[0])

	def test_repair_does_not_advance_cursors(self):
		self.site.update(name="US", last_daily_at=check.now_datetime(), last_report_date="2026-12-15")
		self.master.update(name="master", sync_interval_hours=24)
		plan = dict(mode="recheck", repair=["placement:2025-04-27"], errors=[], tasks=[], done=1,
			windows=[], reports=1, end="2025-04-27", rows=10)
		with patch.object(sync, "_update_site") as write, patch.object(sync, "_update_master"), \
				patch.object(sync, "_due_windows", return_value=[]), patch.object(sync, "frappe"), \
				patch.object(check, "audit", return_value=({}, [], [])):
			sync._finish(self.site, self.master, plan)
		self.assertNotIn("last_report_date", write.call_args.kwargs)
		self.assertNotIn("last_daily_at", write.call_args.kwargs)
		self.assertNotIn("history_completed_at", write.call_args.kwargs)


class TestPlacement(TestCase):
	def setUp(self):
		self.site = frappe._dict(name="us", profile_id="us", currency_code="USD", master_configuration="demo",
			amazon_store="store", company="company", cost_center="cc", country="US", marketplace_id="market")
		self.task = dict(key="placement", products=["SPONSORED_PRODUCTS"], start="2025-04-25", end="2025-08-22")
		self.traffic = {"campaign.id": "a", "date.value": "2025-08-14", "adProduct.value": "Sponsored Products",
			"placementClassification.value": "", "budgetCurrency.value": "USD", "campaign.country": "US",
			"advertiserAccount.id": "demo", "metric.impressions": "113", "metric.clicks": "2",
			"metric.totalCost": "1.62000", "metric.purchases": "0", "metric.unitsSold": "0", "metric.sales": "0.00"}
		self.sale = {**self.traffic, "metric.impressions": "0", "metric.clicks": "0", "metric.totalCost": "0.00000",
			"metric.purchases": "1", "metric.unitsSold": "1", "metric.sales": "19.99"}

	def records(self, rows):
		return list(sync.daily._records(self.site, self.task, rows, "demo", "US", "batch", "历史同步").values())

	def test_split_traffic_and_conversions(self):
		r, = self.records([self.traffic, self.sale])
		reversed_row, = self.records([self.sale, self.traffic])
		self.assertEqual(r["unique_key"], reversed_row["unique_key"])
		self.assertEqual(r["raw_json_hash"], reversed_row["raw_json_hash"])
		self.assertCountEqual(sync.json.loads(r["raw_json"])["_source_rows"], [self.sale, self.traffic])
		self.assertEqual([r[k] for k in ["clicks", "impressions", "cost", "purchases", "sales", "units_sold"]],
			[2, 113, 1.62, 1, 19.99, 1])
		self.assertAlmostEqual(r["cost_per_click"], 0.81)
		self.assertAlmostEqual(r["acos"], 1.62 / 19.99 * 100)

	def test_conflicting_rows_rejected(self):
		for row in [self.traffic, {**self.sale, "metric.clicks": "1"}, {**self.sale, "campaign.name": "other"}]:
			with self.assertRaises(sync.daily.ReportingError):
				self.records([self.traffic, row])
