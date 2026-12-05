import hashlib
import io
import re
from uuid import uuid4

import frappe
from frappe.utils import get_url
from PIL import Image, ImageOps


EXPORT_IMAGE_PREFIX = "ozon_template_image_"


def _export_field(file):
	key = hashlib.sha256(f"{file.name}:{file.content_hash}".encode()).hexdigest()
	return EXPORT_IMAGE_PREFIX + key


def ozon_export_image_urls(doc, files, *, publish=False):
	if not files:
		return {}
	attached = {file.name: _export_field(file) for file in files}
	published = {
		row.attached_to_field: row.file_url for row in frappe.get_all("File", filters={
			"attached_to_doctype": doc.doctype, "attached_to_name": doc.name, "is_private": 0,
			"attached_to_field": ["in", list(attached.values())], "file_url": ["like", "/files/%"],
		}, fields=["attached_to_field", "file_url"])
	}
	urls = {}
	for name, field in attached.items():
		url = published.get(field)
		if not url and publish:
			source = frappe.get_doc("File", name)
			try:
				with Image.open(io.BytesIO(source.get_content())) as image:
					oriented = ImageOps.exif_transpose(image)
					rgba = oriented.convert("RGBA")
					jpg = Image.new("RGB", rgba.size, "white")
					jpg.paste(rgba, mask=rgba.getchannel("A"))
					buffer = io.BytesIO()
					jpg.save(buffer, format="JPEG", quality=92, optimize=True)
			except (OSError, ValueError, Image.DecompressionBombError):
				frappe.throw("有图片无法转换为 Ozon 模板使用的 JPG，请检查主图和详情图。")
			copy = frappe.get_doc(doctype="File", file_name=f"ozon-{uuid4().hex}.jpg", content=buffer.getvalue(),
				is_private=0, attached_to_doctype=doc.doctype, attached_to_name=doc.name,
				attached_to_field=field, folder=doc.image_folder).insert(ignore_permissions=True)
			url = copy.file_url
		if url:
			urls[name] = get_url(url)
	return urls


def ozon_sku_template_images(visible, group):
	suffix = group.removeprefix("sku_")
	main = visible.get(f"sku_main_{suffix}") or visible.get("main") or visible.get(group) or []
	detail = visible.get(f"sku_detail_{suffix}") or visible.get("detail") or []
	return list(dict.fromkeys(file for _, file in main)), list(dict.fromkeys(file for _, file in detail))


def ozon_additional_image_links(field, generated, saved, primary_url, sku_index):
	links = dict.fromkeys([*generated, *(value.strip() for value in re.split(r"[,\r\n]+", saved) if value.strip())])
	links.pop(primary_url, None)
	match = re.search(r"数量限制为\s*(\d+)\s*张", field.get("hint") or "")
	limit = min(29, int(match[1])) if match else 29
	if len(links) > limit:
		frappe.throw(f"第 {sku_index} 个 SKU 的附加图片有 {len(links)} 张，当前模板最多支持 {limit} 张。")
	return "\n".join(links)
