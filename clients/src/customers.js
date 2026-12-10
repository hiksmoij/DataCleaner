import { legacyLicense, productAccess } from "./products.js";

const pageSize = 25;

export async function listCustomers(db, filter, page, now) {
  const [customers, count] = await db.batch([
    db.prepare(`
      SELECT accounts.id, accounts.login, accounts.suspended_at, licenses.expires_at, licenses.revoked_at
      FROM accounts LEFT JOIN licenses ON licenses.account_id = accounts.id
      WHERE accounts.role = 'client' AND instr(accounts.login, ?) > 0
      ORDER BY accounts.login LIMIT ? OFFSET ?
    `).bind(filter, pageSize, (page - 1) * pageSize),
    db.prepare("SELECT count(*) AS total FROM accounts WHERE role = 'client' AND instr(login, ?) > 0").bind(filter),
  ]);
  const rows = customers.results;
  const grantsByCustomer = new Map(rows.map(({ id }) => [id, {}]));
  if (rows.length) {
    const { results } = await db.prepare(`
      SELECT account_id, product, expires_at, revoked_at FROM product_grants
      WHERE source = 'manual' AND account_id IN (${rows.map(() => "?").join(",")})
    `).bind(...rows.map(({ id }) => id)).all();
    for (const grant of results) {
      const status = grant.revoked_at !== null ? "revoked" :
        grant.expires_at !== null && grant.expires_at <= now ? "expired" : "active";
      grantsByCustomer.get(grant.account_id)[grant.product] = { status, expiresAt: grant.expires_at };
    }
  }
  return {
    accounts: rows.map((row) => ({
      id: row.id, login: row.login, suspended: row.suspended_at !== null,
      license: legacyLicense(row, now), grants: grantsByCustomer.get(row.id),
    })),
    total: count.results[0].total, page, pageSize,
  };
}

export async function customerDetails(db, account, now, sandbox) {
  const [products, activity, billing] = await Promise.all([
    productAccess(db, account, now, sandbox),
    db.prepare(`
      SELECT admin_activity.action, admin_activity.product, admin_activity.expires_at, admin_activity.occurred_at,
        accounts.login AS actor
      FROM admin_activity JOIN accounts ON accounts.id = admin_activity.actor_id
      WHERE admin_activity.account_id = ? ORDER BY admin_activity.id DESC LIMIT 20
    `).bind(account.id).all(),
    sandbox ? db.prepare(`
      SELECT plan, state, amount, currency, created_at, payment_status, cancellation_scheduled, cancellation_at, subscription_id
      FROM billing_orders WHERE account_id = ? ORDER BY created_at DESC LIMIT 10
    `).bind(account.id).all() : { results: [] },
  ]);
  return {
    id: account.id, login: account.login, suspended: account.suspended_at !== null, products,
    activity: activity.results.map((entry) => ({
      action: entry.action, product: entry.product, expiresAt: entry.expires_at,
      at: entry.occurred_at, actor: entry.actor,
    })),
    billing: billing.results.map((entry) => ({
      plan: entry.plan, state: entry.state, amount: entry.amount, currency: entry.currency,
      at: entry.created_at, paymentStatus: entry.payment_status, cancellationScheduled: Boolean(entry.cancellation_scheduled),
      cancellationAt: entry.cancellation_at, subscriptionId: entry.subscription_id,
    })),
  };
}

export function auditCustomerAction(db, actor, customer, action, now, product = null, expiry = null) {
  return db.prepare(`
    INSERT INTO admin_activity(actor_id, account_id, action, product, expires_at, occurred_at)
    SELECT ?, id, ?, ?, ?, ? FROM accounts WHERE id = ? AND role = 'client'
  `).bind(actor, action, product, expiry, now, customer);
}
