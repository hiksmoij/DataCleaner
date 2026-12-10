import { beginCheckout, billingConfig, billingStatus, BillingError, openBillingPortal, receiveStripeEvent } from "./billing.js";
import { legacyLicense, productAccess } from "./products.js";
import { auditCustomerAction, customerDetails, listCustomers } from "./customers.js";

const COOKIE = "__Host-dc-session";
const SESSION_SECONDS = 12 * 60 * 60;
const MAX_BODY_BYTES = 4096;
const ID = /^[a-z0-9][a-z0-9._-]{2,39}$/u;
const TOKEN = /^[A-Za-z0-9_-]{43}$/u;
const commonHeaders = {
  "Cache-Control": "no-store",
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "no-referrer",
};

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function json(body, status = 200, headers = {}) {
  return Response.json(body, { status, headers: { ...commonHeaders, ...headers } });
}

function sessionCookie(value, seconds) {
  return COOKIE + "=" + value + "; Path=/; Max-Age=" + seconds + "; HttpOnly; Secure; SameSite=Strict";
}

function randomToken() {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  return btoa(String.fromCharCode(...bytes)).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/u, "");
}

async function digest(value) {
  const bytes = new TextEncoder().encode(value);
  const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
  return Array.from(hash, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

function cookieToken(request) {
  return (request.headers.get("Cookie") ?? "").split(";")
    .map((part) => part.trim())
    .find((part) => part.startsWith(COOKIE + "="))?.slice(COOKIE.length + 1);
}

async function readJson(request) {
  if (!request.headers.get("Content-Type")?.toLowerCase().startsWith("application/json") || !request.body) {
    throw new HttpError(415, "Wymagany jest formularz JSON.");
  }
  if (Number(request.headers.get("Content-Length")) > MAX_BODY_BYTES) {
    throw new HttpError(413, "Formularz jest za duży.");
  }
  const reader = request.body.getReader();
  const buffer = new Uint8Array(MAX_BODY_BYTES);
  let length = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    if (length + value.byteLength > MAX_BODY_BYTES) {
      await reader.cancel();
      throw new HttpError(413, "Formularz jest za duży.");
    }
    buffer.set(value, length);
    length += value.byteLength;
  }
  try {
    const parsed = JSON.parse(new TextDecoder().decode(buffer.subarray(0, length)));
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error();
    return parsed;
  } catch {
    throw new HttpError(400, "Formularz zawiera nieprawidłowe dane.");
  }
}

async function signIn(request, env, now) {
  const key = request.headers.get("CF-Connecting-IP") ?? "local";
  if (!(await env.LOGIN_LIMIT.limit({ key })).success) {
    throw new HttpError(429, "Za dużo prób logowania. Odczekaj minutę.");
  }
  const { login, code } = await readJson(request);
  if (typeof login !== "string" || !ID.test(login) || typeof code !== "string" || !TOKEN.test(code)) {
    throw new HttpError(401, "Sprawdź identyfikator i kod dostępu.");
  }
  const token = randomToken();
  const session = await env.DB.prepare(`
    INSERT INTO sessions (token_hash, account_id, expires_at)
    SELECT ?, id, ? FROM accounts WHERE login = ? AND code_hash = ? AND suspended_at IS NULL
    RETURNING account_id
  `).bind(await digest(token), now + SESSION_SECONDS * 1000, login, await digest(code)).first();
  if (!session) throw new HttpError(401, "Sprawdź identyfikator i kod dostępu.");
  await env.DB.prepare("DELETE FROM sessions WHERE expires_at <= ?").bind(now).run();
  return json({ signedIn: true }, 200, { "Set-Cookie": sessionCookie(token, SESSION_SECONDS) });
}

async function currentAccount(request, db, now) {
  const token = cookieToken(request);
  if (!TOKEN.test(token ?? "")) throw new HttpError(401, "Zaloguj się do strefy klientów.");
  const account = await db.prepare(`
    SELECT accounts.id, accounts.login, accounts.role, licenses.expires_at, licenses.revoked_at
    FROM sessions
    JOIN accounts ON accounts.id = sessions.account_id
    LEFT JOIN licenses ON licenses.account_id = accounts.id
    WHERE sessions.token_hash = ? AND sessions.expires_at > ? AND accounts.suspended_at IS NULL
  `).bind(await digest(token), now).first();
  if (!account) throw new HttpError(401, "Zaloguj się ponownie.");
  return account;
}

async function ecosystemIdentity(request, env, action, account) {
  const limitingKey = action + ":" + (request.headers.get("CF-Connecting-IP") ?? "local");
  if (!(await env.LOGIN_LIMIT.limit({ key: limitingKey })).success) {
    throw new HttpError(429, "Too many attempts. Try again in a minute.");
  }
  const { login, code } = await readJson(request);
  const db = env.DB;
  const recoveryCode = randomToken();
  const recoveryHash = await digest(recoveryCode);
  if (action === "register") {
    if (typeof login !== "string" || !ID.test(login)) throw new HttpError(400, "Choose an ID with 3–40 permitted characters.");
    const id = crypto.randomUUID();
    const accessCode = randomToken();
    const [created] = await db.batch([
      db.prepare("INSERT OR IGNORE INTO accounts(id,login,code_hash,role) VALUES (?,?,?,'client')")
        .bind(id, login, await digest(accessCode)),
      db.prepare("INSERT INTO account_recovery(account_id,token_hash) SELECT id,? FROM accounts WHERE id=?")
        .bind(recoveryHash, id),
    ]);
    if (!created.meta.changes) throw new HttpError(409, "That account ID is already in use.");
    return json({ login, accessCode, recoveryCode }, 201);
  }
  if (typeof code !== "string" || !TOKEN.test(code)) throw new HttpError(401, "Check your code and try again.");
  const currentHash = await digest(code);
  if (action === "recovery-code") {
    if (account.role !== "client") throw new HttpError(403, "Recovery codes are available for customer accounts.");
    const saved = await db.prepare(`
      INSERT INTO account_recovery(account_id,token_hash)
      SELECT id,? FROM accounts WHERE id=? AND code_hash=?
      ON CONFLICT(account_id) DO UPDATE SET token_hash=excluded.token_hash
    `).bind(recoveryHash, account.id, currentHash).run();
    if (!saved.meta.changes) throw new HttpError(401, "Check your current access code.");
    return json({ login: account.login, recoveryCode });
  }
  if (typeof login !== "string" || !ID.test(login)) throw new HttpError(401, "Check your account ID and recovery code.");
  const accessCode = randomToken();
  const replacement = await digest(accessCode);
  const [reset] = await db.batch([
    db.prepare(`UPDATE accounts SET code_hash=? WHERE login=? AND role='client' AND suspended_at IS NULL
      AND id=(SELECT account_id FROM account_recovery WHERE token_hash=?)`).bind(replacement, login, currentHash),
    db.prepare("DELETE FROM sessions WHERE account_id=(SELECT id FROM accounts WHERE login=? AND code_hash=?)")
      .bind(login, replacement),
    db.prepare(`UPDATE account_recovery SET token_hash=?
      WHERE account_id=(SELECT id FROM accounts WHERE login=? AND code_hash=?)`).bind(recoveryHash, login, replacement),
  ]);
  if (!reset.meta.changes) throw new HttpError(401, "Check your account ID and recovery code.");
  return json({ login, accessCode, recoveryCode });
}

async function targetClient(db, accountId) {
  const customer = typeof accountId === "string" && await db.prepare(`
    SELECT accounts.id, accounts.login, accounts.role, accounts.suspended_at, licenses.expires_at, licenses.revoked_at
    FROM accounts LEFT JOIN licenses ON licenses.account_id=accounts.id WHERE accounts.id=? AND accounts.role='client'
  `).bind(accountId).first();
  if (!customer) {
    throw new HttpError(404, "Wybierz istniejące konto klienta.");
  }
  return customer;
}

async function adminAction(request, db, path, now, admin, paymentMode) {
  const parameters = new URL(request.url).searchParams;
  if (path === "GET /api/admin/accounts") {
    const filter = (parameters.get("q") || "").trim().toLowerCase();
    const page = Number(parameters.get("page") || 1);
    if (!/^[a-z0-9._-]{0,40}$/u.test(filter) || !Number.isSafeInteger(page) || page < 1 || page > 100_000) {
      throw new HttpError(400, "Sprawdź identyfikator klienta i numer strony.");
    }
    return json(await listCustomers(db, filter, page, now));
  }
  if (path === "GET /api/admin/customer") {
    const customer = await targetClient(db, parameters.get("accountId"));
    return json(await customerDetails(db, customer, now, paymentMode));
  }
  if (path === "POST /api/admin/accounts") {
    const { login } = await readJson(request);
    if (typeof login !== "string" || !ID.test(login)) {
      throw new HttpError(400, "Identyfikator musi mieć od 3 do 40 małych liter, cyfr, kropek, myślników lub podkreśleń.");
    }
    const code = randomToken();
    const id = crypto.randomUUID();
    const [account] = await db.batch([
      db.prepare(`
        INSERT INTO accounts (id, login, code_hash, role) VALUES (?, ?, ?, 'client') ON CONFLICT(login) DO NOTHING
      `).bind(id, login, await digest(code)),
      auditCustomerAction(db, admin.id, id, "created", now),
    ]);
    if (!account.meta.changes) throw new HttpError(409, "Podany identyfikator jest już używany.");
    return json({ id, login, code }, 201);
  }
  if (path === "PUT /api/admin/license") {
    const { accountId, expiresAt } = await readJson(request);
    if (!Number.isSafeInteger(expiresAt) || expiresAt <= now || expiresAt > 253402300799999) {
      throw new HttpError(400, "Ustaw datę ważności w przyszłości.");
    }
    await targetClient(db, accountId);
    await db.batch([
      db.prepare(`
        INSERT INTO licenses (account_id, expires_at, revoked_at) VALUES (?, ?, NULL)
        ON CONFLICT(account_id) DO UPDATE SET expires_at = excluded.expires_at, revoked_at = NULL
      `).bind(accountId, expiresAt),
      auditCustomerAction(db, admin.id, accountId, "grant", now, "datacleaner", expiresAt),
    ]);
    return json({ status: "active", expiresAt });
  }
  if (path === "DELETE /api/admin/license") {
    const { accountId } = await readJson(request);
    await targetClient(db, accountId);
    await db.batch([
      db.prepare("UPDATE licenses SET revoked_at = ? WHERE account_id = ? AND revoked_at IS NULL").bind(now, accountId),
      auditCustomerAction(db, admin.id, accountId, "revoke", now, "datacleaner"),
    ]);
    return json({ revoked: true });
  }
  if (path === "PUT /api/admin/product-access" || path === "DELETE /api/admin/product-access") {
    const { accountId, product, expiresAt } = await readJson(request);
    await targetClient(db, accountId);
    if (!["datacleaner", "invoice-extractor", "suite"].includes(product)) throw new HttpError(400, "Choose a product.");
    const id = "manual:" + accountId + ":" + product;
    if (request.method === "DELETE") {
      await db.batch([
        db.prepare("UPDATE product_grants SET revoked_at=COALESCE(revoked_at,?) WHERE id=?").bind(now, id),
        auditCustomerAction(db, admin.id, accountId, "revoke", now, product),
      ]);
      return json({ revoked: true });
    }
    if (expiresAt !== null && (!Number.isSafeInteger(expiresAt) || expiresAt <= now || expiresAt > 253402300799999)) {
      throw new HttpError(400, "Choose a future expiry or lifetime access.");
    }
    await db.batch([
      db.prepare(`
        INSERT INTO product_grants(id,account_id,product,source,starts_at,expires_at) VALUES (?,?,?,'manual',?,?)
        ON CONFLICT(id) DO UPDATE SET starts_at=excluded.starts_at, expires_at=excluded.expires_at, revoked_at=NULL
      `).bind(id, accountId, product, now, expiresAt),
      auditCustomerAction(db, admin.id, accountId, "grant", now, product, expiresAt),
    ]);
    return json({ product, expiresAt });
  }
  if (path === "POST /api/admin/rotate") {
    const { accountId } = await readJson(request);
    await targetClient(db, accountId);
    const code = randomToken();
    await db.batch([
      db.prepare("UPDATE accounts SET code_hash = ? WHERE id = ? AND role = 'client'").bind(await digest(code), accountId),
      db.prepare("DELETE FROM sessions WHERE account_id = ?").bind(accountId),
      db.prepare("DELETE FROM account_recovery WHERE account_id = ?").bind(accountId),
      auditCustomerAction(db, admin.id, accountId, "rotated", now),
    ]);
    return json({ code });
  }
  if (path === "PUT /api/admin/customer-status") {
    const { accountId, suspended } = await readJson(request);
    const customer = await targetClient(db, accountId);
    if (typeof suspended !== "boolean") throw new HttpError(400, "Wybierz stan konta.");
    if ((customer.suspended_at !== null) === suspended) return json({ suspended });
    const work = [
      db.prepare("UPDATE accounts SET suspended_at = ? WHERE id = ? AND role = 'client'").bind(suspended ? now : null, accountId),
      auditCustomerAction(db, admin.id, accountId, suspended ? "suspended" : "resumed", now),
    ];
    if (suspended) work.push(db.prepare("DELETE FROM sessions WHERE account_id=?").bind(accountId));
    await db.batch(work);
    return json({ suspended });
  }
  throw new HttpError(404, "Nie znaleziono tej funkcji.");
}

export default {
  async fetch(request, env) {
    const { pathname, origin } = new URL(request.url);
    const path = request.method + " " + pathname;
    const cleanerPage = pathname === "/cleaner" || pathname === "/cleaner/";
    const invoicePage = pathname === "/invoice/workspace" || pathname === "/invoice/workspace/";
    try {
      const now = Date.now();
      if (path === "POST /api/commerce/webhook") {
        await receiveStripeEvent(env, request, now);
        return new Response(null, { status: 204, headers: commonHeaders });
      }
      if (!["GET", "HEAD"].includes(request.method) && request.headers.get("Origin") !== origin) {
        throw new HttpError(403, "Otwórz strefę klienta bezpośrednio w przeglądarce.");
      }
      if (path === "GET /api/ready") {
        await env.DB.prepare("SELECT payment_mode FROM billing_orders WHERE 0 UNION ALL SELECT id FROM admin_activity WHERE 0").first();
        return json({ ready: true });
      }
      if (path === "POST /api/login") return await signIn(request, env, now);
      if (path === "POST /api/ecosystem/register") return await ecosystemIdentity(request, env, "register");
      if (path === "POST /api/ecosystem/recover") return await ecosystemIdentity(request, env, "recover");
      if (path === "POST /api/logout") {
        const token = cookieToken(request);
        if (TOKEN.test(token ?? "")) {
          await env.DB.prepare("DELETE FROM sessions WHERE token_hash = ?").bind(await digest(token)).run();
        }
        return json({ signedIn: false }, 200, { "Set-Cookie": sessionCookie("", 0) });
      }
      const billing = billingConfig(env);
      if (path === "GET /api/products") {
        const account = await currentAccount(request, env.DB, now).catch((error) => {
          if (error instanceof HttpError && error.status === 401) return null;
          throw error;
        });
        const subscription = account?.role === "client" ? await billingStatus(env.DB, account.id, billing.mode) : null;
        return json({
          account: account ? { login: account.login, role: account.role } : null,
          environment: billing.live ? "public" : "sandbox",
          products: await productAccess(env.DB, account, now, billing.mode),
          checkout: { suite: billing.suite, invoice: billing.invoice },
          ...(billing.offer ? { offer: billing.offer } : {}),
          canManageBilling: billing.configured && Boolean(subscription?.canManage),
          subscription,
        });
      }
      const account = await currentAccount(request, env.DB, now);
      if (pathname.startsWith("/api/admin/")) {
        if (account.role !== "admin") throw new HttpError(403, "Ta funkcja wymaga uprawnień administratora.");
        return await adminAction(request, env.DB, path, now, account, billing.mode);
      }
      if (path === "POST /api/ecosystem/recovery-code") return await ecosystemIdentity(request, env, "recovery-code", account);
      const products = await productAccess(env.DB, account, now, billing.mode);
      const entitlement = products.datacleaner;
      const isCleaner = cleanerPage || pathname.startsWith("/cleaner/");
      const isInvoice = invoicePage || pathname.startsWith("/invoice/workspace/");
      if (isCleaner || isInvoice) {
        if (!(isCleaner ? entitlement.active : products["invoice-extractor"].active)) {
          throw new HttpError(403, "An active product license is required.");
        }
        if (!["GET", "HEAD"].includes(request.method)) throw new HttpError(405, "Niedozwolona metoda.");
        const asset = await env.ASSETS.fetch(request);
        const response = new Response(asset.body, asset);
        response.headers.set("Cache-Control", "private, no-store");
        if (isInvoice && response.headers.get("Content-Type")?.includes("text/html")) {
          response.headers.set("Content-Security-Policy", "default-src 'none'; script-src 'self' 'wasm-unsafe-eval'; style-src 'self'; img-src 'self' blob: data:; font-src 'self' blob: data:; worker-src 'self' blob:; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'");
        }
        return response;
      }
      if (path === "GET /api/cleaner/authorize") {
        if (!entitlement.active) throw new HttpError(403, "Ta funkcja wymaga aktywnej licencji.");
        return new Response(null, { status: 204, headers: commonHeaders });
      }
      if (path === "GET /api/invoice/authorize") {
        if (!products["invoice-extractor"].active) throw new HttpError(403, "An active Invoice Extractor license is required.");
        return json({ dataCleaner: entitlement.active });
      }
      if (path === "POST /api/commerce/checkout" || path === "POST /api/commerce/portal") {
        if (account.role !== "client") throw new HttpError(403, "Customer accounts can use checkout.");
        const { success } = await env.LOGIN_LIMIT.limit({ key: "commerce:" + account.id });
        if (!success) throw new HttpError(429, "Odczekaj chwilę przed kolejną próbą.");
        if (path.endsWith("/portal")) return json(await openBillingPortal(env, account, origin));
        const { plan, termsVersion } = await readJson(request);
        return json(await beginCheckout(env, account, products, plan, origin, now, fetch, termsVersion));
      }
      if (path === "GET /api/account") {
        return json({ login: account.login, role: account.role, license: entitlement.active ?
          { status: "active", expiresAt: entitlement.expiresAt } : legacyLicense(account, now) });
      }
      if (path === "GET /api/license/download") {
        if (!entitlement.active) throw new HttpError(403, "Ta funkcja wymaga aktywnej licencji.");
        const document = "Potwierdzenie licencji DataCleaner\n" +
          "Konto: " + account.login + "\nWażna do: " +
          (entitlement.expiresAt === null ? "bezterminowo" : new Date(entitlement.expiresAt).toISOString()) + "\n";
        return new Response(document, {
          headers: {
            ...commonHeaders,
            "Content-Type": "text/plain; charset=utf-8",
            "Content-Disposition": 'attachment; filename="licencja-datacleaner.txt"',
          },
        });
      }
      throw new HttpError(404, "Nie znaleziono tej funkcji.");
    } catch (error) {
      if ((cleanerPage || invoicePage) && error instanceof HttpError && [401, 403].includes(error.status)) {
        return new Response(null, { status: 303, headers: { ...commonHeaders, Location: invoicePage ? "/invoice/account" : "/" } });
      }
      if (error instanceof HttpError || error instanceof BillingError) return json({ error: error.message }, error.status);
      return json({ error: "Strefa klientów jest chwilowo niedostępna." }, 503);
    }
  },
};
