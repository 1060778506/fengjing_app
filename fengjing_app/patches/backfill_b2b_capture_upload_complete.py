import re

import frappe

from fengjing_app.fengjing_business.capture_videos import video_upload_progress
from fengjing_app.fengjing_business.doctype.fengjing_product_capture.fengjing_product_capture import (
	DOCTYPE, MANUAL_PLATFORM, _pending_b2b_images,
)


def execute():
	names = frappe.get_all(DOCTYPE, filters={
		"platform": MANUAL_PLATFORM, "upload_complete": 0, "raw_json": ["like", '%"captureMode"%'],
	}, pluck="name")
	updated = 0
	for name in names:
		if not re.fullmatch(r"[0-9a-f]{64}", name):
			continue
		doc = frappe.get_doc(DOCTYPE, name, for_update=True)
		if doc.upload_complete or (doc.workbench_draft and not doc.draft_group):
			continue
		try:
			data = frappe.parse_json(doc.raw_json or "{}")
		except ValueError:
			continue
		if not isinstance(data, dict) or data.get("captureMode") != "b2b":
			continue
		if _pending_b2b_images(doc, data) or video_upload_progress(doc, data)["pending_videos"]:
			continue
		frappe.db.set_value(DOCTYPE, name, "upload_complete", 1, update_modified=False)
		updated += 1
	return updated
