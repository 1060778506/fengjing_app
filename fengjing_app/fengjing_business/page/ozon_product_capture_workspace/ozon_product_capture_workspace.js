frappe.pages.ozon_product_capture_workspace.on_page_load = wrapper => {
	const page = frappe.ui.make_app_page({ parent: wrapper, title: "Ozon 商品采集工作台", single_column: true });
	wrapper.ozonProductCapture = new OzonProductCaptureWorkspace(page);
};
frappe.pages.ozon_product_capture_workspace.on_page_show = wrapper => wrapper.ozonProductCapture?.loadList();

class OzonProductCaptureWorkspace {
	constructor(page) {
		this.api = "fengjing_app.fengjing_business.doctype.ozon_product_capture.ozon_product_capture.";
		this.redrawApi = this.api.replace(/ozon_product_capture\.$/, "ozon_image_redraw.");
		this.root = $("<div class='ozon-capture'></div>").appendTo(page.main);
		this.page = 1;
		this.listRequest = 0;
		this.detailRequest = 0;
		this.selected = "";
		this.skuDrafts = new Map();
		this.root.html(`
			<aside class="ozon-capture-list">
				<input type="search" data-search class="form-control" placeholder="搜索标题或来源商品编号" aria-label="搜索采集记录">
				<div data-records></div>
				<nav data-pages aria-label="采集记录分页"></nav>
			</aside>
			<section data-detail class="ozon-capture-detail" aria-label="商品详情">
				<p class="text-muted">请选择一条采集记录。</p>
			</section>`);
		this.root.on("input", "[data-search]", () => {
			clearTimeout(this.searchTimer);
			this.searchTimer = setTimeout(() => { this.page = 1; void this.loadList(); }, 250);
		});
		this.root.on("click", "[data-page]", event => {
			this.page = Number(event.currentTarget.dataset.page);
			void this.loadList();
		});
		this.root.on("click", "[data-capture]", event => {
			const name = event.currentTarget.dataset.capture;
			if (name !== this.selected) void this.loadRecord(name);
		});
		this.root.on("keydown", "[data-product-title]", event => {
			if (event.key !== "Enter" || event.originalEvent?.isComposing) return;
			event.preventDefault();
			event.currentTarget.blur();
		});
		this.root.on("input", "[data-product-title]", () => { this.dirty = true; });
		this.root.on("change", "[data-product-title]", event => this.queueTitleSave(event.currentTarget));
		this.root.on("click", "[data-remove]", () => this.confirmDelete());
		this.root.on("click", "[data-remove-image]", event => void this.removeImage(event.currentTarget));
		this.root.on("click", "[data-image-editor]", event => void this.openImageEditor(event.currentTarget));
		this.root.on("click", "[data-open-json]", event => this.openRawJson(event.currentTarget));
		this.root.on("input", "[data-sku-form] input, [data-sku-form] textarea", event => this.updateSkuDraft(event.currentTarget));
		this.root.on("change", "[data-sku-form] select[data-template-key]", event => this.updateSkuDraft(event.currentTarget));
		this.root.on("change", "[data-add-template-option]", event => this.addTemplateOption(event.currentTarget));
		this.root.on("submit", "[data-sku-form]", event => {
			event.preventDefault();
			void this.flushSkuEdits();
		});
		this.root.on("click", "[data-download-filled-template]", event => void this.downloadFilledTemplate(event.currentTarget));
		this.root.on("click", "[data-select-template]", () => {
			if (!this.working) this.root.find("[data-template-file]")[0].click();
		});
		this.root.on("change", "[data-template-file]", event => {
			const input = event.currentTarget;
			const file = input.files[0];
			input.value = "";
			if (file) void this.uploadSkuTemplate(file);
		});
		this.root.on("click", "[data-product-ai]", event => this.openProductAi(event.currentTarget));
		page.set_secondary_action("刷新", () => {
			void this.loadList();
			if (this.selected && !this.dirty && !this.skuDrafts.size && !this.working) void this.loadRecord(this.selected);
		}, "refresh");
		frappe.realtime.on("fengjing_ozon_product_capture", ({ name }) => {
			if (!this.root[0].isConnected) return;
			void this.loadList();
			if (name === this.selected && !this.dirty && !this.skuDrafts.size && !this.working &&
				!this.openingPictureEditor && !this.root.find(".ozon-picture-editor[open]").length) void this.loadRecord(name);
		});
	}

	esc(value) { return frappe.utils.escape_html(String(value ?? "")); }

	async loadList() {
		const request = ++this.listRequest;
		try {
			const result = await frappe.xcall(this.api + "list_ozon_captures", {
				page: this.page, search: this.root.find("[data-search]").val(),
			}, "GET");
			if (request !== this.listRequest) return;
			this.root.find("[data-records]").html(result.rows.map(row => `
				<button type="button" class="ozon-capture-row" data-capture="${this.esc(row.name)}"
					aria-pressed="${this.selected === row.name}">
					<span class="ozon-capture-thumb">${row.thumbnail
						? `<img src="${this.esc(row.thumbnail)}" alt="" loading="lazy">`
						: '<span aria-hidden="true">无图</span>'}</span>
					<span class="ozon-capture-row-info">
						<strong>${this.esc(row.product_title || row.source_title)}</strong>
						<small>${this.esc(row.source_site)} · ${row.upload_complete ? "上传完成" : "上传未完成"}</small>
					</span>
				</button>`).join("") || '<p class="text-muted">没有符合条件的采集记录。</p>');
			this.root.find("[data-pages]").html(`
				${result.page > 1 ? `<button type="button" class="btn btn-default btn-xs" data-page="${result.page - 1}">上一页</button>` : ""}
				${result.more ? `<button type="button" class="btn btn-default btn-xs" data-page="${result.page + 1}">下一页</button>` : ""}`);
			if (!this.selected && !this.working && result.rows.length) void this.loadRecord(result.rows[0].name);
		} catch {
			if (request === this.listRequest) this.root.find("[data-records]").text("读取采集列表失败，请刷新。");
		}
	}

	async loadRecord(name, discard = false) {
		await this.titleSave;
		await this.skuSave;
		if (this.working) return;
		if (name !== this.selected && !discard && this.skuDrafts.size) await this.flushSkuEdits();
		if ((this.dirty || this.skuDrafts.size) && name !== this.selected && !discard) {
			frappe.confirm("放弃尚未保存的草稿修改？", () => void this.loadRecord(name, true));
			return;
		}
		const request = ++this.detailRequest;
		if (name !== this.selected) this.skuDrafts.clear();
		this.selected = name;
		this.dirty = false;
		this.data = null;
		this.root.find("[data-capture]").each((_, item) =>
			item.setAttribute("aria-pressed", String(item.dataset.capture === name)));
		const detail = this.root.find("[data-detail]").text("正在读取商品…");
		try {
			const data = await frappe.xcall(this.api + "get_ozon_capture", { name }, "GET");
			if (request !== this.detailRequest) return;
			this.data = data;
			this.renderRecord();
		} catch {
			if (request === this.detailRequest) {
				this.selected = "";
				this.root.find("[data-capture]").attr("aria-pressed", "false");
				detail.text("读取采集记录失败，请重新选择。");
			}
		}
	}

	gallery(files = [], group = "") {
		const editable = this.data.can_edit && (group === "main" || group === "detail");
		return files.map(file => `
			<figure class="ozon-capture-image-card">
				${this.imagePreview(file, editable ? group : "")}
				${editable ? `<button type="button" class="btn btn-default btn-xs" data-remove-image="${group}"
					data-image-slot="${file.slot}">移除</button>` : ""}
			</figure>`).join("") || '<span class="text-muted">暂无图片</span>';
	}

	imagePreview(file, group = "", className = "ozon-capture-image") {
		const image = `<img src="${this.esc(file.url)}" alt="" loading="lazy">`;
		return group ? `<button type="button" class="${className}" data-image-editor="${this.esc(group)}" data-image-slot="${file.slot}"
			aria-label="编辑图片">${image}</button>` :
			`<a class="${className}" href="${this.esc(file.url)}" target="_blank" rel="noopener noreferrer" aria-label="打开原图">${image}</a>`;
	}

	renderRecord() {
		const { record, images, can_edit, can_delete, template } = this.data;
		const skuScroll = this.root.find("[data-sku-scroll]").scrollLeft();
		const title = this.dirty ? this.root.find("[data-product-title]").val() : record.product_title;
		this.root.find("[data-detail]").html(`
			<article class="ozon-capture-card">
				<header class="ozon-capture-heading">
					<div class="ozon-capture-actions">
						${can_delete ? '<button type="button" class="btn btn-default btn-sm" data-remove>移除草稿</button>' : ""}
						${can_edit ? `<button type="button" class="btn btn-default btn-sm" data-select-template>Ozon 模板</button>
							<input type="file" accept=".xlsx" data-template-file hidden>` : ""}
						${template ? `<small class="ozon-capture-template-name text-muted" title="${this.esc(template.filename)}">
							${this.esc(template.category || template.filename)}</small>` : ""}
						${template?.file_url ? `<a class="btn btn-default btn-sm" data-download-template href="${this.esc(template.file_url)}"
							download="${this.esc(template.filename)}">下载原始模板</a>
							<button type="button" class="btn btn-default btn-sm" data-download-filled-template>下载 Ozon 模板</button>` : ""}
						<button type="button" class="btn btn-default btn-sm ozon-capture-ai-action" data-product-ai>商品 AI</button>
					</div>
				</header>
				<div class="ozon-capture-product">
					<div class="ozon-capture-title-field">
						<button type="button" class="ozon-capture-title-label" data-open-json title="查看插件原始 JSON">商品标题</button>
						<input class="form-control" data-product-title aria-label="商品标题" maxlength="140"
							value="${this.esc(title)}" ${can_edit ? "" : "readonly"}>
					</div>
					<section class="ozon-capture-section" data-gallery="main"><h4>主图</h4><div class="ozon-capture-images">${this.gallery(images.main, "main")}</div></section>
					<section class="ozon-capture-section" data-gallery="detail"><h4>详情图</h4><div class="ozon-capture-images">${this.gallery(images.detail, "detail")}</div></section>
					<section class="ozon-capture-section" data-gallery="review"><h4>评论图</h4><div class="ozon-capture-images">${this.gallery(images.review)}</div></section>
				</div>
				<section class="ozon-capture-section ozon-capture-variants">
					<h4>SKU 明细</h4>
					<div data-sku-table></div>
				</section>
				<p class="text-muted" role="status" data-save-status></p>
			</article>`);
		this.renderSkuEditor(skuScroll);
	}

	openDialog(button, title, content) {
		const dialog = $(`
			<dialog class="ozon-capture-dialog" aria-label="${title}">
				<h3>${title}</h3>
				${content}
			</dialog>`).appendTo(this.root)[0];
		dialog.querySelector("[data-close-dialog]").addEventListener("click", () => dialog.close());
		dialog.addEventListener("close", () => {
			dialog.remove();
			if (button.isConnected) button.focus({ preventScroll: true });
		}, { once: true });
		dialog.showModal();
		return dialog;
	}

	openRawJson(button) {
		if (!this.data) return;
		const dialog = this.openDialog(button, "插件原始 JSON", `
			<pre class="ozon-capture-raw"></pre>
			<footer><button type="button" class="btn btn-default btn-sm" data-close-dialog>关闭</button></footer>`);
		const raw = this.data.raw_json || "";
		let content = raw;
		try { content = JSON.stringify(JSON.parse(raw), null, 2); } catch { /* Preserve unformatted source text. */ }
		dialog.querySelector("pre").textContent = content;
	}

	openProductAi(button) {
		if (!this.data) return;
		const { record, images, skus } = this.data;
		this.openDialog(button, "商品 AI", `
				<div class="ozon-capture-ai-input">
					<h4>${this.esc(this.root.find("[data-product-title]").val().trim() || record.source_title)}</h4>
					<div class="ozon-capture-images">${this.gallery(images.main)}</div>
					<small class="text-muted">${skus.length} 个 SKU · ${images.detail?.length || 0} 张详情图</small>
				</div>
				<footer>
					<small class="text-muted">Ozon 商品生成规则待设置</small>
					<button type="button" class="btn btn-default btn-sm" data-close-dialog>关闭</button>
				</footer>`);
	}

	renderSkuEditor(scroll = this.root.find("[data-sku-scroll]").scrollLeft()) {
		const container = this.root.find("[data-sku-table]");
		const { can_edit, images, skus, template, record } = this.data;
		if (!skus.length) return container.html('<p class="text-muted">暂无 SKU</p>');
		const fields = template?.fields || [];
		const { cells, widths, bands } = this.skuFieldLayout(fields);
		const rows = skus.map((sku, index) => {
			const photo = images[sku.group]?.[0];
			const draft = this.skuDrafts.get(sku.group);
			const sourcePrice = sku.source_price || "—";
			return `<form class="ozon-capture-sku-card" data-sku-form="${this.esc(sku.group)}" aria-label="SKU ${index + 1}">
				<div class="ozon-capture-sku-summary">
					${photo ? this.imagePreview(photo, can_edit ? sku.group : "", "ozon-capture-sku-photo") : '<span class="ozon-capture-sku-photo">无图</span>'}
					<span class="ozon-capture-sku-source-price"><small class="text-muted">原始价格</small><strong>${this.esc(sourcePrice)}</strong></span>
					<span class="ozon-capture-sku-name">${this.esc(sku.name || `SKU ${index + 1}`)}</span>
					<small class="text-muted" role="status" data-save-status></small>
				</div>
				${fields.length ? `<div class="ozon-capture-sku-fields">
					${bands.map(({ zone, column, span }) => `<div class="ozon-capture-sku-zone" data-sku-zone-background="${zone}" aria-hidden="true"
						style="grid-column:${column} / span ${span}"></div>`).join("")}
					${cells.map((cell, fieldIndex) => this.templateField(cell,
						draft?.get(cell.field.key) ?? sku.template_values?.[cell.field.key] ??
							(cell.field.key === "name" ? (record.product_title || record.source_title) : undefined),
						sku.group, fieldIndex, can_edit)).join("")}
				</div>` : '<p class="text-muted">上传 Ozon 模板后可填写商品字段。</p>'}
			</form>`;
		}).join("");
		container.html(`<div class="ozon-capture-sku-scroll" data-sku-scroll tabindex="0" role="region" aria-label="SKU 明细">
			<div class="ozon-capture-sku-cards" style="--ozon-sku-columns:${widths.map(width => width + "px").join(" ")}">${rows}</div>
		</div>`);
		container.find("[data-sku-scroll]").scrollLeft(scroll || 0);
	}

	skuFieldLayout(fields) {
		const reserved = new Set();
		const pick = specs => specs.flatMap(([key, label]) => {
			const field = fields.find(item => !reserved.has(item.key) && item.key === key) ||
				fields.find(item => !reserved.has(item.key) && item.label.startsWith(label));
			if (!field) return [];
			reserved.add(field.key);
			return [field];
		});
		const left = [
			pick([["offer_id", "货号"], ["price", "最高价格"], ["old_price", "划线价"], ["desc_type", "类型"]]),
			pick([["width", "包装宽度"], ["height", "包装高度"], ["depth", "包装长度"], ["weight", "毛重"]]),
			pick([["attr_9048", "型号名称"], ["attr_10096", "商品颜色"], ["attr_4383", "商品重量"]]),
		];
		const right = [
			pick([["review_promo", "加速评价收集"], ["attr_85", "品牌"], ["attr_11650", "原厂包装数量"], ["attr_4389", "原产国"]]),
			pick([["barcode", "条形码"], ["attr_23536", "需要标记代码"], ["attr_22390", "组合成类似的产品"]]),
			pick([["attr_4191", "简介"], ["attr_11254", "JSON"]]),
		];
		const remaining = fields.filter(field => !reserved.has(field.key));
		const middleColumns = Math.ceil(remaining.length / 3);
		const middle = [0, 1, 2].map(row => remaining.slice(row * middleColumns, (row + 1) * middleColumns));
		const cells = [], widths = [], bands = [];
		for (const [zone, rows] of [["left", left], ["middle", middle], ["right", right]]) {
			const count = Math.max(...rows.map(row => row.length));
			if (!count) continue;
			const start = widths.length;
			widths.push(...Array(count).fill(152));
			if (zone !== "middle") bands.push({ zone, column: start + 1, span: count });
			rows.forEach((row, rowIndex) => {
				let offset = 0;
				row.forEach((field, index) => {
					const column = start + offset;
					const span = zone === "right" && rowIndex === 2 ? Math.floor((count - offset) / (row.length - index)) : 1;
					const labelWidth = Array.from(field.label).reduce((width, char) => width + (/[^\x00-\x7f]/.test(char) ? 15 : 8), 22);
					const optionWidth = field.multiple && field.options?.length ? 210 : 0;
					const requiredWidth = Math.max(labelWidth, optionWidth, field.kind === "multiline" ? 240 : 0);
					const currentWidth = widths.slice(column, column + span).reduce((total, width) => total + width, 0);
					widths[column] += Math.max(0, requiredWidth - currentWidth);
					cells.push({ field, zone, row: rowIndex + 1, column: column + 1, span });
					offset += span;
				});
			});
		}
		return { cells, widths, bands };
	}

	templateField({ field, zone, row, column, span }, saved, group, index, editable) {
		const id = `ozon-template-${group}-${index}`;
		const value = saved ?? field.default_value ?? "";
		const choices = field.options || [];
		const options = choices.map(option =>
			`<option value="${this.esc(option)}"${!field.multiple && value === option ? " selected" : ""}>${this.esc(option)}</option>`).join("");
		const attrs = `id="${id}" class="form-control" data-template-key="${this.esc(field.key)}"`;
		const readonly = editable ? "" : "readonly";
		const expanded = field.kind === "multiline";
		const number = field.kind === "integer" || field.kind === "number";
		let input;
		if (choices.length && !field.multiple) {
			const previous = value && !choices.includes(value) ? `<option value="${this.esc(value)}" selected>${this.esc(value)}</option>` : "";
			input = `<select ${attrs} ${editable ? "" : "disabled"}><option value="">请选择</option>${previous}${options}</select>`;
		} else if (expanded) {
			input = `<textarea ${attrs} ${readonly} maxlength="32767" rows="2">${this.esc(value)}</textarea>`;
		} else {
			input = `<input ${attrs} ${readonly} value="${this.esc(value)}"
				${number ? `type="number" step="${field.kind === "integer" ? 1 : "any"}"` : 'maxlength="32767"'}>`;
		}
		const addOption = editable && field.multiple && choices.length
			? `<select class="form-control" data-add-template-option="${id}" aria-label="添加${this.esc(field.label)}"><option value="">添加选项</option>${options}</select>`
			: "";
		return `<div class="ozon-capture-template-field" data-sku-field-zone="${zone}" style="grid-row:${row};grid-column:${column} / span ${span}">
			<label for="${id}" title="${this.esc(field.hint)}">${this.esc(field.label)}
				${field.required ? '<span class="text-danger" title="必填">*</span>' : ""}</label>
			<div class="ozon-capture-template-input${addOption ? " has-options" : ""}">${input}${addOption}</div>
		</div>`;
	}

	updateSkuDraft(input) {
		const group = input.form?.dataset.skuForm;
		const key = input.dataset.templateKey;
		if (!group || !key) return;
		if (!this.skuDrafts.has(group)) this.skuDrafts.set(group, new Map());
		this.skuDrafts.get(group).set(key, input.value);
		this.scheduleSkuSave();
	}

	addTemplateOption(select) {
		const input = document.getElementById(select.dataset.addTemplateOption);
		if (!input || !select.value) return;
		const values = input.value.split(/[;；]/).map(value => value.trim()).filter(Boolean);
		if (!values.includes(select.value)) {
			values.push(select.value);
			input.value = values.join("; ");
			this.updateSkuDraft(input);
		}
		select.value = "";
	}

	scheduleSkuSave() {
		clearTimeout(this.skuSaveTimer);
		this.skuSaveTimer = setTimeout(() => void this.flushSkuEdits(), 500);
	}

	async flushSkuEdits() {
		clearTimeout(this.skuSaveTimer);
		await this.titleSave;
		while (this.skuSave) if (!await this.skuSave) return false;
		if (!this.skuDrafts.size) return true;
		if (this.working || !this.data?.can_edit) {
			if (this.data?.can_edit) this.scheduleSkuSave();
			return false;
		}
		const current = this.data;
		const updates = Object.fromEntries([...this.skuDrafts].map(([group, changes]) => [group, Object.fromEntries(changes)]));
		this.working = true;
		this.skuSave = this.persistSkuEdits(current, updates).finally(() => {
			this.working = false;
			this.skuSave = null;
		});
		const saved = await this.skuSave;
		if (saved && this.skuDrafts.size) this.scheduleSkuSave();
		return saved;
	}

	async persistSkuEdits(current, updates) {
		const { record, skus } = current;
		try {
			const result = await frappe.xcall(this.api + "save_ozon_template_values", {
				name: record.name, modified: record.modified, updates: JSON.stringify(updates),
			});
			record.modified = result.modified;
			for (const sku of skus) {
				const changes = updates[sku.group];
				if (!changes) continue;
				Object.assign(sku.template_values ||= {}, changes);
				const draft = this.skuDrafts.get(sku.group);
				for (const [key, value] of Object.entries(changes)) {
					if (draft?.get(key) === value) draft.delete(key);
				}
				if (!draft?.size) this.skuDrafts.delete(sku.group);
				this.root.find(`[data-sku-form="${sku.group}"] [data-save-status]`).text(draft?.size ? "" : "已保存");
			}
			return true;
		} catch (error) {
			for (const group of Object.keys(updates)) {
				this.root.find(`[data-sku-form="${group}"] [data-save-status]`)
					.text(this.errorText(error, "自动保存失败，请重试。"));
			}
			return false;
		}
	}

	async downloadFilledTemplate(button) {
		const current = this.data;
		if (!current?.template?.file_url || button.disabled) return;
		button.disabled = true;
		const status = this.root.find("[data-detail] > article > [data-save-status]").empty();
		try {
			do {
				if (!await this.flushSkuEdits()) throw new Error("SKU 字段尚未保存，请重试下载。");
			} while (this.data === current && this.skuDrafts.size);
			if (this.data !== current) return;
			const query = new URLSearchParams({ name: current.record.name });
			const response = await fetch("/api/method/" + this.api + "download_filled_ozon_template?" + query);
			if (!response.ok || !response.headers.get("content-type")?.includes("spreadsheetml.sheet")) {
				const body = await response.json().catch(() => ({}));
				const messages = JSON.parse(body._server_messages || "[]");
				throw new Error(JSON.parse(messages.at(-1) || "{}").message || "下载 Ozon 模板失败。");
			}
			const url = URL.createObjectURL(await response.blob());
			const link = Object.assign(document.createElement("a"), {
				href: url, download: current.template.filename.replace(/\.xlsx$/i, "") + "_已填写.xlsx",
			});
			document.body.append(link);
			link.click();
			link.remove();
			setTimeout(() => URL.revokeObjectURL(url), 1000);
		} catch (error) {
			status.text(this.errorText(error, "下载 Ozon 模板失败。"));
		} finally {
			button.disabled = false;
		}
	}

	async uploadSkuTemplate(file) {
		const current = this.data;
		await this.titleSave;
		await this.skuSave;
		if (this.working || !current?.can_edit || this.data !== current) return;
		while (this.skuDrafts.size) {
			if (!await this.flushSkuEdits() || this.data !== current) return;
		}
		const { record } = current;
		const status = this.root.find("[data-detail] > article > [data-save-status]").text("正在读取 Ozon 模板…");
		const button = this.root.find("[data-select-template]").prop("disabled", true);
		const skuInputs = this.root.find("[data-sku-table] :input:enabled").prop("disabled", true);
		const payload = new FormData();
		payload.set("name", record.name);
		payload.set("modified", record.modified);
		payload.set("template", file);
		this.working = true;
		try {
			const response = await fetch("/api/method/" + this.api + "upload_ozon_sku_template", {
				method: "POST", headers: { "X-Frappe-CSRF-Token": frappe.csrf_token }, body: payload,
			});
			const data = await response.json().catch(() => ({}));
			if (!response.ok || !data.message?.template) {
				const messages = JSON.parse(data._server_messages || "[]");
				throw new Error(JSON.parse(messages.at(-1) || "{}").message || "读取 Ozon 模板失败。");
			}
			record.modified = data.message.modified;
			current.template = data.message.template;
			this.renderRecord();
			this.root.find("[data-detail] > article > [data-save-status]").text(`已加载 ${current.template.fields.length} 个模板字段。`);
		} catch (error) {
			status.text(this.errorText(error, "读取 Ozon 模板失败。"));
		} finally {
			this.working = false;
			button.prop("disabled", false);
			skuInputs.prop("disabled", false);
		}
	}

	async openImageEditor(button) {
		const current = this.data;
		const group = button.dataset.imageEditor;
		const slot = Number(button.dataset.imageSlot);
		const image = current?.images[group]?.find(row => row.slot === slot);
		if (!image || !current.can_edit || this.openingPictureEditor || this.root.find(".ozon-picture-editor[open]").length) return;
		this.openingPictureEditor = true;
		try {
			await this.titleSave;
			await this.skuSave;
			if (this.working || this.data !== current || !button.isConnected) return;
			const { openOzonImageEditor } = await import("/assets/fengjing_app/js/ozon_capture_image_editor.js?v=2");
			if (this.working || this.data !== current || !button.isConnected) return;
			const details = () => ({ name: current.record.name, modified: current.record.modified, group, slot, source: image.name });
			openOzonImageEditor({
				root: this.root[0], image,
				detailImages: current.images.detail || [],
				canCropDetails: Boolean(current.record.upload_complete),
				loadOptions: () => frappe.xcall(this.redrawApi + "ozon_redraw_options", {}, "GET"),
				redraw: values => this.redrawImage({ ...details(), ...values }),
				save: blob => this.saveEditedImage(current, details(), blob),
				saveDetails: (sources, files) => this.saveDetailCrop(current, sources, files),
				onClose: () => this.root.find(`[data-image-editor="${group}"][data-image-slot="${slot}"]`)[0]?.focus({ preventScroll: true }),
			});
		} catch (error) {
			frappe.msgprint(this.errorText(error, "图片编辑器加载失败，请刷新后重试。"));
		} finally {
			this.openingPictureEditor = false;
		}
	}

	async redrawImage(values) {
		const { task } = await frappe.xcall(this.redrawApi + "start_ozon_redraw", values);
		if (!task) throw new Error("无法启动重绘。");
		const endpoint = "/api/method/" + this.redrawApi;
		const query = "?" + new URLSearchParams({ task });
		const deadline = Date.now() + 1160000;
		while (Date.now() < deadline) {
			await new Promise(resolve => setTimeout(resolve, 2000));
			const poll = await fetch(endpoint + "ozon_redraw_status" + query, {
				cache: "no-store", signal: AbortSignal.timeout(15000),
			}).catch(() => null);
			if (poll?.status === 401 || poll?.status === 403) throw new Error("重绘任务已过期或无权查看。");
			if (!poll?.ok) continue;
			const { message } = await poll.json();
			if (message?.status === "failed") throw new Error([message.error, message.warning].filter(Boolean).join(" ") || "重绘失败。");
			if (message?.status !== "ready") continue;
			if (message.warning) frappe.show_alert({ message: message.warning, indicator: "orange" });
			const result = await fetch(endpoint + "ozon_redraw_result" + query, { cache: "no-store", signal: AbortSignal.timeout(30000) });
			if (result.ok && result.headers.get("content-type")?.startsWith("image/")) return result.blob();
			throw new Error("无法读取重绘结果。");
		}
		throw new Error("等待重绘结果超时。");
	}

	async saveEditedImage(current, details, blob) {
		const payload = new FormData();
		for (const [key, value] of Object.entries(details)) payload.set(key, value);
		payload.set("image", blob, "edited.webp");
		return this.savePictureChanges(current, "save_ozon_edited_image", payload, result => {
			const { group, slot } = details;
			current.images[group] = current.images[group].map(row => row.slot === slot ? result.image : row);
		});
	}

	async saveDetailCrop(current, sources, files) {
		const payload = new FormData();
		payload.set("name", current.record.name);
		payload.set("modified", current.record.modified);
		payload.set("sources", JSON.stringify(sources));
		for (const [index, file] of files.entries()) payload.append("images", file, `detail-${index + 1}.png`);
		return this.savePictureChanges(current, "save_ozon_detail_crop", payload, result => {
			current.images.detail = result.images;
		});
	}

	async savePictureChanges(current, method, payload, apply) {
		if (this.working || this.data !== current || !current.can_edit) throw new Error("商品已切换或正在处理，请重试。");
		this.working = true;
		try {
			const response = await fetch("/api/method/" + this.api + method, {
				method: "POST", headers: { "X-Frappe-CSRF-Token": frappe.csrf_token }, body: payload,
			});
			const result = await response.json().catch(() => ({}));
			if (!response.ok || !result.message?.modified) {
				const messages = JSON.parse(result._server_messages || "[]");
				throw new Error(JSON.parse(messages.at(-1) || "{}").message || "保存图片失败，请重试。");
			}
			apply(result.message);
			current.record.modified = result.message.modified;
			this.renderRecord();
			void this.loadList();
		} finally {
			this.working = false;
		}
	}

	errorText(error, fallback) {
		return typeof error === "string" && error ? error : error?.message || fallback;
	}

	queueTitleSave(input) {
		if (!this.data?.can_edit) return;
		const title = input.value.trim();
		this.titleSave = Promise.resolve(this.titleSave).then(() => this.skuSave).then(() => this.saveTitle(input, title));
	}

	async saveTitle(input, title) {
		if (!input.isConnected || this.working || !this.data?.can_edit) return;
		if (title === (this.data.record.product_title || "")) {
			this.dirty = input.value.trim() !== title;
			return;
		}
		const { name, modified } = this.data.record;
		this.working = true;
		const status = this.root.find("[data-detail] > article > [data-save-status]").empty();
		try {
			const saved = await frappe.xcall(this.api + "save_ozon_capture_details", { name, modified, title });
			Object.assign(this.data.record, saved);
			this.dirty = input.value.trim() !== title;
			for (const sku of this.data.skus) {
				if (sku.template_values?.name === undefined && !this.skuDrafts.get(sku.group)?.has("name")) {
					this.root.find(`[data-sku-form="${sku.group}"] [data-template-key="name"]`).val(title || this.data.record.source_title);
				}
			}
			void this.loadList();
		} catch (error) {
			status.text(this.errorText(error, "商品标题保存失败，请刷新后重试。"));
		} finally {
			this.working = false;
		}
	}

	async removeImage(button) {
		const current = this.data;
		const group = button.dataset.removeImage;
		const slot = Number(button.dataset.imageSlot);
		await this.titleSave;
		await this.skuSave;
		if (this.working || !current?.can_edit || this.data !== current) return;
		const { record, images } = current;
		this.working = button.disabled = true;
		const status = this.root.find("[data-detail] > article > [data-save-status]").empty();
		try {
			const result = await frappe.xcall(this.api + "remove_ozon_capture_image", {
				name: record.name, modified: record.modified, group, slot,
			});
			record.modified = result.modified;
			images[group] = images[group].filter(file => file.slot !== slot);
			this.root.find(`[data-gallery="${group}"] .ozon-capture-images`).html(this.gallery(images[group], group));
			if (group === "main" || images.main?.length === 0) void this.loadList();
		} catch (error) {
			status.text(this.errorText(error, "移除图片失败，请刷新后重试。"));
		} finally {
			this.working = button.disabled = false;
		}
	}

	async confirmDelete() {
		await this.titleSave;
		await this.skuSave;
		if (this.working || !this.data?.can_delete) return;
		const { name, modified } = this.data.record;
		frappe.confirm("移除这条 Ozon 草稿及其已上传的图片？", async () => {
			if (this.working || this.selected !== name) return;
			this.working = true;
			try {
				await frappe.xcall(this.api + "delete_ozon_capture", { name, modified });
				this.selected = "";
				this.data = null;
				this.dirty = false;
				this.skuDrafts.clear();
				this.root.find("[data-detail]").html('<p class="text-muted">请选择一条采集记录。</p>');
				void this.loadList();
			} catch {
				this.root.find("[data-save-status]").text("移除失败，请检查提示并刷新记录。");
			} finally {
				this.working = false;
			}
		});
	}
}
