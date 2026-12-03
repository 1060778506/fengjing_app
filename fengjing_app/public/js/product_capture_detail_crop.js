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
	let active;
	let composition;
	let loading = 0;
	let saving = false;
	let gesture;
	let pressedOnLine = false;

	const detailEntries = product => product.entries.filter(entry => entry.group === "detail");
	const sameImages = (entries, images) => entries.length === images.length
		&& entries.every((entry, index) => entry.image === images[index]);

	function updateControls() {
		const blocked = Boolean(composition && !canEdit(composition.entries));
		lock.hidden = !blocked;
		strip.inert = blocked;
		saveButton.disabled = nextButton.disabled = saving || !composition || !cuts.size || blocked;
		for (const line of cuts.keys()) line.disabled = saving || blocked;
		for (const { button } of productButtons.values()) button.disabled = saving;
	}

	function rememberCuts() {
		remembered.set(active, { images: composition.images, positions: [...cuts.values()] });
	}

	function moveLine(line, y) {
		const position = Math.min(composition.height - 1, Math.max(1, y));
		if ([...cuts].some(([other, value]) => other !== line && value === position)) return;
		cuts.set(line, position);
		line.style.top = `${100 * position / composition.height}%`;
		line.setAttribute("aria-label", `分割线，第 ${position} 像素`);
		rememberCuts();
		updateControls();
	}

	function removeLine(line) {
		cuts.delete(line);
		line.remove();
		rememberCuts();
		updateControls();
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
		const { entries, width, height, parts } = composition;
		const positions = [0, ...[...cuts.values()].sort((a, b) => a - b), height];
		saving = true;
		setSaving(true);
		updateControls();
		status.textContent = "正在裁切并保存详情图…";
		const canvas = document.createElement("canvas");
		let lastSaved = false;
		try {
			const files = [];
			for (let index = 1; index < positions.length; index++) {
				const top = positions[index - 1];
				const bottom = positions[index];
				const sliceHeight = bottom - top;
				if (width > 32767 || sliceHeight > 32767 || width * sliceHeight > MAX_CANVAS_PIXELS) {
					throw new Error(`第 ${index} 段尺寸过大，请增加分割线后重试。`);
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
				files.push(new File([blob], `详情图-${String(index).padStart(2, "0")}.png`, { type: blob.type }));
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
		show() {
			for (const [product, { image }] of productButtons) {
				const main = product.entries.find(entry => entry.group === "main");
				image.hidden = !main;
				if (main && image.getAttribute("src") !== main.image.file_url) image.src = main.image.file_url;
			}
			if (!active) {
				const initial = products.find(product => product.token === productToken) || products[0];
				if (initial) void select(initial);
				return;
			}
			if (composition && !sameImages(detailEntries(active), composition.images)) void select(active);
		},
	};
}
