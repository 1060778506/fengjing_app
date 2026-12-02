import frappe

from fengjing_app.fengjing_business.doctype.fengjing_product_capture_settings.fengjing_product_capture_settings import (
	DOCTYPE,
	OZON,
	SECOND_OZON_DRAWING_PRESET,
)


def execute():
	settings = frappe.get_doc(DOCTYPE, for_update=True)
	presets = [row for row in settings.drawing_presets if row.platform == OZON]
	if len(presets) == 1 and presets[0].preset_name != SECOND_OZON_DRAWING_PRESET["preset_name"]:
		settings.append("drawing_presets", {"platform": OZON, **SECOND_OZON_DRAWING_PRESET, "model": presets[0].model})
		settings.save(ignore_permissions=True)
