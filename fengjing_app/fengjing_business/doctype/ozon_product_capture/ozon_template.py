import base64
import csv
import hashlib
import io
import json
import re
from decimal import ROUND_HALF_UP, Decimal, InvalidOperation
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
OFFER_LABELS = {"货号", "商品货号", "卖家货号", "артикул", "артикул продавца", "offer id", "offer_id", "seller sku", "sku number"}
OZON_FIELD_DEFAULTS = (
	("attr_85", "品牌", ("无品牌", "No brand", "Без бренда", "无")),
	("attr_4389", "原产国", ("中国", "China", "Китай")),
	("attr_11650", "原厂包装数量", ("1",)),
	("review_promo", "加速评价收集", ("否", "No", "Нет")),
	("attr_23536", "需要标记代码", ("Нет",)),
)
WARRANTY_LABELS = {"担保", "保修", "гарантия", "warranty"}
NO_WARRANTY_OPTIONS = (
	"无担保", "无保修", "没有担保", "без гарантии", "нет гарантии", "гарантия отсутствует", "no warranty", "no guarantee",
	"无", "нет", "no",
)
PACKAGE_QUANTITY_LABEL = re.compile(r"(?:每包数量|количество в упаковке|quantity per pack)(?:\s*[,，]\s*(?:pcs\.?|件|шт\.?))?")


def _label(value):
	return " ".join(str(value or "").strip().rstrip("*＊").split())


def ozon_pack_or_warranty_field(field):
	label = _label(field["label"]).casefold()
	if field["key"] == "attr_8513" or PACKAGE_QUANTITY_LABEL.fullmatch(label):
		return "package_quantity"
	if label in WARRANTY_LABELS:
		return "warranty"
	return ""


def _standard_field(fields, key, label):
	return next((field for field in fields if field["key"] == key), None) or next(
		(field for field in fields if field["label"].startswith(label)), None,
	)


def ozon_template_media_role(field):
	if field.get("sheet"):
		return ""
	key = field["key"]
	label = field["label"].casefold()
	if key == "picture" or label.startswith(("主图链接", "ссылка на главное фото", "main image link")):
		return "primary"
	if key == "pictures" or label.startswith(("附加图片链接", "ссылки на дополнительные фото", "additional image links")):
		return "additional"
	if key == "attr_11254" or any(text in label for text in ("富内容", "rich-контент", "rich content")):
		return "rich"
	return ""


def with_ozon_field_defaults(fields):
	main_fields = [field for field in fields if not field.get("sheet")]
	price = _standard_field(main_fields, "price", "最高价格")
	old_price = _standard_field(main_fields, "old_price", "划线价")
	result = []
	for field in fields:
		context = f"{field.get('sheet') or ''} {field['label']}"
		if not field.get("source_key") and re.search(r"视频|видео|video", context, re.I) and re.search(
			r"链接|ссылк|\b(?:link|url)\b", field["label"], re.I,
		):
			field = {**field, "video_kind": "cover" if re.search(r"封面|обложк|cover", context, re.I) else "video"}
		options = field.get("options") or []
		preset = ozon_pack_or_warranty_field(field)
		if preset == "package_quantity":
			field = {**field, "default_value": "1"}
		elif preset == "warranty" and field.get("kind") not in {"integer", "number"}:
			choices = {_label(option).casefold(): option for option in options}
			value = next((choices[option] for option in NO_WARRANTY_OPTIONS if option in choices), None) if choices else "无担保"
			if value is not None:
				field = {**field, "default_value": value}
		if field.get("sheet"):
			result.append(field)
			continue
		if price and field is old_price:
			field = {**field, "source_key": price["key"], "price_multiplier": 2}
		if role := ozon_template_media_role(field):
			field = {**field, "media_role": role}
		for key, label, defaults in OZON_FIELD_DEFAULTS:
			if field["key"] == key or field["label"] == label:
				value = next((value for value in defaults if value in options), defaults[0])
				field = {**field, "default_value": value}
				break
		result.append(field)
	return result


def combine_ozon_rich_content(value, image_urls, sku_index, field_label):
	raw = value.strip()
	if raw:
		if raw.startswith("```") and raw.endswith("```"):
			raw = raw.removeprefix("```").removeprefix("json").removesuffix("```").strip()
		try:
			document = json.loads(raw)
			if not isinstance(document, dict) or float(document.get("version", 0)) not in (0.2, 0.3):
				raise ValueError
			content = document["content"]
			if not isinstance(content, list):
				raise ValueError
			for widget in content:
				if not isinstance(widget, dict):
					raise ValueError
				# Some AI responses use "widget" in place of "widgetName".
				if "widgetName" not in widget and "widget" in widget:
					widget["widgetName"] = widget.pop("widget")
				if not isinstance(widget.get("widgetName"), str) or not widget["widgetName"].strip():
					raise ValueError
		except (KeyError, TypeError, ValueError):
			frappe.throw(f"第 {sku_index} 个 SKU 的「{field_label}」需要填写有效的 Ozon 富内容 JSON。")
	else:
		document = {"version": 0.3, "content": []}
		content = document["content"]
	for widget in content:
		if widget["widgetName"] != "raTextBlock":
			continue
		for key, defaults in (
			("title", {"size": "size5", "color": "color1"}),
			("text", {"size": "size2", "color": "color1", "align": "left"}),
		):
			part = widget.get(key)
			if isinstance(part, str):
				paragraphs = [line.strip() for line in part.splitlines() if line.strip()]
				if paragraphs:
					widget[key] = {"content": paragraphs, **defaults}
				else:
					widget.pop(key)
			elif isinstance(part, dict):
				widget[key] = {**defaults, **part}
		for key, default in (("theme", "default"), ("padding", "type2"), ("gapSize", "m")):
			widget.setdefault(key, default)
	existing_urls = {
		block["img"].get(key) for widget in content if isinstance(widget.get("blocks"), list)
		for block in widget["blocks"] if isinstance(block, dict) and isinstance(block.get("img"), dict)
		for key in ("src", "srcMobile") if isinstance(block["img"].get(key), str)
	}
	for url in dict.fromkeys(image_urls):
		if url not in existing_urls:
			content.append({"widgetName": "raShowcase", "type": "billboard", "blocks": [{"img": {"src": url, "srcMobile": url}}]})
	document["version"] = 0.3 if image_urls else float(document["version"])
	return json.dumps(document, ensure_ascii=False, separators=(",", ":")) if content else ""


def update_ozon_old_price(fields, values):
	for field in fields:
		if not field.get("price_multiplier"):
			continue
		price = values.get(field["source_key"], "").strip()
		if not price:
			values[field["key"]] = ""
			continue
		try:
			amount = Decimal(price)
			if not amount.is_finite() or amount < 0:
				raise InvalidOperation
			values[field["key"]] = format((amount * field["price_multiplier"]).quantize(
				Decimal("0.01"), rounding=ROUND_HALF_UP,
			), "f")
		except InvalidOperation:
			frappe.throw("最高价格需要填写有效的非负数字。")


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
		label = _label(header)
		normalized = label.casefold()
		attr = attributes.get(normalized, {})
		standard_key = standard.get(normalized)
		marker = str(sheet.cell(header_row + 1, column).value or "").casefold()
		marker_required = any(text in marker for text in ("必填", "required", "обязатель")) and not any(
			text in marker for text in ("非必填", "not required", "необязатель")
		)
		required = str(header).strip().endswith(("*", "＊")) or bool(attr.get("IsRequired")) or marker_required
		if not label and required:
			frappe.throw(f"Ozon 模板的「{sheet.title}」第 {column} 列标为必填，但缺少字段标题。")
		if not label or (normalized in REPORT_COLUMNS and not attr and not standard_key and not required):
			continue
		key = standard_key or (f"attr_{attr['ID']}" if attr.get("ID") else
			"field_" + hashlib.sha256(normalized.encode()).hexdigest()[:20])
		while key in seen:
			key += f"_{column}"
		seen.add(key)
		hint = str(sheet.cell(header_row + 2, column).value or "").strip().split(" https://", 1)[0][:2500]
		rule = validations.get(column)
		kind = {"Integer": "integer", "Decimal": "number", "multiline": "multiline"}.get(attr.get("Type"), "text")
		if rule and rule.type in ("whole", "decimal") and standard_key not in ("sku", "barcode", "offer_id") and normalized not in OFFER_LABELS:
			kind = "integer" if rule.type == "whole" else "number"
		options = _validation_options(workbook, sheet, rule.formula1) if rule and rule.type == "list" else []
		if not options:
			options = [item.get("Value") for item in attr.get("LookupData", {}).get("Values", {}).values()]
		choices = list(dict.fromkeys(str(option).strip() for option in options if option is not None and str(option).strip()))
		field = {
			"key": key, "label": label[:160], "kind": kind, "column": column,
			"required": required,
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
	return fields


def _template_config(workbook):
	sheet = workbook["configs"] if "configs" in workbook else None
	values = {row[0]: row[1] for row in sheet.iter_rows(max_row=60, max_col=2, values_only=True)} if sheet else {}
	return sheet, values


def _product_sheet(workbook):
	config_sheet, config = _template_config(workbook)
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


def _offer_field(fields):
	return next((field for field in fields
		if field["key"] == "offer_id" or field["label"].casefold() in OFFER_LABELS), None)


def _workbook_fields(workbook, product_sheet, header_row, data_row, metadata):
	fields = _fields(workbook, product_sheet, header_row, data_row, metadata)
	offer = _offer_field(fields)
	if not offer:
		frappe.throw("模板缺少 Ozon 商品货号字段，请上传商品发布模板。")

	_, config = _template_config(workbook)
	sheet_header = config.get("PRODUCTS_COMPLEX_ATTR_TITLE_ROW_INDEX") or header_row
	sheet_data_row = config.get("PRODUCTS_COMPLEX_ATTR_DATA_ROW_INDEX") or data_row
	sheets = [(product_sheet, header_row, data_row)]
	for sheet in workbook.worksheets:
		if sheet is product_sheet or sheet.sheet_state != "visible":
			continue
		if not str(sheet_header).isdigit() or not str(sheet_data_row).isdigit() or not 1 <= int(sheet_header) < int(sheet_data_row) <= 100:
			frappe.throw("Ozon 模板的附加工作表行号无效。")
		header, first_row = int(sheet_header), int(sheet_data_row)
		if not any(_label(cell.value).casefold() in {*OFFER_LABELS, offer["label"].casefold()} for cell in sheet[header]):
			continue
		if sheet.max_column > MAX_COLUMNS:
			frappe.throw(f"Ozon 模板的「{sheet.title}」工作表列数超过可读取范围。")
		sheet_fields = _fields(workbook, sheet, header, first_row, metadata)
		sheet_offer = _offer_field(sheet_fields)
		if not sheet_offer:
			frappe.throw(f"Ozon 模板的「{sheet.title}」工作表缺少商品货号。")
		prefix = "sheet_" + hashlib.sha256(sheet.title.encode()).hexdigest()[:16] + "_"
		for field in sheet_fields:
			if field is sheet_offer:
				field["source_key"] = offer["key"]
			field.update(key=prefix + field["key"], sheet=sheet.title)
			fields.append(field)
		sheets.append((sheet, header, first_row))
	return with_ozon_field_defaults(fields), sheets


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
		fields, _ = _workbook_fields(workbook, sheet, header_row, data_row, metadata)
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


def _write_sku_row(sheet, row, fields, values, index):
	for field in fields:
		value = values.get(field["key"], field.get("default_value", ""))
		if field.get("source_key") and not field.get("price_multiplier"):
			value = values.get(field["source_key"], "")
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


def export_ozon_template(content, sku_values, template_fields=None):
	workbook = load_workbook(io.BytesIO(content), data_only=False)
	try:
		product_sheet, header_row, data_row, metadata = _product_sheet(workbook)
		fields, sheets = _workbook_fields(workbook, product_sheet, header_row, data_row, metadata)
		known_sheets = {field.get("sheet") for field in template_fields} if template_fields is not None else None
		sku_values = [dict(values) for values in sku_values]
		for values in sku_values:
			update_ozon_old_price(fields, values)
		for sheet, header, first_row in sheets:
			sheet_name = None if sheet is product_sheet else sheet.title
			if sheet_name and known_sheets is not None and sheet_name not in known_sheets:
				continue
			sheet_fields = [field for field in fields if field.get("sheet") == sheet_name]
			editable_columns = {field["column"] for field in sheet_fields}
			content_keys = {field["key"] for field in sheet_fields if not field.get("source_key")}
			sequential = next((cell.column for cell in sheet[header] if _label(cell.value) in ("№", "序号", "编号（行）")), None)
			row = first_row
			for index, values in enumerate(sku_values, 1):
				if sheet_name and not any(values.get(key, "").strip() for key in content_keys):
					continue
				if sequential:
					sheet.cell(row, sequential).value = row - first_row + 1
				_write_sku_row(sheet, row, sheet_fields, values, index)
				row += 1
			for cells in sheet.iter_rows(min_row=row, max_row=sheet.max_row):
				for cell in cells:
					if cell.column in editable_columns and cell.data_type != "f" and cell.value is not None:
						cell.value = None
		output = io.BytesIO()
		workbook.save(output)
		return output.getvalue()
	finally:
		workbook.close()
