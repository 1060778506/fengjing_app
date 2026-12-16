// Copyright (c) 2026, Fengjing and contributors
// For license information, please see license.txt

frappe.ui.form.on("Amazon Advertising Master Configuration", {
	refresh(frm) {
		const api = "fengjing_app.api.amazon_ads.";
		frm.add_custom_button(__("复制回调地址"), () => {
			frappe.call({
				method: api + "callback_url",
				type: "GET",
				async callback({ message: url }) {
					if (!url) return;
					try {
						await navigator.clipboard.writeText(url);
						frappe.show_alert({ message: __("已复制回调地址"), indicator: "green" });
					} catch {
						frappe.msgprint({
							title: __("请手动复制回调地址"),
							message: `<input class="form-control" readonly value="${frappe.utils.escape_html(url)}">`,
						});
					}
				},
			});
		});
		if (!frm.doc.advertising_refresh_token) {
			frm.set_intro(__("首次授权请将回调地址添加到亚马逊应用的 Allowed Return URLs。填写并保存广告 Client ID 和 Client Secret 后，点击「授权亚马逊广告」，系统会自动保存 Refresh Token 并匹配站点。"), "blue");
		}
		if (frm.is_new()) return;
		frm.add_custom_button(__("授权亚马逊广告"), () => {
			if (frm.is_dirty()) return frappe.msgprint(__("请先保存广告总配置，再发起授权。"));
			frappe.call({
				method: api + "start_authorization",
				type: "POST",
				args: { name: frm.doc.name },
				freeze: true,
				freeze_message: __("正在打开亚马逊授权页面…"),
				callback({ message }) {
					if (message?.url) window.location.assign(message.url);
				},
			});
		});
		frm.add_custom_button(__("发现广告站点"), () => {
			if (frm.is_dirty()) return frappe.msgprint(__("请先保存广告总配置。"));
			if (frm.doc.advertising_client_id && !frm.doc.advertising_refresh_token) {
				return frappe.msgprint(__("请先点击「授权亚马逊广告」。"));
			}
			frappe.call({
				method: "fengjing_app.fengjing_business.doctype.amazon_advertising_master_configuration.amazon_advertising_master_configuration.discover_advertising_profiles",
				type: "POST",
				args: { name: frm.doc.name },
				freeze: true,
				freeze_message: __("正在读取亚马逊广告站点…"),
				callback({ message }) {
					if (!message) return;
					frappe.msgprint(__("读取到 {0} 个广告账户，匹配后新建 {1} 个、更新 {2} 个站点配置。", [
						message.profiles.length, message.created.length, message.updated.length,
					]));
				},
			});
		}, __("广告同步"));
	},
});
