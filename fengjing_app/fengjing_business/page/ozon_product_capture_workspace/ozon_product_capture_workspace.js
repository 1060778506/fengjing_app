frappe.pages.ozon_product_capture_workspace.on_page_load = wrapper => {
	const page = frappe.ui.make_app_page({ parent: wrapper, title: "Ozon 商品采集工作台", single_column: true });
	wrapper.ozonProductCapture = new OzonProductCaptureWorkspace(page);
};
frappe.pages.ozon_product_capture_workspace.on_page_show = wrapper => wrapper.ozonProductCapture?.loadList();

class OzonProductCaptureWorkspace {
	constructor(page) {
		this.api = "fengjing_app.fengjing_business.doctype.ozon_product_capture.ozon_product_capture.";
		this.root = $("<div class='ozon-capture'></div>").appendTo(page.main);
		this.page = 1;
		this.listRequest = 0;
		this.detailRequest = 0;
		this.selected = "";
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
		this.root.on("submit", "[data-edit]", event => {
			event.preventDefault();
			void this.saveDetails(event.currentTarget);
		});
		this.root.on("click", "[data-remove]", () => this.confirmDelete());
		this.root.on("click", "[data-open-record]", () => {
			if (this.selected) frappe.set_route("Form", "Ozon Product Capture", this.selected);
		});
		page.set_secondary_action("刷新", () => {
			void this.loadList();
			if (this.selected && !this.dirty && !this.working) void this.loadRecord(this.selected);
		}, "refresh");
		this.root.on("input", "[data-edit] :input", () => { this.dirty = true; });
		frappe.realtime.on("fengjing_ozon_product_capture", ({ name }) => {
			if (!this.root[0].isConnected) return;
			void this.loadList();
			if (name === this.selected && !this.dirty && !this.working) void this.loadRecord(name);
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
					<strong>${this.esc(row.product_title || row.source_title)}</strong>
					<small>${this.esc(row.source_site)} · ${row.upload_complete ? "上传完成" : "上传未完成"}</small>
				</button>`).join("") || '<p class="text-muted">没有符合条件的采集记录。</p>');
			this.root.find("[data-pages]").html(`
				${result.page > 1 ? `<button type="button" class="btn btn-default btn-xs" data-page="${result.page - 1}">上一页</button>` : ""}
				${result.more ? `<button type="button" class="btn btn-default btn-xs" data-page="${result.page + 1}">下一页</button>` : ""}`);
		} catch {
			if (request === this.listRequest) this.root.find("[data-records]").text("读取采集列表失败，请刷新。");
		}
	}

	async loadRecord(name, discard = false) {
		if (this.working) return;
		if (this.dirty && name !== this.selected && !discard) {
			frappe.confirm("放弃尚未保存的草稿修改？", () => void this.loadRecord(name, true));
			return;
		}
		const request = ++this.detailRequest;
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

	renderRecord() {
		const { record, images, skus, upload, can_edit, can_delete, raw_json } = this.data;
		const original = /^https?:\/\//i.test(record.source_url || "")
			? `<a href="${this.esc(record.source_url)}" target="_blank" rel="noopener noreferrer">打开来源商品</a>` : "";
		const gallery = (files = []) => files.map(file => `
			<a href="${this.esc(file.url)}" target="_blank" rel="noopener noreferrer">
				<img src="${this.esc(file.url)}" alt="采集图片" loading="lazy">
			</a>`).join("") || '<span class="text-muted">暂无图片</span>';
		this.root.find("[data-detail]").html(`
			<header class="ozon-capture-heading">
				<div>
					<h3>${this.esc(record.product_title || record.source_title)}</h3>
					<div class="text-muted">${this.esc(record.source_site)} · ${this.esc(record.source_product_id)}
						· ${record.upload_complete ? "上传完成" : "上传未完成"} · ${upload.received}/${upload.expected} 张图片</div>
				</div>
				<div class="ozon-capture-actions">
					<button type="button" class="btn btn-default btn-sm" data-open-record>打开记录</button>
					${can_delete ? '<button type="button" class="btn btn-default btn-sm" data-remove>移除草稿</button>' : ""}
				</div>
			</header>
			<div class="ozon-capture-source">
				<strong>原始标题</strong> ${this.esc(record.source_title)} ${original}
			</div>
			<form data-edit>
				<fieldset ${can_edit ? "" : "disabled"}>
					<label>草稿标题<input class="form-control" name="title" maxlength="140" value="${this.esc(record.product_title)}"></label>
					<label>备注<textarea class="form-control" name="notes" rows="2" maxlength="2000">${this.esc(record.notes)}</textarea></label>
					${can_edit ? '<button type="submit" class="btn btn-primary btn-sm">保存草稿</button>' : ""}
				</fieldset>
			</form>
			<p class="text-muted" role="status" data-save-status></p>
			<section class="ozon-capture-section"><h4>主图</h4><div class="ozon-capture-images">${gallery(images.main)}</div></section>
			<section class="ozon-capture-section"><h4>详情图</h4><div class="ozon-capture-images">${gallery(images.detail)}</div></section>
			<section class="ozon-capture-section"><h4>评论图</h4><div class="ozon-capture-images">${gallery(images.review)}</div></section>
			<section class="ozon-capture-section"><h4>SKU 明细</h4>
				<div class="ozon-capture-skus">${skus.map((sku, index) => `<article>
					<strong>${this.esc(sku.name || `SKU ${index + 1}`)}</strong>
					${sku.price ? `<small class="text-muted">来源价 ${this.esc(sku.price)}</small>` : ""}
					<div class="ozon-capture-images">${gallery(images[sku.group])}</div>
				</article>`).join("") || '<p class="text-muted">暂无 SKU</p>'}</div>
			</section>
			<details class="ozon-capture-section" data-raw>
				<summary>插件原始 JSON</summary><pre></pre>
			</details>`);
		const raw = this.root.find("[data-raw]")[0];
		raw.addEventListener("toggle", () => {
			if (!raw.open || raw.lastElementChild.textContent) return;
			try {
				raw.lastElementChild.textContent = JSON.stringify(JSON.parse(raw_json), null, 2);
			} catch {
				raw.lastElementChild.textContent = raw_json || "";
			}
		});
	}

	async saveDetails(form) {
		if (this.working || !this.data?.can_edit) return;
		const values = Object.fromEntries(new FormData(form));
		const { name, modified } = this.data.record;
		this.working = true;
		this.root.find("[data-save-status]").empty();
		form.querySelector("fieldset").disabled = true;
		try {
			const saved = await frappe.xcall(this.api + "save_ozon_capture_details", { name, modified, ...values });
			Object.assign(this.data.record, saved);
			this.dirty = false;
			this.renderRecord();
			void this.loadList();
			frappe.show_alert({ message: "草稿已保存", indicator: "green" });
		} catch {
			this.root.find("[data-save-status]").text("保存失败，请检查提示，刷新后可以重试。");
		} finally {
			this.working = false;
			form.querySelector("fieldset").disabled = false;
		}
	}

	confirmDelete() {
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
