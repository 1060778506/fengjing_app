import frappe
from frappe.utils import cint

from fengjing_app.fengjing_business.doctype.fengjing_product_capture_settings.fengjing_product_capture_settings import (
	B2B,
	DOCTYPE,
	OZON,
	DEFAULT_OZON_DRAWING_PRESET,
	WORKBENCH_DEFAULTS,
)


LEGACY_FIELDS = {
	B2B: {"crop_width": "crop_width", "crop_height": "crop_height", "ai_model": "ai_model",
		"product_prompt": "listing_instructions"},
	OZON: {"crop_width": "ozon_crop_width", "crop_height": "ozon_crop_height", "ai_model": "ozon_product_ai_model",
		"product_prompt": "ozon_product_prompt"},
}
LEGACY_DRAWING_FIELDS = {
	"model": "ozon_redraw_model", "width": "ozon_redraw_width", "height": "ozon_redraw_height",
	"instructions": "ozon_redraw_prompt",
}


def _saved_values(legacy, fields, defaults):
	values = defaults.copy()
	for field, old_field in fields.items():
		value = legacy.get(old_field)
		if isinstance(defaults[field], int):
			value = cint(value)
		if value and (not isinstance(value, str) or value.strip()):
			values[field] = value
	return values


def execute():
	settings = frappe.get_doc(DOCTYPE, for_update=True)
	legacy = frappe.db.get_singles_dict(DOCTYPE, for_update=True)
	updated = False
	for platform, fields in LEGACY_FIELDS.items():
		if any(field in legacy for field in fields.values()) and not any(
			row.platform == platform for row in settings.workbench_defaults
		):
			settings.append("workbench_defaults", {"platform": platform,
				**_saved_values(legacy, fields, WORKBENCH_DEFAULTS[platform])})
			updated = True
	for row in settings.drawing_presets:
		if not row.platform:
			row.platform = B2B
			updated = True
	if any(field in legacy for field in LEGACY_DRAWING_FIELDS.values()) and not any(
		row.platform == OZON for row in settings.drawing_presets
	):
		settings.append("drawing_presets", {"platform": OZON,
			**_saved_values(legacy, LEGACY_DRAWING_FIELDS, DEFAULT_OZON_DRAWING_PRESET)})
		updated = True
	if updated:
		settings.save(ignore_permissions=True)
