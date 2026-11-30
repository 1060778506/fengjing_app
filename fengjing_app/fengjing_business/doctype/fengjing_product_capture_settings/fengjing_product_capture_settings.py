import re

import frappe
from frappe.model.document import Document
from frappe.utils import cint


DOCTYPE = "Fengjing Product Capture Settings"
DEFAULT_WORKBENCH = "product_capture_workspace"
LISTING_PROMPT = "product_listing"
OPTION_FIELDS = ("crop_width", "crop_height", "ai_model")
MAX_PROMPT_LENGTH = 24000
REMOVE_GIFTS_INSTRUCTION = "去掉画面中所有赠品和赠品相关文字；保留商品本体、原本随货销售的配件及其规格。"
OLD_DRAWING_RESTRICTION = "仅处理水印和文字，不重绘或改动产品，不添加原图没有的信息。"
DRAWING_RESTRICTION = "仅处理水印、文字和赠品，不改动商品本体，不添加原图没有的信息。"
DEFAULT_DRAWING_PRESET = {
	"preset_name": "商品图英文整理",
	"width": 1728,
	"height": 1728,
	"model": "gpt-image-2.6-sunburst",
	"instructions": (
		"移除图片中的半透明水印，自然还原水印覆盖的区域。"
		"将图片中的说明文字翻译成准确、自然的英文，并保持排版清晰。"
		"完整保留原图中的尺寸、重量、单位和标注对应的位置，不修改任何数值。"
		"保持商品本体的形状、比例、颜色、材质、结构和数量。"
		+ REMOVE_GIFTS_INSTRUCTION
		+ DRAWING_RESTRICTION
	),
}


def settings_key(value):
	if not isinstance(value, str) or not re.fullmatch(r"[a-z][a-z0-9_]{0,39}", value):
		frappe.throw("工作台标识和提示词用途需以小写字母开头，最多 40 位，可用小写字母、数字和下划线。")
	return value


class FengjingProductCaptureSettings(Document):
	def validate(self):
		workbenches = set()
		for row in self.workbench_overrides:
			workbench = settings_key(row.workbench)
			if workbench in workbenches:
				frappe.throw(f"工作台「{workbench}」的专用设置重复。")
			workbenches.add(workbench)
		for row in [self, *self.workbench_overrides]:
			if cint(row.crop_width) < 0 or cint(row.crop_height) < 0:
				frappe.throw("裁切宽度和高度需要为正整数，留空时沿用默认值。")

		if len(self.listing_instructions or "") > MAX_PROMPT_LENGTH:
			frappe.throw(f"每份提示词最多可以保存 {MAX_PROMPT_LENGTH} 个字符。")
		prompts = set()
		for row in self.prompt_templates:
			workbench = settings_key(row.workbench) if row.workbench else ""
			prompt_key = settings_key(row.prompt_key)
			key = (workbench, prompt_key)
			if key in prompts:
				frappe.throw(f"提示词「{prompt_key}」在同一工作台范围内重复。")
			prompts.add(key)
			if not (row.instructions or "").strip():
				frappe.throw("请填写提示词正文。")
			if len(row.instructions) > MAX_PROMPT_LENGTH:
				frappe.throw(f"每份提示词最多可以保存 {MAX_PROMPT_LENGTH} 个字符。")

		preset_names = set()
		for row in self.drawing_presets:
			row.preset_name = (row.preset_name or "").strip()
			row.model = (row.model or "").strip()
			key = row.preset_name.casefold()
			if not key or not row.model:
				frappe.throw("请填写绘图预设名称和模型。")
			if key in preset_names:
				frappe.throw(f"绘图预设「{row.preset_name}」重复。")
			preset_names.add(key)
			if cint(row.width) < 1 or cint(row.height) < 1:
				frappe.throw("绘图预设的宽度和高度必须大于零。")
			if not (row.instructions or "").strip():
				frappe.throw("请填写绘图提示词。")
			if len(row.instructions) > MAX_PROMPT_LENGTH:
				frappe.throw(f"每份提示词最多可以保存 {MAX_PROMPT_LENGTH} 个字符。")


def seed_drawing_presets():
	settings = frappe.get_doc(DOCTYPE, for_update=True)
	if not settings.drawing_presets:
		settings.append("drawing_presets", DEFAULT_DRAWING_PRESET.copy())
		settings.save(ignore_permissions=True)
		return
	preset = next((row for row in settings.drawing_presets if row.preset_name == DEFAULT_DRAWING_PRESET["preset_name"]), None)
	if preset and REMOVE_GIFTS_INSTRUCTION not in preset.instructions:
		preset.instructions = preset.instructions.replace(OLD_DRAWING_RESTRICTION, DRAWING_RESTRICTION).rstrip()
		preset.instructions += "\n" + REMOVE_GIFTS_INSTRUCTION
		settings.save(ignore_permissions=True)


def get_product_capture_settings(workbench=DEFAULT_WORKBENCH, prompt_key=LISTING_PROMPT):
	workbench, prompt_key = settings_key(workbench), settings_key(prompt_key)
	meta = frappe.get_meta(DOCTYPE)
	settings = frappe.get_cached_doc(DOCTYPE)
	override = next((row for row in settings.workbench_overrides if row.workbench == workbench), frappe._dict())

	options = {
		field: override.get(field) or settings.get(field) or meta.get_field(field).default
		for field in OPTION_FIELDS
	}
	options["crop_width"] = cint(options["crop_width"])
	options["crop_height"] = cint(options["crop_height"])
	prompts = {
		(row.workbench or "", row.prompt_key): row.instructions
		for row in settings.prompt_templates
		if row.prompt_key == prompt_key and (row.instructions or "").strip()
	}
	options["instructions"] = prompts.get((workbench, prompt_key)) or prompts.get(("", prompt_key))
	if options["instructions"] is None and prompt_key == LISTING_PROMPT:
		options["instructions"] = settings.listing_instructions or meta.get_field("listing_instructions").default
	return options


def get_drawing_presets():
	settings = frappe.get_cached_doc(DOCTYPE)
	return [
		{field: row.get(field) for field in DEFAULT_DRAWING_PRESET}
		for row in settings.drawing_presets
	] or [DEFAULT_DRAWING_PRESET.copy()]
