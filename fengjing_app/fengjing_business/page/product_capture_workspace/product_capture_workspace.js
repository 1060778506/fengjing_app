const MAX_PRODUCT_SKUS = 100;
const REMOVED_IMAGE_PREFIX = "removed_";
const PENDING_B2B_GROUP = "pending-b2b";
const BATCH_IMAGE_GROUPS = new Set(["batch", "batch-new"]);
const SKU_MEASURE_FIELDS = new Set(["length", "width", "height", "weight"]);
const AI_FILL_CONCURRENCY = 3;
const ALL_PRODUCTS_COLLECTION = "All Products";
const STOPPED_REDRAW_MESSAGE = "已按用户要求停止绘图。";
const CAPTURE_GALLERY_SYNC_API = "fengjing_app.fengjing_business.capture_gallery_sync.";
const collectionTitleKey = title => title.normalize("NFKC").trim().toLowerCase().replace(/\s+/g, " ");
const isDefaultCollection = title => collectionTitleKey(title) === "all products";
const aiImageSource = image => image.name || image.copySourceName || image.file;

frappe.pages.product_capture_workspace.on_page_load = (wrapper) => {
	const page = frappe.ui.make_app_page({ parent: wrapper, title: "商品采集工作台", single_column: true });
	wrapper.productCapture = new ProductCaptureWorkspace(page);
};

frappe.pages.product_capture_workspace.on_page_show = (wrapper) => {
	wrapper.productCapture?.fitViewport();
	wrapper.productCapture?.refresh();
};

class ProductCaptureWorkspace {
	constructor(page) {
		const base = "fengjing_app.fengjing_business.doctype.fengjing_product_capture.";
		this.api = base + "fengjing_product_capture.";
		this.shopifyApi = base + "shopify_push.";
		this.workbenchRedrawApi = "fengjing_app.fengjing_business.doctype.fengjing_capture_redraw_task.fengjing_capture_redraw_task.";
		this.redrawPolls = new Map();
		this.pushApi = base + "shopify_push.queue_push";
		this.pushNowApi = base + "shopify_schedule.push_now";
		this.root = $('<div class="pcap"></div>').appendTo(page.main);
		this.page = 1;
		this.listRequest = 0;
		this.detailRequest = 0;
		this.selected = "";
		this.working = false;
		this.imageGroups = {};
		this.drafts = new Map();
		this.draftGroups = new Map();
		this.draftGroupSequence = 0;
		this.activeDraftGroup = null;
		this.groupAiRuns = new Map();
		this.imageEditors = new Map();
		this.imageTaskSequence = 0;
		this.aiFillActive = 0;
		this.aiFillWaiters = [];
		this.activeDraft = null;
		this.draftSequence = 0;
		this.categoryPages = new Map();
		this.collectionChoices = new Map();
		this.aiModels = [];
		this.workbenchSettings = {};
		this.aiImageUploads = new WeakMap();
		this.aiRuns = new WeakMap();
		this.countryNames = new Intl.DisplayNames(["zh-CN"], { type: "region" });
		this.root[0].addEventListener("load", event => {
			this.showImageSize(event.target);
			if (event.target === this.hoverSource) this.showHoverPreview();
		}, true);
		this.root.html(`
			<div class="pcap-header">
				<div class="pcap-header-tools">
					<button type="button" class="btn btn-default btn-sm" data-ai-prompt>AI提示词</button>
					<select class="form-control" data-ai-model aria-label="AI 模型"><option value="">选择 AI 模型</option></select>
					<button type="button" class="btn btn-default btn-sm" data-add-first-sku disabled>添加单SKU</button>
				</div>
				<div class="pcap-header-actions">
					<button type="button" class="btn btn-default btn-sm" data-download-images disabled>下载图片</button>
					<button type="button" class="btn btn-default btn-sm" data-save-and-push disabled>全部推送到 Shopify</button>
					<button type="button" class="btn btn-primary btn-sm" data-ai-prepare disabled>AI填写</button>
				</div>
			</div>
			<div class="pcap-grid">
				<aside class="pcap-list">
					<select class="form-control pcap-store" data-store aria-label="Shopify 店铺"><option value="">选择 Shopify 店铺</option></select>
					<input data-search type="search" aria-label="搜索商品标题、SKU 名称、货号或类目" class="form-control pcap-search" placeholder="标题、SKU 名称、货号或类目">
					<form data-batch-create class="pcap-batch">
						<div class="pcap-batch-dropzones">
							<div class="pcap-drop" data-drop-images="batch">
								<button type="button" class="btn btn-default btn-sm" data-pick-images="batch"
									title="拖入图片，加入当前组或空闲组">当前组</button>
								${this.imageFileInput("batch", true)}
							</div>
							<div class="pcap-drop" data-drop-images="batch-new">
								<button type="button" class="btn btn-default btn-sm" data-pick-images="batch-new"
									title="拖入图片，单独新建商品组">新建组</button>
								${this.imageFileInput("batch-new", true)}
							</div>
						</div>
						<input type="number" name="quantity" aria-label="新建数量" class="form-control" value="1" min="1" max="100" step="1" required>
						<button type="submit" class="btn btn-default btn-sm">新建商品</button>
					</form>
					<div class="pcap-draft-groups" data-draft-groups aria-label="商品组"></div>
					<div data-list></div><div data-pages class="pcap-actions"></div>
				</aside>
				<div class="pcap-right" role="region" aria-label="商品编辑区" tabindex="0">
					<div data-draft-list class="pcap-drafts"></div>
					<section data-detail class="pcap-detail"><div class="pcap-empty">请选择一款商品。</div></section>
				</div>
			</div>`);
		this.hoverPreview = $("<img>", { class: "pcap-hover-image", alt: "", hidden: true, "aria-hidden": "true" }).appendTo(this.root)[0];
		this.root.on("pointerenter", ".pcap-manual [data-preview]", ({ currentTarget: image, originalEvent }) => {
			if (originalEvent.pointerType === "touch") return;
			this.hoverSource = image;
			this.showHoverPreview();
		});
		this.root.on("pointerleave pointerdown pointercancel", ".pcap-manual [data-preview]", () => this.hideHoverPreview());
		window.addEventListener("scroll", () => this.hideHoverPreview(), true);
		window.addEventListener("resize", () => {
			this.hideHoverPreview();
			this.fitViewport();
		});
		requestAnimationFrame(() => this.fitViewport());
		this.root.on("submit", "[data-batch-create]", (event) => {
			event.preventDefault();
			this.createDrafts(Number(event.currentTarget.elements.quantity.value));
		});
		this.root.on("click", "[data-save-product]", () => this.currentForm()?.requestSubmit());
		this.root.on("click", "[data-download-images]", event => void this.downloadDraftImages(event.currentTarget));
		this.root.on("click", "[data-add-first-sku]", () => {
			for (const draft of this.drafts.values()) {
				if (draft.record && !draft.removing && this.canAddFirstSku(draft.editor)) {
					this.useMainImageForSku(draft.editor, 0);
				}
			}
		});
		this.root.on("click", "[data-save-and-push]", () => this.saveAndPush());
		this.root.on("click", "[data-ai-prompt]", (event) => this.editAiPrompt(event.currentTarget));
		this.root.on("click", "[data-ai-prepare]", () => this.fillProductsWithAi());
		this.root.on("click", "[data-ai-regenerate]", (event) => this.fillProductsWithAi(this.editorFor(event.currentTarget)));
		this.root.on("change", "[data-ai-model]", () => this.updateButtons());
		this.root.on("click", "[data-preview-prompts]", (event) => {
			event.preventDefault();
			this.previewAiPrompts(event.currentTarget);
		});
		this.root.on("click", "[data-capture-review]", event => {
			event.preventDefault();
			void this.openCaptureReview(event.currentTarget);
		});
		this.root.on("keydown", "[data-capture-review]", event => {
			if (event.key === " ") {
				event.preventDefault();
				event.currentTarget.click();
			}
		});
		this.root.on("click", "[data-discard-draft]", event => this.discardDraft(Number(event.currentTarget.dataset.discardDraft)));
		this.root.on("click", "[data-open-drafts]", event => {
			if (this.working) return;
			const group = event.currentTarget.dataset.openDrafts;
			const open = () => {
				this.showDrafts(this.groupEditors(group)[0]);
				if (group === PENDING_B2B_GROUP) void this.refreshWorkbenchCaptures();
			};
			if (this.selected && this.dirty) return frappe.confirm("放弃尚未保存的编辑？", open);
			open();
		});
		this.root.on("click", "[data-open-image-tasks]", event => this.openImageGroupTask(event.currentTarget.dataset.openImageTasks));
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
			if (name === this.selected) {
				this.activateEditor(this.root.find("[data-detail]"));
				return;
			}
			const open = () => this.loadRecord(name);
			if (this.selected && this.dirty) return frappe.confirm("放弃尚未保存的编辑？", open);
			open();
		});
		this.root.on("input change", "[data-publish]", event => this.markDirty(this.editorFor(event.currentTarget)));
		this.root.on("input change", "[data-manual] input:not([type]), [data-manual] input[type=number], [data-manual] textarea", (event) => {
			event.currentTarget.closest("[data-initial-sku]")?.removeAttribute("data-initial-sku");
			this.markDirty(this.editorFor(event.currentTarget));
		});
		this.root.on("input change", '[data-manual] textarea[name="natural_language"], [data-sku-field="natural_language"]',
			() => this.updateButtons());
		this.root.on("click", "[data-sync-sku-field]", event => this.syncSkuField(event.currentTarget));
		this.root.on("keydown", "[data-sku-measure]", event => this.tabSkuMeasure(event));
		this.root.on("click", "[data-category]", (event) => this.chooseCategory(event.currentTarget));
		this.root.on("click", "[data-add-sku]", (event) => this.addSku(this.editorFor(event.currentTarget)));
		this.root.on("click", "[data-remove-sku]", (event) => {
			const editor = this.editorFor(event.currentTarget);
			if (this.working || this.readonlyCapture(editor)) return;
			this.removeSkuRows(editor, [event.currentTarget.closest("[data-sku-row]")]);
			this.updateButtons();
		});
		this.root.on("change", "[data-upload]", (event) => this.addImages(event.currentTarget));
		this.root.on("paste", "[data-paste-gallery-image]", event => {
			event.preventDefault();
			const input = event.currentTarget;
			const files = Array.from(event.originalEvent.clipboardData?.files || []).filter(file => file.type.startsWith("image/"));
			if (files.length) this.addImageFiles(input.dataset.pasteGalleryImage, files, this.editorFor(input));
			else frappe.show_alert({ message: "请先复制图片，再粘贴到这里。", indicator: "orange" });
		});
		this.root.on("pointerdown", "[data-sort-gallery-image]", event => {
			const pointer = event.originalEvent;
			const card = event.currentTarget;
			const editor = this.editorFor(card);
			if (!pointer.isPrimary || pointer.button !== 0 || this.working || this.readonlyCapture(editor)) return;
			const interactive = event.target.closest("button, a, input, label");
			if (interactive && !interactive.hasAttribute("data-sort-image-preview")) return;
			const group = card.dataset.imageSourceGroup || card.closest("[data-image-group]").dataset.imageGroup;
			const image = this.imagesFor(editor)[group]?.[Number(card.dataset.replaceImage)];
			if (image) this.galleryImageDrag = { group, image, editor, card, pointerId: pointer.pointerId,
				publish: card.hasAttribute("data-publish-image-index"), previewOnly: card.hasAttribute("data-review-preview-card"),
				x: pointer.clientX, y: pointer.clientY, active: false };
		});
		window.addEventListener("pointermove", event => this.moveGalleryImagePointer(event));
		window.addEventListener("pointerup", event => this.finishGalleryImagePointer(event));
		window.addEventListener("pointercancel", event => this.finishGalleryImagePointer(event));
		this.root[0].addEventListener("click", event => {
			if (!this.suppressGalleryClick || !event.detail) return;
			event.preventDefault();
			event.stopImmediatePropagation();
		}, true);
		this.root.on("dragstart", "[data-sort-gallery-image]", event => {
			event.preventDefault();
		});
		this.root.on("click", "[data-pick-images]", (event) => {
			event.currentTarget.parentElement.querySelector("input").click();
		});
		this.root.on("click", "[data-update-sku-image]", event => this.chooseSkuImage(event.currentTarget));
		this.root.on("click", "[data-pick-main-from-product]", event => this.chooseProductImages(event.currentTarget, "main"));
		const mediaDropTargets = "[data-drop-images], [data-shopify-video-card]";
		this.root.on("dragenter dragover", mediaDropTargets, (event) => {
			const transfer = event.originalEvent.dataTransfer;
			if (!Array.from(transfer.types).includes("Files")) return;
			event.preventDefault();
			if (event.currentTarget.hasAttribute("data-shopify-video-card")) event.stopPropagation();
			const blocked = !BATCH_IMAGE_GROUPS.has(event.currentTarget.dataset.dropImages) &&
				(this.working || this.readonlyCapture(this.editorFor(event.currentTarget)));
			transfer.dropEffect = blocked ? "none" : "copy";
			if (!blocked) event.currentTarget.classList.add("is-dragging");
		});
		this.root.on("dragleave drop", mediaDropTargets, (event) => {
			const target = event.currentTarget;
			if (event.type === "dragleave" && target.contains(event.relatedTarget)) return;
			target.classList.remove("is-dragging");
			if (event.type === "drop") {
				if (!event.originalEvent.dataTransfer.types.includes("Files")) return;
				event.preventDefault();
				if (target.hasAttribute("data-shopify-video-card")) {
					event.stopPropagation();
					const editor = this.editorFor(target);
					if (this.working || this.readonlyCapture(editor)) return;
					const files = event.originalEvent.dataTransfer.files;
					if (files.length !== 1 || !/\.(mp4|mov|webm)$/i.test(files[0].name)) {
						return frappe.show_alert({ message: "请一次拖入一个 MP4、MOV 或 WebM 视频。", indicator: "orange" });
					}
					return void this.updateShopifyVideo(editor, files[0]);
				}
				const { dropImages, replaceImage } = target.dataset;
				this.addImageFiles(dropImages, Array.from(event.originalEvent.dataTransfer.files), this.editorFor(target),
					replaceImage == null ? null : Number(replaceImage));
			}
		});
		this.root.on("click", "[data-remove-image]", (event) => {
			const { group, removeImage } = event.currentTarget.dataset;
			const editor = this.editorFor(event.currentTarget);
			this.moveImageToRemoved(editor, group, Number(removeImage));
			this.renderImages(group, editor);
		});
		this.root.on("change", "[data-publish-review]", ({ currentTarget: checkbox }) => {
			const editor = this.editorFor(checkbox);
			const image = this.imagesFor(editor).review?.[Number(checkbox.dataset.publishReview)];
			if (!image || this.working || this.readonlyCapture(editor)) return;
			image.publish_with_detail = checkbox.checked;
			this.updateReviewSelection(editor);
			this.markDirty(editor);
			this.renderImages("detail", editor);
		});
		this.root.on("click", "[data-sync-ozon-gallery]", event => {
			event.preventDefault();
			void this.syncGalleryToOzon(event.currentTarget);
		});
		this.root.on("keydown", "[data-sync-ozon-gallery]", event => {
			if (event.key === " ") {
				event.preventDefault();
				event.currentTarget.click();
			}
		});
		this.root.on("click", "[data-toggle-review-selection]", ({ currentTarget: button }) => {
			const editor = this.editorFor(button);
			const images = this.imagesFor(editor).review || [];
			if (!images.length || this.working || this.readonlyCapture(editor)) return;
			const selectAll = images.some(image => image.publish_with_detail === false);
			for (const image of images) image.publish_with_detail = selectAll;
			this.markDirty(editor);
			this.renderImages("review", editor);
		});
		this.root.on("click", "[data-edit-image]", (event) => this.editDraftImage(event.currentTarget));
		this.root.on("click", "[data-play-main-video]", (event) => {
			event.preventDefault();
			this.openMainVideo(event.currentTarget);
		});
		this.root.on("click", "[data-pick-shopify-video]", ({ currentTarget: button }) => {
			button.closest("figure").querySelector("[data-shopify-video-file]").click();
		});
		this.root.on("change", "[data-shopify-video-file]", ({ currentTarget: input }) => {
			const file = input.files[0];
			input.value = "";
			if (file) void this.updateShopifyVideo(this.editorFor(input), file);
		});
		this.root.on("click", "[data-remove-shopify-video]", ({ currentTarget: button }) => {
			void this.updateShopifyVideo(this.editorFor(button), null);
		});
		this.root.on("change", "[data-skip-shopify-video]", ({ currentTarget: checkbox }) => {
			void this.updateShopifyVideo(this.editorFor(checkbox), null, { skipUpload: checkbox.checked });
		});
		this.root.on("click", "[data-image-to-sku]", (event) => {
			const button = event.currentTarget;
			this.useMainImageForSku(this.editorFor(button), Number(button.dataset.imageToSku));
		});
		this.root.on("change", "[data-store]", () => {
			this.clearShopifyPushConfirmation();
			this.renderStoreLink();
			this.loadCollections();
		});
		this.root.on("change", "[data-collection]", ({ currentTarget: select }) => {
			const fields = select.form.elements;
			const pending = select.value === "pending";
			fields.collection_id.value = pending ? "" : select.value;
			fields.collection_store.value = select.value ? this.root.find("[data-store]").val() : "";
			fields.collection_title.value = pending ? JSON.parse(fields.collection_suggestion.value).title :
				select.value ? select.selectedOptions[0].text : "";
			this.markDirty(this.editorFor(select));
		});
		this.root.on("click", "[data-push]", () => this.push());
		this.root.on("click", "[data-push-now]", () => this.pushScheduledNow());
		this.root.on("click", "[data-verify-shopify]", () => this.verifyShopifyLinks());
		this.root.on("click", "[data-download-product-images]", event => void this.downloadProductImages(event.currentTarget));
		this.root.on("click", "[data-copy-image]", event => {
			if (!this.data?.record.shopify_locked) return;
			event.preventDefault();
			void this.copyProductImage(event.currentTarget.querySelector("img"));
		});
		this.root.on("click", "[data-copy-text]", event => {
			event.preventDefault();
			void this.copyProductText(event.currentTarget);
		});
		this.root.on("click", "[data-copy-value-field]", event => {
			const control = event.currentTarget.querySelector("[data-copy-text]:not([hidden])");
			if (!control || control.contains(event.target)) return;
			event.preventDefault();
			void this.copyProductText(control);
		});
		this.root.on("click", "[data-copy-shopify-link]", event => void this.copyShopifyStorefrontLink(event.currentTarget));
		this.root.on("click", "[data-open-shopify-product]", event => {
			if (!event.ctrlKey && !event.metaKey && !event.shiftKey && !event.altKey) {
				void this.openShopifyProduct(event);
			}
		});
		this.root.on("keydown", "[data-copy-text], [data-copy-shopify-link]", event => {
			if (event.key !== " " && event.key !== "Enter") return;
			event.preventDefault();
			event.currentTarget.click();
		});
		this.root.on("click", "[data-retry-shopify-publication]", event => this.retryShopifyPublication(event.currentTarget));
		this.root.on("click", "[data-delete-product]", () => this.deleteProduct());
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
		this.draftsReady = this.restoreWorkbenchDrafts().then(() => this.restoreImageTasks());
		frappe.realtime.on("fengjing_capture_gallery_sync", ({ doctype, name, group }) => {
			if (doctype === "Fengjing Product Capture") void this.receiveSyncedGallery(name, group);
		});
		frappe.realtime.on("fengjing_b2b_capture", ({ name }) => {
			if (this.root[0]?.isConnected) void this.receiveB2BCapture(name);
		});
		window.addEventListener("beforeunload", event => {
			if ([...this.drafts.values()].some(draft => !draft.removing && draft.savedRevision !== draft.revision)) {
				event.preventDefault();
				event.returnValue = "";
			}
		});
		this.root.on("click", "[data-retry-draft]", event => {
			const draft = this.drafts.get(Number(this.editorFor(event.currentTarget).data("productDraft")));
			if (draft) void this.autosaveDraft(draft);
		});
	}

	fitViewport() {
		const root = this.root[0];
		if (!root.getClientRects().length) return;
		const top = root.getBoundingClientRect().top + window.scrollY;
		root.style.setProperty("--pcap-viewport-top", `${Math.ceil(top)}px`);
	}

	esc(value) { return frappe.utils.escape_html(String(value ?? "")); }

	async editAiPrompt(button) {
		const dialog = $(`
			<dialog class="pcap-prompt-dialog" aria-label="AI提示词">
				<form>
					<h3>AI提示词</h3>
					<fieldset class="pcap-prompt-single" disabled>
						<label>商品资料和 SKU 明细<textarea name="instructions" class="form-control" maxlength="24000"></textarea></label>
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
			form.elements.instructions.value = message?.instructions || "";
			fields.disabled = save.disabled = false;
			status.textContent = "";
			form.elements.instructions.focus();
		} catch {
			status.textContent = "读取失败，请关闭后重试。";
		}
	}

	selectedAiImages(editor) {
		const images = this.imagesFor(editor).main || [];
		return images.slice(0, images.length >= 3 ? 3 : 1);
	}

	skuAiInputs(editor) {
		const groups = this.imagesFor(editor);
		return editor.find("[data-sku-row]").get().map(row => {
			const image = groups[`sku_${row.dataset.skuRow}`]?.[0];
			const original = image?.redraw_original_name || image?.original_name;
			return {
				row,
				sku: row.querySelector("code").textContent,
				image: original ? { name: original } : image,
				natural_language: row.querySelector('[data-sku-field="natural_language"]').value.trim(),
			};
		});
	}

	hasAiData(editor) {
		return Boolean(this.selectedAiImages(editor).length || editor.find('[name="natural_language"]').val()?.trim() ||
			this.skuAiInputs(editor).some(sku => sku.image || sku.natural_language));
	}

	canStartAi(editor) {
		return this.hasAiData(editor) || Boolean(editor.find("[data-sku-row]").length);
	}

	aiSources(editor) {
		const main = this.selectedAiImages(editor);
		const skuImages = this.skuAiInputs(editor).map(sku => sku.image).filter(Boolean);
		const images = [...new Map([...main, ...skuImages].map(image => [aiImageSource(image), image])).values()];
		return { main, images };
	}

	preparedAiImages(editor) {
		const upload = this.aiImageUploads.get(editor[0]);
		if (!upload || upload.store !== this.root.find("[data-store]").val()) return null;
		const { main, images } = this.aiSources(editor);
		const matches = (list, previous) => list.length === previous.length &&
			list.every((image, index) => aiImageSource(image) === aiImageSource(previous[index]));
		return matches(main, upload.main) && matches(images, upload.sources) ? upload : null;
	}

	async prepareAiImages(editor, upload) {
		const { store, runId, sources: images } = upload;
		const draft = this.drafts.get(Number(editor.data("productDraft")));
		const documentName = draft?.record?.name || (!draft && this.data.record.name);
		const status = editor.find("[data-ai-upload-status]");
		for (let start = 0; start < images.length; start += 3) {
			const batch = images.slice(start, start + 3);
			status.text(`正在上传临时缩图（${start}/${images.length}）…`);
			const payload = new FormData();
			payload.set("store", store);
			payload.set("run_id", runId);
			if (documentName) payload.set("document", documentName);
			else payload.set("draft_token", draft.token);
			payload.set("sources", JSON.stringify(batch.map(image => image.name || image.copySourceName || null)));
			for (const image of batch) if (!image.name && !image.copySourceName && image.file) payload.append("images", image.file);
			const reply = await fetch("/api/method/" + this.shopifyApi + "prepare_ai_images", {
				method: "POST", headers: { "X-Frappe-CSRF-Token": frappe.csrf_token }, body: payload,
			});
			const { message, _server_messages } = await reply.json().catch(() => ({}));
			if (!reply.ok || message?.files?.length !== batch.length ||
				!message.files.every(file => /^https:\/\/cdn\.shopify\.com\//.test(file.url))) {
				const messages = JSON.parse(_server_messages || "[]").map(entry => JSON.parse(entry).message);
				throw new Error(messages.join("\n") || "Shopify 没有返回完整的临时图片链接，请重试。");
			}
			upload.files.push(...message.files);
			upload.files_page = message.files_page;
		}
		this.aiImageUploads.set(editor[0], upload);
		return upload;
	}

	async cleanupAiImages(upload) {
		const response = await fetch("/api/method/" + this.shopifyApi + "cleanup_ai_images", {
			method: "POST",
			headers: { "Content-Type": "application/json", "X-Frappe-CSRF-Token": frappe.csrf_token },
			body: JSON.stringify({ store: upload.store, run_id: upload.runId }),
		});
		const { message } = await response.json();
		if (!response.ok || !message?.cleaned) throw new Error("Shopify 临时图清理失败。");
	}

	aiEditors() {
		return this.activeDraft === null ? [] : this.groupEditors(this.activeDraftGroup);
	}

	async aiPromptInputs(editor, upload, collections, regenerate = false) {
		const form = editor.find("[data-manual]")[0];
		const { natural_language, title, title_zh, category_id } = form.elements;
		const skus = this.skuAiInputs(editor).filter(sku => sku.image || sku.natural_language);
		const searchText = [natural_language.value.trim(), title.value.trim(), title_zh.value.trim(),
			...skus.map(sku => sku.natural_language)].filter(Boolean).join("\n");
		const taxonomy = await this.findAiCategories(searchText, regenerate ? "" : category_id.value);
		const { main, images } = upload ? { main: upload.main, images: upload.sources } : this.aiSources(editor);
		const urls = new Map(images.map((image, index) => [
			aiImageSource(image), upload ? upload.files[index].url : `[图片 ${index + 1} 的 Shopify 临时链接]`,
		]));
		return {
			natural_language: natural_language.value.trim() || null,
			title_en: title.value.trim() || null,
			title_zh: title_zh.value.trim() || null,
			image_urls: main.map(image => urls.get(aiImageSource(image))),
			selected_category: taxonomy.selected,
			categories: taxonomy.candidates,
			collections: collections.filter(row => !row.automatic && !isDefaultCollection(row.title)).map(({ id, title }) => ({ id, title })),
			skus: skus.map(({ sku, image, natural_language }) => ({
				sku,
				image_url: image ? urls.get(aiImageSource(image)) || null : null,
				natural_language: natural_language || null,
			})),
		};
	}

	async generateAiContent(model, prompt, urls) {
		const response = await fetch("/api/method/" + this.api + "generate_ai_content", {
			method: "POST",
			headers: { "Content-Type": "application/json", "X-Frappe-CSRF-Token": frappe.csrf_token },
			body: JSON.stringify({ model, prompt, image_urls: urls }),
		});
		const { message, _server_messages } = await response.json().catch(() => ({}));
		if (!response.ok || !message || typeof message !== "object" || Array.isArray(message)) {
			const details = JSON.parse(_server_messages || "[]").map(entry => JSON.parse(entry).message);
			throw new Error(details.join("\n") || "AI 没有返回有效内容，请重试。");
		}
		return message;
	}

	async withAiFillSlot(task) {
		if (this.aiFillActive < AI_FILL_CONCURRENCY) this.aiFillActive++;
		else await new Promise(resolve => this.aiFillWaiters.push(resolve));
		try {
			return await task();
		} finally {
			const next = this.aiFillWaiters.shift();
			if (next) next();
			else this.aiFillActive--;
		}
	}

	async fillProductsWithAi(singleEditor = null) {
		if (this.working || (this.activeDraft !== null && this.imageGroupBusy(this.activeDraftGroup))) return;
		const store = this.root.find("[data-store]").val();
		const model = this.root.find("[data-ai-model]").val();
		const editors = (singleEditor ? [singleEditor] : this.aiEditors()).filter(editor => !this.readonlyCapture(editor));
		if (!store || !model || !editors.length) return;
		let removed = 0;
		for (const editor of editors) {
			const empty = this.skuAiInputs(editor).filter(sku => !sku.image && !sku.natural_language);
			this.removeSkuRows(editor, empty.map(sku => sku.row));
			removed += empty.length;
			if (!editor.find("[data-sku-row]").length) this.useMainImageForSku(editor, 0);
		}
		const removedMessage = removed ? `已移除 ${removed} 个没有图片也没有描述的 SKU。` : "";
		const group = this.drafts.get(Number(editors[0].data("productDraft")))?.group;
		const progress = { type: "fill", done: 0, total: editors.length };
		if (group) this.groupAiRuns.set(group, progress);
		else this.working = true;
		this.updateButtons();
		const groupLease = this.holdDraftGroup(group);
		let succeeded = 0;
		try {
			await groupLease?.ready;
			const ready = editors.filter(editor => this.hasAiData(editor));
			progress.total = ready.length;
			this.updateButtons();
			for (const editor of editors) {
				if (!ready.includes(editor)) editor.find("[data-ai-upload-status]").text("请添加商品或 SKU 的图片或自然语言。");
			}
			if (!ready.length) {
				frappe.show_alert({ message: `${removedMessage}请添加图片或自然语言后再生成。`, indicator: "orange" });
				return;
			}
			const [{ message: prompts }, { message: collections }] = await Promise.all([
				frappe.call({ method: this.api + "get_ai_prompt", type: "GET", args: { sections: 1 } }),
				this.aiCollections(store),
			]);
			const fillProduct = async editor => {
				const status = editor.find("[data-ai-upload-status]");
				const form = editor.find("[data-manual]")[0];
				const draft = this.drafts.get(Number(editor.data("productDraft")));
				const upload = { store, main: [], sources: [], files: [], runId: crypto.randomUUID().replaceAll("-", "") };
				this.aiImageUploads.delete(editor[0]);
				this.aiRuns.delete(editor[0]);
				try {
					if (draft) await this.saveWorkbenchDraft(draft);
					const { main, images } = this.aiSources(editor);
					Object.assign(upload, { main, sources: images });
					await this.prepareAiImages(editor, upload);
					const product = await this.aiPromptInputs(editor, upload, collections, Boolean(singleEditor));
					const run = { upload, product, prompt: this.makeProductPrompt(prompts, product) };
					this.aiRuns.set(editor[0], run);
					status.text("AI 正在生成商品资料和 SKU…");
					const result = await this.generateAiContent(model, run.prompt, upload.files.map(file => file.url));
					if (typeof result.title_en !== "string" || !result.title_en.trim()) {
						throw new Error("AI 未返回英文标题，请重试。");
					}
					let category = product.selected_category || product.categories.find(row => row.id === result.category?.id);
					if (!category) {
						try {
							category = await this.resolveAiCategory(model, result, run, status);
						} catch {
							run.categoryError = true;
						}
					}
					if (!form.isConnected) throw new Error("商品已关闭，请重新打开后再试。");
					const dimensions = this.applyAiResult(editor, result, product, store, category);
					if (draft) await this.saveWorkbenchDraft(draft);
					const saved = draft ? "已写入草稿" : "待保存";
					run.status = category ? `AI 已填写，${saved}。` :
						`AI 已填写，类目待确认，${saved}。`;
					if (product.skus.length) run.status += dimensions
						? `本次识别到 ${dimensions} 项 SKU 尺寸或重量。`
						: "本次没有可填写的 SKU 尺寸或重量。";
					status.text(run.status);
					succeeded++;
				} catch (error) {
					const run = this.aiRuns.get(editor[0]);
					const message = `AI 填写失败：${error.message}`;
					if (run) run.status = message;
					status.text(message);
				} finally {
					if (upload.sources.length) {
						try {
							await this.cleanupAiImages(upload);
							upload.cleaned = true;
						} catch {
							const message = status.text() + " Shopify 临时图清理失败。";
							const run = this.aiRuns.get(editor[0]);
							if (run) run.status = message;
							status.text(message);
						}
					}
				}
			};
			const pending = ready.values();
			const worker = async () => {
				for (const editor of pending) {
					try {
						await this.withAiFillSlot(() => fillProduct(editor));
					} catch (error) {
						editor.find("[data-ai-upload-status]").text(`AI 填写失败：${error.message}`);
					} finally {
						progress.done++;
						this.updateButtons();
					}
				}
			};
			await Promise.allSettled(Array.from({ length: Math.min(AI_FILL_CONCURRENCY, ready.length) }, worker));
			frappe.show_alert({
				message: `已填写 ${succeeded}/${ready.length} 个商品${editors.length > ready.length ? `，跳过 ${editors.length - ready.length} 个缺少资料的商品` : ""}。${removedMessage}`,
				indicator: succeeded === ready.length ? "green" : "orange",
			});
		} catch {
			frappe.show_alert({ message: "提示词或产品系列读取失败，请重试。", indicator: "orange" });
		} finally {
			await groupLease?.release();
			if (group) this.groupAiRuns.delete(group);
			else this.working = false;
			this.updateButtons();
		}
	}

	async resolveAiCategory(model, result, run, status) {
		const terms = Array.isArray(result.category_search_terms)
			? result.category_search_terms.filter(term => typeof term === "string").slice(0, 6) : [];
		const keywords = terms.map(term => term.trim()).filter(Boolean).join("，").slice(0, 400);
		if (!keywords) return null;
		const { candidates } = await this.findAiCategories(keywords);
		if (!candidates.length) return null;
		const exact = candidates.filter(row => terms.some(term =>
			[row.name, row.name_en].some(path => path && [path, path.split(" > ").at(-1)]
				.some(value => value.toLowerCase() === term.trim().toLowerCase()))));
		if (exact.length === 1) return exact[0];
		const product = { ...run.product, title_en: result.title_en, title_zh: result.title_zh };
		run.categoryPrompt = this.makeCategoryPrompt(candidates, keywords, product);
		status.text("AI 正在确认 Shopify 类目…");
		const selection = await this.generateAiContent(model, run.categoryPrompt, product.image_urls);
		return candidates.find(row => row.id === selection.category?.id) || null;
	}

	applyAiResult(editor, result, product, store, category) {
		const fields = editor.find("[data-manual]")[0].elements;
		const assign = (field, value) => {
			if (typeof value === "string" && value.trim()) field.value = value.trim().slice(0, field.maxLength);
		};
		const measurement = raw => {
			const value = typeof raw === "string" && /^(?:\d+(?:\.\d+)?|\.\d+)$/.test(raw.trim()) ? Number(raw) : raw;
			return typeof value === "number" && Number.isFinite(value) && value > 0 && value < 1e12 ? value : null;
		};
		assign(fields.title, result.title_en);
		assign(fields.title_zh, result.title_zh);
		assign(fields.description_en, result.description_en);
		assign(fields.description_zh, result.description_zh);
		assign(fields.seo_title, result.seo?.title);
		assign(fields.seo_title_zh, result.seo?.title_zh);
		assign(fields.seo_description, result.seo?.description);
		assign(fields.seo_description_zh, result.seo?.description_zh);
		const handle = typeof result.seo?.handle === "string" ? result.seo.handle.trim() : "";
		if (handle.length <= fields.seo_handle.maxLength && /^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(handle)) {
			fields.seo_handle.value = handle;
		}
		if (category) this.applyCategory(editor.find("[data-category]")[0], category.id, category.name);
		const series = result.collection;
		if (series?.action === "select") {
			const choice = product.collections.find(row => row.id === series.id);
			if (choice) {
				fields.collection_id.value = choice.id;
				fields.collection_store.value = store;
				fields.collection_title.value = choice.title;
				assign(fields.collection_title_zh, series.title_zh);
			}
		} else if (series?.action === "create" && typeof series.title_en === "string" &&
			series.title_en.trim() && !isDefaultCollection(series.title_en)) {
			fields.collection_id.value = "";
			fields.collection_store.value = store;
			fields.collection_title.value = series.title_en.trim().slice(0, 140);
			fields.collection_suggestion.value = JSON.stringify({ store, title: fields.collection_title.value });
			assign(fields.collection_title_zh, series.title_zh);
		}
		this.renderCollectionChoices(editor);
		const requestedSkus = new Set(product.skus.map(row => row.sku));
		const skuResults = new Map();
		for (const row of Array.isArray(result.skus) ? result.skus : []) {
			if (row && requestedSkus.has(row.sku) && !skuResults.has(row.sku)) skuResults.set(row.sku, row);
		}
		let dimensions = 0;
		editor.find("[data-sku-row]").each((_, card) => {
			const row = skuResults.get(card.querySelector("code").textContent);
			if (!row) return;
			assign(card.querySelector('[data-sku-field="name"]'), row.sku_name_en);
			assign(card.querySelector('[data-sku-field="name_zh"]'), row.sku_name_zh);
			const evidence = Array.isArray(row.dimension_evidence) ? row.dimension_evidence : [];
			for (const [field, key] of [["length", "length_cm"], ["width", "width_cm"], ["height", "height_cm"], ["weight", "weight_kg"]]) {
				const matching = new Set(evidence.filter(item => item?.field === key && typeof item.marking === "string" && item.marking.trim())
					.map(item => measurement(item.value)).filter(value => value !== null));
				const value = measurement(row[key]) ?? (matching.size === 1 ? [...matching][0] : null);
				if (value !== null) {
					card.querySelector(`[data-sku-field="${field}"]`).value = value;
					dimensions++;
				}
			}
			card.removeAttribute("data-initial-sku");
		});
		editor.data("aiFillCompleted", true);
		this.markDirty(editor);
		return dimensions;
	}

	async aiCollections(store) {
		const result = await frappe.call({ method: this.shopifyApi + "list_collections", type: "GET", args: { store } });
		this.collectionChoices.set(store, { rows: result.message });
		this.renderCollectionChoices();
		return result;
	}

	async findAiCategories(text, selected = "") {
		if (!text && !selected) return { selected: null, candidates: [] };
		const { message } = await frappe.call({
			method: this.shopifyApi + "find_ai_category_candidates", type: "POST", args: { text, selected },
		});
		return message;
	}

	makeProductPrompt(prompts, product) {
		const categoryRule = product.selected_category
			? "使用已选类目 selected_category 的 id 和 name，保持原值。"
			: product.categories.length
				? "从 categories 中选出最匹配的细分类目，按原值返回 id 和 name。没有合适的候选就把两项设为 null。"
				: "本次没有候选类目，将 category 的 id 和 name 设为 null。";
		const result = {
			title_en: "",
			title_zh: "",
			description_en: "",
			description_zh: "",
			seo: { title: "", title_zh: "", description: "", description_zh: "", handle: "" },
			category: { id: null, name: null },
			category_search_terms: [],
			collection: { action: "select", id: null, title_en: "", title_zh: "" },
			skus: [{
				sku: "", sku_name_en: null, sku_name_zh: null,
				length_cm: null, width_cm: null, height_cm: null, weight_kg: null,
				dimension_evidence: [],
			}],
		};
		return [
			"# Shopify 商品资料与 SKU 明细\n根据自然语言描述和图片，生成面向美国买家的 Shopify 商品资料及 SKU 明细。本次自然语言描述优先，已有标题仅供参考。商品资料不足时，可从各 SKU 的描述和图片提取共同的商品信息。",
			prompts.instructions?.trim(),
			[
				"## 搜索引擎列表",
				"- seo.title：英文搜索结果页面标题。主要商品关键词靠前，写清商品及其具体特征，建议不超过 60 个字符，上限 70 个字符。",
				"- seo.description：英文元描述。用自然语句概括商品、主要用途和已知卖点，不超过 160 个字符。避免重复标题和无依据的承诺。",
				"- seo.title_zh 和 seo.description_zh：分别将英文页面标题和英文元描述翻译成简体中文，保留产品事实与规格，不添加卖点。标题最多 70 字符，元描述最多 160 字符。",
				"- seo.handle：URL 名称，只填写 /products/ 后面的部分。用简短英文商品关键词，小写英文字母、数字和单个连字符。不含域名、斜杠或查询参数。",
			].join("\n"),
			[
				"## Shopify 类目",
				"- " + categoryRule,
				"- 在 category_search_terms 中返回最多 6 个中英文商品搜索词，供 ERPNext 查找或复核类目。",
			].join("\n"),
			[
				"## Shopify 产品系列",
				"- 商品会自动加入 All Products。请另外选择用途相符的现有系列，返回 action=select 和原始系列 ID。忽略「主页」之类的通用陈列系列。",
				"- 只有没有合适的现有系列时才返回 action=create。用能归纳多款同用途商品的简短英文名称和对应中文，不用单品名称、尺寸或某个 SKU 命名。",
			].join("\n"),
			[
				"## 返回格式",
				"- 仅返回一个 JSON 对象，使用下列字段。输出时省略代码围栏。",
				"- skus 与输入逐条对应，原样返回 SKU 编号。根据该 SKU 自己的 natural_language 或 image_url 生成中英文名称。有描述也有图片时，以用户明确填写的描述为准。",
				"- 只有文字的 SKU 也要生成名称。只填写在该 SKU 描述或图片中明确给出的规格，缺失的规格写 null。输入无 SKU 时，skus 返回空数组。",
				"- 分别核对每个 SKU 的长、宽、高、净重。有哪一项能确认就填哪一项，其余逐项填 null。根据标注线的两端判断是否表示商品该方向的整体外缘；只要是明确的整体尺寸，即使标注‘约’，也填写图示数值并换算单位。齿距、零件尺寸和包装尺寸不写入商品整体尺寸，也不要按像素比例或其他 SKU 推算。",
				"- 先读出 SKU 图中的数字与标注线，再判断长度、宽度、高度或净重。横跨实际出售商品左右最外缘的标线可对应 width_cm，即使图上只标了数字、商品是单独出售的工具头或长高没有标注。遇到同方向的内外两条线，取能确认对应最外缘的那条。",
				"- 在每个 SKU 的 dimension_evidence 中也返回能确认对应整体尺寸或净重的标注。每项用 {\"field\":\"width_cm\",\"marking\":\"图片中的原始标注文字\",\"value\":null} 这样的结构。field 只用 length_cm、width_cm、height_cm 或 weight_kg，value 填换算后的数字。看不清、只有局部尺寸或方向不明时不添加该标注。",
				"",
				"```json",
				JSON.stringify(result, null, 2),
				"```",
			].join("\n"),
			["## 本次输入", "```json", JSON.stringify(product, null, 2), "```"].join("\n"),
		].filter(Boolean).join("\n\n");
	}

	makeCategoryPrompt(candidates, keywords, product) {
		return [
			"根据商品资料，从 categories 中选出最合适、最具体的 Shopify 类目。按原值返回候选的 id 和 name。没有合适的候选时，两项都返回 null。",
			"仅返回 JSON 对象",
			JSON.stringify({ category: { id: null, name: null } }, null, 2),
			"商品和候选类目",
			JSON.stringify({
				search_terms: keywords, natural_language: product.natural_language,
				title_en: product.title_en, title_zh: product.title_zh, image_urls: product.image_urls, categories: candidates,
			}, null, 2),
		].join("\n\n");
	}

	async previewAiPrompts(button) {
		const editor = this.editorFor(button);
		const upload = this.preparedAiImages(editor);
		const dialog = $(`
			<dialog class="pcap-prompt-dialog" aria-label="提示词预览">
				<h3>提示词预览</h3>
				<div class="pcap-prompt-columns">
					<label>第 1 次请求 · 商品资料和 SKU<textarea class="form-control" readonly data-product-prompt></textarea></label>
					<div>
						<label>第 2 次请求 · 类目（需要时）<textarea class="form-control" readonly data-category-prompt></textarea></label>
						<div class="pcap-category-preview-controls" data-category-preview-controls hidden>
							<input type="text" class="form-control" maxlength="400" aria-label="商品搜索词" placeholder="粘贴第 1 次返回的中英文搜索词" data-category-keywords>
							<button type="button" class="btn btn-default" data-find-preview-categories>生成类目预览</button>
						</div>
					</div>
				</div>
				<p role="status">正在拼接提示词…</p>
				<div class="pcap-prompt-actions"><button type="button" class="btn btn-default" data-close-prompt>关闭</button></div>
			</dialog>`).appendTo(this.root)[0];
		dialog.querySelector("[data-close-prompt]").addEventListener("click", () => dialog.close());
		dialog.addEventListener("close", () => {
			dialog.remove();
			if (button.isConnected) button.focus();
		}, { once: true });
		dialog.showModal();
		const status = dialog.querySelector('[role="status"]');
		try {
			const lastRun = this.aiRuns.get(editor[0]);
			const hasRun = Boolean(upload && lastRun?.upload === upload);
			let collectionsUnavailable = false;
			let product, prompt;
			if (hasRun) {
				({ product, prompt } = lastRun);
			} else {
				const store = this.root.find("[data-store]").val();
				const collectionsRequest = async () => {
					if (!store) return [];
					try {
						return this.collectionChoices.get(store)?.rows || (await this.aiCollections(store)).message;
					} catch {
						collectionsUnavailable = true;
						return [];
					}
				};
				const [{ message: prompts }, collections] = await Promise.all([
					frappe.call({ method: this.api + "get_ai_prompt", type: "GET", args: { sections: 1 } }),
					collectionsRequest(),
				]);
				product = await this.aiPromptInputs(editor, upload, collections);
				prompt = this.makeProductPrompt(prompts, product);
			}
			if (!dialog.open) return;
			dialog.querySelector("[data-product-prompt]").value = prompt;
			const followUp = dialog.querySelector("[data-category-prompt]");
			followUp.value = hasRun && lastRun.categoryPrompt ? lastRun.categoryPrompt :
				"本次没有发送第 2 次类目请求。";
			if (!product.selected_category) {
				const search = dialog.querySelector("[data-category-keywords]");
				const build = dialog.querySelector("[data-find-preview-categories]");
				dialog.querySelector("[data-category-preview-controls]").hidden = false;
				build.addEventListener("click", async () => {
					const keywords = search.value.trim();
					if (!keywords) return search.focus();
					build.disabled = true;
					try {
						const { candidates } = await this.findAiCategories(keywords);
						if (!dialog.open) return;
						followUp.value = candidates.length ? this.makeCategoryPrompt(candidates, keywords, product)
							: "没有查到匹配的 Shopify 类目，请换一个更具体的商品名称。";
					} catch {
						followUp.value = "查询 Shopify 类目失败，请重试。";
					} finally {
						build.disabled = false;
					}
				});
			}
			status.textContent = [
				!upload && "预览使用图片链接占位符，执行 AI 填写时会换成 Shopify 临时链接。",
				upload?.cleaned && "本次使用的 Shopify 临时图片已清理。",
				collectionsUnavailable && "暂时无法读取店铺的产品系列。",
				product.categories.length && `第 1 次请求含 ${product.categories.length} 个候选类目。`,
			].filter(Boolean).join(" ");
		} catch {
			status.textContent = "读取提示词或 Shopify 资料失败，请关闭后重试。";
		}
	}

	currentForm() {
		const editor = this.drafts.get(this.activeDraft)?.editor || this.root.find("[data-detail]");
		return editor[0].querySelector("form");
	}

	editorFor(element) { return $(element).closest("[data-product-draft], [data-detail]"); }

	readonlyCapture(editor, { allowImageTasks = false } = {}) {
		const draft = this.drafts.get(Number(editor.data("productDraft")));
		if (draft?.removing || draft?.record?.b2b_upload || this.groupAiRuns.has(draft?.group)
			|| (!allowImageTasks && draft && this.imageDraftBusy(draft.id))) return true;
		return Boolean(editor.is("[data-detail]") && (this.data?.record.shopify_locked ||
			["排队中", "推送中"].includes(this.data?.record.push_status)));
	}

	imagesFor(editor) { return this.drafts.get(Number(editor.data("productDraft")))?.images || this.imageGroups; }

	markDirty(editor) {
		this.clearShopifyPushConfirmation();
		const draft = this.drafts.get(Number(editor.data("productDraft")));
		if (!draft) {
			this.dirty = true;
			return;
		}
		draft.revision++;
		clearTimeout(draft.saveTimer);
		draft.saveTimer = setTimeout(() => this.autosaveDraft(draft), 650);
	}

	async loadOptions() {
		try {
			const { message } = await frappe.call({ method: this.api + "workbench_options", type: "GET" });
			this.workbenchSettings = message.settings || {};
			const stores = message.stores.filter(store => store.available);
			const storeSelect = this.root.find("[data-store]")[0];
			const selectedStore = storeSelect.value;
			storeSelect.replaceChildren(new Option("选择 Shopify 店铺", ""),
				...stores.map(store => new Option(store.alias || store.domain, store.id)));
			storeSelect.value = stores.some(store => store.id === selectedStore) ? selectedStore : stores.length === 1 ? stores[0].id : "";

			this.aiModels = message.models.filter(row => row.provider === "Teamorouter");
			const modelSelect = this.root.find("[data-ai-model]")[0];
			const configuredModel = String(this.workbenchSettings.ai_model || "gpt-6.2-sol").trim().toLowerCase().replaceAll(" ", "-");
			const available = this.aiModels.map(row => ({ id: row.id, name: row.model.toLowerCase().replaceAll(" ", "-") }));
			const defaultModel = available.find(row => row.name === configuredModel) ||
				available.find(row => row.name.startsWith(configuredModel + "-") || row.name.startsWith(configuredModel + "."));
			this.renderAiModelChoices(modelSelect, defaultModel?.id || "");
			this.renderStoreLink();
			this.loadCollections();
		} catch {
			this.root.find("[data-store] option:first").text("Shopify 店铺读取失败");
			this.root.find("[data-ai-model] option:first").text("AI 模型读取失败");
		}
	}

	renderAiModelChoices(select, fallback) {
		const selected = select.value;
		select.replaceChildren(new Option("选择 AI 模型", ""),
			...this.aiModels.map(row => new Option(row.model + " · " + row.provider, row.id)));
		select.value = this.aiModels.some(row => row.id === selected) ? selected : fallback;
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
			const sameStore = store && fields.collection_store.value === store;
			const selected = sameStore ? fields.collection_id.value : "";
			const rows = entry?.rows || [];
			const label = !store ? "请先选择店铺" : entry?.failed ? "产品系列读取失败" :
				entry?.rows ? "选择其他系列" : "读取产品系列…";
			const pending = sameStore && !selected && fields.collection_title.value;
			if (pending && !fields.collection_suggestion.value) {
				fields.collection_suggestion.value = JSON.stringify({ store, title: pending });
			}
			const suggestion = JSON.parse(fields.collection_suggestion.value || "null");
			const options = [new Option(label, ""), ...rows.filter(row => !isDefaultCollection(row.title)).map(row => {
				const option = new Option(row.automatic ? row.title + "（自动归类）" : row.title, row.id);
				option.disabled = row.automatic;
				return option;
			})];
			if (selected && !options.some(option => option.value === selected) && !isDefaultCollection(fields.collection_title.value)) {
				options.push(new Option(fields.collection_title.value || selected, selected));
			}
			let pendingValue = "";
			if (suggestion?.store === store && suggestion.title && !isDefaultCollection(suggestion.title)) {
				const match = options.find(option => option.value && !option.disabled &&
					collectionTitleKey(option.text) === collectionTitleKey(suggestion.title));
				pendingValue = match?.value || "pending";
				if (!match) options.push(new Option(`${suggestion.title}（推送时查找或创建）`, pendingValue));
			}
			select.replaceChildren(...options);
			select.value = pending ? pendingValue :
				options.some(option => option.value === selected) ? selected : "";
			select.disabled = !entry?.rows && !select.value && options.length === 1;
		});
	}

	refresh(force = false) {
		this.clearShopifyPushConfirmation();
		void this.refreshWorkbenchCaptures();
		if (force) this.collectionChoices.clear();
		this.optionsRequest = this.loadOptions();
		this.loadList();
		if (this.selected && (force || !this.dirty) && !this.working) this.loadRecord(this.selected);
	}

	async loadList(statusOnly = false) {
		clearTimeout(this.listPoll);
		const request = ++this.listRequest;
		try {
			const { message } = await frappe.call({
				method: this.api + "list_captures", type: "GET",
				args: { search: this.root.find("[data-search]").val(), page: this.page, include_drafts: 1 },
			});
			if (request !== this.listRequest) return;
			if (message.rows.some(row => ["排队中", "等待重试", "推送中"].includes(row.shopify_push_label))) {
				this.listPoll = setTimeout(() => {
					if (this.root[0].getClientRects().length) this.loadList(true);
				}, message.rows.some(row => ["排队中", "推送中"].includes(row.shopify_push_label) && !row.push_scheduled_at) ? 5000 : 30000);
			}
			if (statusOnly) {
				for (const row of message.rows) this.setListPushLabel(row);
				return;
			}
			this.root.find("[data-list]").html(message.rows.map(row => `
				<button type="button" class="pcap-row" data-record="${this.esc(row.name)}" aria-pressed="${row.name === this.selected ||
					row.name === this.drafts.get(this.activeDraft)?.record?.name}">
					<span class="pcap-row-thumb">${row.thumbnail?.startsWith("/private/files/")
						? `<img src="${this.esc(row.thumbnail)}" loading="lazy" alt="">` : ""}</span>
					<span class="pcap-row-text">
						<strong>${this.esc(row.source_title_zh || row.source_title)}</strong>
						<span class="pcap-row-meta">
							<small>${row.platform === "manual" ? this.esc(row.product_category || "手工商品")
								: [row.platform, row.market, row.source_product_id].map(value => this.esc(value)).join(" · ")}</small>
							${row.workbench_draft ? '<small class="text-muted">草稿</small>' :
								`<small class="pcap-push-label" data-push-label="${this.esc(row.shopify_push_label)}">${this.esc(row.shopify_push_label)}</small>`}
						</span>
						<small class="pcap-push-time" data-list-push-time>${this.esc(this.pushTime(row))}</small>
					</span>
				</button>`
			).join(""));
			this.root.find("[data-pages]").html(message.page > 1 || message.more ? `
				<button type="button" class="btn btn-default btn-sm" data-page="${message.page - 1}" ${message.page <= 1 ? "disabled" : ""}>上一页</button>
				<button type="button" class="btn btn-default btn-sm" data-page="${message.page + 1}" ${!message.more ? "disabled" : ""}>下一页</button>` : "");
		} catch {
			if (!statusOnly && request === this.listRequest) this.root.find("[data-list]").text("读取失败，请刷新重试。");
		}
	}

	setListPushLabel(record) {
		const item = this.root.find("[data-record]").filter((_, row) => row.dataset.record === record.name);
		item.find("[data-push-label]").attr("data-push-label", record.shopify_push_label).text(record.shopify_push_label);
		item.find("[data-list-push-time]").text(this.pushTime(record));
	}

	async loadRecord(name, keepSelection = false) {
		if (keepSelection && name !== this.selected) return;
		const request = ++this.detailRequest;
		this.selected = name;
		if (!keepSelection) {
			this.clearShopifyPushConfirmation();
			clearTimeout(this.poll);
			this.resetImages();
			this.data = null;
			this.root.find("[data-detail]").prop("hidden", false);
			this.root.find("[data-detail]").html('<div class="pcap-empty">正在读取商品…</div>');
			this.activateEditor(this.root.find("[data-detail]"));
		}
		this.root.find("[data-record]").each((_, el) => el.setAttribute("aria-pressed", String(el.dataset.record === name)));
		try {
			const { message } = await frappe.call({ method: this.api + "get_capture", type: "GET", args: { name } });
			if (request !== this.detailRequest) return;
			if (!keepSelection && message.record.workbench_draft) {
				this.mergeWorkbenchCaptures([message]);
				const draft = [...this.drafts.values()].find(row => row.record?.name === name);
				if (!draft) throw new Error("未找到草稿商品组。");
				this.showDrafts(draft.editor);
				this.root.find("[data-record]").filter((_, row) => row.dataset.record === name).attr("aria-pressed", "true");
				return;
			}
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

	pushTime(record) {
		if (record.push_scheduled_at && record.push_retry_count) return `重试 ${record.push_retry_count}/3 · ${record.push_scheduled_at}`;
		if (record.push_scheduled_at) return `计划推送 ${record.push_scheduled_at}`;
		if (record.push_completed_at) return `已推送 ${record.push_completed_at}`;
		if (record.push_legacy_at) return `推送请求 ${record.push_legacy_at}`;
		return "";
	}

	shopifyConnection() {
		return `<div class="pcap-actions" data-shopify-connection hidden>
			<strong data-shopify-lock></strong>
			<span class="pcap-push-time" data-push-time></span>
			<button type="button" class="btn btn-primary btn-sm" data-push-now hidden>立即推送</button>
			<span data-shopify-link></span>
			<button type="button" class="btn btn-default btn-sm" data-verify-shopify>核验 Shopify 状态</button>
			<button type="button" class="btn btn-default btn-sm" data-download-product-images disabled>下载全部图片</button>
			<button type="button" class="btn btn-default btn-sm" data-retry-shopify-publication hidden>重试 Shopify 发布</button>
		</div>`;
	}

	copyTextLabel(label, field) {
		return `<span data-copy-caption>${label}</span><span role="button" tabindex="0" data-copy-text="${field}"
			aria-label="复制${label}" title="点击复制${label}和 Shopify 前台链接" hidden>${label}</span>`;
	}

	copyProductText(control) {
		if (control.hidden) return;
		const value = control.closest("form").elements.namedItem(control.dataset.copyText)?.value;
		if (!value?.trim()) return frappe.show_alert({ message: "这个字段没有内容。", indicator: "orange" });
		const store = this.root.find("[data-copy-shopify-link]").attr("data-copy-shopify-link");
		return store ? this.copyWithShopifyStorefront(control, store, value) : this.copyProductValue(value, control.textContent);
	}

	async copyProductValue(value, label) {
		try {
			await navigator.clipboard.writeText(value);
			frappe.show_alert({ message: `已复制${label}`, indicator: "green" });
		} catch {
			frappe.show_alert({ message: "复制失败，请检查浏览器剪贴板权限。", indicator: "orange" });
		}
	}

	copyShopifyStorefrontLink(control) {
		return this.copyWithShopifyStorefront(control, control.dataset.copyShopifyLink);
	}

	lookupShopifyStorefront(name, store) {
		return frappe.xcall(this.shopifyApi + "get_shopify_storefront_url", { name, store }, "GET")
			.catch(error => ({ error: error?.message }));
	}

	async openShopifyProduct(event) {
		const control = event.currentTarget;
		const name = this.data?.record.name;
		const store = control.dataset.openShopifyProduct;
		if (!name || !store) return;
		const admin = window.open("about:blank", "_blank");
		if (admin) {
			event.preventDefault();
			admin.opener = null;
			admin.location.replace(control.href);
		}
		// Reserve the second tab before the lookup leaves the click gesture.
		const tab = admin && window.open("about:blank", "_blank");
		if (tab) {
			tab.opener = null;
			tab.document.title = "Shopify 商品前台";
			tab.document.body.textContent = "正在读取 Shopify 商品前台链接…";
		}
		const result = await this.lookupShopifyStorefront(name, store);
		if (!/^https:\/\//i.test(result?.url || "")) {
			if (tab && !tab.closed) tab.close();
			frappe.show_alert({ message: this.esc(result?.error || "无法读取 Shopify 商品前台链接。"), indicator: "orange" });
		} else if (tab && !tab.closed) {
			tab.location.replace(result.url);
		} else {
			frappe.msgprint({
				title: "Shopify 商品前台",
				message: `浏览器未能打开第二个标签页。 <a href="${this.esc(result.url)}" target="_blank"
					rel="noopener noreferrer">打开商品前台 ↗</a>`,
			});
		}
	}

	async copyWithShopifyStorefront(control, store, value = null) {
		const record = this.data?.record;
		if (!store || !record || control.hidden || control.hasAttribute("aria-busy")) return;
		control.setAttribute("aria-busy", "true");
		let lookupError;
		try {
			if (!navigator.clipboard?.write || !window.ClipboardItem) throw new Error("当前浏览器无法访问剪贴板。");
			const lookup = this.lookupShopifyStorefront(record.name, store);
			const content = lookup.then(result => {
				const url = result?.url;
				if (!url) {
					lookupError = result?.error || "无法读取 Shopify 商品前台链接。";
					if (value === null) throw new Error(lookupError);
				}
				const text = value === null ? url : url ? `${value.trimEnd()}\n${url}` : value;
				return new Blob([text], { type: "text/plain" });
			});
			await Promise.all([content, navigator.clipboard.write([new ClipboardItem({ "text/plain": content })])]);
			const label = value === null ? "Shopify 商品前台链接" : control.textContent;
			frappe.show_alert({
				message: lookupError ? `已复制${label}。 ${lookupError}` : `已复制${label}${value === null ? "" : "和 Shopify 前台链接"}`,
				indicator: lookupError ? "orange" : "green",
			});
		} catch (error) {
			frappe.show_alert({ message: error.name === "NotAllowedError" ? "复制失败，请检查浏览器剪贴板权限。" :
				error.message || "复制失败，请重试。", indicator: "orange" });
		} finally {
			control.removeAttribute("aria-busy");
		}
	}

	async copyProductImage(image) {
		try {
			if (!navigator.clipboard?.write || !window.ClipboardItem) throw new Error("当前浏览器无法写入图片剪贴板。");
			const png = this.clipboardPng(image);
			await Promise.all([png, navigator.clipboard.write([new ClipboardItem({ "image/png": png })])]);
			frappe.show_alert({ message: "已复制图片", indicator: "green" });
		} catch (error) {
			const message = error.name === "NotAllowedError" ? "复制失败，请检查浏览器剪贴板权限。" :
				error.message || "复制图片失败，请重试。";
			frappe.show_alert({ message, indicator: "orange" });
		}
	}

	async clipboardPng(image) {
		let source = image;
		if (!image.complete || !image.naturalWidth) {
			source = new Image();
			source.src = image.currentSrc || image.src;
			await source.decode();
		}
		const canvas = document.createElement("canvas");
		canvas.width = source.naturalWidth;
		canvas.height = source.naturalHeight;
		canvas.getContext("2d").drawImage(source, 0, 0);
		return new Promise((resolve, reject) => canvas.toBlob(file => file
			? resolve(file) : reject(new Error("图片无法复制。")), "image/png"));
	}

	originalLinkButton(value) {
		const url = (value || "").trim();
		return /^https?:\/\//i.test(url) && URL.canParse(url)
			? `<a class="btn btn-default btn-sm" data-original-link href="${this.esc(url)}" target="_blank" rel="noopener noreferrer">原始链接</a>`
			: '<button type="button" class="btn btn-default btn-sm" data-original-link title="暂无原始链接" disabled>原始链接</button>';
	}

	renderRecord() {
		const { record, images } = this.data;
		if (record.platform === "manual") return this.renderManual();
		const sourcePrice = record.source_currency ? ` · ${this.esc(record.source_currency)} ${this.esc(record.source_price)}` : "";
		this.root.find("[data-detail]").html(`
			<header class="pcap-detail-head"><div><h3>${this.esc(record.source_title)}</h3>
			<small>${this.esc(record.platform)} · ${this.esc(record.market)} · ${this.esc(record.source_product_id)}${sourcePrice}</small></div>
			<div class="pcap-actions">${this.originalLinkButton(record.source_url)}
				<a href="/app/fengjing-product-capture/${encodeURIComponent(record.name)}">原始记录 ↗</a>
				<button type="button" class="btn btn-primary btn-sm" data-save-product disabled>保存商品</button>
				<button type="button" class="btn btn-default btn-sm" data-push>推送到 Shopify</button>
				<button type="button" class="btn btn-default btn-sm" data-delete-product hidden>删除商品</button>
				${this.shopifyConnection()}</div></header>
			<div class="pcap-body">
				<section><h4>采集图片 <small>${images.length} 张</small></h4>
					<div class="pcap-images">${images.map((image, index) => `
							<figure><a href="${this.esc(image.file_url)}" target="_blank" rel="noopener noreferrer" data-copy-image>
								<img src="${this.esc(image.file_url)}" alt="采集图片 ${index + 1}" loading="lazy" data-preview></a>
							<figcaption data-dimensions></figcaption>
							<label data-copy-caption><input type="checkbox" data-image value="${this.esc(image.name)}" ${index < 20 ? "checked" : ""}> 推送</label></figure>
					`).join("") || '<div class="pcap-empty">这款商品暂无已上传图片。</div>'}</div>
				</section>
				<form data-editor>
					<fieldset>
					<h4>Shopify 商品资料</h4>
					<label data-copy-value-field>${this.copyTextLabel("发布标题", "title")}<input class="form-control" name="title" data-publish required maxlength="140" value="${this.esc(record.publish_title)}"></label>
					<label data-copy-value-field>${this.copyTextLabel("发布描述", "description")}<textarea class="form-control" name="description" data-publish rows="5">${this.esc(record.publish_description)}</textarea></label>
					<div class="pcap-fields">
						<label>SKU<input class="form-control" name="sku" data-publish maxlength="140" value="${this.esc(record.publish_sku)}"></label>
						<label>售价（店铺币种）<input class="form-control" name="price" type="number" data-publish min="0" step="0.0001" value="${this.esc(record.publish_price)}"></label>
					</div>
					<div class="pcap-status" role="status" data-status></div>
					</fieldset>
				</form>
			</div>`);
		this.root.find("[data-preview]").each((_, image) => this.showImageSize(image));
		this.patchStatus(this.data);
	}


	trackActiveDraftGroup(group) {
		this.activeGroupSync = (this.activeGroupSync || Promise.resolve()).catch(() => {})
			.then(() => frappe.xcall(this.api + "set_capture_workbench_state", { group, action: "active" }));
		this.activeGroupSync.catch(error => console.warn("商品组同步失败", error));
	}

	holdDraftGroup(group) {
		if (!group) return null;
		const token = crypto.randomUUID().replaceAll("-", "");
		const send = action => frappe.xcall(this.api + "set_capture_workbench_state", { group, action, token });
		const ready = Promise.resolve(this.activeGroupSync).catch(() => {}).then(() => send("busy"));
		let pending = ready;
		const timer = setInterval(() => {
			pending = pending.catch(() => {}).then(() => send("busy"));
			pending.catch(error => console.warn("商品组任务续期失败", error));
		}, 60000);
		return {
			ready,
			async release() {
				clearInterval(timer);
				await pending.catch(() => {});
				await send("idle").catch(error => console.warn("商品组任务释放失败", error));
			},
		};
	}

	mergeWorkbenchCaptures(items) {
		const known = new Map([...this.drafts.values()].filter(draft => draft.record).map(draft => [draft.record.name, draft]));
		let first;
		let updated = false;
		for (const item of items || []) {
			const record = item?.record;
			if (!record?.workbench_draft) continue;
			const group = record.b2b_upload ? PENDING_B2B_GROUP : record.draft_group;
			if (!group) continue;
			const previous = known.get(record.name);
			if (previous) {
				previous.editor.data("gallerySync", record.gallery_sync || null);
				updated = true;
				if (previous.removing || previous.group !== PENDING_B2B_GROUP || record.modified <= previous.record.modified) continue;
				previous.group = group;
				previous.record = record;
				previous.images = { main: [], detail: [], review: [], ...item.image_groups };
				if (!this.draftGroups.has(group)) this.draftGroups.set(group, ++this.draftGroupSequence);
				if (!this.groupEditors(PENDING_B2B_GROUP).length) this.draftGroups.delete(PENDING_B2B_GROUP);
				this.renderManual(item, previous.editor);
				if (this.activeDraft === previous.id) this.activateEditor(previous.editor);
				else previous.editor.prop("hidden", this.activeDraftGroup !== group);
				updated = true;
				continue;
			}
			const draft = this.addWorkbenchDraft(group, item, record.name);
			known.set(record.name, draft);
			draft.editor.prop("hidden", this.activeDraftGroup !== draft.group);
			first ||= draft;
		}
		if (first && !this.working && this.activeDraft === null && !this.selected) {
			this.showDrafts(first.editor);
		}
		if (first || updated) this.updateButtons();
	}

	async receiveB2BCapture(name) {
		try {
			await this.draftsReady;
			const item = await frappe.xcall(this.api + "get_capture", { name }, "GET");
			this.mergeWorkbenchCaptures([item]);
		} catch (error) {
			console.warn("读取新采集商品失败", error);
		}
	}

	async refreshWorkbenchCaptures() {
		try {
			await this.draftsReady;
			const items = await frappe.xcall(this.api + "list_workbench_drafts", {}, "GET");
			this.mergeWorkbenchCaptures(items);
		} catch (error) {
			console.warn("刷新工作台草稿失败", error);
		}
	}

	groupEditors(group) {
		return this.root.find("[data-product-draft]").get().filter(card =>
			this.drafts.get(Number(card.dataset.productDraft))?.group === group).map(card => $(card));
	}

	addWorkbenchDraft(group, data = {}, token = crypto.randomUUID().replaceAll("-", "")) {
		const id = ++this.draftSequence;
		const editor = $("<section>", { class: "pcap-detail", "data-product-draft": id, hidden: true });
		const images = { main: [], detail: [], review: [], ...data.image_groups };
		const draft = { id, group, token, editor, images, record: data.record, revision: 0, savedRevision: -1, removing: false };
		this.drafts.set(id, draft);
		if (!this.draftGroups.has(group)) this.draftGroups.set(group, group === PENDING_B2B_GROUP ? 0 : ++this.draftGroupSequence);
		this.renderManual(data, editor);
		this.root.find("[data-draft-list]").prepend(editor);
		if (draft.record) draft.savedRevision = draft.revision;
		return draft;
	}

	async createDrafts(count, files = [], { newGroup = false, discardEdits = false } = {}) {
		if (!Number.isInteger(count) || count < 1 || count > 100) return frappe.msgprint("一次可以新建 1 至 100 份商品草稿。");
		if (this.selected && this.dirty && !this.working && !discardEdits) {
			return frappe.confirm("放弃尚未保存的编辑？", () => this.createDrafts(count, files, { newGroup, discardEdits: true }));
		}
		if (this.working) return;
		const groupAtDrop = this.activeDraftGroup;
		const busyAtDrop = new Set([...this.groupAiRuns.keys(), ...[...this.draftGroups.keys()].filter(group => this.imageGroupBusy(group))]);
		const keepView = busyAtDrop.has(groupAtDrop) || this.root.find(".pcap-photo-dialog[open]").length > 0;
		await this.draftsReady;
		const isBusy = group => busyAtDrop.has(group) || this.groupAiRuns.has(group) || this.imageGroupBusy(group);
		let group;
		if (!newGroup) {
			group = groupAtDrop || this.activeDraftGroup;
			if (!group || group === PENDING_B2B_GROUP || isBusy(group) || !this.draftGroups.has(group)) {
				group = [...this.draftGroups.keys()].find(key => !isBusy(key) && key !== PENDING_B2B_GROUP);
			}
		}
		group ||= crypto.randomUUID().replaceAll("-", "");
		const drafts = Array.from({ length: count }, (_, index) => {
			const file = files[index];
			const images = { main: file ? [{ file, file_url: URL.createObjectURL(file) }] : [], detail: [] };
			const draft = this.addWorkbenchDraft(group, { image_groups: images });
			draft.creating = true;
			this.showDraftSaveState(draft, "正在新建商品草稿…");
			return draft;
		});
		if (!keepView && !this.working && !this.root.find(".pcap-photo-dialog[open]").length) {
			this.showDrafts(drafts[0].editor);
		}
		this.updateButtons();
		const pending = drafts.values();
		const save = async () => {
			for (const draft of pending) {
				try {
					await this.autosaveDraft(draft);
				} finally {
					draft.creating = false;
					this.updateButtons();
				}
			}
		};
		await Promise.all(Array.from({ length: Math.min(3, count) }, save));
		if (keepView || this.working || this.root.find(".pcap-photo-dialog[open]").length) {
			const saved = drafts.filter(draft => draft.record).length;
			if (saved) frappe.show_alert({message: "已将 " + saved + " 个新草稿加入商品组 " + this.draftGroups.get(group) + "。", indicator: "green"});
		}
	}

	showDraftSaveState(draft, message = "", error = false) {
		draft.editor.find("[data-draft-save-status]").text(message);
		draft.editor.find("[data-retry-draft]").prop("hidden", !error);
	}

	saveWorkbenchDraft(draft, { finalize = false, force = false, cropDetail = false, shopifyBatch = false, updateImages } = {}) {
		clearTimeout(draft.saveTimer);
		const save = async () => {
			if (draft.removing || !this.drafts.has(draft.id)) throw new Error("草稿正在移除。");
			if (!finalize && !force && draft.record && draft.savedRevision === draft.revision) return draft.record;
			const revision = draft.revision;
			this.showDraftSaveState(draft, "正在保存草稿…");
			const form = draft.editor.find("[data-manual]")[0];
			const source = updateImages ? updateImages(draft.images) : draft.images;
			const snapshot = Object.fromEntries(Object.entries(source).map(([group, images]) => [group, [...images]]));
			const result = await this.persistManualProduct(
				this.manualSavePayload(form, { keepDraft: !finalize, groups: snapshot, cropDetail, shopifyBatch }),
			);
			draft.record = { name: result.name, modified: result.modified, ai_fill_completed: result.ai_fill_completed };
			if (result.ai_fill_completed) draft.editor.data("aiFillCompleted", true);
			if (!finalize) {
				for (const [group, images] of Object.entries(snapshot)) {
					const slots = result.image_slots?.[group];
					const stored = result.image_groups?.[group] || [];
					for (const [index, image] of images.entries()) {
						const persisted = stored.find(item => item.name === slots?.[index]) || (!slots && stored[index]);
						if (persisted) {
							const publishWithDetail = image.publish_with_detail ?? persisted.publish_with_detail;
							const publishOrder = image.publish_order;
							Object.assign(image, persisted, {
								file_url: image.file_url || persisted.file_url, publish_with_detail: publishWithDetail, publish_order: publishOrder,
							});
						}
					}
				}
			}
			if (updateImages) draft.images = source;
			draft.savedRevision = revision;
			this.showDraftSaveState(draft);
			return result;
		};
		return this.trackDraftSave([draft], (draft.pendingSave || Promise.resolve()).catch(() => {}).then(save));
	}

	trackDraftSave(drafts, work) {
		const job = work.finally(() => {
			for (const draft of drafts) {
				if (draft.pendingSave === job) draft.pendingSave = null;
			}
			this.updateButtons();
		});
		for (const draft of drafts) draft.pendingSave = job;
		this.updateButtons();
		return job;
	}

	async downloadDraftImages(button) {
		if (button.disabled || this.working || this.groupAiRuns.has(this.activeDraftGroup) || this.imageGroupBusy(this.activeDraftGroup)) return;
		const drafts = this.aiEditors().map(editor => this.drafts.get(Number(editor.data("productDraft"))));
		this.working = true;
		this.updateButtons();
		button.textContent = "正在打包…";
		try {
			for (const draft of drafts) {
				if (!draft.record?.b2b_upload) await this.saveWorkbenchDraft(draft);
			}
			await this.downloadImageArchive("download_draft_images", { names: drafts.map(draft => draft.record.name) });
		} catch (error) {
			frappe.msgprint(error.message || "图片下载失败，请重试。");
		} finally {
			this.working = false;
			button.textContent = "下载图片";
			this.updateButtons();
		}
	}

	async downloadProductImages(button) {
		const current = this.data;
		if (button.disabled || this.working || !current?.record.name) return;
		this.working = true;
		this.updateButtons();
		button.textContent = "正在打包…";
		try {
			const detail = this.root.find("[data-detail]")[0];
			const groups = current.record.platform === "manual"
				? Object.fromEntries([...detail.querySelectorAll("[data-image-group]")]
					.map(({ dataset: { imageGroup } }) => [imageGroup, this.imageGroups[imageGroup] || []]))
				: { captured: current.images || [] };
			const body = new FormData();
			const uploads = new Map();
			const selection = Object.fromEntries(Object.entries(groups).map(([group, images]) => [
				group, images.map(image => {
					const source = aiImageSource(image);
					if (typeof source === "string") return source;
					if (!(source instanceof Blob)) throw new Error("有图片无法读取，请重新打开商品后下载。");
					if (!uploads.has(source)) {
						uploads.set(source, uploads.size);
						body.append("images", source);
					}
					return uploads.get(source);
				}),
			]));
			body.set("name", current.record.name);
			body.set("groups", JSON.stringify(selection));
			await this.downloadImageArchive("download_product_images", body);
		} catch (error) {
			frappe.msgprint(error.message || "图片下载失败，请重试。");
		} finally {
			this.working = false;
			button.textContent = "下载全部图片";
			this.updateButtons();
		}
	}

	async downloadImageArchive(method, payload) {
		const headers = { "X-Frappe-CSRF-Token": frappe.csrf_token };
		const multipart = payload instanceof FormData;
		if (!multipart) headers["Content-Type"] = "application/json";
		const response = await fetch("/api/method/" + this.api.replace(/fengjing_product_capture\.$/, "image_archive.")
			+ method, { method: "POST", headers, body: multipart ? payload : JSON.stringify(payload) });
		if (!response.ok || !response.headers.get("Content-Type")?.startsWith("application/zip")) {
			const data = await response.json().catch(() => ({}));
			const messages = JSON.parse(data._server_messages || "[]").map(message => JSON.parse(message).message);
			throw new Error(messages.join("\n") || "图片打包失败，请重试。");
		}
		const url = URL.createObjectURL(await response.blob());
		const link = Object.assign(document.createElement("a"), { href: url, download: "商品图片.zip" });
		document.body.append(link);
		link.click();
		link.remove();
		setTimeout(() => URL.revokeObjectURL(url), 1000);
	}

	async autosaveDraft(draft) {
		if (draft.removing || !this.drafts.has(draft.id)) return;
		try {
			await this.saveWorkbenchDraft(draft);
		} catch (error) {
			if (!draft.removing) this.showDraftSaveState(draft, error.message || "草稿写入失败。", true);
		} finally {
			this.updateButtons();
		}
	}

	showDrafts(editor) {
		if (!editor?.length) return;
		clearTimeout(this.poll);
		this.detailRequest++;
		this.selected = "";
		this.data = null;
		this.dirty = false;
		this.resetImages();
		this.root.find("[data-record]").attr("aria-pressed", "false");
		this.root.find("[data-detail]").html('<div class="pcap-empty">请选择一款商品。</div>');
		this.activateEditor(editor);
	}

	activateEditor(editor) {
		const activeDraft = Number(editor.data("productDraft")) || null;
		if (Boolean(activeDraft) !== Boolean(this.activeDraft) ||
			(activeDraft && this.drafts.get(activeDraft)?.group !== this.activeDraftGroup)) this.clearShopifyPushConfirmation();
		this.activeDraft = activeDraft;
		if (this.activeDraft) {
			const group = this.drafts.get(this.activeDraft).group;
			if (group !== PENDING_B2B_GROUP && group !== this.activeDraftGroup) this.trackActiveDraftGroup(group);
			this.activeDraftGroup = group;
		}
		this.root.find("[data-product-draft]").each((_, card) => {
			card.hidden = this.drafts.get(Number(card.dataset.productDraft))?.group !== this.activeDraftGroup;
		});
		this.root.find("[data-draft-list]").prop("hidden", this.activeDraft === null);
		this.root.find("[data-detail]").prop("hidden", this.activeDraft !== null);
		this.root.find("[data-product-draft], [data-detail]").removeClass("is-active");
		editor.addClass("is-active");
		this.updateButtons();
	}

	discardDraft(id) {
		const draft = this.drafts.get(id);
		if (this.working || !draft || this.readonlyCapture(draft.editor)) return;
		frappe.confirm("移除这个商品草稿及其图片？", async () => {
			if (this.working || this.readonlyCapture(draft.editor) || this.drafts.get(id) !== draft) return;
			draft.removing = true;
			clearTimeout(draft.saveTimer);
			this.updateButtons();
			try {
				await draft.pendingSave?.catch(() => {});
				if (draft.record) {
					await frappe.xcall(this.api + "discard_workbench_draft", {
						name: draft.record.name, modified: draft.record.modified,
					});
				}
				await this.removeDraft(id);
			} catch (error) {
				draft.removing = false;
				if (draft.group === PENDING_B2B_GROUP) await this.receiveB2BCapture(draft.record.name);
				this.showDraftSaveState(draft, error.message || "移除草稿失败，请刷新后重试。");
				this.updateButtons();
			}
		});
	}

	async removeDraft(id) {
		const draft = this.drafts.get(id);
		if (!draft) return;
		clearTimeout(draft.saveTimer);
		this.releaseImages(draft.images);
		draft.editor.remove();
		this.drafts.delete(id);
		const remaining = this.groupEditors(draft.group);
		if (!remaining.length) {
			this.draftGroups.delete(draft.group);
			for (const task of this.imageEditors.values()) {
				if (task.group !== draft.group || task.reserved.size) continue;
				if (task.editor) task.editor.dispose();
				else this.imageEditors.delete(task.id);
			}
		}
		if (this.activeDraft === id) {
			const next = remaining[0] || this.groupEditors(this.draftGroups.keys().next().value)[0];
			this.activateEditor(next || this.root.find("[data-detail]"));
		} else this.updateButtons();
		if (draft.legacy) {
			try {
				await this.cropDraftStorage("delete", draft.token);
			} catch {
				frappe.show_alert({ message: "旧浏览器草稿副本清理失败。", indicator: "orange" });
			}
		}
	}

	releaseImages(groups) {
		for (const images of Object.values(groups)) {
			for (const image of images) if (image.file) URL.revokeObjectURL(image.file_url);
		}
	}

	removeSkuRows(editor, rows) {
		if (!rows.length) return;
		const groups = this.imagesFor(editor);
		for (const row of rows) {
			const group = `sku_${row.dataset.skuRow}`;
			while (groups[group]?.length) this.moveImageToRemoved(editor, group, 0, false);
			delete groups[group];
			row.remove();
		}
		this.markDirty(editor);
		this.updateMainSkuButtons(editor);
	}

	moveImageToRemoved(editor, group, index, autosave = true) {
		const groups = this.imagesFor(editor);
		const [image] = groups[group].splice(index, 1);
		if (!image) return;
		(groups[REMOVED_IMAGE_PREFIX + group] ??= []).push(image);
		if (autosave) this.markDirty(editor);
	}

	restoreRemovedImage(editor, bucket, image) {
		if (!editor[0]?.isConnected || this.working || this.readonlyCapture(editor)) {
			throw new Error("商品目前无法编辑，请稍后重试。");
		}
		const groups = this.imagesFor(editor);
		const index = groups[bucket]?.indexOf(image) ?? -1;
		if (index < 0) throw new Error("这张图已经恢复，请重新打开审查窗口。");
		const original = bucket.slice(REMOVED_IMAGE_PREFIX.length);
		const same = item => item === image || (image.name ? item.name === image.name : item.file === image.file);
		const destination = original.startsWith("sku_") && (!groups[original] ||
			groups[original].some(item => !same(item))) ? "main" : original;
		const images = groups[destination];
		const added = !images.some(same);
		if (added) images.push(image);
		groups[bucket].splice(index, 1);
		if (!added && image.file && !Object.values(groups).some(items => items.some(item => item.file_url === image.file_url))) {
			URL.revokeObjectURL(image.file_url);
		}
		this.markDirty(editor);
		this.renderImages(destination, editor);
		return { destination, added };
	}

	resetImages() {
		this.hideHoverPreview();
		this.releaseImages(this.imageGroups);
		this.imageGroups = {};
	}

	renderManual(data = this.data, editor = this.root.find("[data-detail]")) {
		const { record = {}, image_groups: groups = {}, sku_rows: skuRows } = data;
		const upload = record.b2b_upload;
		const id = Number(editor.data("productDraft"));
		editor.data("mainVideoUrl", record.main_video_url || "");
		editor.data("shopifyVideoUrl", record.shopify_video_url || "");
		editor.data("shopifyVideoSkipUpload", Boolean(record.shopify_video_skip_upload));
		editor.data("shopifyVideoLimit", record.max_shopify_video_size || 1_000_000_000);
		editor.data("gallerySync", record.gallery_sync || null);
		editor.data("aiFillCompleted", Boolean(record.ai_fill_completed));
		if (!id) this.imageGroups = { main: [], detail: [], review: [], ...groups };
		const imageSection = (group, label) => `
			<section class="pcap-manual-images${group === "review" ? " pcap-review-photos" : ""}" data-sort-image-gallery="${group}">
				<div class="pcap-image-section-header">
					<h4>${label}</h4>
					<input type="text" class="form-control pcap-image-paste" data-paste-gallery-image="${group}"
						placeholder="粘贴图片" aria-label="粘贴图片到${label}" autocomplete="off">
					${group === "review" ? '<button type="button" class="btn btn-default btn-xs" data-toggle-review-selection disabled>全选</button>' : ""}
					${group === "detail" || group === "review" ? `<a href="#" role="button" class="btn btn-default btn-xs pcap-gallery-sync"
						data-sync-ozon-gallery="${group}" aria-disabled="true" tabindex="-1">同步给 Ozon</a>` : ""}
				</div>
				<div class="pcap-images" data-image-group="${group}"></div>
			</section>`;
		editor.html(`
			<header class="pcap-detail-head pcap-manual-head">
				<div class="pcap-actions">
					${this.originalLinkButton(record.source_url)}
					${id ? `<button type="button" class="btn btn-default btn-sm" data-discard-draft="${id}">移除草稿</button>`
						: `<h3>${this.esc(record.source_title)}</h3>`}
					<div class="pcap-product-tools">
						${!id && record.name ? '<button type="button" class="btn btn-primary btn-sm" data-save-product disabled>保存商品</button>' : ""}
						${!id && record.name ? '<button type="button" class="btn btn-default btn-sm" data-push>推送到 Shopify</button>' : ""}
						${upload ? "" : '<button type="button" class="btn btn-default btn-sm" data-ai-regenerate disabled>AI重新生成</button>'}
						<button type="button" class="btn btn-default btn-sm" data-add-sku data-drop-images="new-skus"
							title="点击添加空白 SKU，或拖入图片，每张图片新增一个 SKU" ${upload ? "hidden" : ""} disabled>添加 SKU</button>
					</div>
					${!id && record.name ? '<button type="button" class="btn btn-default btn-sm" data-delete-product hidden>删除商品</button>' : ""}
					${!id && record.name ? this.shopifyConnection() : ""}
				</div>
				${upload ? `<div class="pcap-b2b-upload">
					<strong>${this.esc(upload.title)}</strong>
					<span>${upload.received < upload.expected ? "上传未完成" : "待插件确认"} · ${upload.received}/${upload.expected} 张图 · 可在采集插件继续上传，或移除草稿</span>
				</div>` : ""}
				${!id && record.name ? '<span class="pcap-status" role="status" data-status></span>' : ""}
				<span class="pcap-ai-upload-status" role="status" data-ai-upload-status></span>
				${id ? '<span class="pcap-ai-upload-status" role="status" data-draft-save-status></span><button type="button" class="btn btn-default btn-xs" data-retry-draft hidden>重试保存草稿</button>' : ""}
			</header>
			<form class="pcap-manual" data-manual>
				<fieldset>
					<div class="pcap-editor-columns">
						<section class="pcap-product-info" aria-label="商品信息">
							<div class="pcap-column-header">
								<h4><a href="#" class="pcap-property-title" data-preview-prompts aria-label="商品属性，预览提示词">商品属性</a></h4>
								${id ? "" : '<span role="button" tabindex="0" data-copy-shopify-link aria-label="复制 Shopify 商品前台链接" title="点击复制 Shopify 商品前台链接" hidden>Shopify 链接</span>'}
							</div>
							${imageSection("main", "主图")}
							<div class="pcap-product-fields">
								<label class="pcap-title-en" data-copy-value-field>${this.copyTextLabel("英文标题", "title")}<input class="form-control" name="title" required maxlength="140" value="${this.esc(record.source_title)}"></label>
								<label class="pcap-title-zh">中文标题<input class="form-control" name="title_zh" maxlength="140" value="${this.esc(record.source_title_zh)}"></label>
								<label class="pcap-collection-en"><span>英文产品系列 <small class="pcap-default-collection" title="推送时默认加入">${ALL_PRODUCTS_COLLECTION}</small></span>
									<select data-collection class="form-control"></select>
									<input type="hidden" name="collection_id" value="${this.esc(record.shopify_collection_id)}">
									<input type="hidden" name="collection_store" value="${this.esc(record.shopify_collection_store)}">
									<input type="hidden" name="collection_title" value="${this.esc(record.shopify_collection_title)}">
									<input type="hidden" name="collection_suggestion" value="${this.esc(record.shopify_collection_suggestion)}">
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
								<label class="pcap-description-en" data-copy-value-field>${this.copyTextLabel("英文描述", "description_en")}<textarea class="form-control" name="description_en" maxlength="50000" rows="3">${this.esc(record.description_en)}</textarea></label>
								<label class="pcap-description-zh">中文描述<textarea class="form-control" name="description_zh" maxlength="50000" rows="3">${this.esc(record.description_zh)}</textarea></label>
								<label class="pcap-natural-language">自然语言<textarea class="form-control" name="natural_language" maxlength="50000" rows="3">${this.esc(record.natural_language)}</textarea></label>
							</div>
							${imageSection("detail", "详情图")}
						</section>
						${imageSection("review", "评论图")}
						<section class="pcap-seo">
							<div class="pcap-column-header"><h4><a class="pcap-property-title" href="#" role="button"
								data-capture-review aria-label="搜索引擎列表，审查商品信息" title="审查商品信息">搜索引擎列表</a></h4></div>
							<label data-copy-value-field>${this.copyTextLabel("英文页面标题", "seo_title")}<input class="form-control" name="seo_title" maxlength="70" value="${this.esc(record.seo_title)}"></label>
							<label>中文页面标题<input class="form-control" name="seo_title_zh" maxlength="70" value="${this.esc(record.seo_title_zh)}"></label>
							<label data-copy-value-field>${this.copyTextLabel("英文元描述", "seo_description")}<textarea class="form-control" name="seo_description" maxlength="160" rows="3">${this.esc(record.seo_description)}</textarea></label>
							<label>中文元描述<textarea class="form-control" name="seo_description_zh" maxlength="160" rows="3">${this.esc(record.seo_description_zh)}</textarea></label>
							<label>URL 名称<input class="form-control" name="seo_handle" maxlength="140" pattern="[a-z0-9]+(?:-[a-z0-9]+)*" value="${this.esc(record.seo_handle)}"></label>
						</section>
						<section class="pcap-skus">
							<div class="pcap-column-header"><h4>SKU 明细</h4></div>
							<div data-sku-list role="region" aria-label="SKU 明细，可横向滚动" tabindex="0"></div>
						</section>
					</div>
				</fieldset>
			</form>`);
		this.renderCollectionChoices(editor);
		for (const group of Object.keys(this.imagesFor(editor))) this.renderImages(group, editor);
		const hasLegacySku = !id && (record.publish_sku || (record.publish_price != null && record.publish_price !== ""));
		const legacySku = hasLegacySku ? [{ sku: record.publish_sku, price: record.publish_price }] : [];
		for (const row of skuRows ?? legacySku) {
			const sku = this.addSku(editor, row, groups[`sku_${row.id}`], false);
			if (row.initial_sku) sku.dataset.initialSku = "";
		}
		if (!id && record.name) this.patchStatus(this.data);
	}

	openMainVideo(link) {
		this.hideHoverPreview();
		const title = this.esc(link.dataset.videoTitle || "商品视频");
		const dialog = $(`
			<dialog class="pcap-video-dialog" aria-label="${title}">
				<video controls playsinline preload="metadata" aria-label="${title}"></video>
				<p role="status" hidden>视频加载失败，请刷新后重试。</p>
				<div class="pcap-prompt-actions">
					<a class="btn btn-default" href="${this.esc(link.href)}" download>下载视频</a>
					<button type="button" class="btn btn-default" data-close-video>关闭</button>
				</div>
			</dialog>`).appendTo(this.root)[0];
		const video = dialog.querySelector("video");
		video.addEventListener("error", () => { dialog.querySelector('[role="status"]').hidden = false; });
		dialog.querySelector("[data-close-video]").addEventListener("click", () => dialog.close());
		dialog.addEventListener("close", () => {
			video.pause();
			video.removeAttribute("src");
			video.load();
			dialog.remove();
			if (link.isConnected) link.focus({ preventScroll: true });
		}, { once: true });
		video.src = link.href;
		dialog.showModal();
		void video.play().catch(() => {});
	}

	async syncGalleryToOzon(button) {
		if (this.working || button.getAttribute("aria-disabled") === "true") return;
		const editor = this.editorFor(button);
		const draft = this.drafts.get(Number(editor.data("productDraft")));
		const record = draft?.record || this.data?.record;
		const target = editor.data("gallerySync");
		if (!record?.name || !target?.enabled) return;
		const group = button.dataset.syncOzonGallery;
		this.working = true;
		this.updateButtons();
		let reload = false;
		try {
			const args = { source_type: "Fengjing Product Capture", name: record.name };
			let modified = record.modified;
			if (draft) {
				await this.saveWorkbenchDraft(draft);
				modified = draft.record.modified;
			} else if (this.dirty) {
				const result = await this.persistManualProduct(this.manualSavePayload(editor.find("[data-manual]")[0]));
				modified = record.modified = result.modified;
				this.dirty = false;
				reload = true;
			}
			const result = await frappe.xcall(CAPTURE_GALLERY_SYNC_API + "sync_capture_gallery", {
				...args, group, source_modified: modified, target_name: target.name, target_modified: target.modified,
			});
			target.modified = result.modified;
			frappe.show_alert({ message: `已同步 ${result.count} 张图片到 Ozon。`, indicator: "green" });
		} catch (error) {
			const status = await frappe.xcall(CAPTURE_GALLERY_SYNC_API + "get_gallery_sync_status",
				{ source_type: "Fengjing Product Capture", name: record.name }, "GET").catch(() => null);
			if (status) editor.data("gallerySync", status);
			frappe.msgprint(this.esc(error?.message || status?.reason || "同步失败，请核对商品后重试。"));
		} finally {
			this.working = false;
			if (reload && this.selected === record.name) await this.loadRecord(record.name);
			this.updateButtons();
		}
	}

	async receiveSyncedGallery(name, group) {
		const draft = [...this.drafts.values()].find(item => item.record?.name === name);
		if (draft && !this.working && draft.savedRevision === draft.revision && !this.readonlyCapture(draft.editor)) {
			try {
				const { record, image_groups: groups } = await frappe.xcall(this.api + "get_capture", { name }, "GET");
				if (this.drafts.get(draft.id) !== draft || this.working || this.readonlyCapture(draft.editor)
					|| draft.savedRevision !== draft.revision || record.modified <= draft.record.modified) return;
				for (const key of [group, REMOVED_IMAGE_PREFIX + group]) draft.images[key] = groups[key] || [];
				draft.record.modified = record.modified;
				draft.editor.data("gallerySync", record.gallery_sync);
				this.renderImages(group, draft.editor);
			} catch (error) {
				console.warn("读取同步图片失败", error);
			}
		} else if (!draft && this.selected === name && !this.working && !this.dirty) {
			await this.loadRecord(name);
		}
	}

	async updateShopifyVideo(editor, file, { skipUpload } = {}) {
		const changingUpload = skipUpload !== undefined;
		const restoreCheckbox = () => editor.find("[data-skip-shopify-video]").prop("checked", editor.data("shopifyVideoSkipUpload"));
		if (this.working || this.readonlyCapture(editor)) {
			if (changingUpload) restoreCheckbox();
			return;
		}
		const maxSize = editor.data("shopifyVideoLimit");
		if (file?.size > maxSize) {
			const limit = maxSize >= 1_000_000_000 ? "1 GB" : `${Math.floor(maxSize / 1048576)} MiB`;
			return frappe.msgprint(`视频超过 ${limit} 的上传限制。`);
		}
		const draft = this.drafts.get(Number(editor.data("productDraft")));
		const status = editor.find("[data-shopify-video-status]");
		this.working = true;
		this.updateButtons();
		status.text(changingUpload ? "正在保存上传设置…" : file ? "正在上传独立站视频…" : "正在移除视频…");
		try {
			if (draft) await this.saveWorkbenchDraft(draft);
			const record = draft ? draft.record : this.data?.record;
			if (!record?.name) throw new Error("请先保存商品草稿。");
			const payload = new FormData();
			payload.set("name", record.name);
			payload.set("modified", record.modified);
			if (file) payload.set("video", file);
			else if (changingUpload) payload.set("skip_upload", skipUpload ? "1" : "0");
			else payload.set("remove", "1");
			const response = await fetch("/api/method/" + this.api + "set_shopify_video", {
				method: "POST", headers: { "X-Frappe-CSRF-Token": frappe.csrf_token }, body: payload,
			});
			const data = await response.json().catch(() => ({}));
			if (!response.ok || !data.message?.modified) {
				const messages = JSON.parse(data._server_messages || "[]").map(message => JSON.parse(message).message);
				throw new Error(messages.join("\n") || (response.status === 413 ? "视频超过服务器的上传限制。" : "保存独立站视频失败。"));
			}
			record.modified = data.message.modified;
			record.shopify_video_url = data.message.url;
			record.shopify_video_skip_upload = data.message.skip_upload;
			editor.data("shopifyVideoUrl", data.message.url || "");
			editor.data("shopifyVideoSkipUpload", Boolean(data.message.skip_upload));
			this.renderImages("main", editor);
			const message = data.message.skip_upload ? "推送商品时会跳过独立站视频。"
				: changingUpload ? "已允许随商品上传独立站视频。"
				: file ? "视频将随商品推送到 Shopify。" : "独立站视频已移除。";
			frappe.show_alert({ message, indicator: "green" });
		} catch (error) {
			if (changingUpload) restoreCheckbox();
			frappe.msgprint(this.esc(error.message || (changingUpload ? "保存视频上传设置失败。" : "保存独立站视频失败。")));
		} finally {
			status.empty();
			this.working = false;
			this.updateButtons();
		}
	}

	async openCaptureReview(button) {
		if (this.openingCaptureReview || this.root.find(".pcap-review-dialog").length) return;
		const editor = this.editorFor(button);
		const draft = this.drafts.get(Number(editor.data("productDraft")));
		const record = draft ? draft.record : this.data?.record;
		const form = editor.find("[data-manual]")[0];
		if (!form) return;
		this.openingCaptureReview = true;
		try {
			const { openProductCaptureReview } = await import("/assets/fengjing_app/js/product_capture_review.js?v=4");
			if (!button.isConnected) return;
			const fields = Object.fromEntries([...form.elements].filter(field => field.name)
				.map(field => [field.name, field.value]));
			const cards = form.querySelectorAll("[data-sku-row]");
			const skus = this.manualSkuFields(form).map((sku, index) => ({ ...sku, ...cards[index].dataset }));
			const groups = Object.fromEntries(Object.entries(this.imagesFor(editor)).map(([key, images]) => [key, [...images]]));
			openProductCaptureReview({
				root: this.root[0], button, record: record || {}, fields, skus, groups,
				restore: this.readonlyCapture(editor) ? null : (group, image) => this.restoreRemovedImage(editor, group, image),
				load: record?.name ? () => frappe.xcall(this.api + "get_capture_review", { name: record.name }, "GET") : null,
			});
		} catch {
			frappe.msgprint("商品审查窗口加载失败，请重试。");
		} finally {
			this.openingCaptureReview = false;
		}
	}

	imageFileInput(group, multiple = false) {
		return `<input type="file" data-upload="${group}" accept="image/jpeg,image/png,image/webp,image/gif" ${multiple ? "multiple" : ""} hidden>`;
	}

	syncSkuField(button) {
		const field = button.dataset.syncSkuField;
		if (!SKU_MEASURE_FIELDS.has(field) && field !== "natural_language") return;
		const editor = this.editorFor(button);
		if (this.working || this.readonlyCapture(editor) || button.matches(":disabled")) return;
		const selector = `[data-sku-field="${field}"]`;
		const source = button.closest("[data-sku-row]")?.querySelector(selector);
		if (!source || !source.value.trim() || !source.validity.valid) return;
		let updated = 0;
		for (const input of button.form.querySelectorAll(`[data-sku-row] ${selector}:enabled`)) {
			if (input === source || input.readOnly || input.value === source.value) continue;
			input.value = source.value;
			input.closest("[data-sku-row]").removeAttribute("data-initial-sku");
			updated++;
		}
		if (!updated) return;
		this.markDirty(editor);
		this.updateButtons();
		frappe.show_alert({ message: `已同步到 ${updated} 个 SKU。`, indicator: "green" });
	}

	tabSkuMeasure(event) {
		if (event.key !== "Tab" || event.altKey || event.ctrlKey || event.metaKey) return;
		const source = event.currentTarget;
		const field = source.dataset.skuField;
		if (!SKU_MEASURE_FIELDS.has(field)) return;
		const card = source.closest("[data-sku-row]");
		const selector = `[data-sku-field="${field}"]:enabled`;
		const direction = event.shiftKey ? "previousElementSibling" : "nextElementSibling";
		for (let sibling = card?.[direction]; sibling; sibling = sibling[direction]) {
			const target = sibling.querySelector(selector);
			if (!target || target.readOnly || !target.getClientRects().length) continue;
			event.preventDefault();
			target.focus();
			return;
		}
	}

	addSku(editor, row = {}, images = [], markDirty = true) {
		if (markDirty && (this.working || this.readonlyCapture(editor))) return;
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
		const captionId = name => `pcap-sku-caption-${this.esc(key)}-${name}`;
		const syncCaption = (label, name) => `<button type="button" class="pcap-sku-sync-caption" id="${captionId(name)}"
			data-sync-sku-field="${name}" title="点击将此字段同步到同商品的其他 SKU">${label}</button>`;
		const measure = (label, name) => `<div class="pcap-sku-sync-field">${syncCaption(label, name)}
			<input class="form-control" type="number" min="0" step="any" data-sku-field="${name}" data-sku-measure
				aria-labelledby="${captionId(name)}" value="${this.esc(row[name])}"></div>`;
		const skuCard = $(`
			<section class="pcap-sku" data-sku-row="${key}" data-sku-code="${this.esc(sku)}"
				data-sku-country="${this.esc(country)}" data-sku-quantity="${this.esc(quantity)}">
				<div class="pcap-sku-meta">
					<button type="button" class="btn btn-default btn-xs" data-remove-sku>移除</button>
					<div class="pcap-sku-identifiers">
						<span>编号 <code>${this.esc(sku)}</code></span>
						<span class="pcap-sku-inventory">
							<span>原产国 ${this.esc(country)}</span>
							<span>库存 ${this.esc(quantity)} 件</span>
						</span>
					</div>
				</div>
				<div class="pcap-sku-fields">
					<label>英文SKU名称<input class="form-control" data-sku-field="name" maxlength="140" value="${this.esc(row.name)}"></label>
					<label>中文SKU名称<input class="form-control" data-sku-field="name_zh" maxlength="140" value="${this.esc(row.name_zh)}"></label>
					${number("售价", "price", "0.0001", price)}
					${measure("长度（cm）", "length")}
					${measure("宽度（cm）", "width")}
					${measure("高度（cm）", "height")}
					${measure("重量（kg）", "weight")}
				</div>
				<div class="pcap-sku-notes">${syncCaption("自然语言", "natural_language")}
					<textarea class="form-control" data-sku-field="natural_language" maxlength="1000" rows="2" aria-labelledby="${captionId("natural_language")}"
						placeholder="描述这个 SKU 对应的款式、颜色、规格或配件">${this.esc(row.natural_language)}</textarea></div>
				<div class="pcap-images pcap-sku-image" data-image-group="${group}"></div>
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
		if (button.form.elements.category_id.value) {
			search.val(button.title);
			search[0].title = button.title;
		}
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
			this.applyCategory(button, row.id, row.fullName);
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

	applyCategory(button, id, path) {
		button.form.elements.category.value = path.length <= 140 ? path : path.split(" > ").at(-1).slice(0, 140);
		button.form.elements.category_id.value = id;
		button.title = path;
		button.querySelector("[data-category-label]").textContent = path;
		button.parentElement.querySelector("[data-old-category]")?.remove();
	}

	showImageSize(image) {
		if (!image.matches?.("[data-preview]") || !image.naturalWidth) return;
		image.closest("figure").querySelector("[data-dimensions]").textContent =
			`${image.naturalWidth}x${image.naturalHeight}`;
	}

	hideHoverPreview() {
		this.hoverSource = null;
		this.hoverPreview.hidden = true;
	}

	showHoverPreview() {
		const image = this.hoverSource;
		const { naturalWidth, naturalHeight } = image;
		if (!naturalWidth || !naturalHeight) return;
		const padding = 12;
		const gap = 12;
		const viewportWidth = document.documentElement.clientWidth;
		const viewportHeight = document.documentElement.clientHeight;
		const ratio = naturalWidth / naturalHeight;
		const bounds = image.getBoundingClientRect();
		const isSku = Boolean(image.closest("[data-sku-row]"));
		const leftSpace = bounds.left - gap - padding;
		const rightSpace = viewportWidth - bounds.right - gap - padding;
		const openRight = rightSpace >= leftSpace;
		const availableWidth = isSku ? (openRight ? rightSpace : leftSpace) : viewportWidth - 2 * padding;
		const width = Math.floor(Math.min(700, availableWidth, (viewportHeight - 2 * padding) * ratio));
		if (width <= 0) return;
		const height = width / ratio;
		const skuColumn = image.closest(".pcap-editor-columns").querySelector(".pcap-skus");
		const anchor = isSku
			? (openRight ? bounds.right + gap : bounds.left - gap - width)
			: skuColumn.getBoundingClientRect().left;
		const left = Math.max(padding, Math.min(anchor, viewportWidth - width - padding));
		const top = Math.max(padding, Math.min(bounds.top + (bounds.height - height) / 2, viewportHeight - height - padding));
		const preview = this.hoverPreview;
		preview.src = image.currentSrc || image.src;
		preview.style.width = `${width}px`;
		preview.style.left = `${left}px`;
		preview.style.top = `${top}px`;
		preview.hidden = false;
	}

	photoProducts(group) {
		return this.groupEditors(group).flatMap(editor => {
			const id = Number(editor.data("productDraft"));
			const draft = this.drafts.get(id);
			if (!draft.record || this.readonlyCapture(editor, { allowImageTasks: true })) return [];
			const skus = editor.find("[data-sku-row]").get().map((row, index) => ({
				group: `sku_${row.dataset.skuRow}`,
				label: row.querySelector('[data-sku-field="name_zh"]').value.trim() ||
					row.querySelector('[data-sku-field="name"]').value.trim() || row.dataset.skuCode || `SKU ${index + 1}`,
			}));
			const skuGroups = skus.map(sku => sku.group);
			const labels = { main: "主图", detail: "详情图", review: "评论图" };
			const entries = ["main", ...skuGroups, "detail", "review"].flatMap(key =>
				(draft.images[key] || []).flatMap((image, index) => image.file || image.name || image.copySourceName ? [{
					id, group: key, index, image, label: labels[key] ? `${labels[key]} ${index + 1}` : `SKU ${skuGroups.indexOf(key) + 1}`,
				}] : []));
			const title = editor.find("[name=title_zh]").val().trim() || editor.find("[name=title]").val().trim();
			return [{ id, token: draft.token, capture: draft.record.name, title: title || `新商品 ${id}`, entries, skus }];
		});
	}

	imageGroupBusy(group) {
		return [...this.imageEditors.values()].some(task => task.group === group && task.reserved.size);
	}

	imageDraftBusy(id) {
		return [...this.imageEditors.values()].some(task => [...task.reserved].some(entry => entry.id === id));
	}

	canEditTaskImage(task, entry) {
		const draft = this.drafts.get(entry.id);
		return !this.working && draft?.group === task.group && !this.readonlyCapture(draft.editor, { allowImageTasks: true })
			&& draft.images[entry.group]?.[entry.index] === entry.image
			&& ![...this.imageEditors.values()].some(other => other !== task &&
				[...other.reserved].some(image => image.id === entry.id && image.group === entry.group && image.index === entry.index));
	}

	updateImageTaskNavigation() {
		if (!this.imageEditors.size) return;
		const groups = [...this.draftGroups].map(([key, index]) => ({
			key, label: key === PENDING_B2B_GROUP ? "B2B 上传未完成" : `商品组 ${index}`,
			disabled: ![...this.drafts.values()].some(draft => draft.group === key && draft.record
				&& !this.readonlyCapture(draft.editor, { allowImageTasks: true })
				&& Object.entries(draft.images).some(([bucket, images]) =>
					!bucket.startsWith(REMOVED_IMAGE_PREFIX) && images.length)),
		}));
		for (const task of this.imageEditors.values()) {
			task.editor?.refreshLocks();
			task.editor?.renderNavigation(task.group, groups, [...this.imageEditors.values()].map(other => ({
				id: other.id, label: groups.find(item => item.key === other.group)?.label || "商品组",
				state: other.state, active: task === other,
			})));
		}
	}

	showImageTask(task, preferred) {
		if (!task || this.working) return;
		if (preferred && task.editor && !task.editor.matchesProducts(this.photoProducts(task.group))) {
			task.editor.dispose();
			task.editor = null;
		}
		if (!task.editor) {
			void this.createImageTask(task.group, preferred, task);
			return;
		}
		const current = this.activeImageTask;
		if (current && current !== task && !current.editor.hide()) return;
		this.activeImageTask = task;
		const draft = [...this.drafts.values()].find(draft => draft.group === task.group);
		if (draft && task.group !== this.activeDraftGroup) this.showDrafts(draft.editor);
		task.editor.show(preferred);
		this.updateImageTaskNavigation();
	}

	openImageGroupTask(group) {
		const tasks = [...this.imageEditors.values()].filter(task => task.group === group);
		const task = tasks.find(item => item.reserved.size) || tasks.at(-1);
		if (task) this.showImageTask(task);
		else void this.createImageTask(group);
	}

	editDraftImage(button) {
		const editor = this.editorFor(button);
		if (this.working || this.readonlyCapture(editor, { allowImageTasks: true })) return;
		const id = Number(editor.data("productDraft"));
		const draft = this.drafts.get(id);
		if (!draft) return;
		const preferred = { id, group: button.dataset.group, index: Number(button.dataset.editImage) };
		const idle = [...this.imageEditors.values()].findLast(task =>
			task.group === draft.group && task.state === "编辑中" && !task.reserved.size);
		if (idle) this.showImageTask(idle, preferred);
		else void this.createImageTask(draft.group, preferred);
	}

	async createImageTask(group, preferred, restored) {
		if (this.openingImageEditor || this.working) return;
		this.openingImageEditor = true;
		try {
			const [{ openProductImageEditor }] = await Promise.all([
				import("/assets/fengjing_app/js/product_capture_image_editor.js?v=48"), this.optionsRequest,
			]);
			if (this.working) return;
			const products = this.photoProducts(group);
			const entries = products.flatMap(item => item.entries);
			const task = restored || { id: ++this.imageTaskSequence, group, batch: crypto.randomUUID().replaceAll("-", ""),
				reserved: new Set(), state: "编辑中" };
			const initialRedraw = restored?.jobs?.length ? this.matchRedrawEntries(entries, restored.jobs) : [];
			if (restored) task.reserved = new Set(initialRedraw.map(({ entry }) => entry));
			const selected = initialRedraw[0]?.entry || (preferred && entries.find(entry => entry.id === preferred.id &&
				entry.group === preferred.group && entry.index === preferred.index))
				|| entries.find(entry => this.canEditTaskImage(task, entry)) || entries[0];
			if (!selected) {
				frappe.show_alert({ message: "这个商品组暂无可编辑的图片。", indicator: "orange" });
				this.updateImageTaskNavigation();
				return;
			}
			if (this.activeImageTask && !this.activeImageTask.editor.hide()) return;
			const store = this.root.find("[data-store]").val();
			const release = entry => {
				if (entry) task.reserved.delete(entry);
				else {
					task.reserved.clear();
					task.jobs = [];
				}
				this.updateButtons();
			};
			const canEdit = entry => this.canEditTaskImage(task, entry);
			const detailSelectionKey = `fengjing-detail-crop:${frappe.session.user}:${group}`;
			let detailProductToken;
			try {
				detailProductToken = localStorage.getItem(detailSelectionKey);
			} catch { /* The picker still opens when browser storage is unavailable. */ }
			task.editor = openProductImageEditor({
				root: this.root[0], products, selected, settings: this.workbenchSettings,
				detailProductToken, preferredDetailProductId: preferred?.id, canEdit, initialRedraw,
				onTaskState: state => {
					task.state = state;
					this.updateButtons();
				},
				onTaskSelect: id => this.showImageTask(this.imageEditors.get(id)),
				onGroupSelect: nextGroup => this.openImageGroupTask(nextGroup),
				onNewTask: () => void this.createImageTask(group),
				rememberDetailProduct: token => {
					try {
						localStorage.setItem(detailSelectionKey, token);
					} catch { /* The selected product remains active in this dialog. */ }
				},
				loadSource: image => this.readDraftImage(image, true),
				dropProducts: (files, { clientX, clientY }) => {
					const { left, right, top, bottom } = this.root.find('[data-drop-images="batch-new"]')[0].getBoundingClientRect();
					const newGroup = clientX >= left && clientX <= right && clientY >= top && clientY <= bottom;
					this.addImageFiles(newGroup ? "batch-new" : "batch", files);
				},
				save: (entry, image) => this.saveCroppedDraftImage(entry, image, canEdit),
				saveDetail: (id, originals, files) => this.saveCroppedDetailPages(id, originals, files, canEdit),
				queueRedraw: entries => this.queueImageRedraw(task, entries, store),
				waitRedraw: (job, onState) => this.waitForImageRedraw(task.batch, job, onState),
				loadNewImages: () => /^[0-9a-f]{32}$/.test(group) ? frappe.xcall(
					this.workbenchRedrawApi + "list_new_workbench_redraw_images", { draft_group: group }, "GET") : [],
				newImageUrl: name => this.redrawImageUrl(name) + "&inline=1",
				addNewImage: (image, gallery) => this.addNewRedrawImage(image, gallery),
				forgetRedraw: names => frappe.xcall(this.workbenchRedrawApi + "clear_workbench_redraw", { tasks: JSON.stringify(names) }),
				saveRedraws: changes => this.applyImageRedraws(task.batch, changes, canEdit),
				reserveRedraw: entries => {
					if (!entries.every(canEdit)) return false;
					task.reserved = new Set(entries);
					this.updateButtons();
					return true;
				},
				releaseRedraw: release,
				focusBack: () => {
					if (!preferred) return;
					this.drafts.get(preferred.id)?.editor
						.find(`[data-group="${preferred.group}"][data-edit-image="${preferred.index}"]`)[0]?.focus({ preventScroll: true });
				},
				onClose: ({ saved }) => {
					this.imageEditors.delete(task.id);
					if (this.activeImageTask === task) this.activeImageTask = null;
					this.updateButtons();
					if (saved) frappe.show_alert({ message: "已将重绘图片保存到商品草稿。", indicator: "green" });
				},
			});
			this.imageEditors.set(task.id, task);
			this.activeImageTask = task;
			const draft = this.drafts.get(selected.id);
			if (draft && group !== this.activeDraftGroup) this.showDrafts(draft.editor);
			this.updateImageTaskNavigation();
		} catch {
			this.activeImageTask?.editor.show();
			frappe.msgprint("图片编辑器加载失败，请刷新后重试。");
		} finally {
			this.openingImageEditor = false;
		}
	}

	matchRedrawEntries(entries, rows) {
		const jobs = new Map();
		for (const row of rows) {
			const entry = entries.find(item => this.drafts.get(item.id)?.record?.name === row.capture &&
				item.group === row.gallery && item.index === Number(row.image_index) && item.image.name === row.source);
			if (!entry) continue;
			jobs.set(entry, { ...row, names: [...(jobs.get(entry)?.names || []), row.name] });
		}
		return [...jobs].filter(([, job]) => !(job.status === "ready" && job.options.new_image))
			.map(([entry, job]) => ({ entry, job }));
	}

	async restoreImageTasks() {
		try {
			const rows = await frappe.xcall(this.workbenchRedrawApi + "list_workbench_redraw", {}, "GET");
			const batches = new Map();
			for (const row of rows || []) {
				if (row.status === "failed" && row.message === STOPPED_REDRAW_MESSAGE) continue;
				if (!batches.has(row.batch)) batches.set(row.batch, []);
				batches.get(row.batch).push(row);
			}
			for (const [batch, jobs] of batches) {
				const group = jobs[0].draft_group;
				const matched = this.matchRedrawEntries(this.photoProducts(group).flatMap(product => product.entries), jobs);
				if (!matched.length) continue;
				const states = matched.map(({ job }) => job.status);
				const state = states.some(value => ["queued", "running"].includes(value)) ? "重绘中"
					: states.includes("failed") ? "待重试" : "待保存";
				const id = ++this.imageTaskSequence;
				this.imageEditors.set(id, { id, batch, group, jobs, state, reserved: new Set(matched.map(({ entry }) => entry)) });
			}
			this.updateButtons();
		} catch {
			frappe.show_alert({ message: "暂时无法恢复后台绘图任务，刷新页面可重试。", indicator: "orange" });
		}
	}

	async queueImageRedraw(task, entries, store) {
		if (!store) throw new Error("请先在工作台选择用于暂存原图的 Shopify 店铺。");
		const drafts = new Set(entries.map(({ entry }) => this.drafts.get(entry.id)));
		for (const draft of drafts) await this.saveWorkbenchDraft(draft);
		task.pendingSubmission ||= new Map();
		const pending = entries.map(({ entry, options }) => ({
			entry, options, payload: {
				id: task.pendingSubmission.get(entry) || crypto.randomUUID().replaceAll("-", ""),
				capture: this.drafts.get(entry.id).record.name, gallery: entry.group, index: entry.index,
				source: entry.image.name, ...options,
			},
		}));
		for (const { entry, payload } of pending) task.pendingSubmission.set(entry, payload.id);
		await frappe.xcall(this.workbenchRedrawApi + "queue_workbench_redraw", {
			batch: task.batch, store, jobs: JSON.stringify(pending.map(item => item.payload)),
		});
		this.redrawPolls.delete(task.batch);
		for (const { entry } of pending) task.pendingSubmission.delete(entry);
		return pending.map(({ entry, payload, options }) => ({ entry, job: { name: payload.id, status: "queued", options } }));
	}

	pollImageRedraw(batch) {
		const previous = this.redrawPolls.get(batch);
		if (previous) return previous;
		const poll = frappe.xcall(this.workbenchRedrawApi + "list_workbench_redraw", { batch }, "GET");
		this.redrawPolls.set(batch, poll);
		void poll.finally(() => {
			setTimeout(() => {
				if (this.redrawPolls.get(batch) === poll) this.redrawPolls.delete(batch);
			}, 1500);
		}).catch(() => {});
		return poll;
	}

	redrawImageUrl(name) {
		return "/api/method/" + this.workbenchRedrawApi + "download_workbench_redraw?task=" + encodeURIComponent(name);
	}

	async waitForImageRedraw(batch, job, onState) {
		const deadline = Date.now() + 30 * 60 * 1000;
		while (Date.now() < deadline) {
			const rows = await this.pollImageRedraw(batch).catch(() => null);
			const state = rows?.find(row => row.name === job.name);
			if (rows && !state) throw new Error("这项后台绘图任务已清理。");
			if (state) {
				onState(state);
				if (state.status === "failed") throw new Error(state.message || "重绘失败，请重试。");
				if (state.status === "ready") {
					if (state.message) frappe.show_alert({ message: state.message, indicator: "orange" });
					if (state.options.new_image) return { newImage: { name: state.name, capture: state.capture, modified: state.modified } };
					const response = await fetch(this.redrawImageUrl(job.name), { cache: "no-store", signal: AbortSignal.timeout(30000) });
					const blob = await response.blob();
					if (!response.ok || !/^image\/(png|jpeg|webp)$/.test(blob.type) || !blob.size) {
						throw new Error("结果已保存在后台，暂时无法读取，请重试下载。");
					}
					const extension = { "image/jpeg": "jpg", "image/png": "png", "image/webp": "webp" }[blob.type];
					return { file: new File([blob], `${job.name}-AI重绘.${extension}`, { type: blob.type }) };
				}
			}
			await new Promise(resolve => setTimeout(resolve, 2500));
		}
		throw new Error("后台仍在处理，可稍后继续查看。");
	}

	async addNewRedrawImage(image, gallery) {
		const draft = [...this.drafts.values()].find(item => item.record?.name === image.capture);
		if (!draft || this.working || this.readonlyCapture(draft.editor, { allowImageTasks: true })) {
			throw new Error("商品草稿正在处理或已移除。");
		}
		if (gallery.startsWith("sku_") && [...this.imageEditors.values()].some(task =>
			[...task.reserved].some(entry => entry.id === draft.id && entry.group === gallery))) {
			throw new Error("请先处理这个 SKU 已在进行的重绘。");
		}
		const save = this.saveWorkbenchDraft(draft).then(async () => {
			const result = await frappe.xcall(this.workbenchRedrawApi + "add_new_workbench_redraw_image", {
				task: image.name, gallery, modified: draft.record.modified,
			});
			const saved = new Map((draft.images[gallery] || []).map(file => [file.name, file]));
			draft.images[gallery] = result.images.map(file => saved.get(file.name) || file);
			draft.images[REMOVED_IMAGE_PREFIX + gallery] = result.archived;
			draft.record.modified = result.modified;
			const index = draft.images[gallery].findIndex(file => file.name === result.file);
			this.renderImages(gallery, draft.editor);
			return { index, image: draft.images[gallery][index] };
		});
		return this.trackDraftSave([draft], save);
	}

	async applyImageRedraws(batch, changes, canEdit) {
		const drafts = [...new Set(changes.map(({ entry }) => this.drafts.get(entry.id)))];
		if (drafts.some(draft => !draft?.record)) throw new Error("商品草稿已移除。");
		const save = Promise.all(drafts.map(draft => draft.pendingSave)).then(async () => {
			if (!changes.every(({ entry }) => canEdit(entry))) throw new Error("图片正在其他任务中处理或已更新。");
			const revisions = Object.fromEntries(drafts.map(draft => [draft.record.name, draft.record.modified]));
			const result = await frappe.xcall(this.workbenchRedrawApi + "apply_workbench_redraw", {
				batch, tasks: JSON.stringify(changes.map(({ task }) => task)), revisions: JSON.stringify(revisions),
			});
			const galleries = new Map();
			for (const [index, { entry }] of changes.entries()) {
				const draft = this.drafts.get(entry.id);
				draft.images[entry.group][entry.index] = result.images[index];
				if (entry.image.file_url?.startsWith("blob:")) URL.revokeObjectURL(entry.image.file_url);
				if (!galleries.has(draft)) galleries.set(draft, new Set());
				galleries.get(draft).add(entry.group);
			}
			for (const [draft, groups] of galleries) {
				draft.record.modified = result.revisions[draft.record.name];
				for (const group of groups) this.renderImages(group, draft.editor);
			}
			return result.images;
		});
		return this.trackDraftSave(drafts, save);
	}

	async cropDraftStorage(method, value) {
		const database = await new Promise((resolve, reject) => {
			const open = indexedDB.open("fengjing-product-crop-drafts-" + frappe.session.user, 1);
			open.onupgradeneeded = () => open.result.createObjectStore("drafts", { keyPath: "token" });
			open.onsuccess = () => resolve(open.result);
			open.onerror = () => reject(open.error);
		});
		try {
			return await new Promise((resolve, reject) => {
				const transaction = database.transaction("drafts", method === "getAll" ? "readonly" : "readwrite");
				const store = transaction.objectStore("drafts");
				const request = method === "getAll" ? store.getAll() : store.delete(value);
				transaction.oncomplete = () => resolve(request.result);
				transaction.onabort = () => reject(transaction.error);
			});
		} finally {
			database.close();
		}
	}

	async readDraftImage(image, original = false) {
		const file = (original && image.originalFile) || (!original || !image.original_url ? image.file : null);
		if (file) return file;
		const url = (original && image.original_url) || image.file_url;
		if (!url?.startsWith("/private/files/")) throw new Error("无法读取草稿图片。");
		const response = await fetch(url, { signal: AbortSignal.timeout(30000) });
		const blob = await response.blob();
		if (!response.ok || !blob.type.startsWith("image/")) throw new Error("无法读取草稿图片。");
		return new File([blob], url.split("/").pop(), { type: blob.type });
	}

	async saveCroppedDraftImage(entry, image, canEdit) {
		const saved = await this.saveDraftImageChanges([{
			entry, image: {
				...image,
				replacement: image.file !== image.originalFile,
				copied_from: entry.image.copied_from,
				original_name: entry.image.original_name || entry.image.name,
				redraw_original_name: entry.image.redraw_original_name,
				redrawOriginalFile: entry.image.redrawOriginalFile,
			},
		}], canEdit);
		return saved[0];
	}

	async saveCroppedDetailPages(id, entries, files, canEdit) {
		const draft = this.drafts.get(id);
		const originals = entries.map(entry => entry.image);
		const unchanged = () => draft && entries.every(canEdit) && draft.images.detail.length === originals.length
			&& draft.images.detail.every((image, index) => image === originals[index]);
		if (!unchanged()) throw new Error("详情图正在其他任务中处理或已更新。");
		await this.saveWorkbenchDraft(draft);
		const removedGroup = REMOVED_IMAGE_PREFIX + "detail";
		const detail = files.map(file => ({ file }));
		await this.saveWorkbenchDraft(draft, { force: true, cropDetail: true, updateImages: groups => {
			if (!unchanged()) throw new Error("详情图正在其他任务中处理或已更新。");
			const removed = [...(groups[removedGroup] || []), ...originals];
			return {
				...groups, detail,
				[removedGroup]: [...new Map(removed.map(image => [image.name, image])).values()],
			};
		} });
		this.renderImages("detail", draft.editor);
		this.updateImageTaskNavigation();
		return detail;
	}

	async saveDraftImageChanges(changes, canEdit) {
		const byDraft = new Map();
		const saved = [];
		for (const [index, { entry, image }] of changes.entries()) {
			const draft = this.drafts.get(entry.id);
			if (!draft) throw new Error("商品草稿已移除。");
			if (!byDraft.has(draft)) byDraft.set(draft, []);
			byDraft.get(draft).push({ index, entry, image });
		}
		for (const [draft, edits] of byDraft) {
			await this.saveWorkbenchDraft(draft, { force: true, updateImages: current => {
				const groups = Object.fromEntries(Object.entries(current).map(([group, images]) => [group, [...images]]));
				for (const { index, entry, image } of edits) {
					const existing = current[entry.group]?.[entry.index];
					if (existing?.file === image.file && existing !== entry.image) {
						saved[index] = existing;
						continue;
					}
					if (!canEdit(entry)) throw new Error("图片正在其他任务中处理或已更新。");
					const replacement = { publish_with_detail: entry.image.publish_with_detail, publish_order: entry.image.publish_order, ...image };
					groups[entry.group][entry.index] = saved[index] = replacement;
				}
				return groups;
			} });
			for (const { entry } of edits) {
				if (entry.image.file_url?.startsWith("blob:")) URL.revokeObjectURL(entry.image.file_url);
			}
			for (const group of new Set(edits.map(({ entry }) => entry.group))) this.renderImages(group, draft.editor);
		}
		this.updateImageTaskNavigation();
		return saved;
	}

	async restoreWorkbenchDrafts() {
		try {
			const { message: serverDrafts } = await frappe.call({ method: this.api + "list_workbench_drafts", type: "GET" });
			const existing = new Set();
			for (const data of serverDrafts || []) {
				const group = data.record.b2b_upload ? PENDING_B2B_GROUP : data.record.draft_group;
				if (!group) continue;
				this.addWorkbenchDraft(group, data, data.record.name);
				existing.add(data.record.name);
			}
			const legacy = await this.cropDraftStorage("getAll").catch(() => []);
			let legacyGroup;
			for (const { token, fields, groups, skuRows } of legacy.sort((a, b) => a.savedAt - b.savedAt)) {
				if (existing.has(token)) {
					await this.cropDraftStorage("delete", token).catch(() => {});
					continue;
				}
				legacyGroup ||= crypto.randomUUID().replaceAll("-", "");
				const images = Object.fromEntries(Object.entries(groups).map(([key, items]) => [
					key, items.map(item => ({ ...item, file_url: URL.createObjectURL(item.file) })),
				]));
				const draft = this.addWorkbenchDraft(legacyGroup, {image_groups: images, sku_rows: skuRows}, token);
				draft.legacy = true;
				const form = draft.editor.find("[data-manual]")[0];
				for (const [key, value] of Object.entries(fields)) {
					if (form.elements[key]) form.elements[key].value = value;
				}
				if (fields.category_id) this.applyCategory(form.querySelector("[data-category]"), fields.category_id, fields.category);
				this.renderCollectionChoices(draft.editor);
				await this.autosaveDraft(draft);
				if (draft.record) await this.cropDraftStorage("delete", token).catch(() => {});
			}
			if (!this.selected && this.activeDraft === null && this.drafts.size) {
				const group = [...this.draftGroups.keys()].find(key => key !== PENDING_B2B_GROUP) || PENDING_B2B_GROUP;
				this.showDrafts(this.groupEditors(group)[0]);
			}
		} catch {
			frappe.show_alert({ message: "草稿读取失败，请刷新页面后重试。", indicator: "orange" });
		} finally {
			this.updateButtons();
		}
	}

	detailPublishCards(groups) {
		const review = (groups.review || []).flatMap((image, index) =>
			image.publish_with_detail === false ? [] : [{ image, index, group: "review" }]);
		const detail = (groups.detail || []).map((image, index) => ({ image, index, group: "detail" }));
		const rank = ({ image, group }) => Number.isInteger(image.publish_order) ? image.publish_order :
			group === "review" ? -1 : Number.MAX_SAFE_INTEGER;
		// Store the mixed layout while keeping each gallery's own order authoritative.
		let nextReview = 0, nextDetail = 0;
		return [...review, ...detail].sort((a, b) => rank(a) - rank(b))
			.map(card => card.group === "review" ? review[nextReview++] : detail[nextDetail++]);
	}

	renderImages(group, editor) {
		if (group.startsWith(REMOVED_IMAGE_PREFIX)) return;
		this.hideHoverPreview();
		const label = { main: "主图", detail: "详情图", review: "评论图" }[group] || "SKU 图片";
		const sku = group.startsWith("sku_");
		const groups = this.imagesFor(editor);
		const images = groups[group] || [];
		const editImage = Boolean(editor.data("productDraft"));
		const updateSku = sku ? `<button type="button" class="btn btn-default btn-xs" data-update-sku-image="${group}"
			title="从本商品选择图片">更新</button>` : "";
		const galleryCards = group === "detail" ? this.detailPublishCards(groups)
			: images.map((image, index) => ({ image, index, group }));
		const cards = galleryCards.map(({ image, index, group: source }, position) => {
			const mirror = group === "detail" && source === "review";
			const caption = mirror ? "评论图" : label;
			const preview = `<img src="${this.esc(image.file_url)}" alt="${caption} ${index + 1}" loading="lazy" draggable="false" data-preview>`;
			return `
			<figure ${mirror ? "data-review-preview-card" : `data-drop-images="${group}"`} data-image-source-group="${source}"
				data-replace-image="${index}" ${sku ? "" : "data-sort-gallery-image"}
				${group === "detail" ? `data-publish-image-index="${position}"` : ""}
				title="${mirror ? "评论图，拖动调整上传顺序" : sku ? "拖入一张图片替换" : "拖动卡片排序，或拖入本地图片替换"}">
				${editImage ? `<button type="button" class="pcap-edit-image" data-group="${source}" data-edit-image="${index}"
					${sku ? "" : "data-sort-image-preview"} aria-label="编辑${caption} ${index + 1}">${preview}</button>` :
					`<a href="${this.esc(image.file_url)}" target="_blank" rel="noopener noreferrer" draggable="false" data-copy-image
						${sku ? "" : "data-sort-image-preview"}>${preview}</a>`}
				<figcaption data-dimensions></figcaption>
				${mirror ? '<small class="pcap-review-preview-label">评论图 · 随详情上传</small>' : `<div class="pcap-image-actions">
					<button type="button" class="btn btn-default btn-xs" data-group="${group}" data-remove-image="${index}">移除</button>
					${sku ? `<button type="button" class="btn btn-default btn-xs" data-pick-images="${group}">替换</button>
						${updateSku}${this.imageFileInput(group)}` : ""}
					${group === "main" ? `<button type="button" class="btn btn-default btn-xs" data-image-to-sku="${index}" aria-label="将主图 ${index + 1} 用作 SKU 图片">SKU</button>` : ""}
				</div>`}
				${group === "review" ? `<label class="pcap-review-publish" title="随详情上传，顺序在详情图区调整">
					<input type="checkbox" data-publish-review="${index}" ${image.publish_with_detail === false ? "" : "checked"}> 上传到 Shopify
				</label>` : ""}
			</figure>`;
		}).join("");
		const upload = sku && images.length ? "" : `
			<div class="pcap-image-slot" data-drop-images="${group}">
				<button type="button" data-pick-images="${group}" aria-label="添加${label}">
					<span class="pcap-image-slot-plus" aria-hidden="true">＋</span>
					<span>选择图片</span>
					<small>或拖拽到这里</small>
				</button>
				${group === "main" ? '<button type="button" data-pick-main-from-product aria-haspopup="dialog">从本商品选图</button>' : ""}
				${this.imageFileInput(group, !sku)}
			</div>`;
		const emptySku = sku && upload ? `<div>${upload}<div class="pcap-image-actions">${updateSku}</div></div>` : upload;
		const videoUrl = group === "main" ? editor.data("mainVideoUrl") : "";
		const videoPreview = (url, title) => `
			<a class="pcap-video-preview" href="${this.esc(url)}" data-play-main-video data-video-title="${title}"
				aria-label="播放${title}" aria-haspopup="dialog" draggable="false">
				<video src="${this.esc(url)}" muted playsinline preload="metadata" aria-hidden="true"></video>
				<span aria-hidden="true">▶</span>
			</a>`;
		const mainVideo = videoUrl?.startsWith("/private/files/") ? `
			<figure data-main-video-card>
				${videoPreview(videoUrl, "采集视频")}
				<figcaption>采集视频(不上传)</figcaption>
				<div class="pcap-image-actions">
					<a class="btn btn-default btn-xs" href="${this.esc(videoUrl)}" download draggable="false">下载视频</a>
				</div>
			</figure>` : "";
		const shopifyUrl = group === "main" ? editor.data("shopifyVideoUrl") : "";
		const shopifyVideo = group === "main" ? `
			<figure class="pcap-shopify-video-card" data-main-video-card data-shopify-video-card>
				${shopifyUrl ? `<label class="pcap-shopify-video-skip">
					<input type="checkbox" data-skip-shopify-video ${editor.data("shopifyVideoSkipUpload") ? "checked" : ""}> 不上传
				</label>` : ""}
				${shopifyUrl ? videoPreview(shopifyUrl, "独立站视频") : `
					<button type="button" class="pcap-shopify-video-upload" data-pick-shopify-video>
						<span aria-hidden="true">＋</span>上传独立站视频
						<small>或拖拽视频到这里</small>
					</button>`}
				<input type="file" data-shopify-video-file accept=".mp4,.mov,.webm" hidden>
				${shopifyUrl ? `<figcaption>独立站视频</figcaption><div class="pcap-image-actions">
					<button type="button" class="btn btn-default btn-xs" data-pick-shopify-video>替换</button>
					<button type="button" class="btn btn-default btn-xs" data-remove-shopify-video>移除</button>
				</div>` : ""}
				<small class="pcap-shopify-video-hint pcap-shopify-video-tooltip" role="tooltip">
					${shopifyUrl ? "拖拽视频到此卡片即可替换<br>" : ""}1080 × 1080（1:1）<br>1920 × 1080（16:9）<br>1080 × 1920（9:16）<br>单个最大 1 GB
				</small>
				<small class="pcap-shopify-video-hint" data-shopify-video-status role="status"></small>
			</figure>` : "";
		const grid = editor.find(`[data-image-group="${group}"]`).html(mainVideo + shopifyVideo + cards + emptySku);
		grid.find("[data-preview]").each((_, image) => this.showImageSize(image));
		if (group === "main" || sku) {
			this.updateMainSkuButtons(editor);
		}
		if (group === "review") {
			this.updateReviewSelection(editor);
			return this.renderImages("detail", editor);
		}
		this.updateButtons();
	}

	clearGalleryImageDropMark() {
		this.galleryImageDropMark?.removeAttribute("data-gallery-drop-edge");
		this.galleryImageDropMark = null;
	}

	moveGalleryImagePointer(event) {
		const drag = this.galleryImageDrag;
		if (drag?.pointerId !== event.pointerId) return;
		if (!drag.active) {
			if (!drag.card.isConnected || Math.hypot(event.clientX - drag.x, event.clientY - drag.y) < 6) return;
			drag.active = true;
			drag.card.setPointerCapture(event.pointerId);
			drag.card.classList.add("pcap-gallery-moving");
			this.hideHoverPreview();
		}
		const target = this.galleryImageTarget(drag, event);
		this.clearGalleryImageDropMark();
		if (!target || target.card === drag.card) return;
		this.galleryImageDropMark = target.card || target.gallery.querySelector("[data-image-group]");
		this.galleryImageDropMark.dataset.galleryDropEdge = target.card && !target.after ? "before" : "after";
	}

	galleryImageTarget(drag, event) {
		const element = document.elementFromPoint(event.clientX, event.clientY);
		const gallery = element?.closest("[data-sort-image-gallery]");
		const editor = drag.editor;
		if (!gallery || this.editorFor(gallery)[0] !== editor[0] || this.working || this.readonlyCapture(editor)) return null;
		const group = gallery.dataset.sortImageGallery;
		const groups = this.imagesFor(editor);
		const card = element.closest("[data-sort-gallery-image], [data-main-video-card]");
		if (drag.previewOnly && group !== "detail") return null;
		if (drag.publish && group === "detail") {
			const cards = this.detailPublishCards(groups);
			const from = cards.findIndex(item => item.group === drag.group && item.image === drag.image);
			if (from === -1) return null;
			const position = card?.hasAttribute("data-publish-image-index") ? Number(card.dataset.publishImageIndex) : cards.length;
			const after = from < position;
			return { group, gallery, card, after, publish: true, cards, from, to: Math.min(cards.length, position + Number(after)) };
		}
		const destination = groups[group];
		const source = groups[drag.group];
		const from = source.indexOf(drag.image);
		if (from === -1) return null;
		if (group === "detail" && card?.hasAttribute("data-review-preview-card")) {
			const to = this.detailPublishCards(groups).slice(0, Number(card.dataset.publishImageIndex))
				.filter(item => item.group === "detail").length;
			return { group, gallery, card, after: false, source, destination, from, to };
		}
		const video = card?.hasAttribute("data-main-video-card");
		const target = card && !video ? Number(card.dataset.replaceImage) : null;
		let after = video;
		if (target !== null) {
			if (source === destination) {
				after = from < target;
			} else {
				const bounds = card.getBoundingClientRect();
				after = event.clientX >= bounds.left + bounds.width / 2;
			}
		}
		return { group, gallery, card, after, source, destination, from,
			to: video ? 0 : target === null ? destination.length : target + Number(after) };
	}

	finishGalleryImagePointer(event) {
		const drag = this.galleryImageDrag;
		if (drag?.pointerId !== event.pointerId) return;
		this.galleryImageDrag = null;
		if (!drag.active) return;
		drag.card.classList.remove("pcap-gallery-moving");
		this.clearGalleryImageDropMark();
		if (event.type !== "pointerup") return;
		this.suppressGalleryClick = true;
		setTimeout(() => { this.suppressGalleryClick = false; }, 0);
		const target = this.galleryImageTarget(drag, event);
		if (!target || target.card === drag.card) return;
		if (target.publish) {
			const { cards, from } = target;
			const to = target.to - Number(from < target.to);
			if (from === to) return;
			cards.splice(to, 0, cards.splice(from, 1)[0]);
			for (const [index, card] of cards.entries()) card.image.publish_order = index;
			const groups = this.imagesFor(drag.editor);
			groups.detail = cards.filter(card => card.group === "detail").map(card => card.image);
			const review = cards.filter(card => card.group === "review").map(card => card.image);
			let index = 0;
			groups.review = (groups.review || []).map(image => image.publish_with_detail === false ? image : review[index++]);
			this.markDirty(drag.editor);
			this.renderImages("review", drag.editor);
			return;
		}
		const { group, source, destination, from } = target;
		let { to } = target;
		if (source === destination) {
			if (from < to) to--;
			if (from === to) return;
		} else if (drag.image.name) {
			const duplicate = destination.findIndex(image => image.name === drag.image.name);
			if (duplicate !== -1) {
				destination.splice(duplicate, 1);
				if (duplicate < to) to--;
			}
		}
		source.splice(from, 1);
		if (group !== drag.group) delete drag.image.publish_order;
		destination.splice(to, 0, drag.image);
		this.markDirty(drag.editor);
		if (group !== drag.group) this.renderImages(drag.group, drag.editor);
		this.renderImages(group, drag.editor);
	}

	updateReviewSelection(editor) {
		const images = this.imagesFor(editor).review || [];
		const allSelected = images.length > 0 && images.every(image => image.publish_with_detail !== false);
		editor.find("[data-toggle-review-selection]").text(allSelected ? "取消全选" : "全选").prop("disabled", !images.length);
	}

	skuImageKeys(editor) {
		const groups = this.imagesFor(editor);
		return new Set(Object.entries(groups).filter(([group]) => group.startsWith("sku_"))
			.flatMap(([, images]) => images.flatMap(image => [
				image.copied_from, image.copySourceName, image.name, image.originalFile, image.file,
			].filter(Boolean))));
	}

	updateMainSkuButtons(editor) {
		const keys = this.skuImageKeys(editor);
		const main = this.imagesFor(editor).main || [];
		editor.find("[data-image-to-sku]").each((_, button) => {
			const image = main[Number(button.dataset.imageToSku)];
			button.disabled = keys.has(image?.name) || keys.has(image?.originalFile || image?.file);
			button.title = button.disabled ? "已用作 SKU 图片" : "";
		});
	}

	canAddFirstSku(editor) {
		if (this.readonlyCapture(editor)) return false;
		const image = this.imagesFor(editor).main?.[0];
		const keys = this.skuImageKeys(editor);
		return Boolean(image && !keys.has(image.name) && !keys.has(image.originalFile || image.file) &&
			(editor.find("[data-initial-sku]").length || editor.find("[data-sku-row]").length < MAX_PRODUCT_SKUS));
	}

	useMainImageForSku(editor, index) {
		if (this.working || this.readonlyCapture(editor)) return;
		const groups = this.imagesFor(editor);
		const image = groups.main?.[index];
		const keys = this.skuImageKeys(editor);
		if (!image || keys.has(image.name) || keys.has(image.originalFile || image.file)) return;
		const initial = editor.find("[data-initial-sku]")[0];
		if (!initial && editor.find("[data-sku-row]").length >= MAX_PRODUCT_SKUS) {
			return frappe.msgprint(`一个商品最多可以添加 ${MAX_PRODUCT_SKUS} 个 SKU。`);
		}
		const sku = initial || this.addSku(editor, {}, [], false);
		if (!sku) return;
		this.setSkuImageFromProduct(editor, sku, image);
	}

	setSkuImageFromProduct(editor, sku, image) {
		const group = "sku_" + sku.dataset.skuRow;
		const groups = this.imagesFor(editor);
		while (groups[group].length) this.moveImageToRemoved(editor, group, 0, false);
		groups[group].push(this.copyProductImage(image));
		sku.removeAttribute("data-initial-sku");
		this.markDirty(editor);
		this.renderImages(group, editor);
	}

	copyProductImage(image) {
		const source = image.name || image.copySourceName;
		return {
			...image, name: undefined, copySourceName: source, publish_order: undefined,
			copyToken: crypto.randomUUID().replaceAll("-", ""), copied_from: image.copied_from || source,
			file_url: image.file && image.file_url.startsWith("blob:") ? URL.createObjectURL(image.file) : image.file_url,
		};
	}

	chooseSkuImage(control) {
		this.chooseProductImages(control, control.dataset.updateSkuImage);
	}

	chooseProductImages(control, target) {
		const editor = this.editorFor(control);
		const main = target === "main";
		const sku = control.closest("[data-sku-row]");
		if ((!main && !sku) || this.working || this.readonlyCapture(editor)) return;
		const groups = this.imagesFor(editor);
		const names = { main: "主图", detail: "详情图", review: "评论图" };
		const skuPictures = editor.find("[data-sku-row]").get().map(row => "sku_" + row.dataset.skuRow);
		const galleries = [...Object.keys(names), ...skuPictures].filter(group => group !== target && groups[group]?.length);
		if (!galleries.length) {
			return frappe.show_alert({ message: "这件商品还没有其他可选图片。", indicator: "orange" });
		}
		this.hideHoverPreview();
		const dialog = document.createElement("dialog");
		dialog.className = "pcap-sku-image-picker";
		dialog.setAttribute("aria-label", "选择本商品的图片");
		dialog.innerHTML = `
			<header><h3>选择本商品的图片</h3><button type="button" class="btn btn-default btn-sm" autofocus>关闭</button></header>
			<div class="pcap-sku-picker-galleries"></div>
			${main ? '<footer><button type="button" class="btn btn-primary btn-sm" data-add-picked-images disabled>添加到主图</button></footer>' : ""}`;
		const galleryList = dialog.querySelector(".pcap-sku-picker-galleries");
		const add = dialog.querySelector("[data-add-picked-images]");
		const selected = new Map();
		const apply = entries => {
			const current = this.imagesFor(editor);
			if (!control.isConnected || (sku && !sku.isConnected) || this.working || this.readonlyCapture(editor) ||
				!current[target] || entries.some(([image, group]) => !current[group]?.includes(image))) {
				frappe.show_alert({ message: "商品图片已变更，请重新打开选择。", indicator: "orange" });
			} else if (main) {
				current.main.push(...entries.map(([image]) => this.copyProductImage(image)));
				this.markDirty(editor);
				this.renderImages("main", editor);
			} else {
				this.setSkuImageFromProduct(editor, sku, entries[0][0]);
			}
			dialog.close();
		};
		add?.addEventListener("click", () => { if (selected.size) apply([...selected]); });
		for (const group of galleries) {
			const section = document.createElement("section");
			const heading = document.createElement("h4");
			heading.textContent = names[group] || `SKU ${skuPictures.indexOf(group) + 1}`;
			const choices = document.createElement("div");
			for (const [index, image] of groups[group].entries()) {
				const label = `${heading.textContent} · ${index + 1}`;
				const pick = document.createElement("button");
				pick.type = "button";
				if (main) pick.setAttribute("aria-pressed", "false");
				const photo = new Image();
				photo.src = image.file_url;
				photo.alt = "";
				photo.loading = "lazy";
				const caption = document.createElement("span");
				caption.textContent = label;
				pick.append(photo, caption);
				pick.addEventListener("click", () => {
					if (!main) return apply([[image, group]]);
					const checked = !selected.delete(image);
					if (checked) selected.set(image, group);
					pick.setAttribute("aria-pressed", String(checked));
					add.disabled = !selected.size;
					add.textContent = selected.size ? `添加到主图（${selected.size}）` : "添加到主图";
				});
				choices.append(pick);
			}
			section.append(heading, choices);
			galleryList.append(section);
		}
		dialog.querySelector("header button").addEventListener("click", () => dialog.close());
		dialog.addEventListener("close", () => {
			dialog.remove();
			const picker = main ? editor.find("[data-pick-main-from-product]")[0] : sku.querySelector("[data-update-sku-image]");
			picker?.focus({ preventScroll: true });
		}, { once: true });
		this.root[0].append(dialog);
		dialog.showModal();
	}

	addImages(input) {
		const files = Array.from(input.files);
		input.value = "";
		this.addImageFiles(input.dataset.upload, files, this.editorFor(input));
	}

	addImageFiles(group, files, editor, replaceIndex = null) {
		const newProducts = BATCH_IMAGE_GROUPS.has(group);
		if (!files.length || (!newProducts && (this.working || this.readonlyCapture(editor)))) return;
		if (files.some(file => !/\.(jpe?g|png|webp|gif)$/i.test(file.name) && !/^image\/(jpeg|png|webp|gif)$/.test(file.type))) {
			return frappe.msgprint("图片支持 JPG、PNG、WebP 和 GIF。");
		}
		if (newProducts) return this.createDrafts(files.length, files, { newGroup: group === "batch-new" });
		const groups = this.imagesFor(editor);
		const addSkus = group === "new-skus";
		if (addSkus) {
			if (editor.find("[data-sku-row]").length + files.length > MAX_PRODUCT_SKUS) {
				return frappe.msgprint(`一个商品最多可以添加 ${MAX_PRODUCT_SKUS} 个 SKU。`);
			}
		} else if (!groups[group]) {
			return;
		}
		const sku = group.startsWith("sku_");
		const replace = replaceIndex !== null;
		if (replace && !groups[group][replaceIndex]) return;
		if ((sku || replace) && files.length !== 1) return frappe.msgprint("每次只能用一张图片替换。");
		const pending = new Set(files);
		for (const images of Object.values(groups)) {
			for (const image of images) if (image.file && !image.name) pending.add(image.file);
		}
		if (pending.size > 20) return frappe.msgprint("每次最多上传 20 张图片。");
		const images = files.map(file => ({ file, file_url: URL.createObjectURL(file) }));
		if (addSkus) {
			for (const image of images) this.addSku(editor, {}, [image], false);
			this.markDirty(editor);
			return;
		}
		if (replace) {
			const previous = groups[group][replaceIndex];
			images[0].publish_order = previous.publish_order;
			images[0].publish_with_detail = previous.publish_with_detail;
			this.moveImageToRemoved(editor, group, replaceIndex, false);
			images[0].replacement = true;
		} else if (sku) {
			while (groups[group].length) this.moveImageToRemoved(editor, group, 0, false);
		}
		if (sku) {
			editor.find(`[data-sku-row="${group.slice(4)}"]`).removeAttr("data-initial-sku");
		}
		groups[group].splice(replaceIndex ?? groups[group].length, 0, ...images);
		this.markDirty(editor);
		this.renderImages(group, editor);
	}

	manualSkuFields(form) {
		return [...form.querySelectorAll("[data-sku-row]")].map(element => ({
			id: element.dataset.skuRow,
			initial_sku: element.hasAttribute("data-initial-sku"),
			...Object.fromEntries([...element.querySelectorAll("[data-sku-field]")]
				.map(field => [field.dataset.skuField, field.value.trim()])),
		}));
	}

	manualSavePayload(form, { keepDraft = false, groups, cropDetail = false, shopifyBatch = false } = {}) {
		const editor = this.editorFor(form);
		const draft = this.drafts.get(Number(editor.data("productDraft")));
		const product = Object.fromEntries([...form.elements].filter(field => field.name).map(field => [field.name, field.value]));
		product.ai_fill_completed = editor.data("aiFillCompleted") === true;
		const record = draft ? draft.record : this.data?.record;
		if (record) Object.assign(product, { name: record.name, modified: record.modified });
		if (keepDraft) Object.assign(product, { keep_draft: true, draft_group: draft.group, draft_token: draft.token });
		if (cropDetail) product.crop_detail = true;
		if (shopifyBatch) product.shopify_batch = true;
		const payload = new FormData();
		product.sku_rows = this.manualSkuFields(form);
		const skuGroups = new Set(product.sku_rows.map(row => "sku_" + row.id));
		const uploadIndices = new Map();
		const originals = new Map();
		const source = (name, file) => {
			if (name) return name;
			if (!file) return null;
			if (!originals.has(file)) {
				originals.set(file, originals.size);
				payload.append("redraw_originals", file);
			}
			return originals.get(file);
		};
		product.image_upload_groups = {};
		product.image_order = {};
		product.image_edits = {};
		const replacements = {};
		for (const [group, images] of Object.entries(groups || this.imagesFor(editor))) {
			if (group.startsWith("sku_") && !skuGroups.has(group)) continue;
			product[group + "_images"] = [];
			const groupUploads = product.image_upload_groups[group] = [];
			const groupOrder = product.image_order[group] = [];
			product.image_edits[group] = [];
			for (const image of images) {
				const existing = image.name || image.copySourceName;
				let slot;
				if (existing) {
					product[group + "_images"].push(existing);
					slot = existing;
				} else if (image.file) {
					if (!uploadIndices.has(image.file)) {
						uploadIndices.set(image.file, uploadIndices.size);
						payload.append("images", image.file);
					}
					const upload = uploadIndices.get(image.file);
					if (!groupUploads.includes(upload)) groupUploads.push(upload);
					slot = groupUploads.indexOf(upload);
					if (image.replacement && !group.startsWith(REMOVED_IMAGE_PREFIX)) {
						(replacements[group] ??= []).push(slot);
					}
				} else continue;
				groupOrder.push(!image.name && image.copyToken ? { copy: image.copyToken, source: slot } : slot);
				product.image_edits[group].push({
					copied_from: image.copied_from,
					original_name: source(image.original_name, image.originalFile),
					redraw_original_name: source(image.redraw_original_name, image.redrawOriginalFile),
					crop: image.crop,
					publish_with_detail: image.publish_with_detail,
					publish_order: image.publish_order,
				});
			}
		}
		if (Object.keys(replacements).length) product.image_replacements = replacements;
		payload.set("product", JSON.stringify(product));
		return payload;
	}

	async persistManualProduct(payload) {
		const response = await fetch("/api/method/" + this.api + "save_manual_product", {
			method: "POST", headers: { "X-Frappe-CSRF-Token": frappe.csrf_token }, body: payload,
			signal: AbortSignal.timeout(90000),
		});
		const data = await response.json().catch(() => ({}));
		if (!response.ok || !data.message?.name) {
			const messages = JSON.parse(data._server_messages || "[]").map(message => JSON.parse(message).message);
			throw new Error(messages.join("\n") || "请检查必填信息和上传的图片。");
		}
		return data.message;
	}

	async finishDraftSave(draftId) {
		await this.removeDraft(draftId);
		clearTimeout(this.timer);
		this.page = 1;
		this.root.find("[data-search]").val("");
	}

	async saveManual(form) {
		if (this.working || this.readonlyCapture(this.editorFor(form))) return;
		const draftId = Number(this.editorFor(form).data("productDraft"));
		const draft = this.drafts.get(draftId);
		if (draft && (!draft.record || draft.removing)) return;
		this.working = true;
		this.updateButtons();
		try {
			const { name } = draft ? await this.saveWorkbenchDraft(draft, { finalize: true }) :
				await this.persistManualProduct(this.manualSavePayload(form));
			if (draftId) await this.finishDraftSave(draftId);
			if (!draftId || (!this.drafts.size && !this.selected)) await this.loadRecord(name);
			this.loadList();
			frappe.show_alert({ message: "已保存商品", indicator: "green" });
		} catch (error) {
			frappe.msgprint({ title: "商品保存失败", message: this.esc(error.message) });
		} finally {
			this.working = false;
			this.updateButtons();
		}
	}

	patchStatus(message) {
		const record = this.data.record;
		const detail = this.root.find("[data-detail]");
		const fields = detail.find("[data-manual]")[0]?.elements;
		if (fields && message.record.shopify_collection_id && record.shopify_collection_id !== message.record.shopify_collection_id) {
			record.shopify_collection_id = fields.collection_id.value = message.record.shopify_collection_id;
			record.shopify_collection_title = fields.collection_title.value = message.record.shopify_collection_title;
			record.shopify_collection_store = fields.collection_store.value = message.record.shopify_collection_store;
			this.collectionChoices.delete(record.shopify_collection_store);
			this.loadCollections();
		}
		for (const key of ["push_scheduled_at", "push_completed_at", "push_legacy_at", "push_retry_count", "push_retry_store"]) record[key] = message.record[key];
		this.data.record.push_status = message.record.push_status;
		this.data.record.push_message = message.record.push_message;
		this.data.record.shopify_locked = message.record.shopify_locked;
		this.data.record.shopify_push_label = message.record.shopify_push_label;
		this.data.record.can_delete = message.record.can_delete;
		this.data.shopify = message.shopify;
		this.setListPushLabel(message.record);
		this.root.find("[data-status]").text([message.record.push_status, message.record.push_message].filter(Boolean).join(" · "));
		this.renderStoreLink();
		this.updateButtons();
	}

	renderStoreLink() {
		const store = this.root.find("[data-store]").val();
		const links = this.data?.shopify || {};
		const active = Object.entries(links).filter(([, link]) => link.product_id && !link.deleted_at);
		const [linkedStore, linked] = active.find(([key]) => key === store) || active[0] || [];
		const linkUrl = linked?.admin_url || "";
		const validLink = /^https:\/\/[a-z0-9-]+\.myshopify\.com\//i.test(linkUrl);
		this.root.find("[data-shopify-link]").prop("hidden", !validLink).html(validLink
			? `<a href="${this.esc(linkUrl)}" target="_blank" rel="noopener noreferrer"
				data-open-shopify-product="${this.esc(linkedStore)}" title="同时打开 Shopify 后台和商品前台">打开 Shopify 商品 ↗</a>` : "");
		this.root.find("[data-copy-shopify-link]").prop("hidden", !linkedStore).attr("data-copy-shopify-link", linkedStore || "");
		const deleted = Object.values(links).some(link => link.deleted_at);
		const pending = Object.keys(links).find(id => links[id].pending_publish);
		const record = this.data?.record;
		const scheduled = record?.push_status === "排队中" && Boolean(record.push_scheduled_at);
		const retryStore = pending || record?.push_retry_store;
		this.root.find("[data-shopify-connection]").prop("hidden", !record?.name);
		this.root.find("[data-push-time]").text(record ? this.pushTime(record) : "");
		this.root.find("[data-push-now]").prop("hidden", !scheduled || Boolean(record?.push_retry_count));
		this.root.find("[data-detail] [data-push]").prop("hidden", Boolean(scheduled));
		this.root.find("[data-verify-shopify]").prop("hidden", !active.length);
		this.root.find("[data-retry-shopify-publication]").attr("data-retry-shopify-publication", retryStore || "")
			.text("手动重试")
			.prop("hidden", !retryStore || record?.push_status !== "失败");
		this.root.find("[data-shopify-lock]").toggleClass("pcap-push-failed", Boolean(record?.push_retry_store))
			.prop("hidden", !retryStore && !active.length && !deleted)
			.text(record?.push_retry_store ? "推送失败" : scheduled ? record.push_retry_count ? "等待重试" : "排队中" : pending ? "待完成上架发布" : active.length
			? this.data.verificationUnknown ? "已推送 · 状态待核实" : "已推送 · 只读"
			: deleted ? "Shopify 已删除 · 可编辑" : "");
		this.updateButtons();
	}

	async pushScheduledNow() {
		const record = this.data?.record;
		if (this.working || this.dirty || !record?.push_scheduled_at || record.push_retry_count || record.push_status !== "排队中") return;
		this.working = true;
		this.updateButtons();
		try {
			await frappe.xcall(this.pushNowApi, { name: record.name });
			frappe.show_alert({ message: "已提交立即推送，剩余商品按顺序重新排期。", indicator: "green" });
		} finally {
			this.working = false;
			this.updateButtons();
			if (this.selected === record.name) await this.loadRecord(record.name, true);
			await this.loadList();
		}
	}

	retryShopifyPublication(button) {
		const { record } = this.data;
		const store = button.dataset.retryShopifyPublication;
		if (this.working || this.dirty || record.push_status !== "失败" || !store) return;
		const prompt = this.data.shopify?.[store]?.pending_publish
			? "继续将该商品上架并发布到原店铺的全部销售渠道？" : "重新推送到原店铺的 Shopify 草稿？";
		frappe.confirm(prompt, async () => {
			if (this.working || this.dirty || this.selected !== record.name) return;
			this.working = true;
			this.updateButtons();
			try {
				await frappe.xcall(this.shopifyApi + "retry_shopify_publication", { name: record.name, store });
				await this.loadRecord(record.name, true);
			} finally {
				this.working = false;
				this.updateButtons();
			}
		});
	}

	async verifyShopifyLinks() {
		if (this.working || !this.data?.record.shopify_locked) return;
		this.working = true;
		this.updateButtons();
		try {
			const result = await frappe.xcall(this.shopifyApi + "verify_product_links", { name: this.selected });
			this.data.verificationUnknown = Boolean(result.unknown);
			await this.loadRecord(this.selected, true);
			const message = this.data.record.shopify_locked
				? result.unknown ? "有商品状态待核实，记录保持只读。" : "仍有 Shopify 商品关联，记录保持只读。"
				: "已确认 Shopify 商品删除，现在可以编辑或重新推送。";
			frappe.show_alert({ message, indicator: this.data.record.shopify_locked ? "orange" : "green" });
		} catch {
			this.data.verificationUnknown = true;
			this.renderStoreLink();
		} finally {
			this.working = false;
			this.updateButtons();
		}
	}

	updateButtons() {
		const detail = this.root.find("[data-detail]");
		const readonly = this.readonlyCapture(detail);
		const store = this.root.find("[data-store]").val();
		const form = this.currentForm();
		const model = this.root.find("[data-ai-model]").val();
		this.root.find(".pcap-header-actions").prop("inert", Boolean(this.selected));
		detail.find("form > fieldset").prop("disabled", this.working || readonly);
		const canCopy = Boolean(this.data?.record.shopify_locked);
		detail.find("[data-copy-text]").prop("hidden", !canCopy);
		detail.find("[data-copy-caption]").prop("hidden", canCopy);
		detail.find("[data-copy-image]").attr("title", canCopy ? "点击复制图片" : null);
		this.root.find("[data-store], [data-ai-model], [data-ai-prompt]").prop("disabled", this.working);
		for (const draft of this.drafts.values()) {
			const unavailable = this.working || this.groupAiRuns.has(draft.group) || draft.removing;
			draft.editor.find("form > fieldset, [data-add-sku]").prop("disabled", unavailable || Boolean(draft.record?.b2b_upload));
			draft.editor.find("[data-discard-draft]").prop("disabled", unavailable || this.imageDraftBusy(draft.id));
			draft.editor.find("[data-publish-review], [data-skip-shopify-video]").prop("disabled", unavailable || this.imageDraftBusy(draft.id));
			draft.editor.find("[data-retry-draft]").prop("disabled", unavailable);
		}
		detail.find("[data-add-sku]").prop("disabled", this.working || readonly);
		this.root.find("[data-sync-ozon-gallery]").each((_, button) => {
			const editor = this.editorFor(button);
			const draft = this.drafts.get(Number(editor.data("productDraft")));
			const target = editor.data("gallerySync");
			const count = this.imagesFor(editor)[button.dataset.syncOzonGallery]?.length || 0;
			const disabled = this.working || !target?.enabled || !count || Boolean(draft && this.readonlyCapture(editor));
			button.setAttribute("aria-disabled", String(disabled));
			button.tabIndex = disabled ? -1 : 0;
			button.title = target?.reason || (count ? "替换对应 Ozon 商品的这组图片" : "当前分组没有图片");
		});
		this.root.find("[data-verify-shopify]").prop("disabled", this.working ||
			["排队中", "推送中"].includes(this.data?.record.push_status));
		detail.find("[data-download-product-images]").prop("disabled",
			this.working || !detail.find(".pcap-images img[data-preview]").length);
		this.root.find("[data-retry-shopify-publication], [data-push-now]").prop("disabled", this.working || this.dirty);
		detail.find("[data-push]").prop("disabled", this.working || readonly || !store);
		detail.find("[data-delete-product]").prop({ disabled: this.working, hidden: !this.data?.record.can_delete });
		const draft = this.drafts.get(this.activeDraft);
		const activeDrafts = this.aiEditors().map(editor => this.drafts.get(Number(editor.data("productDraft"))));
		const activeRun = draft && this.groupAiRuns.get(draft.group);
		const drawing = draft && this.imageGroupBusy(draft.group);
		const unavailable = activeDrafts.some(item => !item.record || item.removing || item.record.b2b_upload);
		const hasImages = activeDrafts.some(item => Object.entries(item.images).some(([group, images]) =>
			(["main", "detail", "review"].includes(group) || group.startsWith("sku_")) && images.length));
		this.root.find("[data-download-images]").prop("disabled",
			this.working || drawing || Boolean(activeRun) || !hasImages || activeDrafts.some(item => item.removing));
		const cannotSave = this.working || drawing || Boolean(activeRun) ||
			(draft ? !draft.record || draft.removing || Boolean(draft.record.b2b_upload) : readonly) || !form;
		this.root.find("[data-save-product]").prop("disabled", cannotSave);
		this.root.find(".pcap-header [data-add-first-sku]").prop("disabled", this.working ||
			![...this.drafts.values()].some(draft => draft.record && !draft.removing && this.canAddFirstSku(draft.editor)))
			.attr("title", "为各份草稿使用各自的第一张主图");
		const batchBlock = this.shopifyBatchBlockReason();
		if (batchBlock && !this.working) this.clearShopifyPushConfirmation();
		this.root.find("[data-save-and-push]").prop("disabled", cannotSave || unavailable || !store || Boolean(batchBlock))
			.attr("title", batchBlock || "按当前顺序排队，每家店铺每天随机时间自动上架一个商品");
		this.root.find("[data-ai-prepare]").prop("disabled",
			this.working || drawing || Boolean(activeRun) || unavailable || !store || !model || !this.aiEditors().some(editor => this.canStartAi(editor)))
			.text(activeRun?.type === "fill" ? `AI填写 ${activeRun.done}/${activeRun.total}` : "AI填写");
		this.root.find("[data-ai-regenerate]").each((_, button) => {
			const editor = this.editorFor(button);
			const product = this.drafts.get(Number(editor.data("productDraft")));
			button.disabled = this.working || this.readonlyCapture(editor) ||
				Boolean(product && (!product.record || product.removing)) || !store || !model || !this.canStartAi(editor);
		});
		const counts = new Map();
		for (const { group } of this.drafts.values()) counts.set(group, (counts.get(group) || 0) + 1);
		const groupButtons = [...this.draftGroups].map(([group, index]) => {
			const active = this.activeDraft !== null && group === this.activeDraftGroup;
			const run = this.groupAiRuns.get(group);
			const progress = run?.type === "fill" ? ` · AI填写 ${run.done}/${run.total}` : "";
			const label = group === PENDING_B2B_GROUP ? "B2B 上传未完成" : `商品组 ${index} · 新商品草稿`;
			return `<button type="button" class="btn btn-default btn-sm pcap-draft-switch" data-open-drafts="${group}"
				aria-pressed="${active}" ${this.working ? "disabled" : ""}>
				${label}（${counts.get(group)}）${progress}
			</button>${this.imageGroupBusy(group) ? `<button type="button" class="btn btn-default btn-sm pcap-draft-switch"
				data-open-image-tasks="${group}">查看绘图</button>` : ""}`;
		}).join("");
		if (groupButtons !== this.groupButtons) {
			this.groupButtons = groupButtons;
			this.root.find("[data-draft-groups]").html(groupButtons);
		}
		this.root.find("[data-preview-prompts]").each((_, button) => {
			const editor = this.editorFor(button);
			const upload = this.preparedAiImages(editor);
			const draft = this.drafts.get(Number(editor.data("productDraft")));
			const running = this.groupAiRuns.has(draft?.group);
			const status = editor.find("[data-ai-upload-status]");
			if (this.working || running) return;
			if (upload) {
				const run = this.aiRuns.get(editor[0]);
				status.text(run?.upload === upload && run.status ? run.status : upload.files.length ? `已上传 ${upload.files.length} 张临时图。` : "");
				if (upload.files_page && !upload.cleaned) {
					status.append(" ");
					$("<a>", { href: upload.files_page, target: "_blank", rel: "noopener noreferrer", text: "Shopify 文件 ↗" }).appendTo(status);
				}
			} else if (status.find("a").length) status.empty();
		});
		this.root.find('[data-batch-create] button').prop("disabled", this.working);
		this.updateImageTaskNavigation();
	}

	scheduleStatus() {
		clearTimeout(this.poll);
		if (["排队中", "推送中"].includes(this.data?.record.push_status)) {
			this.poll = setTimeout(() => {
				if (this.root[0].getClientRects().length) this.loadRecord(this.selected, true);
			}, this.data.record.push_scheduled_at ? 15000 : 3000);
		}
	}

	async save(form) {
		if (this.working || this.readonlyCapture(this.editorFor(form))) return;
		const changes = Object.fromEntries(new FormData(form));
		this.working = true;
		this.updateButtons();
		try {
			const { record } = this.data;
			record.modified = await frappe.xcall(this.api + "save_draft", {
				name: record.name, modified: record.modified, ...changes,
			});
			this.dirty = false;
			frappe.show_alert({ message: "已保存商品资料", indicator: "green" });
		} finally {
			this.working = false;
			this.updateButtons();
		}
	}

	pushForms() {
		if (this.activeDraft !== null) return this.aiEditors().filter(editor => !this.readonlyCapture(editor))
			.map(editor => editor.find("[data-manual]")[0]);
		const form = this.currentForm();
		return form && !this.readonlyCapture(this.editorFor(form)) ? [form] : [];
	}

	clearShopifyPushConfirmation() {
		if (!this.shopifyPushConfirmation) return;
		this.shopifyPushConfirmation = null;
		this.root.find("[data-save-and-push]").text("全部推送到 Shopify");
	}

	confirmUnfilledShopifyProducts(forms, store) {
		const unfilled = forms.filter(form => !this.editorFor(form).data("aiFillCompleted"));
		if (!unfilled.length) {
			this.clearShopifyPushConfirmation();
			return true;
		}
		const prior = this.shopifyPushConfirmation;
		const same = prior?.store === store && prior.forms.length === forms.length &&
			forms.every((form, index) => form === prior.forms[index]);
		const presses = same ? prior.presses + 1 : 1;
		if (presses === 3) {
			this.clearShopifyPushConfirmation();
			return true;
		}
		this.shopifyPushConfirmation = { store, forms, presses };
		this.root.find("[data-save-and-push]").text(`全部推送到 Shopify（${presses}/3）`);
		frappe.show_alert({ message: `有 ${unfilled.length} 个商品尚未记录 AI 填写。确认使用现有资料时，再按 ${3 - presses} 次继续。`,
			indicator: "orange" });
		return false;
	}

	shopifyBatchBlockReason() {
		if (this.working) return "工作台正在处理任务，请稍后再推送。";
		if (this.groupAiRuns.size) return "有商品组正在执行 AI 填写。";
		if ([...this.imageEditors.values()].some(task => ["重绘中", "保存中"].includes(task.state) ||
			(task.reserved.size && !["待重试", "待补齐"].includes(task.state)))) {
			return "有图片正在重绘、裁切保存或等待处理重绘结果。";
		}
		if ([...this.drafts.values()].some(draft => draft.pendingSave || draft.removing || draft.creating)) {
			return "有商品草稿正在新建、保存或移除。";
		}
		return "";
	}

	blockShopifyBatchIfBusy() {
		const reason = this.shopifyBatchBlockReason();
		if (!reason) return false;
		this.clearShopifyPushConfirmation();
		frappe.show_alert({ message: reason, indicator: "orange" });
		return true;
	}

	async saveAndPush() {
		if (this.blockShopifyBatchIfBusy()) return;
		const store = this.root.find("[data-store]").val();
		const forms = this.pushForms();
		if (!store || !forms.length || forms.some(form => !form.reportValidity())) return;
		if (!this.confirmUnfilledShopifyProducts(forms, store)) return;
		const needsLocation = forms.some(form => form.matches("[data-manual]"));
		const queue = (location = "") => this.saveAndQueueProducts(forms, store, location);
		return needsLocation ? this.choosePushLocation(store, queue) : queue();
	}

	async saveAndQueueProducts(forms, store, location) {
		if (this.blockShopifyBatchIfBusy()) return;
		try {
			await frappe.xcall(this.api + "check_workbench_shopify_batch", {}, "GET");
		} catch {
			return;
		}
		if (this.blockShopifyBatchIfBusy() || this.root.find("[data-store]").val() !== store) return;
		const current = this.pushForms();
		if (forms.length !== current.length || forms.some((form, index) => form !== current[index] || !form.reportValidity())) return;
		const entries = [];
		for (const form of forms) {
			const editor = this.editorFor(form);
			const title = form.elements.title.value.trim();
			if (form.matches("[data-manual]")) {
				const rows = [...form.querySelectorAll("[data-sku-row]")];
				if (!rows.length || rows.some(row => row.querySelector('[data-sku-field="price"]').value === "")) {
					return frappe.msgprint("请为每个商品保留至少一行 SKU 并填写售价。");
				}
				if (this.imagesFor(editor).main.length > 20) return frappe.msgprint("每个商品最多推送 20 张主图。");
				const draft = this.drafts.get(Number(editor.data("productDraft")));
				if (draft && (!draft.record || draft.removing)) return;
				entries.push({ title, draft, draftId: draft?.id, payload: draft ? null : this.manualSavePayload(form, { shopifyBatch: true }) });
			} else {
				const record = this.data.record;
				const imageIds = this.pushImageIds();
				if (imageIds.length > 20) return frappe.msgprint("每次最多推送 20 张图片。");
				entries.push({ title, imageIds, args: { ...Object.fromEntries(new FormData(form)), name: record.name, modified: record.modified } });
			}
		}

		this.working = true;
		this.updateButtons();
		const button = this.root.find("[data-save-and-push]");
		const saved = [];
		let queued = 0;
		try {
			for (const [index, entry] of entries.entries()) {
				button.text(`正在保存 ${index + 1}/${entries.length}`);
				try {
					if (entry.draft || entry.payload) {
					saved.push(entry.draft ? await this.saveWorkbenchDraft(entry.draft, { finalize: true, shopifyBatch: true }) :
							await this.persistManualProduct(entry.payload));
						if (entry.draftId) await this.finishDraftSave(entry.draftId);
					} else {
						const modified = await frappe.xcall(this.api + "save_draft", entry.args);
						saved.push({ name: entry.args.name, modified, image_ids: entry.imageIds });
					}
					if (!entry.draftId) this.dirty = false;
				} catch (error) {
					const savedNote = saved.length ? `前 ${saved.length} 个商品已保存，尚未进入推送队列。` : "";
					frappe.msgprint({
						title: "商品保存失败",
						message: `${this.esc(entry.title)} · ${this.esc(error?.message || "请检查商品资料。")}${savedNote ? "<br>" + savedNote : ""}`,
					});
					return;
				}
			}
			for (const [index, product] of saved.entries()) {
				button.text(`正在安排推送 ${index + 1}/${saved.length}`);
				try {
					await this.queueProductPush(product, store, product.image_ids, location, true);
					queued++;
				} catch {
					// Each saved product can be queued independently.
				}
			}
			frappe.show_alert({
				message: `已保存 ${saved.length} 个商品，${queued} 个进入每日推送队列，每天自动上架一个${queued < saved.length ? `，${saved.length - queued} 个未入队` : ""}。`,
				indicator: queued === saved.length ? "green" : "orange",
			});
		} finally {
			try {
				if (saved.length) {
					if (this.selected || !this.drafts.size) await this.loadRecord(this.selected || saved[0].name);
					await this.loadList();
				}
			} finally {
				button.text("全部推送到 Shopify");
				this.working = false;
				this.updateButtons();
			}
		}
	}

	deleteProduct() {
		const record = this.data?.record;
		if (this.working || !record?.can_delete) return;
		frappe.confirm("确定删除这款商品及其保存在 ERPNext 中的图片吗？", async () => {
			if (this.working || this.selected !== record.name) return;
			this.working = true;
			this.updateButtons();
			try {
				await frappe.xcall(this.api + "delete_capture", { name: record.name, modified: record.modified });
				clearTimeout(this.poll);
				this.detailRequest++;
				this.selected = "";
				this.data = null;
				this.dirty = false;
				this.resetImages();
				this.root.find("[data-detail]").html('<div class="pcap-empty">请选择一款商品。</div>');
				this.page = 1;
				await this.loadList();
				frappe.show_alert({ message: "商品和图片已删除", indicator: "green" });
			} finally {
				this.working = false;
				this.updateButtons();
			}
		});
	}

	async push() {
		if (this.working || this.readonlyCapture(this.root.find("[data-detail]"))) return;
		if (this.dirty) return frappe.msgprint("请先保存商品资料。");
		const store = this.root.find("[data-store]").val();
		const { record } = this.data;
		const imageIds = this.pushImageIds();
		if (imageIds.length > 20) return frappe.msgprint("每次最多推送 20 张图片。");
		const rows = this.data.sku_rows;
		if (rows && (!rows.length || rows.some(row => !row.sku || row.price === ""))) {
			return frappe.msgprint("请先填写并保存每个 SKU 的编号和售价。");
		}
		if (rows?.some(row => row.quantity !== "")) {
			return this.choosePushLocation(store, (location, name) => this.confirmPush(record, store, imageIds, location, name));
		}
		this.confirmPush(record, store, imageIds);
	}

	pushImageIds() {
		return this.data.record.platform === "manual"
			? (this.data.image_groups?.main || []).map(image => image.name)
			: this.root.find("[data-detail] [data-image]:checked").map((_, item) => item.value).get();
	}

	async choosePushLocation(store, onChoice) {
		this.working = true;
		this.updateButtons();
		let locations;
		try {
			locations = (await frappe.xcall(this.shopifyApi + "stock_locations", { store })).filter(row => row.isActive);
		} catch {
			return;
		} finally {
			this.working = false;
			this.updateButtons();
		}
		if (!locations.length) return frappe.msgprint("所选店铺没有可用的库存地点。");
		if (locations.length === 1) return onChoice(locations[0].id, locations[0].name);
		frappe.prompt([{
			fieldname: "location", fieldtype: "Select", label: "Shopify 库存地点", reqd: 1,
			options: locations.map(row => ({ label: row.name, value: row.id })),
		}], ({ location }) => onChoice(location, locations.find(row => row.id === location)?.name), "选择库存地点", "继续");
	}

	queueProductPush(record, store, imageIds, location, publishAll = false) {
		return frappe.xcall(this.pushApi, {
			name: record.name, modified: record.modified, store, image_ids: JSON.stringify(imageIds), location,
			publish_all: Number(publishAll),
		});
	}

	confirmPush(record, store, imageIds, location = "", locationName = "") {
		const confirm = "在选中的店铺创建 Shopify 草稿？";
		const message = locationName ? `${confirm} 库存地点为 ${this.esc(locationName)}。` : confirm;
		frappe.confirm(message, async () => {
			if (this.working || this.dirty || this.selected !== record.name ||
				this.readonlyCapture(this.root.find("[data-detail]"))) return;
			this.working = true;
			this.updateButtons();
			try {
				await this.queueProductPush(record, store, imageIds, location);
				await this.loadRecord(record.name, true);
			} finally {
				this.working = false;
				this.updateButtons();
			}
		});
	}
}
