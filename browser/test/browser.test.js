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
  await page.getByRole("button", { name: "Wybierz plik" }).waitFor();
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
  utils.book_append_sheet(workbook, utils.aoa_to_sheet([["Name"], ["Sample"]]), "Start");
  utils.book_append_sheet(workbook, utils.aoa_to_sheet([
    ["Miasto", "Kod", "Liczba"], [" Łódź ", "0007", 7], ["Łódź", "0007", 7], ["", "", ""], ["Gdańsk", "0012", -3],
  ]), "Dane testowe");
  const xlsx = Buffer.from(write(workbook, { type: "buffer", bookType: "xlsx" }));
  const originalBytes = Buffer.from(xlsx);
  await fileInput(page).setInputFiles({ name: stem + ".xlsx", mimeType: excelMime, buffer: xlsx });
  await waitForText(page.locator("#row-total"), "1 → 1");
  await page.locator("#sheet").selectOption("Dane testowe");
  await waitForText(page.locator("#row-total"), "4 → 2");
  const output = await download(page, "XLSX");
  assert.equal(output.name, stem + "_oczyszczone.xlsx");
  const restored = openWorkbook(output.bytes);
  assert.deepEqual(readSheet(restored, restored.names[0]).rows, [["Łódź", "0007", 7], ["Gdańsk", "0012", -3]]);
  assert.deepEqual(xlsx, originalBytes);
}

test("online CSV and XLSX send no requests and use no browser storage during processing", async (t) => {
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
  if (process.env.DATACLEANER_SCREENSHOT) {
    await page.screenshot({ path: process.env.DATACLEANER_SCREENSHOT, fullPage: true, animations: "disabled" });
  }
  await roundtripExcel(page, "syntetyczne_miasta");
  assert.deepEqual(requests, []);
  const storage = await page.evaluate(async () => [
    localStorage.length, sessionStorage.length, (await indexedDB.databases()).length, (await caches.keys()).length,
  ]);
  assert.deepEqual(storage, [0, 0, 0, 0]);
});

test("mobile CSV and XLSX both work end to end offline after initial load", async (t) => {
  const { page, context, requests } = await openPage(t, { width: 375, height: 812 });
  await context.setOffline(true);
  await fileInput(page).setInputFiles({ name: "offline.csv", mimeType: "text/csv", buffer: csv });
  await waitForText(page.locator("#row-total"), "4 → 2");
  assert.deepEqual(readCsv((await download(page, "CSV")).bytes).rows, expected);
  await roundtripExcel(page, "offline");
  assert.deepEqual(requests, []);
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), true);
});

test("browser reports oversize and malformed files and can load a valid sample afterwards", async (t) => {
  const { page, requests } = await openPage(t, { width: 320, height: 740 });
  await fileInput(page).setInputFiles({ name: "large.csv", mimeType: "text/csv", buffer: Buffer.alloc(MAX_BYTES + 1) });
  await waitForText(page.getByRole("alert").first(), "przekracza 5 MB");
  await fileInput(page).setInputFiles({
    name: "broken.xlsx", mimeType: excelMime, buffer: Buffer.from("a broken spreadsheet"),
  });
  await waitForText(page.getByRole("alert").first(), "Nie można otworzyć XLSX");
  await page.getByRole("button", { name: "Użyj przykładu" }).click();
  await waitForText(page.locator("#row-total"), "6 → 4");
  assert.deepEqual(requests, []);
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), true);
});
