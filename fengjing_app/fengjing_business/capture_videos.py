import json
from mmap import ACCESS_READ, mmap
from os import SEEK_END
from urllib.parse import urlsplit

import frappe
from frappe.core.api.file import get_max_file_size
from frappe.utils import cint
from frappe.utils.file_manager import get_content_hash


VIDEO_FIELD = "video_groups"
VIDEO_UPLOAD_LIMIT = 500 * 1024 * 1024
SHOPIFY_VIDEO_UPLOAD_LIMIT = 1_000_000_000
VIDEO_UPLOAD_OVERHEAD = 1024 * 1024
STREAMED_VIDEO_UPLOADS = "fengjing.streamed_video_uploads"
VIDEO_URL_FIELDS = ("url", "videoUrl", "sourceUrl", "sourceVideo")


def _video_url(item):
	values = (item.get(field) for field in VIDEO_URL_FIELDS) if isinstance(item, dict) else (item,)
	for value in values:
		if not isinstance(value, str):
			continue
		value = value.strip()
		try:
			url = urlsplit(value)
			if url.scheme == "https" and url.hostname and not (url.username or url.password or url.port):
				return value
		except ValueError:
			continue
	return ""


def _video_plan(data):
	if type(data.get("videoUploadVersion")) is not int or data["videoUploadVersion"] != 1:
		return {}
	sources = {"main": data.get("videos")}
	reviews = data.get("reviews")
	if isinstance(reviews, list):
		sources.update((f"review_{index}", review.get("videos")) for index, review in enumerate(reviews)
			if isinstance(review, dict))
	return {
		(group, str(index)): url
		for group, items in sources.items() if isinstance(items, list)
		for index, item in enumerate(items) if (url := _video_url(item))
	}


def _stored_video_files(doc, *, public=False):
	return frappe.get_all("File", filters={
		"attached_to_doctype": doc.doctype, "attached_to_name": doc.name, "attached_to_field": VIDEO_FIELD,
		"is_folder": 0, "is_private": int(not public), "file_url": ["like", "/files/%" if public else "/private/files/%"],
	}, fields=["name", "content_hash", "file_url"])


def stored_capture_video_groups(doc):
	slots = frappe.parse_json(doc.get(VIDEO_FIELD) or "{}")
	if not slots:
		return {}
	files = {row.name: row.file_url for row in _stored_video_files(doc)}
	return {
		group: [files[attachment] for index, attachment in sorted(entries.items(), key=lambda item: int(item[0]))
			if attachment in files]
		for group, entries in slots.items() if group == "main" or group.startswith("review_")
	}


def video_upload_limit(request=None, *, shopify=False):
	if request is not None and request.environ.get(STREAMED_VIDEO_UPLOADS):
		return min(SHOPIFY_VIDEO_UPLOAD_LIMIT if shopify else VIDEO_UPLOAD_LIMIT, get_max_file_size())
	request_limit = cint(frappe.conf.get("max_file_size")) or 25 * 1024 * 1024
	return max(1, min(10 * 1024 * 1024, get_max_file_size(), request_limit - 4096))


def video_upload_progress(doc, data):
	plan = _video_plan(data)
	slots = frappe.parse_json(doc.get(VIDEO_FIELD) or "{}")
	files = {row.name for row in _stored_video_files(doc)} if slots else set()
	return {
		"max_video_file_size": video_upload_limit(frappe.request),
		"pending_videos": [{"group": group, "index": int(index), "url": url}
			for (group, index), url in plan.items() if slots.get(group, {}).get(index) not in files],
	}


def save_capture_video(doc, data, group, index):
	index = str(index)
	if not isinstance(group, str) or (group, index) not in _video_plan(data):
		frappe.throw("视频分组或位置无效。")
	slots = frappe.parse_json(doc.get(VIDEO_FIELD) or "{}")
	saved = slots.setdefault(group, {})
	files = {row.name: row.content_hash for row in _stored_video_files(doc)}
	if saved.get(index) in files:
		return {"name": saved[index]}
	file_name = store_video_upload(doc, f"video-{group}-{index}", files)
	saved[index] = file_name
	doc.set(VIDEO_FIELD, json.dumps(slots))
	doc.flags.capture_upload = True
	doc.save()
	return {"name": file_name}


def store_video_upload(doc, filename_prefix, existing_hashes, *, shopify=False, public=False, exclusive_limit=None):
	uploads = frappe.request.files.getlist("video") if frappe.request else []
	if len(uploads) != 1:
		frappe.throw("每次请选择一个视频文件。")
	limit = video_upload_limit(frappe.request, shopify=shopify)
	stream = uploads[0].stream
	size = stream.seek(0, SEEK_END)
	if exclusive_limit is not None and size >= exclusive_limit:
		frappe.throw(f"视频文件必须小于 {exclusive_limit / 1_000_000:g} MB。")
	if size > limit:
		maximum = "1 GB" if limit == SHOPIFY_VIDEO_UPLOAD_LIMIT else f"{limit / 1048576:g} MiB"
		frappe.throw(f"视频超过 {maximum} 的上传限制。")
	formats = "MP4、MOV 或 WebM" if shopify else "MP4 或 WebM"
	if not size:
		frappe.throw(f"无法识别有效的 {formats} 视频。")
	with mmap(stream.fileno(), 0, access=ACCESS_READ) as content:
		extension = _video_extension(content, allow_mov=shopify, filename=uploads[0].filename)
		if not extension:
			frappe.throw(f"无法识别有效的 {formats} 视频。")
		digest = get_content_hash(content)
		if existing := next((name for name, saved_hash in existing_hashes.items() if saved_hash == digest), None):
			return existing
		return frappe.get_doc(
			doctype="File", file_name=f"{filename_prefix}-{digest[:12]}.{extension}",
			content=content, is_private=int(not public), attached_to_doctype=doc.doctype, attached_to_name=doc.name,
			attached_to_field=VIDEO_FIELD, folder=doc.image_folder,
		).insert(ignore_permissions=True).name


def _boxes(data, start, end):
	while start < end:
		if end - start < 8:
			raise ValueError
		size = int.from_bytes(data[start:start + 4], "big")
		kind = data[start + 4:start + 8]
		header = 8
		if size == 1:
			header = 16
			size = int.from_bytes(data[start + 8:start + header], "big")
		elif size == 0:
			size = end - start
		if size < header or start + size > end:
			raise ValueError
		yield kind, start + header, start + size
		start += size


def _mp4_extension(data, allow_mov, filename):
	file_type = None
	movie = media = False
	for kind, start, end in _boxes(data, 0, len(data)):
		if kind == b"ftyp":
			if end - start >= 8:
				file_type = "mov" if data[start:start + 4] == b"qt  " else "mp4"
		elif kind == b"moov":
			movie = any(
				handler == b"hdlr" and body + 12 <= limit and data[body + 8:body + 12] == b"vide"
				for track, track_start, track_end in _boxes(data, start, end) if track == b"trak"
				for child, child_start, child_end in _boxes(data, track_start, track_end) if child == b"mdia"
				for handler, body, limit in _boxes(data, child_start, child_end)
			)
		elif kind == b"mdat" and end > start:
			media = True
	if movie and media:
		if file_type == "mp4":
			return file_type
		if allow_mov and (file_type == "mov" or (file_type is None and (filename or "").lower().endswith(".mov"))):
			return "mov"


def _ebml_number(data, start, end, *, element_id=False):
	if start >= end or data[start] == 0:
		raise ValueError
	width = 9 - data[start].bit_length()
	if start + width > end or (element_id and width > 4):
		raise ValueError
	number = int.from_bytes(data[start:start + width], "big")
	if element_id:
		return number, start + width
	mask = (1 << (7 * width)) - 1
	value = number & mask
	return (None if value == mask else value), start + width


def _ebml_elements(data, start, end):
	while start < end:
		tag, size_start = _ebml_number(data, start, end, element_id=True)
		size, body = _ebml_number(data, size_start, end)
		limit = end if size is None else body + size
		if limit > end:
			raise ValueError
		yield tag, body, limit
		start = limit


def _is_webm(data):
	header = segment = False
	for tag, start, end in _ebml_elements(data, 0, len(data)):
		if tag == 0x1A45DFA3:
			header = any(field == 0x4282 and limit - body == 4 and data[body:limit] == b"webm"
				for field, body, limit in _ebml_elements(data, start, end))
		elif tag == 0x18538067:
			video_track = media = False
			for field, body, limit in _ebml_elements(data, start, end):
				if field == 0x1654AE6B:
					video_track = any(
						kind == 0x83 and value_end - value == 1 and data[value] == 1
						for entry, begin, finish in _ebml_elements(data, body, limit) if entry == 0xAE
						for kind, value, value_end in _ebml_elements(data, begin, finish)
					)
				elif field == 0x1F43B675 and limit > body:
					media = True
			segment = video_track and media
	return header and segment


def _video_extension(content, *, allow_mov=False, filename=None):
	try:
		if content[:4] == b"\x1a\x45\xdf\xa3":
			return "webm" if _is_webm(content) else None
		return _mp4_extension(content, allow_mov, filename)
	except ValueError:
		return None
