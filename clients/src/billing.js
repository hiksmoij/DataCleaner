const stripeOrigin = "https://api.stripe.com/v1/";
const apiVersion = "2026-09-30.endive";
const encoder = new TextEncoder();
const DAY = 86_400_000;

export class BillingError extends Error {
  constructor(status, text) { super(text); this.status = status; }
}

function assertBilling(ok, status, message) {
  if (!ok) throw new BillingError(status, message);
}

export function billingConfig(env) {
  const sandbox = env.PORTAL_ENVIRONMENT === "sandbox" && env.BILLING_MODE === "sandbox" &&
    /^(?:sk|rk)_test_/u.test(env.STRIPE_TEST_KEY ?? "") &&
    /^whsec_/u.test(env.STRIPE_TEST_WEBHOOK_SECRET ?? "");
  const term = env.STRIPE_TEST_INVOICE_TERM;
  const invoiceTerm = term === "lifetime" ? null : /^\d{1,4}$/u.test(term ?? "") && Number(term) >= 1 ? Number(term) : undefined;
  return {
    sandbox,
    suite: sandbox && /^price_[a-z0-9]+$/iu.test(env.STRIPE_TEST_SUITE_PRICE ?? ""),
    invoice: sandbox && invoiceTerm !== undefined && /^price_[a-z0-9]+$/iu.test(env.STRIPE_TEST_INVOICE_PRICE ?? ""),
    invoiceTerm,
  };
}

function stripeId(value, prefix) {
  const id = typeof value === "object" ? value?.id : value;
  return typeof id === "string" && id.startsWith(prefix) && /^[a-z0-9_]+$/iu.test(id) ? id : null;
}

function hostedUrl(url, host) {
  const target = new URL(url);
  assertBilling(target.protocol === "https:" && target.hostname === host && !target.username && !target.password,
    502, "Stripe did not return a valid test checkout address.");
  return target.href;
}

function provider(env, send) {
  return async (path, form, key) => {
    const headers = { Authorization: "Bearer " + env.STRIPE_TEST_KEY, "Stripe-Version": apiVersion };
    if (key) headers["Idempotency-Key"] = key;
    if (form) headers["Content-Type"] = "application/x-www-form-urlencoded";
    const response = await send(stripeOrigin + path, {
      method: form ? "POST" : "GET", headers,
      body: form ? new URLSearchParams(form) : undefined, signal: AbortSignal.timeout(12_000),
    });
    const payload = await response.json().catch(() => ({}));
    const list = path.startsWith("refunds?") || path.startsWith("invoice_payments?");
    const testMode = payload.livemode === false || (list &&
      payload.object === "list" && Array.isArray(payload.data) && payload.data.every((item) => item.livemode === false));
    assertBilling(response.ok && testMode, 502, "Stripe test mode could not verify the request.");
    return payload;
  };
}

export async function beginCheckout(env, account, products, plan, origin, now, send = fetch) {
  const config = billingConfig(env);
  assertBilling(plan === "invoice" || plan === "suite", 400, "Choose an available plan.");
  assertBilling(config[plan], 503, "Stripe test checkout is awaiting configuration.");
  const invoice = products["invoice-extractor"].active;
  const included = plan === "invoice" ? invoice : invoice && products.datacleaner.active;
  assertBilling(!included, 409, "This access is already included with your account.");
  const db = env.DB;
  const stripe = provider(env, send);
  if (plan === "suite") {
    const subscription = await db.prepare("SELECT id FROM billing_orders WHERE account_id = ? AND plan = 'suite' AND state = 'paid'")
      .bind(account.id).first();
    assertBilling(!subscription, 409, "Manage the existing subscription from Billing.");
  }
  let order = await db.prepare("SELECT * FROM billing_orders WHERE account_id = ? AND state = 'open'").bind(account.id).first();
  if (order?.session_id) {
    const session = await stripe("checkout/sessions/" + order.session_id);
    if (session.status === "expired") {
      await db.prepare("UPDATE billing_orders SET state = 'expired' WHERE id = ? AND state = 'open'").bind(order.id).run();
      order = null;
    } else {
      assertBilling(session.status === "open" && order.plan === plan, 409,
        "Another checkout is open or awaiting Stripe confirmation.");
      return { url: hostedUrl(session.url, "checkout.stripe.com") };
    }
  }
  if (!order) {
    const priceId = plan === "suite" ? env.STRIPE_TEST_SUITE_PRICE : env.STRIPE_TEST_INVOICE_PRICE;
    const price = await stripe("prices/" + priceId);
    assertBilling(price.active && price.id === priceId && Number.isSafeInteger(price.unit_amount) &&
      price.unit_amount > 0 && /^[a-z]{3}$/u.test(price.currency) &&
      (plan === "suite" ? price.type === "recurring" && price.recurring?.usage_type === "licensed" : price.type === "one_time"),
    502, "Configure an active fixed test price for this plan.");
    await db.prepare(`
      INSERT OR IGNORE INTO billing_orders (id,account_id,plan,price_id,amount,currency,validity_days,created_at,state)
      VALUES (?,?,?,?,?,?,?,?,'open')
    `).bind(crypto.randomUUID(), account.id, plan, priceId, price.unit_amount, price.currency,
      plan === "invoice" ? config.invoiceTerm : null, now).run();
    order = await db.prepare("SELECT * FROM billing_orders WHERE account_id = ? AND state = 'open'").bind(account.id).first();
  }
  assertBilling(order?.plan === plan, 409, "Another checkout is already open.");
  const form = {
    mode: plan === "suite" ? "subscription" : "payment",
    client_reference_id: order.id, "metadata[order_id]": order.id,
    "line_items[0][price]": order.price_id, "line_items[0][quantity]": "1",
    success_url: origin + "/invoice/account?checkout=success",
    cancel_url: origin + "/invoice/account?checkout=cancelled",
  };
  if (plan === "suite") {
    form["subscription_data[metadata][order_id]"] = order.id;
    const customer = stripeId(await billingCustomer(db, account.id), "cus_");
    if (customer) form.customer = customer;
  }
  const session = await stripe("checkout/sessions", form, "invoice-checkout-" + order.id);
  assertBilling(stripeId(session, "cs_test_") && session.client_reference_id === order.id && session.status === "open",
    502, "Stripe returned an unexpected test session.");
  const url = hostedUrl(session.url, "checkout.stripe.com");
  await db.prepare("UPDATE billing_orders SET session_id = COALESCE(session_id, ?) WHERE id = ?")
    .bind(session.id, order.id).run();
  return { url };
}

export async function billingCustomer(db, accountId) {
  return await db.prepare(`
    SELECT customer_id FROM billing_orders WHERE account_id=? AND plan='suite' AND customer_id IS NOT NULL
    ORDER BY created_at DESC LIMIT 1
  `).bind(accountId).first("customer_id");
}

export async function billingStatus(db, accountId) {
  const record = await db.prepare(`
    SELECT state, customer_id, payment_status, cancellation_scheduled, cancellation_at
    FROM billing_orders WHERE account_id=? AND plan='suite' AND (customer_id IS NOT NULL OR payment_status='failed')
    ORDER BY created_at DESC LIMIT 1
  `).bind(accountId).first();
  return record ? {
    canManage: Boolean(record.customer_id), state: record.state, payment: record.payment_status,
    cancellationScheduled: Boolean(record.cancellation_scheduled), cancellationAt: record.cancellation_at,
  } : null;
}

export async function openBillingPortal(env, account, origin, send = fetch) {
  assertBilling(billingConfig(env).sandbox, 503, "Test billing is awaiting configuration.");
  const customer = stripeId(await billingCustomer(env.DB, account.id), "cus_");
  assertBilling(customer, 404, "There is no subscription to manage for this account.");
  const stripe = provider(env, send);
  const response = await stripe("billing_portal/sessions", { customer, return_url: origin + "/invoice/account" });
  return { url: hostedUrl(response.url, "billing.stripe.com") };
}

async function webhookPayload(request, secret, now) {
  const header = request.headers.get("Stripe-Signature") ?? "";
  const parts = header.split(",").map((pair) => pair.trim().split("="));
  const time = parts.find(([key]) => key === "t")?.[1];
  const signatures = parts.filter(([key, value]) => key === "v1" && /^[0-9a-f]{64}$/iu.test(value || ""));
  assertBilling(/^\d{10}$/u.test(time || "") && Math.abs(now / 1000 - Number(time)) <= 300 && signatures.length,
    400, "Invalid Stripe signature.");
  const maxBytes = 256 * 1024;
  assertBilling(request.body && Number(request.headers.get("Content-Length")) <= maxBytes, 413, "Webhook payload too large.");
  const saved = new Uint8Array(maxBytes);
  const reader = request.body.getReader();
  let length = 0;
  while (true) {
    const chunk = await reader.read();
    if (chunk.done) break;
    if (length + chunk.value.byteLength > maxBytes) {
      await reader.cancel();
      throw new BillingError(413, "Webhook payload too large.");
    }
    saved.set(chunk.value, length);
    length += chunk.value.byteLength;
  }
  const prefix = encoder.encode(time + ".");
  const signed = new Uint8Array(prefix.byteLength + length);
  signed.set(prefix);
  signed.set(saved.subarray(0, length), prefix.byteLength);
  const key = await crypto.subtle.importKey("raw", encoder.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["verify"]);
  const checks = await Promise.all(signatures.slice(0, 5).map(([, hex]) =>
    crypto.subtle.verify("HMAC", key, Uint8Array.from(hex.match(/../gu), (pair) => Number.parseInt(pair, 16)), signed)));
  assertBilling(checks.some(Boolean), 400, "Invalid Stripe signature.");
  let event;
  try { event = JSON.parse(new TextDecoder().decode(saved.subarray(0, length))); }
  catch { throw new BillingError(400, "Invalid Stripe event."); }
  assertBilling(stripeId(event, "evt_") && event.livemode === false && typeof event.type === "string" &&
    event.data?.object && typeof event.data.object === "object", 400, "Invalid Stripe test event.");
  return event;
}

function receiptStatements(db, order, reference, intent, expiry, starts, now, eventAt, customer = null, subscription = null) {
  return [
    db.prepare(`
      UPDATE billing_orders SET state = CASE WHEN state = 'ended' THEN state
        WHEN plan = 'invoice' AND EXISTS (SELECT 1 FROM billing_refunds WHERE intent_id = ?) THEN 'refunded' ELSE 'paid' END,
        customer_id = COALESCE(customer_id, ?), subscription_id = COALESCE(subscription_id, ?),
        payment_status = CASE WHEN payment_event_at <= ? THEN 'paid' ELSE payment_status END,
        payment_event_at = MAX(payment_event_at, ?) WHERE id = ?
    `).bind(intent, customer, subscription, eventAt, eventAt, order.id),
    db.prepare("INSERT OR IGNORE INTO billing_receipts(provider_reference,order_id,intent_id,expires_at) VALUES (?,?,?,?)")
      .bind(reference, order.id, intent, expiry),
    db.prepare(`
      INSERT OR IGNORE INTO product_grants(id,account_id,product,source,starts_at,expires_at,revoked_at)
      SELECT ?,?,?, 'stripe-test',?,?, CASE WHEN EXISTS (SELECT 1 FROM billing_refunds WHERE intent_id=?)
        OR EXISTS (SELECT 1 FROM billing_orders WHERE id=? AND state='ended') THEN ? ELSE NULL END
      WHERE EXISTS (SELECT 1 FROM billing_receipts WHERE provider_reference=? AND order_id=? AND intent_id=?)
    `).bind("stripe:" + reference, order.account_id, order.plan === "suite" ? "suite" : "invoice-extractor",
      starts, expiry, intent, order.id, now, reference, order.id, intent),
  ];
}

async function sessionPayment(db, stripe, object, eventType, now, eventAt) {
  const id = stripeId(object, "cs_test_");
  if (!id) return [];
  const session = await stripe("checkout/sessions/" + id + "?expand[]=line_items");
  const order = await db.prepare("SELECT * FROM billing_orders WHERE id=?").bind(session.client_reference_id ?? "").first();
  if (!order || session.metadata?.order_id !== order.id || (order.session_id && order.session_id !== id)) return [];
  if (eventType === "checkout.session.expired" && session.status === "expired") {
    return [db.prepare("UPDATE billing_orders SET state='expired' WHERE id=? AND state='open'").bind(order.id)];
  }
  if (order.plan !== "invoice" || session.mode !== "payment" || session.status !== "complete" || session.payment_status !== "paid") return [];
  const [line] = session.line_items?.data ?? [];
  const intent = stripeId(session.payment_intent, "pi_");
  if (!intent || session.amount_total !== order.amount || session.currency !== order.currency ||
      session.line_items?.has_more || session.line_items?.data?.length !== 1 || line?.quantity !== 1 || line.price?.id !== order.price_id) return [];
  return receiptStatements(db, order, id, intent, order.validity_days === null ? null : now + order.validity_days * DAY, now, now, eventAt);
}

async function suiteOrder(db, subscription, id) {
  const order = await db.prepare("SELECT * FROM billing_orders WHERE id=? AND plan='suite'")
    .bind(subscription.metadata?.order_id ?? "").first();
  return order && (!order.subscription_id || order.subscription_id === id) ? order : null;
}

async function subscriptionPayment(db, stripe, object, now, eventAt) {
  const id = stripeId(object, "in_");
  if (!id) return [];
  const invoice = await stripe("invoices/" + id);
  const subscriptionId = stripeId(invoice.parent?.subscription_details?.subscription, "sub_");
  if (!subscriptionId || invoice.status !== "paid") return [];
  const subscription = await stripe("subscriptions/" + subscriptionId);
  const order = await suiteOrder(db, subscription, subscriptionId);
  if (!order ||
      !["active", "past_due"].includes(subscription.status) ||
      invoice.amount_paid !== order.amount || invoice.currency !== order.currency ||
      !stripeId(invoice.customer, "cus_") || stripeId(invoice.customer, "cus_") !== stripeId(subscription.customer, "cus_")) return [];
  const line = invoice.lines?.data?.find((row) => row.pricing?.price_details?.price === order.price_id &&
    row.quantity === 1 && row.parent?.subscription_item_details?.proration === false);
  const start = Number(line?.period?.start) * 1000;
  const end = Number(line?.period?.end) * 1000;
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || end <= start) return [];
  const payments = await stripe("invoice_payments?invoice=" + id + "&status=paid&limit=2");
  const [payment] = payments.data ?? [];
  const intent = stripeId(payment?.payment?.payment_intent, "pi_");
  if (payments.has_more || payments.data?.length !== 1 || !intent || payment.status !== "paid" ||
      payment.amount_paid !== order.amount || payment.currency !== order.currency || stripeId(payment.invoice, "in_") !== id) return [];
  return receiptStatements(db, order, id, intent, end, start, now, eventAt, stripeId(invoice.customer, "cus_"), subscriptionId);
}

async function failedSubscriptionPayment(db, stripe, object, eventAt) {
  const id = stripeId(object, "in_");
  if (!id) return [];
  const invoice = await stripe("invoices/" + id);
  const subscriptionId = stripeId(invoice.parent?.subscription_details?.subscription, "sub_");
  if (!subscriptionId || !["open", "uncollectible"].includes(invoice.status)) return [];
  const subscription = await stripe("subscriptions/" + subscriptionId);
  const order = await suiteOrder(db, subscription, subscriptionId);
  if (!order) return [];
  return [db.prepare(`
    UPDATE billing_orders SET payment_status='failed', payment_event_at=?
    WHERE id=? AND state NOT IN ('ended','refunded') AND payment_event_at<=?
  `).bind(eventAt, order.id, eventAt)];
}

async function subscriptionChanged(db, stripe, object, now) {
  const id = stripeId(object, "sub_");
  if (!id) return [];
  const subscription = await stripe("subscriptions/" + id);
  const order = await suiteOrder(db, subscription, id);
  if (!order) return [];
  if (subscription.status !== "canceled") {
    const cancellationAt = Number.isSafeInteger(subscription.cancel_at) ? subscription.cancel_at * 1000 : null;
    return [db.prepare(`
      UPDATE billing_orders SET cancellation_scheduled=?, cancellation_at=?
      WHERE id=? AND state!='ended'
    `).bind(Number(Boolean(subscription.cancel_at_period_end || cancellationAt)), cancellationAt, order.id)];
  }
  return [
    db.prepare(`
      UPDATE billing_orders SET state='ended', cancellation_scheduled=0, cancellation_at=NULL WHERE id=?
    `).bind(order.id),
    db.prepare(`UPDATE product_grants SET revoked_at=COALESCE(revoked_at,?) WHERE id IN (
      SELECT 'stripe:' || provider_reference FROM billing_receipts JOIN billing_orders ON order_id=billing_orders.id
      WHERE subscription_id=?)`).bind(now, id),
  ];
}

async function refundStatements(db, stripe, object, now) {
  const id = stripeId(object.charge || object, "ch_");
  if (!id) return [];
  const charge = await stripe("charges/" + id);
  const intent = stripeId(charge.payment_intent, "pi_");
  if (!intent || !charge.refunded || charge.amount <= 0) return [];
  const refunds = await stripe("refunds?charge=" + id + "&limit=100");
  if (refunds.has_more || (refunds.data || []).filter((item) => item.livemode === false && item.status === "succeeded")
      .reduce((sum, item) => sum + item.amount, 0) < charge.amount) return [];
  return [
    db.prepare("INSERT OR IGNORE INTO billing_refunds(intent_id,refunded_at) VALUES (?,?)").bind(intent, now),
    db.prepare(`UPDATE product_grants SET revoked_at=COALESCE(revoked_at,?) WHERE id IN (
      SELECT 'stripe:' || provider_reference FROM billing_receipts WHERE intent_id=?)`).bind(now, intent),
    db.prepare(`UPDATE billing_orders SET state='refunded' WHERE plan='invoice' AND id IN (
      SELECT order_id FROM billing_receipts WHERE intent_id=?)`).bind(intent),
  ];
}

export async function receiveStripeEvent(env, request, now, send = fetch) {
  assertBilling(billingConfig(env).sandbox, 503, "Stripe test webhooks are disabled.");
  const event = await webhookPayload(request, env.STRIPE_TEST_WEBHOOK_SECRET, now);
  const db = env.DB;
  if (await db.prepare("SELECT id FROM billing_events WHERE id=?").bind(event.id).first()) return;
  const stripe = provider(env, send);
  const object = event.data.object;
  const eventAt = Number.isSafeInteger(event.created) ? event.created * 1000 : now;
  let work = [];
  if (["checkout.session.completed", "checkout.session.async_payment_succeeded", "checkout.session.expired"].includes(event.type)) {
    work = await sessionPayment(db, stripe, object, event.type, now, eventAt);
  }
  if (event.type === "invoice.paid") work = await subscriptionPayment(db, stripe, object, now, eventAt);
  if (event.type === "invoice.payment_failed") work = await failedSubscriptionPayment(db, stripe, object, eventAt);
  if (["customer.subscription.updated", "customer.subscription.deleted"].includes(event.type)) {
    work = await subscriptionChanged(db, stripe, object, now);
  }
  if (["charge.refunded", "refund.updated"].includes(event.type)) work = await refundStatements(db, stripe, object, now);
  await db.batch([...work, db.prepare("INSERT OR IGNORE INTO billing_events(id,type,received_at) VALUES (?,?,?)")
    .bind(event.id, event.type, now)]);
}
