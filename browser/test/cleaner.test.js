import assert from "node:assert/strict";
import { test } from "node:test";
import { read } from "xlsx";
import { clean, exportCsv, exportWorkbook, InputError, MAX_BYTES, openWorkbook, readCsv, readSheet } from "../src/cleaner.js";

const encode = (text) => new TextEncoder().encode(text);
const rules = { trim: true, empty: true, duplicates: true };

test("cleans a copy and counts changed output rows separately from removals", () => {
  const original = readCsv(encode('Miasto;Kod\n" Łódź ";0007\nŁódź;0007\n;\nGdańsk;0012\n'));
  const saved = structuredClone(original);
  const { table, stats } = clean(original, rules);
  assert.deepEqual(original, saved);
  assert.deepEqual(table.rows, [["Łódź", "0007"], ["Gdańsk", "0012"]]);
  assert.deepEqual(stats, { before: 4, after: 2, trimmed: 1, removedEmpty: 1, removedDuplicates: 1 });
});

test("supports UTF-8 BOM, Windows-1250, quoted newlines, and blank final data rows", () => {
  const cp1250 = Uint8Array.from([...encode("Miasto;Kod\n"), 0xa3, 0xf3, 0x64, 0x9f, ...encode(";0007")]);
  assert.deepEqual(readCsv(cp1250).rows, [["Łódź", "0007"]]);
  const quoted = readCsv(encode('\uFEFFNote,Code\r\n"Line 1\r\nLine 2",007\r\n\r\n'));
  assert.deepEqual(quoted.rows, [["Line 1\r\nLine 2", "007"], ["", ""]]);
});

test("guards unsupported, malformed, and oversized input", () => {
  for (const action of [
    () => readCsv(new Uint8Array(MAX_BYTES + 1)),
    () => readCsv(encode('Name,Code\n"unfinished,007')),
    () => readCsv(encode("A\nA,01")),
    () => openWorkbook(encode("not a workbook")),
  ]) {
    assert.throws(action, InputError);
  }
});

test("reads and writes typed XLSX values without changing source bytes", () => {
  const data = { headers: ["Miasto", "Kod", "Liczba", "Status"], rows: [["Żórawina", "0007", -7, false], ["", "", "", ""]] };
  const bytes = exportWorkbook(data);
  const saved = bytes.slice();
  const workbook = openWorkbook(bytes);
  const restored = readSheet(workbook, workbook.names[0]);
  assert.deepEqual(restored.rows, data.rows);
  assert.deepEqual(bytes, saved);
});

test("exports formula-like text safely in headers and cells", () => {
  const table = { headers: ["=Nagłówek", "Uwagi", "Liczba"], rows: [["＝1+1", " \t=2+2", -7]] };
  const csv = readCsv(exportCsv(table));
  assert.deepEqual(csv.headers, ["'=Nagłówek", "Uwagi", "Liczba"]);
  assert.deepEqual(csv.rows, [["'＝1+1", "' \t=2+2", "-7"]]);
  const workbook = read(exportWorkbook(table));
  const sheet = workbook.Sheets[workbook.SheetNames[0]];
  assert.equal(sheet.A1.v, "=Nagłówek");
  assert.equal(sheet.A1.t, "s");
  assert.equal(sheet.B2.t, "s");
  assert.equal(sheet.B2.f, undefined);
});

test("each option can be disabled and integer values differ from text in XLSX rows", () => {
  const data = { headers: ["value"], rows: [[" 7 "], ["7"], [7], [""]] };
  assert.deepEqual(clean(data, { trim: false, empty: false, duplicates: false }).table, data);
  assert.deepEqual(clean(data, rules).table.rows, [["7"], [7]]);
});
