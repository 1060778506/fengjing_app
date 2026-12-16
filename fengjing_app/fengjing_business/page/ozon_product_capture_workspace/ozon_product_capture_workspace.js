const OZON_SKU_IMAGE_DRAG_TYPE = "application/x-fengjing-ozon-sku-image";
const OZON_SOURCE_GALLERY_SELECTOR = '[data-gallery="main"], [data-gallery="detail"]';
const OZON_SKU_PREVIEW_SELECTOR = ".ozon-capture-sku-gallery, .ozon-capture-sku-summary";
const OZON_GALLERY_SYNC_API = "fengjing_app.fengjing_business.capture_gallery_sync.";

frappe.pages.ozon_product_capture_workspace.on_page_load = wrapper => {
	const page = frappe.ui.make_app_page({ parent: wrapper, title: "Ozon 商品采集工作台", single_column: true });
	wrapper.ozonProductCapture = new OzonProductCaptureWorkspace(page);
};
frappe.pages.ozon_product_capture_workspace.on_page_show = wrapper => {
	wrapper.ozonProductCapture?.loadList();
	void wrapper.ozonProductCapture?.refreshGallerySyncStatus();
};

class OzonProductCaptureWorkspace {
	constructor(page) {
		this.api = "fengjing_app.fengjing_business.doctype.ozon_product_capture.ozon_product_capture.";
		this.redrawApi = this.api.replace(/ozon_product_capture\.$/, "ozon_image_redraw.");
		this.tasksApi = "fengjing_app.fengjing_business.doctype.ozon_capture_ai_task.ozon_capture_ai_task.";
		this.categoryApi = this.api.replace(/ozon_product_capture\.$/, "ozon_capture_category.");
		this.productAiApi = this.api.replace(/ozon_product_capture\.$/, "ozon_product_ai.");
		this.root = $("<div class='ozon-capture'></div>").appendTo(page.main);
		this.page = 1;
		this.listRequest = 0;
		this.detailRequest = 0;
		this.selected = "";
		this.skuDrafts = new Map();
		this.cropFollowImage = false;
		this.productAiJobs = new Map();
		this.captureTasks = [];
		this.redrawTaskCounts = {};
		this.taskPage = 1;
		this.taskRequest = 0;
		this.pendingTaskActions = new Set();
		this.templateDownloads = new Set();
		this.root.html(`
			<aside class="ozon-capture-list">
				<select data-ozon-store class="form-control" aria-label="Ozon 店铺" disabled>
					<option value="">正在读取 Ozon 店铺…</option>
				</select>
				<input type="search" data-search class="form-control" placeholder="标题、SKU、货号、型号或俄语品名" aria-label="搜索商品标题、SKU 名称、货号、型号名称或俄语商品名称">
				<div data-records></div>
				<nav data-pages aria-label="采集记录分页"></nav>
			</aside>
			<section data-detail class="ozon-capture-detail" aria-label="商品详情">
				<p class="text-muted">请选择一条采集记录。</p>
			</section>`);
		void import("/assets/fengjing_app/js/ozon_image_hover_preview.js?v=3").then(({ mountOzonImageHoverPreview }) => {
			this.imageHoverPreview = mountOzonImageHoverPreview(this.root[0], {
				selector: "[data-detail] img[data-ozon-hover]",
				canPreview: () => !this.root.find(".ozon-capture-dialog[open], .ozon-picture-editor[open]").length,
				getPlacement(image) {
					const bounds = image.getBoundingClientRect();
					const y = bounds.top + bounds.height / 2;
					const gallery = image.closest(OZON_SOURCE_GALLERY_SELECTOR);
					if (gallery) {
						const other = gallery.dataset.gallery === "main" ? "detail" : "main";
						const area = gallery.parentElement.querySelector(`[data-gallery="${other}"]`)?.getBoundingClientRect();
						if (area) return { x: area.left, y: area.top + area.height / 2, maxWidth: area.width };
					}
					if (image.closest(OZON_SKU_PREVIEW_SELECTOR)) {
						const fields = image.closest("[data-sku-form]")?.querySelector("[data-sku-scroll]");
						const area = fields?.getBoundingClientRect();
						if (area) return { x: area.left, y: Math.max(y, area.top), maxWidth: area.width };
					}
					return { edge: "left", x: bounds.left, y };
				},
			});
		}).catch(error => console.warn("Ozon 图片预览加载失败", error));
		this.root.on("change", "[data-ozon-store]", () => this.loadTemplateCategory());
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
		this.root.on("click", "[data-task-page]", event => {
			this.taskPage = Number(event.currentTarget.dataset.taskPage);
			void this.refreshTasks();
		});
		this.root.on("click", "[data-toggle-ozon-tasks]", event => {
			const button = event.currentTarget;
			const expanded = button.getAttribute("aria-expanded") !== "true";
			button.setAttribute("aria-expanded", String(expanded));
			button.closest(".ozon-picture-task-panel").toggleAttribute("data-expanded", expanded);
			this.taskPage = 1;
			void this.refreshTasks();
		});
		this.root.on("click", "[data-task-retry], [data-task-dismiss], [data-task-cancel]", event => void this.changeTask(event.currentTarget));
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
		this.root.on("click", "[data-sync-b2b-gallery]", event => void this.syncGalleryToB2B(event.currentTarget));
		frappe.realtime.on("fengjing_capture_gallery_sync", ({ doctype, name }) => {
			if (doctype === "Ozon Product Capture" && this.selected === name) {
				this.taskRecordNeedsReload = true;
				this.reloadFinishedTaskRecord();
			}
		});
		this.root.on("paste", "[data-paste-ozon-image]", event => {
			event.preventDefault();
			const files = Array.from(event.originalEvent.clipboardData?.files || []).filter(file => file.type.startsWith("image/"));
			if (!files.length) return frappe.show_alert({ message: "请先复制图片，再粘贴到这里。", indicator: "orange" });
			const current = this.data;
			const group = event.currentTarget.dataset.pasteOzonImage;
			this.pastedImageSave = Promise.resolve(this.pastedImageSave).then(() => this.pasteTopGallery(current, group, files));
		});
		this.root.on("click", "[data-pick-sku-gallery]", event => {
			const button = event.currentTarget;
			const picker = button.closest("[data-sku-gallery-drop]").querySelector("[data-sku-gallery-picker]");
			picker.dataset.replaceSlot = button.dataset.replaceSlot ?? "";
			picker.multiple = !picker.dataset.replaceSlot;
			picker.click();
		});
		this.root.on("change", "[data-sku-gallery-picker]", event => {
			const picker = event.currentTarget;
			const files = Array.from(picker.files);
			picker.value = "";
			if (files.length) void this.saveSkuGallery({
				group: picker.dataset.skuGalleryPicker, action: "upload", files, slot: picker.dataset.replaceSlot,
			});
		});
		this.root.on("dragover", "[data-sku-gallery-drop]", event => {
			const transfer = event.originalEvent.dataTransfer;
			if (transfer?.types.includes(OZON_SKU_IMAGE_DRAG_TYPE)) return this.handleSkuImageDrop(event);
			if (!transfer?.types.includes("Files")) return;
			event.preventDefault();
			transfer.dropEffect = "copy";
		});
		this.root.on("drop", "[data-sku-gallery-drop]", event => {
			event.preventDefault();
			if (event.originalEvent.dataTransfer?.types.includes(OZON_SKU_IMAGE_DRAG_TYPE)) return this.handleSkuImageDrop(event);
			const files = Array.from(event.originalEvent.dataTransfer?.files || []);
			if (!files.length) return;
			const slot = files.length === 1 ? event.target.closest("[data-sku-gallery-slot]")?.dataset.skuGallerySlot : undefined;
			void this.saveSkuGallery({ group: event.currentTarget.dataset.skuGalleryDrop, action: "upload", files, slot });
		});
		this.root.on("dragstart", "[data-sort-ozon-sku-image]", event => {
			if (!this.data?.can_edit || this.working) return event.preventDefault();
			const card = event.currentTarget;
			const group = card.closest("[data-sku-gallery-drop]").dataset.skuGalleryDrop;
			const transfer = event.originalEvent.dataTransfer;
			transfer.effectAllowed = "move";
			transfer.setData(OZON_SKU_IMAGE_DRAG_TYPE, "image");
			this.skuImageDrag = { current: this.data, group, slot: Number(card.dataset.skuGallerySlot) };
		});
		this.root.on("dragleave", "[data-sku-gallery-drop]", event => {
			if (!event.currentTarget.contains(event.relatedTarget)) this.clearSkuImageDropMark();
		});
		this.root.on("dragend", "[data-sort-ozon-sku-image]", () => {
			this.skuImageDrag = null;
			this.clearSkuImageDropMark();
		});
		this.root.on("click", "[data-remove-sku-gallery]", event => {
			const { removeSkuGallery: group, imageSlot: slot } = event.currentTarget.dataset;
			void this.saveSkuGallery({ group, action: "remove", slot });
		});
		this.root.on("click", "[data-remove-ozon-sku]", event => this.confirmRemoveSku(event.currentTarget));
		this.root.on("click", "[data-replace-ozon-sku-photo]", event => this.chooseSkuOriginal(event.currentTarget));
		this.root.on("click", "[data-review-to-sku]", event => this.chooseReviewSku(event.currentTarget));
		this.root.on("click", "[data-open-json]", event => this.openRawJson(event.currentTarget));
		this.root.on("click", "[data-sync-sku-field]", event => void this.syncSkuField(event.currentTarget.dataset.syncSkuField));
		this.root.on("focusin click", "[data-sku-package-input]", event => this.showSkuOriginalPreview(event.currentTarget));
		this.root.on("focusout", "[data-sku-package-input]", event => {
			const { form } = event.currentTarget;
			const next = event.relatedTarget;
			if (next?.form === form && next.matches("[data-sku-package-input]")) return;
			const preview = form?.querySelector("[data-sku-original-preview]");
			if (preview) preview.hidden = true;
		});
		this.root.on("keydown", "[data-sku-package-input]", event => {
			if (event.key !== "Tab" || event.shiftKey || event.altKey || event.ctrlKey || event.metaKey) return;
			const fields = this.root.find("[data-sku-package-input]:enabled").get()
				.filter(field => !field.readOnly && field.getClientRects().length);
			const index = fields.indexOf(event.currentTarget);
			if (index < 0) return;
			event.preventDefault();
			fields[(index + 1) % fields.length].focus();
		});
		this.root.on("click", "[data-close-sku-original]", event => {
			const preview = event.currentTarget.closest("[data-sku-original-preview]");
			preview.hidden = true;
			preview.closest("[data-sku-form]").querySelector(".ozon-capture-sku-summary .ozon-capture-sku-photo")
				?.focus({ preventScroll: true });
		});
		this.root.on("click", "[data-preview-sku-media]", event => {
			const button = event.currentTarget;
			this.openMediaPreview(button, document.getElementById(button.dataset.previewSkuMedia)?.value, button.dataset.mediaKind);
		});
		this.root.on("click", "[data-select-sku-video], [data-drop-sku-video]", event => {
			if (!this.working) event.currentTarget.closest("[data-sku-video]").querySelector("input[type=file]").click();
		});
		this.root.on("dragover", "[data-drop-sku-video]", event => {
			const transfer = event.originalEvent.dataTransfer;
			if (!transfer?.types.includes("Files")) return;
			event.preventDefault();
			transfer.dropEffect = this.working ? "none" : "copy";
			event.currentTarget.toggleAttribute("data-drag-over", !this.working);
		});
		this.root.on("dragleave drop", "[data-drop-sku-video]", event => {
			event.currentTarget.removeAttribute("data-drag-over");
			if (event.type !== "drop") return;
			event.preventDefault();
			const files = event.originalEvent.dataTransfer?.files;
			if (!files?.length) return;
			if (files.length !== 1) {
				frappe.show_alert({ message: "每个 SKU 视频字段一次只能上传一个视频。", indicator: "orange" });
				return;
			}
			void this.saveSkuVideo(event.currentTarget.closest("[data-sku-video]"), files[0]);
		});
		this.root.on("change", "[data-sku-video] input[type=file]", event => {
			const picker = event.currentTarget;
			const file = picker.files[0];
			picker.value = "";
			if (file) void this.saveSkuVideo(picker.closest("[data-sku-video]"), file);
		});
		this.root.on("click", "[data-remove-sku-video]", event => {
			void this.saveSkuVideo(event.currentTarget.closest("[data-sku-video]"), null);
		});
		this.root.on("click", "[data-capture-video]", event => {
			const button = event.currentTarget;
			this.openMediaPreview(button, button.dataset.captureVideo, "video");
		});
		this.root.on("input", "[data-sku-form] input, [data-sku-form] textarea", event => this.updateSkuDraft(event.currentTarget));
		this.root.on("click", "input[data-ozon-price-calculator]", event => void this.openSkuPriceCalculator(event.currentTarget));
		this.root.on("keydown", "input[data-ozon-price-calculator]", event => {
			if (event.key !== "Enter" || event.originalEvent?.isComposing) return;
			event.preventDefault();
			void this.openSkuPriceCalculator(event.currentTarget);
		});
		this.root.on("change", "[data-sku-form] select[data-template-key]", event => this.updateSkuDraft(event.currentTarget));
		this.root.on("click", "[data-template-options]", event => this.openTemplateOptions(event.currentTarget));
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
		this.root.on("click", "[data-product-ai]", () => void this.runProductAi());
		this.root.on("click", "[data-open-product-prompt]", event => void this.openProductPrompt(event.currentTarget));
		this.root.on("change", "[data-product-ai-model]", event => { this.selectedProductAiModel = event.currentTarget.value; });
		document.addEventListener("visibilitychange", () => {
			if (!document.hidden && this.root.is(":visible")) void this.refreshTasks();
		});
		page.set_secondary_action("刷新", () => {
			this.categoryLookup = null;
			void this.loadStores();
			void this.loadProductAiModels();
			void this.loadList();
			void this.refreshTasks();
			if (this.selected && !this.dirty && !this.skuDrafts.size && !this.working) void this.loadRecord(this.selected);
		}, "refresh");
		frappe.realtime.on("fengjing_ozon_product_capture", ({ name }) => {
			if (!this.root[0].isConnected) return;
			void this.loadList();
			if (name === this.selected && !this.dirty && !this.skuDrafts.size && !this.working &&
				!this.openingPictureEditor && !this.root.find(".ozon-picture-editor[open]").length) void this.loadRecord(name);
		});
		void this.loadStores();
		void this.loadProductAiModels();
	}

	esc(value) { return frappe.utils.escape_html(String(value ?? "")); }

	async loadProductAiModels() {
		try {
			this.productAiOptions = await frappe.xcall(this.productAiApi + "get_ozon_product_ai_options", {}, "GET");
		} catch {
			this.productAiOptions = { models: [], error: true };
		}
		this.renderProductAiModels();
	}

	renderProductAiModels() {
		const select = this.root.find("[data-product-ai-model]")[0];
		if (!select || !this.productAiOptions) return;
		const { models, default_model: preferred, error } = this.productAiOptions;
		const available = models.includes(preferred);
		const label = error ? "AI 模型读取失败" : !models.length ? "暂无可用 AI 模型" :
			available ? "选择 AI 模型" : `${preferred} 不可用，请选择模型`;
		select.replaceChildren(new Option(label, ""), ...models.map(model => new Option(model, model)));
		select.value = models.includes(this.selectedProductAiModel) ? this.selectedProductAiModel : available ? preferred : "";
		select.disabled = !models.length;
	}

	async loadStores() {
		const select = this.root.find("[data-ozon-store]")[0];
		select.disabled = true;
		try {
			const stores = await frappe.xcall(this.categoryApi + "list_ozon_capture_stores", {}, "GET");
			const previous = select.value;
			select.replaceChildren(new Option(stores.length ? "选择 Ozon 店铺" : "没有可用的 Ozon 店铺", ""),
				...stores.map(store => new Option(store.store_name, store.name)));
			if (stores.length === 1) select.value = stores[0].name;
			else if (stores.some(store => store.name === previous)) select.value = previous;
			select.disabled = !stores.length;
		} catch {
			select.replaceChildren(new Option("读取 Ozon 店铺失败", ""));
		}
		this.loadTemplateCategory();
	}

	loadTemplateCategory() {
		const { record, template } = this.data || {};
		const store = this.root.find("[data-ozon-store]").val();
		const output = this.root.find("[data-category-path]");
		if (!template) return;
		const label = template.category ? `类目 · ${template.category}` : "类目";
		if (!store || !template.file) {
			this.categoryLookup = null;
			output.text(label);
			return;
		}
		const previous = this.categoryLookup;
		if (previous?.template === template && previous.store === store) {
			output.text(previous.text);
			return;
		}
		const lookup = { template, store, text: `${label} · 正在查询路径…` };
		this.categoryLookup = lookup;
		output.text(lookup.text);
		const show = text => {
			if (this.categoryLookup !== lookup || this.data?.template !== template) return;
			lookup.text = text;
			this.root.find("[data-category-path]").text(text);
		};
		frappe.xcall(this.categoryApi + "get_ozon_capture_category", {
			name: record.name, store, template_file: template.file,
		}, "GET").then(result => {
			if (!result.path?.length) {
				show(`${label} · ${result.message || "未找到完整路径"}`);
				return;
			}
			const matchNote = result.matched_by === "name" ? "（按模板名称匹配）" : "";
			show(`类目 · ${result.path.join(" › ")}${matchNote}`);
		}).catch(() => show(`${label} · 类目路径查询失败，请刷新重试`));
	}

	templateStatus(row) {
		if (!row.has_template) return "";
		const time = String(row.template_uploaded_at || "");
		const match = time.match(/^\d{4}-(\d{2}-\d{2})[ T](\d{2})/);
		const stamp = match ? ` · ${match[1]}-${match[2]}时` : "";
		return `<small class="ozon-capture-template-status" title="${this.esc(time)}">已上传模版${stamp}</small>`;
	}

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
						${this.templateStatus(row)}
						<small class="ozon-capture-redraw-count" data-redraw-task-count hidden></small>
					</span>
				</button>`).join("") || '<p class="text-muted">没有符合条件的采集记录。</p>');
			this.renderRedrawTaskCounts();
			this.root.find("[data-pages]").html(`
				${result.page > 1 ? `<button type="button" class="btn btn-default btn-xs" data-page="${result.page - 1}">上一页</button>` : ""}
				${result.more ? `<button type="button" class="btn btn-default btn-xs" data-page="${result.page + 1}">下一页</button>` : ""}`);
			if (!this.selected && !this.working && result.rows.length) void this.loadRecord(result.rows[0].name);
			else if (!this.taskTimer) void this.refreshTasks();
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
		if (name !== this.selected) {
			this.captureTasks = [];
			this.taskRecordNeedsReload = false;
			this.editorResultsNeedReload = false;
			this.skuDrafts.clear();
		}
		this.selected = name;
		this.dirty = false;
		this.data = null;
		this.root.find("[data-capture]").each((_, item) =>
			item.setAttribute("aria-pressed", String(item.dataset.capture === name)));
		this.imageHoverPreview?.hide();
		const detail = this.root.find("[data-detail]").text("正在读取商品…");
		try {
			const data = await frappe.xcall(this.api + "get_ozon_capture", { name }, "GET");
			if (request !== this.detailRequest) return;
			this.data = data;
			this.editorResultsNeedReload = false;
			this.renderRecord();
			void this.refreshTasks();
		} catch {
			if (request === this.detailRequest) {
				this.selected = "";
				this.root.find("[data-capture]").attr("aria-pressed", "false");
				detail.text("读取采集记录失败，请重新选择。");
			}
		}
	}

	async refreshTasks() {
		clearTimeout(this.taskTimer);
		this.taskTimer = null;
		const request = ++this.taskRequest;
		const capture = this.selected;
		const expanded = this.root.find('.ozon-picture-editor[open] [data-toggle-ozon-tasks][aria-expanded="true"]').length > 0;
		let poll = Boolean(this.pictureEditor) || this.captureTasks.some(task => this.taskIsActive(task));
		try {
			const result = await frappe.xcall(this.tasksApi + "list_ozon_ai_tasks", {
				page: this.taskPage, capture, expanded: Number(expanded),
			}, "GET");
			if (request !== this.taskRequest || this.selected !== capture) return;
			poll ||= Boolean(result.active);
			this.redrawTaskCounts = result.redraw_counts || {};
			this.renderRedrawTaskCounts();
			const previous = new Map(this.captureTasks.map(task => [task.name, task]));
			this.captureTasks = result.capture_tasks || [];
			this.pictureEditor?.updateTasks(this.captureTasks);
			this.taskRecordNeedsReload ||= this.captureTasks.some(task => this.taskIsActive(previous.get(task.name)) && !this.taskIsActive(task));
			this.editorResultsNeedReload ||= this.captureTasks.some(task => task.task_type === "redraw" && (
				task.succeeded > (previous.get(task.name)?.succeeded || 0) ||
				(task.status === "cancelled" && previous.get(task.name)?.status !== "cancelled")));
			this.renderProductAiProgress();
			if (this.pictureEditor && !result.rows.length && result.page > 1) {
				this.taskPage = result.page - 1;
				void this.refreshTasks();
				return;
			}
			if (this.pictureEditor) {
				this.renderTasks(result);
				void this.refreshEditorResults();
			}
			this.reloadFinishedTaskRecord();
		} catch {
			if (request === this.taskRequest && this.pictureEditor) {
				this.renderedTaskList = "";
				this.root.find("[data-ozon-task-list]").text("任务读取失败，稍后自动重试。");
			}
		} finally {
			if (request === this.taskRequest && !document.hidden && this.root.is(":visible")) {
				this.taskTimer = setTimeout(() => void this.refreshTasks(), poll ? 4000 : 15000);
			}
		}
	}

	taskIsActive(task) {
		return task?.status === "queued" || task?.status === "running";
	}

	renderRedrawTaskCounts() {
		this.root.find("[data-records] [data-capture]").each((_, row) => {
			const marker = row.querySelector("[data-redraw-task-count]");
			if (!marker) return;
			const count = Number(this.redrawTaskCounts[row.dataset.capture]) || 0;
			marker.hidden = count === 0;
			marker.textContent = count ? `AI 绘图 · ${count} 个进行中` : "";
		});
	}

	reloadFinishedTaskRecord() {
		if (!this.taskRecordNeedsReload || !this.data || this.working || this.dirty || this.skuDrafts.size ||
			this.openingPictureEditor || this.root.find("dialog[open]").length) return;
		this.taskRecordNeedsReload = false;
		void this.loadRecord(this.selected);
	}

	async refreshEditorResults() {
		const editor = this.pictureEditor;
		const current = this.data;
		if (!this.editorResultsNeedReload || !editor || !current || this.working || this.dirty || this.skuDrafts.size ||
			this.refreshingEditorResults) return;
		const modified = current.record.modified;
		this.refreshingEditorResults = true;
		this.editorResultsNeedReload = false;
		try {
			const data = await frappe.xcall(this.api + "get_ozon_capture", { name: current.record.name }, "GET");
			if (this.pictureEditor !== editor || this.data !== current) return;
			if (this.working || this.dirty || this.skuDrafts.size || current.record.modified !== modified) {
				this.editorResultsNeedReload = true;
				return;
			}
			current.record.modified = data.record.modified;
			current.redraw_results = data.redraw_results || [];
			const galleries = Object.fromEntries(Object.entries(data.images).filter(([group, rows]) => {
				if (!/^sku_(main|detail)_/.test(group)) return false;
				const previous = current.images[group] || [];
				return rows.length !== previous.length ||
					rows.some((row, index) => row.name !== previous[index].name || row.slot !== previous[index].slot);
			}));
			Object.assign(current.images, galleries);
			if (Object.keys(galleries).length) this.renderSkuEditor(this.root.find("[data-sku-scroll]").first().scrollLeft());
			editor.updateResults(current.redraw_results);
		} catch {
			if (this.pictureEditor === editor) this.editorResultsNeedReload = true;
		} finally {
			this.refreshingEditorResults = false;
		}
	}

	async changeTask(button) {
		const { taskRetry, taskDismiss, taskCancel } = button.dataset;
		const task = taskRetry || taskDismiss || taskCancel;
		if (!task || this.pendingTaskActions.has(task)) return;
		this.pendingTaskActions.add(task);
		button.disabled = true;
		try {
			const method = taskCancel ? "cancel_ozon_ai_task" : taskRetry ? "retry_ozon_ai_task" : "dismiss_ozon_ai_task";
			await frappe.xcall(this.tasksApi + method, { task });
			if (taskRetry) this.taskPage = 1;
		} catch (error) {
			frappe.show_alert({ message: this.errorText(error, "任务操作失败，请重试。"), indicator: "orange" });
		} finally {
			this.pendingTaskActions.delete(task);
			this.renderedTaskList = "";
			void this.refreshTasks();
		}
	}

	renderTasks({ rows, page, more }) {
		const snapshot = JSON.stringify([rows, page, more, [...this.pendingTaskActions]]);
		if (snapshot === this.renderedTaskList) return;
		this.renderedTaskList = snapshot;
		const labels = { queued: "排队中", running: "进行中", partial: "部分失败", failed: "失败", cancelled: "已取消" };
		const panel = this.root.find(".ozon-picture-editor[open] [data-ozon-task-list]");
		const scrollTop = panel.find(".ozon-picture-task-rows").scrollTop();
		panel.html(rows.length ? `
			<div class="ozon-picture-task-rows">${rows.map(task => {
				const failed = task.status === "failed" || task.status === "partial";
				const dismissible = failed || task.status === "cancelled";
				const cancellable = this.taskIsActive(task) || (task.task_type === "redraw" && failed && task.can_retry);
				const pending = this.pendingTaskActions.has(task.name);
				const id = this.esc(task.name);
				const footer = [
					cancellable ? `<button type="button" class="btn btn-default btn-xs" data-task-cancel="${id}"
						${pending ? "disabled" : ""}>取消</button>` : "",
					failed ? `<button type="button" class="btn btn-default btn-xs" data-task-retry="${id}" ${pending || !task.can_retry ? "disabled" : ""}
						${!task.can_retry ? 'title="旧任务没有保存重试参数，请重新提交"' : ""}>重试</button>` : "",
					dismissible ? `<button type="button" class="btn btn-default btn-xs" data-task-dismiss="${id}" ${pending ? "disabled" : ""}>关闭</button>` : "",
				].join("");
				return `<article class="ozon-picture-task-row">
					<div><strong title="${this.esc(task.product_title || task.capture)}">${this.esc(task.product_title || task.capture)}</strong>
						<span class="ozon-task-state" data-task-state="${this.esc(task.status)}">${this.esc(labels[task.status] || task.status)}</span></div>
					<small>${task.task_type === "redraw" ? "AI 绘图" : "商品 AI"}${task.preset_name ? ` · ${this.esc(task.preset_name)}` : ""}
						${task.task_type === "redraw" ? ` · ${Number(task.succeeded || 0) + Number(task.failed_count || 0)}/${Number(task.total || 0)} 张` : ""}</small>
					${task.message ? `<p>${this.esc(task.message)}</p>` : ""}
					${footer ? `<footer>${footer}</footer>` : ""}
				</article>`;
			}).join("")}</div>
			<nav class="ozon-task-pages" aria-label="任务分页" ${page === 1 && !more ? "hidden" : ""}>
				${page > 1 ? `<button type="button" class="btn btn-default btn-xs" data-task-page="${page - 1}">上一页</button>` : ""}
				${more ? `<button type="button" class="btn btn-default btn-xs" data-task-page="${page + 1}">下一页</button>` : ""}
			</nav>` : '<p class="text-muted">暂无任务。</p>');
		panel.find(".ozon-picture-task-rows").scrollTop(scrollTop ?? 0);
	}

	gallery(files = [], group = "") {
		const editable = this.data.can_edit && Boolean(group);
		const videoUrl = group === "main" ? this.data.videos?.main?.[0] : "";
		const video = videoUrl?.startsWith("/private/files/") ? `
			<figure class="ozon-capture-image-card" data-ozon-main-video>
				<button type="button" class="ozon-capture-video-card" data-capture-video="${this.esc(videoUrl)}"
					aria-label="播放商品视频" aria-haspopup="dialog">
					<video src="${this.esc(videoUrl)}" muted playsinline preload="metadata" aria-hidden="true"></video>
					<span aria-hidden="true">▶</span>
				</button>
				<a class="btn btn-default btn-xs" href="${this.esc(videoUrl)}" download draggable="false">下载视频</a>
			</figure>` : "";
		const cards = files.map(file => `
			<figure class="ozon-capture-image-card">
				${this.imagePreview(file, editable ? group : "")}
				${editable ? `<div class="ozon-capture-image-actions">
					<button type="button" class="btn btn-default btn-xs" data-remove-image="${group}"
						data-image-slot="${file.slot}">移除</button>
					${group === "review" ? `<button type="button" class="btn btn-default btn-xs ozon-sku-picker-trigger"
						data-review-to-sku="${file.slot}" aria-label="添加评论图到 SKU 详情页" aria-expanded="false"
						${this.data.skus?.length ? "" : "disabled"}>详情页</button>` : ""}
				</div>` : ""}
			</figure>`).join("");
		return (video + cards) || '<span class="text-muted">暂无图片</span>';
	}

	imagePreview(file, group = "", className = "ozon-capture-image") {
		const image = `<img src="${this.esc(file.url)}" alt="" loading="lazy" draggable="false" data-ozon-hover>`;
		return group ? `<button type="button" class="${className}" data-image-editor="${this.esc(group)}" data-image-slot="${file.slot}"
			aria-label="编辑图片">${image}</button>` :
			`<a class="${className}" href="${this.esc(file.url)}" target="_blank" rel="noopener noreferrer" aria-label="打开原图">${image}</a>`;
	}

	renderRecord() {
		this.imageHoverPreview?.hide();
		const { record, images, videos, can_edit, can_delete, template } = this.data;
		const gallerySection = (group, label) => `<section class="ozon-capture-section" data-gallery="${group}">
			<div class="ozon-capture-gallery-header"><h4>${label}</h4>
				${can_edit ? `<input type="text" class="form-control ozon-capture-image-paste" data-paste-ozon-image="${group}"
					placeholder="粘贴图片" aria-label="粘贴图片到${label}" autocomplete="off">` : ""}
				${group !== "main" ? `<button type="button" class="btn btn-default btn-xs" data-sync-b2b-gallery="${group}"
					disabled>同步给 B2B</button>` : ""}
			</div><div class="ozon-capture-images">${this.gallery(images[group], group)}</div>
		</section>`;
		const videoButtons = Object.entries(videos || {}).flatMap(([group, urls]) => urls.map((url, index) => {
			if (group === "main" && index === 0) return "";
			const label = group === "main" ? "商品视频" : "评论视频";
			return `<button type="button" class="btn btn-default btn-sm" data-capture-video="${this.esc(url)}"
				aria-haspopup="dialog">${label} ${group === "main" ? index + 1 : `${Number(group.slice(7)) + 1}.${index + 1}`}</button>`;
		})).join("");
		const sourceUrl = (record.source_url || "").trim();
		const originalLink = /^https?:\/\//i.test(sourceUrl) && URL.canParse(sourceUrl)
			? `<a class="btn btn-default btn-sm" data-original-link href="${this.esc(sourceUrl)}" target="_blank" rel="noopener noreferrer">原始链接</a>`
			: '<button type="button" class="btn btn-default btn-sm" data-original-link title="暂无原始链接" disabled>原始链接</button>';
		const skuScroll = this.root.find("[data-sku-scroll]").scrollLeft();
		const title = this.dirty ? this.root.find("[data-product-title]").val() : record.product_title;
		const downloadingTemplate = this.templateDownloads.has(record.name);
		this.root.find("[data-detail]").html(`
			<article class="ozon-capture-card">
				<header class="ozon-capture-heading">
					<div class="ozon-capture-actions">
						${originalLink}
						${can_delete ? '<button type="button" class="btn btn-default btn-sm" data-remove>移除草稿</button>' : ""}
						${can_edit ? `<button type="button" class="btn btn-default btn-sm" data-select-template>上传ozon模版</button>
							<input type="file" accept=".xlsx" data-template-file hidden>` : ""}
						${template ? `<small class="ozon-capture-template-name text-muted" title="${this.esc(template.filename)}">
							${this.esc(template.filename)}</small>` : ""}
						${template?.file_url ? `<a class="btn btn-default btn-sm" data-download-template href="${this.esc(template.file_url)}"
							download="${this.esc(template.filename)}">下载原始模板</a>
							<button type="button" class="btn btn-default btn-sm" data-download-filled-template
								${downloadingTemplate ? "disabled" : ""}>${downloadingTemplate ? "正在生成…" : "下载 Ozon 模板"}</button>` : ""}
						<div class="ozon-capture-ai-action">
							<button type="button" class="btn btn-default btn-sm" data-open-product-prompt>商品提示词</button>
							<select class="form-control input-sm" data-product-ai-model aria-label="商品 AI 模型" disabled>
								<option value="">正在读取 AI 模型…</option>
							</select>
							<button type="button" class="btn btn-default btn-sm" data-product-ai>商品 AI</button>
						</div>
					</div>
					<small class="text-muted" data-template-download-status role="status"></small>
					<small class="text-muted" data-product-ai-progress role="status"></small>
				</header>
				<div class="ozon-capture-product">
					<div class="ozon-capture-title-field">
						<button type="button" class="ozon-capture-title-label" data-open-json title="查看插件原始 JSON">商品标题</button>
						<input class="form-control" data-product-title aria-label="商品标题" maxlength="140"
							value="${this.esc(title)}" ${can_edit ? "" : "readonly"}>
						<small class="text-muted ozon-capture-category-path" data-category-path role="status"></small>
					</div>
					${gallerySection("main", "主图")}
					${gallerySection("detail", "详情图")}
					${gallerySection("review", "评论图")}
					${videoButtons ? `<section class="ozon-capture-section" data-gallery="videos"><h4>采集视频</h4>
						<div class="ozon-capture-actions">${videoButtons}</div></section>` : ""}
				</div>
				<section class="ozon-capture-section ozon-capture-variants">
					<h4>SKU 明细</h4>
					<div data-sku-table></div>
				</section>
				<p class="text-muted" role="status" data-save-status></p>
			</article>`);
		this.renderSkuEditor(skuScroll);
		this.loadTemplateCategory();
		this.renderProductAiModels();
		this.renderProductAiProgress();
		this.updateGallerySyncButtons();
	}

	updateGallerySyncButtons() {
		const target = this.data?.gallery_sync;
		this.root.find("[data-sync-b2b-gallery]").each((_, button) => {
			const count = this.data?.images?.[button.dataset.syncB2bGallery]?.length || 0;
			button.disabled = this.working || !target?.enabled || !count;
			button.title = target?.reason || (count ? "替换对应 B2B 商品的这组图片" : "当前分组没有图片");
		});
	}

	async refreshGallerySyncStatus() {
		const current = this.data;
		if (!current) return;
		const status = await frappe.xcall(OZON_GALLERY_SYNC_API + "get_gallery_sync_status",
			{ source_type: "Ozon Product Capture", name: current.record.name }, "GET").catch(() => null);
		if (status && this.data === current) {
			current.gallery_sync = status;
			this.updateGallerySyncButtons();
		}
	}

	async syncGalleryToB2B(button) {
		const current = this.data;
		if (button.disabled || this.working || !current?.gallery_sync?.enabled) return;
		button.disabled = true;
		let saving = false;
		try {
			await this.titleSave;
			await this.skuSave;
			if (this.working || this.data !== current || !current.gallery_sync.enabled) return;
			this.working = saving = true;
			this.updateGallerySyncButtons();
			const target = current.gallery_sync;
			const result = await frappe.xcall(OZON_GALLERY_SYNC_API + "sync_capture_gallery", {
				source_type: "Ozon Product Capture", name: current.record.name, group: button.dataset.syncB2bGallery,
				source_modified: current.record.modified, target_name: target.name, target_modified: target.modified,
			});
			target.modified = result.modified;
			frappe.show_alert({ message: `已同步 ${result.count} 张图片到 B2B。`, indicator: "green" });
		} catch (error) {
			await this.refreshGallerySyncStatus();
			frappe.msgprint(this.esc(this.errorText(error, current.gallery_sync.reason || "同步失败，请核对商品后重试。")));
		} finally {
			if (saving) this.working = false;
			this.updateGallerySyncButtons();
		}
	}

	openDialog(button, title, content) {
		this.imageHoverPreview?.hide();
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

	openMediaPreview(button, value, kind) {
		const raw = (value || "").trim();
		const url = raw.startsWith("/private/files/") ? new URL(raw, window.location.origin) : URL.parse(raw);
		if (!url || !["http:", "https:"].includes(url.protocol) || url.username || url.password) {
			frappe.show_alert({ message: "请先填写有效链接。", indicator: "orange" });
			return;
		}
		const cover = kind === "cover";
		const download = !cover && url.origin === window.location.origin && url.pathname.startsWith("/private/files/");
		const dialog = this.openDialog(button, cover ? "视频封面预览" : "视频预览", `
			<div class="ozon-capture-media-preview">
				${cover ? '<img alt="视频封面">' : '<video controls playsinline preload="metadata"></video>'}
			</div>
			<p class="text-muted" role="status"></p>
			<footer>
				${download ? `<a class="btn btn-default btn-sm" href="${this.esc(url.href)}" download>下载视频</a>` :
					`<a class="btn btn-default btn-sm" href="${this.esc(url.href)}" target="_blank" rel="noopener noreferrer">打开链接</a>`}
				<button type="button" class="btn btn-default btn-sm" data-close-dialog>关闭</button>
			</footer>`);
		const media = dialog.querySelector(cover ? "img" : "video");
		media.addEventListener("error", () => {
			dialog.querySelector('[role="status"]').textContent = cover
				? "封面加载失败，可以打开链接查看。" :
					download ? "视频无法直接播放，可以下载视频查看。" : "此链接无法直接播放，可以打开链接查看。";
		});
		if (!cover) dialog.addEventListener("close", () => {
			media.pause();
			media.removeAttribute("src");
			media.load();
		}, { once: true });
		media.src = url.href;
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

	async openProductPrompt(button) {
		const dialog = this.openDialog(button, "商品提示词", `
			<form>
				<textarea class="form-control ozon-product-prompt-input" aria-label="Ozon 商品提示词" required disabled></textarea>
				<footer>
					<small class="text-muted" role="status">正在读取提示词…</small>
					<button type="submit" class="btn btn-primary btn-sm" disabled>保存</button>
					<button type="button" class="btn btn-default btn-sm" data-close-dialog>关闭</button>
				</footer>
			</form>`);
		const form = dialog.querySelector("form");
		const input = form.querySelector("textarea");
		const status = form.querySelector("[role=status]");
		const save = form.querySelector("[type=submit]");
		const close = form.querySelector("[data-close-dialog]");
		try {
			const result = await frappe.xcall(this.productAiApi + "get_ozon_product_prompt_options", {}, "GET");
			if (!dialog.open) return;
			input.value = result.prompt;
			input.maxLength = result.max_length;
			input.disabled = false;
			input.readOnly = !result.can_edit;
			save.disabled = !result.can_edit;
			status.textContent = result.can_edit ? "" : "当前账号可以查看提示词。";
			form.addEventListener("submit", async event => {
				event.preventDefault();
				if (save.disabled) return;
				const prompt = input.value.trim();
				if (!prompt) {
					status.textContent = "请填写商品提示词。";
					input.focus();
					return;
				}
				save.disabled = close.disabled = input.readOnly = true;
				status.textContent = "正在保存提示词…";
				try {
					await frappe.xcall(this.productAiApi + "save_ozon_product_prompt", { prompt, modified: result.modified });
					dialog.close();
				} catch (error) {
					status.textContent = this.errorText(error, "商品提示词保存失败，请重试。");
				} finally {
					save.disabled = close.disabled = input.readOnly = false;
				}
			});
		} catch (error) {
			status.textContent = this.errorText(error, "商品提示词读取失败，请重试。");
		}
	}

	renderProductAiProgress() {
		const name = this.data?.record.name;
		const submission = this.productAiJobs.get(name);
		const latest = this.captureTasks.find(task => task.capture === name && task.task_type === "product_ai");
		const job = submission?.running || !this.taskIsActive(latest) ? submission || latest : latest;
		this.root.find("[data-product-ai-progress]").text(job?.message || "");
		this.root.find("[data-product-ai]").prop("disabled", this.taskIsActive(job) || Boolean(job?.running) || !this.data?.can_edit);
	}

	async runProductAi() {
		const current = this.data;
		if (!current?.can_edit || this.productAiJobs.get(current.record.name)?.running ||
			this.captureTasks.some(task => task.capture === current.record.name && task.task_type === "product_ai" && this.taskIsActive(task))) return;
		const { record } = current;
		const model = this.root.find("[data-product-ai-model]").val();
		const job = { running: Boolean(model), message: model ? "正在准备商品和 SKU…" : "请先选择商品 AI 模型。" };
		this.productAiJobs.set(record.name, job);
		this.renderProductAiProgress();
		if (!model) return;
		try {
			await this.titleSave;
			do {
				if (this.data !== current) throw new Error("商品已切换，请重新发起商品 AI。");
				if (!await this.flushSkuEdits()) throw new Error("SKU 修改尚未保存，请稍后重试。");
			} while (this.skuDrafts.size);
			if (this.dirty) throw new Error("商品标题尚未保存，请稍后重试。");
			const { task } = await frappe.xcall(this.productAiApi + "start_ozon_product_ai", {
				name: record.name, modified: record.modified, model,
			});
			if (!task) throw new Error("无法加入商品 AI 队列。");
			this.productAiJobs.delete(record.name);
			if (this.selected === record.name) {
				this.captureTasks.unshift({ name: task, capture: record.name, task_type: "product_ai", status: "queued",
					message: "商品 AI 已加入任务栏。"});
			}
			void this.refreshTasks();
		} catch (error) {
			job.message = this.errorText(error, "商品 AI 处理失败，请重试。");
		} finally {
			job.running = false;
			this.renderProductAiProgress();
		}
	}

	renderSkuGallery(group, sourceType, images, editable) {
		const label = sourceType === "main" ? "SKU主图" : "SKU详情页";
		return `<section class="ozon-capture-sku-gallery" ${editable ? `data-sku-gallery-drop="${group}"` : ""}>
			<strong>${label}</strong>
			<div class="ozon-capture-sku-gallery-grid">
				${images.map(image => `<figure class="ozon-capture-image-card" data-sku-gallery-slot="${image.slot}"
					${editable ? 'draggable="true" data-sort-ozon-sku-image title="拖动卡片排序"' : ""}>
					${this.imagePreview(image, editable ? group : "", "ozon-capture-sku-photo")}
					${editable ? `<div class="ozon-capture-sku-gallery-actions">
						<button type="button" class="btn btn-default btn-xs" data-pick-sku-gallery data-replace-slot="${image.slot}">替换</button>
						<button type="button" class="btn btn-default btn-xs" data-remove-sku-gallery="${group}" data-image-slot="${image.slot}">移除</button>
					</div>` : ""}
				</figure>`).join("")}
				${editable ? `<button type="button" class="ozon-capture-sku-gallery-placeholder" data-pick-sku-gallery>选择或拖拽图片</button>` :
					images.length ? "" : '<span class="text-muted">暂无图片</span>'}
			</div>
			${editable ? `<input type="file" accept="image/*" data-sku-gallery-picker="${group}" hidden>` : ""}
		</section>`;
	}

	showSkuOriginalPreview(input) {
		const preview = input.form.querySelector("[data-sku-original-preview]");
		if (!preview || !preview.hidden) return;
		this.imageHoverPreview?.hide();
		const source = input.form.querySelector(".ozon-capture-sku-summary img");
		const enlarged = preview.querySelector("img");
		enlarged.src = source.currentSrc || source.src;
		preview.hidden = false;
	}

	renderSkuEditor(scroll = 0) {
		const container = this.root.find("[data-sku-table]");
		if (container[0]) this.imageHoverPreview?.hideWithin(container[0]);
		const { can_edit, images, skus, template, record } = this.data;
		if (!skus.length) return container.html('<p class="text-muted">暂无 SKU</p>');
		const fields = template?.fields || [];
		const { cells, widths, bands } = this.skuFieldLayout(fields);
		const leftCells = cells.filter(cell => cell.zone === "left");
		const otherCells = cells.slice(leftCells.length);
		const leftBand = bands.find(band => band.zone === "left");
		const rightBand = bands.find(band => band.zone === "right");
		const rows = skus.map((sku, index) => {
			const photo = images[sku.group]?.[0];
			const suffix = sku.group.replace(/^sku_/, "");
			const mainGroup = "sku_main_" + suffix;
			const detailGroup = "sku_detail_" + suffix;
			const primary = images[mainGroup]?.[0] || images.main?.[0] || photo;
			const draft = this.skuDrafts.get(sku.group);
			const valueFor = key => draft?.get(key) ?? sku.template_values?.[key] ??
				(key === "name" ? (record.product_title || record.source_title) : undefined);
			const renderField = (cell, fieldIndex) => {
				const { field } = cell;
				const value = field.media_role === "primary" ? primary?.export_url || "" :
					field.source_key ? this.calculatedTemplateValue(field, valueFor(field.source_key)) : valueFor(field.key);
				return this.templateField(cell, value, sku.group, fieldIndex,
					can_edit && !field.source_key && field.media_role !== "primary",
					draft?.has(field.key) ? "" : sku.ai_translations?.[field.key], primary, sku.template_videos?.[field.key]);
			};
			const sourcePrice = sku.source_price || "—";
			return `<form class="ozon-capture-sku-card" data-sku-form="${this.esc(sku.group)}" aria-label="SKU ${index + 1}">
				<div class="ozon-capture-sku-summary">
					${photo ? this.imagePreview(photo, can_edit ? sku.group : "", "ozon-capture-sku-photo") : '<span class="ozon-capture-sku-photo">无图</span>'}
					<span class="ozon-capture-sku-source-price"><small class="text-muted">原始价格</small><strong>${this.esc(sourcePrice)}</strong></span>
					<span class="ozon-capture-sku-name">${this.esc(sku.name || `SKU ${index + 1}`)}</span>
					${can_edit ? `<div class="ozon-capture-sku-summary-actions">
						<button type="button" class="btn btn-default btn-xs" data-remove-ozon-sku>移除</button>
						<button type="button" class="btn btn-default btn-xs" data-replace-ozon-sku-photo aria-haspopup="dialog">换图</button>
					</div>` : ""}
					<small class="text-muted" role="status" data-save-status></small>
				</div>
				<div class="ozon-capture-sku-media">
					${photo ? `<figure class="ozon-capture-sku-original-preview" data-sku-original-preview hidden>
						<div><strong>SKU 原始图</strong><button type="button" class="btn btn-default btn-xs" data-close-sku-original>关闭</button></div>
						<img alt="SKU 原始图">
					</figure>` : ""}
					${this.renderSkuGallery(this.esc(mainGroup), "main", images[mainGroup] || [], can_edit)}
					${this.renderSkuGallery(this.esc(detailGroup), "detail", images[detailGroup] || [], can_edit)}
				</div>
				<div class="ozon-capture-sku-scroll" data-sku-scroll tabindex="0" role="region" aria-label="SKU ${index + 1} 属性">
					${fields.length ? `<div class="ozon-capture-sku-fields">
						${leftBand ? `<div class="ozon-capture-sku-left" style="grid-column:${leftBand.column} / span ${leftBand.span}">
							<div class="ozon-capture-sku-zone" data-sku-zone-background="left" aria-hidden="true"
								style="grid-column:1 / -1;grid-row:1 / ${leftBand.rowEnd}"></div>
							${leftCells.map(renderField).join("")}
						</div>` : ""}
						${rightBand ? `<div class="ozon-capture-sku-zone" data-sku-zone-background="right" aria-hidden="true"
							style="grid-column:${rightBand.column} / span ${rightBand.span};grid-row:1 / ${rightBand.rowEnd}"></div>` : ""}
						${otherCells.map((cell, index) => renderField(cell, index + leftCells.length)).join("")}
					</div>` : '<p class="text-muted">上传 Ozon 模板后可填写商品字段。</p>'}
				</div>
			</form>`;
		}).join("");
		container.html(`<div class="ozon-capture-sku-cards" style="--ozon-sku-columns:${widths.map(width => width + "px").join(" ")}">${rows}</div>`);
		const scrollers = container.find("[data-sku-scroll]").scrollLeft(scroll).get();
		let syncedPosition = scrollers[0].scrollLeft;
		for (const scroller of scrollers) {
			scroller.addEventListener("scroll", () => {
				const position = scroller.scrollLeft;
				if (position === syncedPosition) return;
				syncedPosition = position;
				for (const other of scrollers) {
					if (other !== scroller) other.scrollLeft = position;
				}
			});
		}
	}

	skuFieldLayout(fields) {
		const videoLinks = [], videoCovers = [];
		for (const field of fields) {
			if (!field.video_kind) continue;
			const isCover = field.video_kind === "cover";
			(isCover ? videoCovers : videoLinks).push({ field, caption: isCover ? "视频封面链接" : "视频链接",
				preview: field.video_kind });
		}
		const videoFields = [...videoLinks, ...videoCovers];
		const videoByKey = new Map(videoFields.map(cell => [cell.field.key, cell]));
		const mainFields = fields.filter(field => !field.sheet && !videoByKey.has(field.key));
		const reserved = new Set();
		const pick = specs => specs.flatMap(([key, label]) => {
			const field = mainFields.find(item => !reserved.has(item.key) && item.key === key) ||
				mainFields.find(item => !reserved.has(item.key) && item.label.startsWith(label));
			if (!field) return [];
			reserved.add(field.key);
			return [field];
		});
		const left = [
			pick([["offer_id", "货号"], ["price", "最高价格"], ["old_price", "划线价"], ["desc_type", "类型"]]),
			pick([["depth", "包装长度"], ["width", "包装宽度"], ["height", "包装高度"], ["weight", "毛重"]]),
			pick([["attr_9048", "型号名称"], ["attr_10096", "商品颜色"], ["attr_4383", "商品重量"]]),
		];
		const packageFields = new Set(left[1]);
		if (videoFields.length) left.push(videoFields.map(({ field }) => field));
		const right = [
			pick([["review_promo", "加速评价收集"], ["attr_85", "品牌"], ["attr_11650", "原厂包装数量"], ["attr_4389", "原产国"]]),
			pick([["barcode", "条形码"], ["attr_23536", "需要标记代码"], ["attr_22390", "组合成类似的产品"]]),
			pick([["attr_4191", "简介"], ["attr_11254", "JSON"]]),
		];
		const inThreeRows = zoneFields => {
			const count = Math.ceil(zoneFields.length / 3);
			return [0, 1, 2].map(row => zoneFields.slice(row * count, (row + 1) * count));
		};
		const middle = inThreeRows(mainFields.filter(field => !reserved.has(field.key)));
		const supplemental = new Map();
		for (const field of fields.filter(field => field.sheet && !videoByKey.has(field.key))) {
			if (!supplemental.has(field.sheet)) supplemental.set(field.sheet, []);
			supplemental.get(field.sheet).push(field);
		}
		const cells = [], widths = [], bands = [];
		const zones = [["left", left], ["middle", middle], ["right", right],
			...Array.from(supplemental.values(), zone => ["supplemental", inThreeRows(zone)])];
		for (const [zone, rows] of zones) {
			const count = Math.max(...rows.map(row => row.length));
			if (!count) continue;
			const start = widths.length;
			widths.push(...Array(count).fill(152));
			if (zone === "left" || zone === "right") bands.push({ zone, column: start + 1, span: count, rowEnd: rows.length + 1 });
			rows.forEach((row, rowIndex) => {
				let offset = 0;
				row.forEach((field, index) => {
					const column = start + offset;
					const span = zone === "right" && rowIndex === 2 ? Math.floor((count - offset) / (row.length - index)) : 1;
					const video = videoByKey.get(field.key);
					const caption = video?.caption || (field.sheet && !field.label.startsWith(field.sheet) ? `${field.sheet} · ${field.label}` : field.label);
					const labelWidth = Array.from(caption).reduce((width, char) => width + (/[^\x00-\x7f]/.test(char) ? 15 : 8), 22);
					const optionWidth = field.options?.length ? 210 : 0;
					const requiredWidth = Math.max(labelWidth, optionWidth, field.kind === "multiline" ? 240 : 0);
					const currentWidth = widths.slice(column, column + span).reduce((total, width) => total + width, 0);
					widths[column] += Math.max(0, requiredWidth - currentWidth);
					cells.push({ field, zone, row: rowIndex + 1, column: column + 1, span, caption, preview: video?.preview,
						packagePreview: packageFields.has(field) });
					offset += span;
				});
			});
		}
		return { cells, widths, bands };
	}

	templateField({ field, zone, row, column, span, caption, preview, packagePreview }, saved, group, index, editable, translation, primary, video) {
		const id = `ozon-template-${group}-${index}`;
		const captionId = `${id}-caption`;
		const value = saved ?? field.default_value ?? "";
		const choices = field.options || [];
		const attrs = `id="${id}" class="form-control" aria-labelledby="${captionId}" data-template-key="${this.esc(field.key)}"
			${packagePreview ? "data-sku-package-input" : ""}`;
		const readonly = editable ? "" : "readonly";
		const attachedVideoUrl = preview === "video" && video ? new URL(video, window.location.origin).href : "";
		const expanded = field.kind === "multiline";
		const number = field.kind === "integer" || field.kind === "number";
		const cnyPrice = editable && (field.key === "price" || /^最高价格[，,]\s*CNY$/i.test(field.label))
			&& !/(?:USD|RUB|美元|卢布)/i.test(field.label);
		let input;
		if (field.media_role === "primary") {
			const placeholder = primary ? "下载模板时生成链接" : "请先添加主图";
			input = `<input ${attrs} readonly value="${this.esc(value)}" placeholder="${placeholder}" title="${this.esc(value || placeholder)}">`;
		} else if (preview) {
			input = `<input ${attrs} ${readonly} value="${this.esc(value || attachedVideoUrl)}" inputmode="url" maxlength="32767"
				${preview === "video" ? `data-attached-video-url="${this.esc(attachedVideoUrl)}"` : ""}>`;
		} else if (choices.length && !field.multiple) {
			const options = choices.map(option =>
				`<option value="${this.esc(option)}"${value === option ? " selected" : ""}>${this.esc(option)}</option>`).join("");
			const previous = value && !choices.includes(value) ? `<option value="${this.esc(value)}" selected>${this.esc(value)}</option>` : "";
			input = `<select ${attrs} ${editable ? "" : "disabled"}><option value="">请选择</option>${previous}${options}</select>`;
		} else if (expanded) {
			input = `<textarea ${attrs} ${readonly} maxlength="32767" rows="2">${this.esc(value)}</textarea>`;
		} else {
			input = `<input ${attrs} ${readonly} value="${this.esc(value)}" ${cnyPrice ? 'data-ozon-price-calculator aria-haspopup="dialog"' : ""}
				${number ? `type="number" step="${field.kind === "integer" ? 1 : "any"}"` : 'maxlength="32767"'}>`;
		}
		const addOption = editable && choices.length && !preview
			? `<button type="button" class="btn btn-default btn-sm" data-template-options="${id}" aria-haspopup="dialog">${field.multiple ? "添加选项" : "搜索选项"}</button>`
			: "";
		const sync = editable && this.data.skus.length > 1;
		const sourceHint = field.price_multiplier ? "按最高价格的 2 倍自动计算" : field.source_key ? "沿用当前 SKU 的货号" : "";
		const mediaHint = field.media_role === "primary" ? "由左侧主图自动生成" :
			field.media_role === "additional" ? "下载时按顺序加入其余主图和手动填写的链接" :
			field.media_role === "rich" ? "下载时把详情图按顺序追加到此 JSON" : "";
		const syncHint = preview === "video" ? "点击将视频和已填写的模板链接同步到其他 SKU" : "点击将此字段同步到其他 SKU";
		const hint = [sync && syncHint, sourceHint, mediaHint, field.hint,
			translation && `中文对照\n${translation}`].filter(Boolean).join("\n\n");
		const captionAttrs = `id="${captionId}" data-field-hint="${this.esc(field.hint)}" title="${this.esc(hint)}"`;
		const fieldLabel = preview === "video" ? "Ozon 模板视频链接" : caption;
		const heading = sync
			? `<button type="button" ${captionAttrs} data-sync-sku-field="${id}">${this.esc(fieldLabel)}</button>`
			: `<label for="${id}" ${captionAttrs}>${this.esc(fieldLabel)}</label>`;
		return `<div class="ozon-capture-template-field" data-sku-field-zone="${zone}" style="grid-row:${row};grid-column:${column} / span ${span}">
			<div class="ozon-capture-template-caption">${heading}${field.required ? '<span class="text-danger" title="必填">*</span>' : ""}
				${preview ? `<button type="button" data-preview-sku-media="${id}" data-media-kind="${preview}"
					aria-label="预览${this.esc(fieldLabel)}" aria-haspopup="dialog">${preview === "video" ? "预览链接" : "预览"}</button>` : ""}</div>
			<div class="ozon-capture-template-input${addOption ? " has-options" : ""}">${input}${addOption}</div>
			${preview === "video" && (editable || video) ? `<div class="ozon-capture-sku-video"
				data-sku-video="${id}">${this.skuVideoControls(attachedVideoUrl, editable)}</div>` : ""}
		</div>`;
	}

	skuVideoControls(videoUrl, editable) {
		const url = this.esc(videoUrl);
		return `${url ? `<video src="${url}" controls playsinline preload="metadata" aria-label="已上传视频"></video>
			${new URL(videoUrl).pathname.startsWith("/private/files/")
				? '<small class="text-muted">此视频是私有附件。请上传小于 89 MB 的视频生成公有链接。</small>' : ""}` : ""}
			<div class="ozon-capture-sku-video-actions">
				${editable ? `<input type="file" accept=".mp4,.webm,video/mp4,video/webm" hidden>
					<button type="button" class="btn btn-default btn-xs" data-select-sku-video>${url ? "更换视频" : "选择视频"}</button>
					<button type="button" class="ozon-sku-video-drop" data-drop-sku-video
						title="拖入一个 MP4 或 WebM 视频，小于 89 MB">${url ? "拖拽更换视频" : "拖拽添加视频"}</button>` : ""}
				${url ? `<a class="btn btn-default btn-xs" href="${url}" download>下载视频</a>
					${editable ? '<button type="button" class="btn btn-default btn-xs" data-remove-sku-video>移除</button>' : ""}` : ""}
				<span role="status" class="text-muted"></span>
			</div>`;
	}

	async saveSkuVideo(controls, file) {
		const current = this.data;
		const link = document.getElementById(controls.dataset.skuVideo);
		const key = link?.dataset.templateKey;
		const sku = current?.skus.find(row => row.group === link?.form?.dataset.skuForm);
		if (!sku || !key || !current.can_edit || this.working) return;
		if (file && file.size >= current.sku_video_size_limit) {
			return frappe.msgprint(`视频文件必须小于 ${current.sku_video_size_limit / 1000000} MB。`);
		}
		if (file && current.max_video_file_size && file.size > current.max_video_file_size) {
			return frappe.msgprint(`视频超过 ${current.max_video_file_size / 1048576} MiB 的上传限制。`);
		}
		try {
			do {
				if (!await this.flushSkuEdits()) throw new Error("SKU 字段尚未保存，请重试。");
			} while (this.data === current && this.skuDrafts.size);
			if (this.data !== current || !controls.isConnected) return;
			if (this.working) throw new Error("商品正在处理，请重试。");
			const payload = new FormData();
			payload.set("name", current.record.name);
			payload.set("modified", current.record.modified);
			payload.set("group", sku.group);
			payload.set("template_key", key);
			if (file) payload.set("video", file);
			else payload.set("remove", "1");

			this.working = true;
			controls.querySelector('[role="status"]').textContent = file ? "正在上传视频…" : "正在移除视频…";
			try {
				const response = await fetch("/api/method/" + this.api + "upload_ozon_capture_video", {
					method: "POST", headers: { "X-Frappe-CSRF-Token": frappe.csrf_token }, body: payload,
				});
				const result = await response.json().catch(() => ({}));
				if (!response.ok || !result.message?.modified) {
					const messages = JSON.parse(result._server_messages || "[]");
					throw new Error(JSON.parse(messages.at(-1) || "{}").message || "视频保存失败，请重试。");
				}
				current.record.modified = result.message.modified;
				this.applySkuVideo(sku, key, result.message.url, link);
			} finally {
				this.working = false;
				controls.querySelector('[role="status"]').textContent = "";
			}
		} catch (error) {
			frappe.msgprint(this.errorText(error, "视频保存失败，请重试。"));
		}
	}

	applySkuVideo(sku, key, url, input) {
		const videos = sku.template_videos ||= {};
		if (url) videos[key] = url;
		else delete videos[key];
		if (!input) return;
		const videoUrl = url ? new URL(url, window.location.origin).href : "";
		if (!input.value.trim() || input.value.trim() === input.dataset.attachedVideoUrl) input.value = videoUrl;
		input.dataset.attachedVideoUrl = videoUrl;
		const controls = input.closest(".ozon-capture-template-field").querySelector("[data-sku-video]");
		controls.innerHTML = this.skuVideoControls(videoUrl, true);
	}

	calculatedTemplateValue(field, source) {
		if (!field.price_multiplier) return source ?? "";
		const amount = Number(source);
		return String(source ?? "").trim() && Number.isFinite(amount) && amount >= 0
			? (Math.round(amount * field.price_multiplier * 100 + 1e-9) / 100).toFixed(2) : "";
	}

	async openSkuPriceCalculator(input) {
		const current = this.data;
		const group = input.form?.dataset.skuForm;
		const key = input.dataset.templateKey;
		const sku = current?.skus.find(row => row.group === group);
		if (!sku || !current.can_edit || this.openingPriceCalculator || this.root.find("[data-ozon-price-dialog][open]").length) return;
		this.openingPriceCalculator = true;
		try {
			const { openOzonSkuPriceCalculator } = await import("/assets/fengjing_app/js/ozon_sku_price_calculator.js?v=7");
			if (this.data !== current || !input.isConnected) return;
			const fields = current.template?.fields || [];
			const read = (key, label) => {
				const actual = fields.find(field => field.key === key)?.key ||
					fields.find(field => field.label.startsWith(label))?.key || key;
				return this.skuDrafts.get(group)?.get(actual) ?? sku.template_values?.[actual];
			};
			const parcel = { weight: read("weight", "毛重"), length: read("depth", "包装长度"),
				width: read("width", "包装宽度"), height: read("height", "包装高度") };
			openOzonSkuPriceCalculator({
				root: this.root[0], input, sku, parcel, offerId: read("offer_id", "货号"),
				loadPricing: () => frappe.xcall(this.api + "get_ozon_capture_price_exchange", { name: current.record.name }, "GET"),
				apply: price => {
					if (this.data !== current || !current.can_edit) return false;
					const target = this.root.find(`[data-sku-form="${CSS.escape(group)}"] [data-template-key="${CSS.escape(key)}"]`)[0];
					if (!target) return false;
					target.value = price;
					this.updateSkuDraft(target);
					return true;
				},
			});
		} catch (error) {
			frappe.msgprint(this.errorText(error, "价格计算器打开失败，请重试。"));
		} finally {
			this.openingPriceCalculator = false;
		}
	}

	async syncSkuField(inputId) {
		const source = document.getElementById(inputId);
		if (!this.data?.can_edit || !source) return;
		if (source.dataset.attachedVideoUrl) return this.syncSkuVideo(source);
		if (!source.value.trim()) return;
		const key = CSS.escape(source.dataset.templateKey);
		const targets = this.root.find(`[data-sku-form] [data-template-key="${key}"]`).get()
			.filter(input => input !== source && input.value !== source.value);
		for (const input of targets) {
			if (input.tagName === "SELECT" && !Array.from(input.options).some(option => option.value === source.value)) {
				input.add(new Option(source.value, source.value));
			}
			input.value = source.value;
			this.updateSkuDraft(input);
		}
		if (targets.length && await this.flushSkuEdits()) {
			frappe.show_alert({ message: `已同步到 ${targets.length} 个 SKU。`, indicator: "green" });
		}
	}

	async syncSkuVideo(source) {
		const current = this.data;
		const group = source.form.dataset.skuForm;
		const key = source.dataset.templateKey;
		try {
			do {
				if (!await this.flushSkuEdits()) throw new Error("SKU 字段尚未保存，请重试。");
			} while (this.data === current && this.skuDrafts.size);
			if (this.data !== current || !source.isConnected || this.working) return;
			this.working = true;
			try {
				const { record } = current;
				const result = await frappe.xcall(this.api + "sync_ozon_sku_video", {
					name: record.name, modified: record.modified, group, template_key: key,
				});
				record.modified = result.modified;
				for (const target of result.groups) {
					const sku = current.skus.find(row => row.group === target);
					const input = this.root.find(`[data-sku-form="${CSS.escape(target)}"] [data-template-key="${CSS.escape(key)}"]`)[0];
					if (result.link?.trim()) {
						if (sku.template_values?.[key] !== result.link && sku.ai_translations) delete sku.ai_translations[key];
						(sku.template_values ||= {})[key] = result.link;
						if (input && !this.skuDrafts.get(target)?.has(key)) input.value = result.link;
					}
					this.applySkuVideo(sku, key, result.url, input);
				}
				frappe.show_alert({ message: `视频已同步到 ${result.groups.length} 个 SKU。`, indicator: "green" });
			} finally {
				this.working = false;
			}
		} catch (error) {
			frappe.msgprint(this.errorText(error, "同步 SKU 视频失败，请重试。"));
		}
	}

	updateSkuDraft(input) {
		const group = input.form?.dataset.skuForm;
		const key = input.dataset.templateKey;
		if (!group || !key || input.readOnly || input.disabled) return;
		const value = input.value.trim() === input.dataset.attachedVideoUrl ? "" : input.value;
		const caption = document.getElementById(`${input.id}-caption`);
		const sku = this.data?.skus.find(row => row.group === group);
		const translation = sku?.template_values?.[key] === value ? sku.ai_translations?.[key] : "";
		if (caption) caption.title = [caption.hasAttribute("data-sync-sku-field") && "点击将此字段同步到其他 SKU",
			caption.dataset.fieldHint, translation && `中文对照\n${translation}`].filter(Boolean).join("\n\n");
		if (!this.skuDrafts.has(group)) this.skuDrafts.set(group, new Map());
		this.skuDrafts.get(group).set(key, value);
		for (const field of this.data?.template?.fields || []) {
			if (field.source_key !== key) continue;
			const target = input.form.querySelector(`[data-template-key="${CSS.escape(field.key)}"]`);
			if (target) target.value = this.calculatedTemplateValue(field, input.value);
		}
		this.scheduleSkuSave();
	}

	openTemplateOptions(button) {
		const input = document.getElementById(button.dataset.templateOptions);
		const field = this.data?.template?.fields.find(item => item.key === input?.dataset.templateKey);
		if (!this.data?.can_edit || !field?.options?.length) return;
		const dialog = this.openDialog(button, this.esc(field.label), `
			<input type="search" class="form-control" data-option-search placeholder="搜索选项" aria-label="搜索选项">
			<div class="ozon-template-options" data-option-results></div>
			<p class="text-muted" data-option-count aria-live="polite"></p>
			<footer><button type="button" class="btn btn-default btn-sm" data-close-dialog>关闭</button></footer>`);
		const search = dialog.querySelector("[data-option-search]");
		const results = dialog.querySelector("[data-option-results]");
		const normalize = text => text.normalize("NFKC").toLocaleLowerCase();
		const matches = field.options.map(value => ({ value, text: normalize(value) }));
		const update = () => {
			const query = normalize(search.value.trim());
			const values = new Set(field.multiple ? input.value.split(/[;；]/).map(value => value.trim()) : [input.value]);
			const available = matches.filter(option => option.text.includes(query));
			results.innerHTML = available.slice(0, 100).map(({ value }) =>
				`<button type="button" class="btn btn-default btn-sm" data-option-value="${this.esc(value)}"
					aria-pressed="${values.has(value)}"${field.multiple && values.has(value) ? " disabled" : ""}>${this.esc(value)}</button>`).join("");
			dialog.querySelector("[data-option-count]").textContent = available.length > 100
				? `共 ${available.length} 项，继续输入可缩小范围。`
				: available.length ? `共 ${available.length} 项` : "没有匹配的选项。";
		};
		search.addEventListener("input", update);
		results.addEventListener("click", event => {
			const option = event.target.closest("[data-option-value]");
			if (!option) return;
			if (!input.isConnected) return dialog.close();
			const value = option.dataset.optionValue;
			if (field.multiple) {
				const values = input.value.split(/[;；]/).map(item => item.trim()).filter(Boolean);
				input.value = [...new Set([...values, value])].join("; ");
				update();
				search.focus();
			} else {
				input.value = value;
				dialog.close();
			}
			this.updateSkuDraft(input);
		});
		update();
		search.focus();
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
				for (const [key, value] of Object.entries(changes)) {
					if (sku.template_values?.[key] !== value && sku.ai_translations) delete sku.ai_translations[key];
				}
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
		if (!current?.template?.file_url || button.disabled || this.templateDownloads.has(current.record.name)) return;
		const name = current.record.name;
		const status = (message, failed = false) => {
			if (this.data?.record.name !== name) return;
			this.root.find("[data-template-download-status]").toggleClass("text-danger", failed)
				.toggleClass("text-muted", !failed).text(message);
		};
		this.templateDownloads.add(name);
		button.disabled = true;
		button.textContent = "正在生成…";
		status("正在保存 SKU 并准备导出…");
		try {
			do {
				if (!await this.flushSkuEdits()) throw new Error("SKU 字段尚未保存，请重试下载。");
			} while (this.data === current && this.skuDrafts.size);
			if (this.data !== current) return;
			status("正在准备图片链接并生成表格，首次下载可能需要几秒。");
			const data = new URLSearchParams({ name });
			const response = await fetch("/api/method/" + this.api + "download_filled_ozon_template" + (current.can_edit ? "" : "?" + data),
				current.can_edit ? { method: "POST", headers: { "X-Frappe-CSRF-Token": frappe.csrf_token }, body: data } : {});
			if (!response.ok || !response.headers.get("content-type")?.includes("spreadsheetml.sheet")) {
				const body = await response.json().catch(() => ({}));
				let message = "下载 Ozon 模板失败，请重试。";
				try {
					const messages = JSON.parse(body._server_messages || "[]");
					message = JSON.parse(messages.at(-1) || "{}").message || message;
				} catch { /* The response may come from the proxy rather than ERPNext. */ }
				throw new Error(message);
			}
			const url = URL.createObjectURL(await response.blob());
			const link = Object.assign(document.createElement("a"), {
				href: url, download: current.template.filename.replace(/\.xlsx$/i, "") + "_已填写.xlsx",
			});
			document.body.append(link);
			link.click();
			link.remove();
			setTimeout(() => URL.revokeObjectURL(url), 1000);
			const message = "已发起下载，请查看浏览器下载记录。";
			status(message);
			if (current.can_edit && this.data === current && !this.dirty && !this.skuDrafts.size && !this.working) {
				frappe.show_alert({ message, indicator: "green" });
				void this.loadRecord(name);
			}
		} catch (error) {
			status(this.errorText(error, "下载 Ozon 模板失败。"), true);
		} finally {
			this.templateDownloads.delete(name);
			if (this.data?.record.name === name) {
				this.root.find("[data-download-filled-template]").prop("disabled", false).text("下载 Ozon 模板");
			}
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
			void this.loadList();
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
		this.imageHoverPreview?.hide();
		this.openingPictureEditor = true;
		try {
			await this.titleSave;
			await this.skuSave;
			if (this.working || this.data !== current || !button.isConnected) return;
			const { openOzonImageEditor } = await import("/assets/fengjing_app/js/ozon_capture_image_editor.js?v=44");
			if (this.working || this.data !== current || !button.isConnected) return;
			const cropLabels = new Map([["main", "主图"], ["detail", "详情图"], ["review", "评论图"]]);
			const skuLabels = new Map();
			for (const [index, sku] of current.skus.entries()) {
				const title = sku.name || `SKU ${index + 1}`;
				skuLabels.set(sku.group, title);
				const suffix = sku.group.slice(4);
				cropLabels.set(sku.group, `${title} · 原图`);
				cropLabels.set(`sku_main_${suffix}`, `${title} · 主图`);
				cropLabels.set(`sku_detail_${suffix}`, `${title} · 详情图`);
			}
			const cropImages = [...cropLabels].flatMap(([group, label]) =>
				(current.images[group] || []).map(file => ({ ...file, group, label })));
			const active = cropImages.find(file => file.group === group && file.slot === slot);
			if (!active) return;
			const images = cropImages.filter(file => !/^sku_(main|detail)_/.test(file.group));
			const details = file => ({ name: current.record.name, modified: current.record.modified,
				group: file.group, slot: file.slot, source: file.name });
			this.pictureEditor = openOzonImageEditor({
				root: this.root[0], image: active, images, cropImages, skuLabels, galleries: current.images,
				cropFollowImage: this.cropFollowImage,
				onCropFollowImageChange: checked => { this.cropFollowImage = checked; },
				selectionKey: `fengjing-ozon-redraw:${frappe.session.user}:${current.record.name}`,
				detailImages: current.images.detail || [],
				results: current.redraw_results || [],
				referenceImages: preset => (current.images[`redraw_ref_${preset}`] || []),
				canCropDetails: Boolean(current.record.upload_complete),
				loadOptions: () => frappe.xcall(this.redrawApi + "ozon_redraw_options", {}, "GET"),
				redraw: (jobs, options) => this.queueRedraw(current, jobs, options),
				editRedraw: (action, parameters, files) => this.editRedrawGallery(current, action, parameters, files),
				addToSku: (group, resultIds) => this.updateSkuGallery(current, { group, action: "add_redraw_results", sources: resultIds }),
				addToSkuGalleries: (gallery, resultIds, skuGroups) =>
					this.addRedrawToSkuGalleries(current, gallery, resultIds, skuGroups),
				save: (file, blob) => this.saveEditedImage(current, details(file), blob),
				saveDetails: (sources, files) => this.saveDetailCrop(current, sources, files),
				onClose: () => {
					this.pictureEditor = null;
					this.root.find(`[data-image-editor="${group}"][data-image-slot="${slot}"]`)[0]?.focus({ preventScroll: true });
					this.reloadFinishedTaskRecord();
				},
			});
			this.taskPage = 1;
			this.renderedTaskList = "";
			void this.refreshTasks();
		} catch (error) {
			frappe.msgprint(this.errorText(error, "图片编辑器加载失败，请刷新后重试。"));
		} finally {
			this.openingPictureEditor = false;
		}
	}

	async queueRedraw(current, jobs, options) {
		const { name } = current.record;
		const { task, result_ids } = await frappe.xcall(this.redrawApi + "queue_ozon_redraw", {
			...options, name,
			jobs: JSON.stringify(jobs.map(({ file, references, prompt, promptName, keepOriginal, count }) => ({
				group: file.group, slot: file.slot, source: file.name, references, prompt, prompt_name: promptName,
				keep_original: keepOriginal, count,
			}))),
		});
		if (!task) throw new Error("无法提交绘图任务。");
		if (this.selected === name) {
			this.captureTasks.unshift({ name: task, capture: name, task_type: "redraw", status: "queued" });
		}
		void this.refreshTasks();
		return { task, resultIds: result_ids };
	}

	async editRedrawGallery(current, action, parameters, files = []) {
		const payload = new FormData();
		payload.set("name", current.record.name);
		payload.set("modified", current.record.modified);
		payload.set("action", action);
		for (const [key, value] of Object.entries(parameters)) payload.set(key, value);
		for (const file of files) payload.append("image", file);
		return this.savePictureChanges(current, "edit_ozon_redraw_gallery", payload, result => {
			if (result.images) current.images[result.group] = result.images;
			if (result.result) (current.redraw_results ||= []).push(result.result);
			if (action === "remove_result") {
				current.redraw_results = (current.redraw_results || []).filter(row => row.id !== parameters.result_id);
			}
		});
	}

	async saveEditedImage(current, details, blob) {
		const payload = new FormData();
		for (const [key, value] of Object.entries(details)) payload.set(key, value);
		payload.set("image", blob, "edited.webp");
		const result = await this.savePictureChanges(current, "save_ozon_edited_image", payload, result => {
			const { group, slot } = details;
			current.images[group] = current.images[group].map(row => row.slot === slot ? result.image : row);
		});
		return result.image;
	}

	clearSkuImageDropMark() {
		this.skuImageDropMark?.removeAttribute("data-sku-drop-edge");
		this.skuImageDropMark = null;
	}

	handleSkuImageDrop(event) {
		const drag = this.skuImageDrag;
		const gallery = event.currentTarget;
		const group = gallery.dataset.skuGalleryDrop;
		const transfer = event.originalEvent.dataTransfer;
		this.clearSkuImageDropMark();
		event.preventDefault();
		if (!drag || drag.current !== this.data || drag.group !== group || this.working || !this.data.can_edit) {
			if (event.type === "dragover") transfer.dropEffect = "none";
			return;
		}
		const card = event.target.closest("[data-sku-gallery-slot]");
		const bounds = card?.getBoundingClientRect();
		const after = bounds && event.originalEvent.clientX >= bounds.left + bounds.width / 2;
		if (event.type === "dragover") {
			transfer.dropEffect = "move";
			this.skuImageDropMark = card || gallery;
			this.skuImageDropMark.dataset.skuDropEdge = card && !after ? "before" : "after";
			return;
		}
		this.skuImageDrag = null;
		const order = this.data.images[group].map(image => image.slot);
		const from = order.indexOf(drag.slot);
		const target = card ? order.indexOf(Number(card.dataset.skuGallerySlot)) : order.length;
		if (from === -1 || target === -1) return;
		let to = target + Number(Boolean(after));
		if (from < to) to--;
		if (from === to) return;
		order.splice(from, 1);
		order.splice(to, 0, drag.slot);
		void this.saveSkuGallery({ group, action: "reorder", sources: order });
	}

	async pasteTopGallery(current, group, files) {
		try {
			await this.titleSave;
			if (this.data !== current || !current?.can_edit || !await this.flushSkuEdits()) return;
			const { record } = current;
			const limit = current.max_pasted_image_size;
			if (files.some(file => file.size > limit)) throw new Error(`单张图片不能超过 ${limit / 1048576} MB。`);
			const batches = [[]];
			let batchSize = 0;
			for (const file of files) {
				if (batchSize + file.size > limit || batches.at(-1).length === 20) {
					batches.push([]);
					batchSize = 0;
				}
				batches.at(-1).push(file);
				batchSize += file.size;
			}
			const input = this.root.find(`[data-paste-ozon-image="${group}"]`)[0];
			const restoreFocus = document.activeElement === input;
			for (const batch of batches) {
				const payload = new FormData();
				payload.set("name", record.name);
				payload.set("modified", record.modified);
				payload.set("group", group);
				for (const file of batch) payload.append("image", file);
				await this.savePictureChanges(current, "paste_ozon_capture_images", payload, result => {
					(current.images[group] ??= []).push(...result.images);
				});
			}
			if (restoreFocus && this.data === current && document.activeElement === document.body) {
				this.root.find(`[data-paste-ozon-image="${group}"]`)[0]?.focus({ preventScroll: true });
			}
		} catch (error) {
			frappe.msgprint(this.errorText(error, "图片粘贴失败，请重试。"));
		}
	}

	async prepareSkuAction(current, group) {
		await this.titleSave;
		do {
			if (this.data !== current || !current?.can_edit || !await this.flushSkuEdits()) return false;
		} while (this.skuDrafts.size);
		return this.data === current && !this.working && current.skus.some(sku => sku.group === group);
	}

	confirmRemoveSku(button) {
		const current = this.data;
		const group = button.form.dataset.skuForm;
		const sku = current?.skus.find(row => row.group === group);
		if (!sku || !current.can_edit) return;
		frappe.confirm(`移除 SKU「${this.esc(sku.name || "未命名")}」？移除后，这一整行将不再参与模板导出。`, async () => {
			try {
				if (!await this.prepareSkuAction(current, group)) return;
				const payload = new FormData();
				payload.set("name", current.record.name);
				payload.set("modified", current.record.modified);
				payload.set("group", group);
				await this.savePictureChanges(current, "remove_ozon_capture_sku", payload, () => {
					current.skus = current.skus.filter(row => row.group !== group);
					for (const key of [group, `sku_main_${group.slice(4)}`, `sku_detail_${group.slice(4)}`]) delete current.images[key];
					for (const row of current.redraw_results || []) {
						if (row.source_sku === group) delete row.source_sku;
						if (row.sku_groups) row.sku_groups = row.sku_groups.filter(sku => sku !== group);
					}
				});
			} catch (error) {
				frappe.msgprint(this.errorText(error, "SKU 移除失败，请重试。"));
			}
		});
	}

	chooseReviewSku(trigger) {
		const current = this.data;
		if (this.working || !current?.can_edit || !current.skus.length) return;
		const slot = Number(trigger.dataset.reviewToSku);
		const image = current.images.review?.find(file => file.slot === slot);
		if (!image) return;
		const existing = trigger.parentElement.querySelector("[data-review-sku-picker]");
		if (existing?.matches(":popover-open")) {
			existing.hidePopover();
			return;
		}
		existing?.remove();
		this.imageHoverPreview?.hide();
		const picker = document.createElement("div");
		picker.className = "ozon-sku-picker ozon-review-sku-picker";
		picker.dataset.reviewSkuPicker = "";
		picker.popover = "auto";
		picker.setAttribute("role", "group");
		picker.setAttribute("aria-label", "选择 SKU 详情页");
		for (const [index, sku] of current.skus.entries()) {
			const option = document.createElement("button");
			option.type = "button";
			option.className = "ozon-sku-picker-card";
			const media = document.createElement("span");
			media.className = "ozon-sku-picker-media";
			const photo = current.images[sku.group]?.[0] || current.images[`sku_main_${sku.group.slice(4)}`]?.[0];
			if (photo) {
				const thumbnail = new Image();
				thumbnail.src = photo.url;
				thumbnail.alt = "";
				media.append(thumbnail);
			} else media.textContent = "无图";
			const title = document.createElement("strong");
			title.textContent = sku.name || `SKU ${index + 1}`;
			option.append(media, title);
			option.addEventListener("click", async () => {
				if (!picker.matches(":popover-open")) return;
				picker.hidePopover();
				trigger.disabled = true;
				try {
					if (!await this.prepareSkuAction(current, sku.group)) throw new Error("SKU 已变更或尚未保存，请重试。");
					await this.updateSkuGallery(current, {
						group: `sku_detail_${sku.group.slice(4)}`, action: "prepend_review",
						sources: [{ slot, name: image.name }],
					});
					frappe.show_alert({ message: "已放到所选 SKU 详情图的第一张。", indicator: "green" });
				} catch (error) {
					frappe.msgprint(this.errorText(error, "添加评论图失败，请重试。"));
				} finally {
					trigger.disabled = false;
					if (this.data === current) this.root.find(`[data-review-to-sku="${slot}"]`)[0]?.focus({ preventScroll: true });
				}
			});
			picker.append(option);
		}
		picker.addEventListener("toggle", () => {
			if (picker.matches(":popover-open")) return;
			if (picker.isConnected) trigger.setAttribute("aria-expanded", "false");
			picker.remove();
		});
		trigger.after(picker);
		const margin = 12;
		const gap = 6;
		const anchor = trigger.getBoundingClientRect();
		const width = Math.min(470, innerWidth - margin * 2);
		const above = anchor.top - gap - margin;
		const below = innerHeight - anchor.bottom - gap - margin;
		const openAbove = below < 220 && above > below;
		picker.style.width = `${width}px`;
		picker.style.maxHeight = `${Math.min(380, Math.max(0, openAbove ? above : below))}px`;
		picker.style.left = `${Math.max(margin, Math.min(anchor.left, innerWidth - width - margin))}px`;
		picker.showPopover({ source: trigger });
		picker.style.top = `${openAbove ? anchor.top - gap - picker.offsetHeight : anchor.bottom + gap}px`;
		trigger.setAttribute("aria-expanded", "true");
		picker.querySelector("button")?.focus({ preventScroll: true });
	}

	chooseSkuOriginal(button) {
		const current = this.data;
		const group = button.form.dataset.skuForm;
		if (this.working || !current?.can_edit || !current.skus.some(sku => sku.group === group)) return;
		const original = current.images[group]?.[0];
		const labels = [["main", "原始主图"], ["detail", "原始详情图"], ["review", "原始评论图"]];
		const choices = labels.flatMap(([sourceGroup, label]) => {
			const images = (current.original_images?.[sourceGroup] || []).filter(image => image.name !== original?.name);
			return images.length ? [{ sourceGroup, label, images }] : [];
		});
		if (!choices.length) return frappe.show_alert({ message: "当前商品没有其他可选的原始图片。", indicator: "orange" });
		this.imageHoverPreview?.hide();
		const dialog = document.createElement("dialog");
		dialog.className = "ozon-capture-dialog ozon-sku-original-picker";
		dialog.setAttribute("aria-label", "更换 SKU 原始图");
		dialog.innerHTML = `<header><h3>更换 SKU 原始图</h3><button type="button" class="btn btn-default btn-sm" autofocus>关闭</button></header>
			<div class="ozon-sku-original-picker-list"></div><small role="status" class="text-muted"></small>`;
		const list = dialog.querySelector(".ozon-sku-original-picker-list");
		const close = dialog.querySelector("header button");
		const status = dialog.querySelector("[role=status]");
		let saving = false;
		for (const { sourceGroup, label, images } of choices) {
			const section = document.createElement("section");
			const heading = document.createElement("h4");
			heading.textContent = label;
			const cards = document.createElement("div");
			for (const [index, image] of images.entries()) {
				const pick = document.createElement("button");
				pick.type = "button";
				const photo = new Image();
				photo.src = image.url;
				photo.alt = "";
				photo.loading = "lazy";
				const caption = document.createElement("span");
				caption.textContent = `${label} · ${index + 1}`;
				pick.append(photo, caption);
				pick.addEventListener("click", async () => {
					if (saving) return;
					saving = close.disabled = true;
					list.inert = true;
					status.textContent = "正在保存 SKU 图片…";
					try {
						if (!await this.prepareSkuAction(current, group)) throw new Error("SKU 已变更或尚未保存，请重新打开选择。");
						const payload = new FormData();
						for (const [key, value] of Object.entries({name: current.record.name, modified: current.record.modified,
							group, source_group: sourceGroup, source_slot: image.slot, source: image.name})) payload.set(key, value);
						await this.savePictureChanges(current, "replace_ozon_sku_original", payload, result => {
							current.images[group] = [result.image];
						});
						dialog.close();
					} catch (error) {
						status.textContent = this.errorText(error, "SKU 换图失败，请重试。");
					} finally {
						saving = close.disabled = false;
						list.inert = false;
					}
				});
				cards.append(pick);
			}
			section.append(heading, cards);
			list.append(section);
		}
		close.addEventListener("click", () => dialog.close());
		dialog.addEventListener("cancel", event => { if (saving) event.preventDefault(); });
		dialog.addEventListener("close", () => {
			dialog.remove();
			if (this.data === current) this.root.find(`[data-sku-form="${CSS.escape(group)}"] [data-replace-ozon-sku-photo]`)[0]?.focus({ preventScroll: true });
			this.reloadFinishedTaskRecord();
		}, { once: true });
		this.root[0].append(dialog);
		dialog.showModal();
	}

	async saveSkuGallery({ group, action, slot, files = [], sources }) {
		const current = this.data;
		if (!current?.can_edit) return;
		try {
			await this.titleSave;
			do {
				if (this.data !== current || !await this.flushSkuEdits()) return;
			} while (this.skuDrafts.size);
			await this.updateSkuGallery(current, { group, action, slot, files, sources });
		} catch (error) {
			frappe.msgprint(this.errorText(error, "SKU 图片保存失败，请重试。"));
		}
	}

	async updateSkuGallery(current, { group, action, slot, files = [], sources }) {
		const payload = new FormData();
		payload.set("name", current.record.name);
		payload.set("modified", current.record.modified);
		payload.set("group", group);
		payload.set("action", action);
		if (slot !== undefined && slot !== "") payload.set("slot", slot);
		if (sources) payload.set("sources", JSON.stringify(sources));
		for (const file of files) payload.append("image", file);
		return this.savePictureChanges(current, "save_ozon_sku_gallery", payload, result => {
			current.images[group] = result.images;
		});
	}

	async addRedrawToSkuGalleries(current, gallery, resultIds, skuGroups) {
		const payload = new FormData();
		payload.set("name", current.record.name);
		payload.set("modified", current.record.modified);
		payload.set("gallery", gallery);
		payload.set("result_ids", JSON.stringify(resultIds));
		if (skuGroups) payload.set("sku_groups", JSON.stringify(skuGroups));
		return this.savePictureChanges(current, "add_ozon_redraw_to_all_skus", payload, result => {
			Object.assign(current.images, result.galleries);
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
			return result.message;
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
			const gallery = this.root.find(`[data-gallery="${group}"] .ozon-capture-images`);
			gallery.each((_, container) => this.imageHoverPreview?.hideWithin(container));
			gallery.html(this.gallery(images[group], group));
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
		this.imageHoverPreview?.hide();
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
