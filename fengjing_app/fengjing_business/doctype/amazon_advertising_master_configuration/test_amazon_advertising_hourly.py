"""Regression checks for account routing, 14-day reconciliation and hour-level keys."""

import csv
import io
from datetime import datetime, timedelta
from unittest import TestCase
from unittest.mock import patch

import frappe

from . import amazon_advertising_hourly as hourly


class TestHourly(TestCase):
	def setUp(self):
		self.us = frappe._dict(name="us", currency_code="USD", profile_id="1", sponsored_products_enabled=1)
		self.ca = frappe._dict(name="ca", currency_code="CAD", profile_id="2", sponsored_products_enabled=1)
		self.plan = dict(mapping={"us": ["global", "US"], "ca": ["global", "CA"]},
			id="test", started=hourly.time.time(), start="2026-12-01", end="2026-12-14", check=True)
		self.row = dict.fromkeys(hourly.FIELDS, "")
		self.row.update({"advertiserAccount.id": "global", "campaign.country": "US",
			"date.value": "2026-12-02", "hour.value": "0", "campaign.id": "C",
			"adProduct.value": "Sponsored Products", "budgetCurrency.value": "USD",
			"metric.impressions": "100", "metric.clicks": "2", "metric.totalCost": "1.25",
			"metric.purchases": "1", "metric.sales": "12.50"})

	def test_14_day_window_and_midnight(self):
		now = datetime(2026, 12, 15, 1)
		with patch.object(hourly, "_accounts", return_value=self.plan["mapping"]):
			for last, days in [(None, 14), (now - timedelta(hours=2), 14), (now, 2)]:
				self.us.hourly_checked_at = last
				plan = hourly._new_plan(None, [self.us], now)
				self.assertEqual((datetime.fromisoformat(plan["end"]) - datetime.fromisoformat(plan["start"])).days + 1, days)

	def test_update_identity(self):
		def values(**overrides):
			return hourly._hour_values(self.us, {**self.row, **overrides}, self.plan)
		row = values()
		self.assertEqual(row["report_hour"], 0)
		self.assertEqual(row["acos"], 10)
		self.assertEqual(row["unique_key"], values(**{"metric.purchases": "3", "campaign.name": "new"})["unique_key"])
		for key, other in [("hour.value", "1"), ("date.value", "2026-12-03"), ("campaign.id", "B"), ("ad.id", "A")]:
			self.assertNotEqual(row["unique_key"], values(**{key: other})["unique_key"])
		for key, invalid in [("hour.value", "24"), ("date.value", "2026-11-30"), ("metric.sales", "N/A")]:
			with self.assertRaises(hourly.HourlyError):
				values(**{key: invalid})

	def test_account_resolution(self):
		accounts = {"adsAccounts": [
			{"adsAccountId": "not-global", "alternateIds": [{"profileId": 3, "countryCode": "US"}]},
			{"adsAccountId": "global", "alternateIds": [
				{"profileId": 1, "countryCode": "US"}, {"profileId": 2, "countryCode": "CA"}]},
		]}
		with patch.object(hourly.reporting, "_post", return_value=accounts):
			self.assertEqual(hourly._accounts(None, [self.us, self.ca]), self.plan["mapping"])

	@patch.object(hourly, "_upsert")
	@patch.object(hourly.requests, "get")
	def test_csv_parts_and_profiles(self, request, upsert):
		def part(**overrides):
			buf = io.StringIO()
			writer = csv.DictWriter(buf, fieldnames=hourly.FIELDS)
			writer.writeheader()
			writer.writerow({**self.row, **overrides})
			return buf.getvalue().encode("utf-8-sig")
		request.return_value.content = part()
		rows = list(hourly._rows([{"url": "https://example.com/test"}]))
		ca = {**rows[0], "campaign.country": "CA", "budgetCurrency.value": "CAD"}
		other = {**rows[0], "advertiserAccount.id": "unrelated"}
		with patch.object(hourly, "_rows", return_value=rows + [ca, other]):
			counts = hourly._save([self.us, self.ca], self.plan, [])
		self.assertEqual(counts, {"us": 1, "ca": 1})
		self.assertEqual(upsert.call_count, 2)
		with patch.object(hourly, "_rows", return_value=rows * 2), self.assertRaises(hourly.HourlyError):
			hourly._save([self.us, self.ca], self.plan, [])

	def test_wait_and_fail(self):
		plan = dict(self.plan, started=hourly.time.time())
		report = {"reportId": "test", "status": "PENDING"}
		with patch.object(hourly.reporting, "_post", return_value={"success": [{"report": report}]}):
			self.assertIsNone(hourly._retrieve(None, plan))
			report["status"] = "FAILED"
			with self.assertRaises(hourly.HourlyError):
				hourly._retrieve(None, plan)

	def test_same_account_submitted_once(self):
		with patch.object(hourly.reporting, "_post", return_value={"success": [{"report": {"reportId": "one"}}]}) as post:
			self.assertEqual(hourly._create(None, self.plan), "one")
		body = post.call_args.args[-1]
		self.assertEqual(body["accessRequestedAccounts"], [{"advertiserAccountId": "global"}])
		self.assertIn("hour.value", body["reports"][0]["query"]["fields"])
		self.assertIn("date.value", body["reports"][0]["query"]["fields"])

	def test_missing_report_parts_is_not_success(self):
		report = {"reportId": "test", "status": "COMPLETED", "periods": [
			{"datePeriod": {"startDate": self.plan["start"], "endDate": self.plan["end"]}}]}
		with patch.object(hourly.reporting, "_post", return_value={"success": [{"report": report}]}):
			with self.assertRaises(hourly.HourlyError):
				hourly._retrieve(None, self.plan)
			report["completedReportParts"] = []
			self.assertEqual(hourly._retrieve(None, self.plan), [])

	def test_inactive_market_and_delayed_metric(self):
		self.us.sponsored_products_enabled = 0
		with patch.object(hourly, "_rows", return_value=[self.row]), patch.object(hourly, "_upsert") as save:
			self.assertEqual(hourly._save([self.us], self.plan, []), {})
			save.assert_not_called()
		self.assertNotIn("secret", hourly._error_message(Exception("https://example.com/secret")))
