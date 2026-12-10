import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { mkdtemp, readFile, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { after, before, test } from "node:test";
import { chromium } from "../../browser/node_modules/playwright/index.mjs";

const cwd = resolve(import.meta.dirname, "..");
const wrangler = join(cwd, "node_modules", "wrangler", "bin", "wrangler.js");
const environment = { ...process.env, CI: "true", WRANGLER_SEND_METRICS: "false" };
const admin = { login: "test-" + randomBytes(6).toString("hex"), code: randomBytes(32).toString("base64url") };
const clientLogin = "test-" + randomBytes(6).toString("hex");
let temporaryRoot;
let state;
let processHandle;
let browser;
let portalUrl;

function wranglerLocal(args) {
  execFileSync(process.execPath, [wrangler, ...args, "--local", "--persist-to", state], {
    cwd, env: environment, stdio: "pipe", timeout: 25_000,
  });
}

before(async () => {
  temporaryRoot = await realpath(tmpdir());
  state = await mkdtemp(join(temporaryRoot, "datacleaner-portal-test-"));
  wranglerLocal(["d1", "migrations", "apply", "DB"]);
  const hash = createHash("sha256").update(admin.code).digest("hex");
  wranglerLocal(["d1", "execute", "DB", "--command",
    "INSERT INTO accounts (id, login, code_hash, role) VALUES ('" +
    randomUUID() + "', '" + admin.login + "', '" + hash + "', 'admin')",
  ]);
  processHandle = spawn(process.execPath, [wrangler, "dev", "--local", "--port", "0", "--ip", "127.0.0.1", "--persist-to", state], {
    cwd, env: environment, stdio: ["ignore", "pipe", "pipe"], windowsHide: true,
  });
  portalUrl = await new Promise((resolveUrl, reject) => {
    let output = "";
    const timer = setTimeout(() => reject(new Error("Local portal did not start. " + output.slice(-1200))), 25_000);
    const onData = (chunk) => {
      output += chunk;
      const location = output.match(/Ready on (http:\/\/127\.0\.0\.1:\d+)/u);
      if (location) {
        clearTimeout(timer);
        resolveUrl(location[1]);
      }
    };
    processHandle.stdout.on("data", onData);
    processHandle.stderr.on("data", onData);
    processHandle.once("exit", () => {
      clearTimeout(timer);
      reject(new Error("Local portal exited. " + output.slice(-1200)));
    });
  });
  browser = await chromium.launch({ executablePath: process.env.PLAYWRIGHT_EDGE_PATH || undefined });
});

after(async () => {
  await browser?.close();
  if (processHandle?.exitCode === null) {
    await new Promise((resolveExit) => {
      const timer = setTimeout(resolveExit, 1800);
      processHandle.once("exit", () => {
        clearTimeout(timer);
        resolveExit();
      });
      processHandle.kill();
    });
    processHandle.stdout.destroy();
    processHandle.stderr.destroy();
  }
  if (state) {
    const path = await realpath(state);
    assert.equal(dirname(path), temporaryRoot);
    assert.ok(basename(path).startsWith("datacleaner-portal-test-"));
    await rm(path, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
});

async function signIn(page, username, code) {
  await page.goto(portalUrl);
  await page.getByLabel("Identyfikator", { exact: true }).fill(username);
  await page.getByLabel("Kod dostępu", { exact: true }).fill(code);
  await page.getByRole("button", { name: "Zaloguj", exact: true }).click();
  await page.locator("#signed-in").waitFor();
}

test("active clients can clean multiple files and revocation blocks the next file", async (t) => {
  const administrator = await browser.newContext();
  const customer = await browser.newContext({ acceptDownloads: true });
  t.after(() => Promise.all([administrator.close(), customer.close()]));

  const publicGuest = await browser.newContext();
  t.after(() => publicGuest.close());
  const api = (path) => portalUrl + "/api/" + path;
  assert.equal((await publicGuest.request.get(api("license/download"))).status(), 401);
  assert.equal((await publicGuest.request.get(api("ready"))).status(), 200);
  assert.equal((await publicGuest.request.get(portalUrl + "/cleaner/", { maxRedirects: 0 })).status(), 303);
  assert.equal((await publicGuest.request.get(portalUrl + "/cleaner/app.js")).status(), 401);

  const adminPage = await administrator.newPage();
  await signIn(adminPage, admin.login, admin.code);
  const origin = { Origin: portalUrl };
  assert.equal((await administrator.request.get(api("cleaner/authorize"))).status(), 403);
  await adminPage.locator("#client-login").fill(clientLogin);
  await adminPage.getByRole("button", { name: "Utwórz konto" }).click();
  await adminPage.locator("#one-time-code").waitFor();
  const code = await adminPage.locator("#one-time-code").textContent();
  assert.equal(code.length, 43);
  await adminPage.locator("#account-select").locator("option").filter({ hasText: clientLogin }).waitFor({ state: "attached" });
  const accountId = await adminPage.locator("#account-select").inputValue();

  const customerPage = await customer.newPage();
  await signIn(customerPage, clientLogin, code);
  assert.equal((await customer.request.get(api("admin/accounts"))).status(), 403);
  assert.equal((await customer.request.get(api("license/download"))).status(), 403);
  assert.equal((await customer.request.get(api("cleaner/authorize"))).status(), 403);
  assert.equal((await customer.request.get(api("invoice/authorize"))).status(), 403);

  const expiry = new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString().slice(0, 16);
  await adminPage.locator("#expiry").fill(expiry);
  await adminPage.getByRole("button", { name: "Zapisz licencję" }).click();
  await adminPage.getByRole("status").filter({ hasText: "Zapisano licencję." }).waitFor();
  await customerPage.reload();
  await customerPage.locator("#license-state").filter({ hasText: "Aktywna" }).waitFor();
  assert.deepEqual(await (await customer.request.get(api("invoice/authorize"))).json(), { dataCleaner: true });
  const [file] = await Promise.all([
    customerPage.waitForEvent("download"),
    customerPage.getByRole("button", { name: "Pobierz potwierdzenie licencji" }).click(),
  ]);
  assert.match(await readFile(await file.path(), "utf8"), /Potwierdzenie licencji DataCleaner/u);

  const cleaner = await customer.newPage();
  const cleanerErrors = [];
  cleaner.on("pageerror", (error) => cleanerErrors.push(error.message));
  cleaner.on("console", (message) => {
    if (message.type() === "error") cleanerErrors.push(message.text());
  });
  const toolLink = customerPage.getByRole("link", { name: "Otwórz narzędzie z licencją" });
  await toolLink.waitFor();
  await cleaner.goto(new URL(await toolLink.getAttribute("href"), portalUrl).href, { waitUntil: "networkidle" });
  await cleaner.getByRole("heading", { name: "Dostęp z licencją" }).waitFor();
  const traffic = [];
  cleaner.on("request", (request) => {
    if (/^https?:/u.test(request.url())) traffic.push([request.url(), request.method(), request.postData()]);
  });
  for (const value of ["Łódź", "Gdańsk"]) {
    const request = cleaner.waitForResponse((response) =>
      response.url() === api("cleaner/authorize"), { timeout: 5000 }).catch(() => null);
    await cleaner.locator("#file").setInputFiles({
      name: value + ".csv", mimeType: "text/csv", buffer: Buffer.from("Miasto\n " + value + " \n"),
    });
    const grant = await request;
    assert.ok(grant, cleanerErrors.join("\n") || "The licensed cleaner did not request authorization.");
    assert.equal(grant.status(), 204, "The server rejected the licensed import.");
    await cleaner.locator("#table-body").filter({ hasText: value }).waitFor();
  }
  await customer.setOffline(true);
  const [cleaned] = await Promise.all([
    cleaner.waitForEvent("download"),
    cleaner.getByRole("button", { name: "Pobierz CSV" }).click(),
  ]);
  assert.match(await readFile(await cleaned.path(), "utf8"), /Gdańsk/u);
  await customer.setOffline(false);
  assert.deepEqual(traffic, [
    [api("cleaner/authorize"), "GET", null],
    [api("cleaner/authorize"), "GET", null],
  ]);

  await adminPage.getByRole("button", { name: "Cofnij licencję" }).click();
  await adminPage.getByRole("status").filter({ hasText: "Cofnięto licencję." }).waitFor();
  const denied = await customer.request.get(api("license/download"));
  assert.equal(denied.status(), 403);
  assert.equal(denied.headers()["cache-control"], "no-store");
  assert.equal((await customer.request.get(api("invoice/authorize"))).status(), 403);
  await customerPage.getByRole("button", { name: "Pobierz potwierdzenie licencji" }).click();
  await customerPage.locator("#license-state").filter({ hasText: "Cofnięta" }).waitFor();
  await customerPage.getByRole("alert").filter({ hasText: "aktywnej licencji" }).waitFor();
  await cleaner.locator("#file").setInputFiles({
    name: "po-cofnieciu.csv", mimeType: "text/csv", buffer: Buffer.from("Miasto\nKraków\n"),
  });
  await cleaner.locator("#error").filter({ hasText: "Otwarcie kolejnego pliku wymaga aktywnej licencji" }).waitFor();
  assert.doesNotMatch(await cleaner.locator("#table-body").innerText(), /Kraków/u);

  if (process.env.DATACLEANER_URL) {
    const publicPage = await customer.newPage();
    await publicPage.goto(process.env.DATACLEANER_URL);
    await publicPage.locator("#file").setInputFiles({
      name: "darmowy.csv", mimeType: "text/csv", buffer: Buffer.from("Miasto\nKraków\n"),
    });
    await publicPage.locator("#table-body").filter({ hasText: "Kraków" }).waitFor();
  }

  const expiresAt = Date.now() + 1500;
  const shortLicense = await administrator.request.put(api("admin/license"), {
    headers: origin, data: { accountId, expiresAt },
  });
  assert.equal(shortLicense.status(), 200);
  assert.equal((await customer.request.get(api("license/download"))).status(), 200);
  await new Promise((resolveWait) => setTimeout(resolveWait, Math.max(0, expiresAt - Date.now() + 30)));
  assert.equal((await customer.request.get(api("license/download"))).status(), 403);
  assert.equal((await customer.request.get(api("cleaner/authorize"))).status(), 403);

  await adminPage.getByRole("button", { name: "Zmień kod dostępu" }).click();
  await adminPage.getByRole("status").filter({ hasText: "Wydano nowy kod dostępu." }).waitFor();
  assert.equal((await customer.request.get(api("account"))).status(), 401);
});

test("shared recovery preserves product-specific, bundled and lifetime access with server-side enforcement", async (t) => {
  const customer = await browser.newContext();
  const administrator = await browser.newContext();
  t.after(() => Promise.all([administrator.close(), customer.close()]));
  const api = (path) => portalUrl + "/api/" + path;
  const headers = { Origin: portalUrl };
  const login = "fixture-" + randomBytes(6).toString("hex");
  assert.equal((await customer.request.get(portalUrl + "/invoice/workspace/", { maxRedirects: 0 })).status(), 303);
  assert.equal((await customer.request.get(portalUrl + "/invoice/workspace/app.js")).status(), 401);
  assert.equal((await customer.request.post(api("ecosystem/register"), { data: { login } })).status(), 403);
  const created = await customer.request.post(api("ecosystem/register"), { headers, data: { login } });
  assert.equal(created.status(), 201);
  const codes = await created.json();
  assert.equal(codes.accessCode.length, 43);
  assert.equal(codes.recoveryCode.length, 43);
  const sign = async (code) => customer.request.post(api("login"), { headers, data: { login, code } });
  assert.equal((await sign(codes.accessCode)).status(), 200);
  assert.equal((await customer.request.post(api("commerce/checkout"), { headers, data: { plan: "suite" } })).status(), 503);

  assert.equal((await administrator.request.post(api("login"), { headers, data: admin })).status(), 200);
  const { accounts } = await (await administrator.request.get(api("admin/accounts"))).json();
  const accountId = accounts.find((account) => account.login === login).id;
  const grant = (context, action, product) => context.request.fetch(api("admin/product-access"), {
    method: action, headers, data: { accountId, product, expiresAt: null },
  });
  assert.equal((await grant(customer, "PUT", "suite")).status(), 403);
  assert.equal((await grant(administrator, "PUT", "invoice-extractor")).status(), 200);
  assert.deepEqual(await (await customer.request.get(api("invoice/authorize"))).json(), { dataCleaner: false });
  assert.equal((await customer.request.get(api("cleaner/authorize"))).status(), 403);
  const state = await (await customer.request.get(api("products"))).json();
  assert.deepEqual(state.products["invoice-extractor"],
    { active: true, expiresAt: null, source: "manual", includedBy: "invoice-extractor" });
  if (await readFile(join(cwd, "public", "invoice", "workspace", "index.html")).catch(() => null)) {
    const workspace = await customer.newPage();
    const response = await workspace.goto(portalUrl + "/invoice/workspace/");
    assert.equal(response.status(), 200);
    assert.equal(response.headers()["cache-control"], "private, no-store");
    await workspace.locator("#choose:enabled").waitFor({ timeout: 5000 });
    await workspace.close();
  }
  assert.equal((await grant(administrator, "PUT", "suite")).status(), 200);
  assert.equal((await customer.request.get(api("cleaner/authorize"))).status(), 204);
  assert.equal((await grant(administrator, "DELETE", "suite")).status(), 200);
  assert.equal((await customer.request.get(api("cleaner/authorize"))).status(), 403);

  assert.equal((await customer.request.get(api("admin/customer?accountId=" + accountId))).status(), 403);
  assert.equal((await administrator.request.put(api("admin/customer-status"), {
    headers, data: { accountId, suspended: "false" },
  })).status(), 400);
  const adminPage = await administrator.newPage();
  await adminPage.goto(portalUrl);
  await adminPage.getByRole("heading", { name: "Panel administratora", exact: true }).waitFor();
  await adminPage.locator("#customer-query").fill(login);
  await adminPage.getByRole("button", { name: "Szukaj", exact: true }).click();
  await adminPage.locator("#customer-results").filter({ hasText: "Znaleziono 1" }).waitFor();
  await adminPage.locator("#customer-products").filter({ hasText: "Invoice Extractor · Aktywny" }).waitFor();
  adminPage.once("dialog", (dialog) => dialog.accept());
  await adminPage.getByRole("button", { name: "Zawieś konto", exact: true }).click();
  await adminPage.locator("#customer-account-state").filter({ hasText: "Konto zawieszone" }).waitFor();
  assert.equal((await customer.request.get(api("invoice/authorize"))).status(), 401);
  assert.equal((await sign(codes.accessCode)).status(), 401);
  await adminPage.getByRole("button", { name: "Przywróć konto", exact: true }).click();
  await adminPage.locator("#customer-account-state").filter({ hasText: "Konto aktywne" }).waitFor();
  await adminPage.getByText("Historia działań administratora", { exact: true }).click();
  await adminPage.locator("#customer-activity").filter({ hasText: "Przywrócono konto" }).waitFor();
  assert.equal((await customer.request.get(api("invoice/authorize"))).status(), 401);
  assert.equal((await sign(codes.accessCode)).status(), 200);
  assert.equal((await customer.request.get(api("invoice/authorize"))).status(), 200);

  const recovered = await customer.request.post(api("ecosystem/recover"), { headers, data: { login, code: codes.recoveryCode } });
  assert.equal(recovered.status(), 200);
  assert.equal((await customer.request.get(api("invoice/authorize"))).status(), 401);
  assert.equal((await sign(codes.accessCode)).status(), 401);
  assert.equal((await customer.request.post(api("ecosystem/recover"), { headers, data: { login, code: codes.recoveryCode } })).status(), 401);
  const { accessCode } = await recovered.json();
  assert.equal((await sign(accessCode)).status(), 200);
  assert.equal((await customer.request.get(api("invoice/authorize"))).status(), 200);
  assert.equal((await grant(administrator, "DELETE", "invoice-extractor")).status(), 200);
  assert.equal((await customer.request.get(api("invoice/authorize"))).status(), 403);
});
