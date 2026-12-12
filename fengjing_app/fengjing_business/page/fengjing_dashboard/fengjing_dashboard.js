(() => {
	"use strict";
	const route = "fengjing_dashboard";
	const api = "fengjing_app.fengjing_business.page.fengjing_dashboard.fengjing_dashboard";
	const modules = {
		amazon: ["Amazon", "amazon-order-display", "#ba6408", "a"],
		ozon: ["Ozon", "ozon-platform-overvi", "#1766df", "O"],
		tiktok: ["TikTok Shop", "tiktok_order_analysis", "#067e82", "♪"],
		temu: ["Temu", "temu_finance_overvi", "#d65926", "T"],
		calendar: ["丰境日历", "fengjin_team_calenda", "#2867cb", "calendar"],
		ideas: ["经营蓝图", "fengjing_idea_board", "#7b52bd", "board"],
		notes: ["丰境笔记", "fengjing_notes", "#168371", "note"],
		whiteboard: ["白板绘图", "fengjin_whiteboard_d", "#396cc1", "pen"],
		inventory: ["亚马逊库存", "amazon-inventory", "#977024", "box"],
	};
	const paths = {
		refresh: "M20 10a8 8 0 1 0-1 7M20 4v6h-6",
		layout: "M3 3h7v8H3zM14 3h7v5h-7zM3 15h7v6H3zM14 12h7v9h-7z",
		open: "M6 18 18 6M6 6h12v12",
		close: "M6 6l12 12M6 18 18 6",
		resize: "M6 20 20 6M13 20l7-7",
		calendar: "M5 5h14q2 0 2 2v12q0 2-2 2H5q-2 0-2-2V7q0-2 2-2M3 10h18M8 3v4m8-4v4M8 15h2m4 0h2",
		board: "M3 4h18v16H3zM9 4v16M15 4v16M6 8v5M12 8v2M18 8v7",
		note: "M4 3h16v13l-5 5H4zM15 21v-5h5M8 8h8M8 12h5",
		pen: "M4 16 17 3l4 4L8 20l-5 1zM14 6l4 4M13 21h8",
		box: "M12 2 2 7v10l10 5 10-5V7L12 2M2 7l10 5 10-5M12 12v10M7 5l10 5v4",
		sheet: "M3 4h18v16H3zM3 9h18M3 15h18M10 9v11",
	};
	const icon = key => `<svg aria-hidden="true" width="17" height="17" viewBox="0 0 24 24" fill="none"
		stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="${paths[key]}"/></svg>`;
	const esc = value => String(value ?? "").replace(/[&<>"']/g, c => ({
		"&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
	})[c]);
	const num = n => Number(n).toLocaleString("zh-CN");
	const money = n => Number(n).toLocaleString("zh-CN", {minimumFractionDigits: 2, maximumFractionDigits: 2});
	const shortDate = d => d.slice(5, 10).replace("-", "/");
	const clone = layout => layout.map(item => ({...item}));
	const isPlatform = id => modules[id][3].length === 1;
	const empty = text => `<div class="fjd-empty">${text}</div>`;
	const overlap = (a,b) => a.x < b.x+b.w && b.x < a.x+a.w && a.y < b.y+b.h && b.y < a.y+a.h;
	const order = (a,b) => a.y - b.y || a.x - b.x;
	const clamp = (n,min,max) => Math.max(min, Math.min(max, n));

	function place(box, placed) {
		// Keep the requested column when possible and move down past occupied rows.
		while (true) {
			const hit = placed.find(p => overlap(p, box));
			if (!hit) return box;
			box.y = hit.y + hit.h;
		}
	}

	function arrange(layout, moved) {
		const original = layout.find(p => p.id === moved.id);
		const rest = layout.filter(p => p !== original).sort(order);
		const hits = rest.filter(p => overlap(moved, p));
		const placed = [moved];
		if (hits.length === 1 && original.w === moved.w && original.h === moved.h &&
			hits[0].w === moved.w && hits[0].h === moved.h && !overlap(original, moved)) {
			hits[0] = {...hits[0], x: original.x, y: original.y};
			placed.push(hits[0]);
		}
		for (const p of rest) {
			if (!placed.some(o => o.id === p.id)) placed.push(place({...p}, placed));
		}
		return placed.some(p => p.y + p.h > 120) ? layout : placed.sort(order);
	}

	function platformView(id, data) {
		const settlement = id === "temu";
		const max = Math.max(...data.counts, 1);
		const labels = {shipped:"已发货",delivered:"已送达",pending:"待处理",delivering:"配送中",
			awaiting_packaging:"待打包",awaiting_deliver:"待发货",awaiting_shipment:"待发货",unpaid:"待付款",
			unshipped:"未发货",in_transit:"运输中",partiallyshipped:"部分发货",completed:"已完成"};
		const entries = Object.entries(data.statuses).map(([k,n]) => (labels[k.toLowerCase()] || k) + " " + num(n));
		const statuses = entries.map(s => `<span>${esc(s)}</span>`).join("");
		const units = data.units ? `　${num(data.units)} 件` : "";
		const bars = data.counts.map((n,i) => {
			const date = new Date(data.from + "T12:00:00");
			date.setDate(date.getDate() + i);
			const title = `${date.getMonth()+1}月${date.getDate()}日 · ${n} ${settlement ? "条" : "单"}`;
			const values = Object.entries(data.daily[i]).map(([k,v]) => k + " " + money(v)).join(" · ");
			return `<i title="${esc(values ? title + " · " + values : title)}" style="height:${Math.max(n / max * 100, 6)}%;opacity:${n ? 0.52 + n/max*0.48 : 0.15}"></i>`;
		}).join("");
		const amounts = Object.entries(data.amounts).map(([code, value]) =>
			`<span>${esc(code)} <b>${money(value)}</b></span>`).join("");
		return `<div class="fjd-summary">
			<div class="fjd-stat"><strong>${num(data.count)}</strong><span>${settlement ? "条结算明细" : "单"}${units}</span>
			${!settlement && data.cancelled ? `<small>另取消 ${data.cancelled} 单</small>` : ""}</div>
			<div class="fjd-amount" title="${settlement ? "按入账日汇总结算金额" : "按下单日统计，剔除已取消订单，包含待处理订单"}">
			${amounts ? `<small>${settlement ? "结算净额" : "订单额"}</small>${amounts}` : "暂无金额"}</div>
			<div class="fjd-statinfo" title="${esc(entries.join(' · '))}">${statuses || "暂无明细"}</div>
			<div class="fjd-bars" aria-label="每日${settlement ? "结算明细条数" : "订单数"}">${bars}</div>
			<div class="fjd-dates"><span>${shortDate(data.from)}</span><span>单日最高 ${Math.max(...data.counts)} ${settlement ? "条" : "单"}</span><span>${shortDate(data.to)}</span></div>
		</div>`;
	}

	function calendarView(data, selected) {
		const events = data.events.map(e => ({...e, days: data.days.filter(day => {
			const start = e.start.slice(0,10);
			const end = e.end || e.start;
			return start === day || (start < day && end.slice(0,10) >= day &&
				(end.slice(0,10) > day || end.slice(11,19) > "00:00:00"));
		})})).filter(e => e.days.length);
		const week = data.days.map((day,i) => {
			const current = selected === day;
			const weekday = "日一二三四五六"[new Date(day + "T12:00:00").getDay()];
			return `<button data-day="${day}" aria-pressed="${current}" class="${i ? "" : "fjd-today"}">
				${i ? "周" + weekday : "今天"}<b>${Number(day.slice(-2))}</b>
				<i class="${events.some(e => e.days.includes(day)) ? "has-event" : ""}"></i></button>`;
		}).join("");
		const visible = events.filter(e => !selected || e.days.includes(selected));
		const rows = visible.map(e =>
			`<div class="fjd-event" style="--event:${esc(e.color)}">
				<time>${shortDate(selected || e.days[0])}</time><span>${e.allDay ? "全天" : e.start.slice(11,16)}</span>
				<b class="${e.done ? "fjd-done" : ""}" title="${esc(e.title)}">${esc(e.title)}</b><small class="${e.done ? "" : "fjd-todo"}">${e.done ? "已完成" : "待办"}</small>
			</div>`).join("");
		return `<div class="fjd-week">${week}</div>
			<div class="fjd-section"><span>${selected ? shortDate(selected) + " 日程" : "未来 7 天"}</span>
			${selected ? '<button data-day="">查看全部</button>' : `<span>${events.filter(e=>!e.done).length} 项待办 · ${events.filter(e=>e.done).length} 项已完成</span>`}</div>
			${rows || empty("暂无日程")}`;
	}

	function ideasView(data) {
		const total = Object.values(data.counts).reduce((a,b)=>a+b,0);
		const counts = Object.entries(data.counts).map(([name,count]) =>
			`<div class="fjd-stage"><span>${esc(name)}</span><div><i style="width:${count / (total || 1)*100}%"></i></div><b>${count}</b></div>`).join("");
		const recent = data.recent.map(r =>
			`<div class="fjd-idea"><div class="fjd-section"><span>${esc(r.status)} · ${esc(r.priority || "普通")}</span><time>${r.target_date ? shortDate(r.target_date)+" 到期" : shortDate(r.modified)+" 更新"}</time></div>
			<b title="${esc(r.title)}">${esc(r.title)}</b>${r.details ? `<small>${esc(r.details)}</small>` : ""}</div>`).join("");
		return counts + (recent ? `<div class="fjd-section">最近更新</div>${recent}` : empty("暂无计划"));
	}

	function notesView(rows) {
		if (!rows.length) return empty("暂无笔记或表格");
		return '<div class="fjd-section fjd-first">最近更新 · 点击打开原文</div>' + rows.map((r,i) => `<button type="button" class="fjd-entry" data-note="${i}">
			<span class="fjd-file ${r.kind === "笔记" ? "is-note" : ""}" title="${r.kind}">${icon(r.kind === "笔记" ? "note" : "sheet")}</span>
			<span class="fjd-doc"><b title="${esc(r.title)}">${esc(r.title)}</b><small title="${esc(r.preview)}">${esc(r.preview || "暂无内容")}</small></span>
			<span class="fjd-meta">${r.kind}<time title="${r.modified}">${shortDate(r.modified)} ${r.modified.slice(11,16)}</time></span></button>`).join("");
	}

	function boardView(rows) {
		if (!rows.length) return empty("暂无白板");
		const active = rows[0];
		const preview = active.preview ? `<img src="${esc(active.preview)}" alt="${esc(active.whiteboard_title)}"/>` : "打开白板";
		return `<div class="fjd-board"><button data-board="0" title="打开${esc(active.whiteboard_title)}">${preview}</button><aside>${rows.map((r,i) =>
			`<button data-board="${i}"><b title="${esc(r.whiteboard_title)}">${esc(r.whiteboard_title)}</b>
			<small>${esc(r.folder_name || "白板")} · 修订 ${num(r.revision || 0)}</small>
			<small>${shortDate(r.modified)} ${r.modified.slice(11,16)} 更新</small></button>`).join("")}</aside></div>`;
	}

	const markets = {"United States":"美国", "Canada":"加拿大", "Mexico":"墨西哥", "Brazil":"巴西"};
	function inventoryView(data, selected) {
		const keys = Object.keys(data).sort((a,b) => Number(b === "United States") - Number(a === "United States"));
		if (!keys.length) return empty("暂无库存快照");
		const active = keys.includes(selected) ? selected : keys[0];
		const picker = keys.map(k => `<button data-market="${esc(k)}" aria-pressed="${active === k}">${esc(markets[k] || k)}</button>`).join("");
		return `<div class="fjd-markets">${picker}</div>` + ["FBA","AWD"].map(k => {
			const depot = data[active][k];
			if (!depot) return empty(k + " 暂无快照");
			const s = depot.summary;
			const metrics = [[k === "FBA" ? "可售" : "可分拨",s.available],["预留",s.reserved],["入库中",s.inbound],["总量",s.total]];
			const extra = k === "FBA" ? `预留中　订单 ${num(s.reserved_customer_orders)} · 调拨 ${num(s.reserved_transshipment)} · 处理中 ${num(s.reserved_fc_processing)}` :
				`补货至 FBA　${num(s.replenishment)}`;
			const items = depot.items.map(r => {
				const label = r.title?.match(/【([^】]+)】/)?.[1] || r.title || r.sku;
				const detail = k === "FBA" ? `可售 ${num(r.available)} / 共 ${num(r.total)}` : `在库 ${num(r.total)} · 补货 ${num(r.replenishment)}`;
				return `<div class="fjd-stock"><b title="${esc(r.title)} · ${esc(r.sku)}">${esc(label)}</b><span>${detail}</span></div>`;
			}).join("");
			return `<section class="fjd-depot"><div class="fjd-section"><b>${k}</b>
				<time>${depot.latest || "暂无快照"}</time></div>
				<div class="fjd-metrics">${metrics.map(([name,n])=>`<div><small>${name}</small><strong>${num(n)}</strong></div>`).join("")}</div>
				<small class="fjd-extra">${extra}</small>${items}</section>`;
		}).join("");
	}

	function capturesView(data) {
		return Object.entries(data).map(([key,stats]) => {
			const b2b = key === "b2b";
			return `<a href="/desk/fengjing-business/${b2b ? "" : "ozon_"}product_capture_workspace">
				<strong>${b2b ? "B2B" : "Ozon"} · 我的采集 ${icon("open")}</strong>
				${Object.entries(stats).map(([k,n])=>`<span>${esc(k)} <b>${num(n)}</b></span>`).join("")}</a>`;
		}).join("");
	}

	// Wait for the existing editors to finish loading. Leave a dirty board untouched.
	async function openRecord(kind, record) {
		const target = modules[kind][1];
		await frappe.set_route(target);
		const start = Date.now();
		let cleared = false;
		while (Date.now() - start < 20000) {
			if (!frappe.get_route().includes(target)) return;
			const wrapper = frappe.pages[target];
			if (kind === "whiteboard" && wrapper?.fengjing_whiteboard) {
				const {container, storage, whiteboard} = wrapper.fengjing_whiteboard;
				if (storage.document?.name === record.name) return;
				if (storage.isDirty) {
					frappe.msgprint("当前白板还有未保存的内容。请先保存，再从总览打开所选白板。");
					return;
				}
				const scene = await storage.load(record.name);
				storage.setCaptureEnabled(false);
				whiteboard.replaceScene(container, scene);
				try { localStorage.setItem("fengjing-whiteboard-last:" + frappe.session.user, record.name); } catch {}
				return;
			}
			const list = kind === "notes" && wrapper?.querySelector(".fj-notes-list");
			if (list && !wrapper.querySelector(".fj-notes-new:disabled")) {
				const input = wrapper.querySelector(".fj-notes-search");
				if (input?.value && !cleared) {
					cleared = true;
					Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,"value").set.call(input, "");
					input.dispatchEvent(new Event("input", {bubbles:true}));
				} else {
					const candidates = Array.from(list.querySelectorAll("button")).filter(button =>
						button.querySelector(".fj-notes-kind")?.textContent === record.kind &&
						button.querySelector(".fj-notes-list-title")?.textContent === record.title &&
						button.querySelector("time")?.dateTime === record.modified.replace(" ","T"));
					if (candidates.length === 1) {
						candidates[0].click();
						candidates[0].scrollIntoView({block:"nearest"});
						return;
					}
					frappe.msgprint("目录已变化或存在相同记录，请在丰境笔记中确认后打开「" + esc(record.title) + "」。");
					return;
				}
			}
			await new Promise(resolve => setTimeout(resolve, 100));
		}
		frappe.show_alert({message:"编辑器尚未加载完成，请稍后再试", indicator:"orange"});
	}

	const views = {calendar: calendarView, ideas: ideasView, notes: notesView, whiteboard: boardView, inventory: inventoryView};

	const syncRoutes = {amazon:"amazon_configuration", ozon:"ozon_configuration_p",
		tiktok:"tiktok_configuration", temu:"temu_managed_bookkee"};
	const attention = row => ["failed", "warning", "unknown"].includes(row.level);

	function healthView(result, active, issuesOnly) {
		if (!result) return '<small>正在检查采集状态…</small>';
		if (!result.data) return '<span class="fjd-problem">采集状态读取失败</span> <button data-retry="health">重试</button>';
		const {groups,checked} = result.data;
		const alerts = [];
		const tabs = Object.entries(groups).map(([key,rows]) => {
			const totals = {};
			for (const row of rows) {
				totals[row.level] = (totals[row.level] || 0) + 1;
				if (attention(row)) alerts.push({...row, key});
			}
			const labels = {failed:"异常", warning:"提醒", unknown:"待核实", running:"执行中",
				ok:key === "temu" ? "已处理" : "成功", idle:"待确认", off:"停用"};
			const counts = Object.entries(labels).filter(([level]) => totals[level]).map(([level,label]) =>
				`<span data-level="${level}">${totals[level]} ${label}</span>`).join("");
			return `<button data-sync="${key}" aria-expanded="${active === key}" aria-controls="fjd-monitor-list">
				<b>${key === "temu" ? "Temu 文件" : modules[key][0]}</b>${counts || "<small>暂无记录</small>"}
				<svg width="12" height="12" viewBox="0 0 12 12" aria-hidden="true"><path fill="none" stroke="currentColor" stroke-width="1.5" d="m2 4 4 4 4-4"/></svg></button>`;
		}).join("");
		alerts.sort((a,b)=>Number(b.level === "failed") - Number(a.level === "failed"));
		const first = alerts[0];
		const banner = first ? `<button data-issue="${first.key}" class="fjd-problem" data-level="${first.level}">
			<b>${alerts.length} 项需关注</b><span>${esc([modules[first.key][0], first.store, first.label, first.status].filter(Boolean).join(" · "))}</span>
			<strong>查看详情 ${icon("open")}</strong></button>` : "";
		let details = "";
		if (active && groups[active]) {
			const files = active === "temu";
			const rows = groups[active].filter(row => !issuesOnly || attention(row));
			const titles = files ? ["批次日期","店铺","处理状态","文件"] : ["采集项目","店铺","当前状态","最近成功","下次计划","说明"];
			details = `<div class="fjd-sync-tools"><strong>${modules[active][0]} · ${files ? "最近 12 个导入批次" : "采集明细"}</strong>
				<button data-scope="all" aria-pressed="${!issuesOnly}">全部</button>
				<button data-scope="issues" aria-pressed="${!!issuesOnly}">仅需关注</button>
				<a href="/desk/fengjing-business/${syncRoutes[active]}">${files ? "文件管理" : "配置中心"} ${icon("open")}</a>
				<button aria-label="收起明细" data-sync="${active}">${icon("close")}</button></div>
				<div class="fjd-sync-scroll"><table><thead><tr>${titles.map(t=>`<th>${t}</th>`).join("")}</tr></thead>
				<tbody>${rows.map(r => `<tr><td>${esc(r.label)}</td><td>${esc(r.store || "—")}</td>
					<td><span data-level="${r.level}">${esc(r.status)}</span></td>
					${files ? "" : `<td>${esc(r.last || "—")}</td><td>${esc(r.next || "—")}</td>`}
					<td>${esc(r.note || "—")}</td></tr>`).join("")}</tbody></table>
					${rows.length ? "" : empty(issuesOnly ? "暂无需关注的项目" : "暂无可见记录")}</div>`;
		}
		return `<div class="fjd-sync-head"><strong>API 采集状态</strong><small title="按当前配置检查，不跟随上方日期筛选">每分钟检查 · ${esc(checked)}</small></div>
			<div class="fjd-sync-tabs">${tabs}</div>${banner}<div id="fjd-monitor-list">${details}</div>`;
	}

	class Dashboard {
		constructor(wrapper) {
			const page = frappe.ui.make_app_page({parent: wrapper, title: "丰境经营总览", single_column: true});
			this.root = $('<div class="fjd"></div>').appendTo(page.main)[0];
			this.wrapper = wrapper;
			this.data = new Map();
			this.requests = new Map();
			this.root.addEventListener("click", event => this.click(event));
			this.root.addEventListener("pointerdown", event => this.startDrag(event));
			this.root.addEventListener("pointermove", event => this.drag(event));
			this.root.addEventListener("pointerup", () => this.endDrag(true));
			this.root.addEventListener("pointercancel", () => this.endDrag(false));
			this.root.addEventListener("lostpointercapture", () => this.endDrag(false));
			this.resize = new ResizeObserver(() => this.syncWidth());
			this.resize.observe(this.root);
			this.init();
		}

		async init() {
			this.root.innerHTML = empty("正在加载个人布局…");
			try {
				this.settings = await frappe.xcall(api + ".get_settings");
				this.layout = clone(this.settings.layout);
				this.root.innerHTML = '<div class="fjd-toolbar"></div><div class="fjd-health"></div><div class="fjd-grid"></div><div class="fjd-captures"></div>';
				this.grid = this.root.querySelector(".fjd-grid");
				this.syncWidth();
				this.draw("health");
				this.render();
				this.refresh();
			} catch (error) {
				this.root.innerHTML = empty('布局加载失败　<button data-act="init">重新加载</button>');
			}
		}

		show() {
			clearInterval(this.timer);
			if (this.grid && !this.editing) this.refresh();
			let ticks = 0;
			this.timer = setInterval(() => {
				if (!this.wrapper.getClientRects().length) return this.hide();
				if (!this.grid || document.hidden || this.editing) return;
				if (++ticks % 5 === 0) this.refresh();
				else if (!this.requests.has("health")) this.load("health");
			}, 60000);
		}

		hide() {
			this.endDrag(false);
			clearInterval(this.timer);
		}

		syncWidth() {
			if (!this.grid || !this.root.clientWidth) return;
			const narrow = this.root.clientWidth < 1004;
			const phone = this.root.clientWidth < 644;
			this.root.classList.toggle("fjd-narrow", narrow);
			this.root.classList.toggle("fjd-phone", phone);
			this.root.classList.toggle("fjd-compact", this.root.clientWidth < 1140);
		}

		toolbar() {
			const settings = this.settings;
			const action = (key,label,primary=false) => `<button class="fjd-btn ${primary ? "is-primary" : ""}" data-act="${key}" ${this.saving ? "disabled" : ""}>${label}</button>`;
			const picker = settings.periods.map(p => `<button data-period="${p}" aria-pressed="${settings.period === p}" ${this.saving ? "disabled" : ""}>${p}</button>`).join("");
			const toggles = settings.defaults.map(({id}) => {
				const on = this.layout.some(p => p.id === id);
				return `<button data-toggle="${id}" aria-pressed="${on}" ${this.saving ? "disabled" : ""}>${on ? "✓" : "＋"} ${modules[id][0]}</button>`;
			}).join("");
			this.root.querySelector(".fjd-toolbar").innerHTML = this.editing ?
				`<div class="fjd-row"><span>拖动标题移动模块，拖动右下角调整大小</span><div class="fjd-actions">
				${action("reset","恢复默认")}${action("cancel","取消")}${action("save",this.saving ? "保存中…" : "保存布局",true)}
				</div></div><div class="fjd-toggles">${toggles}</div>` :
				`<div class="fjd-row"><div class="fjd-filter"><span>平台统计</span><div class="fjd-period">${picker}</div></div>
				<div class="fjd-actions"><small data-stamp></small>
				${action("refresh",icon("refresh")+" 刷新")}${action("edit",icon("layout")+" 编辑布局",true)}</div></div>`;
			this.status();
		}

		status() {
			const label = this.root.querySelector("[data-stamp]");
			if (!label) return;
			const loading = this.requests.has("captures") || this.layout.some(p => this.requests.has(p.id));
			const failed = this.data.get("captures")?.error || this.layout.some(p => this.data.get(p.id)?.error);
			label.textContent = loading ? "正在刷新…" : failed ? "部分模块未刷新" :
				this.updated ? this.updated + " 更新" : "";
			label.title = "每 5 分钟刷新一次";
			this.root.querySelector('[data-act="refresh"]').disabled = loading;
		}

		render() {
			this.root.classList.toggle("fjd-edit", Boolean(this.editing));
			this.toolbar();
			this.grid.innerHTML = this.layout.slice().sort(order).map(({id}) => {
				const [name, target, color, symbol] = modules[id];
				const handle = this.editing ? `<span class="fjd-grip">⠿</span>` : "";
				const link = this.editing ?
					`<button data-toggle="${id}" title="隐藏${name}" aria-label="隐藏${name}">${icon("close")}</button>` :
					`<a href="/desk/fengjing-business/${target}" title="打开${name}" aria-label="打开${name}">${icon("open")}</a>`;
				const title = this.editing ? name : `<a href="/desk/fengjing-business/${target}">${name}</a>`;
				return `<article data-widget="${id}" style="--accent:${color}">
					<header>${handle}<span class="fjd-icon">${isPlatform(id) ? symbol : icon(symbol)}</span>
					<strong>${title}</strong>${link}</header>
					<div class="fjd-body"></div>
					${this.editing ? `<span data-resize>${icon("resize")}</span>` : ""}
				</article>`;
			}).join("") || empty(this.editing ? "点击上方模块添加" : "点击「编辑布局」添加模块");
			this.position(this.layout);
			for (const {id} of this.layout) this.draw(id);
		}

		position(layout) {
			for (const {id,x,y,w,h} of layout) {
				const node = this.grid.querySelector(`[data-widget="${id}"]`);
				node.style.gridArea = `${y+1} / ${x+1} / span ${h} / span ${w}`;
				node.style.setProperty("--height",h);
			}
		}

		draw(id) {
			if (id === "health") {
				const panel = this.root.querySelector(".fjd-health");
				const scroll = panel.querySelector(".fjd-sync-scroll");
				const top = scroll?.scrollTop || 0, left = scroll?.scrollLeft || 0;
				panel.innerHTML = healthView(this.data.get(id), this.activeSync, this.issuesOnly);
				panel.querySelector(".fjd-sync-scroll")?.scrollTo(left, top);
				return;
			}
			if (id === "captures") {
				const captures = this.data.get(id)?.data;
				this.root.querySelector(".fjd-captures").innerHTML = captures ? capturesView(captures) : "";
				return;
			}
			const body = this.grid.querySelector(`[data-widget="${id}"] .fjd-body`);
			if (!body) return;
			const result = this.data.get(id);
			const top = body.scrollTop;
			if (!result) body.innerHTML = empty("加载中…");
			else if (result.denied) body.innerHTML = empty("暂无查看权限");
			else if (result.error) body.innerHTML = empty(`加载失败　<button data-retry="${id}">重试</button>`);
			else if (isPlatform(id)) body.innerHTML = platformView(id, result.data);
			else body.innerHTML = views[id](result.data, id === "inventory" ? this.market : this.day);
			body.scrollTop = top;
		}

		async load(id) {
			const period = this.settings.period;
			const ticket = Symbol();
			this.requests.set(id, ticket);
			this.status();
			try {
				const response = await frappe.xcall(api + ".get_widget", {widget:id, period});
				if (this.requests.get(id) !== ticket) return;
				this.data.set(id, response);
				if (id === "calendar" && !response.data?.days.includes(this.day)) this.day = "";
				this.draw(id);
				if (id !== "health") this.updated = new Date().toLocaleTimeString("zh-CN", {hour:"2-digit",minute:"2-digit",hour12:false});
			} catch (e) {
				if (this.requests.get(id) !== ticket) return;
				this.data.set(id, {error:true});
				this.draw(id);
			} finally {
				if (this.requests.get(id) === ticket) this.requests.delete(id);
				this.status();
			}
		}

		refresh() {
			this.load("health");
			this.load("captures");
			for (const {id} of this.layout) this.load(id);
		}

		async save(period) {
			this.saving = true;
			this.toolbar();
			try {
				const result = await frappe.xcall(api + ".save_settings", {
					layout:JSON.stringify(this.layout), period, version:this.settings.version,
				});
				this.settings.version = result.version;
				this.settings.layout = clone(this.layout);
				const changed = this.settings.period !== period;
				this.settings.period = period;
				if (changed) {
					for (const id of Object.keys(modules).filter(isPlatform)) {
						this.data.delete(id);
						this.requests.delete(id);
					}
				}
				this.editing = false;
				this.render();
				for (const {id} of this.layout) if (!this.data.has(id)) this.load(id);
				if (!changed) frappe.show_alert({message:"个人布局已保存", indicator:"green"});
			} catch (e) {
				frappe.show_alert({message:"保存失败，请重试或重新加载页面",indicator:"red"});
			} finally {
				this.saving = false;
				this.toolbar();
			}
		}

		click(event) {
			const button = event.target.closest("button");
			if (!button || this.saving || this.moving) return;
			const {act, toggle, retry, day, period, market, board, note} = button.dataset;
			const {sync, issue, scope} = button.dataset;
			if (sync || issue || scope) {
				if (sync) this.activeSync = this.activeSync === sync ? null : sync;
				if (issue) this.activeSync = issue;
				this.issuesOnly = Boolean(issue) || scope === "issues";
				this.draw("health");
				this.root.querySelector(".fjd-sync-scroll")?.scrollTo(0, 0);
				return;
			}
			if (market !== undefined) {
				this.market = market;
				return this.draw("inventory");
			}
			if (board !== undefined || note !== undefined) {
				if (this.editing || this.opening) return;
				const kind = board !== undefined ? "whiteboard" : "notes";
				const record = this.data.get(kind)?.data?.[board ?? note];
				if (!record) return;
				this.opening = true;
				return openRecord(kind, record).catch(() => {
					frappe.show_alert({message:"打开失败，请刷新总览后重试", indicator:"red"});
				}).finally(() => {this.opening = false;});
			}
			if (act === "init") return this.init();
			if (act === "refresh") return this.refresh();
			if (retry) return this.load(retry);
			if (day !== undefined) {
				this.day = this.day === day ? "" : day;
				return this.draw("calendar");
			}
			if (period) {
				if (period !== this.settings.period) this.save(period);
				return;
			}
			if (act === "save") return this.save(this.settings.period);
			if (act === "edit") this.editing = true;
			if (act === "cancel") {
				this.layout = clone(this.settings.layout);
				this.editing = false;
			}
			if (act === "reset") this.layout = clone(this.settings.defaults);
			if (toggle) {
				if (this.layout.some(p => p.id === toggle)) {
					this.layout = this.layout.filter(p => p.id !== toggle);
				} else {
					const box = {...this.settings.defaults.find(p => p.id === toggle)};
					this.layout.push(place(box, this.layout));
				}
			}
			this.render();
			for (const {id} of this.layout) if (!this.data.has(id) && !this.requests.has(id)) this.load(id);
		}

		startDrag(event) {
			if (!this.editing || this.saving || this.moving || event.button !== 0 || event.target.closest("button")) return;
			const node = event.target.closest("[data-widget]");
			const resize = !!event.target.closest("[data-resize]");
			if (!node || (!resize && !event.target.closest("header"))) return;
			event.preventDefault();
			const box = this.layout.find(p => p.id === node.dataset.widget);
			const css = getComputedStyle(this.grid);
			const bounds = this.grid.getBoundingClientRect();
			this.moving = {node, box, resize, pointer:event.pointerId, x:event.clientX-bounds.left, y:event.clientY-bounds.top,
				stepX:(bounds.width+parseFloat(css.columnGap))/12, stepY:parseFloat(css.gridAutoRows)+parseFloat(css.rowGap)};
			this.root.setPointerCapture(event.pointerId);
			node.classList.add("fjd-moving");
			this.grid.classList.add("fjd-active");
		}

		drag(event) {
			const m = this.moving;
			if (!m || event.pointerId !== m.pointer) return;
			const bounds = this.grid.getBoundingClientRect();
			const dx = Math.round((event.clientX-bounds.left-m.x)/m.stepX);
			const dy = Math.round((event.clientY-bounds.top-m.y)/m.stepY);
			const box = {...m.box};
			if (m.resize) {
				box.w = clamp(box.w+dx,3,12-box.x);
				box.h = clamp(box.h+dy,3,Math.min(12,120-box.y));
			} else {
				box.x = clamp(box.x+dx,0,12-box.w);
				box.y = clamp(box.y+dy,0,120-box.h);
			}
			m.preview = arrange(this.layout,box);
			this.position(m.preview);
		}

		endDrag(commit) {
			const m = this.moving;
			if (!m) return;
			this.moving = null;
			if (this.root.hasPointerCapture(m.pointer)) this.root.releasePointerCapture(m.pointer);
			m.node.classList.remove("fjd-moving");
			this.grid.classList.remove("fjd-active");
			if (commit && m.preview) this.layout = m.preview;
			this.position(this.layout);
		}
	}

	frappe.pages[route].on_page_load = wrapper => {
		wrapper.fengjingDashboard = new Dashboard(wrapper);
	};
	frappe.pages[route].on_page_show = wrapper => wrapper.fengjingDashboard?.show();
	frappe.pages[route].on_page_hide = wrapper => wrapper.fengjingDashboard?.hide();
})();
