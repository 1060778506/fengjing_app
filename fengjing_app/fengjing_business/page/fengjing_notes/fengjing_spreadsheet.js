import { UniverSheetsCorePreset } from "@univerjs/preset-sheets-core";
import zhCN from "@univerjs/preset-sheets-core/locales/zh-CN";
import {
	CommandType, HorizontalAlign, LocaleType, VerticalAlign, createUniver, generateRandomId, mergeLocales,
} from "@univerjs/presets";
import "@univerjs/preset-sheets-core/lib/index.css";

const centeredAlignment = { ht: HorizontalAlign.CENTER, vt: VerticalAlign.MIDDLE };
const conciseDescriptions = {
	SUM: "求和",
	AVERAGE: "求平均值",
	IF: "按条件返回结果",
	PMT: "计算每期还款额",
	NPV: "计算净现值",
};
const functionDescriptions = zhCN["engine-formula"]?.functionList ?? {};
const functionMenuLabels = Object.entries(functionDescriptions).flatMap(([name, info]) => {
	const description = conciseDescriptions[name] || info.abstract || info.description;
	if (!description) return [];
	const suffix = `（${description.trim().replace(/[。.]$/, "")}）`;
	// Univer's locale keys use underscores for functions such as CEILING.MATH.
	const dottedName = name.replace(/_/g, ".");
	return dottedName === name
		? [[name, name + suffix]]
		: [[name, name + suffix], [dottedName, dottedName + suffix]];
});
const formulaMenuLocale = Object.fromEntries(functionMenuLabels.filter(([name]) => !name.includes(".")));

function resolveStyle(style, styles) {
	return typeof style === "string" ? styles?.[style] : style;
}

export function mountSpreadsheet(container, record, onChange) {
	const snapshot = JSON.parse(record.workbook || "{}");
	const defaultStyle = { ...centeredAlignment, ...resolveStyle(snapshot.defaultStyle, snapshot.styles) };
	if (!Object.keys(snapshot.sheets ?? {}).length) {
		const id = generateRandomId();
		snapshot.sheets = { [id]: { id } };
		snapshot.sheetOrder = [id];
	}
	for (const worksheet of Object.values(snapshot.sheets)) {
		worksheet.defaultStyle = { ...defaultStyle, ...resolveStyle(worksheet.defaultStyle, snapshot.styles) };
	}
	const { univer, univerAPI } = createUniver({
		locale: LocaleType.ZH_CN,
		locales: { [LocaleType.ZH_CN]: mergeLocales(zhCN, formulaMenuLocale) },
		presets: [UniverSheetsCorePreset({ container })],
	});

	try {
		const workbook = univerAPI.createWorkbook({ ...snapshot, name: record.title });
		// Dots are locale path separators. Use a label component for these function names.
		for (const [name, label] of functionMenuLabels) {
			if (name.includes(".")) univerAPI.registerComponent(name, () => label);
		}
		// Keep the default style in the insert itself so undo and redo include it.
		const sheetDefaults = univerAPI.addEvent(univerAPI.Event.BeforeCommandExecute, ({ id, params }) => {
			if (id === "sheet.mutation.insert-sheet" && params?.sheet) {
				params.sheet.defaultStyle ??= { ...defaultStyle };
			}
		});
		const commands = workbook.onCommandExecuted((command) => {
			if (command.type === CommandType.MUTATION) onChange();
		});
		return {
			workbook,
			dispose() {
				commands.dispose();
				sheetDefaults.dispose();
				univer.dispose();
			},
		};
	} catch (error) {
		univer.dispose();
		throw error;
	}
}
