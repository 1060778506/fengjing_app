{
	const presetLabel = row => `${row.platform || "B2B"} · ${(row.preset_name || "").trim()}`;
	const presetChoices = frm => (frm.doc.drawing_presets || []).filter(row => (row.preset_name || "").trim());
	const presetKey = row => row.preset_key || row.name;

	function refreshDrawingPromptChoices(frm) {
		const presets = presetChoices(frm);
		const names = new Map(presets.map(row => [presetKey(row), presetLabel(row)]));
		for (const prompt of frm.doc.drawing_prompts || []) {
			if (names.has(prompt.preset_key)) prompt.drawing_preset = names.get(prompt.preset_key);
		}
		frm.fields_dict.drawing_prompts.grid.update_docfield_property("drawing_preset", "options", ["", ...presets.map(row => {
			const value = presetLabel(row);
			return { value, label: frappe.utils.escape_html(value) };
		})]);
	}

	frappe.ui.form.on("Fengjing Product Capture Settings", { refresh: refreshDrawingPromptChoices });
	frappe.ui.form.on("Fengjing Product Capture Drawing Preset", {
		drawing_presets_add(frm, cdt, cdn) {
			const row = frappe.get_doc(cdt, cdn);
			row.preset_key = Array.from(crypto.getRandomValues(new Uint8Array(12)), byte => byte.toString(16).padStart(2, "0")).join("");
			refreshDrawingPromptChoices(frm);
		},
		drawing_presets_remove: refreshDrawingPromptChoices,
		preset_name: refreshDrawingPromptChoices,
		platform: refreshDrawingPromptChoices,
	});
	frappe.ui.form.on("Fengjing Product Capture Drawing Prompt", {
		drawing_prompts_add: refreshDrawingPromptChoices,
		drawing_preset(frm, cdt, cdn) {
			const prompt = frappe.get_doc(cdt, cdn);
			const preset = presetChoices(frm).find(row => presetLabel(row) === prompt.drawing_preset);
			prompt.preset_key = preset ? presetKey(preset) : "";
		},
	});
}
