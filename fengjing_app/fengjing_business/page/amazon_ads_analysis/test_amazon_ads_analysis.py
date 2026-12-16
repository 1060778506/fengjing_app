from datetime import date
from unittest import TestCase
from unittest.mock import patch

from frappe import _dict

from . import amazon_ads_analysis as ads


class TestAmazonAdsAnalysis(TestCase):
    def test_rates_use_totals_and_undefined_rates_stay_empty(self):
        a = _dict(impressions=100, clicks=5, cost=2, purchases=1, units_sold=1, sales=10)
        b = _dict(impressions=900, clicks=15, cost=8, purchases=0, units_sold=0, sales=0)
        result = ads._summary([a, b])
        self.assertEqual((result.ctr, result.cpc, result.cvr, result.acos), (2, 0.5, 5, 100))
        self.assertIsNone(ads._summary([b]).acos)
        self.assertIsNone(ads._summary([b]).cpa)
        self.assertNotIn("cost", ads._summary([a], converted=True))

    def test_unsupported_filters_are_not_applied_to_broader_reports(self):
        base = dict(start="2026-10-01", end="2026-10-31", campaign="a", group="b", sku="x")
        terms = ads._parse(dict(base, tab="terms"))
        self.assertEqual((terms.campaign, terms.group, terms.sku), ("a", "b", None))
        placement = ads._parse(dict(base, tab="placements"))
        self.assertEqual((placement.campaign, placement.group, placement.sku), ("a", None, None))
        bill = ads._parse(dict(base, tab="billing"))
        self.assertEqual((bill.campaign, bill.group, bill.sku), (None, None, None))

    def test_invoice_uses_full_period_without_double_counting_payment(self):
        first, last = date(2026, 10, 31), date(2026, 11, 1)
        site = _dict(name="site", currency_code="USD")
        filters = _dict(start=last, end=last)
        invoice = dict(invoice_id="inv", from_date=first, to_date=last, amount_due=285.93)
        payment = _dict(invoice_id="inv", line_type="付款", description="SUCCEEDED", line_amount=285.93)
        blank = dict.fromkeys(ads.TOTALS, 0)
        days = [_dict(blank, report_date=first, cost=300), _dict(blank, report_date=last, cost=39.2)]
        for metrics, expected in ((days, -53.27), (days[:1], None)):
            with patch.object(ads, "_read", side_effect=[[_dict(invoice)], [payment]]), \
                    patch.object(ads, "_report", return_value=metrics) as report:
                row = ads._invoices(site, filters)["rows"][0]
                report.assert_called_once_with(site, filters, "Campaign Daily", first, last)
                self.assertEqual(row.paid, 285.93)
                self.assertEqual(row.diff, expected)

    def test_diagnostics_exclude_unclassified_terms_and_already_exact_matches(self):
        f = _dict(goal=10, min_clicks=10, limit_cost=5)
        terms = [
            _dict(cost=5, clicks=3, purchases=0, search_term="a"),
            _dict(cost=1, clicks=5, purchases=2, acos=8, search_term="b"),
            _dict(cost=1, clicks=5, purchases=2, acos=8, search_term="c", match_type="EXACT"),
            _dict(cost=9, clicks=12, purchases=0, search_term="(Other)"),
        ]
        with patch.object(ads, "_report", return_value=[]), patch.object(ads, "_strategy", side_effect=[[], terms]):
            rows = ads._diagnose(None, f, [])
        self.assertEqual([(r["subject"], r["action"]) for r in rows], [("a", "零单耗费"), ("b", "精准候选")])
