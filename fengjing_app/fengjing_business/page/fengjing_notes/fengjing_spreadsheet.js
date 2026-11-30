import { UniverSheetsCorePreset } from "@univerjs/preset-sheets-core";
import zhCN from "@univerjs/preset-sheets-core/locales/zh-CN";
import { CommandType, LocaleType, createUniver, mergeLocales } from "@univerjs/presets";
import "@univerjs/preset-sheets-core/lib/index.css";

export function mountSpreadsheet(container, record, onChange) {
	const snapshot = JSON.parse(record.workbook || "{}");
	const { univer, univerAPI } = createUniver({
		locale: LocaleType.ZH_CN,
		locales: { [LocaleType.ZH_CN]: mergeLocales(zhCN) },
		presets: [UniverSheetsCorePreset({ container, disableAutoFocus: true })],
	});

	try {
		const workbook = univerAPI.createWorkbook({ ...snapshot, name: record.title });
		const commands = workbook.onCommandExecuted((command) => {
			if (command.type === CommandType.MUTATION) onChange();
		});
		return {
			workbook,
			dispose() {
				commands.dispose();
				univer.dispose();
			},
		};
	} catch (error) {
		univer.dispose();
		throw error;
	}
}
