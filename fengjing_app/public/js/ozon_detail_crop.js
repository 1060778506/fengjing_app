const MAX_SLICES = 20;
const MAX_CANVAS_PIXELS = 32 * 1024 * 1024;
const CUT_INSTRUCTIONS = "点击图片添加分割线，拖动调整位置，右键删除线。标记「移除」的分段不会保存。";

export function mountOzonDetailCrop({ panel, images, available, setBusy, save }) {
	const strip = panel.querySelector("[data-detail-crop-strip]");
	const status = panel.querySelector("[data-detail-crop-status]");
	const saveButton = panel.querySelector("[data-save-detail-crop]");
	const cuts = new Map();
	const omitted = new Set();
	const segmentControls = new Map();
	let layout, drag;
	let loading;
	let saving = false;

	const orderedCuts = () => [...cuts].sort((a, b) => a[1] - b[1]);
	const allOmitted = () => omitted.size === cuts.size + 1;
	const segmentStatus = () => allOmitted() ? "请至少保留一段详情图。" : CUT_INSTRUCTIONS;
	function segments() {
		const edges = [[null, 0], ...orderedCuts(), [null, layout.height]];
		return edges.slice(0, -1).map(([key, top], index) => ({ key, top, bottom: edges[index + 1][1] }));
	}

	function updateControls() {
		saveButton.disabled = saving || !cuts.size || allOmitted();
		for (const line of cuts.keys()) line.disabled = saving;
		for (const { button } of segmentControls.values()) button.disabled = saving;
	}

	function renderSegments() {
		const ranges = cuts.size ? segments() : [];
		const keys = new Set(ranges.map(range => range.key));
		for (const [key, { overlay }] of segmentControls) {
			if (keys.has(key)) continue;
			overlay.remove();
			segmentControls.delete(key);
		}
		for (const [index, { key, top, bottom }] of ranges.entries()) {
			if (!segmentControls.has(key)) {
				const overlay = document.createElement("div");
				overlay.className = "ozon-detail-segment";
				const button = document.createElement("button");
				button.type = "button";
				button.className = "btn btn-default btn-xs";
				button.dataset.ozonCutSegment = "";
				button.addEventListener("click", () => {
					if (saving) return;
					if (!omitted.delete(key)) omitted.add(key);
					renderSegments();
					updateControls();
					status.textContent = segmentStatus();
				});
				overlay.append(button);
				strip.append(overlay);
				segmentControls.set(key, { overlay, button });
			}
			const { overlay, button } = segmentControls.get(key);
			const removed = omitted.has(key);
			overlay.style.top = `${100 * top / layout.height}%`;
			overlay.style.height = `${100 * (bottom - top) / layout.height}%`;
			overlay.toggleAttribute("data-omitted", removed);
			button.textContent = removed ? "恢复" : "移除";
			button.setAttribute("aria-label", `${button.textContent}第 ${index + 1} 段`);
		}
	}

	function positionAt(clientY) {
		const bounds = strip.getBoundingClientRect();
		return Math.round((clientY - bounds.top) * layout.height / bounds.height);
	}

	function moveLine(line, position) {
		const order = orderedCuts();
		const index = order.findIndex(([entry]) => entry === line);
		const min = index === -1 ? 1 : (order[index - 1]?.[1] ?? 0) + 1;
		const max = index === -1 ? layout.height - 1 : (order[index + 1]?.[1] ?? layout.height) - 1;
		position = Math.max(min, Math.min(max, position));
		cuts.set(line, position);
		line.style.top = `${100 * position / layout.height}%`;
		line.setAttribute("aria-label", `分割线，第 ${position} 像素`);
		renderSegments();
	}

	function removeLine(line) {
		const preceding = orderedCuts().findLast(([, position]) => position < cuts.get(line))?.[0] ?? null;
		// Retain the merged section unless both original sections were omitted.
		if (!omitted.delete(line)) omitted.delete(preceding);
		cuts.delete(line);
		line.remove();
		if (!cuts.size) omitted.clear();
		renderSegments();
		status.textContent = segmentStatus();
		updateControls();
	}

	strip.addEventListener("click", event => {
		if (saving || !layout || event.target.closest("[data-ozon-cut-line], [data-ozon-cut-segment]")) return;
		const position = positionAt(event.clientY);
		if (position < 1 || position >= layout.height) return;
		if (cuts.size >= MAX_SLICES - 1) {
			status.textContent = `每次最多裁切成 ${MAX_SLICES} 张详情图。`;
			return;
		}
		const line = document.createElement("button");
		line.type = "button";
		line.dataset.ozonCutLine = "";
		const preceding = orderedCuts().findLast(([, value]) => value < position)?.[0] ?? null;
		if ([...cuts.values()].includes(position)) return;
		if (omitted.has(preceding)) omitted.add(line);
		moveLine(line, position);
		strip.append(line);
		line.focus({ preventScroll: true });
		status.textContent = segmentStatus();
		updateControls();
	});
	strip.addEventListener("pointerdown", event => {
		const line = event.target.closest("[data-ozon-cut-line]");
		if (!line || saving || event.button !== 0 || drag) return;
		drag = { line, id: event.pointerId, offset: positionAt(event.clientY) - cuts.get(line) };
		line.setPointerCapture(event.pointerId);
	});
	strip.addEventListener("pointermove", event => {
		if (!saving && drag?.id === event.pointerId) moveLine(drag.line, positionAt(event.clientY) - drag.offset);
	});
	strip.addEventListener("lostpointercapture", event => {
		if (drag?.id === event.pointerId) drag = null;
	});
	strip.addEventListener("contextmenu", event => {
		const line = event.target.closest("[data-ozon-cut-line]");
		if (!line || saving) return;
		event.preventDefault();
		removeLine(line);
	});
	strip.addEventListener("keydown", event => {
		const line = event.target.closest("[data-ozon-cut-line]");
		if (!line || saving) return;
		if (event.key === "Delete" || event.key === "Backspace") {
			event.preventDefault();
			removeLine(line);
			strip.parentElement.focus({ preventScroll: true });
		} else if (event.key === "ArrowUp" || event.key === "ArrowDown") {
			event.preventDefault();
			const step = event.shiftKey ? 10 : 1;
			moveLine(line, cuts.get(line) + (event.key === "ArrowUp" ? -step : step));
		}
	});

	async function show() {
		if (layout || loading) return;
		if (!images.length || !available) {
			status.textContent = available ? "当前商品没有详情图。" : "请等待商品图片上传完成后再裁切。";
			return;
		}
		const request = Symbol();
		loading = request;
		status.textContent = "正在拼接详情图…";
		try {
			const decoded = await Promise.all(images.map(async (file, index) => {
				const image = new Image();
				image.alt = `详情图 ${index + 1}`;
				image.draggable = false;
				image.src = file.url;
				await image.decode();
				return image;
			}));
			if (!panel.isConnected || loading !== request) return;
			const width = Math.max(...decoded.map(image => image.naturalWidth));
			let height = 0;
			const parts = decoded.map(image => {
				const scaledHeight = Math.max(1, Math.round(image.naturalHeight * width / image.naturalWidth));
				image.style.aspectRatio = `${width} / ${scaledHeight}`;
				const part = { image, top: height, height: scaledHeight };
				height += scaledHeight;
				return part;
			});
			layout = { width, height, parts };
			strip.replaceChildren(...decoded);
			strip.hidden = false;
			status.textContent = CUT_INSTRUCTIONS;
		} catch {
			if (loading === request) status.textContent = "详情图读取失败，请重新打开详情裁切。";
		} finally {
			if (loading === request) loading = undefined;
		}
	}

	saveButton.addEventListener("click", async () => {
		if (saveButton.disabled) return;
		const { width, parts } = layout;
		const retained = segments().filter(({ key }) => !omitted.has(key));
		const canvas = document.createElement("canvas");
		saving = true;
		setBusy(true);
		updateControls();
		status.textContent = "正在裁切并保存详情图…";
		try {
			const files = [];
			for (const [index, { top, bottom }] of retained.entries()) {
				const sliceHeight = bottom - top;
				if (width > 32767 || sliceHeight > 32767 || width * sliceHeight > MAX_CANVAS_PIXELS) {
					throw new Error(`第 ${index + 1} 张保留图尺寸过大，请增加分割线后重试。`);
				}
				canvas.width = width;
				canvas.height = sliceHeight;
				const context = canvas.getContext("2d");
				context.imageSmoothingQuality = "high";
				for (const part of parts) {
					if (part.top >= bottom) break;
					if (part.top + part.height <= top) continue;
					context.drawImage(part.image, 0, part.top - top, width, part.height);
				}
				const blob = await new Promise(resolve => canvas.toBlob(resolve, "image/png"));
				if (!blob) throw new Error("详情图导出失败，请调整分割线后重试。");
				files.push(blob);
			}
			await save(images.map(image => image.name), files);
		} catch (error) {
			status.textContent = error.message || "详情图保存失败，请重试。";
		} finally {
			canvas.width = canvas.height = 0;
			saving = false;
			setBusy(false);
			updateControls();
		}
	});

	function replaceImage(file) {
		const index = images.findIndex(image => image.slot === file.slot);
		if (index < 0) return;
		images[index] = file;
		layout = undefined;
		loading = undefined;
		cuts.clear();
		omitted.clear();
		segmentControls.clear();
		strip.replaceChildren();
		strip.hidden = true;
		updateControls();
	}

	return { show, replaceImage };
}
