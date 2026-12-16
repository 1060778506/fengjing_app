"""Read-only Amazon Ads billing. Invoice and child lines commit together."""

from datetime import datetime
from urllib.parse import quote

import frappe
from frappe.utils import getdate

from .amazon_advertising_api import advertising_json
from .amazon_advertising_storage import _upsert, common_values, digest, text

INVOICE = "Amazon Advertising Invoice"
DETAIL = "Amazon Advertising Billing Detail"
MIME = "application/vnd.billingInvoiceSummary.v1+json"
LINE_TYPES = (
	("invoiceLines", "广告活动"), ("adjustments", "调整"), ("promotions", "促销"),
	("payments", "付款"), ("fees", "费用"), ("taxBreakups", "税费"),
)


def invoice_page(store, site, start, end, cursor=None):
	body = {"maxResults": 100, "invoiceIssuedDateRangeFilter": {"startDate": start, "endDate": end}}
	if cursor:
		body["nextToken"] = cursor
	result = advertising_json(
		store, site.master_api_region, "POST", "/invoiceSummaries/list", profile_id=site.profile_id,
		json_body=body, headers={"Content-Type": MIME, "Accept": MIME},
	)
	if not isinstance(result.get("invoiceSummaries"), list):
		raise ValueError("亚马逊未返回发票清单。")
	return result["invoiceSummaries"], result.get("nextToken")


def invoice_payload(store, site, invoice_id):
	response = advertising_json(
		store, site.master_api_region, "GET", "/invoices/" + quote(str(invoice_id), safe=""),
		profile_id=site.profile_id,
	)
	data = response.get("payload") or {}
	if str((data.get("invoiceSummary") or {}).get("id")) != str(invoice_id):
		raise ValueError("亚马逊返回的发票编号与请求不一致。")
	return data


def _day(value):
	if not value:
		return None
	raw = str(value)
	if len(raw) == 8 and raw.isdigit():
		return datetime.strptime(raw, "%Y%m%d").date()
	return getdate(raw[:10])


def _money(value):
	if isinstance(value, dict):
		return value.get("amount", value.get("value"))
	return value


def save_invoice(site, master, row, data, batch, sync_type):
	invoice_id = row["id"]
	summary = data["invoiceSummary"]
	fx = row.get("fxInformation") or {}
	currency = (summary.get("amountDue") or {}).get("currencyCode") or site.currency_code
	base = {
		"invoice_id": invoice_id,
		"invoice_number": summary.get("invoiceNumber") or invoice_id,
		"invoice_date": _day(row["invoiceIssuedDate"]),
		"currency_code": currency,
	}
	# Store billing amounts and line data only. Exclude contact information and tax IDs.
	groups = {k: data.get(k) or [] for k, _ in LINE_TYPES}
	groups["fees"] = summary.get("fees") or []
	groups["taxBreakups"] = [
		{k: v for k, v in tax.items() if k in ("taxName", "taxRate", "taxAmount", "taxedJurisdictionName")}
		for tax in (data.get("taxDetail") or {}).get("taxBreakups", [])
	]
	if master.sync_invoices:
		values = common_values(site, batch, sync_type, {"summary": row, "invoiceSummary": summary})
		values.update(base)
		values.update({
			"unique_key": digest(site.name, invoice_id),
			"from_date": _day(summary.get("fromDate")), "to_date": _day(summary.get("toDate")),
			"due_date": _day(row.get("invoiceDueDate")), "invoice_status": summary.get("status"),
			"payment_method": summary.get("paymentMethod"), "amount_due": _money(summary.get("amountDue")),
			"remaining_due": _money(summary.get("remainingAmountDue")), "tax_amount": _money(summary.get("taxAmountDue")),
			"exchange_rate": fx.get("fxRate"), "target_currency": (fx.get("targetAmount") or {}).get("currencyCode"),
			"target_amount": _money(fx.get("targetAmount")), "detail_count": sum(len(v) for v in groups.values()),
		})
		_upsert(INVOICE, values["unique_key"], values)
	count = 0
	if master.sync_billing_details:
		for key, label in LINE_TYPES:
			for idx, line in enumerate(groups[key], 1):
				amount = line.get("cost") or line.get("amount") or line.get("taxAmount")
				values = common_values(site, batch, sync_type, line)
				values.update(base)
				values.update({
					"unique_key": digest(site.name, invoice_id, key, idx),
					"line_type": label, "line_no": idx, "line_amount": _money(amount),
					"line_date": _day(line.get("accountingDate") or line.get("lastPaymentAttemptDate")),
					"description": text(line.get("description") or line.get("name") or line.get("taxName")
						or line.get("feeType") or line.get("status")),
					"campaign_id": text(line.get("campaignId")), "campaign_name": line.get("campaignName"),
					"program_name": line.get("programName"), "cost_event_type": line.get("costEventType"),
					"cost_event_count": line.get("costEventCount"), "unit_cost": line.get("costPerUnit"),
				})
				if isinstance(amount, dict) and amount.get("currencyCode"):
					values["currency_code"] = amount["currencyCode"]
				_upsert(DETAIL, values["unique_key"], values)
				count += 1
	return count
