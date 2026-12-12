const MULTIPLIERS = [1, 1.2, 1.3, 1.4, 1.5, 2, 2.5, 3, 3.5, 4, 4.5];
const VAT_RATE = 0.22;
const LABELING_FEE_CNY = 2;
const money = value => "¥" + value.toFixed(2);
const safeNumber = value => Number.isFinite(value) && value >= 0;
const grams = value => value.toLocaleString("zh-CN", { maximumFractionDigits: 2 });

export function calculateOglFreight(route, weight, dimensions) {
	const volume = route.divisor ? dimensions.reduce((volume, mm) => volume * (mm / 10), 1) * 1000 / route.divisor : 0;
	const billable = Math.max(weight, volume);
	const perGram = route.rate / 1000;
	return { volume, billable, perGram, freight: route.fixed + billable * perGram };
}

function minimumPrice(route, base, factor, fx) {
	const percent = route.ogl_service_pct / 100;
	const floor = route.ogl_min_rub * fx;
	const cap = route.ogl_max_rub * fx;
	const minPrice = route.min_value + (route.value_exclusive ? 0.01 : 0);
	let best = Infinity;
	if (!percent) return Math.ceil(Math.max(minPrice, factor * (base + floor)) * 100 - 1e-8) / 100;
	// Within each fee range, fee = fixed + slope × price. Solve price ≥ factor × (base + fee).
	for (const [lower, upper, fixed, slope] of [[0, floor / percent, floor, 0],
		[floor / percent, cap / percent, 0, percent], [cap / percent, Infinity, cap, 0]]) {
		const denominator = 1 - factor * slope;
		if (denominator <= 0) continue;
		const candidate = Math.ceil(Math.max(minPrice, lower, factor * (base + fixed) / denominator) * 100 - 1e-8) / 100;
		if (candidate <= upper + 1e-9) best = Math.min(best, candidate);
	}
	return best;
}

export function calculateOzonSkuPrice({ cost, weight, dimensions, markup, commission, extra, fx, vatMode }, multiplier, tariffs) {
	const product = cost * multiplier;
	const includedVatRate = vatMode === "included" ? VAT_RATE / (1 + VAT_RATE) : 0;
	const retained = 1 - commission / 100 - includedVatRate;
	if (retained <= 0) return { error: "佣金与含税售价中的增值税合计须低于 100%。" };
	const factor = (1 + markup / 100) * (1 + extra / 100) / retained;
	for (const route of tariffs) {
		const kg = weight / 1000;
		if (kg < route.min_weight || (route.min_exclusive && kg <= route.min_weight) || kg > route.max_weight) continue;
		const missingDimensions = route.divisor && (dimensions.length !== 3 || !dimensions.every(mm => Number.isFinite(mm) && mm > 0));
		const { volume, billable, perGram, freight } = calculateOglFreight(route, weight, missingDimensions ? [0, 0, 0] : dimensions);
		const baseCost = product + freight + LABELING_FEE_CNY;
		const price = minimumPrice(route, baseCost, factor, fx);
		if (!(price <= route.max_value)) continue;
		if (missingDimensions) return { error: "此价位进入 " + route.name + "，请补全包装长宽高。" };
		const serviceRub = Math.min(route.ogl_max_rub, Math.max(route.ogl_min_rub, price / fx * route.ogl_service_pct / 100));
		const service = serviceRub * fx;
		const subtotal = baseCost + service;
		const afterMarkup = subtotal * (1 + markup / 100);
		const beforeExtra = afterMarkup / retained;
		const calculated = beforeExtra * (1 + extra / 100);
		const vatCents = Math.round(price * (vatMode === "added" ? VAT_RATE : includedVatRate) * 100 + 1e-9);
		const vat = vatCents / 100;
		const buyerPrice = vatMode === "added" ? (Math.round(price * 100) + vatCents) / 100 : price;
		return { route, freight, volume, billable, perGram, product, serviceRub, service, subtotal, afterMarkup, beforeExtra,
			calculated, price, vat, buyerPrice };
	}
	return { error: "这个倍数未得到符合 OGL 货值和实重分档的售价。" };
}

export function openOzonSkuPriceCalculator({ root, input, sku, parcel, offerId, loadPricing, apply }) {
	const dialog = document.createElement("dialog");
	dialog.className = "ozon-capture-dialog ozon-sku-price-dialog";
	dialog.dataset.ozonPriceDialog = "";
	dialog.setAttribute("aria-label", "Ozon SKU 价格计算");
	dialog.innerHTML = `
		<header><h3>Ozon SKU 价格计算</h3><p class="text-muted" data-price-sku></p></header>
		<form data-price-form autocomplete="off">
			<div class="ozon-sku-price-fields">
				<label>采购价（CNY）<input class="form-control" name="cost" type="number" min="0" step="any" required></label>
				<label>包装毛重（g）<input class="form-control" name="weight" type="number" min="1" max="35000" step="1" required></label>
				<label>包装长度（mm）<input class="form-control" name="length" type="number" min="0.01" max="2000" step="any"></label>
				<label>包装宽度（mm）<input class="form-control" name="width" type="number" min="0.01" max="2000" step="any"></label>
				<label>包装高度（mm）<input class="form-control" name="height" type="number" min="0.01" max="2000" step="any"></label>
				<label>成本加成（%）<input class="form-control" name="markup" type="number" min="0" step="any" value="28" required></label>
				<label>佣金（%）<input class="form-control" name="commission" type="number" min="0" max="99" step="any" value="18" required></label>
				<label>额外加价（%）<input class="form-control" name="extra" type="number" min="0" step="any" value="0" required></label>
				<label>跨境增值税<select class="form-control" name="vatMode">
					<option value="none">未计入</option>
					<option value="added">22% 试算 · 买家另付</option>
					<option value="included" selected>22% 试算 · 后台价含税</option>
				</select></label>
				<label>1 RUB 折合 CNY<input class="form-control" name="fx" type="number" min="0" step="any"></label>
			</div>
			<p class="text-muted ozon-sku-price-meta"><span>OGL 单件报价 · 人民币货值分档 ·
				<a href="https://global-help.ozon.com/zh/commissions/ozon-fees/ogl-rates?region=CHN"
					target="_blank" rel="noopener noreferrer">2026-08-24 OGL 费率</a></span><span data-price-fx-note>正在读取 ERPNext 汇率…</span></p>
			<p class="text-muted ozon-sku-price-meta" data-vat-note hidden></p>
			<div class="ozon-sku-price-table-scroll" role="region" tabindex="0" aria-label="售价计算明细">
				<table class="ozon-sku-price-table">
					<thead><tr><th scope="col">采购价倍数</th><th scope="col">商品成本</th><th scope="col">OGL 运输费</th><th scope="col">电子服务费</th><th scope="col">贴单费</th><th scope="col">成本加成后</th>
						<th scope="col" data-price-deductions>计入佣金</th><th scope="col">后台售价 · 回填</th><th scope="col">增值税</th><th scope="col">买家商品价</th></tr></thead>
					<tbody data-price-results></tbody>
				</table>
			</div>
			<footer><small class="text-muted" role="status" data-price-message></small>
				<button type="button" class="btn btn-default btn-sm" data-close-price>关闭</button></footer>
		</form>`;
	root.append(dialog);
	const find = selector => dialog.querySelector(selector);
	const form = find("[data-price-form]");
	const fields = form.elements;
	const source = String(sku.source_price || "").trim().replace(/^(?:CNY|RMB|[¥￥])\s*|\s*(?:CNY|RMB|元)$/gi, "");
	const numericCost = /^(?:\d+|\d{1,3}(?:,\d{3})+)(?:\.\d+)?$/.test(source);
	if (sku.source_price_currency === "CNY" && numericCost) fields.cost.value = source.replaceAll(",", "");
	for (const key of ["weight", "length", "width", "height"]) fields.namedItem(key).value = parcel[key] ?? "";
	find("[data-price-sku]").textContent = [sku.name, offerId].filter(Boolean).join(" · ");
	const exchangeNote = find("[data-price-fx-note]");
	const message = find("[data-price-message]");
	const results = find("[data-price-results]");
	let tariffs;
	let rateEdited = false;
	const prices = new Map();
	function render() {
		const priceInputs = Object.fromEntries(["cost", "weight", "markup", "commission", "extra", "fx"]
			.map(key => [key, fields[key].valueAsNumber]));
		const { cost, weight, markup, commission, extra, fx } = priceInputs;
		const dimensionFields = ["length", "width", "height"].map(name => fields.namedItem(name));
		const valid = Object.keys(priceInputs).every(key => fields[key].validity.valid && safeNumber(priceInputs[key]));
		priceInputs.dimensions = dimensionFields.map(field => field.valueAsNumber);
		const vatMode = fields.vatMode.value;
		const included = vatMode === "included";
		priceInputs.vatMode = vatMode;
		const vatNote = find("[data-vat-note]");
		vatNote.hidden = vatMode === "none";
		vatNote.textContent = included
			? "按商品货值试算。假设平台从含税后台价中扣税，佣金和 OGL 均按后台价估算。"
			: "按商品货值试算。假设平台在后台价外向买家收税，回填后台价。";
		find("[data-price-deductions]").textContent = included ? "计入佣金及税" : "计入佣金";
		const problem = !tariffs ? "正在读取 OGL 费率…" : !tariffs.length ? "未取得 OGL 费率，请重新打开计算器。" :
			!fields.weight.validity.valid ? "包装毛重须为 1–35,000 克的整数。" :
			dimensionFields.some(field => !field.validity.valid) ? "包装尺寸须大于零，最长边不超过 2,000 毫米。" :
			!(fx > 0) ? "请填写汇率，用于把电子服务费换算成人民币。" :
			!valid ? "请填写采购价和有效的定价参数。" : "";
		message.textContent = problem || "点击任意有效结果行，回填当前 SKU 的最高价格。";
		prices.clear();
		results.replaceChildren(...MULTIPLIERS.map(multiplier => {
			const row = document.createElement("tr");
			const append = (text, detail) => {
				const cell = row.insertCell();
				cell.textContent = text;
				if (detail) {
					const note = document.createElement("small");
					note.textContent = detail;
					cell.append(note);
				}
			};
			append(`${multiplier}×`);
			const result = problem ? null : calculateOzonSkuPrice(priceInputs, multiplier, tariffs);
			if (!result || result.error) {
				const cell = row.insertCell();
				cell.colSpan = 9;
				cell.textContent = result?.error || "—";
				return row;
			}
			append(`${money(cost)} × ${multiplier} = ${money(result.product)}`);
			const billing = result.route.divisor
				? `实重 ${grams(weight)} g；体积重 ${priceInputs.dimensions.map(mm => mm / 10).join(" × ")} ÷ ${result.route.divisor / 1000} = ${grams(result.volume)} g，取较大值`
				: `实重 ${grams(weight)} g`;
			append(`${result.route.name} · ${money(result.freight)}`,
				`${money(result.route.fixed)} + ${result.perGram.toFixed(4)} × ${grams(result.billable)} g · ${billing}`);
			append(money(result.service), `货值 × ${result.route.ogl_service_pct}%，限 ₽${result.route.ogl_min_rub}–${result.route.ogl_max_rub}，计 ₽${result.serviceRub.toFixed(2)}`);
			append(money(LABELING_FEE_CNY), "每件固定");
			append(`× (1 + ${markup}%) = ${money(result.afterMarkup)}`, `成本及费用小计 ${money(result.subtotal)}，加成 ${money(result.afterMarkup - result.subtotal)}`);
			append(`÷ (1 − ${commission}%${included ? " − 22/122" : ""}) = ${money(result.beforeExtra)}`,
				`佣金约 ${money(result.price * commission / 100)}`);
			const price = result.price.toFixed(2);
			prices.set(String(multiplier), price);
			row.dataset.priceMultiplier = multiplier;
			const choice = document.createElement("button");
			choice.type = "button";
			choice.className = "btn btn-default btn-xs ozon-sku-price-value";
			choice.textContent = money(result.price);
			choice.setAttribute("aria-label", `按 ${multiplier} 倍回填 ${choice.textContent}`);
			choice.title = `${money(result.beforeExtra)} × (1 + ${extra}%) · 回填最高价格`;
			const cell = row.insertCell();
			cell.append(choice);
			const formula = document.createElement("small");
			formula.textContent = result.price - result.calculated >= 0.01
				? `定价公式 ${money(result.calculated)} · 按档位下限调整`
				: `× (1 + ${extra}%) · 加价 ${money(result.calculated - result.beforeExtra)}`;
			cell.append(formula);
			append(vatMode === "none" ? "—" : money(result.vat), vatMode === "none" ? "" :
				`后台价 × ${included ? "22/122" : "22%"}`);
			append(money(result.buyerPrice), `约 ₽${(result.buyerPrice / fx).toFixed(2)}`);
			return row;
		}));
	}
	form.addEventListener("submit", event => event.preventDefault());
	form.addEventListener("input", event => {
		if (event.target === fields.vatMode) return;
		if (event.target === fields.fx) {
			rateEdited = true;
			exchangeNote.textContent = "手动填写汇率";
		}
		render();
	});
	fields.vatMode.addEventListener("change", render);
	results.addEventListener("click", event => {
		const row = event.target.closest("tr[data-price-multiplier]");
		if (!row) return;
		const price = prices.get(row.dataset.priceMultiplier);
		if (price && apply(price)) dialog.close();
		else message.textContent = "当前 SKU 已变更，请重新打开价格计算。";
	});
	find("[data-close-price]").addEventListener("click", () => dialog.close());
	const onBackdrop = event => {
		if (event.target !== dialog) return false;
		const { left, right, top, bottom } = dialog.getBoundingClientRect();
		return event.clientX < left || event.clientX > right || event.clientY < top || event.clientY > bottom;
	};
	let pressedBackdrop = false;
	dialog.addEventListener("pointerdown", event => { pressedBackdrop = onBackdrop(event); });
	dialog.addEventListener("click", event => {
		if (pressedBackdrop && onBackdrop(event)) dialog.close();
	});
	dialog.addEventListener("close", () => {
		dialog.remove();
		input.focus({ preventScroll: true });
	}, { once: true });
	dialog.showModal();
	if (!fields.cost.value) fields.cost.focus();
	else if (!fields.weight.value) fields.weight.focus();
	render();
	void loadPricing().then(rate => {
		if (!dialog.open) return;
		tariffs = Array.isArray(rate?.tariffs) ? rate.tariffs.slice().sort((a, b) => a.min_value - b.min_value) : [];
		const value = Number(rate?.exchange_rate);
		if (!rateEdited && value > 0 && Number.isFinite(value)) {
			fields.fx.value = value;
			exchangeNote.textContent = `ERPNext 汇率 · ${rate.date}`;
		} else if (!rateEdited) exchangeNote.textContent = "请手动填写汇率";
		render();
	}).catch(() => {
		if (!dialog.open) return;
		tariffs = [];
		exchangeNote.textContent = "读取费率和汇率失败";
		render();
	});
}
