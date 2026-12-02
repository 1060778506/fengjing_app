import base64
import csv
import hashlib
import io
import json
from decimal import Decimal, InvalidOperation
from zipfile import BadZipFile, ZipFile

import frappe
from openpyxl import load_workbook
from openpyxl.utils.cell import range_to_tuple
from openpyxl.utils.exceptions import InvalidFileException


MAX_TEMPLATE_BYTES = 8 * 1024 * 1024
MAX_WORKBOOK_BYTES = 64 * 1024 * 1024
MAX_COLUMNS = 512
MAX_OPTIONS = 10000
REPORT_COLUMNS = {
	"№", "序号", "编号（行）", "错误", "缺点", "警告", "errors", "warnings", "ошибки", "недочеты", "недочёты",
}
OZON_FIELD_DEFAULTS = (
	("attr_85", "品牌", ("无", "无品牌", "No brand", "Без бренда")),
	("attr_4389", "原产国", ("中国", "China", "Китай")),
	("attr_11650", "原厂包装数量", ("1",)),
	("review_promo", "加速评价收集", ("否", "No", "Нет")),
	("attr_23536", "需要标记代码", ("Нет",)),
)


def _label(value):
	return " ".join(str(value or "").strip().rstrip("*").split())


def with_ozon_field_defaults(fields):
	result = []
	for field in fields:
		options = field.get("options", [])
		for key, label, defaults in OZON_FIELD_DEFAULTS:
			if field["key"] == key or field["label"] == label:
				value = next((value for value in defaults if value in options), defaults[0])
				field = {**field, "default_value": value}
				break
		result.append(field)
	return result


def _metadata(workbook, config_sheet):
	if "info" in workbook:
		parts = next(workbook["info"].iter_rows(max_row=1, max_col=MAX_COLUMNS, values_only=True))
	elif config_sheet:
		rows = config_sheet.iter_rows(max_row=60, max_col=MAX_COLUMNS, values_only=True)
		parts = next((row[1:] for row in rows if row[0] == "XLS_TEMPLATE_INFO_BASE64"), ())
	else:
		parts = ()
	try:
		data = json.loads(base64.b64decode("".join(part for part in parts if isinstance(part, str))))
	except (ValueError, UnicodeError):
		return {}
	if not isinstance(data, dict):
		return {}
	return {key: value for key, value in data.items() if key not in {"attributes", "additional_column_by_name"}
		or isinstance(value, dict)}


def _validation_options(workbook, sheet, formula):
	value = (formula or "").removeprefix("=")
	if value.startswith('"') and value.endswith('"'):
		return next(csv.reader([value[1:-1]]), [])
	named_range = sheet.defined_names.get(value) or workbook.defined_names.get(value)
	if named_range:
		if named_range.type != "RANGE":
			return []
		value = named_range.attr_text
	try:
		sheet_name, (col1, row1, col2, row2) = range_to_tuple(value)
	except (TypeError, ValueError):
		return []
	if sheet_name not in workbook or not all((col1, row1, col2, row2)):
		return []
	if (col2 - col1 + 1) * (row2 - row1 + 1) > MAX_OPTIONS:
		return []
	return [value for row in workbook[sheet_name].iter_rows(
		min_col=col1, max_col=col2, min_row=row1, max_row=row2, values_only=True,
	) for value in row if value is not None]


def _fields(workbook, sheet, header_row, data_row, metadata):
	standard = {_label(name).casefold(): key for key, name in metadata.get("additional_column_by_name", {}).items()}
	attributes = {}
	for item in metadata.get("attributes", {}).values():
		if not isinstance(item, dict):
			continue
		for name in (item.get("Name"), item.get("LongName")):
			if name:
				attributes[_label(name).casefold()] = item
	validations = {}
	for rule in sheet.data_validations.dataValidation:
		for area in rule.sqref.ranges:
			if area.min_row <= data_row <= area.max_row:
				for column in range(area.min_col, min(area.max_col, MAX_COLUMNS) + 1):
					validations[column] = rule

	fields, seen = [], set()
	for column in range(1, sheet.max_column + 1):
		header = sheet.cell(header_row, column).value
		label = _label(header)[:160]
		normalized = label.casefold()
		if not label or normalized in REPORT_COLUMNS:
			continue
		attr = attributes.get(normalized, {})
		standard_key = standard.get(normalized)
		key = standard_key or (f"attr_{attr['ID']}" if attr.get("ID") else
			"field_" + hashlib.sha256(normalized.encode()).hexdigest()[:20])
		if key in seen:
			key += f"_{column}"
		seen.add(key)
		marker = str(sheet.cell(header_row + 1, column).value or "").casefold()
		hint = str(sheet.cell(header_row + 2, column).value or "").strip().split(" https://", 1)[0][:2500]
		rule = validations.get(column)
		kind = {"Integer": "integer", "Decimal": "number", "multiline": "multiline"}.get(attr.get("Type"), "text")
		if rule and rule.type in ("whole", "decimal") and standard_key not in ("sku", "barcode"):
			kind = "integer" if rule.type == "whole" else "number"
		options = _validation_options(workbook, sheet, rule.formula1) if rule and rule.type == "list" else []
		if not options:
			options = [item.get("Value") for item in attr.get("LookupData", {}).get("Values", {}).values()]
		choices = list(dict.fromkeys(str(option).strip() for option in options if option is not None and str(option).strip()))
		field = {
			"key": key, "label": label, "kind": kind, "column": column,
			"required": str(header).strip().endswith("*") or bool(attr.get("IsRequired")) or
				any(text in marker for text in ("必填", "required", "обязатель")),
		}
		if hint:
			field["hint"] = hint
		if choices:
			field["options"] = choices[:MAX_OPTIONS]
		if attr.get("IsCollection") or "多项选择" in marker:
			field["multiple"] = True
		if standard_key == "desc_type" and metadata.get("name") in choices:
			field["default_value"] = metadata["name"]
		fields.append(field)
	return with_ozon_field_defaults(fields)


def _product_sheet(workbook):
	config_sheet = workbook["configs"] if "configs" in workbook else None
	config = {row[0]: row[1] for row in config_sheet.iter_rows(max_row=60, max_col=2, values_only=True)} if config_sheet else {}
	metadata = _metadata(workbook, config_sheet)
	category_id = str(config.get("DESCRIPTION_CATEGORY_ID") or metadata.get("description_category_id") or "").strip()
	metadata["description_category_id"] = (
		category_id if category_id.isascii() and category_id.isdecimal() and len(category_id) <= 20 else None
	)
	sheet_name = metadata.get("additional_column_by_name", {}).get("list_name")
	sheet = next((workbook[name] for name in (sheet_name, "模板", "Шаблон", "Template")
		if name in workbook.sheetnames), None)
	header_row = config.get("PRODUCTS_TITLE_ROW_INDEX") or 2
	data_row = config.get("PRODUCTS_FIRST_DATA_ROW_INDEX") or 5
	if (sheet is None or sheet.max_column > MAX_COLUMNS
		or not str(header_row).isdigit() or not str(data_row).isdigit()
		or not 1 <= int(header_row) < int(data_row) <= 100):
		frappe.throw("未找到可读取的 Ozon 商品模板工作表。")
	return sheet, int(header_row), int(data_row), metadata


def read_ozon_template(upload):
	filename = str(upload.filename or "").replace("\\", "/").rsplit("/", 1)[-1]
	if not filename.lower().endswith(".xlsx"):
		frappe.throw("请选择 Ozon 导出的 .xlsx 模板。")
	content = upload.read(MAX_TEMPLATE_BYTES + 1)
	if len(content) > MAX_TEMPLATE_BYTES:
		frappe.throw("Ozon 模板文件最大为 8 MB。")
	try:
		with ZipFile(io.BytesIO(content)) as archive:
			if sum(entry.file_size for entry in archive.infolist()) > MAX_WORKBOOK_BYTES:
				frappe.throw("Ozon 模板解压后过大。")
		workbook = load_workbook(io.BytesIO(content), data_only=True, keep_links=False)
	except (BadZipFile, InvalidFileException, KeyError, OSError, ValueError, SyntaxError):
		frappe.throw("无法读取 Excel 文件，请重新下载 Ozon 模板后上传。")
	try:
		sheet, header_row, data_row, metadata = _product_sheet(workbook)
		fields = _fields(workbook, sheet, header_row, data_row, metadata)
		offer_labels = {"货号", "артикул", "offer id", "sku number"}
		if not fields or not any(field["key"] == "offer_id" or field["label"].casefold() in offer_labels for field in fields):
			frappe.throw("模板缺少 Ozon 商品货号字段，请上传商品发布模板。")
		return {
			"filename": filename[:200], "category": str(metadata.get("name") or "")[:160],
			"description_category_id": metadata.get("description_category_id"),
			"fields": fields,
		}, content
	finally:
		workbook.close()


def get_saved_template_category_id(content):
	workbook = load_workbook(io.BytesIO(content), data_only=True, keep_links=False)
	try:
		_, _, _, metadata = _product_sheet(workbook)
		return metadata.get("description_category_id")
	finally:
		workbook.close()


def export_ozon_template(content, sku_values):
	workbook = load_workbook(io.BytesIO(content), data_only=False)
	try:
		sheet, header_row, data_row, metadata = _product_sheet(workbook)
		fields = _fields(workbook, sheet, header_row, data_row, metadata)
		sequential = next((cell.column for cell in sheet[header_row] if _label(cell.value) in ("№", "序号", "编号（行）")), None)
		for index, values in enumerate(sku_values, 1):
			row = data_row + index - 1
			if sequential:
				sheet.cell(row, sequential).value = index
			for field in fields:
				value = values.get(field["key"], field.get("default_value", ""))
				cell = sheet.cell(row, field["column"])
				if value == "":
					if cell.data_type != "f":
						cell.value = None
				elif field["kind"] in ("integer", "number"):
					try:
						number = Decimal(value)
					except InvalidOperation:
						number = None
					if number is None or not number.is_finite() or (
						field["kind"] == "integer" and number != number.to_integral_value()
					):
						frappe.throw(f"第 {index} 个 SKU 的「{field['label']}」需要填写有效数字。")
					cell.value = number
				else:
					if len(value) > 32767:
						frappe.throw(f"第 {index} 个 SKU 的「{field['label']}」超过 Excel 单元格长度限制。")
					cell.value = value
					cell.data_type = "s"

		editable_columns = {field["column"] for field in fields}
		first_unused = data_row + len(sku_values)
		for row in sheet.iter_rows(min_row=first_unused, max_row=sheet.max_row):
			for cell in row:
				if cell.column in editable_columns and cell.data_type != "f" and cell.value is not None:
					cell.value = None
		output = io.BytesIO()
		workbook.save(output)
		return output.getvalue()
	finally:
		workbook.close()
