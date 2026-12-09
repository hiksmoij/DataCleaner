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

function license(account, now) {
  if (account.expires_at == null) return { status: "unassigned", expiresAt: null };
  if (account.revoked_at != null) return { status: "revoked", expiresAt: account.expires_at };
  return { status: account.expires_at > now ? "active" : "expired", expiresAt: account.expires_at };
}

function requireActiveLicense(account, entitlement) {
  if (account.role !== "client" || entitlement.status !== "active") {
    throw new HttpError(403, "Ta funkcja wymaga aktywnej licencji.");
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
    SELECT ?, id, ? FROM accounts WHERE login = ? AND code_hash = ?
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
    WHERE sessions.token_hash = ? AND sessions.expires_at > ?
  `).bind(await digest(token), now).first();
  if (!account) throw new HttpError(401, "Zaloguj się ponownie.");
  return account;
}

async function targetClient(db, accountId) {
  if (typeof accountId !== "string" ||
      !(await db.prepare("SELECT id FROM accounts WHERE id = ? AND role = 'client'").bind(accountId).first())) {
    throw new HttpError(404, "Wybierz istniejące konto klienta.");
  }
  return accountId;
}

async function adminAction(request, db, path, now) {
  if (path === "GET /api/admin/accounts") {
    const { results } = await db.prepare(`
      SELECT accounts.id, accounts.login, licenses.expires_at, licenses.revoked_at
      FROM accounts LEFT JOIN licenses ON licenses.account_id = accounts.id
      WHERE accounts.role = 'client' ORDER BY accounts.login
    `).all();
    return json({ accounts: results.map((item) => ({ id: item.id, login: item.login, license: license(item, now) })) });
  }
  if (path === "POST /api/admin/accounts") {
    const { login } = await readJson(request);
    if (typeof login !== "string" || !ID.test(login)) {
      throw new HttpError(400, "Identyfikator musi mieć od 3 do 40 małych liter, cyfr, kropek, myślników lub podkreśleń.");
    }
    const code = randomToken();
    const id = crypto.randomUUID();
    const account = await db.prepare(`
      INSERT INTO accounts (id, login, code_hash, role) VALUES (?, ?, ?, 'client')
      ON CONFLICT(login) DO NOTHING RETURNING id
    `).bind(id, login, await digest(code)).first();
    if (!account) throw new HttpError(409, "Podany identyfikator jest już używany.");
    return json({ id, login, code }, 201);
  }
  if (path === "PUT /api/admin/license") {
    const { accountId, expiresAt } = await readJson(request);
    if (!Number.isSafeInteger(expiresAt) || expiresAt <= now || expiresAt > 253402300799999) {
      throw new HttpError(400, "Ustaw datę ważności w przyszłości.");
    }
    await targetClient(db, accountId);
    await db.prepare(`
      INSERT INTO licenses (account_id, expires_at, revoked_at) VALUES (?, ?, NULL)
      ON CONFLICT(account_id) DO UPDATE SET expires_at = excluded.expires_at, revoked_at = NULL
    `).bind(accountId, expiresAt).run();
    return json({ status: "active", expiresAt });
  }
  if (path === "DELETE /api/admin/license") {
    const { accountId } = await readJson(request);
    await targetClient(db, accountId);
    await db.prepare("UPDATE licenses SET revoked_at = ? WHERE account_id = ? AND revoked_at IS NULL")
      .bind(now, accountId).run();
    return json({ revoked: true });
  }
  if (path === "POST /api/admin/rotate") {
    const { accountId } = await readJson(request);
    await targetClient(db, accountId);
    const code = randomToken();
    await db.batch([
      db.prepare("UPDATE accounts SET code_hash = ? WHERE id = ? AND role = 'client'").bind(await digest(code), accountId),
      db.prepare("DELETE FROM sessions WHERE account_id = ?").bind(accountId),
    ]);
    return json({ code });
  }
  throw new HttpError(404, "Nie znaleziono tej funkcji.");
}

export default {
  async fetch(request, env) {
    const { pathname, origin } = new URL(request.url);
    const path = request.method + " " + pathname;
    const cleanerPage = pathname === "/cleaner" || pathname === "/cleaner/";
    try {
      if (!["GET", "HEAD"].includes(request.method) && request.headers.get("Origin") !== origin) {
        throw new HttpError(403, "Otwórz strefę klienta bezpośrednio w przeglądarce.");
      }
      const now = Date.now();
      if (path === "GET /api/ready") {
        await env.DB.prepare("SELECT 1 FROM accounts LIMIT 1").first();
        return json({ ready: true });
      }
      if (path === "POST /api/login") return await signIn(request, env, now);
      if (path === "POST /api/logout") {
        const token = cookieToken(request);
        if (TOKEN.test(token ?? "")) {
          await env.DB.prepare("DELETE FROM sessions WHERE token_hash = ?").bind(await digest(token)).run();
        }
        return json({ signedIn: false }, 200, { "Set-Cookie": sessionCookie("", 0) });
      }
      const account = await currentAccount(request, env.DB, now);
      const entitlement = license(account, now);
      if (cleanerPage || pathname.startsWith("/cleaner/")) {
        requireActiveLicense(account, entitlement);
        if (!["GET", "HEAD"].includes(request.method)) throw new HttpError(405, "Niedozwolona metoda.");
        const asset = await env.ASSETS.fetch(request);
        const response = new Response(asset.body, asset);
        response.headers.set("Cache-Control", "private, no-store");
        return response;
      }
      if (path === "GET /api/cleaner/authorize") {
        requireActiveLicense(account, entitlement);
        return new Response(null, { status: 204, headers: commonHeaders });
      }
      if (path === "GET /api/account") {
        return json({ login: account.login, role: account.role, license: entitlement });
      }
      if (pathname.startsWith("/api/admin/")) {
        if (account.role !== "admin") throw new HttpError(403, "Ta funkcja wymaga uprawnień administratora.");
        return await adminAction(request, env.DB, path, now);
      }
      if (path === "GET /api/license/download") {
        requireActiveLicense(account, entitlement);
        const document = "Potwierdzenie licencji DataCleaner\n" +
          "Konto: " + account.login + "\nWażna do: " + new Date(entitlement.expiresAt).toISOString() + "\n";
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
      if (cleanerPage && error instanceof HttpError && [401, 403].includes(error.status)) {
        return new Response(null, { status: 303, headers: { ...commonHeaders, Location: "/" } });
      }
      if (error instanceof HttpError) return json({ error: error.message }, error.status);
      return json({ error: "Strefa klientów jest chwilowo niedostępna." }, 503);
    }
  },
};
