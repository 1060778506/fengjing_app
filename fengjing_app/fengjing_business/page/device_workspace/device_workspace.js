(() => {
	const api = "/api/method/fengjing_app.fengjing_business.device_service.exchange";
	const tabs = {
		screenshot: "整屏截图",
		text: "文字草稿",
		screen: "实时屏幕",
		hardware: "电脑信息",
		file: "文件传输",
	};
	const categories = {
		system: "系统概览",
		cpu: "处理器",
		board: "主板与 BIOS",
		memory: "内存",
		gpu: "显卡",
		disks: "磁盘",
		displays: "显示器",
		network: "网络信息",
		identifiers: "硬件标识",
	};
	const states = { Pending: "待确认", Bound: "已绑定", Revoked: "已撤销", Unbound: "已解绑" };
	const names = {
		sign_in_device: "登录上线",
		register: "设备登记",
		bind: "工作台批准",
		confirm_binding: "本机确认绑定",
		rename: "修改备注",
		enable: "启用",
		disable: "禁用",
		unbind: "解绑",
		revoke: "撤销授权",
		release: "设备解绑",
		request: "请求共享",
		offer: "历史设备请求",
		accept: "历史接收确认",
		share: "设备确认共享",
		stop: "工作台停止",
		withdraw: "设备停止",
		decline: "设备拒绝",
		failure: "共享失败",
		clear_hardware: "清除资料",
		read: "查看共享",
		expired: "到期清理",
		answer: "建立直连",
		receive_answer: "设备获取应答",
		heartbeat: "设备连接",
	};
	const errors = {
		NOT_FOUND: "设备不存在或无权访问",
		DEVICE_AUTH: "设备凭证无效",
		RATE_LIMIT: "操作频繁，请稍后再试",
		CONSENT_REQUIRED: "操作需要本人确认",
		DISABLED: "设备已停用",
		STATE: "状态已改变，请刷新",
		STALE_SESSION: "本次共享已结束",
		OFFLINE: "设备离线",
		BUSY: "已有共享请求或会话",
		UNSUPPORTED: "设备未接入此功能",
		STALE_DISPLAY: "显示器已变更，请刷新后重新选择",
		VIEWER_ONLY: "请在发起请求的页面查看",
		DENIED: "无权访问",
		EXPIRED: "内容已过期，请重新申请",
		BAD_SDP: "直连信息不完整",
		INVALID_INPUT: "请检查输入内容",
		unavailable: "暂不可用",
		permission_denied: "设备权限不足",
		cancelled: "用户已取消",
		connection_failed: "直连失败",
		transfer_failed: "文件传输失败",
		capture_failed: "屏幕共享失败",
	};
	const esc = (v) =>
		String(v ?? "").replace(
			/[&<>"']/g,
			(c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c],
		);
	const btn = (action, label, cls = "", attrs = "") =>
		'<button type="button" class="fd-btn ' +
		cls +
		'" data-op="' +
		action +
		'" ' +
		attrs +
		">" +
		label +
		"</button>";
	const size = (n) =>
		n < 1024 ? n + " B" : n < 1048576 ? (n / 1024).toFixed(1) + " KB" : (n / 1048576).toFixed(1) + " MB";
	const dot = (d) =>
		'<span class="fd-online ' + (d.online ? "yes" : "") + '">' + (d.online ? "在线" : "离线") + "</span>";
	const status = (d) => (d.binding === "Bound" && !d.enabled ? "已禁用" : states[d.binding]);
	const icons = {
		pc: '<rect x="2" y="3" width="20" height="14" rx="2"/><path d="M12 17v4m-5 0h10"/>',
		screenshot:
			'<path d="M3 8V3h5m8 0h5v5m0 8v5h-5m-8 0H3v-5"/><rect x="7" y="8" width="10" height="8" rx="1"/>',
		text: '<path d="M4 7V4h16v3m-8-3v16m-4 0h8"/>',
		screen: '<rect x="2" y="4" width="20" height="16" rx="2"/><path d="m10 9 5 3-5 3z"/>',
		hardware:
			'<rect x="5" y="5" width="14" height="14" rx="2"/><path d="M9 2v3m6-3v3M9 19v3m6-3v3M2 9h3m-3 6h3m14-6h3m-3 6h3"/><rect x="9" y="9" width="6" height="6"/>',
		file: '<path d="M5 3h9l5 5v13H5zM14 3v6h5m-7 9v-6m-3 3 3-3 3 3"/>',
	};
	const icon = (n) =>
		'<svg viewBox="0 0 24 24" aria-hidden="true" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" fill="none">' +
		icons[n] +
		"</svg>";
	const blank = (which, title, note) =>
		'<div class="fd-empty"><i>' +
		icon(which) +
		"</i><h4>" +
		esc(title) +
		"</h4><p>" +
		esc(note) +
		"</p></div>";
	const viewerKey = () =>
		btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(32))))
			.replaceAll("+", "-")
			.replaceAll("/", "_")
			.replaceAll("=", "");
	class DeviceWorkspace {
		constructor(wrapper) {
			const page = frappe.ui.make_app_page({
				parent: wrapper,
				title: "电脑管理工作台",
				single_column: true,
			});
			this.root = $('<div class="fj-dev"></div>').appendTo(page.main)[0];
			this.el = (s) => this.root.querySelector(s);
			this.key = viewerKey();
			this.filter = "all";
			this.tab = "hardware";
			this.list = [];
			this.root.innerHTML = `
				<aside><div class="fd-row"><strong>我的电脑</strong><span class="fd-count"></span>${btn("refresh", "刷新")}</div>
				<input type="search" class="fd-search" placeholder="搜索名称或备注" aria-label="搜索设备">
				<div class="fd-filter">${["全部", "在线", "离线"].map((v, i) => btn("filter", v, i ? "" : "chosen", 'data-filter="' + ["all", "online", "offline"][i] + '"')).join("")}</div>
				<div class="fd-devices"></div></aside>
				<section><div class="fd-alert" role="status" hidden></div><div class="fd-title"></div>
				<div class="fd-tabs"></div><div class="fd-pane"></div></section>`;
			this.el(".fd-search").oninput = () => this.menu();
			this.root.onclick = (e) => {
				const b = e.target.closest("[data-op]");
				if (b && !b.disabled) this.click(b).catch((err) => this.warn(err.message));
			};
			$(wrapper).on("hide", () => this.hide());
			window.addEventListener("pagehide", () => this.hide());
			window.addEventListener("pageshow", () => {
				if (this.root.getClientRects().length) this.show();
			});
			this.show();
		}
		async rpc(action, args = {}, keepalive = false) {
			const headers = {
				"Content-Type": "application/json",
				"X-Frappe-CSRF-Token": frappe.csrf_token,
				"X-FJ-Viewer-Key": this.key,
			};
			const response = await fetch(api, {
				method: "POST",
				headers,
				signal: AbortSignal.timeout(14000),
				credentials: "same-origin",
				cache: "no-store",
				keepalive,
				body: JSON.stringify({ packet: { action, uuid: this.id, ...args } }),
			});
			const m = (await response.json().catch(() => ({}))).message;
			if (!response.ok || !m?.ok) throw Error(errors[m?.code] || "连接失败，请刷新或检查登录状态");
			return m.data;
		}
		warn(msg = "") {
			const box = this.el(".fd-alert");
			box.textContent = msg;
			box.hidden = !msg;
		}
		show() {
			if (this.timer) return;
			this.refresh();
			this.timer = setInterval(() => {
				if (!this.root.getClientRects().length) this.hide();
				else if (!this.polling) this.refresh();
			}, 5000);
		}
		hide() {
			clearInterval(this.timer);
			this.timer = null;
			this.serial = (this.serial || 0) + 1;
			this.disconnect(true);
			this.clearContent();
			this.lastRender = "";
			this.d = null;
			this.list = [];
			for (const s of [".fd-title", ".fd-tabs", ".fd-pane", ".fd-devices"])
				this.el(s).replaceChildren();
		}
		clearContent() {
			clearTimeout(this.messageExpiry);
			for (const url of this.messageURLs || []) URL.revokeObjectURL(url);
			this.messageURLs = [];
			this.receivedMessage = null;
			if (this.blobURL) URL.revokeObjectURL(this.blobURL);
			this.blobURL = null;
			this.text = null;
			this.contentId = null;
			this.el(".fd-content")?.replaceChildren();
		}
		async refresh() {
			const seq = (this.serial = (this.serial || 0) + 1);
			this.polling = true;
			try {
				const result = await this.rpc("list");
				if (seq !== this.serial) return;
				this.list = result.devices;
				if (!this.list.some((d) => d.uuid === this.id)) {
					this.disconnect(true);
					this.clearContent();
					this.d = null;
					this.id = this.list[0]?.uuid;
					this.lastRender = "";
				}
				this.menu();
				if (!this.id) {
					this.el(".fd-title").innerHTML = "";
					this.el(".fd-tabs").innerHTML = "";
					this.el(".fd-pane").innerHTML =
						blank(
							"pc",
							"还没有上线的电脑",
							"使用同一账号登录丰境聊天 1.5 后自动上线。仅显示设备状态，发送内容仍需在本机确认。",
						) +
						'<div class="fd-steps"><b>01　登录同一账号</b><b>02　电脑自动上线</b><b>03　按需共享</b></div><p class="fd-caption">各项共享默认关闭</p>';
				} else {
					const d = await this.rpc("detail", { live: this.rtc?.id });
					if (seq !== this.serial) return;
					if (d.expired) return this.refresh();
					this.d = d;
					this.render();
				}
				if (this.netError) {
					this.warn();
					this.netError = false;
				}
			} catch (e) {
				if (seq !== this.serial) return;
				this.netError = true;
				this.warn(e.message);
				this.list = [];
				this.disconnect(false);
				this.clearContent();
				this.lastRender = "";
				this.d = null;
				for (const s of [".fd-title", ".fd-tabs", ".fd-pane", ".fd-devices"])
					this.el(s).replaceChildren();
			} finally {
				if (this.serial === seq) this.polling = false;
			}
		}
		menu() {
			const q = this.el(".fd-search").value.toLowerCase();
			this.el(".fd-count").textContent =
				this.list.filter((d) => d.online).length + " / " + this.list.length + " 在线";
			this.el(".fd-devices").innerHTML =
				this.list
					.filter(
						(d) =>
							(d.name + " " + d.remark).toLowerCase().includes(q) &&
							(this.filter === "all" || d.online === (this.filter === "online")),
					)
					.map(
						(
							d,
						) => `<button class="fd-device ${this.id === d.uuid ? "chosen" : ""}" data-op="select" data-id="${esc(d.uuid)}">
				<div class="fd-row">${icon("pc")}<strong>${esc(d.name)}</strong>${dot(d)}</div>
				<div>${esc(d.remark || status(d))}</div><small>${esc(d.last_seen || "尚未连接")} · v${esc(d.version)}</small></button>`,
					)
					.join("") || '<p class="fd-caption">暂无匹配设备</p>';
		}
		render() {
			const d = this.d,
				f = this.tab,
				x = d.features[f],
				bound = d.binding === "Bound",
				active = bound && d.enabled;
			this.el(".fd-title").innerHTML = `<div class="fd-row"><i>${icon("pc")}</i><div class="fd-grow">
				<div class="fd-row"><h3>${esc(d.name)}</h3>${dot(d)}<span class="fd-tag">${status(d)}</span></div>
				<div class="fd-sub">丰境聊天 v${esc(d.version)} · ${esc(d.last_seen ? "上次连接 " + d.last_seen : "尚未连接")}</div></div>
				${btn("audit", "操作审计")}${btn("manage", "设备设置")}</div>`;
			this.el(".fd-tabs").innerHTML = Object.entries(tabs)
				.map(([k, l]) => {
					const y = d.features[k];
					return btn(
						"tab",
						icon(k) + l + (y.error ? " !" : y.active ? " ●" : ""),
						k === f ? "chosen" : "",
						'data-tab="' + k + '"',
					);
				})
				.join("");
			const hash = JSON.stringify([
				d.uuid,
				status(d),
				d.approved,
				d.online,
				f,
				{ ...x, remaining: 0 },
				d.screen_v2,
				x.id ? null : d.displays,
				d.hardware_at,
				d.hardware,
			]);
			if (hash === this.lastRender) return;
			this.lastRender = hash;
			if (this.rtc && (x.id !== this.rtc.id || !x.mine || !["connecting", "active"].includes(x.state)))
				this.disconnect(false);
			if (this.contentId && this.contentId !== x.id) this.clearContent();
			if (this.receivedMessage && (!active || f !== "text" || this.receivedMessage.uuid !== d.uuid ||
				(x.id && this.receivedMessage.id !== x.id))) this.clearContent();
			const pane = this.el(".fd-pane");
			if (d.binding === "Pending") {
				pane.innerHTML =
					blank("pc", "确认这台电脑", "核对名称和设备编号后批准登记，再回到这台电脑完成确认。") +
					'<div class="fd-center">' +
					esc(d.uuid) +
					"<p>有效期至 " +
					esc(d.pair_until) +
					"</p>" +
					(d.approved ? "已批准，请回到丰境聊天点击「完成绑定」" : btn("bind", "批准登记", "primary")) +
					"</div>";
				return;
			}
			if (!active) {
				pane.innerHTML = blank(
					"pc",
					status(d),
					bound
						? "可在设备设置中重新启用。共享需要重新授权。"
						: "原凭证已失效，请在电脑端重新登记。",
				);
				return;
			}
			const hints = {
				screenshot: "指定显示器后，由电脑端预览并确认发送一张整屏截图。共享 15 分钟后自动清除。",
				text: "文字可单独发送，也可与图片、文件一起直传。请在 15 分钟内保存附件，离开页面或切换功能后会清空。",
				screen: "电脑端确认后直连。自动模式优先保留文字细节，默认包含系统声音，可暂停或静音，不含麦克风。",
				hardware: "电脑端确认后更新，仅保留最新一次共享的资料。",
				file: "由电脑端选择单个文件，确认下载后直连传输，最大 128 MiB。",
			};
			const current = {
				idle: "未共享",
				requested: "等待电脑确认",
				shared: "已共享",
				connecting: "等待直连",
				active: "直连会话",
			};
			const canRequest = x.supported && d.online && !x.error;
			let controls = "";
			if (x.state === "idle") {
				if (["screen", "screenshot"].includes(f)) {
					const options = (d.displays || []).map((m) =>
						'<option value="' + esc(m.key) + '">' + esc("显示器 " + m.number + (m.primary ? " · 主屏" : "") + " · " + m.width + " × " + m.height) + "</option>",
					);
					controls += '<select class="fd-display" aria-label="目标显示器">' +
						(options.join("") || '<option value="">本机选择显示器</option>') + "</select>";
				}
				if (f === "screen") {
					controls += '<select class="fd-quality" aria-label="画质">' +
						(d.screen_v2 ? '<option value="auto" selected>自动 · 文字优先</option>' : "") +
						'<option value="high">高清 1080p</option><option value="balanced">均衡 720p</option><option value="low">流畅 480p</option></select>';
				}
				controls += btn(
					"request",
					f === "hardware" ? "请求更新" : "请求共享",
					"primary",
					canRequest ? "" : "disabled",
				);
			} else {

				if (x.mine && x.state === "shared") controls += btn("read", "查看内容");
				if (x.mine && x.state === "connecting" && !this.rtc)
					controls += btn("connect", f === "file" ? "确认接收并下载" : f === "text" ? "接收消息" : "开始观看", "primary");
				controls += btn(
					"stop",
					x.state === "shared" ? "清除" : "停止",
					"danger",
				);
			}
			if (f === "hardware" && d.hardware_at) controls += btn("clear_hardware", "清除资料", "danger");
			const target = [
				x.display ? "显示器 " + x.display.number + " · " + x.display.width + " × " + x.display.height : "",
				({auto:"自动 · 文字优先",low:"流畅 480p", balanced:"均衡 720p", high:"高清 1080p"})[x.quality],
				f==="screen" && x.id ? (x.system_audio ? "含系统声音" : x.audio_requested && x.state==="requested" ? "已申请系统声音" : "仅画面") : "",
			].filter(Boolean).join(" · ");
			const detail = x.kind === "bundle" ? x.attachments + " 个附件 · " + size(x.bytes) : x.filename
				? esc(x.filename) + " · " + size(x.bytes)
				: x.bytes
					? size(x.bytes)
					: "";
			const node = this.el(".fd-content");
			pane.innerHTML = `<div class="fd-row fd-ops"><strong>${tabs[f]}</strong><span class="fd-tag">${x.supported ? "已支持" : "待接入"}</span>
				<span class="fd-tag">${x.authorized ? "已授权" : "未授权"}</span><span class="fd-tag ${x.active ? "live" : ""}">${current[x.state]}</span>
				<div class="fd-grow"></div>${controls}</div><p class="fd-sub">${hints[f]}</p>
				${x.error ? '<div class="fd-alert">' + esc(errors[x.error] || x.error) + "</div>" : ""}
				${x.id && !x.mine ? "<p>此共享属于另一个工作台窗口，仅该窗口可以接收。</p>" : ""}
				<strong>${esc(target) || detail}</strong><div class="fd-content"></div>`;
			const body = this.el(".fd-content");
			if (this.receivedMessage || this.rtc || (this.contentId && this.contentId === x.id)) {
				if (node) body.replaceWith(node);
				return;
			}
			if (f === "hardware" && d.hardware_at) {
				body.innerHTML =
					'<div class="fd-row"><input type="search" placeholder="搜索设备资料" aria-label="搜索设备资料"><small>更新于 ' +
					esc(d.hardware_at) +
					'</small></div><div class="fd-hardware"></div>';
				const search = body.querySelector("input");
				search.oninput = () => this.showInfo(search.value);
				this.showInfo("");
				return;
			}
			if (x.state === "idle")
				body.innerHTML = blank(
					f,
					!x.supported ? "等待客户端接入" : !d.online ? "电脑已离线" : "暂无共享内容",
					!x.supported
						? "客户端需要先声明支持此功能。"
						: !d.online
							? "电脑重新连接后可以发起请求。"
							: "请从工作台发起请求，在对应电脑上确认。",
				);
		}
		showInfo(q) {
			const h = this.d.hardware;
			this.el(".fd-hardware").innerHTML =
				Object.entries(categories)
					.map(([k, l]) => {
						if (!h[k]) return "";
						const groups = Array.isArray(h[k]) ? h[k] : [h[k]];
						const rows = groups
							.map((row, i) =>
								Object.entries(row)
									.filter(([key, v]) =>
										(l + key + v).toLowerCase().includes(q.toLowerCase()),
									)
									.map(
										([key, v]) =>
											"<div><span>" +
											esc((groups.length > 1 ? i + 1 + " · " : "") + key) +
											"</span><b>" +
											esc(v) +
											"</b></div>",
									)
									.join(""),
							)
							.join("");
						return rows
							? "<details " +
									(q || k === "system" ? "open" : "") +
									"><summary>" +
									esc(l) +
									"</summary>" +
									rows +
									"</details>"
							: "";
					})
					.join("") || '<p class="fd-caption">暂无匹配资料</p>';
		}

		async click(b) {
			const op = b.dataset.op,
				uuid = this.id,
				f = this.tab;
			this.warn();
			if (op === "refresh") return this.refresh();
			if (op === "filter") {
				this.filter = b.dataset.filter;
				this.root
					.querySelectorAll("[data-filter]")
					.forEach((c) => c.classList.toggle("chosen", c === b));
				this.menu();
				return;
			}
			if (op === "select" || op === "tab") {
				if ((op === "select" && b.dataset.id === uuid) || (op === "tab" && b.dataset.tab === f))
					return;
				if (this.rtc && !window.confirm("切换会结束当前直连，确定继续？")) return;
				this.disconnect(true);
				this.clearContent();
				this.lastRender = "";
				if (op === "select") {
					this.id = b.dataset.id;
					this.d = null;
					this.el(".fd-pane").replaceChildren();
					this.el(".fd-title").replaceChildren();
					this.el(".fd-tabs").replaceChildren();
					this.menu();
				} else {
					this.tab = b.dataset.tab;
					this.render();
				}
				return this.refresh();
			}
			if (!this.d || this.d.uuid !== uuid) return;
			const x = this.d.features[f],
				args = { uuid, feature: f, session_id: x.id };
			if (op === "bind") {
				frappe.confirm("确认这是你刚登记的设备？<br>" + esc(this.d.name) + "<br>" + esc(uuid), () => {
					this.rpc("bind", { uuid, confirmed: true })
						.then(() => this.refresh()).catch(e => this.warn(e.message));
				});
				return;
			}
			if (op === "manage") return this.manage();
			if (op === "audit") return this.audit();
			if (op === "clear-message") {
				this.clearContent();
				this.lastRender = "";
				this.render();
				return;
			}
			if (op === "copy") {
				await navigator.clipboard.writeText(this.text);
				frappe.show_alert("已复制");
				return;
			}
			if (op === "connect") {
				b.disabled = true;
				try {
					await this.connect(args);
				} finally {
					b.disabled = !!this.rtc;
				}
				return;
			}
			if (op === "request" && ["screen", "screenshot"].includes(f)) {
				const key = this.el(".fd-display")?.value;
				if (key) args.display_key = key;
			}
			if (op === "request" && f === "screen") {
				args.quality = this.el(".fd-quality").value;
				if (this.d.screen_v2) args.audio_requested = true;
			}
			if (op === "read") {
				const data = await this.rpc("read", args);
				if (this.id !== uuid || this.tab !== f || this.d?.features[f].id !== x.id) return;
				this.clearContent();
				this.contentId = x.id;
				const node = this.el(".fd-content");
				if (data.kind === "text") {
					this.text = data.text;
					node.innerHTML = btn("copy", "复制文字") + "<pre></pre>";
					node.querySelector("pre").textContent = data.text;
				} else {
					const raw = Uint8Array.from(atob(data.png), (c) => c.charCodeAt(0));
					this.blobURL = URL.createObjectURL(new Blob([raw], { type: "image/png" }));
					node.innerHTML =
						'<a class="fd-btn" download="shared.png">下载图片</a><img alt="已共享图片">';
					node.querySelector("a").href = node.querySelector("img").src = this.blobURL;
				}
				return;
			}
			if (op === "stop") {
				this.disconnect(false);
				this.clearContent();
			}
			if (op === "clear_hardware" && !window.confirm("清除这台电脑的硬件资料并撤销本次授权？")) return;
			b.disabled = true;
			try {
				await this.rpc(op, args);
				await this.refresh();
			} finally {
				b.disabled = false;
			}
		}
		manage() {
			const d = this.d,
				uuid = d.uuid;
			const dlg = new frappe.ui.Dialog({
				title: "设备设置",
				fields: [
					{
						fieldtype: "HTML",
						fieldname: "about",
						options: "设备编号 " + esc(uuid) + "<br>首次登记 " + esc(d.registered),
					},
					{ fieldtype: "Small Text", label: "自定义备注", fieldname: "remark", default: d.remark },
					{
						fieldtype: "HTML",
						fieldname: "actions",
						options:
							'<div class="fj-dev-dialog">' +
							(d.binding === "Bound"
								? btn(d.enabled ? "disable" : "enable", d.enabled ? "禁用" : "启用") +
									btn("revoke", "撤销授权", "danger")
								: "") +
							btn("unbind", "解除绑定", "danger") +
							"</div>",
					},
				],
				primary_action_label: "保存备注",
				primary_action: (values) => run("rename", { remark: values.remark || "" }),
			});
			const run = async (op, extra = {}) => {
				if (
					!["rename", "enable"].includes(op) &&
					!window.confirm(
						names[op] +
							"将结束所有共享并清除设备资料。" +
							(op === "disable" ? "需要手动重新启用。" : "原凭证将失效，需要重新配对。") +
							"确定继续？",
					)
				)
					return;
				try {
					await this.rpc(op, { uuid, ...extra });
					dlg.hide();
					await this.refresh();
				} catch (e) {
					frappe.msgprint(esc(e.message));
				}
			};
			dlg.show();
			dlg.$wrapper.find("[data-op]").on("click", (e) => run(e.currentTarget.dataset.op));
		}
		async audit() {
			const events = (await this.rpc("audit")).events || [];
			const auth = {
				approved: "确认",
				pending: "待确认",
				denied: "已拒绝",
				revoked: "已撤销",
				granted: "已授权",
				accepted: "已接受",
				expired: "已过期",
				pair_timeout: "配对超时",
				received: "已接收",
				stopped: "已停止",
			};
			const html = events
				.map(
					(e) =>
						"<tr><td>" +
						esc(e.occurred_at.slice(0, 19)) +
						"</td><td>" +
						esc(names[e.operation] || e.operation) +
						"</td><td>" +
						esc(tabs[e.feature] || "—") +
						"</td><td>" +
						esc(e.reason ? errors[e.reason] || e.reason : auth[e.authorization] || "成功") +
						"</td></tr>",
				)
				.join("");
			const dlg = new frappe.ui.Dialog({
				title: "操作审计 · 最近 40 条",
				size: "large",
				fields: [
					{
						fieldtype: "HTML",
						fieldname: "events",
						options: html
							? '<table class="table"><thead><tr><th>时间</th><th>操作</th><th>功能</th><th>结果</th></tr></thead><tbody>' +
								html +
								"</tbody></table>"
							: "暂无操作记录",
					},
				],
			});
			dlg.show();
		}
		async receiveMessage(r, x, body) {
			const packet = new Blob(r.chunks);
			const requireValid = (ok) => { if (!ok) throw Error("消息格式不正确"); };
			const length = new DataView(await packet.slice(0,4).arrayBuffer()).getUint32(0);
			requireValid(length > 0 && length <= 262144 && length + 4 < packet.size);
			const meta = JSON.parse(await packet.slice(4,4+length).text());
			requireValid(meta.version === 1 && typeof meta.text === "string" && new TextEncoder().encode(meta.text).length <= 32768);
			requireValid(Array.isArray(meta.files) && meta.files.length === x.attachments && meta.files.length > 0 && meta.files.length <= 20);
			let offset = length + 4;
			const items = meta.files.map((file) => {
				requireValid(typeof file.name === "string" && file.name.length && file.name.length <= 255 &&
					!/[\\/\x00-\x1f]/.test(file.name) && ![".", ".."].includes(file.name));
				requireValid(Number.isSafeInteger(file.size) && file.size > 0 && offset + file.size <= packet.size);
				const image = typeof file.type === "string" && /^image\/(jpeg|png|webp|gif)$/.test(file.type);
				const blob = packet.slice(offset, offset + file.size, image ? file.type : "application/octet-stream");
				offset += file.size;
				return { name:file.name, blob, image };
			});
			requireValid(offset === packet.size);
			if (this.rtc !== r || this.id !== r.args.uuid || this.tab !== "text") return;
			this.disconnect(true, true);
			this.clearContent();
			this.receivedMessage = { id:r.id, uuid:r.args.uuid };
			this.text = meta.text;
			body.innerHTML = '<div class="fd-row"><strong>已接收 · 仅本页临时保留 15 分钟</strong><div class="fd-grow"></div>' +
				(meta.text ? btn("copy","复制文字") : "") + btn("clear-message","清空") + "</div>";
			if (meta.text) {
				const text = document.createElement("pre");
				text.textContent = meta.text;
				body.append(text);
			}
			for (const file of items) {
				const url = URL.createObjectURL(file.blob);
				this.messageURLs.push(url);
				const row = document.createElement("div");
				row.className = "fd-row fd-attachment";
				if (file.image && file.blob.size <= 20*1024*1024) {
					const img = document.createElement("img");
					img.src = url; img.alt = file.name; img.loading = "lazy";
					row.append(img);
				}
				const title = document.createElement("span"), link = document.createElement("a");
				title.className = "fd-grow";
				title.textContent = file.name + " · " + size(file.blob.size);
				link.className = "fd-btn"; link.textContent = "下载"; link.href = url; link.download = file.name;
				row.append(title,link);
				body.append(row);
			}
			this.messageExpiry = setTimeout(() => {
				this.clearContent(); this.lastRender = "";
				if (this.d) this.render();
			}, 15*60*1000);
		}
		screenPlayer(body, r, withAudio) {
			const player = document.createElement("div");
			player.className = "fd-player";
			player.innerHTML = '<div class="fd-video-frame"><video playsinline disablepictureinpicture></video></div>' +
				'<div class="fd-row fd-controls"><span class="fd-dimensions">正在连接…</span><div class="fd-grow"></div>' +
				'<button type="button" class="fd-btn fd-speaker" hidden>开启声音</button>' +
				'<button type="button" class="fd-btn fd-size">原尺寸</button>' +
				'<button type="button" class="fd-btn fd-full">全屏</button>' +
				'<button type="button" class="fd-btn fd-end danger">停止</button></div>';
			const find = (selector) => player.querySelector(selector);
			const video = find("video"), speaker = find(".fd-speaker"), full = find(".fd-full");
			const dimensions = find(".fd-dimensions"), size = find(".fd-size");
			const stream = new MediaStream();
			video.muted = !withAudio;
			video.srcObject = stream;
			video.autoplay = true;
			body.replaceChildren(player);
			const refresh = () => {
				if (video.videoWidth) dimensions.textContent = video.videoWidth + " × " + video.videoHeight + " · " +
					(player.classList.contains("actual") ? "原尺寸" : "适应窗口");
				speaker.hidden = !withAudio || !stream.getAudioTracks().length;
				speaker.textContent = video.muted ? "开启声音" : "静音";
				full.textContent = document.fullscreenElement === player ? "退出全屏" : "全屏";
			};
			video.onresize = video.onplaying = video.onvolumechange = player.onfullscreenchange = refresh;
			size.onclick = () => {
				size.textContent = player.classList.toggle("actual") ? "适应窗口" : "原尺寸";
				refresh();
			};
			full.onclick = async () => {
				try {
					if (document.fullscreenElement === player) await document.exitFullscreen();
					else await player.requestFullscreen();
				} catch { this.warn("浏览器未允许全屏，请使用原尺寸查看。"); }
			};
			find(".fd-end").onclick = () => { if (this.rtc === r) { this.disconnect(true); this.refresh(); } };
			speaker.onclick = async () => {
				video.muted = !video.muted;
				try { await video.play(); } catch { video.muted = true; }
				refresh();
			};
			r.cleanup = () => {
				for (const track of stream.getTracks()) { track.onended = null; track.stop(); }
				video.pause(); video.srcObject = null;
			};
			return (track) => {
				stream.addTrack(track);
				refresh();
				if (stream.getVideoTracks().length && (!withAudio || stream.getAudioTracks().length)) {
					video.play().catch(() => {
						if (this.rtc !== r) return;
						video.muted = true;
						refresh();
						video.play().catch(() => this.warn("播放被浏览器阻止，请重新连接。"));
					});
				}
			};
		}
		disconnect(notify, complete = false) {
			const r = this.rtc;
			if (!r) return;
			this.rtc = null;
			clearTimeout(r.timer);
			r.cleanup?.();
			r.pc.close();
			r.chunks = [];
			this.el(".fd-content")?.replaceChildren();
			this.lastRender = "";
			if (notify) this.rpc("stop", { ...r.args, completed: complete }, true).catch(() => {});
		}
		async connect(args) {
			if (this.rtc) return;
			if (!window.RTCPeerConnection || !window.isSecureContext)
				throw Error("请使用支持 WebRTC 的 HTTPS 浏览器");
			const f = args.feature,
				x = this.d.features[f],
				body = this.el(".fd-content");
			const pc = new RTCPeerConnection({ iceServers: [] });
			const r = (this.rtc = { pc, args, id: x.id, chunks: [], received: 0 });
			const fail = () => {
				if (this.rtc !== r) return;
				this.disconnect(false);
				this.rpc("stop", {
					...args,
					reason: f === "screen" ? "connection_failed" : "transfer_failed",
				}).catch(() => {});
				this.warn("直连中断。请检查两台设备是否可互通，再重新发起。");
			};
			body.textContent = "正在建立加密直连…";
			r.timer = setTimeout(fail, 30000);
			pc.onconnectionstatechange = () => {
				if (this.rtc !== r) return;
				if (pc.connectionState === "connected") clearTimeout(r.timer);
				if (["failed", "closed"].includes(pc.connectionState)) fail();
			};
			const expected = new Set(x.system_audio === true ? ["video", "audio"] : ["video"]);
			const receive = f === "screen" ? this.screenPlayer(body, r, x.system_audio === true) : null;
			pc.ontrack = (e) => {
				if (!receive || this.rtc !== r || !expected.delete(e.track.kind)) return fail();
				e.track.onended = fail;
				receive(e.track);
			};
			pc.ondatachannel = (e) => {
				const ch = e.channel;
				const bundle = f === "text" && x.kind === "bundle";
				if ((!bundle && f !== "file") || r.channel || ch.label !== (bundle ? "fj-message-v1" : "fj-file-v1") || !ch.ordered || this.rtc !== r)
					return fail();
				r.channel = ch;
				ch.binaryType = "arraybuffer";
				ch.onerror = fail;
				ch.onclose = fail;
				body.innerHTML = "<progress></progress><p>等待文件数据…</p>";
				const progress = body.querySelector("progress");
				progress.max = x.bytes;
				progress.value = 0;
				ch.onmessage = (event) => {
					if (this.rtc !== r) return;
					if (r.finishing) return fail();
					if (event.data === "end" && r.received === x.bytes) {
						r.finishing = true;
						if (bundle) {
							this.receiveMessage(r, x, body).catch(fail);
							return;
						}
						const a = document.createElement("a");
						a.href = URL.createObjectURL(
							new Blob(r.chunks, { type: "application/octet-stream" }),
						);
						a.download = x.filename;
						a.click();
						setTimeout(() => URL.revokeObjectURL(a.href), 60000);
						this.disconnect(true, true);
						frappe.show_alert("已接收文件并请求浏览器下载");
						return;
					}
					const chunk = event.data;
					if (
						!(chunk instanceof ArrayBuffer) ||
						!chunk.byteLength ||
						chunk.byteLength > 65536 ||
						r.received + chunk.byteLength > x.bytes ||
						r.chunks.length >= 16384
					)
						return fail();
					r.chunks.push(chunk);
					r.received += chunk.byteLength;
					progress.value = r.received;
					body.querySelector("p").textContent = size(r.received) + " / " + size(x.bytes);
				};
			};
			try {
				const { sdp } = await this.rpc("read", args);
				await pc.setRemoteDescription({ type: "offer", sdp });
				pc.getTransceivers().forEach((t) => {
					t.direction = "recvonly";
				});
				await pc.setLocalDescription(await pc.createAnswer());
				if (pc.iceGatheringState !== "complete")
					await new Promise((resolve) => {
						pc.onicegatheringstatechange = () => {
							if (pc.iceGatheringState === "complete") resolve();
						};
						setTimeout(resolve, 6000);
					});
				if (this.rtc === r) {
					await this.rpc("answer", { ...args, sdp: pc.localDescription.sdp });
					await this.refresh();
				}
			} catch {
				fail();
			}
		}
	}
	frappe.pages.device_workspace.on_page_load = (wrapper) => {
		wrapper.fjDevices = new DeviceWorkspace(wrapper);
	};
	frappe.pages.device_workspace.on_page_show = (wrapper) => wrapper.fjDevices?.show();
})();
