import json
import re
from pathlib import Path

import frappe
from frappe.model.document import Document
from frappe.utils import cint

from .workbench_defaults import B2B, OZON, WORKBENCH_DEFAULTS


DOCTYPE = "Fengjing Product Capture Settings"
DEFAULT_WORKBENCH = "product_capture_workspace"
LISTING_PROMPT = "product_listing"
OPTION_FIELDS = ("crop_width", "crop_height", "ai_model")
MAX_PROMPT_LENGTH = 24000
REDRAW_INDIVIDUAL = "逐张重绘"
REDRAW_COMBINED = "合并参考图"
DEFAULT_DRAWING_PROMPT_NAME = "默认提示词"
B2B_ENGLISH_DRAWING_PROMPT_NAME = "翻译图片文字为英文"
B2B_REMOVE_TEXT_PROMPT_NAME = "去掉图片上的文字"
B2B_REMOVE_TEXT_PROMPT = (
	"去掉图片上所有可见的文字、字母和数字，包括商品说明、规格标注、促销文案和印在商品或包装上的文字。"
	"移除与文字配套的尺寸线、箭头和标记，自然补齐被覆盖的背景或表面纹理。"
	"保留原图的构图、背景、光线以及商品的外形、比例、颜色、材质、结构和数量。"
	"不要翻译文字，不添加任何新文字、数字、标签或图案。"
)
LEGACY_B2B_DRAWING_PROMPT = (
	"移除图片中的半透明水印，自然还原水印覆盖的区域。"
	"将图片中的说明文字翻译成准确、自然的英文，并保持排版清晰。"
	"完整保留原图中的尺寸、重量、单位和标注对应的位置，不修改任何数值。"
	"保持产品的形状、比例、颜色、材质、结构、配件和数量。"
	"仅处理水印、文字和赠品，不改动商品本体，不添加原图没有的信息。\n"
	"去掉画面中所有赠品和赠品相关文字；保留商品本体、原本随货销售的配件及其规格。"
)
PREVIOUS_B2B_DRAWING_PROMPT = (
	"将参考图整理为清晰的 B2B 商品图。保持商品本体的外形、比例、颜色、材质、结构、数量及随货配件与参考图一致。保留商品本体上的品牌和实物标识。整理时可省略单独的赠品促销内容和可编辑的装饰性文字叠层。\n"
	"把商品说明、规格、尺寸线旁的文字和单位说明完整翻译为自然英文。尺寸和重量标注必须使用英文，包括近似词。将“约12cm”写成“Approx. 12 cm”，将“约1.5公斤”写成“Approx. 1.5 kg”。原数值、单位含义、标注位置和所指部位保持一致。输出的说明和规格中不得残留中文或中英混排。不添加参考图中没有的规格、卖点或配件。"
)
PRIOR_B2B_DRAWING_PROMPT = (
	"将参考图整理为清晰的商品图。保持商品本体的外形、比例、颜色、材质、结构、数量及随货配件与参考图一致。保留商品本体上的品牌和实物标识。整理时可省略单独的赠品促销内容和可编辑的装饰性文字叠层。\n"
	"将原图中清晰可辨的商品说明和规格标注完整翻译成自然英文，包括尺寸、重量、单位和表示近似的词。逐项保留原图数值、单位含义、标注位置和所指部位。参考图是所有规格的唯一来源。原图没有或无法辨认的规格留空，不推测、不补写。输出的说明和规格只使用英文，不保留中文或中英混排。"
)
DEFAULT_B2B_DRAWING_PROMPT = "将原图中清晰可辨的商品说明介绍和规格尺寸标注完整翻译成自然英文，去掉赠品促销内容"
DEFAULT_DRAWING_PRESET = {
	"preset_name": "商品图英文整理",
	"width": 1728,
	"height": 1728,
	"model": "gpt-image-2.6-sunburst",
	"instructions": DEFAULT_B2B_DRAWING_PROMPT,
}
DEFAULT_OZON_DRAWING_PRESET = {
	"preset_name": "商品图基础重绘",
	"width": 768,
	"height": 1024,
	"model": "gpt-image-2.6-sunburst",
	"instructions": "保持商品的外形、颜色和比例，整理背景，让商品清晰可见。",
}
SECOND_OZON_DRAWING_PRESET = {
	**DEFAULT_OZON_DRAWING_PRESET,
	"preset_name": "商品图俄语整理",
	"instructions": "将商品说明文字翻译成自然的俄语，保留尺寸、重量、单位和对应标注。保持商品的形状、比例、颜色、结构和数量，清理背景并保持排版清晰。",
}
DEFAULT_DRAWING_PRESETS = {B2B: DEFAULT_DRAWING_PRESET, OZON: DEFAULT_OZON_DRAWING_PRESET}


def settings_key(value):
	if not isinstance(value, str) or not re.fullmatch(r"[a-z][a-z0-9_]{0,39}", value):
		frappe.throw("工作台标识和提示词用途需以小写字母开头，最多 40 位，可用小写字母、数字和下划线。")
	return value


def validate_ozon_redraw_size(width, height):
	if (min(width, height) < 16 or max(width, height) > 3840 or width % 16 or height % 16
		or max(width, height) > min(width, height) * 3 or not 655360 <= width * height <= 8294400):
		frappe.throw("Ozon 重绘宽高需为 16 的倍数，最长边不超过 3840，宽高比在 1:3 到 3:1 之间，总像素在 655360 到 8294400 之间。")


def get_workbench_defaults(platform, settings=None):
	settings = settings if settings is not None else frappe.get_cached_doc(DOCTYPE)
	row = next((row for row in settings.get("workbench_defaults", []) if row.platform == platform), {})
	return {field: row.get(field) or default for field, default in WORKBENCH_DEFAULTS[platform].items()}


def get_ozon_product_ai_model():
	return get_workbench_defaults(OZON)["ai_model"]


def get_ozon_product_prompt(settings=None):
	return get_workbench_defaults(OZON, settings)["product_prompt"]


def set_ozon_product_prompt(settings, prompt):
	row = next((row for row in settings.workbench_defaults if row.platform == OZON), None)
	if row is None:
		row = settings.append("workbench_defaults", {"platform": OZON, **WORKBENCH_DEFAULTS[OZON]})
	row.product_prompt = prompt


def get_ozon_image_settings(settings=None):
	settings = settings if settings is not None else frappe.get_cached_doc(DOCTYPE)
	defaults = get_workbench_defaults(OZON, settings)
	presets = get_drawing_presets(OZON, settings)
	first = presets[0] if presets else DEFAULT_OZON_DRAWING_PRESET
	return {
		"redraw": {
			"model": first["model"], "width": first["width"], "height": first["height"], "prompt": first["instructions"],
		},
		"drawing_presets": presets,
		"crop": {
			"width": defaults["crop_width"], "height": defaults["crop_height"],
		},
	}


def _drawing_preset_label(preset):
	return f"{preset.platform or B2B} · {preset.preset_name}"


class FengjingProductCaptureSettings(Document):
	def validate(self):
		platforms = set()
		for row in self.workbench_defaults:
			if row.platform not in WORKBENCH_DEFAULTS or row.platform in platforms:
				frappe.throw("工作台默认设置中，B2B 和 Ozon 各只能填写一条。")
			platforms.add(row.platform)
			width, height = cint(row.crop_width), cint(row.crop_height)
			if min(width, height) < 1:
				frappe.throw("默认裁切宽度和高度需要为正整数。")
			if row.platform == OZON and (max(width, height) > 32767 or width * height > 32 * 1024 * 1024):
				frappe.throw("Ozon 裁切尺寸的最长边不超过 32767，总像素不超过 33554432。")
			row.ai_model = (row.ai_model or "").strip()
			if not row.ai_model or not (row.product_prompt or "").strip():
				frappe.throw("请填写默认商品 AI 模型和商品提示词。")
			if len(row.product_prompt) > MAX_PROMPT_LENGTH:
				frappe.throw(f"每份提示词最多可以保存 {MAX_PROMPT_LENGTH} 个字符。")

		preset_names = set()
		presets_by_key = {}
		presets_by_label = {}
		for row in self.drawing_presets:
			row.preset_name = (row.preset_name or "").strip()
			row.model = (row.model or "").strip()
			row.platform = row.platform or B2B
			if row.platform not in DEFAULT_DRAWING_PRESETS:
				frappe.throw("请选择绘图预设的适用工作台。")
			key = (row.platform, row.preset_name.casefold())
			if not row.preset_name or not row.model:
				frappe.throw("请填写绘图预设名称和模型。")
			if key in preset_names:
				frappe.throw(f"{row.platform} 绘图预设「{row.preset_name}」重复。")
			preset_names.add(key)
			if cint(row.width) < 1 or cint(row.height) < 1:
				frappe.throw("绘图预设的宽度和高度必须大于零。")
			if row.platform == OZON:
				validate_ozon_redraw_size(cint(row.width), cint(row.height))
				row.redraw_mode = row.get("redraw_mode") or REDRAW_INDIVIDUAL
				if row.redraw_mode == REDRAW_COMBINED and cint(row.result_count) < 1:
					frappe.throw(f"绘图预设「{row.preset_name}」的最终生成数量至少为 1。")
			row.preset_key = row.preset_key or row.name or frappe.generate_hash(length=20)
			if not re.fullmatch(r"[a-zA-Z0-9_-]{1,64}", row.preset_key) or row.preset_key in presets_by_key:
				frappe.throw("绘图预设标识无效或重复。")
			presets_by_key[row.preset_key] = row
			presets_by_label[_drawing_preset_label(row)] = row

		prompt_names = set()
		for row in self.drawing_prompts:
			preset = presets_by_key.get(row.preset_key) if row.preset_key else presets_by_label.get(row.drawing_preset)
			if not preset:
				frappe.throw(f"第 {row.idx} 行绘图提示词请选择有效的所属绘图预设。")
			row.preset_key = preset.preset_key
			row.drawing_preset = _drawing_preset_label(preset)
			row.prompt_name = (row.prompt_name or "").strip()
			if not row.prompt_name or not (row.instructions or "").strip():
				frappe.throw("请填写绘图提示词名称和正文。")
			key = (row.preset_key, row.prompt_name.casefold())
			if key in prompt_names:
				frappe.throw(f"「{row.drawing_preset}」下的提示词名称「{row.prompt_name}」重复。")
			prompt_names.add(key)
			if len(row.instructions) > MAX_PROMPT_LENGTH:
				frappe.throw(f"每份提示词最多可以保存 {MAX_PROMPT_LENGTH} 个字符。")


def seed_product_capture_settings():
	settings = frappe.get_doc(DOCTYPE, for_update=True)
	defaults = json.loads(Path(__file__).with_name("installation_defaults.json").read_text(encoding="utf-8"))
	updated = False
	configured_workbenches = {row.platform for row in settings.workbench_defaults}
	for row in defaults["workbench_defaults"]:
		if row["platform"] not in configured_workbenches:
			settings.append("workbench_defaults", row)
			updated = True

	configured_platforms = {row.platform or B2B for row in settings.drawing_presets}
	used_keys = {row.preset_key or row.name for row in settings.drawing_presets}
	installed_keys = {}
	for row in defaults["drawing_presets"]:
		if row["platform"] in configured_platforms:
			continue
		key = row["preset_key"]
		new_key = frappe.generate_hash(length=20) if key in used_keys else key
		settings.append("drawing_presets", {**row, "preset_key": new_key})
		used_keys.add(new_key)
		installed_keys[key] = new_key
		updated = True
	for row in defaults["drawing_prompts"]:
		if key := installed_keys.get(row["preset_key"]):
			settings.append("drawing_prompts", {**row, "preset_key": key})

	for preset in settings.drawing_presets:
		if not preset.preset_key:
			preset.preset_key = preset.name or frappe.generate_hash(length=20)
			updated = True
		prompt_names = {DEFAULT_DRAWING_PROMPT_NAME}
		if (preset.platform or B2B) == B2B:
			prompt_names.add(B2B_ENGLISH_DRAWING_PROMPT_NAME)
		if (preset.instructions or "").strip() and not any(
			row.preset_key == preset.preset_key and row.prompt_name in prompt_names
			for row in settings.drawing_prompts
		):
			settings.append("drawing_prompts", {
				"preset_key": preset.preset_key, "drawing_preset": _drawing_preset_label(preset),
				"prompt_name": DEFAULT_DRAWING_PROMPT_NAME, "instructions": preset.instructions,
			})
			preset.instructions = ""
			updated = True
	b2b_presets = [row for row in settings.drawing_presets if (row.platform or B2B) == B2B]
	b2b_preset_keys = {row.preset_key for row in b2b_presets}
	renamed_keys = {row.preset_key for row in settings.drawing_prompts if row.prompt_name == B2B_ENGLISH_DRAWING_PROMPT_NAME}
	for row in settings.drawing_prompts:
		if row.preset_key not in b2b_preset_keys or row.prompt_name != DEFAULT_DRAWING_PROMPT_NAME:
			continue
		if (row.instructions or "").strip() in {LEGACY_B2B_DRAWING_PROMPT, PREVIOUS_B2B_DRAWING_PROMPT, PRIOR_B2B_DRAWING_PROMPT}:
			row.instructions = DEFAULT_B2B_DRAWING_PROMPT
			updated = True
		if row.preset_key not in renamed_keys:
			row.prompt_name = B2B_ENGLISH_DRAWING_PROMPT_NAME
			updated = True
	if b2b_presets:
		preset = next((row for row in b2b_presets if row.preset_name == DEFAULT_DRAWING_PRESET["preset_name"]), b2b_presets[0])
		if not any(row.preset_key == preset.preset_key and row.prompt_name == B2B_REMOVE_TEXT_PROMPT_NAME
			for row in settings.drawing_prompts):
			settings.append("drawing_prompts", {"preset_key": preset.preset_key,
				"drawing_preset": _drawing_preset_label(preset), "prompt_name": B2B_REMOVE_TEXT_PROMPT_NAME,
				"instructions": B2B_REMOVE_TEXT_PROMPT})
			updated = True
	if updated:
		settings.save(ignore_permissions=True)


def get_product_capture_settings(workbench=DEFAULT_WORKBENCH, prompt_key=LISTING_PROMPT):
	settings_key(workbench)
	prompt_key = settings_key(prompt_key)
	defaults = get_workbench_defaults(B2B)
	options = {field: defaults[field] for field in OPTION_FIELDS}
	options["crop_width"] = cint(options["crop_width"])
	options["crop_height"] = cint(options["crop_height"])
	options["instructions"] = defaults["product_prompt"] if prompt_key == LISTING_PROMPT else None
	return options


def get_drawing_presets(platform=B2B, settings=None):
	settings = settings if settings is not None else frappe.get_cached_doc(DOCTYPE)
	defaults = DEFAULT_DRAWING_PRESETS[platform]
	prompts = {}
	for row in settings.get("drawing_prompts", []):
		prompts.setdefault(row.preset_key, []).append({"prompt_name": row.prompt_name, "instructions": row.instructions})
	rows = []
	for row in settings.drawing_presets:
		if (row.platform or B2B) != platform:
			continue
		options = prompts.get(row.get("preset_key"), [])
		instructions = options[0]["instructions"] if options else row.instructions or ""
		preset = {field: row.get(field) for field in defaults}
		preset.update(instructions=instructions, prompts=options)
		if platform == OZON:
			preset.update(
				id=row.name,
				redraw_mode=row.get("redraw_mode") or REDRAW_INDIVIDUAL,
				result_count=max(1, cint(row.get("result_count"))),
			)
		rows.append(preset)
	if platform == OZON:
		return rows
	return rows or [{**defaults, "prompts": [
		{"prompt_name": B2B_ENGLISH_DRAWING_PROMPT_NAME, "instructions": DEFAULT_B2B_DRAWING_PROMPT},
		{"prompt_name": B2B_REMOVE_TEXT_PROMPT_NAME, "instructions": B2B_REMOVE_TEXT_PROMPT},
	]}]
