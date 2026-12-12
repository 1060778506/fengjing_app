"""Render a small, read-only overview of the latest Excalidraw scene."""
import base64
import json
import re
from io import BytesIO

import frappe
from PIL import Image, ImageDraw, ImageFont


def _color(value, fallback):
	return value if re.fullmatch(r"#[a-fA-F0-9]{6}", str(value)) else fallback


def _paste(canvas, file_id, box):
	from frappe.utils.file_manager import get_file_path

	try:
		with Image.open(get_file_path(file_id)) as source:
			if source.width * source.height > 25000000:
				return
			source.thumbnail((max(1, box[2] - box[0]), max(1, box[3] - box[1])))
			canvas.paste(source, box[:2], source.convert("RGBA").getchannel("A"))
	except (OSError, ValueError, Image.DecompressionBombError, frappe.DoesNotExistError):
		return


def _render(doc):
	scene = json.loads(doc.whiteboard_data or "{}")
	items = [e for e in scene.get("elements", []) if not e.get("isDeleted")][:1200]
	if not items:
		return ""
	manifest = json.loads(doc.image_manifest or "{}")
	attachments = set(frappe.get_all("File", filters={
		"attached_to_doctype": doc.doctype, "attached_to_name": doc.name,
		"is_folder": 0, "file_size": ["<", 10000000],
	}, pluck="file_url", limit_page_length=0))
	left, top = (min(e[k] for e in items) for k in ("x", "y"))
	width = max(1, max(e["x"] + e["width"] for e in items) - left)
	height = max(1, max(e["y"] + e["height"] for e in items) - top)
	scale = min(1250 / width, 640 / height)
	canvas = Image.new("RGB", (int(width * scale) + 32, int(height * scale) + 32), "white")
	draw = ImageDraw.Draw(canvas)
	images = 0
	for e in items:
		x, y = round((e["x"] - left) * scale) + 16, round((e["y"] - top) * scale) + 16
		w, h = round(e["width"] * scale), round(e["height"] * scale)
		box = (x, y, x + w, y + h)
		color = _color(e.get("strokeColor"), "#495668")
		fill = _color(e.get("backgroundColor"), None)
		kind = e.get("type")
		if kind == "image" and images < 40:
			url = manifest.get(e.get("fileId"), {}).get("file_url")
			if url in attachments and url.startswith(("/private/files/", "/files/")):
				_paste(canvas, url, box)
				images += 1
		elif kind == "text":
			size = max(6, min(70, round(e.get("fontSize", 14) * scale)))
			try:
				font = ImageFont.truetype("/usr/share/fonts/truetype/wqy/wqy-zenhei.ttc", size)
			except OSError:
				font = ImageFont.load_default()
			draw.text((x, y), e.get("text", "")[:400], fill=color, font=font)
		elif kind in ("rectangle", "frame", "ellipse"):
			shape = draw.ellipse if kind == "ellipse" else draw.rectangle
			shape(box, outline=color, fill=fill)
		elif kind == "diamond":
			draw.polygon([(x + w/2, y), (x + w, y + h/2), (x + w/2, y + h), (x, y + h/2)], outline=color, fill=fill)
		elif len(e.get("points") or []) >= 2:
			draw.line([(x + a*scale, y + b*scale) for a, b in e["points"][:2000]], fill=color)
	output = BytesIO()
	canvas.save(output, format="PNG")
	return "data:image/png;base64," + base64.b64encode(output.getvalue()).decode()


def thumbnail(doc):
	key = f"fj-dashboard:board:{doc.name}:{doc.modified}"
	preview = frappe.cache.get_value(key)
	if preview is None:
		try:
			preview = _render(doc)
		except (ValueError, TypeError, AttributeError, KeyError, OSError, OverflowError):
			return ""
		frappe.cache.set_value(key, preview, expires_in_sec=600)
	return preview
