const MAX_PRODUCT_SKUS = 100;

frappe.pages.product_capture_workspace.on_page_load = (wrapper) => {
	const page = frappe.ui.make_app_page({ parent: wrapper, title: "商品采集工作台", single_column: true });
	wrapper.productCapture = new ProductCaptureWorkspace(page);
};

frappe.pages.product_capture_workspace.on_page_show = (wrapper) => wrapper.productCapture?.refresh();

class ProductCaptureWorkspace {
	constructor(page) {
		const base = "fengjing_app.fengjing_business.doctype.fengjing_product_capture.";
		this.api = base + "fengjing_product_capture.";
		this.shopifyApi = base + "shopify_push.";
		this.pushApi = base + "shopify_push.queue_push";
		this.root = $('<div class="pcap"></div>').appendTo(page.main);
		this.page = 1;
		this.listRequest = 0;
		this.detailRequest = 0;
		this.selected = "";
		this.imageGroups = {};
		this.drafts = new Map();
		this.activeDraft = null;
		this.draftSequence = 0;
		this.categoryPages = new Map();
		this.collectionChoices = new Map();
		this.aiImageUploads = new WeakMap();
		this.countryNames = new Intl.DisplayNames(["zh-CN"], { type: "region" });
		this.root[0].addEventListener("load", event => this.showImageSize(event.target), true);
		this.root.html(`
			<div class="pcap-header">
				<button type="button" class="btn btn-primary btn-sm" data-save-product disabled>保存商品</button>
				<button type="button" class="btn btn-default btn-sm" data-ai-prompt>AI提示词</button>
				<select class="form-control" data-ai-model aria-label="AI 模型"><option value="">选择 AI 模型</option></select>
				<button type="button" class="btn btn-default btn-sm" data-ai-prepare disabled>AI填写&amp;保存</button>
			</div>
			<div class="pcap-grid">
				<aside class="pcap-list">
					<select class="form-control pcap-store" data-store aria-label="Shopify 店铺"><option value="">选择 Shopify 店铺</option></select>
					<input data-search type="search" aria-label="搜索商品" class="form-control pcap-search" placeholder="标题、类目或商品编号">
					<form data-batch-create class="pcap-batch">
						${this.imagePicker("batch", true)}
						<input type="number" name="quantity" aria-label="新建数量" class="form-control" value="1" min="1" max="100" step="1" required>
						<button type="submit" class="btn btn-default btn-sm">新建商品</button>
					</form>
					<div data-list></div><div data-pages class="pcap-actions"></div>
				</aside>
				<div class="pcap-right">
					<div data-draft-list class="pcap-drafts"></div>
					<section data-detail class="pcap-detail"><div class="pcap-empty">请选择一款商品。</div></section>
				</div>
			</div>`);
		this.root.on("submit", "[data-batch-create]", (event) => {
			event.preventDefault();
			this.createDrafts(Number(event.currentTarget.elements.quantity.value));
		});
		this.root.on("click", "[data-save-product]", () => this.currentForm()?.requestSubmit());
		this.root.on("click", "[data-ai-prompt]", (event) => this.editAiPrompt(event.currentTarget));
		this.root.on("click", "[data-ai-prepare]", () => this.prepareAiImages());
		this.root.on("click", "[data-preview-prompts]", (event) => this.previewAiPrompts(event.currentTarget));
		this.root.on("click", "[data-discard-draft]", event => this.discardDraft(Number(event.currentTarget.dataset.discardDraft)));
		this.root.on("pointerdown focusin", "[data-product-draft], [data-detail]", (event) => {
			if (!this.working) this.activateEditor($(event.currentTarget));
		});
		this.root.on("input", "[data-search]", () => {
			clearTimeout(this.timer);
			this.timer = setTimeout(() => { this.page = 1; this.loadList(); }, 250);
		});
		this.root.on("click", "[data-page]", (event) => {
			this.page = Number(event.currentTarget.dataset.page);
			this.loadList();
		});
		this.root.on("click", "[data-record]", (event) => {
			if (this.working) return;
			const name = event.currentTarget.dataset.record;
			const scrollToRecord = () => this.root.find("[data-detail]")[0].scrollIntoView({ block: "nearest" });
			if (name === this.selected) {
				this.activateEditor(this.root.find("[data-detail]"));
				scrollToRecord();
				return;
			}
			const open = async () => {
				await this.loadRecord(name);
				if (this.selected === name && this.activeDraft === null) scrollToRecord();
			};
			if (this.selected && this.dirty) return frappe.confirm("放弃尚未保存的编辑？", open);
			open();
		});
		this.root.on("input change", "[data-publish]", () => { this.dirty = true; });
		this.root.on("input change", "[data-manual] input:not([type]), [data-manual] input[type=number], [data-manual] textarea", (event) => {
			event.currentTarget.closest("[data-initial-sku]")?.removeAttribute("data-initial-sku");
			this.markDirty(this.editorFor(event.currentTarget));
		});
		this.root.on("click", "[data-category]", (event) => this.chooseCategory(event.currentTarget));
		this.root.on("click", "[data-add-sku]", (event) => this.addSku(this.editorFor(event.currentTarget)));
		this.root.on("click", "[data-remove-sku]", (event) => {
			const editor = this.editorFor(event.currentTarget);
			const images = this.imagesFor(editor);
			const row = event.currentTarget.closest("[data-sku-row]");
			const group = "sku_" + row.dataset.skuRow;
			for (const image of images[group]) if (image.file) URL.revokeObjectURL(image.file_url);
			delete images[group];
			row.remove();
			this.markDirty(editor);
		});
		this.root.on("change", "[data-upload]", (event) => this.addImages(event.currentTarget));
		this.root.on("click", "[data-pick-images]", (event) => {
			event.currentTarget.parentElement.querySelector("input").click();
		});
		this.root.on("dragenter dragover", "[data-drop-images]", (event) => {
			const transfer = event.originalEvent.dataTransfer;
			if (!Array.from(transfer.types).includes("Files")) return;
			event.preventDefault();
			transfer.dropEffect = this.working ? "none" : "copy";
			if (!this.working) event.currentTarget.classList.add("is-dragging");
		});
		this.root.on("dragleave drop", "[data-drop-images]", (event) => {
			const target = event.currentTarget;
			if (event.type === "dragleave" && target.contains(event.relatedTarget)) return;
			target.classList.remove("is-dragging");
			if (event.type === "drop") {
				event.preventDefault();
				this.addImageFiles(target.dataset.dropImages, Array.from(event.originalEvent.dataTransfer.files), this.editorFor(target));
			}
		});
		this.root.on("click", "[data-remove-image]", (event) => {
			const { group, removeImage } = event.currentTarget.dataset;
			const editor = this.editorFor(event.currentTarget);
			const [image] = this.imagesFor(editor)[group].splice(Number(removeImage), 1);
			if (image.file) URL.revokeObjectURL(image.file_url);
			this.markDirty(editor);
			this.renderImages(group, editor);
		});
		this.root.on("click", "[data-image-to-sku]", (event) => {
			const button = event.currentTarget;
			this.useMainImageForSku(this.editorFor(button), Number(button.dataset.imageToSku));
		});
		this.root.on("change", "[data-store]", () => {
			this.renderStoreLink();
			this.loadCollections();
		});
		this.root.on("change", "[data-collection]", ({ currentTarget: select }) => {
			const fields = select.form.elements;
			fields.collection_id.value = select.value;
			fields.collection_store.value = select.value ? this.root.find("[data-store]").val() : "";
			fields.collection_title.value = select.value ? select.selectedOptions[0].text : "";
			this.markDirty(this.editorFor(select));
		});
		this.root.on("click", "[data-push]", () => this.push());
		this.root.on("submit", "form[data-editor]", (event) => {
			event.preventDefault();
			this.save(event.currentTarget);
		});
		this.root.on("submit", "form[data-manual]", (event) => {
			event.preventDefault();
			this.saveManual(event.currentTarget);
		});
		page.set_secondary_action("刷新", () => {
			if (this.working) return;
			if (this.selected && this.dirty) return frappe.confirm("放弃尚未保存的编辑并刷新？", () => this.refresh(true));
			this.refresh(true);
		}, "refresh");
	}

	esc(value) { return frappe.utils.escape_html(String(value ?? "")); }

	async editAiPrompt(button) {
		const dialog = $(`
			<dialog class="pcap-prompt-dialog" aria-label="AI提示词">
				<form>
					<h3>AI提示词</h3>
					<fieldset disabled>
						<label>商品数量<textarea name="product_quantity" class="form-control" maxlength="12000"></textarea></label>
						<label>SKU明细<textarea name="sku_details" class="form-control" maxlength="12000"></textarea></label>
					</fieldset>
					<p role="status">正在读取提示词…</p>
					<div class="pcap-prompt-actions">
						<button type="button" class="btn btn-default" data-close-prompt>关闭</button>
						<button type="submit" class="btn btn-primary" disabled>保存</button>
					</div>
				</form>
			</dialog>`).appendTo(this.root)[0];
		const form = dialog.querySelector("form");
		const fields = form.querySelector("fieldset");
		const status = form.querySelector('[role="status"]');
		const save = form.querySelector('[type="submit"]');
		form.querySelector("[data-close-prompt]").addEventListener("click", () => dialog.close());
		dialog.addEventListener("close", () => {
			dialog.remove();
			if (button.isConnected) button.focus();
		}, { once: true });
		form.addEventListener("submit", async (event) => {
			event.preventDefault();
			if (save.disabled) return;
			const args = Object.fromEntries(new FormData(form));
			fields.disabled = save.disabled = true;
			status.textContent = "正在保存…";
			try {
				await frappe.call({ method: this.api + "save_ai_prompt", args });
				if (dialog.open) dialog.close();
				frappe.show_alert({ message: "已保存 AI提示词", indicator: "green" });
			} catch {
				fields.disabled = save.disabled = false;
				status.textContent = "保存失败，请重试。";
			}
		});
		dialog.showModal();
		try {
			const { message } = await frappe.call({ method: this.api + "get_ai_prompt", type: "GET", args: { sections: 1 } });
			if (!dialog.open) return;
			form.elements.product_quantity.value = message?.product_quantity || "";
			form.elements.sku_details.value = message?.sku_details || "";
			fields.disabled = save.disabled = false;
			status.textContent = "";
			form.elements.product_quantity.focus();
		} catch {
			status.textContent = "读取失败，请关闭后重试。";
		}
	}

	selectedAiImages(editor) {
		const images = this.imagesFor(editor).main || [];
		return images.slice(0, images.length >= 3 ? 3 : 1);
	}

	preparedAiImages(editor) {
		const upload = this.aiImageUploads.get(editor[0]);
		if (!upload || upload.store !== this.root.find("[data-store]").val()) return null;
		const images = this.selectedAiImages(editor);
		return images.length === upload.sources.length && images.every((image, index) => image === upload.sources[index])
			? upload : null;
	}

	async prepareAiImages() {
		if (this.working) return;
		const form = this.currentForm();
		const store = this.root.find("[data-store]").val();
		if (!form?.matches("[data-manual]") || !store) return;
		const editor = this.editorFor(form);
		const images = this.selectedAiImages(editor);
		if (!images.length) return;
		const draft = this.drafts.get(Number(editor.data("productDraft")));
		const payload = new FormData();
		payload.set("store", store);
		if (draft) payload.set("draft_token", draft.token);
		else payload.set("document", this.data.record.name);
		payload.set("sources", JSON.stringify(images.map(image => image.name || null)));
		for (const image of images) if (image.file) payload.append("images", image.file);

		const status = editor.find("[data-ai-upload-status]");
		this.working = true;
		this.updateButtons();
		const fields = form.querySelector("fieldset");
		fields.disabled = true;
		status.text(`正在上传 ${images.length} 张缩图到 Shopify…`);
		try {
			const reply = await fetch("/api/method/" + this.shopifyApi + "prepare_ai_images", {
				method: "POST", headers: { "X-Frappe-CSRF-Token": frappe.csrf_token }, body: payload,
			});
			const { message, _server_messages } = await reply.json();
			if (!reply.ok || message?.files?.length !== images.length ||
				!message.files.every(file => /^https:\/\//.test(file.url))) {
				const messages = JSON.parse(_server_messages || "[]").map(entry => JSON.parse(entry).message);
				throw new Error(messages.join("\n") || "Shopify 没有返回完整的主图链接，请重试。");
			}
			this.aiImageUploads.set(editor[0], { ...message, store, sources: images });
			frappe.show_alert({ message: `已上传 ${images.length} 张 Shopify 临时图片`, indicator: "green" });
		} catch (error) {
			status.text("上传失败。");
			frappe.msgprint({ title: "Shopify 临时图片上传失败", message: this.esc(error.message) });
		} finally {
			this.working = false;
			fields.disabled = false;
			this.updateButtons();
		}
	}

	async previewAiPrompts(button) {
		const editor = this.editorFor(button);
		const upload = this.preparedAiImages(editor);
		if (!upload) return;
		const dialog = $(`
			<dialog class="pcap-prompt-dialog" aria-label="提示词预览">
				<h3>提示词预览</h3>
				<div class="pcap-prompt-columns">
					<label>商品资料<textarea class="form-control" readonly data-product-prompt></textarea></label>
					<label>SKU明细<textarea class="form-control" readonly data-sku-prompt></textarea></label>
				</div>
				<p role="status">正在拼接提示词…</p>
				<div class="pcap-prompt-actions"><button type="button" class="btn btn-default">关闭</button></div>
			</dialog>`).appendTo(this.root)[0];
		dialog.querySelector("button").addEventListener("click", () => dialog.close());
		dialog.addEventListener("close", () => {
			dialog.remove();
			if (button.isConnected) button.focus();
		}, { once: true });
		dialog.showModal();
		const status = dialog.querySelector('[role="status"]');
		try {
			const form = editor.find("[data-manual]")[0];
			const { natural_language, category, category_id } = form.elements;
			const cachedCollections = this.collectionChoices.get(upload.store)?.rows;
			const [{ message: prompts }, { message: categories }, { message: collections }] = await Promise.all([
				frappe.call({ method: this.api + "get_ai_prompt", type: "GET", args: { sections: 1 } }),
				frappe.call({ method: this.shopifyApi + "search_categories", type: "POST" }),
				cachedCollections ? { message: cachedCollections } :
					frappe.call({ method: this.shopifyApi + "list_collections", type: "GET", args: { store: upload.store } }),
			]);
			if (!dialog.open) return;
			const product = {
				natural_language: natural_language.value.trim() || null,
				image_urls: upload.files.map(file => file.url),
				selected_category: category_id.value ? { id: category_id.value, name: category.value } : null,
				categories: categories.rows.map(({ id, fullName }) => ({ id, name: fullName })),
				collections: collections.filter(row => !row.automatic).map(({ id, title }) => ({ id, title })),
			};
			const groups = this.imagesFor(editor);
			const skuRows = [...form.querySelectorAll("[data-sku-row]")].map(row => {
				const image = groups[`sku_${row.dataset.skuRow}`]?.[0];
				const index = upload.sources.findIndex(source => image && (
					image.file ? source.file === image.file : source.name === image.name
				));
				return { sku: row.querySelector("code").textContent, image_url: upload.files[index]?.url || null };
			});
			dialog.querySelector("[data-product-prompt]").value =
				[prompts.product_quantity, "商品输入", JSON.stringify(product, null, 2)].filter(Boolean).join("\n\n");
			dialog.querySelector("[data-sku-prompt]").value =
				[prompts.sku_details, "SKU 输入", JSON.stringify({ skus: skuRows }, null, 2)].filter(Boolean).join("\n\n");
			status.textContent = "";
		} catch {
			status.textContent = "读取提示词或 Shopify 资料失败，请关闭后重试。";
		}
	}

	currentForm() {
		const editor = this.drafts.get(this.activeDraft)?.editor || this.root.find("[data-detail]");
		return editor[0].querySelector("form");
	}

	editorFor(element) { return $(element).closest("[data-product-draft], [data-detail]"); }

	imagesFor(editor) { return this.drafts.get(Number(editor.data("productDraft")))?.images || this.imageGroups; }

	markDirty(editor) {
		const draft = this.drafts.get(Number(editor.data("productDraft")));
		if (draft) draft.dirty = true;
		else this.dirty = true;
	}

	async loadOptions() {
		try {
			const { message } = await frappe.call({ method: this.api + "workbench_options", type: "GET" });
			for (const [selector, entries, text, label] of [
				["[data-store]", message.stores.filter(store => store.available), row => row.alias || row.domain, "选择 Shopify 店铺"],
				["[data-ai-model]", message.models, row => row.model + " · " + row.provider, "选择 AI 模型"],
			]) {
				const select = this.root.find(selector)[0];
				const selected = select.value;
				select.replaceChildren(new Option(label, ""), ...entries.map(row => new Option(text(row), row.id)));
				select.value = entries.some(row => row.id === selected) ? selected : "";
				if (selector === "[data-store]" && !select.value && entries.length === 1) select.value = entries[0].id;
				if (selector === "[data-ai-model]" && !select.value) {
					const gemini = entries.find(row => /^gemini[- ]4(?:$|[. -])/i.test(row.model));
					if (gemini) select.value = gemini.id;
				}
			}
			this.renderStoreLink();
			this.loadCollections();
		} catch {
			this.root.find("[data-store] option:first").text("Shopify 店铺读取失败");
			this.root.find("[data-ai-model] option:first").text("AI 模型读取失败");
		}
	}

	async loadCollections() {
		const store = this.root.find("[data-store]").val();
		this.renderCollectionChoices();
		if (!store || this.collectionChoices.has(store)) return;
		const entry = {};
		this.collectionChoices.set(store, entry);
		try {
			const { message } = await frappe.call({
				method: this.shopifyApi + "list_collections", type: "GET", args: { store },
			});
			entry.rows = message;
		} catch {
			entry.failed = true;
		}
		if (this.collectionChoices.get(store) === entry) this.renderCollectionChoices();
	}

	renderCollectionChoices(container = this.root) {
		const store = this.root.find("[data-store]").val();
		const entry = this.collectionChoices.get(store);
		container.find("[data-collection]").each((_, select) => {
			const fields = select.form.elements;
			const selected = fields.collection_store.value === store ? fields.collection_id.value : "";
			const rows = entry?.rows || [];
			const label = !store ? "请先选择店铺" : entry?.failed ? "产品系列读取失败" :
				entry?.rows ? "选择产品系列" : "读取产品系列…";
			const options = [new Option(label, ""), ...rows.map(row => {
				const option = new Option(row.automatic ? row.title + "（自动归类）" : row.title, row.id);
				option.disabled = row.automatic;
				return option;
			})];
			if (selected && !rows.some(row => row.id === selected)) {
				options.push(new Option(fields.collection_title.value || selected, selected));
			}
			select.replaceChildren(...options);
			select.value = selected;
			select.disabled = !entry?.rows;
		});
	}

	refresh(force = false) {
		if (force) this.collectionChoices.clear();
		this.loadOptions();
		this.loadList();
		if (this.selected && (force || !this.dirty) && !this.working) this.loadRecord(this.selected);
	}

	async loadList() {
		const request = ++this.listRequest;
		try {
			const { message } = await frappe.call({
				method: this.api + "list_captures", type: "GET",
				args: { search: this.root.find("[data-search]").val(), page: this.page },
			});
			if (request !== this.listRequest) return;
			this.root.find("[data-list]").html(message.rows.map(row => `
				<button type="button" class="pcap-row" data-record="${this.esc(row.name)}" aria-pressed="${row.name === this.selected}">
					<strong>${this.esc(row.source_title_zh || row.source_title)}</strong>
					<small>${row.platform === "manual" ? this.esc(row.product_category || "手工商品")
						: [row.platform, row.market, row.source_product_id].map(value => this.esc(value)).join(" · ")}</small>
				</button>`
			).join(""));
			this.root.find("[data-pages]").html(message.page > 1 || message.more ? `
				<button type="button" class="btn btn-default btn-sm" data-page="${message.page - 1}" ${message.page <= 1 ? "disabled" : ""}>上一页</button>
				<button type="button" class="btn btn-default btn-sm" data-page="${message.page + 1}" ${!message.more ? "disabled" : ""}>下一页</button>` : "");
		} catch {
			if (request === this.listRequest) this.root.find("[data-list]").text("读取失败，请刷新重试。");
		}
	}

	async loadRecord(name, keepSelection = false) {
		if (keepSelection && name !== this.selected) return;
		const request = ++this.detailRequest;
		if (!keepSelection) {
			clearTimeout(this.poll);
			this.resetImages();
			this.root.find("[data-detail]").prop("hidden", false);
			this.root.find("[data-detail]").html('<div class="pcap-empty">正在读取商品…</div>');
			this.activateEditor(this.root.find("[data-detail]"));
		}
		this.selected = name;
		this.root.find("[data-record]").each((_, el) => el.setAttribute("aria-pressed", String(el.dataset.record === name)));
		try {
			const { message } = await frappe.call({ method: this.api + "get_capture", type: "GET", args: { name } });
			if (request !== this.detailRequest) return;
			if (keepSelection) this.patchStatus(message);
			else {
				this.data = message;
				this.dirty = false;
				this.renderRecord();
			}
			this.scheduleStatus();
		} catch {
			if (request === this.detailRequest && !keepSelection) {
				this.data = null;
				this.root.find("[data-detail]").html('<div class="pcap-empty">商品读取失败，请刷新重试。</div>');
			}
		}
	}

	renderRecord() {
		const { record, images } = this.data;
		if (record.platform === "manual") return this.renderManual();
		const source = record.source_url && /^https?:\/\//i.test(record.source_url)
			? `<a href="${this.esc(record.source_url)}" target="_blank" rel="noopener noreferrer">打开原商品 ↗</a>` : "";
		const sourcePrice = record.source_currency ? ` · ${this.esc(record.source_currency)} ${this.esc(record.source_price)}` : "";
		this.root.find("[data-detail]").html(`
			<header class="pcap-detail-head"><div><h3>${this.esc(record.source_title)}</h3>
			<small>${this.esc(record.platform)} · ${this.esc(record.market)} · ${this.esc(record.source_product_id)}${sourcePrice}</small></div>
			<a href="/app/fengjing-product-capture/${encodeURIComponent(record.name)}">原始记录 ↗</a></header>
			<div class="pcap-body">
				<section><h4>采集图片 <small>${images.length} 张</small></h4>
					<div class="pcap-images">${images.map((image, index) => `
						<figure><a href="${this.esc(image.file_url)}" target="_blank" rel="noopener noreferrer">
								<img src="${this.esc(image.file_url)}" alt="采集图片 ${index + 1}" loading="lazy" data-preview></a>
							<figcaption data-dimensions></figcaption>
							<label><input type="checkbox" data-image value="${this.esc(image.name)}" ${index < 20 ? "checked" : ""}> 推送</label></figure>
					`).join("") || '<div class="pcap-empty">这款商品暂无已上传图片。</div>'}</div>${source}
				</section>
				<form data-editor>
					<h4>Shopify 商品资料</h4>
					<label>发布标题<input class="form-control" name="title" data-publish required maxlength="140" value="${this.esc(record.publish_title)}"></label>
					<label>发布描述<textarea class="form-control" name="description" data-publish rows="5">${this.esc(record.publish_description)}</textarea></label>
					<div class="pcap-fields">
						<label>SKU<input class="form-control" name="sku" data-publish maxlength="140" value="${this.esc(record.publish_sku)}"></label>
						<label>售价（店铺币种）<input class="form-control" name="price" type="number" data-publish min="0" step="0.0001" value="${this.esc(record.publish_price)}"></label>
					</div>
					<div class="pcap-actions">
						<button type="button" class="btn btn-primary btn-sm" data-push>推送到 Shopify</button>
					</div>
					<div class="pcap-status" role="status" data-status></div>
					<div data-shopify-link></div>
				</form>
			</div>`);
		this.root.find("[data-preview]").each((_, image) => this.showImageSize(image));
		this.patchStatus(this.data);
	}

	createDrafts(count, files = []) {
		if (this.working) return;
		if (!Number.isInteger(count) || count < 1 || count > 100) return frappe.msgprint("一次可以新建 1 至 100 份商品草稿。");
		const first = this.draftSequence + 1;
		for (let index = 0; index < count; index++) {
			const file = files[index];
			const id = ++this.draftSequence;
			const editor = $("<section>", { class: "pcap-detail", "data-product-draft": id }).appendTo(this.root.find("[data-draft-list]"));
			const images = {
				main: file ? [{ file, file_url: URL.createObjectURL(file) }] : [],
				detail: [],
			};
			this.drafts.set(id, { editor, images, token: crypto.randomUUID().replaceAll("-", ""), dirty: Boolean(file) });
			this.renderManual({ image_groups: images }, editor);
			if (file) this.useMainImageForSku(editor, 0, false);
		}
		if (!this.selected) this.root.find("[data-detail]").prop("hidden", true);
		const editor = this.drafts.get(first).editor;
		this.activateEditor(editor);
		editor.find("[name=title]").trigger("focus");
	}

	activateEditor(editor) {
		this.activeDraft = Number(editor.data("productDraft")) || null;
		this.root.find("[data-product-draft], [data-detail]").removeClass("is-active");
		editor.addClass("is-active");
		this.updateButtons();
	}

	discardDraft(id) {
		const draft = this.drafts.get(id);
		if (this.working || !draft) return;
		const drop = () => this.removeDraft(id);
		if (draft.dirty) frappe.confirm("移除这份尚未保存的草稿？", drop);
		else drop();
	}

	removeDraft(id) {
		const draft = this.drafts.get(id);
		if (!draft) return;
		const next = draft.editor.next().add(draft.editor.prev()).first();
		this.releaseImages(draft.images);
		draft.editor.remove();
		this.drafts.delete(id);
		const loadedEditor = this.root.find("[data-detail]");
		if (!this.drafts.size) loadedEditor.prop("hidden", false);
		if (this.activeDraft === id) this.activateEditor(next.length ? next : loadedEditor);
	}

	releaseImages(groups) {
		for (const images of Object.values(groups)) {
			for (const image of images) if (image.file) URL.revokeObjectURL(image.file_url);
		}
	}

	resetImages() {
		this.releaseImages(this.imageGroups);
		this.imageGroups = {};
	}

	renderManual(data = this.data, editor = this.root.find("[data-detail]")) {
		const { record = {}, image_groups: groups = {}, sku_rows: skuRows } = data;
		const id = Number(editor.data("productDraft"));
		if (!id) this.imageGroups = { main: groups.main || [], detail: groups.detail || [] };
		const imageSection = (group, label) => `
			<section class="pcap-manual-images">
				<div class="pcap-media-head">
					<h4>${label}</h4>
					${this.imagePicker(group, true)}
				</div>
				<div class="pcap-images" data-image-group="${group}"></div>
			</section>`;
		editor.html(`
			<header class="pcap-detail-head">
				<div class="pcap-actions">
					${id ? `<button type="button" class="btn btn-default btn-sm" data-discard-draft="${id}">移除草稿</button>`
						: `<h3>${this.esc(record.source_title)}</h3>`}
					<button type="button" class="btn btn-default btn-sm" data-preview-prompts disabled>提示词</button>
				</div>
				<span role="status" class="pcap-ai-upload-status" data-ai-upload-status></span>
			</header>
			<form class="pcap-manual" data-manual>
				<fieldset>
					<div class="pcap-editor-columns">
						<section class="pcap-product-info" aria-label="商品信息">
							<div class="pcap-column-header"><h4>商品属性</h4></div>
							${imageSection("main", "主图")}
							<div class="pcap-product-fields">
								<label class="pcap-title-en">英文标题<input class="form-control" name="title" required maxlength="140" value="${this.esc(record.source_title)}"></label>
								<label class="pcap-title-zh">中文标题<input class="form-control" name="title_zh" maxlength="140" value="${this.esc(record.source_title_zh)}"></label>
								<label class="pcap-collection-en">英文产品系列<select data-collection class="form-control"></select>
									<input type="hidden" name="collection_id" value="${this.esc(record.shopify_collection_id)}">
									<input type="hidden" name="collection_store" value="${this.esc(record.shopify_collection_store)}">
									<input type="hidden" name="collection_title" value="${this.esc(record.shopify_collection_title)}">
								</label>
								<label class="pcap-collection-zh">中文产品系列<input class="form-control" name="collection_title_zh" maxlength="140" value="${this.esc(record.collection_title_zh)}"></label>
								<div class="pcap-category-field">
									<span>类目</span>
									<button type="button" class="form-control pcap-category-button" data-category title="${this.esc(record.product_category)}">
										<span data-category-label>${this.esc(record.shopify_category_id ? record.product_category : "选择 Shopify 类目")}</span>
										<span aria-hidden="true">›</span>
									</button>
									<input type="hidden" name="category" value="${this.esc(record.product_category)}">
									<input type="hidden" name="category_id" value="${this.esc(record.shopify_category_id)}">
									${record.product_category && !record.shopify_category_id ? `<small data-old-category>原类目 ${this.esc(record.product_category)}，请选择对应的 Shopify 类目。</small>` : ""}
								</div>
								<label class="pcap-description-en">英文描述<textarea class="form-control" name="description_en" maxlength="50000" rows="3">${this.esc(record.description_en)}</textarea></label>
								<label class="pcap-description-zh">中文描述<textarea class="form-control" name="description_zh" maxlength="50000" rows="3">${this.esc(record.description_zh)}</textarea></label>
								<label class="pcap-natural-language">自然语言<textarea class="form-control" name="natural_language" maxlength="50000" rows="3">${this.esc(record.natural_language)}</textarea></label>
							</div>
							${imageSection("detail", "详情图")}
						</section>
						<section class="pcap-skus">
							<div class="pcap-column-header"><h4>SKU 明细</h4><button type="button" class="btn btn-default btn-sm" data-add-sku>添加 SKU</button></div>
							<div data-sku-list></div>
						</section>
					</div>
					${record.name ? `<details class="pcap-shopify">
						<summary>Shopify 推送</summary>
						<div class="pcap-actions">
							<button type="button" class="btn btn-default btn-sm" data-push>推送到 Shopify</button>
						</div>
						<div class="pcap-status" role="status" data-status></div><div data-shopify-link></div>
					</details>` : ""}
				</fieldset>
			</form>`);
		this.renderCollectionChoices(editor);
		for (const group of Object.keys(this.imagesFor(editor))) this.renderImages(group, editor);
		const fallback = { sku: record.publish_sku, price: record.publish_price };
		for (const row of skuRows ?? [fallback]) {
			const sku = this.addSku(editor, row, groups[`sku_${row.id}`], false);
			if ((id && !skuRows) || row.initial_sku) sku.dataset.initialSku = "";
		}
		if (record.name) this.patchStatus(this.data);
	}

	imagePicker(group, multiple = false) {
		const batch = group === "batch";
		return `<div class="pcap-drop" data-drop-images="${group}">
			<button type="button" class="btn btn-default btn-sm" data-pick-images="${group}">${batch ? "拖拽" : "选择图片"}</button>
			${batch ? "" : "<span>或拖拽图片到这里</span>"}
			<input type="file" data-upload="${group}" accept="image/jpeg,image/png,image/webp,image/gif" ${multiple ? "multiple" : ""} hidden>
		</div>`;
	}

	addSku(editor, row = {}, images = [], markDirty = true) {
		if (this.working && markDirty) return;
		const list = editor.find("[data-sku-list]");
		if (markDirty && list.children().length >= MAX_PRODUCT_SKUS) {
			frappe.msgprint(`一个商品最多可以添加 ${MAX_PRODUCT_SKUS} 个 SKU。`);
			return;
		}
		const key = row.id || crypto.randomUUID().replaceAll("-", "");
		const sku = row.sku || "FJ-" + key.slice(0, 20).toUpperCase();
		const country = this.countryNames.of(row.country || "CN");
		const quantity = row.quantity === "" ? 3 : row.quantity ?? 3;
		const price = row.price && Number(row.price) !== 0 ? row.price : "0.00";
		const group = "sku_" + key;
		this.imagesFor(editor)[group] = [...images];
		const number = (label, name, step = "any", value = row[name]) => `<label>${label}<input class="form-control" type="number" min="0"
			step="${step}" data-sku-field="${name}" value="${this.esc(value)}"></label>`;
		const skuCard = $(`
			<section class="pcap-sku" data-sku-row="${key}">
				<div class="pcap-sku-meta">
					<button type="button" class="btn btn-default btn-xs" data-remove-sku>移除</button>
					<span>编号 <code>${this.esc(sku)}</code></span>
					<span>原产国 ${this.esc(country)}</span>
					<span>库存 ${this.esc(quantity)} 件</span>
				</div>
				<div class="pcap-sku-fields">
					<label>英文SKU名称<input class="form-control" data-sku-field="name" maxlength="140" value="${this.esc(row.name)}"></label>
					<label>中文SKU名称<input class="form-control" data-sku-field="name_zh" maxlength="140" value="${this.esc(row.name_zh)}"></label>
					${number("售价", "price", "0.0001", price)}
					${number("长度（cm）", "length")}
					${number("宽度（cm）", "width")}
					${number("高度（cm）", "height")}
					${number("重量（kg）", "weight")}
				</div>
				<div class="pcap-sku-image">
					<div class="pcap-images" data-image-group="${group}"></div>
					${this.imagePicker(group)}
				</div>
			</section>`).appendTo(list)[0];
		this.renderImages(group, editor);
		if (markDirty) {
			this.markDirty(editor);
			skuCard.querySelector("[data-sku-field]").focus();
		}
		return skuCard;
	}

	chooseCategory(button) {
		if (this.working) return;
		const dialog = new frappe.ui.Dialog({
			title: "选择 Shopify 类目", size: "large",
			fields: [{ fieldname: "categories", fieldtype: "HTML" }],
		});
		const picker = dialog.fields_dict.categories.$wrapper.html(`
			<div class="pcap-category-picker">
				<input type="search" class="form-control" data-category-search placeholder="搜索中文或英文类目" aria-label="搜索 Shopify 类目">
				<nav data-category-path aria-label="类目路径"></nav>
				<div data-category-results aria-live="polite"></div>
			</div>`);
		const search = picker.find("[data-category-search]");
		const results = picker.find("[data-category-results]");
		const path = picker.find("[data-category-path]");
		let trail = [];
		let rows = [];
		let nextCursor;
		let request = 0;
		let timer;
		let retryCursor;
		const choose = (row) => {
			if (!button.isConnected) return dialog.hide();
			const label = row.fullName.length <= 140 ? row.fullName : row.name;
			button.form.elements.category.value = label;
			button.form.elements.category_id.value = row.id;
			button.title = row.fullName;
			button.querySelector("[data-category-label]").textContent = row.fullName;
			button.parentElement.querySelector("[data-old-category]")?.remove();
			this.markDirty(this.editorFor(button));
			dialog.hide();
		};
		const load = async (cursor = null) => {
			const version = ++request;
			retryCursor = cursor;
			const query = search.val().trim();
			path.html(query ? "" : [
				'<button type="button" class="btn btn-link btn-sm" data-path-index="-1">全部类目</button>',
				...trail.map((row, index) => `<span aria-hidden="true">›</span>
					<button type="button" class="btn btn-link btn-sm" data-path-index="${index}">${this.esc(row.name)}</button>`),
			].join(""));
			if (!cursor) results.text("正在读取本地类目…");
			picker.find("[data-category-more], [data-category-retry]").prop("disabled", true);
			try {
				const args = { search: query, parent: query ? "" : trail.at(-1)?.id, cursor };
				const cacheKey = JSON.stringify(args);
				let page = this.categoryPages.get(cacheKey);
				if (!page) {
					page = await frappe.xcall(this.shopifyApi + "search_categories", args);
					this.categoryPages.set(cacheKey, page);
				}
				if (version !== request) return;
				rows = cursor ? [...rows, ...page.rows] : page.rows;
				nextCursor = page.next_cursor;
				results.html(`
					${!query && trail.length ? '<button type="button" class="btn btn-default btn-sm pcap-category-select" data-category-current>选择当前类目</button>' : ""}
					${rows.map((row, index) => `<button type="button" class="pcap-category-row" data-category-index="${index}">
						<span>${this.esc(query ? row.fullName : row.name)}</span><span aria-hidden="true">${row.isLeaf ? "" : "›"}</span>
					</button>`).join("") || '<div class="pcap-category-message">没有找到类目。</div>'}
					${nextCursor ? '<button type="button" class="btn btn-default btn-sm pcap-category-select" data-category-more>加载更多</button>' : ""}`);
			} catch {
				if (version !== request) return;
				if (!cursor) results.text("Shopify 类目读取失败。");
				results.find("[data-category-more], [data-category-retry]").remove();
				results.append('<button type="button" class="btn btn-default btn-sm pcap-category-select" data-category-retry>重试读取</button>');
			}
		};
		picker.on("input", "[data-category-search]", () => {
			clearTimeout(timer);
			++request;
			results.text("正在搜索类目…");
			timer = setTimeout(() => load(), 180);
		});
		picker.on("click", "[data-category-index]", (event) => {
			const row = rows[Number(event.currentTarget.dataset.categoryIndex)];
			if (row.isLeaf) return choose(row);
			trail = search.val().trim() ? [row] : [...trail, row];
			search.val("");
			load();
		});
		picker.on("click", "[data-path-index]", (event) => {
			trail = trail.slice(0, Number(event.currentTarget.dataset.pathIndex) + 1);
			load();
		});
		picker.on("click", "[data-category-current]", () => choose(trail.at(-1)));
		picker.on("click", "[data-category-more]", () => load(nextCursor));
		picker.on("click", "[data-category-retry]", () => load(retryCursor));
		dialog.$wrapper.on("hidden.bs.modal", () => {
			clearTimeout(timer);
			++request;
			dialog.$wrapper.remove();
			if (button.isConnected) button.focus();
		});
		dialog.show();
		load();
	}

	showImageSize(image) {
		if (!image.matches?.("[data-preview]") || !image.naturalWidth) return;
		image.closest("figure").querySelector("[data-dimensions]").textContent =
			`${image.naturalWidth} × ${image.naturalHeight} px`;
	}

	renderImages(group, editor) {
		const label = { main: "主图", detail: "详情图" }[group] || "SKU 图片";
		const grid = editor.find(`[data-image-group="${group}"]`).html(this.imagesFor(editor)[group].map((image, index) => `
			<figure>
				<a href="${this.esc(image.file_url)}" target="_blank" rel="noopener noreferrer"><img src="${this.esc(image.file_url)}"
					alt="${label} ${index + 1}" loading="lazy" data-preview></a>
				<figcaption data-dimensions></figcaption>
				<div class="pcap-image-actions">
					${image.name && group === "main" ? `<label><input type="checkbox" data-image value="${this.esc(image.name)}" checked> 推送</label>` : ""}
					<button type="button" class="btn btn-default btn-xs" data-group="${group}" data-remove-image="${index}">移除</button>
					${group === "main" ? `<button type="button" class="btn btn-default btn-xs" data-image-to-sku="${index}" aria-label="将主图 ${index + 1} 用作 SKU 图片">SKU</button>` : ""}
				</div>
			</figure>`).join(""));
		grid.find("[data-preview]").each((_, image) => this.showImageSize(image));
		if (group === "main") this.updateButtons();
	}

	useMainImageForSku(editor, index, interactive = true) {
		if (this.working) return;
		const groups = this.imagesFor(editor);
		const image = groups.main?.[index];
		if (!image) return;
		const sku = editor.find("[data-initial-sku]")[0] || this.addSku(editor, {}, [], interactive);
		if (!sku) return;
		const group = "sku_" + sku.dataset.skuRow;
		groups[group] = [image.file ? { file: image.file, file_url: URL.createObjectURL(image.file) } : image];
		sku.removeAttribute("data-initial-sku");
		this.markDirty(editor);
		this.renderImages(group, editor);
	}

	addImages(input) {
		const files = Array.from(input.files);
		input.value = "";
		this.addImageFiles(input.dataset.upload, files, this.editorFor(input));
	}

	addImageFiles(group, files, editor) {
		if (this.working) return;
		if (!files.length) return;
		if (files.some(file => !/\.(jpe?g|png|webp|gif)$/i.test(file.name) && !/^image\/(jpeg|png|webp|gif)$/.test(file.type))) {
			return frappe.msgprint("图片支持 JPG、PNG、WebP 和 GIF。");
		}
		if (group === "batch") return this.createDrafts(files.length, files);
		const groups = this.imagesFor(editor);
		if (!groups[group]) return;
		if (group === "main") {
			const currentSkuCount = editor.find("[data-sku-row]").length;
			const available = MAX_PRODUCT_SKUS - currentSkuCount + editor.find("[data-initial-sku]").length;
			if (files.length > available) return frappe.msgprint(`一个商品最多可以添加 ${MAX_PRODUCT_SKUS} 个 SKU。`);
		}
		const replace = group.startsWith("sku_");
		if (replace && files.length !== 1) return frappe.msgprint("每个 SKU 可以上传一张图片。");
		const pending = new Set(files);
		for (const [name, images] of Object.entries(groups)) {
			if (replace && name === group) continue;
			for (const image of images) if (image.file) pending.add(image.file);
		}
		if (pending.size > 20) return frappe.msgprint("每次最多上传 20 张图片。");
		if (replace) {
			for (const image of groups[group]) if (image.file) URL.revokeObjectURL(image.file_url);
			groups[group] = [];
			editor.find(`[data-sku-row="${group.slice(4)}"]`).removeAttr("data-initial-sku");
		}
		const startIndex = groups[group].length;
		groups[group].push(...files.map(file => ({ file, file_url: URL.createObjectURL(file) })));
		if (group === "main") {
			for (let index = startIndex; index < groups.main.length; index++) this.useMainImageForSku(editor, index, false);
		}
		this.markDirty(editor);
		this.renderImages(group, editor);
	}

	async saveManual(form) {
		if (this.working) return;
		const editor = this.editorFor(form);
		const draftId = Number(editor.data("productDraft"));
		const product = Object.fromEntries(new FormData(form));
		const record = draftId ? null : this.data?.record;
		if (record) Object.assign(product, { name: record.name, modified: record.modified });
		const payload = new FormData();
		product.sku_rows = [...form.querySelectorAll("[data-sku-row]")].map(element => ({
			id: element.dataset.skuRow,
			initial_sku: element.hasAttribute("data-initial-sku"),
			...Object.fromEntries([...element.querySelectorAll("[data-sku-field]")].map(field => [field.dataset.skuField, field.value.trim()])),
		}));
		const skuGroups = new Set(product.sku_rows.map(row => "sku_" + row.id));
		const uploadIndices = new Map();
		product.image_upload_groups = {};
		for (const [group, images] of Object.entries(this.imagesFor(editor))) {
			if (group.startsWith("sku_") && !skuGroups.has(group)) continue;
			product[`${group}_images`] = images.filter(image => image.name).map(image => image.name);
			for (const image of images) {
				if (!image.file) continue;
				if (!uploadIndices.has(image.file)) {
					uploadIndices.set(image.file, uploadIndices.size);
					payload.append("images", image.file);
				}
				(product.image_upload_groups[group] ??= []).push(uploadIndices.get(image.file));
			}
		}
		payload.set("product", JSON.stringify(product));
		this.working = true;
		this.updateButtons();
		const fields = form.querySelector("fieldset");
		fields.disabled = true;
		try {
			const response = await fetch("/api/method/" + this.api + "save_manual_product", {
				method: "POST", headers: { "X-Frappe-CSRF-Token": frappe.csrf_token }, body: payload,
			});
			const data = await response.json().catch(() => ({}));
			if (!response.ok || !data.message?.name) {
				const messages = JSON.parse(data._server_messages || "[]").map(message => JSON.parse(message).message);
				throw new Error(messages.join("\n") || "请检查必填信息和上传的图片。");
			}
			if (draftId) this.removeDraft(draftId);
			if (!draftId || (!this.drafts.size && !this.selected)) await this.loadRecord(data.message.name);
			this.loadList();
			frappe.show_alert({ message: "已保存商品", indicator: "green" });
		} catch (error) {
			frappe.msgprint({ title: "商品保存失败", message: this.esc(error.message) });
		} finally {
			this.working = false;
			fields.disabled = false;
			this.updateButtons();
		}
	}

	patchStatus(message) {
		this.data.record.push_status = message.record.push_status;
		this.data.record.push_message = message.record.push_message;
		this.data.shopify = message.shopify;
		this.root.find("[data-status]").text([message.record.push_status, message.record.push_message].filter(Boolean).join(" · "));
		this.renderStoreLink();
		this.updateButtons();
	}

	renderStoreLink() {
		const store = this.root.find("[data-store]").val();
		const linked = this.data?.shopify?.[store];
		this.root.find("[data-shopify-link]").html(linked?.admin_url && /^https:\/\/[a-z0-9-]+\.myshopify\.com\//i.test(linked.admin_url)
			? `<a href="${this.esc(linked.admin_url)}" target="_blank" rel="noopener noreferrer">打开 Shopify 商品 ↗</a>` : "");
		this.updateButtons();
	}

	updateButtons() {
		const busy = ["排队中", "推送中"].includes(this.data?.record.push_status);
		const store = this.root.find("[data-store]").val();
		const form = this.currentForm();
		this.root.find("[data-push]").prop("disabled", this.working || busy || !store);
		this.root.find("[data-save-product]").prop("disabled", this.working || (this.activeDraft === null && busy) || !form);
		this.root.find("[data-ai-prepare]").prop("disabled", this.working || !store || !form?.matches("[data-manual]") ||
			!this.selectedAiImages(this.editorFor(form)).length);
		this.root.find("[data-preview-prompts]").each((_, button) => {
			const editor = this.editorFor(button);
			const upload = this.preparedAiImages(editor);
			button.disabled = this.working || !upload;
			const status = editor.find("[data-ai-upload-status]");
			if (this.working) return;
			if (upload) {
				status.text(`已上传 ${upload.files.length} 张临时图 · `);
				$("<a>", { href: upload.files_page, target: "_blank", rel: "noopener noreferrer", text: "Shopify 文件 ↗" }).appendTo(status);
			} else if (status.find("a").length) status.empty();
		});
		this.root.find('[data-batch-create] button[type="submit"]').prop("disabled", this.working);
	}

	scheduleStatus() {
		clearTimeout(this.poll);
		if (["排队中", "推送中"].includes(this.data?.record.push_status)) {
			this.poll = setTimeout(() => {
				if (this.root[0].getClientRects().length) this.loadRecord(this.selected, true);
			}, 3000);
		}
	}

	async save(form) {
		if (this.working) return;
		this.working = true;
		this.updateButtons();
		try {
			const { record } = this.data;
			record.modified = await frappe.xcall(this.api + "save_draft", {
				name: record.name, modified: record.modified, ...Object.fromEntries(new FormData(form)),
			});
			this.dirty = false;
			frappe.show_alert({ message: "已保存商品资料", indicator: "green" });
		} finally {
			this.working = false;
			this.updateButtons();
		}
	}

	async push() {
		if (this.working) return;
		if (this.dirty) return frappe.msgprint("请先保存商品资料。");
		const store = this.root.find("[data-store]").val();
		const { record } = this.data;
		const imageIds = this.root.find("[data-detail] [data-image]:checked").map((_, item) => item.value).get();
		if (imageIds.length > 20) return frappe.msgprint("每次最多推送 20 张图片。");
		const rows = this.data.sku_rows;
		if (rows && (!rows.length || rows.some(row => !row.sku || row.price === ""))) {
			return frappe.msgprint("请先填写并保存每个 SKU 的编号和售价。");
		}
		if (rows?.some(row => row.quantity !== "")) {
			this.working = true;
			this.updateButtons();
			let locations;
			try {
				locations = (await frappe.xcall(this.shopifyApi + "stock_locations", { store })).filter(row => row.isActive);
			} finally {
				this.working = false;
				this.updateButtons();
			}
			if (!locations.length) return frappe.msgprint("所选店铺没有可用的库存地点。");
			if (locations.length === 1) {
				const location = locations[0];
				this.confirmPush(record, store, imageIds, location.id, location.name);
				return;
			}
			frappe.prompt([{
				fieldname: "location", fieldtype: "Select", label: "Shopify 库存地点", reqd: 1,
				options: locations.map(row => ({ label: row.name, value: row.id })),
			}], ({ location }) => {
				this.confirmPush(record, store, imageIds, location, locations.find(row => row.id === location)?.name);
			}, "选择库存地点", "继续");
			return;
		}
		this.confirmPush(record, store, imageIds);
	}

	confirmPush(record, store, imageIds, location = "", locationName = "") {
		const confirm = this.data.shopify[store] ? "更新已关联的 Shopify 商品？" : "在选中的店铺创建 Shopify 草稿？";
		const message = locationName ? `${confirm} 库存地点为 ${this.esc(locationName)}。` : confirm;
		frappe.confirm(message, async () => {
			if (this.working || this.dirty || this.selected !== record.name) return;
			this.working = true;
			this.updateButtons();
			try {
				await frappe.xcall(this.pushApi, { name: record.name, modified: record.modified, store, image_ids: JSON.stringify(imageIds), location });
				await this.loadRecord(record.name, true);
			} finally {
				this.working = false;
				this.updateButtons();
			}
		});
	}
}
