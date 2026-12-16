import { mountOzonDetailCrop } from "./ozon_detail_crop.js?v=3";
import { mountOzonImageHoverPreview } from "./ozon_image_hover_preview.js?v=2";

const DEFAULT_IMAGE_SIZE = { width: 768, height: 1024 };
const IMAGE_SECTIONS = [["main", "主图"], ["sku", "SKU"], ["detail", "详情图"], ["review", "评论图"]];
const INDIVIDUAL_MODE = "逐张重绘";
const COMBINED_MODE = "合并参考图";
const REDRAW_SUBMIT_COOLDOWN_MS = 580;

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
					<button type="button" class="btn btn-default btn-sm" data-clear-references disabled>全部移除</button>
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

export function openOzonImageEditor({ root, image, images, cropImages = [image], detailImages, results: savedResults, skuLabels, galleries, referenceImages,
	canCropDetails, selectionKey, cropFollowImage = false, onCropFollowImageChange, loadOptions,
	redraw, editRedraw, addToSku, addToSkuGalleries, save, saveDetails, onClose }) {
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
			<aside class="ozon-picture-crop-library" data-crop-library aria-label="裁切图片列表"></aside>
			<div class="ozon-picture-crop-workspace">
				<div class="ozon-picture-crop-stage"><canvas aria-label="裁切区域"></canvas></div>
				<footer>
					<div class="ozon-picture-crop-size" data-crop-size>
						<label>宽 <input type="number" class="form-control input-sm" min="1" max="32767" step="1" data-crop-width></label>
						<span aria-hidden="true">×</span>
						<label>高 <input type="number" class="form-control input-sm" min="1" max="32767" step="1" data-crop-height></label>
					</div>
					<label class="ozon-picture-crop-follow"><input type="checkbox" data-crop-follow>跟随图片</label>
					<label class="ozon-picture-crop-follow"><input type="checkbox" data-crop-free>任意裁切</label>
					<button type="button" class="btn btn-default btn-sm" data-reset-crop disabled>重置裁切框</button>
					<button type="button" class="btn btn-default btn-sm" data-save-crop disabled>裁切并保存</button>
					<button type="button" class="btn btn-primary btn-sm" data-save-crop-next disabled>裁切并下一张</button>
				</footer>
			</div>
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
	let original;
	const output = find("[data-draw-results]");
	const canvas = find("canvas");
	const ctx = canvas.getContext("2d");
	const status = find("[data-status]");
	const resetCrop = find("[data-reset-crop]");
	const followImage = find("[data-crop-follow]");
	const freeCrop = find("[data-crop-free]");
	const cropWidth = find("[data-crop-width]");
	const cropHeight = find("[data-crop-height]");
	const saveCrop = find("[data-save-crop]");
	const saveCropNext = find("[data-save-crop-next]");
	const cropLibrary = find("[data-crop-library]");
	const cropThumbnails = new Map();
	let cropImage = image;
	followImage.checked = cropFollowImage;
	const groups = [];
	const results = new Map(savedResults.map(row => [row.id, row]));
	const selectedResults = new Set();
	let taskStates = null;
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
	let area, drag, imageBounds;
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
				group.pending.delete(file);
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
				group.pending.delete(file);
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
				[sourceKey(file), group.skipped.has(file), group.pending.get(file)])));
		} catch { /* Selection still works when browser storage is unavailable. */ }
	};
	// A task may finish after the user has opened another preset or added more images.
	// Operation IDs survive retries, including a retry submitted under a new task ID.
	const releaseCompleted = group => {
		if (!taskStates || !group.pending.size) return;
		let changed = false;
		for (const [file, { task, ids }] of group.pending) {
			const state = taskStates.get(task);
			if (state === "running" || state === "queued" || state === "cancelled") continue;
			if (state !== "ready" && !(ids.length && ids.every(id => results.has(id)))) continue;
			group.pending.delete(file);
			group.selected.delete(file);
			group.skipped.delete(file);
			changed = true;
		}
		if (changed) {
			saveSelection(group);
			renderSelection(group);
			if (!group.pending.size) group.status = "任务已完成，已清除本次选图。";
		}
	};
	const renderResults = () => {
		hoverPreview.hideWithin(output);
		// Newest batch first, with each batch in the order selected under its prompt.
		const ordered = [...results.values()].reverse().sort((a, b) => {
			const [batchA, positionA] = a.result_order || ["", 0];
			const [batchB, positionB] = b.result_order || ["", 0];
			return batchB.localeCompare(batchA) || positionA - positionB;
		});
		const cards = ordered.map(result => {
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
		const assigned = new Set([...skuTargets.keys()].flatMap(group => (galleries[group] || []).map(file => file.name)));
		bulkSku.disabled = busy || !skuTargets.size || !selectedResults.size;
		for (const button of allSkuButtons) button.disabled = bulkSku.disabled;
		clearResults.disabled = busy || !selectedResults.size;
		selectedCount.textContent = selectedResults.size ? `已选 ${selectedResults.size} 张` : "";
		for (const button of output.querySelectorAll("[data-redraw-result-select]")) {
			const inSku = assigned.has(results.get(button.dataset.redrawResultSelect)?.name);
			button.disabled = busy;
			button.setAttribute("aria-pressed", String(selectedResults.has(button.dataset.redrawResultSelect)));
			button.closest("figure").toggleAttribute("data-added-to-sku", inSku);
			if (inSku) button.setAttribute("aria-description", "已添加到 SKU");
			else button.removeAttribute("aria-description");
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
				const { added } = await addToSkuGalleries(gallery, resultIds);
				for (const id of resultIds) selectedResults.delete(id);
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
		const openAbove = below < 320 && above > below;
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
		const bulk = trigger === bulkSku;
		const selectedSkus = new Set();
		const actionsBar = document.createElement("div");
		actionsBar.className = "ozon-sku-picker-bulk-actions";
		const count = document.createElement("small");
		count.setAttribute("aria-live", "polite");
		actionsBar.append(count);
		const galleryButtons = [];
		const updateSelection = () => {
			count.textContent = `已选 ${selectedSkus.size} 个 SKU`;
			for (const button of galleryButtons) button.disabled = !selectedSkus.size;
		};
		if (bulk) {
			for (const [gallery, label] of [["main", "主图"], ["detail", "详情图"]]) {
				const button = document.createElement("button");
				button.type = "button";
				button.className = "btn btn-default btn-sm";
				button.dataset.bulkSkuGallery = gallery;
				button.textContent = `添加到${label}`;
				button.addEventListener("click", () => {
					if (busy || !selectedSkus.size) return;
					const skuGroups = [...selectedSkus];
					closeSkuPicker();
					trigger.focus({ preventScroll: true });
					const active = activeGroup;
					void changePictures(active, async () => {
						const { added } = await addToSkuGalleries(gallery, ids, skuGroups);
						for (const id of ids) selectedResults.delete(id);
						const message = added ? `已添加到所选 ${skuGroups.length} 个 SKU 的${label}，共新增 ${added} 张。` :
							`所选 SKU 的${label}已包含这些图片。`;
						if (active) active.status = message;
						else optionsStatus = message;
					});
				});
				galleryButtons.push(button);
				actionsBar.append(button);
			}
			updateSelection();
		}

		const firstImages = new Map();
		for (const file of sourceControls.keys()) {
			if (!firstImages.has(file.group)) firstImages.set(file.group, file.url);
		}
		const cards = Array.from(skuLabels, ([sku, name]) => {
			const card = document.createElement(bulk ? "label" : "article");
			card.className = "ozon-sku-picker-card";
			if (sku === sourceSku) card.dataset.sourceSku = "";
			const title = document.createElement("strong");
			title.textContent = name;
			const media = document.createElement("div");
			media.className = "ozon-sku-picker-media";
			const main = `sku_main_${sku.slice(4)}`;
			const url = firstImages.get(sku) || galleries[main]?.[0]?.url;
			if (url) {
				const photo = new Image();
				photo.alt = "";
				photo.src = url;
				media.append(photo);
			} else media.textContent = "无图";
			if (bulk) {
				const checkbox = document.createElement("input");
				checkbox.type = "checkbox";
				checkbox.dataset.skuCheck = sku;
				checkbox.setAttribute("aria-label", name);
				checkbox.addEventListener("change", () => {
					if (checkbox.checked) selectedSkus.add(sku);
					else selectedSkus.delete(sku);
					updateSelection();
				});
				card.append(checkbox, media, title);
				return card;
			}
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
		});
		skuPicker.replaceChildren(...(bulk ? [actionsBar, ...cards] : cards));
		skuPicker.scrollTop = 0;
		skuPickerTrigger = trigger;
		skuPicker.showPopover({ source: trigger });
		trigger.setAttribute("aria-expanded", "true");
		positionSkuPicker();
		skuPicker.querySelector(bulk ? "[data-sku-check]" : "button")?.focus({ preventScroll: true });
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
			const { added } = await addToSku(target, ids);
			for (const id of ids) selectedResults.delete(id);
			const label = skuTargets.get(target);
			const message = added ? `已向「${label}」添加 ${added} 张图片。` : `所选图片已在「${label}」中。`;
			if (active) active.status = message;
			else optionsStatus = message;
		});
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
			group.clear.disabled = busy || !open || !group.selected.size;
			const imageCount = group.selected.size - group.skipped.size;
			const needsAI = imageCount > 0;
			const generationCount = (combined ? 1 : imageCount) * promptCount;
			group.previewCount.textContent = needsAI && promptCount > 1 ? `${promptCount} 条提示词 · 预计生成 ${generationCount} 张` : "";
			group.start.disabled = busy || Boolean(group.submitCooldown) || !open || loadingOptions || !group.selected.size ||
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
		resetCrop.disabled = saveCrop.disabled = saveCropNext.disabled = followImage.disabled = freeCrop.disabled =
			busy || !ready || loadingOptions;
		cropWidth.disabled = cropHeight.disabled = saveCrop.disabled || freeCrop.checked;
		for (const [file, button] of cropThumbnails) {
			button.disabled = busy;
			button.setAttribute("aria-pressed", String(cropImage === file));
		}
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
		label.append(checkbox, thumbnail(file.url, ""));
		if (kind === "sku") {
			const caption = document.createElement("span");
			caption.textContent = file.label;
			label.append(caption);
		}
		checkbox.addEventListener("change", () => {
			if (busy || !activeGroup) return;
			if (checkbox.checked) activeGroup.selected.add(file);
			else {
				activeGroup.pending.delete(file);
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
	for (const file of images) addSource(file);
	renderResults();
	const cropBounds = () => followImage.checked ? imageBounds : {
		x: 0, y: 0, width: canvas.width, height: canvas.height,
	};
	const clamp = (value, minimum, maximum) => Math.max(minimum, Math.min(value, maximum));
	const getCropOutputSize = () => !freeCrop.checked ? area.outputSize : {
		width: Math.max(1, Math.round(area.width * original.naturalWidth / imageBounds.width)),
		height: Math.max(1, Math.round(area.height * original.naturalHeight / imageBounds.height)),
	};
	const cropAspect = () => area.outputSize.width / area.outputSize.height *
		(imageBounds.width / original.naturalWidth) / (imageBounds.height / original.naturalHeight);
	const cropHandles = ({ x, y, width, height }) => [
		[-1, -1, "nwse-resize"], [1, -1, "nesw-resize"], [-1, 1, "nesw-resize"], [1, 1, "nwse-resize"],
		[0, -1, "ns-resize"], [0, 1, "ns-resize"], [-1, 0, "ew-resize"], [1, 0, "ew-resize"],
	].map(([sideX, sideY, cursor]) => ({
		sideX, sideY, cursor, x: x + (sideX + 1) * width / 2, y: y + (sideY + 1) * height / 2,
	}));
	const hitCropHandle = (point, bounds) => {
		let result;
		let nearest = 11;
		for (const handle of cropHandles(area)) {
			const distance = Math.hypot((point.x - handle.x) * bounds.width / canvas.width,
				(point.y - handle.y) * bounds.height / canvas.height);
			if (distance >= nearest) continue;
			nearest = distance;
			result = handle;
		}
		return result;
	};
	const draw = () => {
		if (!area) return;
		const { x, y, width, height } = area;
		ctx.fillStyle = "#fff";
		ctx.fillRect(0, 0, canvas.width, canvas.height);
		ctx.drawImage(original, imageBounds.x, imageBounds.y, imageBounds.width, imageBounds.height);
		ctx.fillStyle = "rgb(0 0 0 / 70%)";
		ctx.fillRect(0, 0, canvas.width, y);
		ctx.fillRect(0, y + height, canvas.width, canvas.height - y - height);
		ctx.fillRect(0, y, x, height);
		ctx.fillRect(x + width, y, canvas.width - x - width, height);
		ctx.strokeStyle = "#fff";
		ctx.lineWidth = 2;
		ctx.strokeRect(x, y, width, height);
		const handleSize = Math.min(11 * canvas.width / (canvas.clientWidth || canvas.width), width / 3, height / 3);
		ctx.fillStyle = "#fff";
		ctx.strokeStyle = "#2563eb";
		ctx.lineWidth = Math.min(2, handleSize / 4);
		for (const handle of cropHandles(area)) {
			const left = clamp(handle.x - handleSize / 2, 0, canvas.width - handleSize);
			const top = clamp(handle.y - handleSize / 2, 0, canvas.height - handleSize);
			ctx.fillRect(left, top, handleSize, handleSize);
			ctx.strokeRect(left, top, handleSize, handleSize);
		}
		const output = getCropOutputSize();
		cropWidth.value = output.width;
		cropHeight.value = output.height;
	};
	const reset = (size = cropOutputSize) => {
		const { naturalWidth, naturalHeight } = original;
		const scale = Math.min(1, naturalWidth / size.width, naturalHeight / size.height);
		const width = size.width * scale * imageBounds.width / naturalWidth;
		const height = size.height * scale * imageBounds.height / naturalHeight;
		drag = null;
		area = { x: (canvas.width - width) / 2, y: (canvas.height - height) / 2, width, height, outputSize: size };
		draw();
	};
	function selectCropImage(file, savedStatus = "") {
		cropImage = file;
		ready = false;
		area = drag = null;
		ctx.clearRect(0, 0, canvas.width, canvas.height);
		cropWidth.value = cropHeight.value = "";
		const prefix = savedStatus ? `${savedStatus} · ` : "";
		cropStatus = prefix + "正在读取图片…";
		const preview = new Image();
		original = preview;
		preview.onload = () => {
			if (original !== preview || !dialog.open) return;
			const scale = Math.min(1, 1000 / Math.max(preview.naturalWidth, preview.naturalHeight));
			const width = Math.max(1, Math.round(preview.naturalWidth * scale));
			const height = Math.max(1, Math.round(preview.naturalHeight * scale));
			canvas.width = canvas.height = Math.max(width, height);
			imageBounds = { x: (canvas.width - width) / 2, y: (canvas.height - height) / 2, width, height };
			ready = true;
			cropStatus = prefix + "拖动裁切框可移动，拖动四角或边中点可调整大小。";
			reset();
			update();
		};
		preview.onerror = () => {
			if (original !== preview || !dialog.open) return;
			cropStatus = prefix + "无法读取这张图片。点击缩略图可重试。";
			update();
		};
		preview.src = file.url;
		update();
		if (mode === "crop") cropThumbnails.get(file)?.scrollIntoView({ block: "nearest" });
	}
	for (const [index, file] of cropImages.entries()) {
		const label = file.label || "图片";
		const button = document.createElement("button");
		button.type = "button";
		button.setAttribute("aria-label", `第 ${index + 1} 张，${label}`);
		button.title = label;
		const preview = new Image();
		preview.src = file.url;
		preview.alt = "";
		preview.loading = "lazy";
		const caption = document.createElement("span");
		caption.textContent = label;
		button.append(preview, caption);
		button.addEventListener("click", () => {
			if (!busy && (file !== cropImage || !ready)) selectCropImage(file);
		});
		cropThumbnails.set(file, button);
		cropLibrary.append(button);
	}

	const point = (event, bounds = canvas.getBoundingClientRect()) => {
		const { x, y, width, height } = cropBounds();
		return {
			x: clamp((event.clientX - bounds.left) * canvas.width / bounds.width, x, x + width),
			y: clamp((event.clientY - bounds.top) * canvas.height / bounds.height, y, y + height),
		};
	};
	canvas.addEventListener("pointerdown", event => {
		if (event.button !== 0 || !ready || busy || loadingOptions || drag) return;
		const bounds = canvas.getBoundingClientRect();
		const p = point(event, bounds);
		const { x, y, width, height } = area;
		const handle = hitCropHandle(p, bounds);
		const inside = p.x >= x && p.x <= x + width && p.y >= y && p.y <= y + height;
		drag = { ...p, pointerId: event.pointerId, area: { ...area }, handle, mode: handle ? "resize" : inside ? "move" : "draw" };
		canvas.setPointerCapture(event.pointerId);
	});
	function updateCropGesture(event) {
		if (drag?.pointerId !== event.pointerId) return;
		const p = point(event);
		const dx = p.x - drag.x, dy = p.y - drag.y;
		if (dx === drag.dx && dy === drag.dy) return;
		if (!dx && !dy && drag.dx === undefined) return;
		drag.dx = dx;
		drag.dy = dy;
		const { x, y, width, height } = drag.area;
		const bounds = cropBounds();
		const right = bounds.x + bounds.width, bottom = bounds.y + bounds.height;
		if (drag.mode === "move") {
			area.x = clamp(x + dx, bounds.x, right - width);
			area.y = clamp(y + dy, bounds.y, bottom - height);
		} else if (drag.mode === "resize") {
			const { sideX, sideY } = drag.handle;
			const anchorX = x + (sideX === -1 ? width : sideX === 0 ? width / 2 : 0);
			const anchorY = y + (sideY === -1 ? height : sideY === 0 ? height / 2 : 0);
			const maxWidth = sideX === -1 ? anchorX - bounds.x : sideX === 1 ? right - anchorX :
				2 * Math.min(anchorX - bounds.x, right - anchorX);
			const maxHeight = sideY === -1 ? anchorY - bounds.y : sideY === 1 ? bottom - anchorY :
				2 * Math.min(anchorY - bounds.y, bottom - anchorY);
			const desiredWidth = width + sideX * dx;
			const desiredHeight = height + sideY * dy;
			let nextWidth = sideX ? Math.min(maxWidth, Math.max(1, desiredWidth)) : width;
			let nextHeight = sideY ? Math.min(maxHeight, Math.max(1, desiredHeight)) : height;
			if (!freeCrop.checked) {
				const aspect = cropAspect();
				const projectedHeight = !sideX ? desiredHeight : !sideY ? desiredWidth / aspect :
					(desiredWidth * aspect + desiredHeight) / (aspect * aspect + 1);
				nextHeight = Math.min(maxHeight, maxWidth / aspect, Math.max(1, projectedHeight));
				nextWidth = nextHeight * aspect;
			}
			area = { ...drag.area, x: anchorX - (1 - sideX) * nextWidth / 2, y: anchorY - (1 - sideY) * nextHeight / 2,
				width: nextWidth, height: nextHeight };
		} else if (Math.abs(dx) > 1 && Math.abs(dy) > 1) {
			const aspect = cropAspect();
			const nextWidth = freeCrop.checked ? Math.abs(dx) : Math.min(Math.abs(dx), Math.abs(dy) * aspect);
			const nextHeight = freeCrop.checked ? Math.abs(dy) : nextWidth / aspect;
			area = { ...area, x: dx < 0 ? drag.x - nextWidth : drag.x, y: dy < 0 ? drag.y - nextHeight : drag.y,
				width: nextWidth, height: nextHeight };
		} else area = { ...drag.area };
		draw();
	}
	canvas.addEventListener("pointermove", event => {
		if (drag) {
			updateCropGesture(event);
		} else if (ready && area && !busy) {
			const bounds = canvas.getBoundingClientRect();
			const p = point(event, bounds);
			const { x, y, width, height } = area;
			const inside = p.x >= x && p.x <= x + width && p.y >= y && p.y <= y + height;
			canvas.style.cursor = hitCropHandle(p, bounds)?.cursor || (inside ? "move" : "");
		}
	});
	for (const event of ["pointerup", "lostpointercapture", "pointercancel"]) {
		canvas.addEventListener(event, pointer => {
			if (drag?.pointerId !== pointer.pointerId) return;
			if (event === "pointerup") updateCropGesture(pointer);
			drag = null;
		});
	}
	resetCrop.addEventListener("click", () => reset());
	function applyCropSize() {
		if (cropWidth.disabled) return;
		const width = clamp(Math.round(cropWidth.valueAsNumber) || area.outputSize.width, 1, 32767);
		const height = clamp(Math.round(cropHeight.valueAsNumber) || area.outputSize.height, 1, 32767);
		if (width !== area.outputSize.width || height !== area.outputSize.height) reset({ width, height });
		else draw();
	}
	for (const field of [cropWidth, cropHeight]) {
		field.addEventListener("change", applyCropSize);
		field.addEventListener("keydown", event => {
			if (event.key !== "Enter") return;
			event.preventDefault();
			applyCropSize();
		});
	}
	freeCrop.addEventListener("change", () => {
		drag = null;
		if (!freeCrop.checked && area) {
			const aspect = cropAspect();
			const width = Math.min(area.width, area.height * aspect);
			const height = width / aspect;
			area = { ...area, x: area.x + (area.width - width) / 2, y: area.y + (area.height - height) / 2, width, height };
		}
		update();
		draw();
	});
	followImage.addEventListener("change", () => {
		onCropFollowImageChange?.(followImage.checked);
		drag = null;
		if (followImage.checked && area) {
			const bounds = cropBounds();
			const scale = Math.min(1, bounds.width / area.width, bounds.height / area.height);
			const width = area.width * scale, height = area.height * scale;
			area = {
				...area, width, height,
				x: clamp(area.x + (area.width - width) / 2, bounds.x, bounds.x + bounds.width - width),
				y: clamp(area.y + (area.height - height) / 2, bounds.y, bounds.y + bounds.height - height),
			};
		}
		draw();
	});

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
			if (mode === "crop") {
				cropThumbnails.get(cropImage)?.scrollIntoView({ block: "nearest" });
				draw();
			}
			for (const button of dialog.querySelectorAll("[data-mode]")) {
				button.setAttribute("aria-pressed", String(button === tab));
			}
			update();
		});
	}

	const close = () => { if (!busy) dialog.close(); };
	find("[data-close]").addEventListener("click", close);
	function isBackdrop(event) {
		if (event.target !== dialog) return false;
		const { left, right, top, bottom } = dialog.getBoundingClientRect();
		return event.clientX < left || event.clientX > right || event.clientY < top || event.clientY > bottom;
	}
	let pressedBackdrop = false;
	dialog.addEventListener("pointerdown", event => {
		pressedBackdrop = event.isPrimary && event.button === 0 && isBackdrop(event);
	});
	dialog.addEventListener("pointercancel", () => { pressedBackdrop = false; });
	dialog.addEventListener("click", event => {
		const dismiss = pressedBackdrop && isBackdrop(event);
		pressedBackdrop = false;
		if (dismiss) close();
	});
	dialog.addEventListener("cancel", event => { event.preventDefault(); close(); });
	dialog.addEventListener("close", () => {
		hoverPreview.destroy();
		closeSkuPicker();
		for (const group of groups) clearTimeout(group.submitCooldown);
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
			clear: field("[data-clear-references]"),
			selection: field("[data-image-selection]"),
			count: field("[data-draw-count]"),
			upload: field("[data-reference-add]"),
			picker: field("[data-reference-input]"),
			selected: new Set(),
			pending: new Map(),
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
		const asReference = file => ({ ...file, group: referenceGroup, label: "手动参考图" });
		let saved;
		try {
			saved = JSON.parse(localStorage.getItem(`${selectionKey}:${preset.id}`));
		} catch { /* Start with an empty selection if storage is unavailable. */ }
		if (Array.isArray(saved)) {
			const sources = [...images, ...referenceImages(preset.id).map(asReference)];
			const available = new Map(sources.map(file => [sourceKey(file), file]));
			for (const [key, skipped, pending] of saved) {
				const file = available.get(key);
				if (!file) continue;
				selected.add(file);
				if (skipped) group.skipped.add(file);
				if (pending?.task && Array.isArray(pending.ids)) group.pending.set(file, pending);
			}
			releaseCompleted(group);
		}
		group.clear.addEventListener("click", () => {
			if (group.clear.disabled) return;
			selected.clear();
			group.skipped.clear();
			group.pending.clear();
			group.status = "";
			saveSelection(group);
			renderSelection(group);
			update();
		});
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
				const previous = new Set(referenceImages(preset.id).map(file => file.slot));
				const result = await editRedraw("upload_reference", { preset: preset.id }, files);
				for (const file of result.images) {
					if (!previous.has(file.slot)) selected.add(asReference(file));
				}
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
			group.submitCooldown = setTimeout(() => {
				group.submitCooldown = null;
				if (dialog.open) update();
			}, REDRAW_SUBMIT_COOLDOWN_MS);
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
				const submission = await redraw(requests, values);
				if (submission?.task) {
					let offset = 0;
					// For merged references every input depends on the same set of outputs.
					for (const file of batch) group.pending.set(file, { task: submission.task, ids: [] });
					for (const request of requests) {
						const end = offset + (request.count ?? 1);
						const ids = submission.resultIds?.slice(offset, end) || [];
						const inputs = request.references ? participating : [request.file];
						for (const file of inputs) group.pending.get(file).ids.push(...ids);
						offset = end;
					}
					saveSelection(group);
				}
				group.status = `已提交 ${total} 张图片，可在左侧任务栏查看进度。`;
			});
		});
		renderSelection(group);
	};
	async function applyCrop(advance) {
		if (saveCrop.disabled) return;
		applyCropSize();
		busy = true;
		drag = null;
		cropStatus = "正在保存裁切…";
		update();
		try {
			const output = document.createElement("canvas");
			const size = getCropOutputSize();
			if (size.width > 32767 || size.height > 32767 || size.width * size.height > 32 * 1024 * 1024) {
				throw new Error("输出尺寸过大，请缩小裁切尺寸后重试。");
			}
			output.width = size.width;
			output.height = size.height;
			const context = output.getContext("2d");
			context.imageSmoothingQuality = "high";
			const { x, y, width, height } = imageBounds;
			const needsPadding = area.x < x || area.y < y || area.x + area.width > x + width || area.y + area.height > y + height;
			if (needsPadding) {
				context.fillStyle = "#fff";
				context.fillRect(0, 0, size.width, size.height);
			}
			context.scale(size.width / area.width, size.height / area.height);
			context.translate(-area.x, -area.y);
			context.drawImage(original, x, y, width, height);
			const blob = await new Promise(resolve => output.toBlob(resolve, "image/webp", 0.94));
			if (!blob) throw new Error("这张图无法裁切，请重试。");
			const saved = await save(cropImage, blob);
			if (!advance) {
				dialog.close();
				return;
			}
			Object.assign(cropImage, saved);
			cropThumbnails.get(cropImage).querySelector("img").src = cropImage.url;
			const sourcePreview = sourceControls.get(cropImage)?.parentElement.querySelector("img");
			if (sourcePreview) sourcePreview.src = cropImage.url;
			for (const group of groups) {
				if (group.selected.has(cropImage)) {
					group.pending.delete(cropImage);
					saveSelection(group);
					renderSelection(group);
				}
			}
			if (cropImage.group === "detail") detailCrop.replaceImage(cropImage);
			renderResults();
			const next = cropImages[cropImages.indexOf(cropImage) + 1];
			const coversOriginal = area.x <= x && area.y <= y &&
				area.x + area.width >= x + width && area.y + area.height >= y + height;
			const message = `${coversOriginal ? "已保留整张原图" : "已裁切"} · ${cropImage.label || "图片"} · ${size.width} × ${size.height}`;
			if (next) selectCropImage(next, message);
			else cropStatus = `${message} · 已到最后一张`;
		} catch (error) {
			cropStatus = error.message || "保存裁切失败。";
		} finally {
			busy = false;
			update();
		}
	}
	saveCrop.addEventListener("click", () => void applyCrop(false));
	saveCropNext.addEventListener("click", () => void applyCrop(true));

	dialog.showModal();
	selectCropImage(image);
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
		updateTasks(tasks) {
			if (!dialog.open) return;
			taskStates = new Map(tasks.map(task => [task.name, task.status]));
			for (const group of groups) releaseCompleted(group);
			update();
		},
		updateResults(rows) {
			if (!dialog.open) return;
			results.clear();
			for (const row of rows) results.set(row.id, row);
			for (const id of selectedResults) if (!results.has(id)) selectedResults.delete(id);
			for (const group of groups) releaseCompleted(group);
			renderResults();
			update();
		},
	};
}
