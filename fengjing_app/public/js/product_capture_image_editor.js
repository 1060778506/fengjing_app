import { mountDetailCrop } from "./product_capture_detail_crop.js?v=7";

const DEFAULT_SIZE = 1728;
const DEFAULT_DRAWING_MODEL = "gpt-image-2.6-sunburst";
const DRAWING_MODELS = {
	"gpt-image-2.6-flare": "GPT Image 2.6 Flare（快速）",
	"gpt-image-2.6-sunburst": "GPT Image 2.6 Sunburst（高品质）",
	"gpt-image-2.5-flare": "GPT Image 2.5 Flare（快速）",
	"gpt-image-2.5-sunburst": "GPT Image 2.5 Sunburst（高品质）",
};
const clamp = (value, min, max) => Math.min(max, Math.max(min, value));

function drawingModel(value) {
	return Object.hasOwn(DRAWING_MODELS, value) ? value : DEFAULT_DRAWING_MODEL;
}

function fitCrop(width, height, outputW, outputH) {
	const scale = Math.max(width / outputW, height / outputH);
	const w = Math.max(1, Math.round(outputW * scale));
	const h = Math.max(1, Math.round(outputH * scale));
	return {
		x: Math.floor((width - w) / 2), y: Math.floor((height - h) / 2),
		w, h, outputW, outputH, rotation: 0,
	};
}

function limitCrop(area, { left, top, width, height }) {
	const scale = Math.min(1, width / area.w, height / area.h);
	const w = Math.max(1, Math.round(area.w * scale));
	const h = Math.max(1, Math.round(area.h * scale));
	return {
		...area, w, h,
		x: clamp(area.x + Math.floor((area.w - w) / 2), left, left + width - w),
		y: clamp(area.y + Math.floor((area.h - h) / 2), top, top + height - h),
	};
}

export function openProductImageEditor({
	root, products, selected, save, saveDetail, queueRedraw, waitRedraw, forgetRedraw, saveRedraws, reserveRedraw, releaseRedraw, canEdit,
	initialRedraw = [],
	loadSource, loadNewImages, newImageUrl, addNewImage, dropProducts, onTaskState, onTaskSelect, onGroupSelect, onNewTask,
	focusBack, onClose, settings, detailProductToken, preferredDetailProductId, rememberDetailProduct,
}) {
	const groups = products;
	let nextDetailProductId = preferredDetailProductId;
	const defaultWidth = settings?.crop_width || DEFAULT_SIZE;
	const defaultHeight = settings?.crop_height || DEFAULT_SIZE;
	const drawingPresets = settings?.drawing_presets || [];
	const dialog = document.createElement("dialog");
	dialog.className = "pcap-photo-dialog";
	dialog.dataset.photoMode = "ai";
	dialog.setAttribute("aria-label", "商品图片编辑");
	dialog.innerHTML = `
		<header class="pcap-photo-header">
			<div class="pcap-photo-tabs" role="group" aria-label="图片工具">
				<button type="button" class="btn btn-default" data-photo-tab="detail" aria-pressed="false">裁切详情页</button>
				<button type="button" class="btn btn-default" data-photo-tab="ai" aria-pressed="true" autofocus>AI绘图</button>
				<button type="button" class="btn btn-default" data-photo-tab="crop" aria-pressed="false">裁切</button>
			</div>
			<div class="pcap-photo-header-actions">
				<button type="button" class="btn btn-default pcap-photo-close" data-photo-close aria-label="关闭">×</button>
			</div>
		</header>
		<div class="pcap-photo-layout">
			<div class="pcap-ai-new-results" data-ai-new-results role="group" aria-label="新图片" hidden></div>
			<div class="pcap-photo-sidebar">
				<label>商品组<select class="form-control" data-photo-group></select></label>
				<aside class="pcap-photo-library" data-photo-library aria-label="草稿商品图片" tabindex="0"></aside>
				<aside class="pcap-photo-library pcap-detail-library" data-detail-library aria-label="草稿商品" hidden></aside>
			</div>
			<section class="pcap-detail-crop" data-photo-panel="detail" aria-label="裁切详情页" hidden>
				<p class="pcap-detail-crop-help">点击长图添加分割线，拖动调整，右键删除线。标记「移除」的分段不会保存。</p>
				<div class="pcap-detail-scroll" tabindex="0" aria-label="详情长图">
					<div class="pcap-detail-strip" data-detail-strip hidden></div>
				</div>
				<footer class="pcap-crop-footer">
					<span role="status" data-detail-crop-status>请选择商品。</span>
					<span data-detail-crop-lock hidden>有详情图正在其他任务中处理，暂时不能裁切。</span>
					<button type="button" class="btn btn-default" data-detail-crop-save disabled>裁切并且保存</button>
					<button type="button" class="btn btn-primary" data-detail-crop-next disabled>裁切并下一个</button>
				</footer>
			</section>
			<section class="pcap-photo-ai" data-photo-panel="ai" aria-label="AI绘图">
				<div class="pcap-ai-products" data-ai-products aria-label="已选图片与绘图设置" tabindex="0">
					<p class="pcap-ai-empty" data-ai-empty>从左侧选择绘图参考图片。</p>
				</div>
			</section>
			<section class="pcap-crop-editor" data-photo-panel="crop" aria-label="裁切图片" hidden>
				<div class="pcap-crop-controls">
					<strong data-photo-name></strong>
					<label>宽 <input class="form-control" type="number" min="1" step="1" data-crop-width></label>
					<span aria-hidden="true">×</span>
					<label>高 <input class="form-control" type="number" min="1" step="1" data-crop-height></label>
					<button type="button" class="btn btn-default btn-sm" data-crop-rotate="-90"
						aria-keyshortcuts="ArrowLeft" title="向左旋转（←）">向左旋转</button>
					<button type="button" class="btn btn-default btn-sm" data-crop-rotate="90"
						aria-keyshortcuts="ArrowRight" title="向右旋转（→）">向右旋转</button>
					<span data-photo-size></span>
				</div>
				<div class="pcap-crop-viewport">
					<div class="pcap-crop-stage" data-crop-stage>
						<img data-crop-source alt="待裁切原图" draggable="false" hidden>
						<div class="pcap-crop-boundary" data-crop-boundary aria-hidden="true"></div>
						<div class="pcap-crop-box" data-crop-box tabindex="0"
							aria-label="裁切框，上下方向键纵向移动，Shift 加左右方向键横向移动" hidden>
							<span data-crop-handle="nw"></span><span data-crop-handle="ne"></span>
							<span data-crop-handle="sw"></span><span data-crop-handle="se"></span>
								<span data-crop-handle="n"></span><span data-crop-handle="e"></span>
								<span data-crop-handle="s"></span><span data-crop-handle="w"></span>
						</div>
					</div>
				</div>
				<footer class="pcap-crop-footer">
					<span role="status" data-photo-status></span>
					<span data-crop-lock hidden>此图正在其他任务中处理或已更新。</span>
					<button type="button" class="btn btn-default" data-crop-reset>重置裁切框</button>
					<label class="pcap-crop-follow"><input type="checkbox" data-crop-follow>跟随图片</label>
					<label class="pcap-crop-follow"><input type="checkbox" data-crop-free>任意裁切</label>
					<button type="button" class="btn btn-default" data-crop-save>裁切</button>
					<button type="button" class="btn btn-primary" data-crop-next aria-keyshortcuts="C"
						title="裁切并下一张（C）">裁切并下一张</button>
				</footer>
			</section>
			<aside class="pcap-photo-tasks">
				<h4>任务</h4>
				<button type="button" class="btn btn-default btn-sm" data-photo-new-task>新建任务</button>
				<div data-photo-task-list></div>
			</aside>
			<footer class="pcap-ai-footer">
				<span role="status" data-ai-redraw-status></span>
				<button type="button" class="btn btn-default" data-ai-draw-execute>进行重绘</button>
				<button type="button" class="btn btn-primary" data-ai-draw-save disabled>保存</button>
			</footer>
		</div>
		<div class="pcap-new-sku-picker" id="pcap-new-sku-picker-${crypto.randomUUID()}" data-new-sku-picker
			popover="auto" role="group" aria-label="选择要替换图片的 SKU"></div>
		<img class="pcap-photo-outside-preview" data-photo-hover-image popover="manual" alt="" aria-hidden="true">`;
	root.append(dialog);

	const find = selector => dialog.querySelector(selector);
	let source = find("[data-crop-source]");
	const stage = find("[data-crop-stage]");
	const boundary = find("[data-crop-boundary]");
	const box = find("[data-crop-box]");
	const widthInput = find("[data-crop-width]");
	const heightInput = find("[data-crop-height]");
	const rotateButtons = dialog.querySelectorAll("[data-crop-rotate]");
	const status = find("[data-photo-status]");
	const followImage = find("[data-crop-follow]");
	const freeCrop = find("[data-crop-free]");
	const resetCrop = find("[data-crop-reset]");
	const crop = find("[data-crop-save]");
	const next = find("[data-crop-next]");
	const library = find("[data-photo-library]");
	const closeButton = find("[data-photo-close]");
	const hoverImage = find("[data-photo-hover-image]");
	const aiProducts = find("[data-ai-products]");
	const newResults = find("[data-ai-new-results]");
	const skuPicker = find("[data-new-sku-picker]");
	const aiEmpty = find("[data-ai-empty]");
	const redrawButton = find("[data-ai-draw-execute]");
	const saveButton = find("[data-ai-draw-save]");
	const redrawStatus = find("[data-ai-redraw-status]");
	const groupSelect = find("[data-photo-group]");
	const newTaskButton = find("[data-photo-new-task]");
	const taskList = find("[data-photo-task-list]");
	const thumbs = new Map();
	const thumbnailGroups = new Map();
	const aiSelections = new Map();
	const redrawResults = new Map();
	const newImages = new Map();
	const jobsByEntry = new Map();
	const activeRedraws = new Set();
	let active = selected;
	let area;
	let originalUrl;
	let cropSourceFile;
	let version = 0;
	let busy = false;
	let loadingImage = false;
	let gesture;
	let projection;
	let savingRedraws = false;
	let awaitingRedrawSave = false;
	let skuPickerTrigger;
	let hoveredImage = null;
	let navigationKey;
	let taskState;
	let currentAiProduct;
	groupSelect.addEventListener("change", () => onGroupSelect(groupSelect.value));
	newTaskButton.addEventListener("click", onNewTask);
	taskList.addEventListener("click", event => {
		const button = event.target.closest("[data-photo-task]");
		if (button) onTaskSelect(Number(button.dataset.photoTask));
	});

	function renderNavigation(group, groups, tasks) {
		const key = JSON.stringify([group, groups, tasks]);
		if (key === navigationKey) {
			groupSelect.value = group;
			return;
		}
		navigationKey = key;
		groupSelect.replaceChildren(...groups.map(item => {
			const option = new Option(item.label, item.key);
			option.disabled = item.disabled;
			return option;
		}));
		groupSelect.value = group;
		taskList.replaceChildren(...tasks.map(({ id, label, state, active }) => {
			const button = document.createElement("button");
			button.type = "button";
			button.className = "btn btn-default btn-sm";
			button.dataset.photoTask = id;
			button.setAttribute("aria-pressed", String(active));
			const name = document.createElement("strong");
			name.textContent = `任务 ${id}`;
			const info = document.createElement("small");
			info.textContent = `${label} · ${state}`;
			button.append(name, info);
			return button;
		}));
		updateControls();
	}

	function hideHoverImage() {
		hoveredImage = null;
		if (hoverImage.matches(":popover-open")) hoverImage.hidePopover();
	}

	function positionHoverImage() {
		if (!hoveredImage || !dialog.open || !hoverImage.naturalWidth || !hoverImage.naturalHeight) return;
		const bounds = dialog.getBoundingClientRect();
		const ratio = hoverImage.naturalWidth / hoverImage.naturalHeight;
		const padding = 12;
		const gap = 12;
		const right = bounds.left - gap;
		const width = Math.floor(Math.min(700, right - padding, (window.innerHeight - 2 * padding) * ratio));
		if (width < 1) return hideHoverImage();
		const height = width / ratio;
		hoverImage.style.width = width + "px";
		hoverImage.style.left = (right - width) + "px";
		hoverImage.style.top = clamp(bounds.top + (bounds.height - height) / 2, padding, window.innerHeight - height - padding) + "px";
		if (!hoverImage.matches(":popover-open")) hoverImage.showPopover();
	}
	hoverImage.addEventListener("load", positionHoverImage);
	window.addEventListener("resize", positionHoverImage);
	dialog.addEventListener("pointerover", event => {
		if (dialog.dataset.photoMode !== "ai" || event.pointerType === "touch") return;
		const image = event.target.closest("[data-photo-hover]");
		if (!image || image === hoveredImage) return;
		hideHoverImage();
		hoveredImage = image;
		hoverImage.src = image.currentSrc || image.src;
		if (hoverImage.complete) positionHoverImage();
	});
	dialog.addEventListener("pointerout", event => {
		if (event.target === hoveredImage) hideHoverImage();
	});
	dialog.addEventListener("scroll", hideHoverImage, true);
	dialog.addEventListener("scroll", event => {
		if (!skuPicker.contains(event.target)) closeSkuPicker();
	}, true);
	window.addEventListener("resize", positionSkuPicker);

	function updateControls() {
		const canSwitch = !busy && !savingRedraws;
		const cropLocked = !canEdit(active);
		find("[data-crop-lock]").hidden = !cropLocked;
		box.inert = cropLocked;
		crop.disabled = busy || loadingImage || !area || cropLocked;
		widthInput.disabled = heightInput.disabled = crop.disabled || freeCrop.checked;
		next.disabled = followImage.disabled = freeCrop.disabled = resetCrop.disabled = crop.disabled;
		for (const button of rotateButtons) button.disabled = crop.disabled;
		const working = busy || activeRedraws.size > 0 || savingRedraws;
		closeButton.disabled = groupSelect.disabled = newTaskButton.disabled = !canSwitch;
		for (const button of taskList.querySelectorAll("button")) button.disabled = !canSwitch;
		for (const [entry, { button }] of thumbs) {
			button.disabled = working || (dialog.dataset.photoMode === "ai" && !aiSelections.has(entry) && !canEdit(entry));
			button.title = canEdit(entry) ? "" : "此图正在其他任务中处理或已更新";
		}
		for (const tab of dialog.querySelectorAll("[data-photo-tab]")) {
			tab.disabled = working || (awaitingRedrawSave && tab.dataset.photoTab !== "ai");
		}
		for (const control of aiProducts.querySelectorAll("input, select, textarea, button")) {
			control.disabled = working || control.hasAttribute("data-prompt-unchanged");
		}
		for (const control of newResults.querySelectorAll("button")) {
			control.disabled = working || control.hasAttribute("data-no-sku");
		}
		if (working) closeSkuPicker();
		for (const [entry, tile] of aiSelections) {
			const action = tile.querySelector("[data-redraw-again], [data-retry-redraw]");
			if (action) action.disabled = busy || savingRedraws || activeRedraws.has(entry) || !canEdit(entry);
		}
		const missing = selectedWithoutResults();
		redrawButton.disabled = working || !missing.some(canEdit);
		saveButton.disabled = working || !awaitingRedrawSave || !aiSelections.size || missing.length > 0;
		detailCrop.refreshAvailability();
		const state = savingRedraws || busy ? "保存中" : activeRedraws.size ? "重绘中" : awaitingRedrawSave
			? (aiProducts.querySelector("[data-retry-redraw]") ? "待重试" : missing.length ? "待补齐" : "待保存") : "编辑中";
		if (taskState !== state) {
			taskState = state;
			onTaskState(state);
		}
	}

	function updateThumbs() {
		const ai = dialog.dataset.photoMode === "ai";
		for (const [entry, { button }] of thumbs) {
			button.setAttribute("aria-pressed", String(ai ? aiSelections.has(entry) : entry === active));
		}
	}

	function toggleAiImage(entry) {
		const thumb = thumbs.get(entry);
		const image = aiSelections.get(entry);
		if (image) {
			clearRedrawResult(entry);
			image.remove();
			aiSelections.delete(entry);
			void forgetResults([entry]);
			releaseRedraw(entry);
		} else {
			if (!canEdit(entry)) return;
			const tile = document.createElement("figure");
			const result = document.createElement("div");
			result.className = "pcap-redraw-result";
			result.hidden = true;
			const preview = new Image();
			preview.dataset.redrawSource = "";
			preview.dataset.photoHover = entry.label;
			preview.src = entry.image.file_url;
			preview.alt = entry.label;
			const label = document.createElement("figcaption");
			label.textContent = entry.label;
			const remove = document.createElement("button");
			remove.type = "button";
			remove.textContent = "×";
			remove.setAttribute("aria-label", `移除${entry.label}`);
			remove.addEventListener("click", () => {
				toggleAiImage(entry);
				thumb.button.focus({ preventScroll: true });
			});
			const original = document.createElement("div");
			original.className = "pcap-redraw-original";
			const sizeOption = document.createElement("label");
			sizeOption.className = "pcap-redraw-auto-size";
			const sourceSize = document.createElement("input");
			sourceSize.type = "checkbox";
			sourceSize.checked = entry.group === "detail";
			sourceSize.dataset.aiSourceSize = "";
			sizeOption.append(sourceSize, "使用图片尺寸");
			original.append(preview, label, sizeOption, remove);
			tile.append(result, original);
			thumb.aiImages.append(tile);
			aiSelections.set(entry, tile);
		}
		thumb.aiProduct.hidden = !thumb.aiImages.childElementCount;
		aiEmpty.hidden = aiSelections.size > 0;
		if (awaitingRedrawSave && !aiSelections.size) {
			awaitingRedrawSave = false;
			redrawStatus.textContent = "";
		} else if (awaitingRedrawSave) {
			updateRedrawProgress();
		}
		updateThumbs();
		updateControls();
	}

	function clearRedrawResult(entry) {
		const result = redrawResults.get(entry);
		if (result?.url) URL.revokeObjectURL(result.url);
		redrawResults.delete(entry);
		const panel = aiSelections.get(entry)?.firstElementChild;
		if (panel) {
			panel.replaceChildren();
			panel.hidden = true;
		}
	}

	function showRedrawResult(entry, value) {
		clearRedrawResult(entry);
		const panel = aiSelections.get(entry).firstElementChild;
		panel.hidden = false;
		if (!value.file) {
			panel.textContent = value.message;
			if (value.failed) {
				const retry = document.createElement("button");
				retry.type = "button";
				retry.className = "pcap-redraw-retry";
				retry.dataset.retryRedraw = "";
				retry.textContent = "重试";
				retry.setAttribute("aria-label", `重试${entry.label}的重绘`);
				retry.addEventListener("click", () => void runRedraws([entry]));
				panel.append(retry);
			}
			return;
		}
		const url = URL.createObjectURL(value.file);
		redrawResults.set(entry, { file: value.file, url });
		const preview = new Image();
		preview.src = url;
		preview.alt = `${entry.label}的重绘结果`;
		preview.dataset.photoHover = preview.alt;
		const label = document.createElement("span");
		label.textContent = "重绘结果";
		const redrawAgain = document.createElement("button");
		redrawAgain.type = "button";
		redrawAgain.className = "pcap-redraw-rerun";
		redrawAgain.dataset.redrawAgain = "";
		redrawAgain.textContent = "重绘";
		redrawAgain.setAttribute("aria-label", `重新绘制${entry.label}`);
		redrawAgain.addEventListener("click", () => void runRedraws([entry], { redrawAgain: true }));
		const actions = document.createElement("div");
		actions.className = "pcap-redraw-result-actions";
		actions.append(label, redrawAgain);
		const remove = document.createElement("button");
		remove.type = "button";
		remove.textContent = "×";
		remove.setAttribute("aria-label", `删除${entry.label}的重绘结果`);
		remove.addEventListener("click", () => {
			clearRedrawResult(entry);
			void forgetResults([entry]);
			updateRedrawProgress();
			updateControls();
		});
		panel.append(preview, actions, remove);
	}

	async function forgetResults(entries) {
		const names = entries.flatMap(entry => jobsByEntry.get(entry)?.names || []);
		for (const entry of entries) jobsByEntry.delete(entry);
		if (!names.length) return;
		try {
			await forgetRedraw(names);
		} catch {
			redrawStatus.textContent = "未能清理后台结果，请稍后再试。";
		}
	}

	function selectedWithoutResults() {
		return [...aiSelections.keys()].filter(entry => !redrawResults.get(entry)?.file);
	}

	function positionSkuPicker() {
		if (!skuPickerTrigger || !skuPicker.matches(":popover-open")) return;
		const anchor = skuPickerTrigger.getBoundingClientRect();
		const width = Math.min(580, innerWidth - 24);
		const below = innerHeight - anchor.bottom - 18;
		const above = anchor.top - 18;
		const openAbove = below < 180 && above > below;
		skuPicker.style.width = `${width}px`;
		skuPicker.style.maxHeight = `${Math.max(0, openAbove ? above : below)}px`;
		skuPicker.style.left = `${Math.max(12, Math.min(anchor.left, innerWidth - width - 12))}px`;
		skuPicker.style.top = `${openAbove ? anchor.top - 6 - skuPicker.offsetHeight : anchor.bottom + 6}px`;
	}

	function closeSkuPicker() {
		if (skuPicker.matches(":popover-open")) skuPicker.hidePopover();
		skuPickerTrigger?.setAttribute("aria-expanded", "false");
		skuPickerTrigger = undefined;
	}

	skuPicker.addEventListener("toggle", () => {
		if (!skuPicker.matches(":popover-open")) closeSkuPicker();
	});

	function openSkuPicker(trigger, product, result) {
		if (trigger.disabled) return;
		const alreadyOpen = skuPickerTrigger === trigger && skuPicker.matches(":popover-open");
		closeSkuPicker();
		if (alreadyOpen) return;
		hideHoverImage();
		const cards = product.skus.map(sku => {
			const button = document.createElement("button");
			button.type = "button";
			button.dataset.replaceSkuGroup = sku.group;
			button.title = sku.label;
			const media = document.createElement("span");
			media.className = "pcap-new-sku-media";
			const file = product.entries.find(entry => entry.group === sku.group)?.image;
			if (file?.file_url) {
				const photo = new Image();
				photo.src = file.file_url;
				photo.alt = "";
				photo.loading = "lazy";
				media.append(photo);
			} else media.textContent = "无图片";
			const name = document.createElement("strong");
			name.textContent = sku.label;
			button.append(media, name);
			button.addEventListener("click", async () => {
				closeSkuPicker();
				await placeNewImage(product, result, sku.group);
				if (trigger.isConnected && dialog.open) trigger.focus({ preventScroll: true });
			});
			return button;
		});
		skuPicker.replaceChildren(...cards);
		skuPickerTrigger = trigger;
		trigger.setAttribute("aria-expanded", "true");
		skuPicker.showPopover({ source: trigger });
		positionSkuPicker();
		cards[0]?.focus({ preventScroll: true });
	}

	function renderNewImages() {
		closeSkuPicker();
		const ordered = [...newImages.values()].sort((a, b) =>
			String(b.modified).localeCompare(String(a.modified)) || b.name.localeCompare(a.name));
		newResults.replaceChildren(...ordered.flatMap(result => {
			const product = products.find(item => item.capture === result.capture);
			if (!product) return [];
			const card = document.createElement("figure");
			card.dataset.newImage = result.name;
			const preview = new Image();
			preview.src = newImageUrl(result.name);
			preview.alt = `${product.title} · 新图片`;
			preview.dataset.photoHover = preview.alt;
			preview.loading = "lazy";
			const caption = document.createElement("figcaption");
			caption.textContent = product.title;
			caption.title = product.title;
			const actions = document.createElement("div");
			actions.className = "pcap-ai-new-result-actions";
			for (const [label, gallery] of [["添加到主图", "main"], ["添加到详情图", "detail"], ["替换 SKU 图", ""]]) {
				const button = document.createElement("button");
				button.type = "button";
				button.className = "btn btn-default btn-xs";
				button.textContent = label;
				if (gallery) {
					button.addEventListener("click", () => void placeNewImage(product, result, gallery));
				} else {
					button.dataset.newReplaceSku = "";
					button.setAttribute("aria-expanded", "false");
					button.setAttribute("aria-controls", skuPicker.id);
					button.setAttribute("popovertarget", skuPicker.id);
					if (!product.skus?.length) {
						button.dataset.noSku = "";
						button.title = "当前商品没有 SKU";
					}
					button.addEventListener("click", event => {
						event.preventDefault();
						openSkuPicker(button, product, result);
					});
				}
				actions.append(button);
			}
			card.append(preview, caption, actions);
			return [card];
		}));
		newResults.hidden = !newResults.childElementCount;
	}

	async function refreshNewImages() {
		if (!loadNewImages) return;
		try {
			const rows = await loadNewImages();
			if (!dialog.isConnected) return;
			const additions = (rows || []).filter(row => !newImages.has(row.name));
			if (!additions.length) return;
			for (const row of additions) newImages.set(row.name, row);
			renderNewImages();
			updateControls();
		} catch {
			if (dialog.isConnected && !redrawStatus.textContent) redrawStatus.textContent = "新图片读取失败，重新打开窗口可重试。";
		}
	}

	async function placeNewImage(product, result, gallery) {
		if (!gallery || busy || activeRedraws.size || savingRedraws) return;
		busy = true;
		updateControls();
		try {
			const { index, image } = await addNewImage(result, gallery);
			let entry = product.entries.find(item => item.group === gallery && item.index === index);
			const label = gallery === "main" ? "主图" : gallery === "detail" ? "详情图" : "SKU 图";
			if (entry) {
				if (entry === active && entry.image !== image) area = undefined;
				entry.image = image;
				thumbs.get(entry).image.src = image.file_url;
				const selection = aiSelections.get(entry)?.querySelector("[data-redraw-source]");
				if (selection) selection.src = image.file_url;
			} else {
				const sku = product.skus?.find(item => item.group === gallery);
				entry = { id: product.id, group: gallery, index, image, label: sku?.label || `${label} ${index + 1}` };
				const order = ["main", ...(product.skus || []).map(item => item.group), "detail", "review"];
				const after = product.entries.findIndex(item => order.indexOf(item.group) > order.indexOf(gallery));
				const next = product.entries[after];
				product.entries.splice(next ? after : product.entries.length, 0, entry);
				appendThumbnail(entry, thumbnailGroups.get(product));
				if (next) thumbs.get(next).button.before(thumbs.get(entry).button);
			}
			updateThumbs();
			redrawStatus.textContent = `${gallery.startsWith("sku_") ? "已替换" : "已添加到"}${label} · ${product.title}`;
		} catch (error) {
			redrawStatus.textContent = error?.message || "新图片保存失败，请重试。";
		} finally {
			busy = false;
			updateControls();
		}
	}

	function updateRedrawProgress() {
		if (activeRedraws.size) {
			redrawStatus.textContent = `${activeRedraws.size} 张图片正在排队、重绘或读取结果…`;
			return;
		}
		const missing = selectedWithoutResults();
		const failures = missing.filter(entry => aiSelections.get(entry).querySelector("[data-retry-redraw]")).length;
		redrawStatus.textContent = missing.length
			? `${missing.length} 张选中图片缺少结果${failures ? `（${failures} 张可重试）` : ""}。请继续重绘，或取消选中这些图片后保存。`
			: aiSelections.size ? "重绘结果已齐，请检查图片后保存。" : newImages.size ? "新图片已保存在顶部。" : "";
	}

	async function trackRedraws(jobs) {
		await Promise.all(jobs.map(async ({ entry, job }) => {
			try {
				showRedrawResult(entry, { message: "等待后台绘图…" });
				const result = await waitRedraw(job, state => {
					job.status = state.status;
					const message = state.status === "ready" ? "正在读取重绘结果…" : state.status === "queued" ? "正在排队…" : state.attempt > 1
						? `正在重试 ${state.attempt - 1} / 3…` : "正在重绘…";
					showRedrawResult(entry, { message });
				});
				if (result.newImage) {
					newImages.set(result.newImage.name, result.newImage);
					renderNewImages();
					newResults.scrollLeft = 0;
					toggleAiImage(entry);
				} else {
					showRedrawResult(entry, result);
				}
			} catch (error) {
				showRedrawResult(entry, { message: error?.message || "重绘失败。", failed: true });
			} finally {
				activeRedraws.delete(entry);
				updateRedrawProgress();
				updateControls();
			}
		}));
	}

	async function runRedraws(entries, { redrawAgain = false } = {}) {
		if (busy || savingRedraws) return;
		const tasks = entries.filter(entry => aiSelections.has(entry) && !activeRedraws.has(entry)
			&& (redrawAgain || !redrawResults.get(entry)?.file)).map(entry => {
			const card = thumbs.get(entry).aiProduct;
			const options = {
				model: card.querySelector("[data-ai-draw-model]").value,
				prompt: card.querySelector("[data-ai-draw-prompt]").value.trim(),
				use_source_size: aiSelections.get(entry).querySelector("[data-ai-source-size]").checked,
				width: card.querySelector("[data-ai-width]").valueAsNumber,
				height: card.querySelector("[data-ai-height]").valueAsNumber,
				new_image: card.querySelector("[data-ai-new-image]").checked,
			};
			return { entry, options };
		});
		if (!tasks.length) return;
		const newTasks = tasks.filter(({ entry }) => {
			const job = jobsByEntry.get(entry);
			return redrawAgain || !job || job.status === "failed";
		});
		if (newTasks.some(({ options }) => !options.model || !options.prompt ||
			(!options.use_source_size && ![options.width, options.height].every(value => Number.isSafeInteger(value) && value > 0)))) {
			redrawStatus.textContent = "请为每个选中商品填写提示词、模型及有效的生成尺寸。";
			return;
		}
		if (!reserveRedraw([...aiSelections.keys()])) {
			redrawStatus.textContent = "选图正在其他任务中处理或已更新，请取消选中后再试。";
			return;
		}

		awaitingRedrawSave = true;
		for (const { entry } of tasks) {
			activeRedraws.add(entry);
			aiSelections.get(entry).querySelector("[data-redraw-submit-error]")?.remove();
		}
		updateRedrawProgress();
		updateControls();
		try {
			if (newTasks.length) {
				const queued = await queueRedraw(newTasks);
				for (const { entry, job } of queued) {
					job.names = [...(jobsByEntry.get(entry)?.names || []), job.name];
					jobsByEntry.set(entry, job);
				}
			}
		} catch (error) {
			const message = error?.message || "无法提交重绘任务，请重试。";
			for (const { entry } of newTasks) {
				if (redrawResults.has(entry)) {
					const errorText = document.createElement("span");
					errorText.dataset.redrawSubmitError = "";
					errorText.textContent = message;
					aiSelections.get(entry).firstElementChild.append(errorText);
				} else showRedrawResult(entry, { message, failed: true });
			}
			for (const { entry } of tasks) activeRedraws.delete(entry);
			updateRedrawProgress();
			updateControls();
			return;
		}
		await trackRedraws(tasks.map(({ entry }) => ({ entry, job: jobsByEntry.get(entry) })));
	}

	async function acceptRedraws() {
		if (saveButton.disabled) return;
		savingRedraws = true;
		redrawStatus.textContent = "正在保存重绘图片…";
		updateControls();
		try {
			const changes = [...aiSelections.keys()].map(entry => ({ entry, task: jobsByEntry.get(entry).name }));
			await saveRedraws(changes);
			await forgetResults(changes.map(({ entry }) => entry));
			awaitingRedrawSave = false;
			releaseRedraw();
		} catch (error) {
			redrawStatus.textContent = error.message || "重绘结果保存失败，请重试。";
		} finally {
			savingRedraws = false;
			if (awaitingRedrawSave) updateControls();
			else {
				dispose({ saved: true });
				focusBack();
			}
		}
	}

	function orientedSize() {
		const { naturalWidth: width, naturalHeight: height } = source;
		return area.rotation % 180 ? { width: height, height: width } : { width, height };
	}

	function cropLimits() {
		const { width, height } = orientedSize();
		if (followImage.checked) return { left: 0, top: 0, width, height };
		const size = Math.max(width, height);
		return { left: Math.floor((width - size) / 2), top: Math.floor((height - size) / 2), width: size, height: size };
	}

	function draw() {
		if (!area) return;
		widthInput.value = freeCrop.checked ? area.w : area.outputW;
		heightInput.value = freeCrop.checked ? area.h : area.outputH;
		if (!stage.clientWidth || !stage.clientHeight) return;
		const { width, height } = orientedSize();
		const { x, y, w, h, rotation } = area;
		const limits = cropLimits();
		if (!gesture) {
			const scale = Math.min(
				Math.max(1, stage.clientWidth - 64) / limits.width,
				Math.max(1, stage.clientHeight - 64) / limits.height,
			);
			projection = {
				scale, left: (stage.clientWidth - limits.width * scale) / 2 - limits.left * scale,
				top: (stage.clientHeight - limits.height * scale) / 2 - limits.top * scale,
			};
		}
		const { scale, left, top } = projection;
		Object.assign(source.style, {
			left: `${left + width * scale / 2}px`, top: `${top + height * scale / 2}px`,
			width: `${source.naturalWidth * scale}px`, height: `${source.naturalHeight * scale}px`,
			transform: `translate(-50%, -50%) rotate(${rotation}deg)`,
		});
		Object.assign(boundary.style, {
			left: `${left + limits.left * scale}px`, top: `${top + limits.top * scale}px`,
			width: `${limits.width * scale}px`, height: `${limits.height * scale}px`,
		});
		Object.assign(box.style, {
			left: `${left + x * scale}px`, top: `${top + y * scale}px`,
			width: `${w * scale}px`, height: `${h * scale}px`,
		});
	}
	const resizeStage = new ResizeObserver(draw);
	resizeStage.observe(stage);

	async function select(entry) {
		if (entry === active && area && !loadingImage) return true;
		const request = ++version;
		gesture = undefined;
		loadingImage = true;
		updateControls();
		let url;
		try {
			const file = await loadSource(entry.image);
			if (request !== version || !dialog.open) return false;
			url = URL.createObjectURL(file);
			const preview = new Image();
			preview.alt = source.alt;
			preview.draggable = false;
			preview.dataset.cropSource = "";
			preview.src = url;
			await preview.decode();
			if (request !== version || !dialog.open) return false;
			const { naturalWidth: width, naturalHeight: height } = preview;
			const saved = entry.image.crop;
			const oldDefault = saved && saved.outputW == null && saved.w === saved.h &&
				saved.w === Math.min(DEFAULT_SIZE, width, height);
			area = saved ? {
				...saved,
				outputW: saved.outputW ?? (oldDefault ? DEFAULT_SIZE : saved.w),
				outputH: saved.outputH ?? (oldDefault ? DEFAULT_SIZE : saved.h),
				rotation: saved.rotation || 0,
			} : fitCrop(width, height, defaultWidth, defaultHeight);
			active = entry;
			source.replaceWith(preview);
			source = preview;
			area = limitCrop(area, cropLimits());
			URL.revokeObjectURL(originalUrl || "");
			originalUrl = url;
			cropSourceFile = file;
			status.textContent = "";
			find("[data-photo-name]").textContent = entry.label;
			find("[data-photo-size]").textContent = `原图 ${width} × ${height}${file.type === "image/gif" ? " · 裁切保存为静态图" : ""}`;
			updateThumbs();
			box.hidden = false;
			draw();
			return true;
		} catch {
			if (request === version) status.textContent = "图片读取失败。";
			return false;
		} finally {
			if (url && originalUrl !== url) URL.revokeObjectURL(url);
			if (request === version) {
				loadingImage = false;
				updateControls();
			}
		}
	}

	function revealThumbnail(entry) {
		const bounds = library.getBoundingClientRect();
		const thumbnail = thumbs.get(entry).button.getBoundingClientRect();
		if (thumbnail.top < bounds.top) library.scrollTop += thumbnail.top - bounds.top;
		if (thumbnail.bottom > bounds.bottom) library.scrollTop += thumbnail.bottom - bounds.bottom;
	}

	function revealAiProduct() {
		if (!currentAiProduct || dialog.dataset.photoMode !== "ai") return;
		const padding = parseFloat(getComputedStyle(library).paddingTop);
		library.scrollTop += currentAiProduct.getBoundingClientRect().top - library.getBoundingClientRect().top - padding;
	}

	function locateAiProduct(entry) {
		currentAiProduct?.removeAttribute("data-current-product");
		currentAiProduct = thumbs.get(entry)?.section;
		currentAiProduct?.setAttribute("data-current-product", "");
		revealAiProduct();
	}

	function appendThumbnail(entry, { section, grid, aiProduct, aiImages }) {
		const button = document.createElement("button");
		button.type = "button";
		button.setAttribute("aria-pressed", "false");
		const image = new Image();
		image.src = entry.image.file_url;
		image.alt = "";
		image.loading = "lazy";
		image.dataset.photoHover = entry.label;
		const label = document.createElement("span");
		label.textContent = entry.label;
		button.append(image, label);
		button.addEventListener("click", () => {
			if (dialog.dataset.photoMode === "ai") toggleAiImage(entry);
			else void select(entry);
		});
		grid.append(button);
		section.hidden = false;
		thumbs.set(entry, { button, image, section, aiProduct, aiImages });
	}

	const detailCrop = mountDetailCrop({
		library: find("[data-detail-library]"), panel: find('[data-photo-panel="detail"]'), products,
		productToken: detailProductToken, rememberProduct: rememberDetailProduct,
		canEdit: entries => entries.every(canEdit),
		setSaving: saving => { busy = saving; updateControls(); },
		onLastSave: closeDialog,
		save: async (product, originals, files) => {
			const images = await saveDetail(product.id, originals, files);
			for (const entry of originals) {
				if (aiSelections.has(entry)) toggleAiImage(entry);
				thumbs.get(entry).button.remove();
				thumbs.delete(entry);
			}
			const newEntries = images.map((image, index) => ({
				id: product.id, group: "detail", index, image, label: `详情图 ${index + 1}`,
			}));
			product.entries = [...product.entries.filter(entry => entry.group !== "detail"), ...newEntries];
			for (const entry of newEntries) appendThumbnail(entry, thumbnailGroups.get(product));
			if (originals.includes(active)) {
				++version;
				active = newEntries[0];
				area = undefined;
				loadingImage = false;
			}
			updateThumbs();
			updateControls();
		},
	});

	function showDetailCrop() {
		detailCrop.show(nextDetailProductId);
		nextDetailProductId = undefined;
	}

	for (const group of groups) {
		const aiProduct = document.createElement("article");
		aiProduct.className = "pcap-ai-product";
		aiProduct.hidden = true;
		aiProduct.innerHTML = `
			<header class="pcap-ai-product-header"><h4></h4></header>
			<div class="pcap-ai-product-body">
				<div class="pcap-ai-images" aria-label="已选参考图片"></div>
				<div class="pcap-ai-product-options">
				<label>绘图预设<select class="form-control" data-ai-draw-preset></select></label>
				<label>模型<select class="form-control" data-ai-draw-model></select></label>
				<div role="group" aria-label="生成尺寸（像素）">
					<span>生成尺寸</span>
					<div class="pcap-ai-size">
						<input class="form-control" type="number" min="1" step="1" data-ai-width aria-label="生成宽度（像素）">
						<span aria-hidden="true">×</span>
						<input class="form-control" type="number" min="1" step="1" data-ai-height aria-label="生成高度（像素）">
						<label class="pcap-ai-new-image"><input type="checkbox" data-ai-new-image>新图片</label>
					</div>
				</div>
					<label>提示词方案<select class="form-control" data-ai-draw-prompt-choice></select></label>
					<label>提示词<textarea class="form-control" rows="5" data-ai-draw-prompt maxlength="24000"></textarea></label>
					<div><button type="button" class="btn btn-default btn-xs" data-ai-restore-prompt disabled>恢复</button></div>
				</div>
			</div>`;
		aiProduct.querySelector("h4").textContent = group.title;
		const aiImages = aiProduct.querySelector(".pcap-ai-images");
		const aiPrompt = aiProduct.querySelector("[data-ai-draw-prompt]");
		const promptChoice = aiProduct.querySelector("[data-ai-draw-prompt-choice]");
		const restorePrompt = aiProduct.querySelector("[data-ai-restore-prompt]");
		const aiPreset = aiProduct.querySelector("[data-ai-draw-preset]");
		const aiModel = aiProduct.querySelector("[data-ai-draw-model]");
		const aiWidth = aiProduct.querySelector("[data-ai-width]");
		const aiHeight = aiProduct.querySelector("[data-ai-height]");
		aiPreset.replaceChildren(new Option("自定义", ""),
			...drawingPresets.map((preset, index) => new Option(preset.preset_name, String(index))));
		aiModel.replaceChildren(...Object.entries(DRAWING_MODELS).map(([model, label]) => new Option(label, model)));
		aiModel.value = DEFAULT_DRAWING_MODEL;
		aiWidth.value = defaultWidth;
		aiHeight.value = defaultHeight;
		let originalPrompt = "";
		let originalChoice = "";
		const updatePromptChoice = () => {
			const changed = aiPrompt.value !== originalPrompt;
			promptChoice.value = originalChoice;
			restorePrompt.toggleAttribute("data-prompt-unchanged", !changed);
			restorePrompt.disabled = !changed;
		};
		const loadPrompt = (text, choice = "") => {
			aiPrompt.value = text;
			originalPrompt = aiPrompt.value;
			originalChoice = choice;
			updatePromptChoice();
		};
		const applyPreset = () => {
			const preset = drawingPresets[aiPreset.value];
			const prompts = preset?.prompts || [];
			promptChoice.replaceChildren(...prompts.map((prompt, index) => new Option(prompt.prompt_name, String(index))));
			promptChoice.closest("label").hidden = !prompts.length;
			if (!preset) {
				loadPrompt(aiPrompt.value);
				return;
			}
			loadPrompt(prompts[0]?.instructions ?? preset.instructions ?? "", prompts.length ? "0" : "");
			aiWidth.value = preset.width;
			aiHeight.value = preset.height;
			aiModel.value = drawingModel(preset.model);
		};
		aiPreset.addEventListener("change", applyPreset);
		promptChoice.addEventListener("change", () => {
			const prompt = drawingPresets[aiPreset.value]?.prompts?.[promptChoice.value];
			if (prompt) loadPrompt(prompt.instructions, promptChoice.value);
		});
		aiPrompt.addEventListener("input", updatePromptChoice);
		restorePrompt.addEventListener("click", () => {
			aiPrompt.value = originalPrompt;
			updatePromptChoice();
		});
		if (drawingPresets.length) aiPreset.value = "0";
		applyPreset();
		aiProducts.append(aiProduct);

		const section = document.createElement("section");
		section.hidden = !group.entries.length;
		const title = document.createElement("h4");
		title.textContent = group.title;
		section.append(title);
		const grid = document.createElement("div");
		grid.className = "pcap-photo-thumbnails";
		const thumbnailGroup = { section, grid, aiProduct, aiImages };
		thumbnailGroups.set(group, thumbnailGroup);
		for (const entry of group.entries) appendThumbnail(entry, thumbnailGroup);
		section.append(grid);
		library.append(section);
	}

	for (const button of dialog.querySelectorAll("[data-photo-tab]")) {
		button.addEventListener("click", () => {
			hideHoverImage();
			closeSkuPicker();
			const tab = button.dataset.photoTab;
			dialog.dataset.photoMode = tab;
			library.hidden = tab === "detail";
			find("[data-detail-library]").hidden = tab !== "detail";
			for (const panel of dialog.querySelectorAll("[data-photo-panel]")) panel.hidden = panel.dataset.photoPanel !== tab;
			for (const btn of dialog.querySelectorAll("[data-photo-tab]")) btn.setAttribute("aria-pressed", String(btn === button));
			updateThumbs();
			updateControls();
			library.style.setProperty("--pcap-thumb-size", tab === "ai" ? "112px" : "84px");
			if (tab === "ai") revealAiProduct();
			if (tab === "detail") showDetailCrop();
			if (tab === "crop") {
				revealThumbnail(active);
				draw();
				if (!area && !loadingImage) void select(active);
			}
		});
	}

	function applySize() {
		if (!area || loadingImage || freeCrop.checked) return;
		const outputW = Math.max(1, Math.round(widthInput.valueAsNumber) || area.outputW);
		const outputH = Math.max(1, Math.round(heightInput.valueAsNumber) || area.outputH);
		if (outputW !== area.outputW || outputH !== area.outputH) {
			const w = Math.max(1, Math.round(area.w * outputW / area.outputW));
			const h = Math.max(1, Math.round(area.h * outputH / area.outputH));
			area = limitCrop({
				...area, w, h, outputW, outputH,
				x: area.x + Math.round((area.w - w) / 2),
				y: area.y + Math.round((area.h - h) / 2),
			}, cropLimits());
		}
		draw();
	}
	followImage.addEventListener("change", () => {
		if (!area) return;
		gesture = undefined;
		area = limitCrop(area, cropLimits());
		draw();
	});
	freeCrop.addEventListener("change", () => {
		if (!area) return;
		gesture = undefined;
		if (!freeCrop.checked) {
			const { w, h, outputW, outputH } = area;
			const scale = Math.min(w / outputW, h / outputH);
			const width = Math.max(1, Math.round(outputW * scale));
			const height = Math.max(1, Math.round(outputH * scale));
			area = { ...area, w: width, h: height,
				x: area.x + Math.floor((w - width) / 2), y: area.y + Math.floor((h - height) / 2) };
		}
		updateControls();
		draw();
	});
	resetCrop.addEventListener("click", () => {
		const { width, height } = orientedSize();
		const rotation = area.rotation;
		const sideways = rotation % 180;
		gesture = undefined;
		area = limitCrop({
			...fitCrop(width, height, sideways ? defaultHeight : defaultWidth, sideways ? defaultWidth : defaultHeight),
			rotation,
		}, cropLimits());
		draw();
	});
	for (const field of [widthInput, heightInput]) {
		field.addEventListener("change", applySize);
		field.addEventListener("keydown", event => {
			if (event.key === "Enter") {
				event.preventDefault();
				applySize();
			}
		});
	}

	function rotateCrop(turn) {
		if (!area || busy || loadingImage) return;
		applySize();
		const { width, height } = orientedSize();
		const { x, y, w, h, rotation, outputW, outputH } = area;
		area = {
			x: turn > 0 ? height - y - h : y, y: turn > 0 ? x : width - x - w,
			w: h, h: w, outputW: outputH, outputH: outputW, rotation: (rotation + turn + 360) % 360,
		};
		area = limitCrop(area, cropLimits());
		draw();
	}

	function resizeCropEdge({ area: start, handle }, dx, dy, limits) {
		const horizontal = handle === "w" || handle === "e";
		const backward = handle === "w" || handle === "n";
		const along = horizontal ? ["x", "w", limits.left, limits.width] : ["y", "h", limits.top, limits.height];
		const across = horizontal ? ["y", "h", limits.top, limits.height] : ["x", "w", limits.left, limits.width];
		const [position, size, min, span] = along;
		const [crossPosition, crossSize, crossMin, crossSpan] = across;
		const anchor = start[position] + (backward ? start[size] : 0);
		const center = start[crossPosition] + start[crossSize] / 2;
		const maxCross = 2 * Math.min(center - crossMin, crossMin + crossSpan - center);
		const maxAlong = backward ? anchor - min : min + span - anchor;
		const proportion = horizontal ? start.outputH / start.outputW : start.outputW / start.outputH;
		const maxSize = freeCrop.checked ? maxAlong : Math.min(maxAlong, Math.floor(maxCross / proportion));
		const next = clamp(start[size] + (horizontal ? dx : dy) * (backward ? -1 : 1), 1, Math.max(1, maxSize));
		const cross = freeCrop.checked ? start[crossSize] : clamp(Math.round(next * proportion), 1, maxCross);
		return {
			...start,
			[position]: backward ? anchor - next : anchor, [size]: next,
			[crossPosition]: Math.round(center - cross / 2), [crossSize]: cross,
		};
	}
	for (const button of rotateButtons) {
		button.addEventListener("click", () => rotateCrop(Number(button.dataset.cropRotate)));
	}

	box.addEventListener("pointerdown", event => {
		if (busy || loadingImage || !area || !projection || event.button !== 0) return;
		event.preventDefault();
		gesture = { area, pointerId: event.pointerId, x: event.clientX, y: event.clientY, handle: event.target.dataset.cropHandle };
		box.setPointerCapture(event.pointerId);
	});
	function updateCropGesture(event) {
		if (gesture?.pointerId !== event.pointerId || busy) return;
		const dx = Math.round((event.clientX - gesture.x) / projection.scale);
		const dy = Math.round((event.clientY - gesture.y) / projection.scale);
		if (dx === gesture.dx && dy === gesture.dy) return;
		if (!dx && !dy && gesture.dx === undefined) return;
		gesture.dx = dx;
		gesture.dy = dy;
		const limits = cropLimits();
		const { x, y, w, h } = gesture.area;
		const { handle } = gesture;
		if (handle?.length === 1) {
			area = resizeCropEdge(gesture, dx, dy, limits);
		} else if (handle) {
			const west = handle.endsWith("w");
			const north = handle.startsWith("n");
			const anchorX = west ? x + w : x;
			const anchorY = north ? y + h : y;
			const maxW = west ? anchorX - limits.left : limits.left + limits.width - anchorX;
			const maxH = north ? anchorY - limits.top : limits.top + limits.height - anchorY;
			const aspect = gesture.area.outputW / gesture.area.outputH;
			const desiredW = w + (west ? -dx : dx);
			const desiredH = h + (north ? -dy : dy);
			const projectedH = (desiredW * aspect + desiredH) / (aspect * aspect + 1);
			const nextH = clamp(freeCrop.checked ? desiredH : Math.round(Math.min(projectedH, maxW / aspect)), 1, maxH);
			const nextW = clamp(freeCrop.checked ? desiredW : Math.round(nextH * aspect), 1, maxW);
			area = {
				...gesture.area,
				x: west ? anchorX - nextW : anchorX, y: north ? anchorY - nextH : anchorY,
				w: nextW, h: nextH,
			};
		} else {
			area = limitCrop({ ...gesture.area, x: x + dx, y: y + dy }, limits);
		}
		draw();
	}
	dialog.addEventListener("pointermove", updateCropGesture);
	for (const type of ["pointerup", "pointercancel", "lostpointercapture"]) {
		dialog.addEventListener(type, event => {
			if (gesture?.pointerId === event.pointerId) {
				if (type === "pointerup") updateCropGesture(event);
				gesture = undefined;
				draw();
			}
		});
	}
	const handleCropShortcut = event => {
		if (!dialog.open || dialog.dataset.photoMode !== "crop" || event.defaultPrevented || event.isComposing
			|| (event.target !== document.body && !dialog.contains(event.target))
			|| event.ctrlKey || event.altKey || event.metaKey || event.target.isContentEditable
			|| event.target.closest?.("input,textarea,select")) return;
		const horizontal = { ArrowLeft: -1, ArrowRight: 1 }[event.key];
		if (!event.shiftKey && (horizontal || event.key.toLowerCase() === "c")) {
			event.preventDefault();
			if (event.repeat || crop.disabled || gesture) return;
			if (horizontal) rotateCrop(horizontal * 90);
			else void applyCrop(true);
			return;
		}
		const vertical = event.target === box && { ArrowUp: -1, ArrowDown: 1 }[event.key];
		if ((!horizontal && !vertical) || crop.disabled || gesture) return;
		event.preventDefault();
		const step = event.shiftKey ? 10 : 1;
		area = limitCrop({ ...area, x: area.x + (horizontal || 0) * step, y: area.y + (vertical || 0) * step }, cropLimits());
		draw();
	};
	document.addEventListener("keydown", handleCropShortcut);

	async function applyCrop(advance) {
		if (crop.disabled) return;
		applySize();
		const entry = active;
		const selection = freeCrop.checked ? { ...area, outputW: area.w, outputH: area.h } : area;
		const { x, y, w, h, outputW, outputH, rotation } = selection;
		const { width, height } = orientedSize();
		const originalFile = cropSourceFile;
		busy = true;
		updateControls();
		status.textContent = "正在保存草稿图片…";
		try {
			let file = originalFile;
			const scaling = w !== outputW || h !== outputH;
			const originalFrame = x === 0 && y === 0 && w === width && h === height;
			const coversOriginal = x <= 0 && y <= 0 && x + w >= width && y + h >= height;
			if (rotation || scaling || !originalFrame) {
				if (outputW > 32767 || outputH > 32767 || outputW * outputH > 32 * 1024 * 1024) {
					throw new Error("输出尺寸过大，请调小裁切宽高后重试。");
				}
				const canvas = document.createElement("canvas");
				canvas.width = outputW;
				canvas.height = outputH;
				const context = canvas.getContext("2d");
				context.imageSmoothingEnabled = scaling;
				if (scaling) context.imageSmoothingQuality = "high";
				context.fillStyle = "#fff";
				context.fillRect(0, 0, outputW, outputH);
				context.scale(outputW / w, outputH / h);
				context.translate(width / 2 - x, height / 2 - y);
				context.rotate(rotation * Math.PI / 180);
				context.drawImage(source, -source.naturalWidth / 2, -source.naturalHeight / 2);
				const blob = await new Promise(resolve => canvas.toBlob(resolve, "image/png"));
				if (!blob) throw new Error("无法导出图片，请缩小裁切范围后重试。");
				file = new File([blob], `${originalFile.name.replace(/\.[^.]+$/, "")}-裁切.png`, { type: "image/png" });
			}
			entry.image = await save(entry, { file, originalFile, crop: selection });
			thumbs.get(entry).image.src = entry.image.file_url;
			const aiImage = aiSelections.get(entry)?.querySelector("[data-redraw-source]");
			if (aiImage) aiImage.src = entry.image.file_url;
			const message = `${coversOriginal ? "已保留整张原图" : "已裁切"} · ${entry.label} · ${outputW} × ${outputH}`;
			const entries = groups.flatMap(group => group.entries);
			const upcoming = advance && entries[entries.indexOf(entry) + 1];
			if (upcoming) {
				if (!(await select(upcoming))) {
					status.textContent = `${message} · 下一张读取失败`;
					return;
				}
				revealThumbnail(upcoming);
			}
			status.textContent = advance && !upcoming ? `${message} · 已到最后一张` : message;
		} catch (error) {
			status.textContent = error.message || "图片保存失败，请重试。";
		} finally {
			busy = false;
			updateControls();
		}
	}

	crop.addEventListener("click", () => applyCrop(false));
	next.addEventListener("click", () => applyCrop(true));
	redrawButton.addEventListener("click", () => void runRedraws([...aiSelections.keys()]));
	saveButton.addEventListener("click", acceptRedraws);
	function closeDialog() {
		if (busy || savingRedraws) return;
		closeSkuPicker();
		dialog.close();
		hideHoverImage();
		focusBack();
	}

	function dispose({ saved = false } = {}) {
		if (busy || savingRedraws || awaitingRedrawSave) return;
		if (dialog.open) dialog.close();
		hideHoverImage();
		resizeStage.disconnect();
		closeSkuPicker();
		document.removeEventListener("keydown", handleCropShortcut);
		window.removeEventListener("resize", positionHoverImage);
		window.removeEventListener("resize", positionSkuPicker);
		++version;
		for (const entry of redrawResults.keys()) clearRedrawResult(entry);
		URL.revokeObjectURL(originalUrl || "");
		dialog.remove();
		onClose({ saved });
	}
	const isNewProductDrop = event => {
		if (!awaitingRedrawSave || event.target !== dialog) return false;
		const bounds = dialog.getBoundingClientRect();
		return event.clientX < bounds.left || event.clientX > bounds.right ||
			event.clientY < bounds.top || event.clientY > bounds.bottom;
	};
	dialog.addEventListener("dragover", event => {
		if (!isNewProductDrop(event)) return;
		if (!Array.from(event.dataTransfer.types).includes("Files")) return;
		event.preventDefault();
		event.dataTransfer.dropEffect = "copy";
	});
	dialog.addEventListener("drop", event => {
		if (!isNewProductDrop(event)) return;
		event.preventDefault();
		dropProducts(Array.from(event.dataTransfer.files), event);
	});
	closeButton.addEventListener("click", closeDialog);
	dialog.addEventListener("cancel", event => { event.preventDefault(); closeDialog(); });
	dialog.showModal();
	locateAiProduct(selected);
	void refreshNewImages();
	if (initialRedraw.length) {
		for (const { entry, job } of initialRedraw) {
			if (!aiSelections.has(entry)) toggleAiImage(entry);
			jobsByEntry.set(entry, job);
			const controls = thumbs.get(entry).aiProduct;
			const prompt = controls.querySelector("[data-ai-draw-prompt]");
			const presetIndex = drawingPresets.findIndex(preset =>
				preset.prompts?.some(option => option.instructions === job.options.prompt));
			if (presetIndex >= 0) {
				const preset = controls.querySelector("[data-ai-draw-preset]");
				preset.value = String(presetIndex);
				preset.dispatchEvent(new Event("change"));
				const choice = controls.querySelector("[data-ai-draw-prompt-choice]");
				choice.value = String(drawingPresets[presetIndex].prompts.findIndex(option => option.instructions === job.options.prompt));
				choice.dispatchEvent(new Event("change"));
			} else {
				prompt.value = job.options.prompt;
				prompt.dispatchEvent(new Event("input"));
			}
			controls.querySelector("[data-ai-draw-model]").value = drawingModel(job.options.model);
			const sourceSize = job.options.use_source_size === true;
			controls.querySelector("[data-ai-new-image]").checked = job.options.new_image === true;
			aiSelections.get(entry).querySelector("[data-ai-source-size]").checked = sourceSize;
			if (!sourceSize) {
				controls.querySelector("[data-ai-width]").value = job.options.width;
				controls.querySelector("[data-ai-height]").value = job.options.height;
			}
		}
		awaitingRedrawSave = true;
		for (const { entry } of initialRedraw) activeRedraws.add(entry);
		updateRedrawProgress();
		updateControls();
		void trackRedraws(initialRedraw);
	}
	updateControls();
	return {
		dispose,
		renderNavigation,
		refreshLocks: updateControls,
		matchesProducts(current) {
			return products.length === current.length && products.every((product, index) => {
				const latest = current[index];
				if (product.id !== latest.id || product.title !== latest.title || product.entries.length !== latest.entries.length) {
					return false;
				}
				const images = new Map(latest.entries.map(entry => [`${entry.group}:${entry.index}`, entry.image]));
				return product.entries.every(entry => images.get(`${entry.group}:${entry.index}`) === entry.image);
			});
		},
		hide() {
			if (busy || savingRedraws) return false;
			closeSkuPicker();
			hideHoverImage();
			if (dialog.open) dialog.close();
			return true;
		},
		show(preferred) {
			if (!dialog.open) dialog.showModal();
			void refreshNewImages();
			if (preferred) nextDetailProductId = preferred.id;
			const entry = preferred && groups.find(group => group.id === preferred.id)?.entries
				.find(item => item.group === preferred.group && item.index === preferred.index);
			if (entry) locateAiProduct(entry);
			if (dialog.dataset.photoMode === "crop") {
				if (entry || (!area && !loadingImage)) void select(entry || active);
			} else if (entry && entry !== active) {
				++version;
				active = entry;
				area = undefined;
				loadingImage = false;
			}
			if (dialog.dataset.photoMode === "detail") showDetailCrop();
			updateControls();
		},
	};
}
