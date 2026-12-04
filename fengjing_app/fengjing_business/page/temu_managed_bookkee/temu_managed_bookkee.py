import json
import re
from collections import Counter, defaultdict
from contextlib import closing
from decimal import Decimal
from itertools import chain, zip_longest
from pathlib import Path
from secrets import token_hex
from zipfile import ZipFile

import frappe
from frappe import _
from frappe.utils import add_months, cint, get_datetime, get_first_day, getdate, now_datetime
from frappe.utils.file_manager import get_max_file_size
from openpyxl import load_workbook
from openpyxl.utils import get_column_letter
from openpyxl.worksheet.formula import ArrayFormula, DataTableFormula

from fengjing_app.fengjing_business.page.temu_managed_bookkee.temu_financial_importer import (
	FREIGHT_PAYMENT_FILE_TYPE,
	FULFILLMENT_FILE_TYPE,
	SHIPMENT_LIST_FILE_TYPE,
	SOURCE_ONLY_VALIDATORS,
	_file_document,
	_text,
	fulfillment_keys_from_payload,
	read_freight_payment_workbook,
	validate_fulfillment_workbook,
)


BATCH_DOCTYPE = "Temu Financial Reconciliation Batch"
CHILD_FIELD = "files"
CHILD_DOCTYPE = "Temu Financial Ledger Detail Report"
SNAPSHOT_DOCTYPE = "Temu Financial Source JSON Snapshot"
UNLOCK_SECONDS = 30 * 60
PREVIEW_DETAIL_LIMIT = 300
PREVIEW_XLSX_EXPANDED_LIMIT = 128 * 1024 * 1024


def _as_list(value):
	if isinstance(value, str):
		value = frappe.parse_json(value)
	return value or []


def _date_text(value):
	return str(value) if value else None


def _check_date_range(start_date, end_date):
	if start_date and end_date and get_datetime(start_date) > get_datetime(end_date):
		frappe.throw(_("结束日期不能早于开始日期。"))


def _day_boundary(value, end_of_day=False):
	if not value:
		return None
	datetime_value = get_datetime(value)
	if end_of_day:
		return datetime_value.replace(hour=23, minute=59, second=59, microsecond=0)
	return datetime_value.replace(hour=0, minute=0, second=0, microsecond=0)


def _get_batch_doc(name, permission_type="read", *, for_update=False):
	doc = frappe.get_doc(BATCH_DOCTYPE, name, for_update=for_update)
	doc.check_permission(permission_type)
	return doc


def _batch_period(doc):
	return getdate(doc.end_date or doc.start_date or doc.creation)


def _editable_cutoff():
	return add_months(get_first_day(getdate(now_datetime())), -1)


def _lock_details(doc, cutoff=None):
	period = _batch_period(doc)
	return {"requires_unlock": period < (cutoff or _editable_cutoff()), "lock_period": period.strftime("%Y年%m月")}


def _grant_unlock(name):
	token = token_hex(24)
	frappe.cache.set_value(f"temu-batch-unlock:{token}", (frappe.session.user, name), expires_in_sec=UNLOCK_SECONDS)
	return {"unlock_token": token, "unlock_seconds": UNLOCK_SECONDS}


def _require_unlocked(doc, token):
	if not _lock_details(doc)["requires_unlock"]:
		return
	if re.fullmatch(r"[0-9a-f]{48}", str(token or "")):
		grant = frappe.cache.get_value(f"temu-batch-unlock:{token}", expires=True, use_local_cache=False)
		if grant == (frappe.session.user, doc.name):
			return
	frappe.throw(_("这个历史对账批次已锁定，请在页面确认解锁后再修改。"), frappe.PermissionError)


def _sync_summary(doc):
	doc.file_count = len(doc.get(CHILD_FIELD) or [])
	doc.status = "文件已保存" if doc.file_count else "草稿"


def _file_payload(row):
	return {
		"name": row.name,
		"file_type": row.file_type,
		"display_name": row.display_name,
		"file_url": row.file,
		"original_file_name": row.original_file_name,
		"file_size": cint(row.file_size),
		"file_hash": row.file_hash,
		"sort_order": cint(row.sort_order),
		"uploaded_at": row.uploaded_at,
		"uploaded_by": row.uploaded_by,
		"notes": row.notes,
	}


def _batch_payload(doc):
	return {
		"name": doc.name,
		"start_date": _date_text(doc.start_date),
		"end_date": _date_text(doc.end_date),
		"cost_center": doc.cost_center or "",
		"status": doc.status or "草稿",
		"file_count": cint(doc.file_count),
		"remarks": doc.remarks or "",
		"creation": doc.creation,
		"modified": doc.modified,
		"owner": doc.owner,
		"can_write": bool(doc.has_permission("write")),
		"can_delete": bool(doc.has_permission("delete")),
		**_lock_details(doc),
		"files": [
			_file_payload(row)
			for row in sorted(doc.get(CHILD_FIELD) or [], key=lambda row: cint(row.sort_order))
		],
	}


def _delete_attached_file(batch_name, file_url, exclude_file_name=None):
	if not file_url or frappe.db.exists(CHILD_DOCTYPE, {"parent": batch_name, "parenttype": BATCH_DOCTYPE, "file": file_url}):
		return
	file_names = frappe.get_all(
		"File",
		filters={
			"attached_to_doctype": BATCH_DOCTYPE,
			"attached_to_name": batch_name,
			"file_url": file_url,
		},
		pluck="name",
	)
	for file_name in file_names:
		if file_name == exclude_file_name:
			continue
		if frappe.db.exists("File", file_name):
			frappe.delete_doc("File", file_name, ignore_permissions=True)


def _latest_fulfillment_source(cost_center):
	"""Select by file upload time, since a later batch sync rewrites snapshot timestamps."""
	batches = frappe.get_list(
		BATCH_DOCTYPE,
		filters={"cost_center": cost_center},
		fields=["name"],
		limit_page_length=10000,
	)
	if not batches:
		return None
	file_rows = frappe.get_all(
		CHILD_DOCTYPE,
		filters={
			"parent": ["in", [row.name for row in batches]],
			"parenttype": BATCH_DOCTYPE,
			"file_type": FULFILLMENT_FILE_TYPE,
		},
		fields=["name", "parent", "file_hash", "original_file_name", "uploaded_at"],
		order_by="uploaded_at desc, creation desc",
		limit_page_length=1,
	)
	if not file_rows:
		return None
	file_row = file_rows[0]
	snapshot = frappe.db.get_value(
		SNAPSHOT_DOCTYPE,
		{
			"reconciliation_batch": file_row.parent,
			"source_file_record": file_row.name,
			"source_file_type": FULFILLMENT_FILE_TYPE,
		},
		["source_file_hash", "workbook_json"],
		as_dict=True,
	)
	return {"file": file_row, "snapshot": snapshot}


def _check_fulfillment_file(doc, file_doc):
	if file_doc.attached_to_doctype != BATCH_DOCTYPE or file_doc.attached_to_name != doc.name:
		frappe.throw(_("上传文件与当前对账批次不匹配。"), frappe.PermissionError)
	if not (file_doc.file_name or "").lower().endswith(".xlsx") or not cint(file_doc.is_private):
		frappe.throw(_("履约服务账单必须是私有的 XLSX 文件。"))
	try:
		workbook = load_workbook(Path(file_doc.get_full_path()), read_only=True, data_only=True)
	except Exception:
		frappe.throw(_("无法读取履约服务账单 XLSX 文件：{0}").format(file_doc.file_name))
	try:
		incoming = validate_fulfillment_workbook(workbook)
	finally:
		workbook.close()
	previous = _latest_fulfillment_source(doc.cost_center)
	old_keys = Counter()
	if previous and previous["snapshot"]:
		old_payload = json.loads(previous["snapshot"].workbook_json)
		old_keys = fulfillment_keys_from_payload(old_payload)
	return {
		"incoming_rows": incoming["row_count"],
		"previous_rows": sum(old_keys.values()),
		"new_rows": sum((incoming["keys"] - old_keys).values()),
		"missing_rows": sum((old_keys - incoming["keys"]).values()),
		"previous_file": previous["file"].original_file_name if previous else None,
	}


@frappe.whitelist()
def preview_fulfillment_upload(batch_name, file_doc_name):
	doc = _get_batch_doc(batch_name, "write")
	return _check_fulfillment_file(doc, frappe.get_doc("File", file_doc_name))


def _open_preview_workbook(stream, *, data_only=False):
	with ZipFile(stream) as archive:
		if sum(entry.file_size for entry in archive.infolist()) > PREVIEW_XLSX_EXPANDED_LIMIT:
			raise ValueError("Expanded XLSX is too large for preview")
	return load_workbook(stream, read_only=True, data_only=data_only, keep_links=False)


def _preview_xlsx_upload():
	upload = frappe.request.files.get("file")
	if not upload or not (upload.filename or "").lower().endswith(".xlsx"):
		frappe.throw(_("请选择 XLSX 文件。"))
	if upload.stream.seek(0, 2) > get_max_file_size():
		frappe.throw(_("文件超过系统上传大小限制。"))
	upload.stream.seek(0)
	return upload


@frappe.whitelist(methods=["POST"])
def preview_freight_payment_totals():
	frappe.has_permission(BATCH_DOCTYPE, "read", throw=True)
	upload = _preview_xlsx_upload()
	try:
		with closing(_open_preview_workbook(upload.stream, data_only=True)) as workbook:
			return read_freight_payment_workbook(workbook)
	except frappe.ValidationError:
		raise
	except Exception:
		return {"error": _("无法读取履约服务缴费记录 XLSX 文件。")}


def _saved_freight_payment_totals(batch_name, file_url):
	try:
		file_doc = _file_document(batch_name, file_url)
		if file_doc.has_permission("read"):
			with open(file_doc.get_full_path(), "rb") as stream:
				with closing(_open_preview_workbook(stream, data_only=True)) as workbook:
					return read_freight_payment_workbook(workbook)["totals"]
	except frappe.ValidationError:
		frappe.clear_last_message()
	except Exception:
		pass
	return None


def _comparison_rows(sheet):
	sheet.reset_dimensions()
	for values in sheet.iter_rows(values_only=True):
		yield tuple(_comparison_cell(value) for value in values)


def _comparison_cell(value):
	if isinstance(value, ArrayFormula):
		return {**dict(value), "formula": value.text}
	if isinstance(value, DataTableFormula):
		return dict(value)
	return None if value == "" else value


def _comparison_row_pairs(old_rows, new_rows, match_shipments):
	if match_shipments:
		# Shipment exports can reorder rows when a shipment status changes.
		old_rows, new_rows = list(old_rows), list(new_rows)
		old_by_id = {str(row[0]): (number, row) for number, row in old_rows if row and row[0]}
		new_by_id = {str(row[0]): (number, row) for number, row in new_rows if row and row[0]}
		if len(old_by_id) == len(old_rows) and len(new_by_id) == len(new_rows):
			for key in dict.fromkeys([*old_by_id, *new_by_id]):
				yield old_by_id.get(key), new_by_id.get(key), key
			return
	for old_row, new_row in zip_longest(old_rows, new_rows):
		yield old_row, new_row, None


def _comparison_text(value):
	if value is None:
		return None
	value = str(value)
	return value if len(value) <= 1000 else value[:1000] + "…"


def _compare_workbooks(old_book, new_book, file_type):
	old_sheets = {sheet.title: sheet for sheet in old_book.worksheets}
	new_sheets = {sheet.title: sheet for sheet in new_book.worksheets}
	result = {"changed_cells": 0, "added_rows": 0, "removed_rows": 0, "added_sheets": [], "removed_sheets": [],
		"columns": [], "details": [], "detail_count": 0}
	details = result["details"]
	result["added_sheets"] = [name for name in new_sheets if name not in old_sheets]
	result["removed_sheets"] = [name for name in old_sheets if name not in new_sheets]

	for name, old_sheet in old_sheets.items():
		if name not in new_sheets:
			continue
		old_rows = _comparison_rows(old_sheet)
		new_rows = _comparison_rows(new_sheets[name])
		old_header = next(old_rows, ())
		new_header = next(new_rows, ())
		headers = tuple(new if new is not None else old for old, new in zip_longest(old_header, new_header))
		column_changes = Counter()
		match_shipments = file_type == SHIPMENT_LIST_FILE_TYPE and old_header[:1] == new_header[:1] == ("发货单号",)
		old_numbered = enumerate(old_rows, 2)
		new_numbered = enumerate(new_rows, 2)
		if match_shipments:
			old_numbered = (entry for entry in old_numbered if any(value is not None for value in entry[1]))
			new_numbered = (entry for entry in new_numbered if any(value is not None for value in entry[1]))
		pairs = _comparison_row_pairs(old_numbered, new_numbered, match_shipments)
		for old_entry, new_entry, key in chain([((1, old_header), (1, new_header), None)], pairs):
			old_number, old_values = old_entry or (None, ())
			new_number, new_values = new_entry or (None, ())
			has_old = any(value is not None for value in old_values)
			has_new = any(value is not None for value in new_values)
			if not (has_old or has_new):
				continue
			position = {"sheet": name, "old_row": old_number if has_old else None,
				"new_row": new_number if has_new else None, "key": key}
			if has_old != has_new:
				result["added_rows" if has_new else "removed_rows"] += 1
				if len(details) < PREVIEW_DETAIL_LIMIT:
					values = new_values if has_new else old_values
					preview = " · ".join(
						f"{get_column_letter(i)} {value}" for i, value in enumerate(values, 1) if value is not None
					)
					details.append({**position, "kind": "added" if has_new else "removed",
						"before": None if has_new else _comparison_text(preview),
						"after": _comparison_text(preview) if has_new else None})
				continue
			for index, (before, after) in enumerate(zip_longest(old_values, new_values)):
				if before == after and isinstance(before, bool) == isinstance(after, bool):
					continue
				column_changes[index] += 1
				if len(details) < PREVIEW_DETAIL_LIMIT:
					details.append({**position, "kind": "changed", "column": get_column_letter(index + 1),
						"field": _comparison_text(headers[index]) if index < len(headers) else None,
						"before": _comparison_text(before), "after": _comparison_text(after)})
		result["changed_cells"] += sum(column_changes.values())
		result["columns"].extend(
			{"sheet": name, "column": get_column_letter(index + 1),
				"field": _comparison_text(headers[index]) if index < len(headers) else None, "count": count}
			for index, count in sorted(column_changes.items())
		)

	result["detail_count"] = result["changed_cells"] + result["added_rows"] + result["removed_rows"]
	result["same_content"] = not (result["detail_count"] or result["added_sheets"] or result["removed_sheets"])
	return result


@frappe.whitelist(methods=["POST"])
def preview_file_replacement(batch_name, row_name, file_url):
	doc = _get_batch_doc(batch_name)
	row = next((item for item in doc.get(CHILD_FIELD) or [] if item.name == row_name), None)
	if not row or not row.file or row.file != file_url:
		frappe.throw(_("原文件已变更，请重新打开批次后再对比。"))
	file_name = frappe.db.get_value("File", {
		"attached_to_doctype": BATCH_DOCTYPE, "attached_to_name": doc.name, "file_url": row.file,
	}, "name")
	if not file_name:
		frappe.throw(_("找不到当前批次保存的原文件。"))
	file_doc = frappe.get_doc("File", file_name)
	file_doc.check_permission("read")
	upload = _preview_xlsx_upload()

	try:
		with open(file_doc.get_full_path(), "rb") as original:
			with closing(_open_preview_workbook(original)) as old_book:
				with closing(_open_preview_workbook(upload.stream)) as new_book:
					result = _compare_workbooks(old_book, new_book, row.file_type)
	except Exception:
		return {"error": _("无法读取或完整对比这两份 XLSX 文件。请检查文件格式和大小。")}
	return {**result, "old_name": row.original_file_name or file_doc.file_name, "new_name": upload.filename}


@frappe.whitelist()
def discard_unregistered_file(batch_name, file_doc_name):
	doc = _get_batch_doc(batch_name, "write")
	file_doc = frappe.get_doc("File", file_doc_name)
	if file_doc.attached_to_doctype != BATCH_DOCTYPE or file_doc.attached_to_name != doc.name:
		frappe.throw(_("上传文件与当前对账批次不匹配。"), frappe.PermissionError)
	if any(row.file == file_doc.file_url for row in doc.get(CHILD_FIELD) or []):
		return {"deleted": False}
	frappe.delete_doc("File", file_doc.name, ignore_permissions=True)
	return {"deleted": True}


@frappe.whitelist()
def get_latest_fulfillment_bill(cost_center, period=None, page=1):
	if not cost_center:
		return {"available": False}
	if period and period != "all" and not re.fullmatch(r"\d{6}", str(period)):
		frappe.throw(_("费用周期格式无效。"))
	source = _latest_fulfillment_source(cost_center)
	if not source:
		return {"available": False}
	file_row, snapshot = source["file"], source["snapshot"]
	if not snapshot or (file_row.file_hash and snapshot.source_file_hash != file_row.file_hash):
		return {"available": False, "pending": True, "source_file": file_row.original_file_name}
	payload = json.loads(snapshot.workbook_json)
	all_rows = []
	for sheet in payload.get("sheets", []):
		if sheet.get("name") not in {"揽收及退回服务费", "第三方揽收入库贴标服务费"}:
			continue
		for row in sheet.get("rows", [])[1:]:
			values = row.get("values") or []
			if not any(value is not None and str(value).strip() for value in values):
				continue
			is_waybill = sheet["name"] == "揽收及退回服务费"
			all_rows.append({
				"sheet": sheet["name"],
				"fee_period": _text(values[0]) or "",
				"payment_initiated_at": str(values[1] or ""),
				"billed_at": str(values[2] or ""),
				"fee_type": str(values[3] or ""),
				"reference": str(values[4] or ""),
				"reference_type": "运单号" if is_waybill else "SKU ID",
				"operation_at": str(values[7] or "") if is_waybill else str(values[5] or ""),
				"amount": str(values[5] if is_waybill else values[6]),
				"currency": str(values[6] if is_waybill else values[7]),
			})
	periods = sorted({row["fee_period"] for row in all_rows}, reverse=True)
	selected = str(period) if period else (periods[0] if periods else "all")
	selected_rows = [row for row in all_rows if selected == "all" or row["fee_period"] == selected]
	selected_rows.sort(key=lambda row: (row["billed_at"], row["reference"]), reverse=True)
	currency = selected_rows[0]["currency"] if selected_rows else (all_rows[0]["currency"] if all_rows else "CNY")
	fee_types = defaultdict(lambda: {"count": 0, "amount": Decimal("0")})
	for row in selected_rows:
		fee_types[row["fee_type"]]["count"] += 1
		fee_types[row["fee_type"]]["amount"] += Decimal(row["amount"])
	page_length = 50
	page = max(1, cint(page))
	page_count = max(1, (len(selected_rows) + page_length - 1) // page_length)
	page = min(page, page_count)
	return {
		"available": True,
		"source_file": file_row.original_file_name,
		"source_batch": file_row.parent,
		"uploaded_at": str(file_row.uploaded_at or ""),
		"periods": periods,
		"period": selected,
		"all_rows": len(all_rows),
		"row_count": len(selected_rows),
		"currency": currency,
		"total_amount": str(sum((item["amount"] for item in fee_types.values()), Decimal("0"))),
		"fee_types": [
			{"name": name, "count": item["count"], "amount": str(item["amount"])}
			for name, item in sorted(fee_types.items())
		],
		"page": page,
		"page_count": page_count,
		"rows": selected_rows[(page - 1) * page_length:page * page_length],
	}


@frappe.whitelist()
def get_batches():
	frappe.has_permission(BATCH_DOCTYPE, "read", throw=True)
	rows = frappe.get_list(
		BATCH_DOCTYPE,
		fields=[
			"name",
			"start_date",
			"end_date",
			"cost_center",
			"status",
			"file_count",
			"remarks",
			"creation",
			"modified",
			"owner",
		],
		order_by="creation desc, name desc",
		limit_page_length=200,
	)
	cutoff = _editable_cutoff()
	return [{**row, **_lock_details(row, cutoff)} for row in rows]


@frappe.whitelist()
def get_batch(name):
	batch = _batch_payload(_get_batch_doc(name, "read"))
	for file in batch["files"]:
		if file["file_type"] == FREIGHT_PAYMENT_FILE_TYPE and file["file_url"]:
			file["paid_totals"] = _saved_freight_payment_totals(batch["name"], file["file_url"])
	return batch


@frappe.whitelist(methods=["POST"])
def unlock_batch(name):
	doc = _get_batch_doc(name, "write")
	return _grant_unlock(doc.name) if _lock_details(doc)["requires_unlock"] else {}


@frappe.whitelist()
def save_batch(
	name=None,
	start_date=None,
	end_date=None,
	cost_center=None,
	remarks=None,
	file_metadata=None,
	unlock_token=None,
):
	start_date = _day_boundary(start_date)
	end_date = _day_boundary(end_date, end_of_day=True)
	_check_date_range(start_date, end_date)
	if name:
		doc = _get_batch_doc(name, "write", for_update=True)
		_require_unlocked(doc, unlock_token)
		was_locked = _lock_details(doc)["requires_unlock"]
	else:
		frappe.has_permission(BATCH_DOCTYPE, "create", throw=True)
		doc = frappe.new_doc(BATCH_DOCTYPE)
		was_locked = False

	doc.start_date = start_date or None
	doc.end_date = end_date or None
	if not cost_center:
		frappe.throw(_("请选择代表Temu店铺的成本中心。"))
	doc.cost_center = cost_center
	doc.remarks = remarks or ""
	rows_by_name = {row.name: row for row in doc.get(CHILD_FIELD) or []}
	for values in _as_list(file_metadata):
		row = rows_by_name.get(values.get("name"))
		if not row:
			continue
		row.file_type = (values.get("file_type") or row.file_type or "").strip()
		if "display_name" in values:
			row.display_name = (values.get("display_name") or "").strip()
		row.sort_order = cint(values.get("sort_order")) or row.idx
		row.notes = values.get("notes") or ""

	_sync_summary(doc)
	if doc.is_new():
		doc.insert()
	else:
		doc.save()
	payload = _batch_payload(doc)
	if payload["requires_unlock"] and not was_locked:
		payload.update(_grant_unlock(doc.name))
	return payload


@frappe.whitelist()
def register_file(batch_name, file_doc_name, row_name=None, file_type=None, display_name=None, sort_order=0, notes=None,
	confirm_missing=0, unlock_token=None):
	doc = _get_batch_doc(batch_name, "write", for_update=True)
	_require_unlocked(doc, unlock_token)
	file_doc = frappe.get_doc("File", file_doc_name)
	if file_doc.attached_to_doctype != BATCH_DOCTYPE or file_doc.attached_to_name != doc.name:
		frappe.throw(_("上传文件与当前对账批次不匹配。"), frappe.PermissionError)
	if not (file_doc.file_name or "").lower().endswith(".xlsx"):
		frappe.throw(_("这里只允许保存 XLSX 文件。"))
	if not cint(file_doc.is_private):
		frappe.throw(_("对账文件必须使用私有文件存储。"))
	if file_type == FULFILLMENT_FILE_TYPE:
		preview = _check_fulfillment_file(doc, file_doc)
		if preview["missing_rows"] and not cint(confirm_missing):
			frappe.throw(_("新账单缺少上一版的 {0} 条费用，请确认下载的是完整累计账单。").format(preview["missing_rows"]))
	elif file_type in SOURCE_ONLY_VALIDATORS:
		try:
			workbook = load_workbook(Path(file_doc.get_full_path()), read_only=True, data_only=True)
		except Exception:
			frappe.throw(_("无法读取 {0} 的 XLSX 文件：{1}").format(file_type, file_doc.file_name))
		try:
			SOURCE_ONLY_VALIDATORS[file_type](workbook)
		finally:
			workbook.close()

	row = None
	if row_name:
		row = next((item for item in doc.get(CHILD_FIELD) or [] if item.name == row_name), None)
		if not row:
			frappe.throw(_("需要替换的文件记录不存在。"))
	old_file_url = row.file if row else None
	if not row:
		row = doc.append(CHILD_FIELD, {})

	row.file_type = (file_type or Path(file_doc.file_name).stem or _("未命名文件")).strip()
	row.display_name = (display_name if display_name is not None else row.display_name or "").strip()
	row.file = file_doc.file_url
	row.original_file_name = file_doc.file_name
	row.file_size = cint(file_doc.file_size)
	row.file_hash = file_doc.content_hash
	row.sort_order = cint(sort_order) or len(doc.get(CHILD_FIELD) or [])
	row.uploaded_at = file_doc.creation or now_datetime()
	row.uploaded_by = file_doc.owner or frappe.session.user
	row.notes = notes or ""

	_sync_summary(doc)
	doc.save()
	if old_file_url:
		_delete_attached_file(
			doc.name,
			old_file_url,
			exclude_file_name=file_doc.name,
		)
	return _batch_payload(doc)


@frappe.whitelist()
def delete_batch_file(batch_name, row_name, unlock_token=None):
	doc = _get_batch_doc(batch_name, "write", for_update=True)
	_require_unlocked(doc, unlock_token)
	row = next((item for item in doc.get(CHILD_FIELD) or [] if item.name == row_name), None)
	if not row:
		frappe.throw(_("文件记录不存在或已经被删除。"))
	file_url = row.file
	file_type = row.file_type
	doc.remove(row)
	_sync_summary(doc)
	doc.save()
	if file_type in SOURCE_ONLY_VALIDATORS:
		frappe.db.delete(SNAPSHOT_DOCTYPE, {"reconciliation_batch": doc.name, "source_file_record": row_name})
	_delete_attached_file(doc.name, file_url)
	return _batch_payload(doc)


@frappe.whitelist()
def delete_batch(name, unlock_token=None):
	doc = _get_batch_doc(name, "delete", for_update=True)
	_require_unlocked(doc, unlock_token)
	from fengjing_app.fengjing_business.page.temu_managed_bookkee.temu_financial_importer import (
		delete_batch_data,
	)

	delete_batch_data(doc.name)
	file_names = frappe.get_all(
		"File",
		filters={"attached_to_doctype": BATCH_DOCTYPE, "attached_to_name": doc.name},
		pluck="name",
	)
	frappe.delete_doc(BATCH_DOCTYPE, doc.name)
	for file_name in file_names:
		if frappe.db.exists("File", file_name):
			frappe.delete_doc("File", file_name, ignore_permissions=True)
	return {"name": name}


@frappe.whitelist()
def sync_batch_data(batch_name, force=0, unlock_token=None):
	doc = _get_batch_doc(batch_name, "write")
	_require_unlocked(doc, unlock_token)
	from fengjing_app.fengjing_business.page.temu_managed_bookkee.temu_financial_importer import (
		sync_batch_data as run_sync,
	)

	return run_sync(doc.name, force=bool(cint(force)))
