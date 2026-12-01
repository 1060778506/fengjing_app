import { mountOzonDetailCrop } from "./ozon_detail_crop.js";

export function openOzonImageEditor({ root, image, detailImages, canCropDetails, loadOptions, redraw, save, saveDetails, onClose }) {
	const dialog = document.createElement("dialog");
	dialog.className = "ozon-picture-editor";
	dialog.setAttribute("aria-label", "Ozon 图片编辑");
	dialog.innerHTML = `
		<header class="ozon-picture-header">
			<div>
				<button type="button" class="btn btn-default btn-sm" data-mode="ai" aria-pressed="true">AI 绘图</button>
				<button type="button" class="btn btn-default btn-sm" data-mode="crop" aria-pressed="false">裁切</button>
				<button type="button" class="btn btn-default btn-sm" data-mode="detail" aria-pressed="false">详情裁切</button>
			</div>
			<button type="button" class="btn btn-default btn-sm" data-close>关闭</button>
		</header>
		<section data-ai-panel>
			<div class="ozon-picture-previews">
				<figure><img data-original alt="当前图片"></figure>
				<figure data-result-panel hidden><img data-result alt="重绘结果"></figure>
			</div>
			<form data-redraw class="ozon-picture-form">
				<label>图像模型<select name="model" class="form-control" required></select></label>
				<label data-shop-field>临时图片店铺<select name="shop" class="form-control" required></select></label>
				<label>宽度（px）<input type="number" name="width" class="form-control" value="1728" min="16" max="3840" step="16" required></label>
				<label>高度（px）<input type="number" name="height" class="form-control" value="1728" min="16" max="3840" step="16" required></label>
				<label class="ozon-picture-prompt">提示词<textarea name="prompt" class="form-control" rows="3" maxlength="24000" required>保持商品的外形、颜色和比例，整理背景，让商品清晰可见。</textarea></label>
				<footer>
					<button type="submit" class="btn btn-default btn-sm" data-run disabled>进行重绘</button>
					<button type="button" class="btn btn-primary btn-sm" data-save-redraw disabled>保存重绘</button>
				</footer>
			</form>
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
		<p role="status" class="text-muted" data-status></p>`;
	root.append(dialog);
	const find = selector => dialog.querySelector(selector);
	const original = find("[data-original]");
	const result = find("[data-result]");
	const canvas = find("canvas");
	const ctx = canvas.getContext("2d");
	const form = find("[data-redraw]");
	const status = find("[data-status]");
	const start = find("[data-run]");
	const saveRedraw = find("[data-save-redraw]");
	const resetCrop = find("[data-reset-crop]");
	const saveCrop = find("[data-save-crop]");
	let area, drag, resultBlob, resultUrl;
	let ready = false;
	let busy = false;
	let aiStatus = "正在读取绘图配置…";
	let cropStatus = "正在读取原图…";
	let mode = "ai";

	const update = () => {
		find("[data-close]").disabled = busy;
		for (const button of dialog.querySelectorAll("[data-mode]")) button.disabled = busy;
		for (const field of form.querySelectorAll("input,select,textarea")) field.disabled = busy;
		start.disabled = busy || !ready || !form.elements.model.value || !form.elements.shop.value;
		saveRedraw.disabled = busy || !resultBlob;
		resetCrop.disabled = saveCrop.disabled = busy || !ready;
		status.textContent = mode === "ai" ? aiStatus : mode === "crop" ? cropStatus : "";
	};
	const draw = () => {
		if (!area) return;
		const { x, y, width, height } = area;
		ctx.clearRect(0, 0, canvas.width, canvas.height);
		ctx.drawImage(original, 0, 0, canvas.width, canvas.height);
		ctx.fillStyle = "rgb(0 0 0 / 50%)";
		ctx.fillRect(0, 0, canvas.width, y);
		ctx.fillRect(0, y + height, canvas.width, canvas.height - y - height);
		ctx.fillRect(0, y, x, height);
		ctx.fillRect(x + width, y, canvas.width - x - width, height);
		ctx.strokeStyle = "#fff";
		ctx.lineWidth = 2;
		ctx.strokeRect(x, y, width, height);
		ctx.fillStyle = "#fff";
		ctx.fillRect(x + width - 8, y + height - 8, 8, 8);
		find("[data-crop-size]").textContent = `${Math.round(width * original.naturalWidth / canvas.width)} × ${Math.round(height * original.naturalHeight / canvas.height)}`;
	};
	const reset = () => {
		const side = Math.min(canvas.width, canvas.height);
		area = { x: (canvas.width - side) / 2, y: (canvas.height - side) / 2, width: side, height: side };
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
		aiStatus = cropStatus = "无法读取图片，请重新打开。";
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
		if (event.button !== 0 || !ready || busy) return;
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
			area.width = Math.min(canvas.width - x, Math.max(1, width + dx));
			area.height = Math.min(canvas.height - y, Math.max(1, height + dy));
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
		images: detailImages,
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
		if (resultUrl) URL.revokeObjectURL(resultUrl);
		dialog.remove();
		onClose();
	}, { once: true });

	form.addEventListener("change", update);
	form.addEventListener("submit", async event => {
		event.preventDefault();
		if (start.disabled) return;
		const values = Object.fromEntries(new FormData(form));
		busy = true;
		aiStatus = "正在重绘…";
		update();
		try {
			const generated = await redraw(values);
			if (resultUrl) URL.revokeObjectURL(resultUrl);
			resultBlob = generated;
			resultUrl = URL.createObjectURL(generated);
			result.src = resultUrl;
			find("[data-result-panel]").hidden = false;
			aiStatus = "重绘完成。";
		} catch (error) {
			aiStatus = error.message || "重绘失败。";
		} finally {
			busy = false;
			update();
		}
	});

	const saveImage = async blob => {
		await save(blob);
		dialog.close();
	};
	saveRedraw.addEventListener("click", async () => {
		if (saveRedraw.disabled) return;
		busy = true;
		aiStatus = "正在保存重绘…";
		update();
		try {
			await saveImage(resultBlob);
		} catch (error) {
			aiStatus = error.message || "保存失败。";
		} finally {
			busy = false;
			update();
		}
	});
	saveCrop.addEventListener("click", async () => {
		if (saveCrop.disabled) return;
		busy = true;
		cropStatus = "正在保存裁切…";
		update();
		try {
			const output = document.createElement("canvas");
			const sx = original.naturalWidth / canvas.width, sy = original.naturalHeight / canvas.height;
			const left = Math.round(area.x * sx), top = Math.round(area.y * sy);
			output.width = Math.max(1, Math.round((area.x + area.width) * sx) - left);
			output.height = Math.max(1, Math.round((area.y + area.height) * sy) - top);
			output.getContext("2d").drawImage(original, left, top, output.width, output.height, 0, 0, output.width, output.height);
			const blob = await new Promise(resolve => output.toBlob(resolve, "image/webp", 0.94));
			if (!blob) throw new Error("这张图无法裁切，请重试。");
			await saveImage(blob);
		} catch (error) {
			cropStatus = error.message || "保存裁切失败。";
		} finally {
			busy = false;
			update();
		}
	});

	dialog.showModal();
	loadOptions().then(({ models, shops }) => {
		if (!dialog.open) return;
		form.elements.model.replaceChildren(...models.map(model => new Option(model, model)));
		if (models.includes("gpt-image-2.6-sunburst")) form.elements.model.value = "gpt-image-2.6-sunburst";
		form.elements.shop.replaceChildren(...shops.map(shop => new Option(shop.label, shop.id)));
		find("[data-shop-field]").hidden = shops.length === 1;
		if (!ready && original.complete && !original.naturalWidth) return;
		aiStatus = !models.length || !shops.length ? "需要配置图像模型和临时图片店铺。" : "";
		update();
	}).catch(() => {
		aiStatus = "无法读取绘图配置。";
		update();
	});
}
