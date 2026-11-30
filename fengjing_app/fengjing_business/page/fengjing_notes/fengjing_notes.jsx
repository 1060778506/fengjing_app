import React, { useCallback, useEffect, useImperativeHandle, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import { zh } from "@blocknote/core/locales";
import { BlockNoteView } from "@blocknote/mantine";
import { useCreateBlockNote } from "@blocknote/react";
import "@blocknote/mantine/style.css";
import "./notes.css";

const NOTE = "Fengjing Note";
const SHEET = "Fengjing Spreadsheet";
const documentTypes = {
	[NOTE]: { label: "笔记", title: "未命名笔记" },
	[SHEET]: { label: "表格", title: "未命名表格" },
};

async function request(method, args) {
	const response = await frappe.call({ method: `frappe.client.${method}`, args });
	return response.message;
}

async function uploadAttachment(note, file) {
	const data = new FormData();
	data.append("file", file);
	data.append("doctype", NOTE);
	data.append("docname", note);
	data.append("is_private", "1");
	const response = await fetch("/api/method/upload_file", {
		method: "POST",
		credentials: "same-origin",
		headers: { "X-Frappe-CSRF-Token": frappe.csrf_token },
		body: data,
	});
	if (!response.ok) throw new Error("附件上传失败");
	const { message } = await response.json();
	if (!message?.file_url) throw new Error("附件上传失败");
	return message.file_url;
}

function NoteEditor({ note, editorRef, busy, onSaved, onDelete }) {
	const [title, setTitle] = useState(note.title);
	const [status, setStatus] = useState("已保存");
	const [uploading, setUploading] = useState(0);
	const [uploadError, setUploadError] = useState(false);
	const [failed, setFailed] = useState(false);
	const version = useRef(note.modified);
	const timer = useRef(null);
	const inFlight = useRef(null);
	const activeUploads = useRef(0);
	const current = useRef(null);
	const saved = useRef(null);

	const blocks = JSON.parse(note.blocks || "[]");
	const editor = useCreateBlockNote({
		initialContent: blocks.length ? blocks : undefined,
		dictionary: zh,
		uploadFile: async (file) => {
			activeUploads.current += 1;
			setUploading(activeUploads.current);
			setUploadError(false);
			try {
				return await uploadAttachment(note.name, file);
			} catch (error) {
				setUploadError(true);
				throw error;
			} finally {
				activeUploads.current -= 1;
				setUploading(activeUploads.current);
				if (!activeUploads.current && saved.current !== current.current) {
					clearTimeout(timer.current);
					timer.current = setTimeout(flush, 650);
				}
			}
		},
	});
	if (current.current === null) {
		current.current = { title: note.title, blocks: JSON.stringify(editor.document) };
		saved.current = current.current;
	}

	const flush = useCallback(() => {
		clearTimeout(timer.current);
		if (activeUploads.current) return Promise.resolve(false);
		if (inFlight.current) return inFlight.current;
		if (saved.current === current.current) return Promise.resolve(true);

		setStatus("正在保存…");
		setFailed(false);
		inFlight.current = (async () => {
			while (saved.current !== current.current) {
				const draft = current.current;
				const updated = await request("save", {
					doc: {
						...note,
						modified: version.current,
						title: draft.title.trim() || "未命名笔记",
						blocks: draft.blocks,
					},
				});
				version.current = updated.modified;
				saved.current = draft;
				onSaved(updated);
			}
			setStatus("已保存");
			return true;
		})().catch(() => {
			setStatus("保存失败");
			setFailed(true);
			return false;
		}).finally(() => {
			inFlight.current = null;
		});
		return inFlight.current;
	}, [note, onSaved]);

	useImperativeHandle(editorRef, () => ({ flush }), [flush]);

	useEffect(() => {
		const warn = (event) => {
			if (saved.current === current.current && !activeUploads.current) return;
			event.preventDefault();
			event.returnValue = "";
		};
		window.addEventListener("beforeunload", warn);
		return () => {
			clearTimeout(timer.current);
			window.removeEventListener("beforeunload", warn);
		};
	}, []);

	function schedule(field, value) {
		if (current.current[field] === value) return;
		current.current = { ...current.current, [field]: value };
		setStatus("待保存");
		clearTimeout(timer.current);
		timer.current = setTimeout(flush, 650);
	}

	return (
		<section className="fj-notes-paper" aria-label="笔记正文">
			<div className="fj-notes-actions">
				<span role="status">{uploading ? "正在上传附件…" : uploadError ? "附件上传失败，可重试" : status}</span>
				{failed && <button type="button" onClick={flush}>重试保存</button>}
				<button type="button" className="fj-notes-delete" onClick={onDelete} disabled={busy || Boolean(uploading)}>
					删除
				</button>
			</div>
			<input
				className="fj-notes-title"
				aria-label="笔记标题"
				placeholder="未命名笔记"
				value={title}
				maxLength={140}
				disabled={busy}
				onChange={(event) => {
					setTitle(event.target.value);
					schedule("title", event.target.value);
				}}
			/>
			<BlockNoteView
				editor={editor}
				editable={!busy}
				className="fj-notes-editor"
				contentEditableProps={{ className: "fj-notes-editable" }}
				onChange={() => schedule("blocks", JSON.stringify(editor.document))}
			/>
		</section>
	);
}

function SpreadsheetEditor({ record, editorRef, busy, onSaved, onDelete, asset, version }) {
	const [title, setTitle] = useState(record.title);
	const [status, setStatus] = useState("已保存");
	const [failed, setFailed] = useState(false);
	const [loadError, setLoadError] = useState("");
	const [ready, setReady] = useState(false);
	const container = useRef(null);
	const sheet = useRef(null);
	const draftTitle = useRef(record.title);
	const modified = useRef(record.modified);
	const revision = useRef(0);
	const saved = useRef(0);
	const timer = useRef(null);
	const inFlight = useRef(null);

	const flush = useCallback(async (commitCell = true) => {
		clearTimeout(timer.current);
		const workbook = sheet.current?.workbook;
		if (commitCell && workbook?.isCellEditing()) {
			if (!(await workbook.endEditingAsync(true))) return false;
			clearTimeout(timer.current);
		}
		if (inFlight.current) return inFlight.current;
		if (saved.current === revision.current) return true;

		setStatus("正在保存…");
		setFailed(false);
		inFlight.current = (async () => {
			while (saved.current !== revision.current) {
				const revisionToSave = revision.current;
				const title = draftTitle.current.trim() || documentTypes[SHEET].title;
				const updated = await request("save", {
					doc: {
						doctype: SHEET,
						name: record.name,
						modified: modified.current,
						title,
						workbook: workbook ? JSON.stringify({ ...workbook.save(), name: title }) : record.workbook,
					},
				});
				saved.current = revisionToSave;
				modified.current = updated.modified;
				onSaved(updated);
			}
			setStatus("已保存");
			return true;
		})().catch(() => {
			setStatus("保存失败");
			setFailed(true);
			return false;
		}).finally(() => {
			inFlight.current = null;
		});
		return inFlight.current;
	}, [record, onSaved]);

	const schedule = useCallback(() => {
		revision.current += 1;
		setStatus("待保存");
		clearTimeout(timer.current);
		timer.current = setTimeout(() => flush(false), 650);
	}, [flush]);

	useImperativeHandle(editorRef, () => ({ flush }), [flush]);

	useEffect(() => {
		let disposed = false;
		const stylesheet = document.createElement("link");
		stylesheet.rel = "stylesheet";
		stylesheet.href = `${asset}.css?v=${version}`;
		const styleReady = new Promise((resolve, reject) => {
			stylesheet.onload = resolve;
			stylesheet.onerror = reject;
			document.head.appendChild(stylesheet);
		});
		Promise.all([styleReady, import(`${asset}.js?v=${version}`)]).then(([, module]) => {
			if (disposed) return;
			sheet.current = module.mountSpreadsheet(container.current, record, schedule);
			setReady(true);
		}).catch((error) => {
			if (disposed) return;
			console.error("丰境表格加载失败", error);
			setLoadError("表格加载失败，请重新打开。");
		});

		const warn = (event) => {
			if (saved.current === revision.current && !sheet.current?.workbook.isCellEditing()) return;
			event.preventDefault();
			event.returnValue = "";
		};
		window.addEventListener("beforeunload", warn);
		return () => {
			disposed = true;
			clearTimeout(timer.current);
			window.removeEventListener("beforeunload", warn);
			sheet.current?.dispose();
			sheet.current = null;
			stylesheet.remove();
		};
	}, [asset, record, schedule, version]);

	return (
		<section className="fj-notes-paper fj-sheets-paper" aria-label="表格编辑">
			<div className="fj-notes-actions">
				<span role="status">{loadError || (ready ? status : "正在加载表格…")}</span>
				{failed && <button type="button" onClick={() => flush()}>重试保存</button>}
				<button type="button" className="fj-notes-delete" onClick={onDelete} disabled={busy}>删除</button>
			</div>
			<input className="fj-notes-title" aria-label="表格标题" placeholder={documentTypes[SHEET].title}
				value={title} maxLength={140} disabled={busy || !ready} onChange={(event) => {
					draftTitle.current = event.target.value;
					setTitle(event.target.value);
					schedule();
				}} />
			<div className="fj-sheets-editor" ref={container} inert={busy} />
		</section>
	);
}

function Notes({ spreadsheetAsset, version }) {
	const [notes, setNotes] = useState([]);
	const [active, setActive] = useState(null);
	const [search, setSearch] = useState("");
	const [loading, setLoading] = useState(true);
	const [error, setError] = useState("");
	const editorRef = useRef(null);
	const operation = useRef(false);

	const remember = useCallback(({ doctype, name, title, modified }) => {
		setNotes((list) => [{ doctype, name, title, modified }, ...list.filter((item) => item.doctype !== doctype || item.name !== name)]);
	}, []);

	const load = useCallback(async () => {
		setLoading(true);
		setError("");
		try {
			const lists = await Promise.all(Object.keys(documentTypes).map(async (doctype) => (await request("get_list", {
				doctype,
				fields: ["name", "title", "modified"],
				filters: { owner: frappe.session.user },
				order_by: "modified desc",
				limit_page_length: 0,
			})).map((row) => ({ ...row, doctype }))));
			const rows = lists.flat().sort((a, b) => b.modified.localeCompare(a.modified));
			setNotes(rows);
			if (rows.length) {
				const { doctype, name } = rows[0];
				setActive(await request("get", { doctype, name }));
			}
		} catch {
			setError("读取笔记和表格失败，请重试。");
		} finally {
			setLoading(false);
		}
	}, []);

	useEffect(() => { void load(); }, [load]);

	async function perform(action) {
		if (operation.current) return;
		operation.current = true;
		setLoading(true);
		setError("");
		try {
			if (editorRef.current && !(await editorRef.current.flush())) {
				setError("请等待附件上传完成，或重试保存后再继续。");
				return;
			}
			await action();
		} catch {
			setError("操作失败，请重试。");
		} finally {
			operation.current = false;
			setLoading(false);
		}
	}

	function createDocument(doctype) {
		perform(async () => {
			const note = await request("insert", { doc: { doctype, title: documentTypes[doctype].title } });
			remember(note);
			setSearch("");
			setActive(note);
		});
	}

	function deleteDocument() {
		const { doctype, name } = active;
		frappe.confirm(doctype === SHEET ? "删除这份表格？" : "删除这条笔记及其附件？", () => {
			perform(async () => {
				await request("delete", { doctype, name });
				setNotes((list) => list.filter((note) => note.doctype !== doctype || note.name !== name));
				setActive(null);
			});
		});
	}

	const query = search.trim().toLowerCase();
	const visible = notes.filter((note) => note.title.toLowerCase().includes(query));

	return (
		<div className="fj-notes">
			<aside className="fj-notes-sidebar" aria-label="笔记和表格列表">
				<div className="fj-notes-create">
					<button type="button" className="fj-notes-new fj-notes-new-sheet" disabled={loading} onClick={() => createDocument(SHEET)}>新建表格</button>
					<button type="button" className="fj-notes-new" disabled={loading} onClick={() => createDocument(NOTE)}>新建笔记</button>
				</div>
				<input type="search" className="fj-notes-search" aria-label="搜索标题"
					placeholder="搜索笔记和表格" value={search} onChange={(event) => setSearch(event.target.value)} />
				<ul className="fj-notes-list">
					{visible.map((note) => (
						<li key={`${note.doctype}:${note.name}`}>
							<button type="button" disabled={loading} aria-current={active?.name === note.name && active.doctype === note.doctype ? "page" : undefined}
								onClick={() => {
									if (active?.name !== note.name || active.doctype !== note.doctype) {
										perform(async () => setActive(await request("get", { doctype: note.doctype, name: note.name })));
									}
								}}>
								<span className="fj-notes-list-title">{note.title}</span>
								<div className="fj-notes-list-meta">
									<span className="fj-notes-kind" data-kind={note.doctype === SHEET ? "sheet" : "note"}>{documentTypes[note.doctype].label}</span>
									<time dateTime={note.modified?.replace(" ", "T")}>{note.modified?.slice(0, 16)}</time>
								</div>
							</button>
						</li>
					))}
				</ul>
				{!loading && !visible.length && <p className="fj-notes-empty-list">{query ? "没有匹配的标题" : "暂无笔记和表格"}</p>}
			</aside>
			<div className="fj-notes-main">
				{error && <div className="fj-notes-error" role="alert">
					{error} {!active && <button type="button" onClick={load}>重新加载</button>}
				</div>}
				{active?.doctype === SHEET ? (
					<SpreadsheetEditor key={active.name} record={active} editorRef={editorRef} busy={loading}
						onSaved={remember} onDelete={deleteDocument} asset={spreadsheetAsset} version={version} />
				) : active ? (
					<NoteEditor key={active.name} note={active} editorRef={editorRef} busy={loading}
						onSaved={remember} onDelete={deleteDocument} />
				) : (
					<div className="fj-notes-empty">
						{loading ? "正在读取…" : notes.length ? "请从左侧选择笔记或表格" : "请从左侧新建笔记或表格"}
					</div>
				)}
			</div>
		</div>
	);
}

export function mountNotes(element, spreadsheetAsset, version) {
	createRoot(element).render(<Notes spreadsheetAsset={spreadsheetAsset} version={version} />);
}
