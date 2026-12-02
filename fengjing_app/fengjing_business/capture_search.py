import json
from unicodedata import normalize


SKU_SEARCH_KEYS = ("name", "name_zh", "sku", "sku_id", "skuId", "skuCode", "seller_sku", "sellerSku",
	"offer_id", "offerId", "article", "articleNumber")


def json_object(value):
	try:
		data = json.loads(value or "{}")
	except (TypeError, ValueError):
		return {}
	return data if isinstance(data, dict) else {}


def object_rows(rows):
	return [row for row in rows if isinstance(row, dict)] if isinstance(rows, list) else []


def variant_search_values(rows):
	for row in object_rows(rows):
		for key in SKU_SEARCH_KEYS:
			yield row.get(key)


def search_text(values):
	terms = (normalize("NFKC", str(value)).strip().casefold() for value in values if type(value) in (str, int))
	return "\n".join(dict.fromkeys(term for term in terms if term))


def search_pattern(keyword):
	value = search_text([keyword]).replace("\\", "\\\\").replace("%", "\\%").replace("_", "\\_")
	return f"%{value}%"
