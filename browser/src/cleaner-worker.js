import { clean, exportCsv, exportWorkbook, InputError, openWorkbook, preview, readCsv, readSheet } from "./cleaner.js";

let source = null;
let workbook = null;
let result = null;

self.onmessage = ({ data: { id, action, bytes, format, sheet, options } }) => {
  try {
    if (action === "open") {
      source = null;
      result = null;
      workbook = format === "xlsx" ? openWorkbook(new Uint8Array(bytes)) : null;
      source = workbook ? readSheet(workbook, workbook.names[0]) : readCsv(new Uint8Array(bytes));
    }
    if (action === "sheet") {
      source = null;
      result = null;
      source = readSheet(workbook, sheet);
    }
    if (action === "export") {
      const output = format === "xlsx" ? exportWorkbook(result.table) : exportCsv(result.table);
      self.postMessage({ id, bytes: output.buffer }, [output.buffer]);
      return;
    }
    result = clean(source, options);
    self.postMessage({
      id,
      sheets: workbook?.names ?? [],
      original: preview(source),
      cleaned: preview(result.table),
      stats: result.stats,
    });
  } catch (error) {
    self.postMessage({
      id,
      sheets: workbook?.names ?? [],
      error: error instanceof InputError ? error.message : "Nie można przetworzyć pliku. Zapisz nową kopię CSV lub XLSX.",
    });
  }
};
