import sampleCsv from "../../examples/beats.csv";
import { claimFreeUse, freeUseSpent } from "./free-use.js";

const byId = (id) => document.getElementById(id);
const elements = Object.fromEntries([
  "choose", "sample", "file", "drop-zone", "source-settings", "file-name", "sheet-field", "sheet", "clear",
  "status", "error", "results", "rules", "trim", "empty", "duplicates", "row-total", "change-total",
  "removed-total", "removals", "trim-total", "view-cleaned", "view-original", "preview-size",
  "table-head", "table-body", "download-csv", "download-xlsx", "export-error", "access-status", "license-link",
].map((id) => [id, byId(id)]));

const workerUrl = URL.createObjectURL(new Blob([DATACLEANER_WORKER], { type: "text/javascript" }));
let worker = new Worker(workerUrl);
let current = null;
let display = "cleaned";
let busy = false;
let nextJob = 0;
let freeAccess = DATACLEANER_LICENSED ? "available" : "checking";
const number = new Intl.NumberFormat("pl-PL");
const plural = new Intl.PluralRules("pl-PL");
const inputLimit = 5 * 1024 ** 2;
const limitMessage = "Darmowe użycie zostało wykorzystane. Kolejny plik wymaga aktywnej licencji.";
const storageMessage = "Darmowe użycie wymaga włączonej pamięci witryny w przeglądarce.";

function count(value, { one, few, many }) {
  const form = { one, few, many }[plural.select(value)] ?? many;
  return number.format(value) + " " + form;
}

function resetWorker() {
  worker.terminate();
  worker = new Worker(workerUrl);
}

function updateBusy(value) {
  busy = value;
  elements.choose.disabled = busy || freeAccess !== "available";
  for (const id of ["sample", "sheet", "clear", "rules", "download-csv", "download-xlsx"]) {
    elements[id].disabled = busy;
  }
}

function updateFreeAccess(state) {
  freeAccess = state;
  elements["access-status"].textContent = state === "used" ? limitMessage :
    state === "unavailable" ? storageMessage : "";
  elements["license-link"].hidden = state !== "used";
  updateBusy(busy);
}

async function refreshFreeAccess() {
  try {
    updateFreeAccess(await freeUseSpent() ? "used" : "available");
  } catch {
    updateFreeAccess("unavailable");
  }
  return freeAccess;
}

async function authorizeFile() {
  if (!DATACLEANER_LICENSED) {
    const access = await refreshFreeAccess();
    if (access !== "available") throw new Error(access === "used" ? limitMessage : storageMessage);
    return;
  }

  elements.status.textContent = "Sprawdzanie licencji…";
  let response;
  try {
    response = await fetch("../api/cleaner/authorize", {
      credentials: "same-origin",
      cache: "no-store",
      signal: AbortSignal.timeout(10_000),
    });
  } catch {
    throw new Error("Połącz się z internetem, aby sprawdzić licencję przed otwarciem pliku.");
  }
  if (response.status === 401) throw new Error("Sesja wygasła. Zaloguj się ponownie w strefie klientów.");
  if (response.status === 403) throw new Error("Otwarcie kolejnego pliku wymaga aktywnej licencji.");
  if (response.status !== 204) throw new Error("Nie udało się sprawdzić licencji. Spróbuj ponownie.");
}

function exchange(action, fields, transfer = []) {
  const activeWorker = worker;
  const id = ++nextJob;
  const { trim, empty, duplicates } = elements;
  const options = { trim: trim.checked, empty: empty.checked, duplicates: duplicates.checked };
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      resetWorker();
      reject(new Error("Plik jest zbyt złożony lub uszkodzony. Spróbuj z mniejszym plikiem."));
    }, 20_000);
    activeWorker.onmessage = ({ data }) => {
      if (data.id !== id) return;
      clearTimeout(timer);
      resolve(data);
    };
    activeWorker.onerror = () => {
      clearTimeout(timer);
      resetWorker();
      reject(new Error("Nie można przetworzyć tego pliku. Zapisz nową kopię i spróbuj ponownie."));
    };
    activeWorker.postMessage({ id, action, options, ...fields }, transfer);
  });
}

function clearData() {
  resetWorker();
  current = null;
  display = "cleaned";
  elements.file.value = "";
  elements.results.hidden = true;
  elements["source-settings"].hidden = true;
  elements["sheet-field"].hidden = true;
  elements.sheet.replaceChildren();
  elements["table-head"].replaceChildren();
  elements["table-body"].replaceChildren();
  elements["file-name"].textContent = "";
  elements.status.textContent = "";
  elements.error.textContent = "";
  elements["export-error"].textContent = "";
}

function renderTable(view) {
  const makeRow = (values, tag) => {
    const row = document.createElement("tr");
    values.forEach((value, index) => {
      const cell = document.createElement(tag);
      if (tag === "th") {
        cell.scope = "col";
        cell.textContent = value || ("Kolumna " + (index + 1));
      } else {
        cell.textContent = value;
      }
      row.append(cell);
    });
    return row;
  };
  elements["table-head"].replaceChildren(makeRow(view.headers, "th"));
  elements["table-body"].replaceChildren(...view.rows.map((row) => makeRow(row, "td")));
  const visible = view.rowCount !== view.rows.length || view.columnCount !== view.headers.length;
  elements["preview-size"].textContent =
    count(view.rowCount, { one: "wiersz", few: "wiersze", many: "wierszy" }) + " · " +
    count(view.columnCount, { one: "kolumna", few: "kolumny", many: "kolumn" }) +
    (visible ? " · podgląd pierwszych " + view.rows.length + " wierszy i " + view.headers.length + " kolumn" : "");
  for (const name of ["cleaned", "original"]) {
    elements["view-" + name].setAttribute("aria-pressed", String(display === name));
  }
}

function showResult(result) {
  const selectedSheet = elements.sheet.value;
  if (result.sheets.length && elements.sheet.options.length === 0) {
    elements.sheet.replaceChildren(...result.sheets.map((sheet) => new Option(sheet, sheet)));
    if (result.sheets.includes(selectedSheet)) elements.sheet.value = selectedSheet;
  }
  elements["sheet-field"].hidden = result.sheets.length === 0;
  if (result.error) {
    current.view = null;
    elements.results.hidden = true;
    elements.error.textContent = result.error;
    return;
  }
  current.view = result;
  const { before, after, trimmed, removedEmpty, removedDuplicates } = result.stats;
  const removed = removedEmpty + removedDuplicates;
  elements["row-total"].textContent = number.format(before) + " → " + number.format(after);
  elements["change-total"].textContent = number.format(trimmed + removed);
  elements["trim-total"].textContent = number.format(trimmed);
  elements["removed-total"].textContent = number.format(removed);
  elements.removals.textContent = count(removedEmpty, { one: "pusty", few: "puste", many: "pustych" }) + " · " +
    count(removedDuplicates, { one: "duplikat", few: "duplikaty", many: "duplikatów" });
  renderTable(result[display]);
  elements.results.hidden = false;
}

async function update(action, fields, data) {
  updateBusy(true);
  elements.status.textContent = "Przetwarzanie w przeglądarce…";
  elements.error.textContent = "";
  elements["export-error"].textContent = "";
  try {
    const transfer = data ? [data] : [];
    const result = await exchange(action, fields, transfer);
    if (!result.error && current.claimPending) {
      let claimed;
      try {
        claimed = await claimFreeUse();
      } catch {
        updateFreeAccess("unavailable");
        throw new Error(storageMessage);
      }
      updateFreeAccess("used");
      if (!claimed) throw new Error(limitMessage);
      current.claimPending = false;
    }
    showResult(result);
  } catch (error) {
    clearData();
    elements.error.textContent = error.message;
  } finally {
    elements.status.textContent = "";
    updateBusy(false);
  }
}

async function openFile(file, sample = false) {
  if (busy || !file) return;
  elements.error.textContent = "";
  const format = file.name.split(".").pop().toLowerCase();
  if (!["csv", "xlsx"].includes(format)) {
    elements.error.textContent = "Wybierz plik CSV lub XLSX.";
    return;
  }
  if (file.size > inputLimit) {
    elements.error.textContent = "Plik przekracza 5 MB. Podziel go na mniejsze pliki.";
    return;
  }
  updateBusy(true);
  try {
    if (!sample) await authorizeFile();
  } catch (error) {
    elements.error.textContent = error.message;
    elements.status.textContent = "";
    updateBusy(false);
    return;
  }
  clearData();
  current = { name: file.name, view: null, claimPending: !sample && !DATACLEANER_LICENSED };
  elements["file-name"].textContent = file.name;
  elements["source-settings"].hidden = false;
  let bytes;
  try {
    bytes = await file.arrayBuffer();
  } catch {
    updateBusy(false);
    elements.error.textContent = "Przeglądarka nie mogła odczytać pliku. Wybierz go ponownie.";
    return;
  }
  await update("open", { bytes, format }, bytes);
  return Boolean(current?.view);
}

async function download(format) {
  if (busy || !current?.view) return;
  updateBusy(true);
  elements["export-error"].textContent = "";
  try {
    const response = await exchange("export", { format });
    if (response.error) {
      elements["export-error"].textContent = response.error;
      return;
    }
    const type = format === "csv" ? "text/csv;charset=utf-8" :
      "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";
    const url = URL.createObjectURL(new Blob([response.bytes], { type }));
    const stem = current.name.replace(/\.[^.]+$/u, "").replace(/[^\p{L}\p{N}_. -]/gu, "_").slice(0, 80).trim();
    const link = document.createElement("a");
    link.href = url;
    link.download = (stem || "dane") + "_oczyszczone." + format;
    document.body.append(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  } catch (error) {
    clearData();
    elements.error.textContent = error.message;
  } finally {
    updateBusy(false);
  }
}

elements.choose.addEventListener("click", () => elements.file.click());
elements.file.addEventListener("change", () => {
  const file = elements.file.files[0];
  elements.file.value = "";
  openFile(file);
});
elements.sample.addEventListener("click", () => openFile(
  new File([sampleCsv], "katalog_demo.csv", { type: "text/csv" }), true,
));
elements.clear.addEventListener("click", clearData);
elements.sheet.addEventListener("change", () => update("sheet", { sheet: elements.sheet.value }));
elements.rules.addEventListener("change", () => update("clean"));
for (const name of ["cleaned", "original"]) {
  elements["view-" + name].addEventListener("click", () => {
    if (!current?.view) return;
    display = name;
    renderTable(current.view[display]);
  });
}
for (const format of ["csv", "xlsx"]) {
  elements["download-" + format].addEventListener("click", () => download(format));
}
const zone = elements["drop-zone"];
zone.addEventListener("dragover", (event) => {
  event.preventDefault();
  if (!busy) zone.classList.add("dragging");
});
zone.addEventListener("dragleave", (event) => {
  if (!zone.contains(event.relatedTarget)) zone.classList.remove("dragging");
});
zone.addEventListener("drop", (event) => {
  event.preventDefault();
  zone.classList.remove("dragging");
  if (busy) return;
  if (event.dataTransfer.files.length !== 1) {
    elements.error.textContent = "Wybierz jeden plik CSV lub XLSX.";
    return;
  }
  openFile(event.dataTransfer.files[0]);
});

if (!DATACLEANER_LICENSED) {
  updateBusy(false);
  refreshFreeAccess();
  window.addEventListener("focus", () => {
    if (!busy) refreshFreeAccess();
  });
}

if (location.hash === "#invoice-transfer" && window.opener) {
  const sender = window.opener;
  const senderOrigin = DATACLEANER_LICENSED ? location.origin :
    "https://datacleaner-clients.hiksmoij-datacleaner.workers.dev";
  const nonce = crypto.randomUUID();
  const receive = async (event) => {
    if (event.source !== sender || event.origin !== senderOrigin) return;
    const { type, nonce: messageNonce, bytes } = event.data ?? {};
    if (type !== "datacleaner:workbook" || messageNonce !== nonce) return;
    window.removeEventListener("message", receive);
    history.replaceState(null, "", location.pathname + location.search);
    const accepted = bytes instanceof ArrayBuffer && bytes.byteLength > 0 && bytes.byteLength <= inputLimit &&
      await openFile(new File([bytes], "invoices.xlsx", {
        type: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
      }));
    sender.postMessage({ type: "datacleaner:received", nonce, accepted: Boolean(accepted) }, senderOrigin);
    window.opener = null;
  };
  window.addEventListener("message", receive);
  sender.postMessage({ type: "datacleaner:ready", nonce }, senderOrigin);
  setTimeout(() => window.removeEventListener("message", receive), 20_000);
}
