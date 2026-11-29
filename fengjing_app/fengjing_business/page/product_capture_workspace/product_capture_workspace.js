frappe.pages.product_capture_workspace.on_page_load = (wrapper) => {
	const page = frappe.ui.make_app_page({ parent: wrapper, title: "商品采集工作台", single_column: true });
	wrapper.productCapture = new ProductCaptureWorkspace(page);
};

frappe.pages.product_capture_workspace.on_page_show = (wrapper) => wrapper.productCapture?.refresh();

class ProductCaptureWorkspace {
	constructor(page) {
		const base = "fengjing_app.fengjing_business.doctype.fengjing_product_capture.";
		this.api = base + "fengjing_product_capture.";
		this.pushApi = base + "shopify_push.queue_push";
		this.root = $('<div class="pcap"></div>').appendTo(page.main);
		this.page = 1;
		this.listRequest = 0;
		this.detailRequest = 0;
		this.selected = "";
		this.root.html(`
			<div class="pcap-header"><div><h2>商品采集工作台</h2><p>查看已采集的商品和图片，编辑并推送 Shopify 草稿。</p></div>
				<a class="btn btn-default btn-sm" href="/app/fengjing-product-capture">全部采集记录</a>
			</div>
			<div class="pcap-grid">
				<aside class="pcap-list"><label>搜索商品<input data-search type="search" class="form-control" placeholder="标题、商品编号或站点"></label>
					<div data-list></div><div data-pages class="pcap-actions"></div>
				</aside>
				<section data-detail class="pcap-detail"><div class="pcap-empty">请选择一款商品。</div></section>
			</div>`);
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
			if (name === this.selected) return;
			if (this.dirty) return frappe.confirm("放弃尚未保存的编辑？", () => this.loadRecord(name));
			this.loadRecord(name);
		});
		this.root.on("input change", "[data-publish]", () => { this.dirty = true; });
		this.root.on("change", "[data-store]", () => this.renderStoreLink());
		this.root.on("click", "[data-push]", () => this.push());
		this.root.on("submit", "form[data-editor]", (event) => {
			event.preventDefault();
			this.save(event.currentTarget);
		});
		page.set_primary_action("刷新", () => {
			if (this.working) return;
			if (this.dirty) return frappe.confirm("放弃尚未保存的编辑并刷新？", () => this.refresh(true));
			this.refresh(true);
		}, "refresh");
	}

	esc(value) { return frappe.utils.escape_html(String(value ?? "")); }

	refresh(force = false) {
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
					<strong>${this.esc(row.source_title)}</strong>
					<small>${this.esc(row.platform)} · ${this.esc(row.market)} · ${this.esc(row.source_product_id)}</small>
				</button>`
			).join("") || '<div class="pcap-empty">暂无匹配的采集记录。</div>');
			this.root.find("[data-pages]").html(message.page > 1 || message.more ? `
				<button type="button" class="btn btn-default btn-sm" data-page="${message.page - 1}" ${message.page <= 1 ? "disabled" : ""}>上一页</button>
				<button type="button" class="btn btn-default btn-sm" data-page="${message.page + 1}" ${!message.more ? "disabled" : ""}>下一页</button>` : "");
		} catch {
			if (request === this.listRequest) this.root.find("[data-list]").text("读取失败，请刷新重试。");
		}
	}

	async loadRecord(name, keepSelection = false) {
		const request = ++this.detailRequest;
		const newRecord = name !== this.selected;
		if (newRecord) this.root.find("[data-detail]").html('<div class="pcap-empty">正在读取商品…</div>');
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
		const { record, images, stores } = this.data;
		const source = record.source_url && /^https?:\/\//i.test(record.source_url)
			? `<a href="${this.esc(record.source_url)}" target="_blank" rel="noopener noreferrer">打开原商品 ↗</a>` : "";
		const sourcePrice = record.source_currency ? ` · ${this.esc(record.source_currency)} ${this.esc(record.source_price)}` : "";
		const shopOptions = stores.map(store => `<option value="${this.esc(store.id)}" ${store.available ? "" : "disabled"}>${this.esc(store.domain)}${store.available ? "" : "（需要 myshopify.com 域名）"}</option>`).join("");
		this.root.find("[data-detail]").html(`
			<header class="pcap-detail-head"><div><h3>${this.esc(record.source_title)}</h3>
			<small>${this.esc(record.platform)} · ${this.esc(record.market)} · ${this.esc(record.source_product_id)}${sourcePrice}</small></div>
			<a href="/app/fengjing-product-capture/${encodeURIComponent(record.name)}">原始记录 ↗</a></header>
			<div class="pcap-body">
				<section><h4>采集图片 <small>${images.length} 张</small></h4>
					<div class="pcap-images">${images.map((image, index) => `
						<figure><a href="${this.esc(image.file_url)}" target="_blank" rel="noopener noreferrer">
								<img src="${this.esc(image.file_url)}" alt="采集图片 ${index + 1}" loading="lazy"></a>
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
						<button type="submit" class="btn btn-default btn-sm">保存资料</button>
						<select class="form-control" data-store aria-label="Shopify 店铺">${shopOptions || '<option value="">未配置 Shopify 店铺</option>'}</select>
						<button type="button" class="btn btn-primary btn-sm" data-push>推送到 Shopify</button>
					</div>
					<div class="pcap-status" role="status" data-status></div>
					<div data-shopify-link></div>
				</form>
			</div>`);
		const first = stores.find(store => store.available);
		if (first) this.root.find("[data-store]").val(first.id);
		this.patchStatus(this.data);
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
		const linked = this.data.shopify?.[store];
		this.root.find("[data-shopify-link]").html(linked?.admin_url && /^https:\/\/[a-z0-9-]+\.myshopify\.com\//i.test(linked.admin_url)
			? `<a href="${this.esc(linked.admin_url)}" target="_blank" rel="noopener noreferrer">打开 Shopify 商品 ↗</a>` : "");
		this.updateButtons();
	}

	updateButtons() {
		const busy = ["排队中", "推送中"].includes(this.data?.record.push_status);
		this.root.find("[data-push]").prop("disabled", this.working || busy || !this.root.find("[data-store]").val());
		this.root.find('button[type="submit"]').prop("disabled", this.working || busy);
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
		const imageIds = this.root.find("[data-image]:checked").map((_, item) => item.value).get();
		if (imageIds.length > 20) return frappe.msgprint("每次最多推送 20 张图片。");
		const confirm = this.data.shopify[store] ? "更新已关联的 Shopify 商品？" : "在选中的店铺创建 Shopify 草稿？";
		frappe.confirm(confirm, async () => {
			if (this.working) return;
			this.working = true;
			this.updateButtons();
			try {
				await frappe.xcall(this.pushApi, { name: record.name, modified: record.modified, store, image_ids: JSON.stringify(imageIds) });
				await this.loadRecord(record.name, true);
			} finally {
				this.working = false;
				this.updateButtons();
			}
		});
	}
}
