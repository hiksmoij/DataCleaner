import { unzipSync, zipSync } from "fflate";
import Papa from "papaparse";
import { read, utils, write } from "xlsx";

export const MAX_BYTES = 5 * 1024 ** 2;
const MAX_ROWS = 50_000;
const MAX_COLUMNS = 200;
const MAX_CELLS = 250_000;
const MAX_ARCHIVE_BYTES = 24 * 1024 ** 2;
const MAX_ARCHIVE_ENTRIES = 256;
const MAX_TEXT = 5_000_000;
const PREVIEW_ROWS = 60;
const PREVIEW_COLUMNS = 30;
const PREVIEW_TEXT = 180;

export class InputError extends Error {}

function checkSize(bytes) {
  if (bytes.byteLength > MAX_BYTES) {
    throw new InputError("Plik przekracza 5 MB. Podziel go na mniejsze pliki.");
  }
}

function checkTableSize(rowCount, columnCount) {
  if (rowCount > MAX_ROWS + 1 || columnCount > MAX_COLUMNS || rowCount * columnCount > MAX_CELLS) {
    throw new InputError("Tabela przekracza 50 000 wierszy danych, 200 kolumn lub 250 000 komórek. Podziel plik.");
  }
}

function decodeCsv(bytes) {
  let text;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    text = new TextDecoder("windows-1250").decode(bytes);
  }
  if (/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/u.test(text)) {
    throw new InputError("Plik nie wygląda jak tekst CSV. Zapisz tabelę jako CSV w UTF-8 i wybierz ją ponownie.");
  }
  if (!text.trim()) {
    throw new InputError("CSV jest pusty. Wybierz plik z wierszem nagłówków.");
  }
  return text;
}

export function readCsv(bytes) {
  checkSize(bytes);
  // The parser exposes a final line ending as an extra empty record.
  const text = decodeCsv(bytes).replace(/(?:\r\n|\r|\n)$/u, "");
  const rows = [];
  let headers;
  Papa.parse(text, {
    delimitersToGuess: [",", ";", "\t"],
    skipEmptyLines: false,
    step({ data, errors }) {
      if (errors.some(({ code }) => code !== "UndetectableDelimiter")) {
        throw new InputError("Nie można odczytać CSV. Sprawdź cudzysłowy i separator kolumn.");
      }
      if (!headers) {
        if (data.length === 1 && data[0] === "") return;
        checkTableSize(1, data.length);
        headers = data;
        return;
      }
      if (data.length > headers.length) {
        throw new InputError("Wiersz CSV ma więcej pól niż nagłówek. Sprawdź separator i cudzysłowy.");
      }
      checkTableSize(rows.length + 2, headers.length);
      rows.push(data.concat(Array(headers.length - data.length).fill("")));
    },
  });
  if (!headers) throw new InputError("CSV jest pusty. Wybierz plik z wierszem nagłówków.");
  return { headers, rows };
}

export function openWorkbook(bytes) {
  checkSize(bytes);
  let expandedSize = 0;
  const entries = new Set();
  try {
    const archive = unzipSync(bytes, {
      filter(entry) {
        if (entries.has(entry.name) || entry.name.includes("\\") ||
            entry.name.startsWith("/") || entry.name.split("/").includes("..")) {
          throw new InputError("Archiwum XLSX jest nieprawidłowe. Zapisz nową kopię skoroszytu.");
        }
        entries.add(entry.name);
        expandedSize += entry.originalSize;
        if (entries.size > MAX_ARCHIVE_ENTRIES || expandedSize > MAX_ARCHIVE_BYTES) {
          throw new InputError("XLSX jest za duży po rozpakowaniu. Zapisz pojedynczy arkusz w nowym pliku.");
        }
        if (entry.compression === 0 && entry.size !== entry.originalSize) {
          throw new InputError("Archiwum XLSX jest uszkodzone. Zapisz nową kopię skoroszytu.");
        }
        return true;
      },
    });
    if (!Object.hasOwn(archive, "[Content_Types].xml") || !Object.hasOwn(archive, "xl/workbook.xml")) {
      throw new InputError("Wybierz prawidłowy, niezaszyfrowany skoroszyt XLSX.");
    }

    // Pass the spreadsheet reader the bounded entries, packed without compression.
    const safeBytes = zipSync(archive, { level: 0 });
    const { SheetNames: names } = read(safeBytes, { bookSheets: true });
    if (!names.length) throw new InputError("Ten skoroszyt nie zawiera arkuszy.");
    return { bytes: safeBytes, names };
  } catch (error) {
    if (error instanceof InputError) throw error;
    throw new InputError("Nie można otworzyć XLSX. Wybierz prawidłowy, niezaszyfrowany skoroszyt.");
  }
}

export function readSheet(workbook, name) {
  if (!workbook.names.includes(name)) throw new InputError("Wybierz arkusz z listy.");
  let sheet;
  try {
    sheet = read(workbook.bytes, {
      sheets: name,
      cellFormula: false,
      cellHTML: false,
      cellDates: true,
    }).Sheets[name];
  } catch {
    throw new InputError("Nie można odczytać arkusza. Zapisz go w nowym skoroszycie.");
  }
  if (!sheet?.["!ref"]) throw new InputError("Wybrany arkusz jest pusty. Wybierz arkusz z nagłówkami.");
  const range = utils.decode_range(sheet["!ref"]);
  const rowCount = range.e.r - range.s.r + 1;
  const columnCount = range.e.c - range.s.c + 1;
  if (!Number.isSafeInteger(rowCount) || !Number.isSafeInteger(columnCount) || rowCount < 1 || columnCount < 1) {
    throw new InputError("Zakres komórek w arkuszu jest nieprawidłowy.");
  }
  checkTableSize(rowCount, columnCount);

  const rows = [];
  let textSize = 0;
  for (let rowIndex = range.s.r; rowIndex <= range.e.r; rowIndex += 1) {
    const row = [];
    for (let columnIndex = range.s.c; columnIndex <= range.e.c; columnIndex += 1) {
      const cell = sheet[utils.encode_cell({ r: rowIndex, c: columnIndex })];
      const value = cell?.t === "e" ? cell.w ?? "" : cell?.v ?? "";
      textSize += typeof value === "string" ? value.length : 0;
      if (textSize > MAX_TEXT) {
        throw new InputError("Arkusz zawiera za dużo tekstu. Podziel go na mniejsze arkusze.");
      }
      row.push(value);
    }
    rows.push(row);
  }
  if (rows.every((row) => row.every((cell) => cell === ""))) {
    throw new InputError("Wybrany arkusz jest pusty. Wybierz arkusz z nagłówkami.");
  }
  const [headers, ...data] = rows;
  return { headers: headers.map(cellText), rows: data };
}

function cellText(value) {
  return value instanceof Date ? value.toISOString() : String(value);
}

export function clean(table, { trim, empty, duplicates }) {
  const seen = new Set();
  const rows = [];
  let trimmed = 0;
  let removedEmpty = 0;
  let removedDuplicates = 0;
  for (const original of table.rows) {
    const row = trim ? original.map((cell) => typeof cell === "string" ? cell.trim() : cell) : original;
    if (empty && row.every((cell) => typeof cell === "string" && cell.trim() === "")) {
      removedEmpty += 1;
      continue;
    }
    if (duplicates) {
      const key = JSON.stringify(row.map((cell) => cell instanceof Date ? ["date", cellText(cell)] : cell));
      if (seen.has(key)) {
        removedDuplicates += 1;
        continue;
      }
      seen.add(key);
    }
    if (row.some((cell, index) => cell !== original[index])) trimmed += 1;
    rows.push(row);
  }
  return {
    table: { headers: table.headers, rows },
    stats: { before: table.rows.length, after: rows.length, trimmed, removedEmpty, removedDuplicates },
  };
}

function shorten(value) {
  const text = cellText(value);
  if (text.length <= PREVIEW_TEXT) return text;
  return text.slice(0, PREVIEW_TEXT - 1) + "…";
}

export function preview(table) {
  return {
    headers: table.headers.slice(0, PREVIEW_COLUMNS).map(shorten),
    rows: table.rows.slice(0, PREVIEW_ROWS).map((row) => row.slice(0, PREVIEW_COLUMNS).map(shorten)),
    rowCount: table.rows.length,
    columnCount: table.headers.length,
  };
}

function escapeCsv(cell) {
  if (typeof cell !== "string") return cellText(cell);
  for (const character of cell) {
    if ("\t\r\n".includes(character)) return "'" + cell;
    if (/[\s\p{Cc}\p{Cf}]/u.test(character)) continue;
    if ("=+-@".includes(character.normalize("NFKC"))) return "'" + cell;
    break;
  }
  return cell;
}

export function exportCsv(table) {
  const values = [table.headers, ...table.rows].map((row) => row.map(escapeCsv));
  return new TextEncoder().encode("\uFEFF" + Papa.unparse(values, { quotes: true }));
}

export function exportWorkbook(table) {
  if ([table.headers, ...table.rows].some((row) =>
    row.some((value) => typeof value === "string" && value.length > 32_767))) {
    throw new InputError("Tekst w jednej z komórek przekracza limit Excela. Pobierz pełny wynik jako CSV.");
  }
  const sheet = utils.aoa_to_sheet([table.headers, ...table.rows]);
  const workbook = utils.book_new();
  utils.book_append_sheet(workbook, sheet, "Wynik");
  return new Uint8Array(write(workbook, { bookType: "xlsx", type: "array", compression: true }));
}
