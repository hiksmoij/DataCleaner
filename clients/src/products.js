export function legacyLicense(account, now) {
  if (account.expires_at == null) return { status: "unassigned", expiresAt: null };
  if (account.revoked_at != null) return { status: "revoked", expiresAt: account.expires_at };
  return { status: account.expires_at > now ? "active" : "expired", expiresAt: account.expires_at };
}

const noAccess = () => ({ active: false, expiresAt: null });

function choose(grants) {
  if (!grants.length) return noAccess();
  const lifetime = grants.find(({ expires_at }) => expires_at === null);
  const active = lifetime || grants.reduce((a, b) => a.expires_at >= b.expires_at ? a : b);
  return { active: true, expiresAt: active.expires_at, source: active.source, includedBy: active.product };
}

export async function productAccess(db, account, now, allowTest = false) {
  if (!account || account.role !== "client" || account.suspended_at != null) {
    return { datacleaner: noAccess(), "invoice-extractor": noAccess(), suite: noAccess() };
  }
  const { results } = await db.prepare(`
    SELECT product, source, expires_at FROM product_grants WHERE account_id = ?
      AND starts_at <= ? AND (expires_at IS NULL OR expires_at > ?) AND revoked_at IS NULL
      AND (source = 'manual' OR ? = 1)
  `).bind(account.id, now, now, Number(allowTest)).all();
  if (legacyLicense(account, now).status === "active") {
    results.push({ product: "datacleaner", source: "existing-license", expires_at: account.expires_at });
  }
  return {
    datacleaner: choose(results.filter(({ product }) => ["datacleaner", "suite"].includes(product))),
    "invoice-extractor": choose(results.filter(({ product }) => ["invoice-extractor", "datacleaner", "suite"].includes(product))),
    suite: choose(results.filter(({ product }) => product === "suite")),
  };
}
