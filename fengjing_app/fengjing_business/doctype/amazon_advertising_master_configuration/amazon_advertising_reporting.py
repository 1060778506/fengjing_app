"""Account mapping, report requests and CSV parsing shared by the Ads v1 day and hour jobs."""

from __future__ import annotations

import csv
import gzip
import io
import time
from urllib.parse import urlsplit

import requests

from .amazon_advertising_api import advertising_json


class ReportingError(ValueError):
	"""Displayable error without credentials or signed download links."""


def _post(store, path, body):
	return advertising_json(store, store._advertising_master.api_region, "POST", path,
		json_body=body, expected_statuses=(200, 201, 202, 207))


def accounts(store, sites):
	# V1 requires the global account ID. Never treat seller or profile IDs as global IDs.
	profiles = {str(site.profile_id): site.name for site in sites}
	if len(profiles) != len(sites):
		raise ReportingError("多个站点配置使用了同一个广告 Profile。")
	mapping = {}
	body = {}
	while True:
		data = _post(store, "/adsAccounts/list", body)
		for account in data.get("adsAccounts", []):
			for alt in account.get("alternateIds") or []:
				name = profiles.get(str(alt.get("profileId") or ""))
				if not name:
					continue
				pair = [account["adsAccountId"], alt["countryCode"]]
				if name in mapping and mapping[name] != pair:
					raise ReportingError("广告 Profile 匹配到多个全球账户。")
				mapping[name] = pair
		token = data.get("nextToken")
		if not token:
			break
		if token == body.get("nextToken"):
			raise ReportingError("广告账户列表分页重复。")
		body = {"nextToken": token}
	if len(mapping) != len(sites) or len(set(map(tuple, mapping.values()))) != len(sites):
		raise ReportingError("无法为每个启用的广告站点匹配唯一的全球账户和国家。")
	return mapping


def _report(payload):
	if payload.get("error") or len(payload.get("success") or []) != 1:
		raise ReportingError("亚马逊未返回唯一的有效统一报表，请检查接口授权。")
	return payload["success"][0]["report"]


def create_report(store, accounts, fields, start, end):
	return _report(_post(store, "/adsApi/v1/create/reports", {
		"accessRequestedAccounts": [{"advertiserAccountId": a} for a in accounts],
		"reports": [{
			"format": "CSV",
			"periods": [{"datePeriod": {"startDate": start, "endDate": end}}],
			"query": {"fields": fields},
		}],
	}))["reportId"]


def retrieve_report(store, report_id, start, end, started):
	report = _report(_post(store, "/adsApi/v1/retrieve/reports", {"reportIds": [report_id]}))
	if report["reportId"] != report_id:
		raise ReportingError("亚马逊返回的统一报表编号不匹配。")
	if report["status"] in ("PENDING", "PROCESSING"):
		if time.time() - started > 6 * 3600:
			raise ReportingError("统一报表等待超过 6 小时，将重新请求。")
		return None
	if report["status"] != "COMPLETED":
		raise ReportingError(f"统一报表生成失败（{report.get('failureCode') or report['status']}）。")
	period = report["periods"][0]["datePeriod"]
	if period != {"startDate": start, "endDate": end}:
		raise ReportingError("返回的统一报表日期与请求不一致。")
	if not isinstance(report.get("completedReportParts"), list):
		raise ReportingError("统一报表已完成，但缺少文件清单。")
	return report["completedReportParts"]


def report_rows(parts, fields):
	for part in parts:
		url = part["url"]
		if urlsplit(url).scheme != "https":
			raise ReportingError("统一报表下载地址无效。")
		response = requests.get(url, timeout=(10, 90))
		response.raise_for_status()
		content = response.content
		if content.startswith(b"\x1f\x8b"):
			content = gzip.decompress(content)
		reader = csv.DictReader(io.StringIO(content.decode("utf-8-sig"), newline=""), strict=True)
		if not set(fields).issubset(reader.fieldnames or []):
			raise ReportingError("统一报表缺少必要的列。")
		for row in reader:
			if None in row or None in row.values():
				raise ReportingError("统一报表列数不完整。")
			yield row


def ad_product(row):
	# V1 CSV uses display names ("Sponsored Products"), V3 uses enum names.
	value = row["adProduct.value"].strip().upper().replace(" ", "_")
	return {"DISPLAY": "SPONSORED_DISPLAY"}.get(value, value)
