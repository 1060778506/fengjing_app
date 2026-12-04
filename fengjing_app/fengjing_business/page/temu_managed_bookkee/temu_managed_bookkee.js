const TEMU_BOOKKEEPING_METHOD =
	"fengjing_app.fengjing_business.page.temu_managed_bookkee.temu_managed_bookkee";
const TEMU_BOOKKEEPING_DOCTYPE = "Temu Financial Reconciliation Batch";
const FULFILLMENT_FILE_TYPE = "首页》履约服务账单》账单详情》全部揽收费";
const FREIGHT_PAYMENT_FILE_TYPE = "店铺运费缴费详情";
const SHIPMENT_LIST_FILE_TYPE = "发货单列表》全部（选择日期）";
const FULFILLMENT_DISPLAY_NAME = "履约服务账单》账单详情";
const FREIGHT_PAYMENT_DISPLAY_NAME = "履约服务账单》履约服务缴费记录";
const SHIPMENT_LIST_DISPLAY_NAME = "发货单列表》全部（选择日期）";
const AD_RECONCILIATION_FILE_TYPE = "广告》财务管理》推广流水》日对账单";
const LEGACY_AD_RECONCILIATION_FILE_TYPE = "广告》财务管理》推广流水》对账单";
const DOWNLOAD_GUIDES = new Map([
	["fulfillment", { title: FULFILLMENT_DISPLAY_NAME, image: "履约服务账单_账单详情.png" }],
	["freight-payment", { title: FREIGHT_PAYMENT_DISPLAY_NAME, image: "履约服务账单_履约服务缴费记录.jpg" }],
	["regional-finance", { title: "三区财务", image: "三区财务.png" }],
	["ad-reconciliation", { title: AD_RECONCILIATION_FILE_TYPE, image: "广告》财务管理》推广流水》对账单.png" }],
]);
const REGIONAL_FINANCE_FILE_TYPES = new Set(["欧区财务", "全球财务", "美区财务"]);

function downloadGuideButton(guide) {
	return `<button type="button" class="btn btn-xs btn-default tmfb-view-guide" data-guide="${guide}">下载方式</button>`;
}
const DEFAULT_FILE_TYPES = [
	"全球待处理",
	"美区待处理",
	"欧区待处理",
	"全球结算中",
	"美区结算中",
	"欧区结算中",
	"全球财务",
	"美区财务",
	"欧区财务",
	"财务明细",
	"广告》数据报表》店铺数据报表",
	"广告》数据报表》商品数据报表",
	AD_RECONCILIATION_FILE_TYPE,
	"广告》财务管理》推广流水》已支付",
];
const INITIAL_FILE_SLOTS = DEFAULT_FILE_TYPES.length;

frappe.pages["temu_managed_bookkee"].on_page_load = function (wrapper) {
	const page = frappe.ui.make_app_page({
		parent: wrapper,
		title: "Temu 全托管财务对账",
		single_column: true,
	});
	wrapper.temuManagedBookkeeping = new TemuManagedBookkeepingPage(wrapper, page);
};

frappe.pages["temu_managed_bookkee"].on_page_show = function (wrapper) {
	wrapper.temuManagedBookkeeping?.show();
};

class TemuManagedBookkeepingPage {
	constructor(wrapper, page) {
		this.wrapper = wrapper;
		this.page = page;
		this.currentBatch = null;
		this.fileSlots = [];
		this.shipmentSlot = null;
		this.fulfillmentSlot = null;
		this.freightPaymentSlots = [];
		this.batchList = [];
		this.unlockGrant = null;
		this.openRequest = 0;
		this.isOpeningBatch = false;
		this.dirty = false;
		this.isApplyingBatch = false;
		this.userEdited = false;
		this.savedFormSignature = "";
		this.loaded = false;
		this.renderShell();
		this.makeDateControls();
		this.bindEvents();
		this.addPageActions();
		this.startNewBatch(false);
	}

	renderShell() {
		$(this.wrapper).addClass("tmfb-page");
		this.$main = $(this.page.main);
		this.$main.html(`
			<div class="tmfb-shell">
				<aside class="tmfb-sidebar">
					<div class="tmfb-sidebar-head">
						<div><div class="tmfb-eyebrow">上传记录</div><h3>对账批次</h3></div>
						<button type="button" class="btn btn-primary btn-sm tmfb-new-batch">新建</button>
					</div>
					<div class="tmfb-search-wrap">
						<span class="octicon octicon-search"></span>
						<input type="search" class="form-control tmfb-search" placeholder="搜索批次或备注">
					</div>
					<div class="tmfb-batch-list"></div>
				</aside>
				<section class="tmfb-workspace">
					<div class="tmfb-workspace-head">
						<div>
							<div class="tmfb-eyebrow">Temu 财务文件</div>
							<h2 class="tmfb-current-title">新建对账批次</h2>
							<div class="tmfb-current-meta">日期可以稍后填写，文件仅支持 XLSX</div>
						</div>
						<div class="tmfb-head-actions">
							<span class="tmfb-status-pill">草稿</span>
							<button type="button" class="btn btn-default btn-sm tmfb-unlock-batch hide">🔒 解锁</button>
							<button type="button" class="btn btn-danger btn-sm tmfb-delete-batch hide">删除整条</button>
						</div>
					</div>
					<div class="tmfb-date-card">
						<div class="tmfb-date-field tmfb-cost-center"></div>
						<div class="tmfb-date-field tmfb-start-date"></div>
						<div class="tmfb-date-arrow">至</div>
						<div class="tmfb-date-field tmfb-end-date"></div>
						<div class="tmfb-file-counter"><strong>0</strong><span>个文件</span></div>
					</div>
					<div class="tmfb-files-head">
						<div><h3>对账文件</h3><p>拖入文件或点击区域选择。保存后可以单独替换或删除。</p></div>
					</div>
					<div class="tmfb-special-upload">
						<div class="tmfb-shipment-slot"></div>
					</div>
					<div class="tmfb-special-upload">
						<div class="tmfb-fulfillment-slot"></div>
					</div>
					<div class="tmfb-special-upload">
						<div class="tmfb-freight-payment-slot"></div>
					</div>
					<div class="tmfb-file-grid"></div>
					<div class="tmfb-remarks-card">
						<label for="tmfb-remarks">备注</label>
						<textarea id="tmfb-remarks" class="form-control tmfb-remarks" rows="3" placeholder="可填写这次对账文件的说明"></textarea>
					</div>
				</section>
			</div>
		`);
		this.$batchList = this.$main.find(".tmfb-batch-list");
		this.$fileGrid = this.$main.find(".tmfb-file-grid");
	}

	makeDateControls() {
		this.costCenterControl = frappe.ui.form.make_control({
			parent: this.$main.find(".tmfb-cost-center"),
			df: {
					fieldname: "cost_center", fieldtype: "Link", options: "Cost Center",
					label: "店铺（成本中心）", reqd: 1, change: () => this.markDirty(),
			},
			render_input: true,
		});
		this.startDateControl = frappe.ui.form.make_control({
			parent: this.$main.find(".tmfb-start-date"),
			df: { fieldname: "start_date", fieldtype: "Datetime", label: "开始日期", hide_timezone: 1, change: () => this.normalizeDateControl(this.startDateControl, "00:00:00") },
			render_input: true,
		});
		this.endDateControl = frappe.ui.form.make_control({
			parent: this.$main.find(".tmfb-end-date"),
			df: { fieldname: "end_date", fieldtype: "Datetime", label: "结束日期", hide_timezone: 1, change: () => this.normalizeDateControl(this.endDateControl, "23:59:59") },
			render_input: true,
		});
	}

	normalizeDateControl(control, boundaryTime) {
		if (this.isApplyingBatch) return;
		const value = control?.get_value();
		if (value) {
			const normalized = `${String(value).split(" ")[0]} ${boundaryTime}`;
			if (value !== normalized) control.set_value(normalized);
		}
		this.markDirty();
	}

	addPageActions() {
		this.$saveButton = this.page.set_primary_action("保存批次", () => this.saveBatch(), "save");
		this.page.add_inner_button("刷新记录", () => this.loadBatchList());
	}

	bindEvents() {
		this.$main.on("click", ".tmfb-new-batch", () => this.confirmDiscard(() => this.startNewBatch()));
		this.$main.on("click", ".tmfb-delete-batch", () => this.deleteCurrentBatch());
		this.$main.on("click", ".tmfb-unlock-batch", () => this.unlockCurrentBatch());
		this.$main.on("click", ".tmfb-view-guide", (event) => this.showDownloadGuide(event.currentTarget.dataset.guide));
		this.$main.on("pointerdown keydown", ".tmfb-workspace", (event) => {
			if (event.originalEvent?.isTrusted) this.userEdited = true;
		});
		this.$main.on("input", ".tmfb-search", frappe.utils.debounce(() => this.renderBatchList(), 180));
		this.$main.on("input", ".tmfb-remarks", () => { this.userEdited = true; this.markDirty(); });
		this.$main.on("click", ".tmfb-batch-item", (event) => {
			const name = $(event.currentTarget).attr("data-name");
			if (!this.isApplyingBatch && name && (this.isOpeningBatch || name !== this.currentBatch?.name)) {
				this.confirmDiscard(() => this.openBatch(name));
			}
		});
		this.$main.on("input", ".tmfb-file-type", (event) => {
			if (!this.canEditBatch()) return;
			const slot = this.getSlot($(event.currentTarget).closest(".tmfb-file-slot").attr("data-slot-id"));
			if (slot) {
				if (this.isSpecialSlot(slot)) slot.display_name = event.currentTarget.value;
				else slot.file_type = event.currentTarget.value;
				this.userEdited = true;
				this.markDirty();
			}
		});
		this.$main.on("click", ".tmfb-file-slot-body, .tmfb-replace-file", (event) => {
			if ($(event.target).closest("a, button, input").length && !$(event.target).hasClass("tmfb-replace-file")) return;
			event.preventDefault();
			if (!this.canEditBatch()) return;
			const $slot = $(event.currentTarget).closest(".tmfb-file-slot");
			const $input = $slot.closest(".tmfb-freight-payment-slot").length
				&& !$(event.currentTarget).hasClass("tmfb-replace-file")
				? this.$main.find(".tmfb-freight-payment-slot .tmfb-file-slot.is-empty .tmfb-file-input").last()
				: $slot.find(".tmfb-file-input");
			$input.trigger("click");
		});
		this.$main.on("change", ".tmfb-file-input", (event) => {
			const files = [...(event.currentTarget.files || [])];
			const slotId = $(event.currentTarget).closest(".tmfb-file-slot").attr("data-slot-id");
			if (files.length) this.setPendingFiles(slotId, files);
			event.currentTarget.value = "";
		});
		this.$main.on("dragover", ".tmfb-file-slot-body", (event) => {
			event.preventDefault();
			if (!this.canEditBatch()) {
				const transfer = event.originalEvent?.dataTransfer;
				if (transfer) transfer.dropEffect = "none";
				return;
			}
			$(event.currentTarget).closest(".tmfb-file-slot").addClass("is-dragging");
		});
		this.$main.on("dragleave drop", ".tmfb-file-slot-body", (event) => {
			event.preventDefault();
			const $slot = $(event.currentTarget).closest(".tmfb-file-slot").removeClass("is-dragging");
			if (event.type === "drop") {
				if (!this.canEditBatch()) {
					if (this.isBatchLocked()) frappe.show_alert({ message: "历史批次已锁定，请先解锁再上传或替换文件。", indicator: "orange" });
					return;
				}
				const files = [...(event.originalEvent.dataTransfer?.files || [])];
				if (files.length) this.setPendingFiles($slot.attr("data-slot-id"), files);
			}
		});
		this.$main.on("click", ".tmfb-open-comparison", (event) => {
			const slotId = $(event.currentTarget).closest(".tmfb-file-slot").attr("data-slot-id");
			this.showReplacementComparison(this.getSlot(slotId));
		});
		this.$main.on("click", ".tmfb-dismiss-comparison", (event) => {
			const $button = $(event.currentTarget);
			const slot = this.getSlot($button.closest(".tmfb-file-slot").attr("data-slot-id"));
			if (slot) slot.replacementComparison = null;
			$button.closest(".tmfb-replacement-comparison").remove();
		});
		this.$main.on("click", ".tmfb-remove-file", (event) => {
			event.preventDefault();
			event.stopPropagation();
			this.removeFile($(event.currentTarget).closest(".tmfb-file-slot").attr("data-slot-id"));
		});
	}

	getUnlockToken() {
		const grant = this.unlockGrant;
		return grant && grant.name === this.currentBatch?.name && grant.expires > Date.now() ? grant.token : null;
	}

	isBatchLocked() {
		return Boolean(this.currentBatch?.requires_unlock && !this.getUnlockToken());
	}

	canEditBatch() {
		return !this.isApplyingBatch && !this.isOpeningBatch && this.currentBatch?.can_write !== false && !this.isBatchLocked();
	}

	renderAccess() {
		const batch = this.currentBatch;
		const readOnly = !this.canEditBatch();
		const locked = this.isBatchLocked();
		this.$saveButton?.prop("disabled", readOnly);
		for (const control of [this.costCenterControl, this.startDateControl, this.endDateControl]) {
			control.$input?.prop("disabled", readOnly);
		}
		this.$main.find(".tmfb-workspace").toggleClass("is-readonly", readOnly);
		this.$main.find(".tmfb-remarks").prop("readOnly", readOnly);
		this.$main.find(".tmfb-unlock-batch").toggleClass("hide", !locked || batch.can_write === false)
			.prop("disabled", this.isOpeningBatch);
		this.$main.find(".tmfb-delete-batch").toggleClass("hide", readOnly || !batch?.can_delete);
		this.$main.find(".tmfb-current-meta").text(locked ? `${batch.lock_period}历史批次已锁定，可查看文件`
			: batch?.requires_unlock ? `${batch.lock_period}批次已解锁`
				: "日期可以稍后填写，文件仅支持 XLSX");
		this.renderFileSlots();
		this.renderBatchList();
	}

	unlockCurrentBatch() {
		const batch = this.currentBatch;
		if (!this.isBatchLocked() || this.isOpeningBatch || batch.can_write === false) return;
		const target = frappe.utils.escape_html(`${batch.lock_period} · ${batch.name}`);
		frappe.confirm(`确定解锁历史批次「${target}」吗？<br>解锁后可以修改、替换或删除文件，请先确认批次月份。`, async () => {
			if (this.currentBatch !== batch || this.isOpeningBatch) return;
			try {
				const { message } = await frappe.call({ method: `${TEMU_BOOKKEEPING_METHOD}.unlock_batch`,
					args: { name: batch.name }, freeze: true, freeze_message: "正在解锁历史批次…" });
				if (this.currentBatch !== batch) return;
				if (!message?.unlock_token) return this.reloadCurrentBatch();
				const grant = { name: batch.name, token: message.unlock_token, expires: Date.now() + message.unlock_seconds * 1000 };
				this.unlockGrant = grant;
				this.renderAccess();
				setTimeout(() => {
					if (this.unlockGrant === grant) this.renderAccess();
				}, message.unlock_seconds * 1000);
			} catch (error) {
				this.showError("历史批次解锁失败", error);
			}
		});
	}

	showDownloadGuide(key) {
		const guide = DOWNLOAD_GUIDES.get(key);
		if (!guide) return;
		const title = `${guide.title}下载路径`;
		const image = encodeURI(`/assets/fengjing_app/images/${guide.image}`);
		const dialog = document.createElement("dialog");
		dialog.className = "tmfb-guide-dialog";
		dialog.setAttribute("aria-label", title);
		dialog.innerHTML = `<header><strong>${title}</strong><form method="dialog">
			<button type="submit" class="btn btn-default btn-sm">关闭</button></form></header>
			<img src="${image}" alt="Temu 后台${title}">`;
		this.$main[0].append(dialog);
		dialog.addEventListener("close", () => dialog.remove(), { once: true });
		dialog.showModal();
	}

	async show() {
		if (!this.loaded) {
			await this.loadBatchList();
			this.loaded = true;
		}
	}

	markDirty() {
		if (this.isApplyingBatch) return;
		this.dirty = this.userEdited && this.formSignature() !== this.savedFormSignature;
	}

	isSpecialSlot(slot) {
		return slot === this.shipmentSlot || slot === this.fulfillmentSlot || this.freightPaymentSlots.includes(slot);
	}

	fileState(slot) {
		return slot ? [
			slot.row_name || "", slot.file_type || "", slot.display_name || "", slot.file_url || "", slot.sort_order || 0, slot.notes || "",
			slot.pending_file ? [slot.pending_file.name, slot.pending_file.size, slot.pending_file.lastModified] : null,
		] : null;
	}

	formSignature() {
		return JSON.stringify({
			cost_center: this.costCenterControl?.get_value() || "",
			start_date: this.startDateControl?.get_value() || "",
			end_date: this.endDateControl?.get_value() || "",
			remarks: this.$main.find(".tmfb-remarks").val() || "",
			shipment: this.fileState(this.shipmentSlot),
			fulfillment: this.fileState(this.fulfillmentSlot),
			freight_payments: this.freightPaymentSlots.filter((slot) => slot.row_name || slot.pending_file).map(slot => this.fileState(slot)),
			files: this.fileSlots.map(slot => this.fileState(slot)),
		});
	}

	confirmDiscard(action) {
		this.markDirty();
		if (!this.dirty) return action();
		frappe.confirm("当前修改尚未保存，确定离开吗？", action);
	}

	makeEmptySlot(index) {
		return {
			client_id: frappe.utils.get_random(10), row_name: null,
			file_type: DEFAULT_FILE_TYPES[index - 1] || `文件 ${index}`,
			file_url: null, original_file_name: null, file_size: 0, file_hash: null,
			sort_order: index, uploaded_at: null, uploaded_by: null, notes: "", pending_file: null,
		};
	}

	makeFulfillmentSlot() {
		return { ...this.makeEmptySlot(INITIAL_FILE_SLOTS + 1), file_type: FULFILLMENT_FILE_TYPE, display_name: FULFILLMENT_DISPLAY_NAME, sort_order: -1 };
	}

	makeShipmentSlot() {
		return { ...this.makeEmptySlot(INITIAL_FILE_SLOTS + 1), file_type: SHIPMENT_LIST_FILE_TYPE, display_name: SHIPMENT_LIST_DISPLAY_NAME, sort_order: -3 };
	}

	makeFreightPaymentSlot() {
		const sortOrder = Math.min(-1, ...this.freightPaymentSlots.map((slot) => Number(slot.sort_order || -2))) - 1;
		return { ...this.makeEmptySlot(INITIAL_FILE_SLOTS + 2), file_type: FREIGHT_PAYMENT_FILE_TYPE, display_name: FREIGHT_PAYMENT_DISPLAY_NAME, sort_order: sortOrder };
	}

	ensureFreightPaymentEmptySlot() {
		if (!this.freightPaymentSlots.some((slot) => !slot.row_name && !slot.pending_file)) {
			this.freightPaymentSlots.push(this.makeFreightPaymentSlot());
		}
	}

	async startNewBatch(markDirty = false) {
		this.openRequest++;
		this.isOpeningBatch = false;
		this.isApplyingBatch = true;
		this.currentBatch = null;
		this.unlockGrant = null;
		this.fileSlots = Array.from({ length: INITIAL_FILE_SLOTS }, (_, index) => this.makeEmptySlot(index + 1));
		this.shipmentSlot = this.makeShipmentSlot();
		this.fulfillmentSlot = this.makeFulfillmentSlot();
		this.freightPaymentSlots = [];
		this.ensureFreightPaymentEmptySlot();
		await Promise.all([
			this.startDateControl.set_value(""),
			this.endDateControl.set_value(""),
			this.costCenterControl.set_value(""),
		]);
		this.$main.find(".tmfb-remarks").val("");
		this.$main.find(".tmfb-current-title").text("新建对账批次");
		this.$main.find(".tmfb-status-pill").text("草稿");
		this.$batchList.find(".tmfb-batch-item").removeClass("is-active");
		this.savedFormSignature = this.formSignature();
		this.userEdited = false;
		this.dirty = markDirty;
		this.isApplyingBatch = false;
		this.renderAccess();
	}

	getSlot(slotId) {
		return this.shipmentSlot?.client_id === slotId
			? this.shipmentSlot : this.fulfillmentSlot?.client_id === slotId
				? this.fulfillmentSlot : this.freightPaymentSlots.find((slot) => slot.client_id === slotId)
				|| this.fileSlots.find((slot) => slot.client_id === slotId);
	}

	setPendingFiles(slotId, files) {
		if (!this.canEditBatch()) return;
		const slot = this.getSlot(slotId);
		if (!slot) return;
		if (!this.freightPaymentSlots.includes(slot)) {
			this.setPendingFile(slotId, files[0]);
			return;
		}
		if (files.some((file) => !file.name?.toLowerCase().endsWith(".xlsx"))) {
			frappe.msgprint({ title: "文件格式不正确", message: "这里只允许上传 .xlsx 文件。", indicator: "red" });
			return;
		}
		this.stageFile(slot, files[0]);
		for (const file of files.slice(1)) {
			const newSlot = this.makeFreightPaymentSlot();
			this.freightPaymentSlots.push(newSlot);
			this.stageFile(newSlot, file);
		}
		this.ensureFreightPaymentEmptySlot();
		this.userEdited = true;
		this.markDirty();
		this.renderFileSlots();
	}

	setPendingFile(slotId, file) {
		if (!this.canEditBatch()) return;
		if (!file?.name?.toLowerCase().endsWith(".xlsx")) {
			frappe.msgprint({ title: "文件格式不正确", message: "这里只允许上传 .xlsx 文件。", indicator: "red" });
			return;
		}
		const slot = this.getSlot(slotId);
		if (!slot) return;
		this.stageFile(slot, file);
		if (!slot.file_type || (slot.sort_order > INITIAL_FILE_SLOTS && /^文件 \d+$/.test(slot.file_type))) {
			slot.file_type = file.name.replace(/\.xlsx$/i, "");
		}
		this.userEdited = true;
		this.markDirty();
		this.renderFileSlots();
	}

	stageFile(slot, file) {
		slot.pending_file = file;
		slot.replacementComparison = null;
		if (slot.file_type === FREIGHT_PAYMENT_FILE_TYPE) this.previewFreightPaymentTotals(slot, file);
		if (!slot.file_url) return;

		const comparison = { state: "checking", oldName: slot.original_file_name, newName: file.name };
		slot.replacementComparison = comparison;
		comparison.pending = this.fetchReplacementDetails(slot).then(details => {
			comparison.details = details;
			comparison.state = details.same_content ? "same" : "different";
		}, (error) => {
			comparison.state = "unavailable";
			comparison.error = error.message;
		}).finally(() => {
			if (this.getSlot(slot.client_id) === slot && slot.replacementComparison === comparison) {
				this.renderFileSlots();
			}
		});
	}

	replacementComparisonHtml(slot) {
		const state = slot.replacementComparison?.state;
		if (!state) return "";
		const [icon, label] = {
			checking: ["…", "正在对比文件"],
			same: ["✓", "替换文件一致"],
			different: ["✗", "替换文件不一致"],
			unavailable: ["!", "暂时无法对比文件"],
		}[state];
		const status = `<span aria-hidden="true">${icon}</span> ${label}`;
		const reviewable = state !== "checking";
		return `<div class="tmfb-replacement-comparison" data-comparison-state="${state}">
			${reviewable ? `<button type="button" class="tmfb-open-comparison" aria-haspopup="dialog">${status}</button>` : `<span role="status">${status}</span>`}
			<button type="button" class="btn btn-xs btn-link tmfb-dismiss-comparison" aria-label="关闭文件对比提示">×</button>
		</div>`;
	}

	showReplacementComparison(slot) {
		const comparison = slot?.replacementComparison;
		if (!comparison || comparison.state === "checking") return;

		const dialog = document.createElement("dialog");
		dialog.className = "tmfb-guide-dialog tmfb-comparison-dialog";
		dialog.setAttribute("aria-label", "替换文件对比");
		dialog.innerHTML = `<header><strong>替换文件对比</strong><form method="dialog">
			<button type="submit" class="btn btn-default btn-sm">关闭</button></form></header>
			<div class="tmfb-comparison-body">${this.replacementDetailsHtml(comparison)}</div>`;
		this.$main[0].append(dialog);
		dialog.addEventListener("close", () => dialog.remove(), { once: true });
		dialog.showModal();
	}

	async previewFreightPaymentTotals(slot, file) {
		slot.paidTotals = undefined;
		let totals = null;
		try {
			const result = await this.fetchXlsxPreview("preview_freight_payment_totals", file);
			totals = result.totals;
		} catch {
			// The save flow validates the file independently and reports upload failures.
		}
		if (this.getSlot(slot.client_id) === slot && slot.pending_file === file) {
			slot.paidTotals = totals;
			this.renderFileSlots();
		}
	}

	fetchReplacementDetails(slot) {
		return this.fetchXlsxPreview("preview_file_replacement", slot.pending_file, {
			batch_name: this.currentBatch.name,
			row_name: slot.row_name,
			file_url: slot.file_url,
		});
	}

	async fetchXlsxPreview(method, file, fields = {}) {
		const formData = new FormData();
		for (const [name, value] of Object.entries(fields)) formData.append(name, value);
		formData.append("file", file, file.name);
		const response = await fetch(`/api/method/${TEMU_BOOKKEEPING_METHOD}.${method}`, {
			method: "POST",
			headers: { "Accept": "application/json", "X-Frappe-CSRF-Token": frappe.csrf_token },
			body: formData,
			signal: AbortSignal.timeout(60000),
		});
		const payload = await response.json().catch(() => ({}));
		if (!response.ok || !payload.message || payload.message.error) {
			throw new Error(payload.message?.error || this.responseError(payload) || "暂时无法读取文件，请重试。");
		}
		return payload.message;
	}

	replacementDetailsHtml(comparison) {
		const { details, state } = comparison;
		const escape = (value) => frappe.utils.escape_html(String(value ?? "—"));
		const summary = `<dl class="tmfb-comparison-files">
			<div><dt>对比基准（已保存的版本）</dt><dd>${escape(details?.old_name || comparison.oldName)}</dd></div>
			<div><dt>本次所选文件</dt><dd>${escape(details?.new_name || comparison.newName)}</dd></div>
		</dl>`;
		if (state === "same") return `${summary}<p>两份文件的工作表和单元格内容一致。</p>`;
		if (state === "unavailable") {
			return `${summary}<p>${escape(comparison.error || "暂时无法对比这两份文件。")}</p>`;
		}
		const sheetChanges = [
			details.added_sheets.length ? `新增工作表 ${details.added_sheets.map(escape).join("、")}` : "",
			details.removed_sheets.length ? `移除工作表 ${details.removed_sheets.map(escape).join("、")}` : "",
		].filter(Boolean);
		const columnSummary = details.columns.map(column =>
			`<li>${escape(column.sheet)} · ${escape(column.field || column.column)}（${column.count} 处）</li>`).join("");
		const changes = details.details.map(row => {
			const change = row.kind === "added" ? "新增行" : row.kind === "removed" ? "移除行"
				: `${escape(row.field || row.column)}${row.field ? `（${escape(row.column)} 列）` : ""}`;
			const location = row.old_row === row.new_row ? `第 ${row.old_row} 行`
				: [row.old_row && `原第 ${row.old_row} 行`, row.new_row && `新第 ${row.new_row} 行`].filter(Boolean).join(" → ");
			return `<tr><td>${escape(row.sheet)} · ${escape(location)}${row.key ? `<small>${escape(row.key)}</small>` : ""}</td>
				<td>${change}</td><td>${escape(row.before)}</td><td>${escape(row.after)}</td></tr>`;
		}).join("");
		return `${summary}
			<p><strong>${details.changed_cells} 处单元格修改</strong> · 新增 ${details.added_rows} 行 · 移除 ${details.removed_rows} 行</p>
			${sheetChanges.length ? `<p>${sheetChanges.join(" · ")}</p>` : ""}
			${columnSummary ? `<ul class="tmfb-comparison-columns">${columnSummary}</ul>` : ""}
			${details.detail_count > details.details.length ? `<p>以下显示前 ${details.details.length} 项，共 ${details.detail_count} 项。</p>` : ""}
			${changes ? `<div class="tmfb-comparison-table"><table class="table table-bordered">
				<thead><tr><th>位置</th><th>字段</th><th>对比基准</th><th>本次所选文件</th></tr></thead>
				<tbody>${changes}</tbody>
			</table></div>` : ""}`;
	}

	async removeFile(slotId) {
		if (!this.canEditBatch()) return;
		const slot = this.getSlot(slotId);
		if (!slot) return;
		if (!slot.row_name) {
			if (this.freightPaymentSlots.includes(slot)) {
				this.freightPaymentSlots = this.freightPaymentSlots.filter((row) => row.client_id !== slotId);
				this.ensureFreightPaymentEmptySlot();
			} else if (slot.pending_file) slot.pending_file = null;
			else if (this.fileSlots.length > INITIAL_FILE_SLOTS) this.fileSlots = this.fileSlots.filter((row) => row.client_id !== slotId);
			this.userEdited = true;
			this.markDirty();
			this.renderFileSlots();
			return;
		}
		const name = this.currentBatch.name;
		const rowName = slot.row_name;
		const fileLabel = frappe.utils.escape_html(slot.original_file_name || slot.file_type);
		const keepPending = slot.pending_file ? "<br>已选的新文件会保留，点击「保存批次」后上传。" : "";
		frappe.confirm(`确定删除已保存的文件“${fileLabel}”吗？${keepPending}`, async () => {
			if (this.currentBatch?.name !== name || this.getSlot(slotId) !== slot || slot.row_name !== rowName || !this.canEditBatch()) return;
			try {
				const { message: batch } = await frappe.call({
					method: `${TEMU_BOOKKEEPING_METHOD}.delete_batch_file`,
					args: { batch_name: name, row_name: rowName, unlock_token: this.getUnlockToken() },
					freeze: true, freeze_message: "正在删除文件…",
				});
				if (this.currentBatch?.name === name && this.getSlot(slotId) === slot && slot.row_name === rowName) {
					this.applyFileDeletion(slot, batch);
				}
				this.batchList = this.batchList.map(row => row.name === name
					? { ...row, file_count: batch.file_count, status: batch.status, modified: batch.modified }
					: row);
				this.renderBatchList();
				frappe.show_alert({ message: "文件已删除", indicator: "green" });
			} catch (error) {
				this.showError("文件删除失败", error);
			}
		});
	}

	applyFileDeletion(slot, batch) {
		const saved = JSON.parse(this.savedFormSignature);
		const pending = slot.pending_file;
		const rowName = slot.row_name;

		if (slot === this.shipmentSlot) {
			const empty = this.makeShipmentSlot();
			saved.shipment = this.fileState(empty);
			if (!pending) this.shipmentSlot = empty;
		} else if (slot === this.fulfillmentSlot) {
			const empty = this.makeFulfillmentSlot();
			saved.fulfillment = this.fileState(empty);
			if (!pending) this.fulfillmentSlot = empty;
		} else if (this.freightPaymentSlots.includes(slot)) {
			saved.freight_payments = saved.freight_payments.filter(state => state[0] !== rowName);
			if (!pending) this.freightPaymentSlots = this.freightPaymentSlots.filter(item => item !== slot);
			this.ensureFreightPaymentEmptySlot();
		} else {
			const savedIndex = saved.files.findIndex(state => state[0] === rowName);
			if (savedIndex >= INITIAL_FILE_SLOTS) {
				saved.files.splice(savedIndex, 1);
				saved.files.forEach((state, index) => { state[4] = index + 1; });
			} else if (savedIndex >= 0) {
				saved.files[savedIndex] = this.fileState(this.makeEmptySlot(savedIndex + 1));
			}
			if (!pending) {
				const index = this.fileSlots.indexOf(slot);
				if (index < INITIAL_FILE_SLOTS) this.fileSlots[index] = this.makeEmptySlot(index + 1);
				else this.fileSlots.splice(index, 1);
			}
		}

		if (pending) {
			Object.assign(slot, {
				row_name: null, file_url: null, file_hash: null, file_size: 0, original_file_name: null,
				uploaded_at: null, uploaded_by: null, replacementComparison: null,
			});
		}
		this.currentBatch = batch;
		this.savedFormSignature = JSON.stringify(saved);
		this.reindexSlots();
		this.markDirty();
		this.$main.find(".tmfb-status-pill").text(batch.status || "草稿");
		this.renderFileSlots();
	}

	reindexSlots() {
		this.fileSlots.forEach((slot, index) => { slot.sort_order = index + 1; });
	}

	renderFileSlots() {
		this.reindexSlots();
		this.$main.find(".tmfb-shipment-slot").html(this.fulfillmentSlotHtml(this.shipmentSlot));
		this.$main.find(".tmfb-fulfillment-slot").html(this.fulfillmentSlotHtml());
		this.$main.find(".tmfb-freight-payment-slot").html(this.freightPaymentSlots.map((slot) => this.fulfillmentSlotHtml(slot)).join(""));
		this.$fileGrid.html(this.fileSlots.map((slot, index) => this.fileSlotHtml(slot, index)).join(""));
		this.$main.find(".tmfb-file-counter strong").text(
			this.fileSlots.filter((slot) => slot.file_url || slot.pending_file).length
			+ Number(Boolean(this.shipmentSlot?.file_url || this.shipmentSlot?.pending_file))
			+ Number(Boolean(this.fulfillmentSlot?.file_url || this.fulfillmentSlot?.pending_file))
			+ this.freightPaymentSlots.filter((slot) => slot.file_url || slot.pending_file).length
		);
	}

	freightPaymentTotalHtml(slot) {
		if (!slot.pending_file && !slot.file_url) return "";
		let text = slot.pending_file && slot.paidTotals === undefined ? "正在计算缴费金额…" : "暂时无法计算缴费金额";
		if (slot.paidTotals) {
			const formatter = new Intl.NumberFormat("zh-CN", { minimumFractionDigits: 2, maximumFractionDigits: 12 });
			const totals = Object.entries(slot.paidTotals).map(([currency, amount]) => `${currency} ${formatter.format(amount)}`);
			text = `店铺已缴费金额合计 ${totals.join(" · ")}`;
		}
		return `<span class="tmfb-paid-total" role="status">${frappe.utils.escape_html(text)}</span>`;
	}

	fulfillmentSlotHtml(slot = this.fulfillmentSlot) {
		const pending = slot.pending_file;
		const stored = Boolean(slot.file_url);
		const isShipment = slot === this.shipmentSlot;
		const isFreightPayment = this.freightPaymentSlots.includes(slot);
		const readOnly = !this.canEditBatch();
		const guide = slot === this.fulfillmentSlot ? "fulfillment" : isFreightPayment ? "freight-payment" : "";
		const guideButton = guide ? downloadGuideButton(guide) : "";
		const slotLabel = slot.display_name || (isShipment ? SHIPMENT_LIST_DISPLAY_NAME : isFreightPayment ? FREIGHT_PAYMENT_DISPLAY_NAME : FULFILLMENT_DISPLAY_NAME);
		const slotNumber = INITIAL_FILE_SLOTS + (isShipment ? 1 : isFreightPayment ? 3 + this.freightPaymentSlots.indexOf(slot) : 2);
		const displayName = pending?.name || slot.original_file_name || (isShipment ? "拖入发货单列表 XLSX 文件" : isFreightPayment ? "拖入店铺运费缴费详情 XLSX 文件（可多选）" : "拖入全部揽收费 XLSX 文件");
		const helper = pending ? (stored ? "待保存并替换本批次原文件" : "待保存")
			: stored ? this.fileSizeText(slot.file_size) : readOnly ? "当前批次仅可查看" : "也可以点击这里选择文件";
		const openLink = stored && !pending
			? `<a class="btn btn-xs btn-default tmfb-open-file" href="${frappe.utils.escape_html(slot.file_url)}" target="_blank" rel="noopener">查看文件</a>` : "";
		return `<article class="tmfb-file-slot tmfb-fulfillment-file-slot ${pending ? "has-pending" : stored ? "has-file" : "is-empty"}" data-slot-id="${slot.client_id}">
			<div class="tmfb-file-slot-head">
				<div class="tmfb-special-file-name">
					<input class="form-control tmfb-file-type" value="${frappe.utils.escape_html(slotLabel)}" placeholder="文件名称" aria-label="文件名称" ${readOnly ? "readonly" : ""}>
					${isShipment || isFreightPayment ? "" : '<span class="tmfb-fulfillment-warning">（<strong>一定要选择总已缴费金额(CNY)不要选择月份</strong>）</span>'}
				</div>
				<span class="tmfb-slot-number">${slotNumber}</span>
			</div>
			<div class="tmfb-file-slot-body" ${readOnly ? 'aria-disabled="true"' : 'tabindex="0" role="button"'}>
				<input type="file" class="tmfb-file-input" accept=".xlsx,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" ${isFreightPayment ? "multiple" : ""} ${readOnly ? "disabled" : ""} hidden>
				<div class="tmfb-file-icon" aria-hidden="true">${pending || stored ? "XLSX" : readOnly ? "—" : "+"}</div>
				<div class="tmfb-file-copy"><strong title="${frappe.utils.escape_html(displayName)}">${frappe.utils.escape_html(displayName)}</strong><span>${frappe.utils.escape_html(helper)}</span>
					${this.fileUploadTimeHtml(slot)}
					${isFreightPayment ? this.freightPaymentTotalHtml(slot) : ""}</div>
			</div>
			${this.replacementComparisonHtml(slot)}
			<div class="tmfb-file-actions">
				${guideButton}${openLink}${readOnly ? "" : `<button type="button" class="btn btn-xs btn-default tmfb-replace-file">${stored || pending ? "替换文件" : "选择文件"}</button>`}
				${!readOnly && (stored || pending) ? '<button type="button" class="btn btn-xs btn-link text-danger tmfb-remove-file">删除</button>' : ""}
			</div>
		</article>`;
	}

	fileSlotHtml(slot, index) {
		const pending = slot.pending_file;
		const stored = Boolean(slot.file_url);
		const readOnly = !this.canEditBatch();
		const displayName = pending?.name || slot.original_file_name || "拖入 XLSX 文件";
		const helper = pending ? (stored ? "待保存并替换原文件" : "待保存") : stored ? this.fileSizeText(slot.file_size)
			: readOnly ? "当前批次仅可查看" : "也可以点击这里选择文件";
		const stateClass = pending ? "has-pending" : stored ? "has-file" : "is-empty";
		const openLink = stored && !pending
			? `<a class="btn btn-xs btn-default tmfb-open-file" href="${frappe.utils.escape_html(slot.file_url)}" target="_blank" rel="noopener">查看</a>` : "";
		const removeLabel = slot.row_name ? "删除" : pending ? "移除" : this.fileSlots.length > INITIAL_FILE_SLOTS ? "移除位置" : "";
		const guide = slot.file_type === AD_RECONCILIATION_FILE_TYPE ? "ad-reconciliation"
			: REGIONAL_FINANCE_FILE_TYPES.has(slot.file_type) ? "regional-finance" : "";
		const guideButton = guide ? downloadGuideButton(guide) : "";
		let layoutClass = "tmfb-file-slot--extra";
		if (index <= 2) layoutClass = "tmfb-file-slot--pending";
		else if (index <= 5) layoutClass = "tmfb-file-slot--in-settlement";
		else if (index <= 8) layoutClass = "tmfb-file-slot--finance";
		else if (index === 9) layoutClass = "tmfb-file-slot--featured";
		else if (index < INITIAL_FILE_SLOTS) layoutClass = "tmfb-file-slot--advertising";
		const extraRow = index >= INITIAL_FILE_SLOTS ? `style="grid-row: ${6 + Math.floor((index - INITIAL_FILE_SLOTS) / 3)}"` : "";
		return `
			<article class="tmfb-file-slot ${stateClass} ${layoutClass}" ${extraRow} data-slot-id="${slot.client_id}">
				<div class="tmfb-file-slot-head">
					<input class="form-control tmfb-file-type" value="${frappe.utils.escape_html(slot.file_type || "")}" placeholder="文件类型" ${readOnly ? "readonly" : ""}>
					<span class="tmfb-slot-number">${index + 1}</span>
				</div>
				<div class="tmfb-file-slot-body" ${readOnly ? 'aria-disabled="true"' : 'tabindex="0" role="button"'}>
					<input type="file" class="tmfb-file-input" accept=".xlsx,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" ${readOnly ? "disabled" : ""} hidden>
					<div class="tmfb-file-icon" aria-hidden="true">${pending || stored ? "XLSX" : readOnly ? "—" : "+"}</div>
					<div class="tmfb-file-copy"><strong title="${frappe.utils.escape_html(displayName)}">${frappe.utils.escape_html(displayName)}</strong><span>${frappe.utils.escape_html(helper)}</span>
						${this.fileUploadTimeHtml(slot)}</div>
				</div>
				${this.replacementComparisonHtml(slot)}
				<div class="tmfb-file-actions">
					${openLink}${guideButton}${readOnly ? "" : `<button type="button" class="btn btn-xs btn-default tmfb-replace-file">${stored || pending ? "替换" : "选择文件"}</button>`}
					${!readOnly && removeLabel ? `<button type="button" class="btn btn-xs btn-link text-danger tmfb-remove-file">${removeLabel}</button>` : ""}
				</div>
			</article>`;
	}

	fileUploadTimeHtml(slot) {
		if (!slot.file_url || !slot.uploaded_at) return "";
		const label = slot.pending_file ? "原文件上传时间" : "上传时间";
		const timestamp = frappe.datetime.str_to_user(slot.uploaded_at);
		return `<span class="tmfb-upload-time">${label} ${frappe.utils.escape_html(timestamp)}</span>`;
	}

	fileSizeText(bytes) {
		const size = Number(bytes || 0);
		if (!size) return "文件已保存";
		if (size < 1024) return `${size} B`;
		if (size < 1024 * 1024) return `${(size / 1024).toFixed(1)} KB`;
		return `${(size / 1024 / 1024).toFixed(2)} MB`;
	}

	async loadBatchList() {
		try {
			const response = await frappe.call({ method: `${TEMU_BOOKKEEPING_METHOD}.get_batches` });
			this.batchList = response.message || [];
			this.renderBatchList();
		} catch (error) {
			this.showError("对账批次读取失败", error);
		}
	}

	renderBatchList() {
		const query = String(this.$main.find(".tmfb-search").val() || "").trim().toLowerCase();
		const rows = this.batchList.filter((row) => !query || `${row.name} ${row.cost_center || ""} ${row.remarks || ""}`.toLowerCase().includes(query));
		if (!rows.length) {
			this.$batchList.html('<div class="tmfb-empty-list">暂无对账批次</div>');
			return;
		}
		this.$batchList.html(rows.map((row) => {
			const range = row.start_date || row.end_date ? `${row.start_date || "未设置"} 至 ${row.end_date || "未设置"}` : "未设置日期";
			const locked = row.requires_unlock && !(row.name === this.currentBatch?.name && this.getUnlockToken());
			return `<button type="button" class="tmfb-batch-item ${row.name === this.currentBatch?.name ? "is-active" : ""}" data-name="${frappe.utils.escape_html(row.name)}">
				<span class="tmfb-batch-item-top"><strong>${frappe.utils.escape_html(row.name)}</strong>
				<em>${locked ? '<span title="历史批次已锁定" aria-label="历史批次已锁定">🔒</span> ' : ""}${Number(row.file_count || 0)} 个文件</em></span>
				<span class="tmfb-batch-range">${frappe.utils.escape_html(range)}</span>
				<span class="tmfb-batch-store">${frappe.utils.escape_html(row.cost_center || "未选择店铺")}</span>
				<span class="tmfb-batch-item-bottom"><span>${frappe.utils.escape_html(row.status || "草稿")}</span><time>${frappe.datetime.str_to_user(row.modified)}</time></span>
			</button>`;
		}).join(""));
	}

	async openBatch(name) {
		const request = ++this.openRequest;
		this.isOpeningBatch = true;
		this.renderAccess();
		try {
			const response = await frappe.call({ method: `${TEMU_BOOKKEEPING_METHOD}.get_batch`, args: { name } });
			if (request !== this.openRequest) return;
			this.isOpeningBatch = false;
			await this.applyBatch(response.message);
		} catch (error) {
			if (request === this.openRequest) this.showError("对账批次读取失败", error);
		} finally {
			if (request === this.openRequest && this.isOpeningBatch) {
				this.isOpeningBatch = false;
				this.renderAccess();
			}
		}
	}

	async applyBatch(batch, comparisons = new Map()) {
		this.isApplyingBatch = true;
		if (this.currentBatch?.name !== batch.name) this.unlockGrant = null;
		this.currentBatch = batch;
		const shipmentFile = (batch.files || []).find((row) => row.file_type === SHIPMENT_LIST_FILE_TYPE);
		const fulfillmentFile = (batch.files || []).find((row) => row.file_type === FULFILLMENT_FILE_TYPE);
		const freightPaymentFiles = (batch.files || []).filter((row) => row.file_type === FREIGHT_PAYMENT_FILE_TYPE)
			.sort((a, b) => Number(b.sort_order || 0) - Number(a.sort_order || 0));
		this.shipmentSlot = this.makeShipmentSlot();
		this.fulfillmentSlot = this.makeFulfillmentSlot();
		this.freightPaymentSlots = [];
		if (shipmentFile) {
			Object.assign(this.shipmentSlot, {
				row_name: shipmentFile.name, file_url: shipmentFile.file_url,
				original_file_name: shipmentFile.original_file_name,
				file_size: shipmentFile.file_size, file_hash: shipmentFile.file_hash,
				uploaded_at: shipmentFile.uploaded_at, uploaded_by: shipmentFile.uploaded_by,
				display_name: shipmentFile.display_name || SHIPMENT_LIST_DISPLAY_NAME,
				notes: shipmentFile.notes || "",
			});
		}
		if (fulfillmentFile) {
			Object.assign(this.fulfillmentSlot, {
				row_name: fulfillmentFile.name, file_url: fulfillmentFile.file_url,
				original_file_name: fulfillmentFile.original_file_name,
				file_size: fulfillmentFile.file_size, file_hash: fulfillmentFile.file_hash,
				uploaded_at: fulfillmentFile.uploaded_at, uploaded_by: fulfillmentFile.uploaded_by,
				display_name: fulfillmentFile.display_name || FULFILLMENT_DISPLAY_NAME,
				notes: fulfillmentFile.notes || "",
			});
		}
		this.freightPaymentSlots = freightPaymentFiles.map((row) => ({
			...this.makeEmptySlot(INITIAL_FILE_SLOTS + 2),
			client_id: frappe.utils.get_random(10), row_name: row.name,
			file_type: FREIGHT_PAYMENT_FILE_TYPE, file_url: row.file_url,
			display_name: row.display_name || FREIGHT_PAYMENT_DISPLAY_NAME,
			original_file_name: row.original_file_name, file_size: row.file_size,
			file_hash: row.file_hash, sort_order: Number(row.sort_order || -2),
			uploaded_at: row.uploaded_at, uploaded_by: row.uploaded_by,
			notes: row.notes || "", pending_file: null, paidTotals: row.paid_totals,
		}));
		this.ensureFreightPaymentEmptySlot();
		const storedFiles = [...(batch.files || [])].filter((row) => ![SHIPMENT_LIST_FILE_TYPE, FULFILLMENT_FILE_TYPE, FREIGHT_PAYMENT_FILE_TYPE].includes(row.file_type))
			.sort((a, b) => (a.sort_order || 0) - (b.sort_order || 0));
		this.fileSlots = Array.from({ length: INITIAL_FILE_SLOTS }, (_, index) => this.makeEmptySlot(index + 1));
		storedFiles.forEach((row) => {
			const fileType = row.file_type === LEGACY_AD_RECONCILIATION_FILE_TYPE ? AD_RECONCILIATION_FILE_TYPE : row.file_type;
			const namedPosition = DEFAULT_FILE_TYPES.indexOf(fileType);
			const position = namedPosition >= 0 && !this.fileSlots[namedPosition].row_name ? namedPosition : this.fileSlots.length;
			this.fileSlots[position] = {
				client_id: frappe.utils.get_random(10), row_name: row.name,
				file_type: fileType || DEFAULT_FILE_TYPES[position] || `文件 ${position + 1}`,
				file_url: row.file_url, original_file_name: row.original_file_name, file_size: row.file_size,
				file_hash: row.file_hash, sort_order: position + 1, uploaded_at: row.uploaded_at,
				uploaded_by: row.uploaded_by, notes: row.notes || "", pending_file: null,
			};
		});
		for (const slot of [this.shipmentSlot, this.fulfillmentSlot, ...this.freightPaymentSlots, ...this.fileSlots]) {
			slot.replacementComparison = comparisons.get(slot.row_name);
		}
		await Promise.all([
			this.startDateControl.set_value(batch.start_date || ""),
			this.endDateControl.set_value(batch.end_date || ""),
			this.costCenterControl.set_value(batch.cost_center || ""),
		]);
		this.$main.find(".tmfb-remarks").val(batch.remarks || "");
		this.$main.find(".tmfb-current-title").text(batch.name);
		this.$main.find(".tmfb-status-pill").text(batch.status || "草稿");
		this.savedFormSignature = this.formSignature();
		this.userEdited = false;
		this.dirty = false;
		this.isApplyingBatch = false;
		this.renderAccess();
	}

	async reloadCurrentBatch() {
		if (!this.currentBatch?.name) return;
		const response = await frappe.call({ method: `${TEMU_BOOKKEEPING_METHOD}.get_batch`, args: { name: this.currentBatch.name } });
		await this.applyBatch(response.message);
	}

	async saveBatch() {
		if (!this.canEditBatch()) return;
		let unlockToken = this.getUnlockToken();
		const startDate = this.startDateControl.get_value() || null;
		const endDate = this.endDateControl.get_value() || null;
		const costCenter = this.costCenterControl.get_value() || null;
		if (!costCenter) return frappe.msgprint("请选择代表Temu店铺的成本中心。");
		if (startDate && endDate && startDate > endDate) return frappe.msgprint("结束日期不能早于开始日期。");
		const allSlots = [this.shipmentSlot, this.fulfillmentSlot, ...this.freightPaymentSlots, ...this.fileSlots];
		const pendingSlots = allSlots.filter((slot) => slot.pending_file);
		const metadata = allSlots.filter((slot) => slot.row_name).map((slot) => ({
			name: slot.row_name, file_type: String(slot.file_type || "").trim(), display_name: slot.display_name || "", sort_order: slot.sort_order, notes: slot.notes || "",
		}));
		frappe.dom.freeze("正在保存对账批次…");
		try {
			await Promise.all(pendingSlots.map(slot => slot.replacementComparison?.pending));
			const saveResponse = await frappe.call({
				method: `${TEMU_BOOKKEEPING_METHOD}.save_batch`,
				args: { name: this.currentBatch?.name || null, start_date: startDate, end_date: endDate, cost_center: costCenter,
					remarks: this.$main.find(".tmfb-remarks").val() || "", file_metadata: metadata, unlock_token: unlockToken },
			});
			const batchName = saveResponse.message.name;
			unlockToken = saveResponse.message.unlock_token || unlockToken;
			for (const slot of pendingSlots) {
				const fileDoc = await this.uploadPrivateFile(slot.pending_file, batchName);
				try {
					let confirmMissing = 0;
					if (slot === this.fulfillmentSlot) {
						const preview = await frappe.call({
							method: `${TEMU_BOOKKEEPING_METHOD}.preview_fulfillment_upload`,
							args: { batch_name: batchName, file_doc_name: fileDoc.name },
						});
						const difference = preview.message || {};
						if (difference.missing_rows) {
							frappe.dom.unfreeze();
							const confirmed = await new Promise((resolve) => frappe.confirm(
								`新文件比上一版少 ${difference.missing_rows} 条费用。可能不是完整累计账单，继续上传会让这些费用从最新报表中消失。确定继续吗？`,
								() => resolve(true), () => resolve(false)
							));
							if (!confirmed) {
								await this.discardUnregisteredFile(batchName, fileDoc.name);
								const savedBatch = await frappe.call({
									method: `${TEMU_BOOKKEEPING_METHOD}.get_batch`, args: { name: batchName },
								});
								await this.applyBatch(savedBatch.message);
								await this.loadBatchList();
								frappe.show_alert({ message: "已取消导入，原账单未替换", indicator: "orange" });
								return;
							}
							frappe.dom.freeze("正在保存对账批次…");
							confirmMissing = 1;
						}
					}
					await frappe.call({
						method: `${TEMU_BOOKKEEPING_METHOD}.register_file`,
						args: { batch_name: batchName, file_doc_name: fileDoc.name, row_name: slot.row_name || null,
							file_type: String(slot.file_type || slot.pending_file.name).trim(), sort_order: slot.sort_order,
							display_name: slot.display_name || "",
							notes: slot.notes || "", confirm_missing: confirmMissing, unlock_token: unlockToken },
					});
				} catch (error) {
					try { await this.discardUnregisteredFile(batchName, fileDoc.name); } catch (cleanupError) { console.warn(cleanupError); }
					throw error;
				}
			}
			const syncResponse = await frappe.call({
				method: `${TEMU_BOOKKEEPING_METHOD}.sync_batch_data`,
				args: { batch_name: batchName, unlock_token: unlockToken },
			});
			const response = await frappe.call({ method: `${TEMU_BOOKKEEPING_METHOD}.get_batch`, args: { name: batchName } });
			const comparisons = new Map(allSlots.filter(slot => slot.row_name && slot.replacementComparison)
				.map(slot => [slot.row_name, slot.replacementComparison]));
			await this.applyBatch(response.message, comparisons);
			await this.loadBatchList();
			const syncResult = syncResponse.message || {};
			const message = syncResult.status === "unchanged"
				? `对账批次已保存，${syncResult.snapshots || 0} 份JSON和 ${syncResult.total || 0} 条数据完整，无需重复写入`
				: `对账批次已保存，已生成 ${syncResult.snapshots || 0} 份JSON并同步 ${syncResult.total || 0} 条数据`;
			frappe.show_alert({ message, indicator: "green" }, 9);
		} catch (error) {
			this.showError("对账批次保存失败", error);
		} finally {
			frappe.dom.unfreeze();
		}
	}

	discardUnregisteredFile(batchName, fileDocName) {
		return frappe.call({
			method: `${TEMU_BOOKKEEPING_METHOD}.discard_unregistered_file`,
			args: { batch_name: batchName, file_doc_name: fileDocName },
		});
	}

	uploadPrivateFile(file, batchName) {
		return new Promise((resolve, reject) => {
			const xhr = new XMLHttpRequest();
			xhr.open("POST", "/api/method/upload_file", true);
			xhr.setRequestHeader("Accept", "application/json");
			xhr.setRequestHeader("X-Frappe-CSRF-Token", frappe.csrf_token);
			xhr.onload = () => {
				let payload = {};
				try { payload = JSON.parse(xhr.responseText || "{}"); }
				catch (error) { return reject(new Error("文件上传返回了无法识别的内容。")); }
				if (xhr.status >= 200 && xhr.status < 300 && payload.message?.doctype === "File") return resolve(payload.message);
				reject(new Error(this.responseError(payload) || `文件上传失败（${xhr.status}）`));
			};
			xhr.onerror = () => reject(new Error("文件上传网络连接失败。"));
			const formData = new FormData();
			formData.append("file", file, file.name);
			formData.append("is_private", "1");
			formData.append("folder", "Home/Attachments");
			formData.append("doctype", TEMU_BOOKKEEPING_DOCTYPE);
			formData.append("docname", batchName);
			formData.append("fieldname", "files");
			xhr.send(formData);
		});
	}

	responseError(payload) {
		try {
			return JSON.parse(payload._server_messages || "[]").map((message) => JSON.parse(message).message).filter(Boolean).join("；");
		} catch (error) {
			return payload._error_message || payload.exception || "";
		}
	}

	deleteCurrentBatch() {
		if (!this.currentBatch?.can_delete || !this.canEditBatch()) return;
		const name = this.currentBatch.name;
		frappe.confirm(`确定删除整个批次“${frappe.utils.escape_html(name)}”吗？<br>其中保存的全部文件也会一起删除。`, async () => {
			if (this.currentBatch?.name !== name || !this.canEditBatch()) return;
			try {
				await frappe.call({ method: `${TEMU_BOOKKEEPING_METHOD}.delete_batch`, args: { name, unlock_token: this.getUnlockToken() },
					freeze: true, freeze_message: "正在删除批次及文件…" });
				await this.startNewBatch(false);
				await this.loadBatchList();
				frappe.show_alert({ message: "批次及文件已删除", indicator: "green" });
			} catch (error) {
				this.showError("批次删除失败", error);
			}
		});
	}

	showError(title, error) {
		console.error(title, error);
		frappe.msgprint({ title, message: error?.message || error?._server_messages || "请查看错误日志。", indicator: "red" });
	}
}
