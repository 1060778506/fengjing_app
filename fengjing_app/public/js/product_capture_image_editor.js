import { mountDetailCrop } from "./product_capture_detail_crop.js?v=3";

const DEFAULT_SIZE = 1728;
const clamp = (value, min, max) => Math.min(max, Math.max(min, value));

function fitCrop(width, height, outputW, outputH, x, y) {
	const scale = Math.min(1, width / outputW, height / outputH);
	const w = Math.max(1, Math.round(outputW * scale));
	const h = Math.max(1, Math.round(outputH * scale));
	return {
		x: clamp(x ?? Math.floor((width - w) / 2), 0, width - w),
		y: clamp(y ?? Math.floor((height - h) / 2), 0, height - h),
		w, h, outputW, outputH,
	};
}

export function openProductImageEditor({
	root, products, selected, save, saveDetail, redraw, saveRedraws, lockRedraw, loadSource, dropProducts,
	focusBack, settings, models = [], detailProductToken, rememberDetailProduct,
}) {
	const groups = products.filter(product => product.entries.length);
	const defaultWidth = settings?.crop_width || DEFAULT_SIZE;
	const defaultHeight = settings?.crop_height || DEFAULT_SIZE;
	const drawingPresets = settings?.drawing_presets || [];
	const drawingModels = [...new Set([
		...drawingPresets.map(preset => preset.model),
		...models.map(row => row.model).filter(model =>
			/(?:^gpt-image-2(?:[.-]|$)|^gemini.*(?:image|nano-banana))/i.test(model)
			&& !/upscale/i.test(model)),
	])];
	const dialog = document.createElement("dialog");
	dialog.className = "pcap-photo-dialog";
	dialog.dataset.photoMode = "ai";
	dialog.setAttribute("aria-label", "商品图片编辑");
	dialog.innerHTML = `
		<header class="pcap-photo-header">
			<div class="pcap-photo-tabs" role="group" aria-label="图片工具">
				<button type="button" class="btn btn-default" data-photo-tab="detail" aria-pressed="false">裁切详情页</button>
				<button type="button" class="btn btn-default" data-photo-tab="ai" aria-pressed="true">AI绘图</button>
				<button type="button" class="btn btn-default" data-photo-tab="crop" aria-pressed="false">裁切</button>
			</div>
			<button type="button" class="btn btn-default pcap-photo-close" data-photo-close aria-label="关闭">×</button>
		</header>
		<div class="pcap-photo-layout">
			<aside class="pcap-photo-library" data-photo-library aria-label="草稿商品图片" tabindex="0"></aside>
			<aside class="pcap-photo-library pcap-detail-library" data-detail-library aria-label="草稿商品" hidden></aside>
			<section class="pcap-detail-crop" data-photo-panel="detail" aria-label="裁切详情页" hidden>
				<p class="pcap-detail-crop-help">点击长图添加分割线，拖动可调整位置，右键可删除。</p>
				<div class="pcap-detail-scroll" tabindex="0" aria-label="详情长图">
					<div class="pcap-detail-strip" data-detail-strip hidden></div>
				</div>
				<footer class="pcap-crop-footer">
					<span role="status" data-detail-crop-status>请选择商品。</span>
					<button type="button" class="btn btn-default" data-detail-crop-save disabled>裁切并且保存</button>
					<button type="button" class="btn btn-primary" data-detail-crop-next disabled>裁切并下一个</button>
				</footer>
			</section>
			<section class="pcap-photo-ai" data-photo-panel="ai" aria-label="AI绘图">
				<div class="pcap-ai-products" data-ai-products aria-label="已选图片与绘图设置" tabindex="0">
					<p class="pcap-ai-empty" data-ai-empty>从左侧选择绘图参考图片。</p>
				</div>
				<footer class="pcap-ai-footer">
					<span role="status" data-ai-redraw-status></span>
					<button type="button" class="btn btn-default" data-ai-draw-execute>进行重绘</button>
					<button type="button" class="btn btn-primary" data-ai-draw-save disabled>保存</button>
				</footer>
			</section>
			<section class="pcap-crop-editor" data-photo-panel="crop" aria-label="裁切图片" hidden>
				<div class="pcap-crop-controls">
					<strong data-photo-name></strong>
					<label>宽 <input class="form-control" type="number" min="1" step="1" data-crop-width></label>
					<span aria-hidden="true">×</span>
					<label>高 <input class="form-control" type="number" min="1" step="1" data-crop-height></label>
					<span data-photo-size></span>
				</div>
				<div class="pcap-crop-viewport">
					<div class="pcap-crop-stage" data-crop-stage>
						<img data-crop-source alt="待裁切原图" draggable="false" hidden>
						<div class="pcap-crop-box" data-crop-box tabindex="0" aria-label="裁切框，方向键可移动" hidden>
							<span data-crop-handle="nw"></span><span data-crop-handle="ne"></span>
							<span data-crop-handle="sw"></span><span data-crop-handle="se"></span>
						</div>
					</div>
				</div>
				<footer class="pcap-crop-footer">
					<span role="status" data-photo-status></span>
					<button type="button" class="btn btn-default" data-crop-save>裁切</button>
					<button type="button" class="btn btn-primary" data-crop-next>裁切并下一张</button>
				</footer>
			</section>
		</div>
		<img class="pcap-photo-outside-preview" data-photo-hover-image popover="manual" alt="" aria-hidden="true">`;
	root.append(dialog);

	const find = selector => dialog.querySelector(selector);
	let source = find("[data-crop-source]");
	const stage = find("[data-crop-stage]");
	const box = find("[data-crop-box]");
	const widthInput = find("[data-crop-width]");
	const heightInput = find("[data-crop-height]");
	const status = find("[data-photo-status]");
	const crop = find("[data-crop-save]");
	const next = find("[data-crop-next]");
	const library = find("[data-photo-library]");
	const hoverImage = find("[data-photo-hover-image]");
	const aiProducts = find("[data-ai-products]");
	const aiEmpty = find("[data-ai-empty]");
	const redrawButton = find("[data-ai-draw-execute]");
	const saveButton = find("[data-ai-draw-save]");
	const redrawStatus = find("[data-ai-redraw-status]");
	const thumbs = new Map();
	const thumbnailGroups = new Map();
	const aiSelections = new Map();
	const redrawResults = new Map();
	let active = selected;
	let area;
	let originalUrl;
	let cropSourceFile;
	let version = 0;
	let busy = false;
	let loadingImage = false;
	let gesture;
	let drawing = false;
	let savingRedraws = false;
	let awaitingRedrawSave = false;
	let hoveredImage = null;

	function hideHoverImage() {
		hoveredImage = null;
		if (hoverImage.matches(":popover-open")) hoverImage.hidePopover();
	}

	function positionHoverImage() {
		if (!hoveredImage || !dialog.open || !hoverImage.naturalWidth || !hoverImage.naturalHeight) return;
		const bounds = dialog.getBoundingClientRect();
		const ratio = hoverImage.naturalWidth / hoverImage.naturalHeight;
		const width = Math.floor(Math.min(600, window.innerWidth - 24, (window.innerHeight - 24) * ratio));
		if (width < 1) return hideHoverImage();
		const height = width / ratio;
		hoverImage.style.width = width + "px";
		hoverImage.style.left = Math.max(12, bounds.left - width - 12) + "px";
		hoverImage.style.top = clamp(bounds.top + (bounds.height - height) / 2, 12, window.innerHeight - height - 12) + "px";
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

	function updateControls() {
		crop.disabled = widthInput.disabled = heightInput.disabled = busy || loadingImage || !area;
		next.disabled = crop.disabled;
		const working = busy || drawing || savingRedraws;
		find("[data-photo-close]").disabled = working;
		for (const { button } of thumbs.values()) button.disabled = working;
		for (const tab of dialog.querySelectorAll("[data-photo-tab]")) {
			tab.disabled = working || (awaitingRedrawSave && tab.dataset.photoTab !== "ai");
		}
		for (const control of aiProducts.querySelectorAll("input, select, textarea, button")) control.disabled = working;
		redrawButton.disabled = working || ![...aiSelections.keys()].some(entry => !redrawResults.get(entry)?.file);
		saveButton.disabled = working || !awaitingRedrawSave || !aiSelections.size ||
			![...aiSelections.keys()].every(entry => redrawResults.get(entry)?.file);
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
		} else {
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
			original.append(preview, label, remove);
			tile.append(result, original);
			thumb.aiImages.append(tile);
			aiSelections.set(entry, tile);
		}
		thumb.aiProduct.hidden = !thumb.aiImages.childElementCount;
		aiEmpty.hidden = aiSelections.size > 0;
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
		const remove = document.createElement("button");
		remove.type = "button";
		remove.textContent = "×";
		remove.setAttribute("aria-label", `删除${entry.label}的重绘结果`);
		remove.addEventListener("click", () => {
			clearRedrawResult(entry);
			redrawStatus.textContent = "可重新绘制这张图片，或取消选中后保存其他结果。";
			updateControls();
		});
		panel.append(preview, label, remove);
	}

	async function runRedraws() {
		if (redrawButton.disabled) return;
		const tasks = [...aiSelections.keys()].filter(entry => !redrawResults.get(entry)?.file).map(entry => {
			const card = thumbs.get(entry).aiProduct;
			const options = {
				model: card.querySelector("[data-ai-draw-model]").value,
				prompt: card.querySelector("[data-ai-draw-prompt]").value.trim(),
				width: card.querySelector("[data-ai-width]").valueAsNumber,
				height: card.querySelector("[data-ai-height]").valueAsNumber,
			};
			return { entry, options };
		});
		if (tasks.some(({ options }) => !options.model || !options.prompt ||
			![options.width, options.height].every(value => Number.isSafeInteger(value) && value > 0))) {
			redrawStatus.textContent = "请为每个选中商品填写提示词、模型及有效的生成尺寸。";
			return;
		}

		drawing = awaitingRedrawSave = true;
		lockRedraw(true);
		const total = tasks.length;
		let completed = 0;
		let failures = 0;
		for (const { entry } of tasks) showRedrawResult(entry, { message: "等待重绘…" });
		redrawStatus.textContent = `正在重绘 0 / ${total}`;
		updateControls();
		const work = async () => {
			while (tasks.length) {
				const { entry, options } = tasks.shift();
				showRedrawResult(entry, { message: "正在重绘…" });
				try {
					showRedrawResult(entry, { file: await redraw(entry, options) });
				} catch (error) {
					failures++;
					showRedrawResult(entry, { message: error.message || "重绘失败，请重试。" });
				}
				redrawStatus.textContent = `已处理 ${++completed} / ${total}`;
			}
		};
		try {
			await Promise.all([work(), work()]);
			redrawStatus.textContent = failures ? `${failures} 张重绘失败，可重试或取消选中。` : "重绘完成，请检查图片后保存。";
		} finally {
			drawing = false;
			updateControls();
		}
	}

	async function acceptRedraws() {
		if (saveButton.disabled) return;
		savingRedraws = true;
		redrawStatus.textContent = "正在保存重绘图片…";
		updateControls();
		try {
			const changes = [...aiSelections.keys()].map(entry => ({ entry, file: redrawResults.get(entry).file }));
			const saved = await saveRedraws(changes);
			for (const [index, { entry }] of changes.entries()) {
				const image = saved[index];
				entry.image = image;
				thumbs.get(entry).image.src = image.file_url;
				aiSelections.get(entry).querySelector("[data-redraw-source]").src = image.file_url;
				clearRedrawResult(entry);
				if (entry === active) area = undefined;
			}
			awaitingRedrawSave = false;
			hideHoverImage();
			lockRedraw(false);
			redrawStatus.textContent = "已将重绘图片保存到商品草稿。";
		} catch (error) {
			redrawStatus.textContent = error.message || "重绘结果保存失败，请重试。";
		} finally {
			savingRedraws = false;
			updateControls();
		}
	}

	function draw() {
		const { naturalWidth: width, naturalHeight: height } = source;
		const { x, y, w, h } = area;
		Object.assign(box.style, {
			left: `${100 * x / width}%`, top: `${100 * y / height}%`,
			width: `${100 * w / width}%`, height: `${100 * h / height}%`,
		});
		widthInput.value = area.outputW;
		heightInput.value = area.outputH;
	}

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
			} : fitCrop(width, height, defaultWidth, defaultHeight);
			active = entry;
			source.replaceWith(preview);
			source = preview;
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

	function appendThumbnail(entry, { grid, aiProduct, aiImages }) {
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
		thumbs.set(entry, { button, image, aiProduct, aiImages });
	}

	const detailCrop = mountDetailCrop({
		library: find("[data-detail-library]"), panel: find('[data-photo-panel="detail"]'), products,
		productToken: detailProductToken, rememberProduct: rememberDetailProduct,
		setSaving: saving => { busy = saving; updateControls(); },
		save: async (product, originals, files) => {
			const images = await saveDetail(product.id, originals.map(entry => entry.image), files);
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
					</div>
				</div>
					<label>提示词<textarea class="form-control" rows="5" data-ai-draw-prompt maxlength="24000"></textarea></label>
				</div>
			</div>`;
		aiProduct.querySelector("h4").textContent = group.title;
		const aiImages = aiProduct.querySelector(".pcap-ai-images");
		const aiPrompt = aiProduct.querySelector("[data-ai-draw-prompt]");
		const aiPreset = aiProduct.querySelector("[data-ai-draw-preset]");
		const aiModel = aiProduct.querySelector("[data-ai-draw-model]");
		const aiWidth = aiProduct.querySelector("[data-ai-width]");
		const aiHeight = aiProduct.querySelector("[data-ai-height]");
		aiPreset.replaceChildren(new Option("自定义", ""),
			...drawingPresets.map((preset, index) => new Option(preset.preset_name, String(index))));
		aiModel.replaceChildren(new Option("选择模型", ""), ...drawingModels.map(model => new Option(model, model)));
		aiWidth.value = defaultWidth;
		aiHeight.value = defaultHeight;
		const applyPreset = () => {
			const preset = drawingPresets[aiPreset.value];
			if (!preset) return;
			aiPrompt.value = preset.instructions;
			aiWidth.value = preset.width;
			aiHeight.value = preset.height;
			aiModel.value = preset.model;
		};
		aiPreset.addEventListener("change", applyPreset);
		for (const field of [aiPrompt, aiWidth, aiHeight, aiModel]) {
			field.addEventListener("input", () => { aiPreset.value = ""; });
		}
		if (drawingPresets.length) {
			aiPreset.value = "0";
			applyPreset();
		}
		aiProducts.append(aiProduct);

		const section = document.createElement("section");
		const title = document.createElement("h4");
		title.textContent = group.title;
		section.append(title);
		const grid = document.createElement("div");
		grid.className = "pcap-photo-thumbnails";
		const thumbnailGroup = { grid, aiProduct, aiImages };
		thumbnailGroups.set(group, thumbnailGroup);
		for (const entry of group.entries) appendThumbnail(entry, thumbnailGroup);
		section.append(grid);
		library.append(section);
	}

	for (const button of dialog.querySelectorAll("[data-photo-tab]")) {
		button.addEventListener("click", () => {
			hideHoverImage();
			const tab = button.dataset.photoTab;
			dialog.dataset.photoMode = tab;
			library.hidden = tab === "detail";
			find("[data-detail-library]").hidden = tab !== "detail";
			for (const panel of dialog.querySelectorAll("[data-photo-panel]")) panel.hidden = panel.dataset.photoPanel !== tab;
			for (const btn of dialog.querySelectorAll("[data-photo-tab]")) btn.setAttribute("aria-pressed", String(btn === button));
			updateThumbs();
			library.style.setProperty("--pcap-thumb-size", tab === "ai" ? "112px" : "84px");
			if (tab === "detail") detailCrop.show();
			if (tab === "crop") {
				revealThumbnail(active);
				if (!area && !loadingImage) void select(active);
			}
		});
	}

	function applySize() {
		if (!area || loadingImage) return;
		const outputW = Math.max(1, Math.round(widthInput.valueAsNumber) || area.outputW);
		const outputH = Math.max(1, Math.round(heightInput.valueAsNumber) || area.outputH);
		if (outputW !== area.outputW || outputH !== area.outputH) {
			area = fitCrop(source.naturalWidth, source.naturalHeight, outputW, outputH, area.x, area.y);
		}
		draw();
	}
	for (const field of [widthInput, heightInput]) {
		field.addEventListener("change", applySize);
		field.addEventListener("keydown", event => {
			if (event.key === "Enter") {
				event.preventDefault();
				applySize();
			}
		});
	}

	box.addEventListener("pointerdown", event => {
		if (busy || loadingImage || !area || event.button !== 0) return;
		event.preventDefault();
		gesture = { area, pointerId: event.pointerId, x: event.clientX, y: event.clientY, handle: event.target.dataset.cropHandle };
		box.setPointerCapture(event.pointerId);
	});
	dialog.addEventListener("pointermove", event => {
		if (gesture?.pointerId !== event.pointerId || busy) return;
		const bounds = stage.getBoundingClientRect();
		const dx = Math.round((event.clientX - gesture.x) * source.naturalWidth / bounds.width);
		const dy = Math.round((event.clientY - gesture.y) * source.naturalHeight / bounds.height);
		const { x, y, w, h } = gesture.area;
		const { handle } = gesture;
		if (handle) {
			const left = handle.endsWith("w") ? clamp(x + dx, 0, x + w - 1) : x;
			const top = handle.startsWith("n") ? clamp(y + dy, 0, y + h - 1) : y;
			const right = handle.endsWith("e") ? clamp(x + w + dx, x + 1, source.naturalWidth) : x + w;
			const bottom = handle.startsWith("s") ? clamp(y + h + dy, y + 1, source.naturalHeight) : y + h;
			const nextW = right - left;
			const nextH = bottom - top;
			area = {
				x: left, y: top, w: nextW, h: nextH,
				outputW: Math.max(1, Math.round(nextW * gesture.area.outputW / w)),
				outputH: Math.max(1, Math.round(nextH * gesture.area.outputH / h)),
			};
		} else {
			area = { ...gesture.area, x: clamp(x + dx, 0, source.naturalWidth - w), y: clamp(y + dy, 0, source.naturalHeight - h) };
		}
		draw();
	});
	for (const type of ["pointerup", "pointercancel", "lostpointercapture"]) {
		dialog.addEventListener(type, event => {
			if (gesture?.pointerId === event.pointerId) gesture = undefined;
		});
	}
	box.addEventListener("keydown", event => {
		const offset = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] }[event.key];
		if (!offset || !area || busy || loadingImage) return;
		event.preventDefault();
		const step = event.shiftKey ? 10 : 1;
		area = {
			...area, x: clamp(area.x + offset[0] * step, 0, source.naturalWidth - area.w),
			y: clamp(area.y + offset[1] * step, 0, source.naturalHeight - area.h),
		};
		draw();
	});

	async function applyCrop(advance) {
		if (!area || busy || loadingImage) return;
		applySize();
		const entry = active;
		const selection = area;
		const { x, y, w, h, outputW, outputH } = selection;
		const originalFile = cropSourceFile;
		busy = true;
		updateControls();
		status.textContent = "正在保存草稿图片…";
		try {
			let file = originalFile;
			const scaling = w !== outputW || h !== outputH;
			if (scaling || x || y || w !== source.naturalWidth || h !== source.naturalHeight) {
				const canvas = document.createElement("canvas");
				canvas.width = outputW;
				canvas.height = outputH;
				const context = canvas.getContext("2d");
				context.imageSmoothingEnabled = scaling;
				if (scaling) context.imageSmoothingQuality = "high";
				context.drawImage(source, x, y, w, h, 0, 0, outputW, outputH);
				const blob = await new Promise(resolve => canvas.toBlob(resolve, "image/png"));
				if (!blob) throw new Error("无法导出图片，请缩小裁切范围后重试。");
				file = new File([blob], `${originalFile.name.replace(/\.[^.]+$/, "")}-裁切.png`, { type: "image/png" });
			}
			entry.image = await save(entry, { file, originalFile, crop: selection });
			thumbs.get(entry).image.src = entry.image.file_url;
			const aiImage = aiSelections.get(entry)?.querySelector("[data-redraw-source]");
			if (aiImage) aiImage.src = entry.image.file_url;
			const entries = groups.flatMap(group => group.entries);
			const upcoming = advance && entries[entries.indexOf(entry) + 1];
			if (upcoming) {
				if (!(await select(upcoming))) {
					status.textContent = "当前图片已保存，下一张读取失败。";
					return;
				}
				revealThumbnail(upcoming);
			}
			status.textContent = advance && !upcoming ? "已保存 · 已到最后一张" : "已保存到商品草稿";
		} catch (error) {
			status.textContent = error.message || "图片保存失败，请重试。";
		} finally {
			busy = false;
			updateControls();
		}
	}

	crop.addEventListener("click", () => applyCrop(false));
	next.addEventListener("click", () => applyCrop(true));
	redrawButton.addEventListener("click", runRedraws);
	saveButton.addEventListener("click", acceptRedraws);
	const closeDialog = () => {
		if (busy || drawing || savingRedraws) return;
		if (awaitingRedrawSave && !window.confirm("放弃尚未保存的重绘结果？")) return;
		dialog.close();
	};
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
		dropProducts(Array.from(event.dataTransfer.files));
	});
	find("[data-photo-close]").addEventListener("click", closeDialog);
	dialog.addEventListener("cancel", event => { event.preventDefault(); closeDialog(); });
	dialog.addEventListener("close", () => {
		hideHoverImage();
		window.removeEventListener("resize", positionHoverImage);
		++version;
		for (const entry of redrawResults.keys()) clearRedrawResult(entry);
		if (awaitingRedrawSave) lockRedraw(false);
		URL.revokeObjectURL(originalUrl || "");
		dialog.remove();
		focusBack();
	});
	dialog.showModal();
	toggleAiImage(selected);
	void select(selected);
}
