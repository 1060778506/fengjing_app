import gzip
import re
from collections import defaultdict
from functools import lru_cache
from pathlib import Path


# Shopify's v2026-10 English and Simplified Chinese category release assets.
# https://github.com/Shopify/product-taxonomy/releases/tag/v2026-10
CHINESE = re.compile(r"[\u3400-\u9fff]")
PAGE_SIZE = 40


@lru_cache(maxsize=2)
def category_paths(locale):
	paths = {}
	pathname = Path(__file__).with_name(f"shopify_categories_2026-10.{locale}.txt.gz")
	with gzip.open(pathname, "rt", encoding="utf-8-sig") as source:
		for line in source:
			if line.startswith("gid://shopify/TaxonomyCategory/"):
				category_id, path = line.split(" : ", 1)
				paths[category_id.rstrip()] = path.strip()
	return paths


@lru_cache(maxsize=1)
def category_children():
	children = defaultdict(list)
	for category_id, path in category_paths("en").items():
		parent = category_id.rsplit("-", 1)[0] if " > " in path else ""
		children[parent].append(category_id)
	return dict(children)


def search_category_ids(search):
	terms = search.casefold().split()
	matches = []
	english = category_paths("en")
	chinese = category_paths("zh-CN")
	for category_id, path in english.items():
		localized = chinese.get(category_id, path)
		full_name = f"{path} {localized}".casefold()
		if all(term in full_name for term in terms):
			name = localized.rsplit(" > ", 1)[-1]
			leaf_names = f"{path.rsplit(' > ', 1)[-1]} {name}".casefold()
			matches.append((not all(term in leaf_names for term in terms), len(name), name, category_id))
	return [category_id for _, _, _, category_id in sorted(matches)]


def category_page(search, parent, offset):
	children = category_children()
	ids = search_category_ids(search) if search else children.get(parent, [])
	english = category_paths("en")
	chinese = category_paths("zh-CN")
	rows = []
	for category_id in ids[offset:offset + PAGE_SIZE]:
		path = chinese.get(category_id, english[category_id])
		rows.append({
			"id": category_id, "name": path.rsplit(" > ", 1)[-1],
			"fullName": path, "isLeaf": category_id not in children,
		})
	end = offset + len(rows)
	return {"rows": rows, "next_cursor": str(end) if end < len(ids) else None}
