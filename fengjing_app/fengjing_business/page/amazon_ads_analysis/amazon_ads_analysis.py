"""Read-only Amazon Ads analytics. Each breakdown has exactly one performance source."""

from collections import defaultdict
from datetime import date, datetime, timedelta
from math import isfinite
from zoneinfo import ZoneInfo

import frappe
from frappe.utils import cint, flt, get_system_timezone

from ..amazon_finance import amazon_finance as finance

PREFIX = "Amazon Advertising "
SITE = PREFIX + "Site Configuration"
TABS = {
    "overview": "Campaign Daily", "products": "Product Daily", "campaigns": "Campaign Daily",
    "targets": "Targeting Daily", "terms": "Search Term Daily", "placements": "Placement Daily",
    "purchased": "Purchased Product Daily", "hourly": "Hourly", "billing": "Invoice",
    "diagnosis": "Product Daily",
}
TOTALS = ("impressions", "clicks", "cost", "purchases", "units_sold", "sales")
CONVERSIONS = TOTALS[3:]
GROUP_FIELDS = ["ad_group_id", "ad_group_name"]
SKU_FIELDS = ["seller_sku", "asin", "item_code", "item_name", "item_image"]
TARGET_FIELDS = GROUP_FIELDS + ["keyword_id", "target_id", "keyword_text", "targeting_expression", "match_type"]
EXTRA = {
    "Campaign Daily": ["campaign_status", "daily_budget"],
    "Product Daily": GROUP_FIELDS + SKU_FIELDS,
    "Targeting Daily": TARGET_FIELDS,
    "Search Term Daily": TARGET_FIELDS + ["search_term"],
    "Placement Daily": ["placement_classification"],
    "Purchased Product Daily": GROUP_FIELDS + ["advertised_sku", "advertised_asin", "purchased_asin",
        "purchased_product_name", "purchased_item_name", "advertised_item_name"],
    "Hourly": GROUP_FIELDS + SKU_FIELDS + ["report_hour", "report_timezone"],
}
GROUP_TABS = {"overview", "products", "campaigns", "targets", "terms", "purchased", "hourly", "diagnosis"}
SKU_TABS = {"overview", "products", "campaigns", "purchased", "hourly"}
PRODUCTS = ("SPONSORED_PRODUCTS", "SPONSORED_BRANDS", "SPONSORED_DISPLAY")


def _read(dt, fields, filters, order="name asc"):
    # Desk permissions and user restrictions apply to the reporting tables as well.
    return frappe.get_list(dt, fields=fields, filters=filters, order_by=order, limit_page_length=0)


def _sites():
    frappe.only_for("System Manager")
    return _read(SITE, ["name", "amazon_store", "country", "company", "cost_center", "currency_code",
        "timezone", "sync_status", "last_sync_result", "hourly_last_at", "integrity_status", "integrity_result", "integrity_expired", "last_daily_at"], {"enabled": 1})


def _site(name):
    for site in _sites():
        if site.name == name:
            return site
    frappe.throw("请选择有权限查看的广告站点。", frappe.PermissionError)


@frappe.whitelist()
def get_options(site=None):
    sites = _sites()
    if not sites:
        return {"sites": []}
    order = ["United States", "Canada", "Mexico", "Brazil"]
    sites.sort(key=lambda s: order.index(s.country) if s.country in order else len(order))
    selected = _site(site) if site else next((s for s in sites if s.country == "United States"), sites[0])
    filters = {"site_configuration": selected.name}
    campaigns, groups, skus = {}, {}, {}
    for src, fields in [
        ("Campaign Daily", ["campaign_id", "campaign_name"]),
        ("Product Daily", ["campaign_id", "campaign_name"] + GROUP_FIELDS + SKU_FIELDS),
    ]:
        for r in _read(PREFIX + src, fields, filters, "report_date desc"):
            campaigns.setdefault(r.campaign_id, r.campaign_name or r.campaign_id)
            if r.ad_group_id:
                groups.setdefault(r.ad_group_id, [r.ad_group_name or r.ad_group_id, r.campaign_id])
            if r.seller_sku:
                skus.setdefault(r.seller_sku, [r.item_code, r.item_name, r.asin])
    rates = frappe.get_list(PREFIX + "Invoice", fields=["invoice_date", "exchange_rate"],
        filters={**filters, "currency_code": selected.currency_code, "target_currency": "CNY", "exchange_rate": [">", 0]},
        order_by="invoice_date desc", limit_page_length=1)
    return dict(sites=sites, site=selected.name, campaigns=campaigns, groups=groups, skus=skus, rate=rates[0] if rates else None,
        today=datetime.now(ZoneInfo(selected.timezone or "UTC")).date().isoformat())


def _parse(raw):
    f = frappe._dict(frappe.parse_json(raw) or {})
    if f.tab not in TABS or (f.product and f.product not in PRODUCTS):
        frappe.throw("请核对报表类型。")
    try:
        f.start, f.end = date.fromisoformat(f.start), date.fromisoformat(f.end)
    except (ValueError, TypeError):
        frappe.throw("请选择开始和结束日期。")
    if (f.end - f.start).days not in range(731) or f.start.year < 2000 or f.end.year > 2100:
        frappe.throw("请选择不超过 731 天的有效日期范围。")
    if f.tab not in SKU_TABS:
        f.sku = None
    if f.tab not in GROUP_TABS:
        f.group = None
    if f.tab == "billing":
        f.campaign = f.product = None
    for field, default in (("goal", 10), ("limit_cost", 5), ("min_clicks", 10)):
        v = flt(f.get(field, default))
        if not isfinite(v) or v <= 0 or v > 1000000:
            frappe.throw("诊断阈值需为正数且不超过 100 万。")
        f[field] = v
    return f


def _report(site, f, source, start=None, end=None):
    filters = {"site_configuration": site.name, "currency_code": site.currency_code,
        "report_date": ["between", [start or f.start, end or f.end]]}
    for key, value in (("campaign_id", f.campaign), ("ad_group_id", f.group), ("ad_product", f.product),
                       ("advertised_sku" if source == "Purchased Product Daily" else "seller_sku", f.sku)):
        if value:
            filters[key] = value
    metrics = CONVERSIONS if source == "Purchased Product Daily" else TOTALS
    fields = ["report_date", "campaign_id", "campaign_name", "ad_product", "fetched_at", *EXTRA[source], *metrics]
    return _read(PREFIX + source, fields, filters, "report_date desc")


def _ratio(a, b, factor=1):
    return round(a * factor / b, 5) if b else None


def _metrics(row):
    a, c, n, s = row.cost, row.clicks, row.purchases, row.sales
    row.update(ctr=_ratio(c, row.impressions, 100), cpc=_ratio(a, c), cvr=_ratio(n, c, 100),
        acos=_ratio(a, s, 100), roas=_ratio(s, a), cpa=_ratio(a, n))
    return row


def _group(rows, keys=(), labels=(), *, converted=False):
    fields = CONVERSIONS if converted else TOTALS
    result = {}
    for r in rows:
        key = tuple(r[k] for k in keys)
        if key not in result:
            dest = frappe._dict({k: r.get(k) for k in (*keys, *labels)})
            dest.update({k: 0 for k in fields})
            result[key] = dest
        dest = result[key]
        for k in fields:
            dest[k] += flt(r[k])
    for dest in result.values():
        for k in fields:
            dest[k] = round(dest[k], 6)
        if not converted:
            _metrics(dest)
    return list(result.values())


def _summary(rows, converted=False):
    return next(iter(_group(rows, converted=converted)), {})


def _day_range(rows):
    days = {r.report_date for r in rows}
    return dict(first=min(days, default=None), last=max(days, default=None), days=len(days),
        refreshed=max((r.fetched_at for r in rows if r.fetched_at), default=None))


def _strategy(site, rows, terms=False):
    structure = _read(PREFIX + "Structure", ["entity_id", "ad_group_id", "bid", "state", "entity_type"],
        {"site_configuration": site.name, "entity_type": ["in", ["关键词", "商品定向"]]})
    bids = {(r.ad_group_id, r.entity_id): r for r in structure}
    for r in rows:
        r.target = r.keyword_text or r.targeting_expression
        r.target_key = r.keyword_id or r.target_id or r.target
    keys = ["ad_product", "campaign_id", "ad_group_id", "target_key", "match_type"]
    if terms:
        keys.append("search_term")
    grouped = _group(rows, keys, ["campaign_name", "ad_group_name", "target"])
    for r in grouped:
        current = bids.get((r.ad_group_id, r.target_key))
        if current:
            r.bid, r.state = current.bid or None, current.state
    return grouped


def _costs(site, end):
    # Use the latest posted Amazon outbound cost per item, converted by that invoice's rate.
    for dt in ("Sales Invoice", "Stock Ledger Entry"):
        if not frappe.has_permission(dt, "read"):
            return {}
    invoice_ids = frappe.get_list("Sales Invoice", filters={"company": site.company, "currency": site.currency_code,
        "posting_date": ["<=", end], "docstatus": 1, "is_return": 0, "update_stock": 1},
        pluck="name", limit_page_length=0)
    if not invoice_ids:
        return {}
    costs = frappe.db.sql("""
        SELECT i.item_code, s.posting_date, s.name, SUM(l.stock_value_difference) / SUM(l.actual_qty)
            / NULLIF(s.conversion_rate,0) AS unit_cost
        FROM `tabSales Invoice` s JOIN `tabSales Invoice Item` i ON i.parent=s.name
        JOIN `tabStock Ledger Entry` l ON l.voucher_detail_no=i.name AND l.voucher_no=s.name
            AND l.voucher_type='Sales Invoice' AND l.item_code=i.item_code
        WHERE s.name IN %(ids)s AND i.cost_center=%(center)s AND l.is_cancelled=0 AND l.actual_qty<0
        GROUP BY i.item_code, s.posting_date, s.name, s.conversion_rate
        ORDER BY s.posting_date, s.name""", {"ids": invoice_ids, "center": site.cost_center}, as_dict=True)
    return {r.item_code: r for r in costs if flt(r.unit_cost) > 0}


def _economics(site, f, products):
    # Store-level figures cannot be assigned to an individual campaign or ad group.
    if f.campaign or f.group or f.product or not products:
        return
    zone = ZoneInfo(site.timezone or "UTC")
    def local_day(day):
        return datetime.combine(day, datetime.min.time(), zone).astimezone(ZoneInfo(get_system_timezone())).replace(tzinfo=None)
    orders = _read("Amazon order synchronization", ["sku", "amazon_order_id", "item_total"],
        {"store": site.cost_center, "currency_code": site.currency_code, "order_status": "SHIPPED",
         "purchase_date": ["between", [local_day(f.start), local_day(f.end + timedelta(days=1)) - timedelta(microseconds=1)]]})
    by_sku = defaultdict(dict)
    for r in orders:
        by_sku[r.sku][r.amazon_order_id] = flt(r.item_total)
    costs = _costs(site, f.end)
    fields = ["name", "sku", "transaction_id", "marketplace_id", "store", "amazon_order_item_id", "amazon_order_id",
        "transaction_status", "transaction_type", "description", "posted_date", "quantity", "net_amount", "raw_json"]
    entries = _read(finance.DOCTYPE, fields, {"store": site.cost_center, "currency_code": site.currency_code,
        "transaction_type": ["in", ["Shipment", "Refund", "RefundEvent"]],
        "posted_date": ["between", [finance._report_boundary(f.start),
            finance._report_boundary(f.end, following_day=True) - timedelta(microseconds=1)]]})
    # Follow the same original transaction date and deferred/release links as amazon-finance.
    extra = finance._reverse_release_rows(entries, fields, False, cutoff=True)
    all_rows, parents, children = finance._release_relationships(entries + extra, fields)
    for r in all_rows:
        r.detail_group = finance._transaction_group(r)
        r.report_posted_date, r.report_timezone = finance._report_time(r.posted_date, finance._source_payload(r).get("postedDate"))
    grouped, _ = finance._cutoff_activity_rows(all_rows, parents, children, {"order", "refund"}, f.start, f.end, posted=True)
    totals = defaultdict(lambda: [0, 0])
    for r in grouped["released"] + grouped["pending"]:
        totals[r.sku][0] += flt(r.net_amount)
        if r.detail_group == "order":
            totals[r.sku][1] += flt(r.quantity)
    for p in products:
        orders = by_sku.get(p.seller_sku)
        if orders:
            p.orders = len(orders)
            p.order_sales = sum(orders.values())
            p.tacos = _ratio(p.cost, p.order_sales, 100)
            if p.purchases <= p.orders:
                p.organic = p.orders - p.purchases
                p.share = _ratio(p.purchases, p.orders, 100)
        if p.seller_sku not in totals:
            continue
        p.net, p.shipped = totals[p.seller_sku]
        cost = costs.get(p.item_code)
        if not cost or not p.shipped:
            continue
        p.unit, p.cost_doc = cost.unit_cost, cost.name
        p.before = p.net - p.shipped * p.unit
        p.after = p.before - p.cost
        p.breakeven = _ratio(p.before, p.order_sales, 100)


def _invoices(site, f):
    invoices = _read(PREFIX + "Invoice", ["name", "invoice_id", "invoice_number", "invoice_date", "from_date",
        "to_date", "invoice_status", "payment_method", "amount_due", "remaining_due", "target_amount",
        "target_currency", "exchange_rate", "fetched_at"],
        {"site_configuration": site.name, "currency_code": site.currency_code,
         "invoice_date": ["between", [f.start, f.end]]}, "invoice_date desc")
    if not invoices:
        return dict(rows=[])
    details = _read(PREFIX + "Billing Detail", ["invoice_id", "line_type", "line_date", "description", "line_amount"],
        {"site_configuration": site.name, "invoice_id": ["in", [r.invoice_id for r in invoices]]}, "line_no asc")
    lines = defaultdict(list)
    for r in details:
        lines[r.invoice_id].append(r)
    periods = [r for r in invoices if r.from_date and r.to_date and r.from_date <= r.to_date]
    daily = {}
    if periods:
        ads = _report(site, f, "Campaign Daily", min(r.from_date for r in periods), max(r.to_date for r in periods))
        daily = {r.report_date: r.cost for r in _group(ads, ["report_date"])}
    for r in invoices:
        r.lines = lines[r.invoice_id]
        paid = [x for x in r.lines if x.line_type == "付款" and x.description == "SUCCEEDED"]
        r.paid = sum(flt(x.line_amount) for x in paid) if paid else None
        if r in periods:
            days = (r.to_date - r.from_date).days + 1
            amounts = [v for k, v in daily.items() if r.from_date <= k <= r.to_date]
            r.coverage = f"{len(amounts)}/{days}"
            if len(amounts) == days:
                r.spend = sum(amounts)
                r.diff = round(flt(r.amount_due) - r.spend, 2)
    return dict(rows=invoices, refreshed=max((r.fetched_at for r in invoices if r.fetched_at), default=None))


def _diagnose(site, f, products):
    issues = []
    for r in products:
        if r.after is not None and r.after < 0:
            issues.append(dict(r, action="复核亏损", subject=r.seller_sku,
                reason="广告后贡献为负，检查出价及商品毛利" if r.before > 0 else "广告前贡献已为负，优先核对售价和成本"))
        if r.breakeven is not None and r.acos is not None and r.acos > r.breakeven:
            issues.append(dict(r, action="超过保本线", subject=r.seller_sku,
                reason=f"估算保本 ACOS {r.breakeven:.1f}% · 按同期商品贡献率估算"))
    for source in ("Targeting Daily", "Search Term Daily"):
        terms = source == "Search Term Daily"
        for r in _strategy(site, _report(site, f, source), terms):
            if not r.cost:
                continue
            action = reason = None
            subject = r.search_term if terms else r.target
            if not subject or subject == "(Other)":
                continue
            if terms and not r.purchases and (r.cost >= f.limit_cost or r.clicks >= f.min_clicks):
                action, reason = "零单耗费", "核对相关性后考虑否定该词或商品"
            elif terms and r.purchases >= 2 and r.acos is not None and r.acos <= f.goal:
                if r.match_type != "EXACT":
                    action = "精准候选"
                    reason = "测试单独投放该商品" if str(subject).upper().startswith("B0") else "可测试手动精准投放"
            elif not terms and r.state != "PAUSED" and r.clicks >= f.min_clicks and (not r.purchases or (r.acos or 0) > f.goal):
                action, reason = "考虑降低竞价", "点击达到阈值，未出单或 ACOS 超过目标"
            if action:
                issues.append(dict(r, action=action, reason=reason, subject=subject))
    return issues


def _products(site, f, rows):
    products = _group(rows, ["seller_sku", "asin"], ["item_code", "item_name", "item_image"])
    _economics(site, f, products)
    return products


def _performance(site, f):
    tab = f.tab
    source = TABS[tab]
    if tab == "campaigns" or (tab == "overview" and (f.group or f.sku)):
        source = "Product Daily" if f.group or f.sku or f.level == "group" else "Campaign Daily"
    rows = _report(site, f, source)
    converted = tab == "purchased"
    out = dict(**_day_range(rows), summary=_summary(rows, converted), source=source)
    if tab in ("overview", "diagnosis"):
        length = (f.end - f.start).days + 1
        prev_end = f.start - timedelta(days=1)
        prev_start = f.start - timedelta(days=length)
        previous = _report(site, f, source, prev_start, prev_end)
        out.update(previous=_summary(previous), prev_start=prev_start, prev_end=prev_end,
            prev_days=len({r.report_date for r in previous}))
    if tab == "overview":
        out["rows"] = _group(rows, ["report_date"])
        out["leaders"] = sorted(_group(rows, ["campaign_id"], ["campaign_name"]), key=lambda r: -r.cost)[:6]
    elif tab == "products":
        out["rows"] = _products(site, f, rows)
    elif tab == "campaigns":
        by_group = f.level == "group"
        keys = ["campaign_id", "ad_product"] + (["ad_group_id"] if by_group else [])
        data = _group(rows, keys, ["campaign_name", "ad_group_name"])
        structure = _read(PREFIX + "Structure", ["entity_id", "state", "budget_amount", "default_bid"],
            {"site_configuration": site.name, "entity_type": "广告组" if by_group else "广告活动"})
        entities = {r.entity_id: r for r in structure}
        for r in data:
            info = entities.get(r.ad_group_id if by_group else r.campaign_id)
            if info:
                r.state = info.state
                r.budget = (info.default_bid if by_group else info.budget_amount) or None
        out["rows"] = data
    elif tab in ("targets", "terms"):
        out["rows"] = _strategy(site, rows, tab == "terms")
    elif tab == "placements":
        out["rows"] = _group(rows, ["placement_classification", "campaign_id"], ["campaign_name"])
    elif converted:
        out["rows"] = _group(rows, ["advertised_sku", "advertised_asin", "purchased_asin"],
            ["advertised_item_name", "purchased_item_name", "purchased_product_name"], converted=True)
    elif tab == "hourly":
        for r in rows:
            r.weekday = r.report_date.weekday()
        out["cells"] = _group(rows, ["weekday", "report_hour"])
        out["rows"] = _group(rows, ["report_hour"])
        out["zones"] = sorted({r.report_timezone for r in rows if r.report_timezone})
    else:
        out["rows"] = _diagnose(site, f, _products(site, f, rows))
    return out


@frappe.whitelist()
def get_analysis(filters):
    f = _parse(filters)
    site = _site(f.site)
    out = _invoices(site, f) if f.tab == "billing" else _performance(site, f)
    rows = out["rows"]
    if f.tab == "overview":
        out["trend"] = sorted(rows, key=lambda r: r.report_date)
    out["total"] = len(rows)
    text = str(f.search or "").strip().casefold()
    if text:
        rows = [r for r in rows if any(text in v.casefold() for v in r.values() if isinstance(v, str))]
    if f.tab == "diagnosis":
        if f.action:
            rows = [r for r in rows if r["action"] == f.action]
    if f.tab == "terms" and cint(f.zero):
        rows = [r for r in rows if not r.purchases and r.cost > 0]
    if f.tab == "hourly" and f.weekday is not None and f.weekday != "":
        rows = [r for r in out["cells"] if r.weekday == cint(f.weekday)]
    default = {"overview": "report_date", "hourly": "report_hour", "billing": "invoice_date",
        "purchased": "sales"}.get(f.tab, "cost")
    key = str(f.sort or default)
    if key in ("lines", "item_image"):
        key = default
    descending = f.direction != "asc" if f.sort else f.tab != "hourly"
    filled = [r for r in rows if r.get(key) is not None]
    filled.sort(key=lambda r: r[key], reverse=descending)
    rows = filled + [r for r in rows if r.get(key) is None]
    size = 50
    page = min(max(1, cint(f.page)), max(1, (len(rows) + size - 1) // size))
    out.update(page=page, count=len(rows), size=size, rows=rows[(page-1)*size:page*size],
        currency=site.currency_code, status=site.sync_status, progress=site.last_sync_result,
        coverage=site.integrity_status, coverage_note=site.integrity_result, expired=site.integrity_expired,
        daily_at=site.last_daily_at, hourly_at=site.hourly_last_at)
    return out
