const escape = value => String(value ?? "").replace(/[&<>"']/g, char =>
	({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[char]);

function externalLink(url, label) {
	if (typeof url !== "string" || !/^https?:\/\//i.test(url)) return "";
	return `<a href="${escape(url)}" target="_blank" rel="noopener noreferrer">${escape(label || url)}</a>`;
}

function fieldsList(items) {
	const filled = items.filter(([, value]) => value != null && value !== "");
	if (!filled.length) return '<p class="pcap-review-empty">暂无资料</p>';
	return `<dl class="pcap-review-fields">${filled.map(([label, value, html]) =>
		`<div><dt>${escape(label)}</dt><dd>${html ? value : escape(value)}</dd></div>`).join("")}</dl>`;
}

function table(headers, rows) {
	return `<div class="pcap-review-table"><table>
		<thead><tr>${headers.map(label => `<th scope="col">${escape(label)}</th>`).join("")}</tr></thead>
		<tbody>${rows.map(row => `<tr>${row.map(value => `<td>${escape(value ?? "—")}</td>`).join("")}</tr>`).join("")}</tbody>
	</table></div>`;
}

function reviewSection(title, contents) {
	return `<section class="pcap-review-section"><h4>${escape(title)}</h4>${contents}</section>`;
}

function currentDetails(fields, skus, record, shopifyLinks) {
	const skuRows = skus.map(sku => [
		sku.skuCode, sku.name, sku.name_zh, sku.price, sku.length, sku.width, sku.height, sku.weight,
		sku.skuCountry, sku.skuQuantity, sku.natural_language,
	]);
	const status = [record.push_status, record.push_message].filter(Boolean).join(" · ");
	const sourcePrice = record.source_price != null && record.source_price !== ""
		? [record.source_currency, record.source_price].filter(value => value != null && value !== "").join(" ") : "";
	return [
		reviewSection("商品资料", fieldsList([
			["英文标题", fields.title], ["中文标题", fields.title_zh], ["类目", fields.category],
			["英文产品系列", fields.collection_title], ["中文产品系列", fields.collection_title_zh],
			["英文描述", fields.description_en], ["中文描述", fields.description_zh], ["自然语言", fields.natural_language],
		])),
		reviewSection("搜索引擎资料", fieldsList([
			["英文页面标题", fields.seo_title], ["中文页面标题", fields.seo_title_zh],
			["英文元描述", fields.seo_description], ["中文元描述", fields.seo_description_zh], ["URL 名称", fields.seo_handle],
		])),
		reviewSection(`SKU 明细（${skus.length}）`, skuRows.length ?
			table(["SKU 编号", "英文名称", "中文名称", "售价", "长 cm", "宽 cm", "高 cm", "重 kg", "原产国", "库存", "自然语言"], skuRows) :
			'<p class="pcap-review-empty">暂无 SKU</p>'),
		reviewSection("ERPNext 记录", fieldsList([
			["记录编号", record.name], ["记录状态", record.b2b_upload ? "B2B 上传未完成" :
				record.workbench_draft === 1 ? "商品草稿" : record.name && record.workbench_draft === 0 ? "已保存" : ""],
			["采集人", record.owner], ["来源平台", record.market], ["来源商品编号", record.source_product_id],
			["来源价", sourcePrice], ["来源链接", externalLink(record.source_url, "打开来源商品"), true],
			["采集时间", record.captured_at], ["创建时间", record.creation], ["修改时间", record.modified],
			["Shopify 状态", status], ...shopifyLinks.map(link => [
				link.deleted_at ? "Shopify 已删除" : "Shopify 商品", externalLink(link.url, link.product_id) || escape(link.product_id), true,
			]),
		])),
	].join("");
}

function sourceDetails(raw) {
	let source;
	try {
		source = JSON.parse(raw);
	} catch {
		return "";
	}
	if (!source || typeof source !== "object" || Array.isArray(source)) return "";
	const skus = Array.isArray(source.skus) ? source.skus : [];
	const reviews = Array.isArray(source.reviews) ? source.reviews : [];
	const sections = [
		reviewSection("来源商品", fieldsList([
			["平台", source.siteLabel || source.siteKey || source.platform], ["采集模式", source.captureMode],
			["来源商品编号", source.sourceProductId || source.product_id], ["原始标题", source.title],
			["商品链接", externalLink(source.url || source.source_url, "打开来源商品"), true],
			["商品要点", source.amazonFiveBulletDescription], ["采集描述", source.description],
		])),
	];
	if (skus.length) {
		sections.push(reviewSection(`来源规格（${skus.length}）`, table(
			["名称", "来源编号", "采集价", "原始规格信息"],
			skus.map(sku => [sku?.name, sku?.sourceSkuId || sku?.asin, sku?.rawPrice || sku?.foreignRegularPrice || sku?.price,
				sku?.selectedName || sku?.rawText]),
		)));
	}
	for (const [label, urls] of [
		["来源主图", source.mainImages], ["来源详情图", source.detailImages],
		["来源规格图", skus.map(sku => sku?.image).filter(Boolean)],
	]) {
		if (!Array.isArray(urls) || !urls.length) continue;
		const links = urls.map(file => externalLink(typeof file === "string" ? file : file?.url || file?.src)).filter(Boolean);
		if (links.length) sections.push(reviewSection(`${label}（${links.length}）`,
			`<ol class="pcap-review-source-urls">${links.map(link => `<li>${link}</li>`).join("")}</ol>`));
	}
	if (Array.isArray(source.videos)) {
		const videos = source.videos.map((file, index) => externalLink(typeof file === "string" ? file : file?.url || file?.src,
			`来源视频 ${index + 1}`)).filter(Boolean);
		if (videos.length) sections.push(`<details class="pcap-review-section"><summary>来源视频（${videos.length}）</summary>
			<ol class="pcap-review-links">${videos.map(link => `<li>${link}</li>`).join("")}</ol></details>`);
	}
	if (reviews.length) {
		sections.push(`<details class="pcap-review-section"><summary>来源评价（${reviews.length}）</summary>${table(
			["评价内容", "日期", "规格"],
			reviews.map(review => typeof review === "string" ? [review] : [
				review?.content || review?.text || review?.body || review?.comment, review?.date || review?.time, review?.sku || review?.spec,
			].map(value => typeof value === "object" ? JSON.stringify(value) : value)),
		)}</details>`);
	}
	return sections.join("");
}

export function openProductCaptureReview({ root, button, record, fields, skus, groups, load, restore }) {
	const dialog = document.createElement("dialog");
	dialog.className = "pcap-review-dialog";
	dialog.setAttribute("aria-label", "商品信息审查");
	dialog.innerHTML = `
		<header class="pcap-review-header">
			<div><h3>商品信息审查</h3><p>${escape(fields.title_zh || fields.title || record.b2b_upload?.title || "商品草稿")}</p></div>
			<button type="button" class="btn btn-default btn-sm" data-review-close>关闭</button>
		</header>
		<p class="pcap-review-status" role="status">${load ? "正在读取保存记录和原图…" : ""}</p>
		<div class="pcap-review-body" tabindex="0" role="region" aria-label="商品审查内容">
			<section class="pcap-review-part" aria-label="当前商品">
				<h4>当前商品</h4><div data-review-current></div>
			</section>
			<section class="pcap-review-part" aria-label="图片与原图">
				<h4>图片与原图</h4><div data-review-images></div>
			</section>
			<section class="pcap-review-part" aria-label="插件采集原文">
				<h4>插件采集原文</h4><div data-review-source></div>
			</section>
		</div>`;
	root.append(dialog);
	const current = dialog.querySelector("[data-review-current]");
	const imagesPanel = dialog.querySelector("[data-review-images]");
	const sourcePanel = dialog.querySelector("[data-review-source]");
	const links = new Map();
	const status = dialog.querySelector('[role="status"]');
	let saved = {};
	dialog.querySelector("[data-review-close]").addEventListener("click", () => dialog.close());
	dialog.addEventListener("close", () => {
		for (const url of links.values()) URL.revokeObjectURL(url);
		dialog.remove();
		if (button.isConnected) button.focus({ preventScroll: true });
	}, { once: true });

	function imageUrl(url, file) {
		if (typeof url === "string" && /^(?:\/private\/files\/|\/files\/|blob:)/.test(url)) return url;
		if (!(file instanceof Blob)) return "";
		if (!links.has(file)) links.set(file, URL.createObjectURL(file));
		return links.get(file);
	}
	function thumbnail(url, label) {
		return url ? `<figure><a href="${escape(url)}" target="_blank" rel="noopener noreferrer">
			<img src="${escape(url)}" alt="${escape(label)}" loading="lazy"></a><figcaption>${escape(label)}</figcaption></figure>` : "";
	}

	function renderImages() {
		const archive = new Map((saved.archive || []).map(image => [image.name, image]));
		const used = new Set();
		const imageGroups = [["main", "主图"], ["detail", "详情图"], ...skus.map((sku, index) => [
			"sku_" + sku.id, `SKU ${index + 1}${sku.name_zh || sku.name ? " · " + (sku.name_zh || sku.name) : ""}`,
		])];
		const sections = [];
		for (const [key, label] of imageGroups) {
			const images = groups[key] || [];
			if (!images.length) continue;
			const cards = images.map((image, index) => {
				const edit = { ...saved.image_edits?.[key]?.[image.name], ...image };
				const redraw = imageUrl(archive.get(edit.redraw_original_name)?.file_url, edit.redrawOriginalFile);
				const original = imageUrl(edit.original_url || archive.get(edit.original_name)?.file_url, edit.originalFile);
				if (redraw) used.add(edit.redraw_original_name);
				if (original) used.add(edit.original_name);
				return `<div class="pcap-review-photo-set">
					${thumbnail(imageUrl(image.file_url, image.file), `${index + 1} · 当前图片`)}
					${thumbnail(redraw, "重绘前原图")}
					${thumbnail(original && original !== redraw ? original : "", "裁切前原图")}
				</div>`;
			});
			sections.push(reviewSection(`${label}（${images.length}）`, `<div class="pcap-review-gallery">${cards.join("")}</div>`));
		}
		const remaining = [...archive.values()].filter(image => !used.has(image.name));
		if (remaining.length) sections.push(reviewSection(`其他保留的原图（${remaining.length}）`,
			`<div class="pcap-review-gallery">${remaining.map(image => thumbnail(imageUrl(image.file_url), image.file_name)).join("")}</div>`));
		const removed = Object.entries(groups).flatMap(([bucket, images]) => bucket.startsWith("removed_") ?
			images.map(image => ({ bucket, image })) : []);
		if (removed.length) {
			const groupNames = new Map(imageGroups);
			const cards = removed.map(({ image, bucket }, index) => {
				const group = bucket.slice("removed_".length);
				const label = groupNames.get(group) || "已移除的 SKU";
				return `<div class="pcap-review-removed-image">
					${thumbnail(imageUrl(image.file_url, image.file), label)}
					${restore ? `<button type="button" class="btn btn-default btn-xs" data-restore-review-image="${index}">恢复图片</button>` : ""}
				</div>`;
			});
			sections.push(reviewSection(`已移除图片（${removed.length}）`,
				`<div class="pcap-review-gallery">${cards.join("")}</div><p class="pcap-review-recovery-status" role="status"></p>`));
		}
		imagesPanel.innerHTML = sections.join("") || '<p class="pcap-review-empty">暂无图片</p>';
		imagesPanel.querySelectorAll("[data-restore-review-image]").forEach(button => {
			button.addEventListener("click", () => {
				const { bucket, image } = removed[Number(button.dataset.restoreReviewImage)];
				try {
					const { destination, added } = restore(bucket, image);
					groups[bucket] = groups[bucket].filter(item => item !== image);
					if (added) (groups[destination] ??= []).push(image);
					renderImages();
					const result = imagesPanel.querySelector(".pcap-review-recovery-status") || document.createElement("p");
					if (!result.isConnected) imagesPanel.append(result);
					result.textContent = destination === bucket.slice("removed_".length) ? "已恢复到原图片分组。" :
						"原 SKU 图片位置不可用，已恢复到主图。";
				} catch (error) {
					imagesPanel.querySelector(".pcap-review-recovery-status").textContent = error.message;
				}
			});
		});
	}
	function render() {
		current.innerHTML = currentDetails(fields, skus, { ...record, ...saved.record }, saved.shopify_links || []);
		renderImages();
		if (!saved.raw_json) {
			sourcePanel.innerHTML = `<p class="pcap-review-empty">${load && status.textContent ? "采集原文暂未读取。" : "这件商品没有插件采集原文。"}</p>`;
			return;
		}
		sourcePanel.innerHTML = sourceDetails(saved.raw_json) + `<details class="pcap-review-section">
			<summary>完整原始 JSON</summary><pre></pre></details>`;
		const raw = sourcePanel.lastElementChild;
		raw.addEventListener("toggle", () => {
			const pre = raw.querySelector("pre");
			if (!raw.open || pre.textContent) return;
			try {
				pre.textContent = JSON.stringify(JSON.parse(saved.raw_json), null, 2);
			} catch {
				pre.textContent = saved.raw_json;
			}
		});
	}
	render();
	dialog.showModal();
	if (load) {
		void load().then(data => {
			if (!dialog.open) return;
			saved = data || {};
			status.textContent = "";
			render();
		}).catch(() => {
			if (dialog.open) status.textContent = "保存记录和原图读取失败，请关闭窗口后重试。";
		});
	}
}
