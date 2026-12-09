import assert from "node:assert/strict";
import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { after, before, test } from "node:test";
import { chromium } from "playwright";
import { utils, write } from "xlsx";
import { MAX_BYTES, openWorkbook, readCsv, readSheet } from "../src/cleaner.js";

let server;
let browser;
let url = process.env.DATACLEANER_URL;

const waitForText = (locator, text) => locator.filter({ hasText: text }).waitFor();
const fileInput = (page) => page.locator("#file");
const csv = Buffer.from("Miasto;Kod\n Łódź ;0007\nŁódź;0007\n;\nGdańsk;0012\n", "utf8");
const expected = [["Łódź", "0007"], ["Gdańsk", "0012"]];
const excelMime = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";
const limitMessage = "Darmowe użycie zostało wykorzystane.";

before(async () => {
  if (!url) {
    const assets = new Map([
      ["/", ["index.html", "text/html;charset=utf-8"]],
      ["/app.js", ["app.js", "text/javascript"]],
      ["/styles.css", ["styles.css", "text/css"]],
    ]);
    server = createServer(async (request, response) => {
      const asset = assets.get(request.url);
      if (!asset) {
        response.writeHead(404).end();
        return;
      }
      const [name, type] = asset;
      try {
        response.writeHead(200, { "Content-Type": type }).end(await readFile(new URL("../dist/" + name, import.meta.url)));
      } catch {
        response.end();
      }
    });
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    url = "http://127.0.0.1:" + server.address().port + "/";
  }
  browser = await chromium.launch({ executablePath: process.env.PLAYWRIGHT_EDGE_PATH || undefined });
});

after(async () => {
  await browser?.close();
  await new Promise((resolve) => server ? server.close(resolve) : resolve());
});

async function openPage(t, viewport) {
  const context = await browser.newContext({ viewport, acceptDownloads: true });
  t.after(() => context.close());
  const requests = [];
  context.on("request", (request) => {
    if (/^https?:/u.test(request.url())) requests.push(request.url());
  });
  const page = await context.newPage();
  const response = await page.goto(url, { waitUntil: "networkidle" });
  assert.ok(response.ok());
  if (process.env.DATACLEANER_URL) assert.equal(new URL(page.url()).protocol, "https:");
  assert.equal(new URL(page.url()).origin, new URL(url).origin);
  assert.ok(requests.every((request) => new URL(request).origin === new URL(url).origin));
  await page.locator("#choose:enabled").waitFor();
  requests.length = 0;
  return { context, page, requests };
}

async function download(page, format) {
  const [event] = await Promise.all([
    page.waitForEvent("download"),
    page.getByRole("button", { name: "Pobierz " + format }).click(),
  ]);
  return { name: event.suggestedFilename(), bytes: await readFile(await event.path()) };
}

async function roundtripExcel(page, stem) {
  const workbook = utils.book_new();
  utils.book_append_sheet(workbook, utils.aoa_to_sheet([]), "Pusty arkusz");
  utils.book_append_sheet(workbook, utils.aoa_to_sheet([
    ["Miasto", "Kod", "Liczba"], [" Łódź ", "0007", 7], ["Łódź", "0007", 7], ["", "", ""], ["Gdańsk", "0012", -3],
  ]), "Dane testowe");
  const xlsx = Buffer.from(write(workbook, { type: "buffer", bookType: "xlsx" }));
  const originalBytes = Buffer.from(xlsx);
  await fileInput(page).setInputFiles({ name: stem + ".xlsx", mimeType: excelMime, buffer: xlsx });
  await waitForText(page.locator("#error"), "Wybrany arkusz jest pusty");
  await page.locator("#sheet").selectOption("Dane testowe");
  await waitForText(page.locator("#row-total"), "4 → 2");
  const output = await download(page, "XLSX");
  assert.equal(output.name, stem + "_oczyszczone.xlsx");
  const restored = openWorkbook(output.bytes);
  assert.deepEqual(readSheet(restored, restored.names[0]).rows, [["Łódź", "0007", 7], ["Gdańsk", "0012", -3]]);
  assert.deepEqual(xlsx, originalBytes);
}

test("one free file permits both exports and stores only an anonymous use marker", async (t) => {
  const { page, requests } = await openPage(t, { width: 1440, height: 1100 });
  await fileInput(page).setInputFiles({ name: "syntetyczne_miasta.csv", mimeType: "text/csv", buffer: csv });
  await waitForText(page.locator("#row-total"), "4 → 2");
  assert.equal(await page.locator("#change-total").textContent(), "3");
  assert.match(await page.locator("tbody").innerText(), /Łódź/u);
  await page.getByRole("button", { name: "Oryginał" }).click();
  assert.equal(await page.locator("tbody tr").count(), 4);
  await page.getByRole("button", { name: "Wynik" }).click();
  const output = await download(page, "CSV");
  assert.equal(output.name, "syntetyczne_miasta_oczyszczone.csv");
  assert.deepEqual(readCsv(output.bytes).rows, expected);
  const xlsx = openWorkbook((await download(page, "XLSX")).bytes);
  assert.deepEqual(readSheet(xlsx, xlsx.names[0]).rows, expected);
  if (process.env.DATACLEANER_SCREENSHOT) {
    await page.screenshot({ path: process.env.DATACLEANER_SCREENSHOT, fullPage: true, animations: "disabled" });
  }
  assert.deepEqual(requests, []);
  const storage = await page.evaluate(async () => {
    const databases = (await indexedDB.databases()).map((entry) => entry.name);
    const database = await new Promise((resolve, reject) => {
      const request = indexedDB.open("datacleaner-free-use");
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    const stores = Array.from(database.objectStoreNames);
    const records = await new Promise((resolve, reject) => {
      const store = database.transaction("allowance").objectStore("allowance");
      const request = store.openCursor();
      const entries = [];
      request.onsuccess = () => {
        const cursor = request.result;
        if (!cursor) return resolve(entries);
        entries.push([cursor.key, cursor.value]);
        cursor.continue();
      };
      request.onerror = () => reject(request.error);
    });
    database.close();
    return [localStorage.length, sessionStorage.length, (await caches.keys()).length, databases, stores, records];
  });
  assert.deepEqual(storage, [0, 0, 0, ["datacleaner-free-use"], ["allowance"], [["used", true]]]);
});

test("mobile CSV and XLSX both work offline in profiles with a free use left", async (t) => {
  const { page, context, requests } = await openPage(t, { width: 375, height: 812 });
  await context.setOffline(true);
  await fileInput(page).setInputFiles({ name: "offline.csv", mimeType: "text/csv", buffer: csv });
  await waitForText(page.locator("#row-total"), "4 → 2");
  assert.deepEqual(readCsv((await download(page, "CSV")).bytes).rows, expected);
  assert.deepEqual(requests, []);
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), true);

  const excel = await openPage(t, { width: 375, height: 812 });
  await excel.context.setOffline(true);
  await roundtripExcel(excel.page, "offline");
  assert.deepEqual(excel.requests, []);
});

test("oversize files, malformed files, and the sample leave the free use available", async (t) => {
  const { page, requests } = await openPage(t, { width: 320, height: 740 });
  await fileInput(page).setInputFiles({ name: "large.csv", mimeType: "text/csv", buffer: Buffer.alloc(MAX_BYTES + 1) });
  await waitForText(page.getByRole("alert").first(), "przekracza 5 MB");
  await fileInput(page).setInputFiles({
    name: "broken.xlsx", mimeType: excelMime, buffer: Buffer.from("a broken spreadsheet"),
  });
  await waitForText(page.getByRole("alert").first(), "Nie można otworzyć XLSX");
  await page.getByRole("button", { name: "Użyj przykładu" }).click();
  await waitForText(page.locator("#row-total"), "6 → 4");
  await page.locator("#choose:enabled").waitFor();
  await fileInput(page).setInputFiles({ name: "pierwszy.csv", mimeType: "text/csv", buffer: csv });
  await waitForText(page.locator("#row-total"), "4 → 2");
  assert.deepEqual(requests, []);
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), true);
});

test("two tabs share one free use and refreshing does not reset it", async (t) => {
  const { page, context, requests } = await openPage(t, { width: 1280, height: 800 });
  const other = await context.newPage();
  await other.goto(url, { waitUntil: "networkidle" });
  await other.locator("#choose:enabled").waitFor();
  requests.length = 0;
  await Promise.all([page, other].map((tab, index) => fileInput(tab).setInputFiles({
    name: "tab-" + index + ".csv", mimeType: "text/csv", buffer: csv,
  })));
  const accepted = await Promise.all([page, other].map(async (tab) => {
    await tab.waitForFunction(() => !document.getElementById("results").hidden ||
      document.getElementById("error").textContent.includes("Darmowe użycie"));
    return await tab.locator("#results").isVisible();
  }));
  assert.equal(accepted.filter(Boolean).length, 1);
  await fileInput(page).setInputFiles({ name: "drugi.csv", mimeType: "text/csv", buffer: csv });
  await waitForText(page.locator("#error"), limitMessage);
  assert.deepEqual(requests, []);

  await page.reload();
  await waitForText(page.locator("#access-status"), limitMessage);
  assert.equal(await page.locator("#choose").isDisabled(), true);
  assert.equal(await page.locator("#license-link").isVisible(), true);
});
