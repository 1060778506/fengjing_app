import { mountOzonDetailCrop } from "./ozon_detail_crop.js?v=2";
import { mountOzonImageHoverPreview } from "./ozon_image_hover_preview.js?v=2";

const DEFAULT_IMAGE_SIZE = { width: 768, height: 1024 };
const IMAGE_SECTIONS = [["main", "主图"], ["sku", "SKU"], ["detail", "详情图"], ["review", "评论图"]];
const INDIVIDUAL_MODE = "逐张重绘";
const COMBINED_MODE = "合并参考图";

function drawingGroupMarkup(number) {
	return `<section class="ozon-picture-draw-group" data-draw-group="${number}">
		<button type="button" class="ozon-picture-accordion" data-draw-toggle
			aria-expanded="${number === 1}" aria-controls="ozon-picture-draw-panel-${number}">
			<span data-draw-name></span><small data-draw-count></small>
		</button>
		<div id="ozon-picture-draw-panel-${number}" class="ozon-picture-draw-panel" data-draw-panel ${number === 1 ? "" : "hidden"}>
			<form data-redraw class="ozon-picture-form">
				<label>图像模型<select name="model" class="form-control" required></select></label>
				<label data-shop-field>临时图片店铺<select name="shop" class="form-control" required></select></label>
				<label>宽度（px）<input type="number" name="width" class="form-control" value="${DEFAULT_IMAGE_SIZE.width}" min="16" max="3840" step="16" required></label>
				<label>高度（px）<input type="number" name="height" class="form-control" value="${DEFAULT_IMAGE_SIZE.height}" min="16" max="3840" step="16" required></label>
				<label>生成方式<select name="redraw_mode" class="form-control">
					<option data-redraw-mode="individual">${INDIVIDUAL_MODE}</option>
					<option data-redraw-mode="combined">${COMBINED_MODE}</option>
				</select></label>
				<label data-result-count-field hidden>最终生成数量<input type="number" name="result_count" class="form-control" min="1" step="1" required disabled></label>
				<div class="ozon-picture-prompt ozon-picture-prompt-options" data-draw-prompt-options role="group" aria-label="提示词方案" hidden></div>
				<label class="ozon-picture-prompt">提示词<textarea name="prompt" class="form-control" rows="3" maxlength="24000" required></textarea></label>
				<footer>
					<small class="text-muted" data-redraw-count></small>
					<button type="submit" class="btn btn-default btn-sm" data-run disabled>进行重绘</button>
				</footer>
			</form>
			<div class="ozon-picture-selection" data-image-selection role="group" aria-label="已选图片">
				<button type="button" class="ozon-picture-reference-drop" data-reference-add>选择或拖拽参考图</button>
				<input type="file" accept="image/*" multiple data-reference-input hidden>
			</div>
		</div>
	</section>`;
}

export function openOzonImageEditor({ root, image, images, detailImages, results: savedResults, skuLabels, referenceImages, canCropDetails, selectionKey,
	loadOptions, redraw, editRedraw, addToSku, addToAllSkus, save, saveDetails, onClose }) {
	const dialog = document.createElement("dialog");
	dialog.className = "ozon-picture-editor";
	dialog.setAttribute("aria-label", "Ozon 图片编辑");
	dialog.innerHTML = `
		<header class="ozon-picture-header">
			<div class="ozon-picture-modes">
				<button type="button" class="btn btn-default btn-sm" data-mode="detail" aria-pressed="false">详情裁切</button>
				<button type="button" class="btn btn-default btn-sm" data-mode="ai" aria-pressed="true" autofocus>AI 绘图</button>
				<button type="button" class="btn btn-default btn-sm" data-mode="crop" aria-pressed="false">裁切</button>
			</div>
			<button type="button" class="btn btn-default btn-sm" data-close>关闭</button>
		</header>
		<section class="ozon-picture-ai" data-ai-panel>
			<div class="ozon-picture-ai-results">
				<div class="ozon-picture-bulk-results" role="group" aria-label="批量添加重绘图">
					<button type="button" class="btn btn-default btn-sm ozon-sku-picker-trigger"
						data-bulk-sku aria-expanded="false" disabled>批量添加到 SKU</button>
					<div class="ozon-picture-all-sku-actions">
						<button type="button" class="btn btn-default btn-sm" data-all-sku-gallery="main" disabled>添加到全部主图</button>
						<button type="button" class="btn btn-default btn-sm" data-all-sku-gallery="detail" disabled>添加到全部详情</button>
					</div>
					<div>
						<button type="button" class="btn btn-default btn-sm" data-clear-results disabled>清除选择</button>
						<span class="text-muted" data-selected-results aria-live="polite"></span>
					</div>
					<section class="ozon-picture-task-panel" aria-label="AI 任务栏">
						<h4><button type="button" data-toggle-ozon-tasks aria-expanded="false">任务栏</button></h4>
						<div data-ozon-task-list>正在读取任务…</div>
					</section>
				</div>
				<div class="ozon-picture-results" data-draw-results role="group" aria-label="重绘结果"></div>
			</div>
			<div class="ozon-picture-ai-body">
				<div class="ozon-picture-source-library" data-image-sources role="group" aria-label="商品图片">
					${IMAGE_SECTIONS.map(([key, label]) => `<section data-source-section="${key}" hidden>
						<h4>${label}</h4><div class="ozon-picture-source-grid"></div>
					</section>`).join("")}
				</div>
				<div class="ozon-picture-ai-workspace" data-draw-groups></div>
			</div>
		</section>
		<section data-crop-panel hidden>
			<div class="ozon-picture-crop-stage"><canvas aria-label="裁切区域"></canvas></div>
			<footer>
				<span class="text-muted" data-crop-size></span>
				<button type="button" class="btn btn-default btn-sm" data-reset-crop disabled>重置裁切框</button>
				<button type="button" class="btn btn-primary btn-sm" data-save-crop disabled>裁切并保存</button>
			</footer>
		</section>
		<section data-detail-crop-panel hidden>
			<div class="ozon-detail-crop-scroll" tabindex="0" aria-label="拼接详情图">
				<div class="ozon-detail-crop-strip" data-detail-crop-strip hidden></div>
			</div>
			<footer>
				<span class="text-muted" role="status" data-detail-crop-status></span>
				<button type="button" class="btn btn-primary btn-sm" data-save-detail-crop disabled>裁切并保存</button>
			</footer>
		</section>
		<p role="status" class="text-muted" data-status></p>
		<div class="ozon-sku-picker" data-sku-picker popover="auto" role="group" aria-label="添加到 SKU"></div>`;
	root.append(dialog);
	const find = selector => dialog.querySelector(selector);
	const original = new Image();
	const output = find("[data-draw-results]");
	const canvas = find("canvas");
	const ctx = canvas.getContext("2d");
	const status = find("[data-status]");
	const resetCrop = find("[data-reset-crop]");
	const saveCrop = find("[data-save-crop]");
	const groups = [];
	const results = new Map(savedResults.map(row => [row.id, row]));
	const selectedResults = new Set();
	const skuTargets = new Map();
	for (const [sku, title] of skuLabels) {
		skuTargets.set(`sku_main_${sku.slice(4)}`, `${title} · 主图`);
		skuTargets.set(`sku_detail_${sku.slice(4)}`, `${title} · 详情页`);
	}
	const bulkSku = find("[data-bulk-sku]");
	const allSkuButtons = dialog.querySelectorAll("[data-all-sku-gallery]");
	const clearResults = find("[data-clear-results]");
	const selectedCount = find("[data-selected-results]");
	const skuPicker = find("[data-sku-picker]");
	let skuPickerTrigger;
	let activeGroup;
	const sourceControls = new Map();
	let area, drag;
	let ready = false;
	let busy = false;
	let loadingOptions = true;
	let cropOutputSize = DEFAULT_IMAGE_SIZE;
	let optionsStatus = "";
	let cropStatus = "正在读取原图…";
	let mode = "ai";
	const hoverPreview = mountOzonImageHoverPreview(dialog, {
		selector: "img[data-ozon-hover]",
		canPreview: () => dialog.open && mode === "ai" && !skuPicker.matches(":popover-open"),
		getPlacement() {
			const bounds = dialog.getBoundingClientRect();
			return { edge: "left", fitOnSide: true, x: bounds.left, y: bounds.top + bounds.height / 2 };
		},
	});
	const hidePreview = hoverPreview.hide;

	const thumbnail = (url, description) => {
		const preview = new Image();
		preview.alt = description;
		preview.loading = "lazy";
		preview.src = url;
		preview.dataset.ozonHover = "";
		return preview;
	};
	const imageCard = (url, label, description, remove) => {
		const card = document.createElement("figure");
		const caption = document.createElement("figcaption");
		caption.textContent = label;
		card.append(thumbnail(url, description), caption);
		const button = document.createElement("button");
		button.type = "button";
		button.className = "btn btn-default btn-xs";
		button.dataset.pictureRemove = "";
		button.textContent = "移除";
		button.disabled = busy;
		button.addEventListener("click", remove);
		card.append(button);
		return card;
	};
	const renderSelection = group => {
		hoverPreview.hideWithin(group.selection);
		const cards = Array.from(group.selected, file => {
			const remove = () => {
				group.skipped.delete(file);
				group.selected.delete(file);
				saveSelection(group);
				renderSelection(group);
				update();
			};
			const card = imageCard(file.url, file.label, "参考图", () => {
				if (busy) return;
				if (file.group.startsWith("redraw_ref_")) {
					void changePictures(group, async () => {
						await editRedraw("remove_reference", { preset: group.preset.id, slot: file.slot });
						remove();
					});
				} else remove();
			});
			const label = document.createElement("label");
			label.className = "ozon-picture-participation";
			const checkbox = document.createElement("input");
			checkbox.type = "checkbox";
			checkbox.dataset.aiParticipation = "";
			checkbox.checked = !group.skipped.has(file);
			checkbox.disabled = busy;
			checkbox.addEventListener("change", () => {
				if (checkbox.checked) group.skipped.delete(file);
				else group.skipped.add(file);
				saveSelection(group);
				update();
			});
			label.append(checkbox, "参与 AI");
			card.insertBefore(label, card.querySelector("[data-picture-remove]"));
			return card;
		});
		group.selection.replaceChildren(...cards, group.upload, group.picker);
		group.count.textContent = `${group.selected.size} 张已选`;
	};
	const sourceKey = file => JSON.stringify([file.group, file.slot, file.name]);
	const saveSelection = group => {
		try {
			localStorage.setItem(`${selectionKey}:${group.preset.id}`, JSON.stringify([...group.selected].map(file =>
				[sourceKey(file), group.skipped.has(file)])));
		} catch { /* Selection still works when browser storage is unavailable. */ }
	};
	const renderResults = () => {
		hoverPreview.hideWithin(output);
		const cards = Array.from(results.values(), result => {
			const label = groups.find(group => group.preset.id === result.preset)?.preset.preset_name || result.preset_name;
			const caption = [label, result.prompt_name, result.original ? "保留原图" : result.combined ? "合并生成" : result.applied ? "已应用" : ""]
				.filter(Boolean).join(" · ");
			const card = imageCard(result.url, caption, result.original ? "保留的原图" : "重绘结果", () => {
				void changePictures(activeGroup, async () => {
					await editRedraw("remove_result", { result_id: result.id });
					results.delete(result.id);
					selectedResults.delete(result.id);
					renderResults();
				});
			});
			const sourceSku = result.source_sku || (!result.combined ? result.sku_groups?.[0] || result.group : null);
			const skuName = skuLabels.get(sourceSku);
			if (skuName) {
				const sku = document.createElement("span");
				sku.className = "ozon-picture-result-sku";
				sku.textContent = skuName;
				card.querySelector("figcaption").append(sku);
			}
			const selectImage = document.createElement("button");
			selectImage.type = "button";
			selectImage.dataset.redrawResultSelect = result.id;
			selectImage.setAttribute("aria-pressed", String(selectedResults.has(result.id)));
			selectImage.setAttribute("aria-label", `选择 ${[caption, skuName].filter(Boolean).join(" ")}`);
			selectImage.disabled = busy;
			selectImage.append(card.firstElementChild);
			card.prepend(selectImage);
			selectImage.addEventListener("click", () => {
				if (!selectedResults.has(result.id)) selectedResults.add(result.id);
				else selectedResults.delete(result.id);
				updateResultControls();
			});
			const target = document.createElement("button");
			target.type = "button";
			target.className = "btn btn-default btn-xs ozon-sku-picker-trigger";
			target.dataset.resultSku = "";
			target.textContent = "添加到 SKU";
			target.setAttribute("aria-expanded", "false");
			target.disabled = busy || !skuTargets.size;
			target.addEventListener("click", () => openSkuPicker(target, [result.id], sourceSku));
			card.insertBefore(target, card.querySelector("[data-picture-remove]"));
			return card;
		});
		if (cards.length) output.replaceChildren(...cards);
		else output.textContent = "暂无重绘结果";
	};
	const updateResultControls = () => {
		bulkSku.disabled = busy || !skuTargets.size || !selectedResults.size;
		for (const button of allSkuButtons) button.disabled = bulkSku.disabled;
		clearResults.disabled = busy || !selectedResults.size;
		selectedCount.textContent = selectedResults.size ? `已选 ${selectedResults.size} 张` : "";
		for (const button of output.querySelectorAll("[data-redraw-result-select]")) {
			button.disabled = busy;
			button.setAttribute("aria-pressed", String(selectedResults.has(button.dataset.redrawResultSelect)));
		}
		for (const button of output.querySelectorAll("[data-result-sku]")) button.disabled = busy || !skuTargets.size;
	};
	bulkSku.addEventListener("click", () => openSkuPicker(bulkSku, Array.from(selectedResults)));
	for (const button of allSkuButtons) {
		button.addEventListener("click", () => {
			const active = activeGroup;
			const gallery = button.dataset.allSkuGallery;
			const resultIds = Array.from(selectedResults);
			void changePictures(active, async () => {
				const { galleries, added } = await addToAllSkus(gallery, resultIds);
				refreshSkuSources(galleries);
				const label = gallery === "main" ? "主图" : "详情页";
				const message = added ? `已添加到全部 SKU 的${label}，共新增 ${added} 张。` :
					`全部 SKU 的${label}已包含所选图片。`;
				if (active) active.status = message;
				else optionsStatus = message;
			});
		});
	}
	clearResults.addEventListener("click", () => {
		selectedResults.clear();
		updateResultControls();
	});
	const positionSkuPicker = () => {
		if (!skuPicker.matches(":popover-open") || !skuPickerTrigger) return;
		const margin = 12;
		const gap = 6;
		const anchor = skuPickerTrigger.getBoundingClientRect();
		const width = Math.min(590, innerWidth - margin * 2);
		const below = innerHeight - anchor.bottom - gap - margin;
		const above = anchor.top - gap - margin;
		const openAbove = below < 260 && above > below;
		skuPicker.style.width = `${width}px`;
		skuPicker.style.maxHeight = `${Math.max(0, openAbove ? above : below)}px`;
		skuPicker.style.left = `${Math.max(margin, Math.min(anchor.left, innerWidth - width - margin))}px`;
		skuPicker.style.top = `${openAbove ? anchor.top - gap - skuPicker.offsetHeight : anchor.bottom + gap}px`;
	};
	const closeSkuPicker = () => {
		if (skuPicker.matches(":popover-open")) skuPicker.hidePopover();
		skuPickerTrigger?.setAttribute("aria-expanded", "false");
		skuPickerTrigger = null;
	};
	const openSkuPicker = (trigger, ids, sourceSku) => {
		if (busy || !ids.length || !skuLabels.size) return;
		const toggleClosed = skuPickerTrigger === trigger && skuPicker.matches(":popover-open");
		closeSkuPicker();
		if (toggleClosed) return;
		hidePreview();
		const firstImages = new Map();
		for (const file of sourceControls.keys()) {
			if (!firstImages.has(file.group)) firstImages.set(file.group, file.url);
		}
		skuPicker.replaceChildren(...Array.from(skuLabels, ([sku, name]) => {
			const card = document.createElement("article");
			card.className = "ozon-sku-picker-card";
			if (sku === sourceSku) card.dataset.sourceSku = "";
			const title = document.createElement("strong");
			title.textContent = name;
			const media = document.createElement("div");
			media.className = "ozon-sku-picker-media";
			const main = `sku_main_${sku.slice(4)}`;
			const url = firstImages.get(sku) || firstImages.get(main);
			if (url) {
				const photo = new Image();
				photo.alt = "";
				photo.src = url;
				media.append(photo);
			} else media.textContent = "无图";
			const actions = document.createElement("div");
			actions.className = "ozon-sku-picker-actions";
			for (const [group, label] of [[main, "主图"], [`sku_detail_${sku.slice(4)}`, "详情页"]]) {
				const button = document.createElement("button");
				button.type = "button";
				button.className = "btn btn-default btn-sm";
				button.dataset.skuDestination = group;
				button.textContent = label;
				button.setAttribute("aria-label", `添加到 ${name} 的${label}`);
				button.addEventListener("click", () => {
					closeSkuPicker();
					trigger.focus({ preventScroll: true });
					addResults(group, ids);
				});
				actions.append(button);
			}
			card.append(media, title, actions);
			return card;
		}));
		skuPickerTrigger = trigger;
		skuPicker.showPopover({ source: trigger });
		trigger.setAttribute("aria-expanded", "true");
		positionSkuPicker();
		skuPicker.querySelector("button")?.focus({ preventScroll: true });
	};
	skuPicker.addEventListener("toggle", () => {
		if (!skuPicker.matches(":popover-open")) closeSkuPicker();
	});
	dialog.addEventListener("scroll", event => {
		if (!skuPicker.contains(event.target)) closeSkuPicker();
	}, true);
	window.addEventListener("resize", positionSkuPicker);
	const addResults = (target, ids) => {
		const active = activeGroup;
		void changePictures(active, async () => {
			const { images, added } = await addToSku(target, ids);
			refreshSkuSources({ [target]: images });
			const label = skuTargets.get(target);
			const message = added ? `已向「${label}」添加 ${added} 张图片。` : `所选图片已在「${label}」中。`;
			if (active) active.status = message;
			else optionsStatus = message;
		});
	};
	const latestResult = (group, file) => {
		if (group.skipped.has(file)) return;
		const result = Array.from(results.values()).findLast(result => result.preset === group.preset.id &&
			result.group === file.group && result.slot === file.slot && result.source === file.name);
		return result && !result.original && !result.applied ? result : undefined;
	};

	const update = () => {
		find("[data-close]").disabled = busy;
		for (const button of dialog.querySelectorAll("[data-mode]")) button.disabled = busy;
		for (const group of groups) {
			const open = group === activeGroup;
			group.toggle.disabled = busy;
			group.toggle.setAttribute("aria-expanded", String(open));
			group.panel.hidden = !open;
			for (const field of group.form.querySelectorAll("input,select,textarea,[data-draw-prompt-option]")) field.disabled = busy;
			const combined = group.form.elements.redraw_mode.value === COMBINED_MODE;
			group.resultCountField.hidden = !combined;
			const promptCount = group.prompts.length;
			group.form.elements.result_count.disabled = busy || !combined || promptCount > 1;
			group.upload.disabled = busy || !open;
			const imageCount = group.selected.size - group.skipped.size;
			const needsAI = imageCount > 0;
			const generationCount = (combined ? 1 : imageCount) * promptCount;
			group.previewCount.textContent = needsAI && promptCount > 1 ? `${promptCount} 条提示词 · 预计生成 ${generationCount} 张` : "";
			group.start.disabled = busy || !open || loadingOptions || !group.selected.size ||
				(needsAI && (!group.form.elements.model.value || !group.form.elements.shop.value));
			group.start.formNoValidate = !needsAI;
			group.start.textContent = needsAI || !group.selected.size ? "进行重绘" : "加入结果";
		}
		for (const control of dialog.querySelectorAll("[data-picture-remove], [data-ai-participation]")) {
			control.disabled = busy;
		}
		updateResultControls();
		for (const [file, checkbox] of sourceControls) {
			checkbox.disabled = busy || !activeGroup;
			checkbox.checked = Boolean(activeGroup?.selected.has(file));
		}
		resetCrop.disabled = saveCrop.disabled = busy || !ready || loadingOptions;
		status.textContent = mode === "ai" ? (loadingOptions ? "正在读取绘图配置…" : activeGroup?.status || optionsStatus) :
			mode === "crop" ? cropStatus : "";
	};
	const addSource = file => {
		const kind = file.group.startsWith("sku_") ? "sku" : file.group;
		const section = find(`[data-source-section="${kind}"]`);
		const label = document.createElement("label");
		const checkbox = document.createElement("input");
		checkbox.type = "checkbox";
		checkbox.setAttribute("aria-label", `选择 ${file.label} ${file.slot + 1}`);
		const caption = document.createElement("span");
		caption.textContent = file.label;
		const preview = thumbnail(file.url, "");
		label.append(checkbox, preview, caption);
		checkbox.addEventListener("change", () => {
			if (busy || !activeGroup) return;
			if (checkbox.checked) activeGroup.selected.add(file);
			else {
				activeGroup.selected.delete(file);
				activeGroup.skipped.delete(file);
			}
			saveSelection(activeGroup);
			renderSelection(activeGroup);
			update();
		});
		sourceControls.set(file, checkbox);
		section.hidden = false;
		section.querySelector(".ozon-picture-source-grid").append(label);
	};
	const updateSkuSources = (group, rows) => {
		const existing = new Map();
		for (const file of sourceControls.keys()) {
			if (file.group !== group) continue;
			if (!existing.has(file.name)) existing.set(file.name, []);
			existing.get(file.name).push(file);
		}
		for (const row of rows) {
			const file = existing.get(row.name)?.shift();
			if (file) {
				Object.assign(file, row);
				sourceControls.get(file).setAttribute("aria-label", `选择 ${file.label} ${file.slot + 1}`);
			} else addSource({ ...row, group, label: skuTargets.get(group) });
		}
		for (const files of existing.values()) {
			for (const file of files) {
				sourceControls.get(file).closest("label").remove();
				sourceControls.delete(file);
				for (const group of groups) {
					group.selected.delete(file);
					group.skipped.delete(file);
				}
			}
		}
	};
	const refreshSkuSources = galleries => {
		for (const [group, rows] of Object.entries(galleries)) updateSkuSources(group, rows);
		for (const group of groups) {
			saveSelection(group);
			renderSelection(group);
		}
	};
	for (const file of images) addSource(file);
	renderResults();
	const getSourceCrop = () => {
		const sx = original.naturalWidth / canvas.width;
		const sy = original.naturalHeight / canvas.height;
		return { x: area.x * sx, y: area.y * sy, width: area.width * sx, height: area.height * sy };
	};
	const getCropOutputSize = source => area.outputSize || {
		width: Math.max(1, Math.round(source.width)),
		height: Math.max(1, Math.round(source.height)),
	};
	const draw = () => {
		if (!area) return;
		const { x, y, width, height } = area;
		ctx.clearRect(0, 0, canvas.width, canvas.height);
		ctx.drawImage(original, 0, 0, canvas.width, canvas.height);
		ctx.fillStyle = "rgb(0 0 0 / 70%)";
		ctx.fillRect(0, 0, canvas.width, y);
		ctx.fillRect(0, y + height, canvas.width, canvas.height - y - height);
		ctx.fillRect(0, y, x, height);
		ctx.fillRect(x + width, y, canvas.width - x - width, height);
		ctx.strokeStyle = "#fff";
		ctx.lineWidth = 2;
		ctx.strokeRect(x, y, width, height);
		ctx.fillStyle = "#fff";
		ctx.fillRect(x + width - 8, y + height - 8, 8, 8);
		const output = getCropOutputSize(getSourceCrop());
		find("[data-crop-size]").textContent = `${output.width} × ${output.height}`;
	};
	const reset = () => {
		const { naturalWidth, naturalHeight } = original;
		const scale = Math.min(1, naturalWidth / cropOutputSize.width, naturalHeight / cropOutputSize.height);
		const width = cropOutputSize.width * scale * canvas.width / naturalWidth;
		const height = cropOutputSize.height * scale * canvas.height / naturalHeight;
		area = { x: (canvas.width - width) / 2, y: (canvas.height - height) / 2, width, height, outputSize: cropOutputSize };
		draw();
	};
	original.onload = () => {
		const scale = Math.min(1, 1000 / Math.max(original.naturalWidth, original.naturalHeight));
		canvas.width = Math.max(1, Math.round(original.naturalWidth * scale));
		canvas.height = Math.max(1, Math.round(original.naturalHeight * scale));
		ready = true;
		cropStatus = "拖动裁切框可移动，拖动右下角可调整大小。";
		reset();
		update();
	};
	original.onerror = () => {
		cropStatus = "无法读取图片，请重新打开。";
		update();
	};
	original.src = image.url;

	const point = event => {
		const bounds = canvas.getBoundingClientRect();
		return {
			x: Math.min(canvas.width, Math.max(0, (event.clientX - bounds.left) * canvas.width / bounds.width)),
			y: Math.min(canvas.height, Math.max(0, (event.clientY - bounds.top) * canvas.height / bounds.height)),
		};
	};
	canvas.addEventListener("pointerdown", event => {
		if (event.button !== 0 || !ready || busy || loadingOptions) return;
		const p = point(event);
		const { x, y, width, height } = area;
		const edge = Math.max(10, 12 * canvas.width / canvas.getBoundingClientRect().width);
		const corner = Math.abs(p.x - x - width) <= edge && Math.abs(p.y - y - height) <= edge;
		const inside = p.x >= x && p.x <= x + width && p.y >= y && p.y <= y + height;
		drag = { ...p, area: { ...area }, mode: corner ? "resize" : inside ? "move" : "draw" };
		canvas.setPointerCapture(event.pointerId);
	});
	canvas.addEventListener("pointermove", event => {
		if (!drag) return;
		const p = point(event);
		const dx = p.x - drag.x, dy = p.y - drag.y;
		const { x, y, width, height } = drag.area;
		if (drag.mode === "move") {
			area.x = Math.min(canvas.width - width, Math.max(0, x + dx));
			area.y = Math.min(canvas.height - height, Math.max(0, y + dy));
		} else if (drag.mode === "resize") {
			const resizedWidth = Math.min(canvas.width - x, Math.max(1, width + dx));
			const resizedHeight = Math.min(canvas.height - y, Math.max(1, height + dy));
			area.width = resizedWidth;
			area.height = resizedHeight;
			area.outputSize = resizedWidth === width && resizedHeight === height ? drag.area.outputSize : null;
		} else if (Math.abs(dx) > 1 && Math.abs(dy) > 1) {
			area = { x: Math.min(p.x, drag.x), y: Math.min(p.y, drag.y), width: Math.abs(dx), height: Math.abs(dy) };
		}
		draw();
	});
	for (const event of ["pointerup", "lostpointercapture", "pointercancel"]) {
		canvas.addEventListener(event, () => { drag = null; });
	}
	resetCrop.addEventListener("click", reset);

	const detailPanel = find("[data-detail-crop-panel]");
	const detailCrop = mountOzonDetailCrop({
		panel: detailPanel,
		images: [...detailImages],
		available: canCropDetails,
		setBusy(value) {
			busy = value;
			update();
		},
		async save(sources, files) {
			await saveDetails(sources, files);
			dialog.close();
		},
	});

	for (const tab of dialog.querySelectorAll("[data-mode]")) {
		tab.addEventListener("click", () => {
			hidePreview();
			closeSkuPicker();
			mode = tab.dataset.mode;
			find("[data-ai-panel]").hidden = mode !== "ai";
			find("[data-crop-panel]").hidden = mode !== "crop";
			detailPanel.hidden = mode !== "detail";
			if (mode === "detail") void detailCrop.show();
			for (const button of dialog.querySelectorAll("[data-mode]")) {
				button.setAttribute("aria-pressed", String(button === tab));
			}
			update();
		});
	}

	const close = () => { if (!busy) dialog.close(); };
	find("[data-close]").addEventListener("click", close);
	dialog.addEventListener("cancel", event => { event.preventDefault(); close(); });
	dialog.addEventListener("close", () => {
		hoverPreview.destroy();
		closeSkuPicker();
		window.removeEventListener("resize", positionSkuPicker);
		dialog.remove();
		onClose();
	}, { once: true });

	async function changePictures(group, change) {
		if (busy) return;
		busy = true;
		if (group) group.status = "";
		update();
		try {
			await change();
		} catch (error) {
			const message = error.message || "图片操作失败，请重试。";
			if (group) group.status = message;
			else optionsStatus = message;
		} finally {
			busy = false;
			update();
		}
	}

	const mountDrawingGroup = (preset, index, models, shops) => {
		const host = find("[data-draw-groups]");
		host.insertAdjacentHTML("beforeend", drawingGroupMarkup(index + 1));
		const section = host.lastElementChild;
		const field = selector => section.querySelector(selector);
		const configuredPrompts = preset.prompts || [];
		const prompts = configuredPrompts.length ? configuredPrompts.map(prompt => ({ ...prompt })) :
			[{ instructions: preset.instructions || "" }];
		const group = {
			preset,
			toggle: field("[data-draw-toggle]"),
			panel: field("[data-draw-panel]"),
			form: field("[data-redraw]"),
			resultCountField: field("[data-result-count-field]"),
			previewCount: field("[data-redraw-count]"),
			prompts,
			start: field("[data-run]"),
			selection: field("[data-image-selection]"),
			count: field("[data-draw-count]"),
			upload: field("[data-reference-add]"),
			picker: field("[data-reference-input]"),
			selected: new Set(),
			skipped: new Set(),
			status: "",
		};
		const { form, selected, start, selection, upload, picker } = group;
		field("[data-draw-name]").textContent = preset.preset_name;
		form.elements.redraw_mode.value = preset.redraw_mode === COMBINED_MODE ? COMBINED_MODE : INDIVIDUAL_MODE;
		form.elements.result_count.value = prompts.length > 1 ? prompts.length : preset.result_count || 1;
		form.elements.model.replaceChildren(...models.map(model => new Option(model, model)));
		if (models.includes(preset.model)) form.elements.model.value = preset.model;
		form.elements.shop.replaceChildren(...shops.map(shop => new Option(shop.label, shop.id)));
		field("[data-shop-field]").hidden = shops.length === 1;
		form.elements.width.value = preset.width;
		form.elements.height.value = preset.height;
		const promptOptions = field("[data-draw-prompt-options]");
		const promptInput = form.elements.prompt;
		let activePrompt = 0;
		promptInput.value = prompts[0].instructions;
		const buttons = configuredPrompts.map((prompt, index) => {
			const button = document.createElement("button");
			button.type = "button";
			button.className = "btn btn-default btn-sm";
			button.dataset.drawPromptOption = "";
			button.textContent = prompt.prompt_name;
			button.setAttribute("aria-pressed", String(index === 0));
			button.addEventListener("click", () => {
				prompts[activePrompt].instructions = promptInput.value;
				activePrompt = index;
				promptInput.value = prompts[index].instructions;
				for (const option of buttons) option.setAttribute("aria-pressed", String(option === button));
			});
			return button;
		});
		promptOptions.replaceChildren(...buttons);
		promptOptions.hidden = !buttons.length;
		const referenceGroup = `redraw_ref_${preset.id}`;
		const addReferences = references => {
			const known = new Set(Array.from(selected).filter(file => file.group === referenceGroup).map(file => file.slot));
			for (const file of references) {
				if (!known.has(file.slot)) selected.add({ ...file, group: referenceGroup, label: "手动参考图" });
			}
		};
		addReferences(referenceImages(preset.id));
		let saved;
		try {
			saved = JSON.parse(localStorage.getItem(`${selectionKey}:${preset.id}`));
		} catch { /* Fall back to existing references and results. */ }
		if (Array.isArray(saved)) {
			const available = new Map([...images, ...selected].map(file => [sourceKey(file), file]));
			selected.clear();
			for (const [key, skipped] of saved) {
				const file = available.get(key);
				if (!file) continue;
				selected.add(file);
				if (skipped) group.skipped.add(file);
			}
		} else {
			for (const file of images) {
				if (latestResult(group, file)) selected.add(file);
			}
		}
		groups.push(group);
		activeGroup ||= group;
		group.toggle.addEventListener("click", () => {
			hidePreview();
			activeGroup = activeGroup === group ? null : group;
			update();
		});
		form.addEventListener("change", update);
		const uploadReferences = files => {
			if (!files.length) return;
			void changePictures(group, async () => {
				const result = await editRedraw("upload_reference", { preset: preset.id }, files);
				addReferences(result.images);
				saveSelection(group);
				renderSelection(group);
			});
		};
		upload.addEventListener("click", () => picker.click());
		picker.addEventListener("change", () => {
			const files = Array.from(picker.files);
			picker.value = "";
			uploadReferences(files);
		});
		selection.addEventListener("dragover", event => {
			if (!event.dataTransfer?.types.includes("Files")) return;
			event.preventDefault();
			event.dataTransfer.dropEffect = busy ? "none" : "copy";
		});
		selection.addEventListener("drop", event => {
			event.preventDefault();
			uploadReferences(Array.from(event.dataTransfer?.files || []));
		});
		form.addEventListener("submit", event => {
			event.preventDefault();
			if (start.disabled) return;
			const { redraw_mode, result_count, ...options } = Object.fromEntries(new FormData(form));
			const combined = redraw_mode === COMBINED_MODE;
			const resultCount = prompts.length > 1 ? 1 : Number(result_count);
			if (combined && !start.formNoValidate && (!Number.isSafeInteger(resultCount) || resultCount < 1)) {
				group.status = "最终生成数量必须是大于零的整数。";
				update();
				return;
			}
			prompts[activePrompt].instructions = promptInput.value;
			if (!start.formNoValidate && prompts.some(prompt => !prompt.instructions.trim())) {
				group.status = "本组有空白提示词，请填写后再重绘。";
				update();
				return;
			}
			const values = { ...options, preset: preset.id };
			void changePictures(group, async () => {
				saveSelection(group);
				const batch = [...selected];
				const participating = batch.filter(file => !group.skipped.has(file));
				const requests = [];
				const references = combined ? participating.map(file => ({
					group: file.group, slot: file.slot, source: file.name,
				})) : undefined;
				for (const file of batch) {
					if (group.skipped.has(file)) requests.push({ file, keepOriginal: true });
					else if (!combined || file === participating[0]) {
						for (const prompt of prompts) {
							requests.push({ file, references, count: combined ? resultCount : 1,
								prompt: prompt.instructions, promptName: prompt.prompt_name });
						}
					}
				}
				const total = requests.reduce((sum, request) => sum + (request.count ?? 1), 0);
				group.status = "正在提交任务…";
				update();
				await redraw(requests, values);
				group.status = `已提交 ${total} 张图片，可在左侧任务栏查看进度。`;
			});
		});
		renderSelection(group);
	};
	saveCrop.addEventListener("click", async () => {
		if (saveCrop.disabled) return;
		busy = true;
		cropStatus = "正在保存裁切…";
		update();
		try {
			const output = document.createElement("canvas");
			const source = getSourceCrop();
			const size = getCropOutputSize(source);
			output.width = size.width;
			output.height = size.height;
			const context = output.getContext("2d");
			context.imageSmoothingQuality = "high";
			context.drawImage(original, source.x, source.y, source.width, source.height, 0, 0, size.width, size.height);
			const blob = await new Promise(resolve => output.toBlob(resolve, "image/webp", 0.94));
			if (!blob) throw new Error("这张图无法裁切，请重试。");
			await save(image, blob);
			dialog.close();
		} catch (error) {
			cropStatus = error.message || "保存裁切失败。";
		} finally {
			busy = false;
			update();
		}
	});

	update();
	dialog.showModal();
	loadOptions().then(({ models, shops, settings }) => {
		if (!dialog.open) return;
		if (settings?.crop) {
			cropOutputSize = settings.crop;
			if (ready) reset();
		}
		for (const [index, preset] of (settings?.drawing_presets || []).entries()) {
			mountDrawingGroup(preset, index, models, shops);
		}
		renderResults();
		if (!groups.length) optionsStatus = "请在商品采集工作台设置中添加 Ozon 绘图预设。";
		else optionsStatus = !models.length || !shops.length ? "需要配置图像模型和临时图片店铺。" : "";
	}).catch(() => {
		optionsStatus = "无法读取绘图配置。";
	}).finally(() => {
		loadingOptions = false;
		update();
	});
	return {
		updateResults(rows, galleries = {}) {
			if (!dialog.open) return;
			results.clear();
			for (const row of rows) results.set(row.id, row);
			for (const id of selectedResults) if (!results.has(id)) selectedResults.delete(id);
			if (Object.keys(galleries).length) refreshSkuSources(galleries);
			renderResults();
			update();
		},
	};
}
