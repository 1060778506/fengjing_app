import re
import struct
from pathlib import Path
from tempfile import SpooledTemporaryFile
from zipfile import ZIP_STORED, ZipFile
from zlib import compressobj, crc32

import frappe
from PIL import Image, ImageOps
from werkzeug.wrappers import Response
from werkzeug.wsgi import wrap_file

from .fengjing_product_capture import (
	DOCTYPE, MANUAL_PLATFORM, PRODUCT_IMAGE_GROUP, _images, _manual_image_groups, _uploaded_images, manual_sku_rows,
)


@frappe.whitelist(methods=["POST"])
def download_draft_images(names):
	names = frappe.parse_json(names)
	if not isinstance(names, list) or not names or any(not isinstance(name, str) or not name for name in names):
		frappe.throw("请选择要下载图片的商品组。")

	drafts = [frappe.get_doc(DOCTYPE, name) for name in dict.fromkeys(names)]
	for doc in drafts:
		doc.check_permission("read")
		if not doc.workbench_draft or doc.owner != frappe.session.user:
			frappe.throw("只能下载自己工作台草稿的图片。", frappe.PermissionError)
	if len({doc.draft_group for doc in drafts}) != 1:
		frappe.throw("请选择同一个商品组的草稿。")

	return _download_zip(lambda bundle: sum(_add_product(bundle, doc, index)
		for index, doc in enumerate(drafts, 1)), "这个商品组没有可下载的图片。")


@frappe.whitelist(methods=["POST"])
def download_product_images(name, groups):
	doc = frappe.get_doc(DOCTYPE, name)
	doc.check_permission("read")
	if doc.workbench_draft:
		frappe.throw("请使用草稿的图片下载功能。")
	groups = frappe.parse_json(groups)
	if not isinstance(groups, dict) or any(
		not isinstance(group, str) or not isinstance(entries, list)
		or not (PRODUCT_IMAGE_GROUP.fullmatch(group) if doc.platform == MANUAL_PLATFORM else group == "captured")
		for group, entries in groups.items()
	):
		frappe.throw("图片分组有误，请重新打开商品。")
	files = {row.name: row for row in _images(name)}
	uploads = _uploaded_images(frappe.request.files.getlist("images"), unique=False)
	if any(
		(type(entry) is int and not 0 <= entry < len(uploads))
		or (isinstance(entry, str) and entry not in files)
		or not (type(entry) is int or isinstance(entry, str))
		for entries in groups.values() for entry in entries
	):
		frappe.throw("有图片已变更，请重新打开商品后下载。")

	return _download_zip(lambda bundle: _add_current_images(bundle, doc, groups, files, uploads),
		"这款商品没有可下载的图片。")


def _download_zip(write_images, empty_message):
	archive = SpooledTemporaryFile(max_size=8 * 1024 * 1024)
	try:
		with ZipFile(archive, "w", compression=ZIP_STORED) as bundle:
			image_count = write_images(bundle)
		if not image_count:
			frappe.throw(empty_message)
		length = archive.tell()
		archive.seek(0)
		return Response(wrap_file(frappe.request.environ, archive), mimetype="application/zip",
			headers={"Content-Disposition": 'attachment; filename="product-images.zip"',
				"Content-Length": str(length), "Cache-Control": "private, no-store"},
			direct_passthrough=True)
	except Exception:
		archive.close()
		raise


def _safe_label(value, limit=60):
	return re.sub(r'[<>:"/\\|?*\x00-\x1f]', "_", value or "").strip(" .")[:limit].rstrip(" .")


def _add_current_images(bundle, doc, groups, files, uploads):
	title = _safe_label(doc.source_title_zh or doc.source_title) or "商品"
	folders = {"main": "主图", "detail": "详情", "review": "评论图", "captured": "采集图片"}
	sku_labels = {f"sku_{row['id']}": _safe_label(row["sku"]) for row in manual_sku_rows(doc) or []}
	sku_index = count = 0
	try:
		for group, entries in groups.items():
			if not entries:
				continue
			folder = folders.get(group)
			if folder is None:
				sku_index += 1
				folder = f"SKU/{sku_index:02d}-{sku_labels.get(group) or 'SKU'}"
			for index, entry in enumerate(entries, 1):
				path = f"{title}/{folder}/{index:02d}"
				if isinstance(entry, str):
					image = files[entry]
					bundle.write(_file_path(image), path + Path(image.file_name).suffix)
				else:
					content, _, suffix = uploads[entry]
					bundle.writestr(f"{path}.{suffix}", content)
				count += 1
	except OSError:
		frappe.throw(f"「{title}」的图片文件无法读取。")
	return count


def _add_product(bundle, doc, index):
	title = _safe_label(doc.source_title_zh or doc.source_title) or "商品"
	folder = f"{index:03d}-{title}"
	groups = _manual_image_groups(doc)
	folders = [("主图", groups.get("main", [])), ("详情", groups.get("detail", []))]
	if groups.get("review"):
		folders.append(("评论图", groups["review"]))
	for name in ("SKU", *(name for name, _ in folders)):
		bundle.writestr(f"{folder}/{name}/", b"")
	details = []
	count = 0
	try:
		for directory, images in folders:
			for number, image in enumerate(images, 1):
				path = _file_path(image)
				bundle.write(path, f"{folder}/{directory}/{number:02d}{Path(image['file_name']).suffix}")
				count += 1
				if directory == "详情":
					details.append(path)
		for number, row in enumerate(manual_sku_rows(doc) or [], 1):
			label = _safe_label(row["sku"]) or "SKU"
			for image in groups.get(f"sku_{row['id']}", []):
				path = _file_path(image)
				bundle.write(path, f"{folder}/SKU/{number:02d}-{label}{Path(image['file_name']).suffix}")
				count += 1
		if details:
			with bundle.open(f"{folder}/详情/完整详情页.png", "w", force_zip64=True) as target:
				_write_detail_png(target, details)
	except (OSError, Image.DecompressionBombError):
		frappe.throw(f"「{title}」的图片文件无法读取或拼接。")
	return count


def _file_path(image):
	return frappe.get_doc("File", image["name"]).get_full_path()


def _write_png_chunk(target, kind, data):
	target.write(struct.pack(">I", len(data)))
	target.write(kind)
	target.write(data)
	target.write(struct.pack(">I", crc32(data, crc32(kind))))


def _write_detail_png(target, paths):
	sizes = []
	for path in paths:
		with Image.open(path) as image:
			size = image.size
			if image.getexif().get(274) in (5, 6, 7, 8):
				size = size[::-1]
			sizes.append(size)
	width = max(w for w, _ in sizes)
	heights = [max(1, (h * width + w // 2) // w) for w, h in sizes]
	target.write(b"\x89PNG\r\n\x1a\n")
	_write_png_chunk(target, b"IHDR", struct.pack(">IIBBBBB", width, sum(heights), 8, 6, 0, 0, 0))

	# Encode strips a few rows at a time so a long page needs no full-size canvas.
	encoder = compressobj()
	stride = width * 4
	for path, height in zip(paths, heights):
		with Image.open(path) as source:
			image = ImageOps.exif_transpose(source).convert("RGBA")
			if image.size != (width, height):
				image = image.resize((width, height), Image.Resampling.LANCZOS)
			for top in range(0, height, 64):
				raw = image.crop((0, top, width, min(top + 64, height))).tobytes()
				rows = b"".join(b"\x00" + raw[start:start + stride] for start in range(0, len(raw), stride))
				if chunk := encoder.compress(rows):
					_write_png_chunk(target, b"IDAT", chunk)
			image.close()
	_write_png_chunk(target, b"IDAT", encoder.flush())
	_write_png_chunk(target, b"IEND", b"")
