import React, { useLayoutEffect, useRef, useState } from "react";
import { Schema } from "@tiptap/pm/model";
import { EditorState, NodeSelection } from "@tiptap/pm/state";
import { EditorView } from "@tiptap/pm/view";
import { history, undo, redo } from "@tiptap/pm/history";
import { keymap } from "@tiptap/pm/keymap";
import { baseKeymap } from "@tiptap/pm/commands";

const schema = new Schema({ nodes: {
	doc: { content: "paragraph+" },
	paragraph: { content: "inline*", toDOM: () => ["p", 0] },
	text: { group: "inline" },
	image: {
		inline: true, group: "inline", atom: true,
		attrs: { name: { default: null }, url: {} },
		toDOM: (node) => ["img", { src: node.attrs.url, alt: "说明图片", title: "点击放大，选中后按 Delete 移除" }],
	},
} });

function documentFromParts(parts) {
	const lines = [[]];
	for (const part of parts) {
		if (typeof part === "string") {
			part.split(/\r?\n/).forEach((text, i) => {
				if (i) lines.push([]);
				if (text) lines.at(-1).push(schema.text(text));
			});
		} else lines.at(-1).push(schema.node("image", part));
	}
	return schema.node("doc", null, lines.map((line) => schema.node("paragraph", null, line)));
}

function partsFromDocument(doc) {
	const parts = [""];
	doc.forEach((line, _, index) => {
		if (index) parts[parts.length - 1] += "\n";
		line.forEach((node) => {
			if (node.isText) parts[parts.length - 1] += node.text;
			else parts.push({ ...node.attrs }, "");
		});
	});
	return parts;
}

export function ImagePreview({ src, onClose, onRemove }) {
	const dialog = useRef(null);
	useLayoutEffect(() => { dialog.current.showModal(); }, []);
	function close(event) {
		event.stopPropagation();
		dialog.current.close();
		onClose();
	}
	return <dialog className="fjib-preview" aria-label="查看说明图片" ref={dialog}
		onCancel={close} onKeyDown={(e) => e.stopPropagation()} onMouseDown={(e) => e.stopPropagation()}
		onClick={close}>
		<img src={src} alt="说明图片" />
		<button type="button" aria-label="关闭预览">×</button>
		{onRemove && <button type="button" className="fjib-image-remove" onClick={(event) => {
			close(event);
			onRemove();
		}}>移除图片</button>}
	</dialog>;
}

export function DescriptionField({ value, onChange }) {
	const host = useRef(null);
	const current = useRef(null);
	const [preview, setPreview] = useState(null);
	const change = useRef(onChange);
	change.current = onChange;
	useLayoutEffect(() => {
		const urls = [];
		const view = new EditorView(host.current, {
			state: EditorState.create({
				doc: documentFromParts(value || [""]),
				plugins: [history(), keymap({ "Mod-z": undo, "Shift-Mod-z": redo, "Mod-y": redo }), keymap(baseKeymap)],
			}),
			attributes: { role: "textbox", "aria-label": "说明", "aria-multiline": "true" },
			dispatchTransaction(tr) {
				view.updateState(view.state.apply(tr));
				if (tr.docChanged) change.current({ value: partsFromDocument(view.state.doc) });
			},
			handleDOMEvents: {
				paste(editor, event) {
					const data = event.clipboardData;
					if (!data) return false;
					event.preventDefault();
					const files = Array.from(data.files);
					if (!files.length) {
						// Keep pasted text plain. Never embed arbitrary HTML or remote images.
						editor.pasteText(data.getData("text/plain"));
						return true;
					}
					if (files.some((file) => !/^image\/(png|jpeg|webp|gif)$/i.test(file.type))) {
						window.frappe.show_alert({ message: "请粘贴 PNG、JPEG、WebP 或 GIF 图片", indicator: "orange" });
						return true;
					}
					const tr = editor.state.tr;
					for (const file of files) {
						const url = URL.createObjectURL(file);
						urls.push(url);
						tr.replaceSelectionWith(schema.node("image", { url }));
					}
					editor.dispatch(tr.scrollIntoView());
					return true;
				},
				drop: (_, event) => { event.preventDefault(); return true; },
			},
			handleClickOn(editor, pos, node, nodePos) {
				if (node.type !== schema.nodes.image) return false;
				editor.dispatch(editor.state.tr.setSelection(NodeSelection.create(editor.state.doc, nodePos)));
				setPreview(node.attrs.url);
				return true;
			},
		});
		current.current = view;
		return () => {
			view.destroy();
			urls.forEach((url) => URL.revokeObjectURL(url));
		};
	}, []);
	useLayoutEffect(() => {
		const view = current.current;
		const doc = documentFromParts(value || [""]);
		if (!doc.eq(view.state.doc)) view.updateState(EditorState.create({ doc, plugins: view.state.plugins }));
	}, [value]);
	return <div className="fjib-description">
		<div ref={host} />
		<small>可按 Ctrl + V 粘贴图片，点击图片放大</small>
		{preview && <ImagePreview src={preview} onClose={() => {
			setPreview(null);
			requestAnimationFrame(() => { if (!current.current.isDestroyed) current.current.focus(); });
		}} onRemove={() => {
			const view = current.current;
			view.dispatch(view.state.tr.deleteSelection());
		}} />}
	</div>;
}

export async function saveIdea(method, data, name) {
	const form = new FormData();
	if (name) form.append("name", name);
	const uploads = new Map();
	const body = data.body.map((part) => {
		if (typeof part === "string") return part;
		if (part.name) return { name: part.name };
		if (!part.url.startsWith("blob:")) throw Error("请重新粘贴图片");
		if (!uploads.has(part.url)) uploads.set(part.url, "image_" + uploads.size);
		return { upload: uploads.get(part.url) };
	});
	form.append("data", JSON.stringify({ ...data, body }));
	let size = 0;
	for (const [url, key] of uploads) {
		const file = await (await fetch(url)).blob();
		size += file.size;
		if (size > 50 * 1024 * 1024) throw Error("本次新增图片超过 50 MB，请分次保存");
		form.append(key, file, key);
	}
	const response = await fetch("/api/method/" + method, {
		method: "POST", headers: { "X-Frappe-CSRF-Token": window.frappe.csrf_token }, body: form,
	});
	const result = await response.json().catch(() => null);
	if (!response.ok || !result?.message?.id) {
		if (response.status === 413) throw Error("图片过大，请分次保存");
		throw Error("保存失败，请检查图片格式及网络后重试");
	}
	return result.message;
}
