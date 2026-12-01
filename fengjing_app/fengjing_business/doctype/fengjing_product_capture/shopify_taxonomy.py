import gzip
import re
from collections import defaultdict
from functools import lru_cache
from math import log1p
from pathlib import Path
from unicodedata import normalize


# Shopify's v2026-10 English and Simplified Chinese category release assets.
# https://github.com/Shopify/product-taxonomy/releases/tag/v2026-10
CHINESE = re.compile(r"[\u3400-\u9fff]")
PAGE_SIZE = 40
CATEGORY_ID_PREFIX = "gid://shopify/TaxonomyCategory/"
AI_CATEGORY_LIMIT = 10
ENGLISH_STOP_WORDS = {"and", "for", "with", "the", "set", "other", "new", "product", "type", "piece", "pack"}
CHINESE_RUN = re.compile(r"[\u3400-\u9fff]+")
CHINESE_SEARCH_MODIFIERS = re.compile(r"准备|上传|独立站|可拆卸|可调节|高品质|多功能|通用款|(?:这|该|本)[款件个]|商品|产品")


@lru_cache(maxsize=2)
def category_paths(locale):
	paths = {}
	pathname = Path(__file__).with_name(f"shopify_categories_2026-10.{locale}.txt.gz")
	with gzip.open(pathname, "rt", encoding="utf-8-sig") as source:
		for line in source:
			if line.startswith(CATEGORY_ID_PREFIX):
				category_id, path = line.split(" : ", 1)
				paths[category_id.rstrip()] = path.strip()
	return paths


def category_lineage(category_id):
	"""Return the requested category followed by its known parents."""
	paths = category_paths("en")
	lineage = [category_id]
	while " > " in paths.get(category_id, ""):
		parent = category_id.rsplit("-", 1)[0]
		if paths.get(parent) != paths[category_id].rsplit(" > ", 1)[0]:
			break
		lineage.append(parent)
		category_id = parent
	return lineage


@lru_cache(maxsize=1)
def category_children():
	children = defaultdict(list)
	for category_id, path in category_paths("en").items():
		parent = category_id.rsplit("-", 1)[0] if " > " in path else ""
		children[parent].append(category_id)
	return dict(children)


def _category_terms(text):
	text = normalize("NFKC", text).casefold()
	words = {word.removesuffix("s") if len(word) > 3 and not word.endswith("ss") else word
		for word in re.findall(r"[a-z]{3,}", text)}
	terms = words - ENGLISH_STOP_WORDS
	for phrase in CHINESE_RUN.findall(text):
		terms.update(phrase[start:start + width] for width in (2, 3) for start in range(len(phrase) - width + 1))
		# Related Chinese terms can share a distinctive character without sharing a whole word.
		terms.update(phrase)
	return terms


@lru_cache(maxsize=1)
def _ai_category_index():
	postings = defaultdict(list)
	chinese = category_paths("zh-CN")
	for category_id, en_path in category_paths("en").items():
		zh_path = chinese.get(category_id, en_path)
		leaf_names = f"{en_path.rsplit(' > ', 1)[-1]} {zh_path.rsplit(' > ', 1)[-1]}"
		for term in _category_terms(leaf_names):
			postings[term].append(category_id)
	return dict(postings)


def ai_category_candidates(text, selected=None):
	english = category_paths("en")
	chinese = category_paths("zh-CN")

	def row(category_id):
		return {"id": category_id, "name": chinese.get(category_id, english[category_id]), "name_en": english[category_id]}

	if selected in english:
		return {"selected": row(selected), "candidates": []}
	text = CHINESE_SEARCH_MODIFIERS.sub(" ", normalize("NFKC", text))
	text = CHINESE_RUN.sub(lambda match: match[0] if len(match[0]) > 1 else " ", text)
	terms = _category_terms(text)
	if not terms:
		return {"selected": None, "candidates": []}
	index = _ai_category_index()
	scores = defaultdict(float)
	chinese_tail = {phrase[-1] for phrase in CHINESE_RUN.findall(text) if 2 <= len(phrase) <= 6}
	for term in sorted(terms):
		matches = index.get(term, ())
		max_matches = 100 if len(term) == 1 else 1000
		if matches and len(matches) <= max_matches:
			weight = log1p(len(english) / len(matches))
			if len(term) == 1:
				weight *= 1.5 if term in chinese_tail else 0.45
			for category_id in matches:
				scores[category_id] += weight

	# Use the parent path to distinguish similar leaf names, such as garden and snow shovels.
	ids = sorted(scores, key=lambda category_id: (-scores[category_id], category_id))[:150]
	for category_id in ids:
		path = english[category_id].rsplit(" > ", 1)[0]
		local = chinese.get(category_id, path).rsplit(" > ", 1)[0]
		scores[category_id] += 1.25 * sum(len(term) > 1 for term in terms & _category_terms(f"{path} {local}"))
	ids.sort(key=lambda category_id: (-scores[category_id], category_id))
	return {"selected": None, "candidates": [row(category_id) for category_id in ids[:AI_CATEGORY_LIMIT]]}


def search_category_ids(search):
	query = search.casefold()
	terms = query.split()
	matches = []
	english = category_paths("en")
	chinese = category_paths("zh-CN")
	for category_id, path in english.items():
		localized = chinese.get(category_id, path)
		full_name = f"{path} {localized}".casefold()
		if all(term in full_name for term in terms):
			name = localized.rsplit(" > ", 1)[-1]
			leaf_names = f"{path.rsplit(' > ', 1)[-1]} {name}".casefold()
			matches.append((query not in (path.casefold(), localized.casefold()),
				not all(term in leaf_names for term in terms), len(name), name, category_id))
	return [match[-1] for match in sorted(matches)]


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
