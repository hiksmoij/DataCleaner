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

test("a customer session loses server access after revocation while the public tool remains available", async (t) => {
  const administrator = await browser.newContext();
  const customer = await browser.newContext({ acceptDownloads: true });
  t.after(() => Promise.all([administrator.close(), customer.close()]));

  const publicGuest = await browser.newContext();
  t.after(() => publicGuest.close());
  const api = (path) => portalUrl + "/api/" + path;
  assert.equal((await publicGuest.request.get(api("license/download"))).status(), 401);
  assert.equal((await publicGuest.request.get(api("ready"))).status(), 200);

  const adminPage = await administrator.newPage();
  await signIn(adminPage, admin.login, admin.code);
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

  const expiry = new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString().slice(0, 16);
  await adminPage.locator("#expiry").fill(expiry);
  await adminPage.getByRole("button", { name: "Zapisz licencję" }).click();
  await adminPage.getByRole("status").filter({ hasText: "Zapisano licencję." }).waitFor();
  await customerPage.reload();
  await customerPage.locator("#license-state").filter({ hasText: "Aktywna" }).waitFor();
  const [file] = await Promise.all([
    customerPage.waitForEvent("download"),
    customerPage.getByRole("button", { name: "Pobierz potwierdzenie licencji" }).click(),
  ]);
  assert.match(await readFile(await file.path(), "utf8"), /Potwierdzenie licencji DataCleaner/u);

  await adminPage.getByRole("button", { name: "Cofnij licencję" }).click();
  await adminPage.getByRole("status").filter({ hasText: "Cofnięto licencję." }).waitFor();
  const denied = await customer.request.get(api("license/download"));
  assert.equal(denied.status(), 403);
  assert.equal(denied.headers()["cache-control"], "no-store");
  await customerPage.getByRole("button", { name: "Pobierz potwierdzenie licencji" }).click();
  await customerPage.locator("#license-state").filter({ hasText: "Cofnięta" }).waitFor();
  await customerPage.getByRole("alert").filter({ hasText: "aktywnej licencji" }).waitFor();

  if (process.env.DATACLEANER_URL) {
    const publicPage = await customer.newPage();
    await publicPage.goto(process.env.DATACLEANER_URL);
    await publicPage.getByRole("button", { name: "Użyj przykładu" }).click();
    await publicPage.locator("#row-total").filter({ hasText: "6 → 4" }).waitFor();
  }

  const expiresAt = Date.now() + 1500;
  const shortLicense = await administrator.request.put(api("admin/license"), {
    headers: { Origin: portalUrl }, data: { accountId, expiresAt },
  });
  assert.equal(shortLicense.status(), 200);
  assert.equal((await customer.request.get(api("license/download"))).status(), 200);
  await new Promise((resolveWait) => setTimeout(resolveWait, Math.max(0, expiresAt - Date.now() + 30)));
  assert.equal((await customer.request.get(api("license/download"))).status(), 403);

  await adminPage.getByRole("button", { name: "Zmień kod dostępu" }).click();
  await adminPage.getByRole("status").filter({ hasText: "Wydano nowy kod dostępu." }).waitFor();
  assert.equal((await customer.request.get(api("account"))).status(), 401);
});
