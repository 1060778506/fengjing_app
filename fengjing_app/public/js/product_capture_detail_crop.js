const MAX_DETAIL_IMAGES = 20;
const MAX_CANVAS_PIXELS = 32 * 1024 * 1024;

export function mountDetailCrop({ library, panel, products, productToken, rememberProduct, setSaving, save, onLastSave, canEdit }) {
	const strip = panel.querySelector("[data-detail-strip]");
	const scroll = strip.parentElement;
	const status = panel.querySelector("[data-detail-crop-status]");
	const saveButton = panel.querySelector("[data-detail-crop-save]");
	const nextButton = panel.querySelector("[data-detail-crop-next]");
	const lock = panel.querySelector("[data-detail-crop-lock]");
	const productButtons = new Map();
	const remembered = new Map();
	const cuts = new Map();
	const omitted = new Set();
	const segmentControls = new Map();
	let active;
	let composition;
	let loading = 0;
	let saving = false;
	let gesture;
	let pressedOnLine = false;

	const detailEntries = product => product.entries.filter(entry => entry.group === "detail");
	const sameImages = (entries, images) => entries.length === images.length
		&& entries.every((entry, index) => entry.image === images[index]);
	const orderedCuts = () => [...cuts].sort((a, b) => a[1] - b[1]);
	const segments = () => {
		const boundaries = [[null, 0], ...orderedCuts(), [null, composition.height]];
		return boundaries.slice(0, -1).map(([key, top], i) => ({ key, top, bottom: boundaries[i + 1][1] }));
	};

	function updateControls() {
		const blocked = Boolean(composition && !canEdit(composition.entries));
		const allOmitted = Boolean(composition && omitted.size === cuts.size + 1);
		lock.hidden = !blocked;
		strip.inert = blocked;
		saveButton.disabled = nextButton.disabled = saving || !composition || !cuts.size || allOmitted || blocked;
		for (const line of cuts.keys()) line.disabled = saving || blocked;
		for (const { button } of segmentControls.values()) button.disabled = saving || blocked;
		for (const { button } of productButtons.values()) button.disabled = saving;
	}

	function renderSegments() {
		const ranges = cuts.size ? segments() : [];
		const keys = new Set(ranges.map(({ key }) => key));
		for (const [key, { overlay }] of segmentControls) {
			if (keys.has(key)) continue;
			overlay.remove();
			segmentControls.delete(key);
		}
		for (const [index, { key, top, bottom }] of ranges.entries()) {
			if (!segmentControls.has(key)) {
				const overlay = document.createElement("div");
				overlay.className = "pcap-detail-segment";
				const button = document.createElement("button");
				button.type = "button";
				button.className = "btn btn-default btn-xs";
				button.dataset.detailSegment = "";
				button.addEventListener("click", event => {
					event.stopPropagation();
					if (button.disabled) return;
					if (!omitted.delete(key)) omitted.add(key);
					rememberCuts();
					renderSegments();
					updateControls();
					status.textContent = omitted.size === cuts.size + 1 ? "请至少保留一段详情图。" : "";
				});
				overlay.append(button);
				strip.append(overlay);
				segmentControls.set(key, { overlay, button });
			}
			const { overlay, button } = segmentControls.get(key);
			const removed = omitted.has(key);
			overlay.style.top = `${100 * top / composition.height}%`;
			overlay.style.height = `${100 * (bottom - top) / composition.height}%`;
			overlay.toggleAttribute("data-omitted", removed);
			button.textContent = removed ? "恢复" : "移除";
			button.setAttribute("aria-label", `${button.textContent}第 ${index + 1} 段`);
		}
	}

	function rememberCuts() {
		remembered.set(active, {
			images: composition.images, positions: orderedCuts().map(([, position]) => position),
			omitted: [...omitted].map(line => line ? cuts.get(line) : 0),
		});
	}

	function moveLine(line, y) {
		const ordered = orderedCuts();
		const index = ordered.findIndex(([item]) => item === line);
		const min = index >= 0 ? (ordered[index - 1]?.[1] ?? 0) + 1 : 1;
		const max = index >= 0 ? (ordered[index + 1]?.[1] ?? composition.height) - 1 : composition.height - 1;
		const position = Math.min(max, Math.max(min, y));
		cuts.set(line, position);
		line.style.top = `${100 * position / composition.height}%`;
		line.setAttribute("aria-label", `分割线，第 ${position} 像素`);
		rememberCuts();
		renderSegments();
		updateControls();
	}

	function removeLine(line) {
		const previous = orderedCuts().findLast(([, position]) => position < cuts.get(line))?.[0] ?? null;
		// Joining a retained section with an omitted one keeps the joined region.
		if (!omitted.delete(line)) omitted.delete(previous);
		cuts.delete(line);
		line.remove();
		if (!cuts.size) omitted.clear();
		rememberCuts();
		renderSegments();
		updateControls();
		status.textContent = "";
	}

	function addLine(position) {
		if (cuts.size >= MAX_DETAIL_IMAGES - 1) {
			status.textContent = `每次最多裁切成 ${MAX_DETAIL_IMAGES} 张详情图。`;
			return;
		}
		if (position < 1 || position >= composition.height || [...cuts.values()].includes(position)) return;
		const line = document.createElement("button");
		line.type = "button";
		line.className = "pcap-detail-line";
		line.dataset.detailCut = "";
		const previous = orderedCuts().findLast(([, y]) => y < position)?.[0] ?? null;
		if (omitted.has(previous)) omitted.add(line);
		strip.append(line);
		moveLine(line, position);
		status.textContent = "";
		return line;
	}

	function positionAt(clientY) {
		const bounds = strip.getBoundingClientRect();
		return Math.round((clientY - bounds.top) / bounds.height * composition.height);
	}

	strip.addEventListener("click", event => {
		if (!pressedOnLine && !saving && composition && !event.target.closest("[data-detail-cut]")) {
			addLine(positionAt(event.clientY))?.focus({ preventScroll: true });
		}
		pressedOnLine = false;
	});
	strip.addEventListener("pointerdown", event => {
		const line = event.target.closest("[data-detail-cut]");
		pressedOnLine = Boolean(line);
		if (!line || saving || event.button !== 0) return;
		gesture = { line, pointer: event.pointerId, offset: positionAt(event.clientY) - cuts.get(line) };
		line.focus({ preventScroll: true });
		line.setPointerCapture(event.pointerId);
	});
	const dialog = panel.closest("dialog");
	dialog.addEventListener("pointermove", event => {
		if (!saving && gesture?.pointer === event.pointerId) {
			moveLine(gesture.line, positionAt(event.clientY) - gesture.offset);
		}
	});
	const endGesture = event => {
		if (gesture?.pointer === event.pointerId) gesture = undefined;
	};
	dialog.addEventListener("pointerup", endGesture);
	dialog.addEventListener("pointercancel", endGesture);
	strip.addEventListener("contextmenu", event => {
		const line = event.target.closest("[data-detail-cut]");
		if (!line || saving) return;
		event.preventDefault();
		removeLine(line);
	});
	strip.addEventListener("keydown", event => {
		const line = event.target.closest("[data-detail-cut]");
		if (!line || saving) return;
		if (event.key === "Delete" || event.key === "Backspace") {
			event.preventDefault();
			removeLine(line);
			scroll.focus({ preventScroll: true });
		} else if (event.key === "ArrowUp" || event.key === "ArrowDown") {
			event.preventDefault();
			const step = event.shiftKey ? 10 : 1;
			moveLine(line, cuts.get(line) + (event.key === "ArrowUp" ? -step : step));
		}
	});

	async function select(product, message = "") {
		const request = ++loading;
		active = product;
		composition = null;
		gesture = undefined;
		pressedOnLine = false;
		cuts.clear();
		omitted.clear();
		segmentControls.clear();
		strip.replaceChildren();
		strip.hidden = true;
		scroll.scrollTop = 0;
		for (const [item, { button }] of productButtons) {
			button.setAttribute("aria-pressed", String(item === product));
		}
		updateControls();
		const entries = detailEntries(product);
		if (!entries.length) {
			status.textContent = [message, "当前商品没有详情图。"].filter(Boolean).join(" ");
			return;
		}
		status.textContent = "正在拼接详情图…";
		try {
			const images = entries.map(entry => entry.image);
			const decoded = await Promise.all(entries.map(async entry => {
				const image = new Image();
				image.alt = entry.label;
				image.draggable = false;
				image.src = entry.image.file_url;
				await image.decode();
				return image;
			}));
			if (request !== loading || !panel.isConnected) return;
			const width = Math.max(...decoded.map(image => image.naturalWidth));
			let height = 0;
			const parts = decoded.map(image => {
				const scaledHeight = Math.max(1, Math.round(image.naturalHeight * width / image.naturalWidth));
				image.style.aspectRatio = `${width} / ${scaledHeight}`;
				const part = { image, top: height, height: scaledHeight };
				height += scaledHeight;
				return part;
			});
			composition = { entries, images, parts, width, height };
			strip.replaceChildren(...decoded);
			strip.hidden = false;
			const previous = remembered.get(product);
			if (previous && sameImages(entries, previous.images)) {
				for (const position of previous.positions) addLine(position);
				for (const position of previous.omitted) {
					const key = position === 0 ? null : orderedCuts().find(([, y]) => y === position)?.[0];
					if (key !== undefined) omitted.add(key);
				}
				rememberCuts();
				renderSegments();
			}
			status.textContent = message;
			updateControls();
		} catch {
			if (request === loading) {
				status.textContent = [message, "详情图读取失败，请重新选择商品。"].filter(Boolean).join(" ");
			}
		}
	}

	async function saveCuts(advance) {
		if (saveButton.disabled) return;
		const product = active;
		const { entries, width, parts } = composition;
		const retained = segments().filter(segment => !omitted.has(segment.key));
		saving = true;
		setSaving(true);
		updateControls();
		status.textContent = "正在裁切并保存详情图…";
		const canvas = document.createElement("canvas");
		let lastSaved = false;
		try {
			const files = [];
			for (const [index, { top, bottom }] of retained.entries()) {
				const number = index + 1;
				const sliceHeight = bottom - top;
				if (width > 32767 || sliceHeight > 32767 || width * sliceHeight > MAX_CANVAS_PIXELS) {
					throw new Error(`第 ${number} 张保留图尺寸过大，请增加分割线后重试。`);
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
				files.push(new File([blob], `详情图-${String(number).padStart(2, "0")}.png`, { type: blob.type }));
			}
			await save(product, entries, files);
			remembered.delete(product);
			const upcoming = advance && products.slice(products.indexOf(product) + 1)
				.find(candidate => detailEntries(candidate).length);
			lastSaved = advance && !upcoming;
			if (!lastSaved) {
				if (upcoming) rememberProduct(upcoming.token);
				await select(upcoming || product, `已保存 ${files.length} 张详情图。`);
				if (upcoming) productButtons.get(upcoming).button.scrollIntoView({ block: "nearest" });
			}
		} catch (error) {
			status.textContent = error.message || "详情图保存失败，请重试。";
		} finally {
			canvas.width = canvas.height = 0;
			saving = false;
			setSaving(false);
			updateControls();
		}
		if (lastSaved) onLastSave();
	}

	for (const product of products) {
		const button = document.createElement("button");
		button.type = "button";
		button.className = "pcap-detail-product";
		button.setAttribute("aria-pressed", "false");
		const image = new Image();
		image.alt = "";
		image.loading = "lazy";
		const title = document.createElement("span");
		title.textContent = product.title;
		button.append(image, title);
		button.addEventListener("click", () => {
			if (saving) return;
			rememberProduct(product.token);
			if (active !== product || !composition) void select(product);
		});
		productButtons.set(product, { button, image });
		library.append(button);
	}
	saveButton.addEventListener("click", () => void saveCuts(false));
	nextButton.addEventListener("click", () => void saveCuts(true));

	return {
		refreshAvailability: updateControls,
		show(preferredId) {
			for (const [product, { image }] of productButtons) {
				const main = product.entries.find(entry => entry.group === "main");
				image.hidden = !main;
				if (main && image.getAttribute("src") !== main.image.file_url) image.src = main.image.file_url;
			}
			const preferred = preferredId == null ? undefined : products.find(product => product.id === preferredId);
			const product = preferred || active || products.find(product => product.token === productToken) || products[0];
			if (!product) return;
			const changed = product !== active;
			if (changed || (composition && !sameImages(detailEntries(product), composition.images))) void select(product);
			if (changed || preferred) productButtons.get(product).button.scrollIntoView({ block: "nearest" });
		},
	};
}
