import { commercialOffer } from "./commercial.js";

const stripeOrigin = "https://api.stripe.com/v1/";
const apiVersion = "2026-09-30.endive";
const encoder = new TextEncoder();
const DAY = 86_400_000;
const CHECKOUT_SECONDS = 3600;

export class BillingError extends Error {
  constructor(status, text) { super(text); this.status = status; }
}

function assertBilling(ok, status, message) {
  if (!ok) throw new BillingError(status, message);
}

export function billingConfig(env) {
  const mode = env.PORTAL_ENVIRONMENT === "sandbox" ? "sandbox" : "live";
  const live = mode === "live";
  const key = live ? env.STRIPE_LIVE_KEY : env.STRIPE_TEST_KEY;
  const secret = live ? env.STRIPE_LIVE_WEBHOOK_SECRET : env.STRIPE_TEST_WEBHOOK_SECRET;
  const prefix = live ? /^(?:sk|rk)_live_/u : /^(?:sk|rk)_test_/u;
  const configured = env.PORTAL_ENVIRONMENT === (live ? "public" : "sandbox") && env.BILLING_MODE === mode &&
    prefix.test(key ?? "") && /^whsec_/u.test(secret ?? "");
  const sandbox = configured && !live;
  const offer = configured && live ? commercialOffer(env) : null;
  const term = env.STRIPE_TEST_INVOICE_TERM;
  const invoiceTerm = live ? offer?.invoice?.validityDays :
    term === "lifetime" ? null : /^\d{1,4}$/u.test(term ?? "") && Number(term) >= 1 ? Number(term) : undefined;
  return {
    mode, live, key, secret, configured, offer,
    sessionPrefix: live ? "cs_live_" : "cs_test_",
    suite: live ? Boolean(offer) : sandbox && /^price_[a-z0-9]+$/iu.test(env.STRIPE_TEST_SUITE_PRICE ?? ""),
    invoice: live ? Boolean(offer?.invoice) :
      sandbox && invoiceTerm !== undefined && /^price_[a-z0-9]+$/iu.test(env.STRIPE_TEST_INVOICE_PRICE ?? ""),
    invoiceTerm,
  };
}

function stripeId(value, prefix) {
  const id = typeof value === "object" ? value?.id : value;
  return typeof id === "string" && id.startsWith(prefix) && /^[a-z0-9_]+$/iu.test(id) ? id : null;
}

function hostedUrl(url, host) {
  let target;
  try { target = new URL(url); } catch { throw new BillingError(502, "Stripe did not return a valid address."); }
  assertBilling(target.origin === "https://" + host && !target.username && !target.password,
    502, "Stripe did not return a valid address.");
  return target.href;
}

function provider(config, send) {
  return async (path, form, key) => {
    const headers = { Authorization: "Bearer " + config.key, "Stripe-Version": apiVersion };
    if (key) headers["Idempotency-Key"] = key;
    if (form) headers["Content-Type"] = "application/x-www-form-urlencoded";
    const response = await send(stripeOrigin + path, {
      method: form ? "POST" : "GET", headers,
      body: form ? new URLSearchParams(form) : undefined, signal: AbortSignal.timeout(12_000),
    });
    const payload = await response.json().catch(() => ({}));
    const list = path.startsWith("refunds?") || path.startsWith("invoice_payments?");
    const correctMode = list ? payload?.object === "list" && Array.isArray(payload.data) &&
      payload.data.every((item) => item?.livemode === config.live) : payload?.livemode === config.live;
    assertBilling(response.ok && correctMode, 502, "Stripe could not verify the request.");
    return payload;
  };
}

export async function beginCheckout(env, account, products, plan, origin, now, send = fetch, acceptedTerms) {
  const config = billingConfig(env);
  assertBilling(plan === "invoice" || plan === "suite", 400, "Choose an available plan.");
  assertBilling(config[plan], 503, "Online checkout is currently unavailable.");
  const offer = config.offer;
  const approvedPlan = plan === "suite" ? offer : offer?.invoice;
  if (offer) {
    assertBilling(acceptedTerms === offer.termsVersion, 400, "Sprawdź aktualną cenę i zaakceptuj warunki subskrypcji.");
  }
  const invoice = products["invoice-extractor"].active;
  const included = plan === "invoice" ? invoice : invoice && products.datacleaner.active;
  assertBilling(!included, 409, "This access is already included with your account.");
  const db = env.DB;
  const stripe = provider(config, send);
  if (plan === "suite") {
    const subscription = await db.prepare(`SELECT id FROM billing_orders
      WHERE account_id = ? AND payment_mode = ? AND plan = 'suite' AND state = 'paid'`)
      .bind(account.id, config.mode).first();
    assertBilling(!subscription, 409, "Manage the existing subscription from Billing.");
  }
  const bindingName = "STRIPE_" + (config.live ? "LIVE" : "TEST") + (plan === "suite" ? "_SUITE_PRICE" : "_INVOICE_PRICE");
  const priceId = env[bindingName];
  const validityDays = plan === "invoice" ? config.invoiceTerm : null;
  const matchesOffer = (order) => !approvedPlan || (order.terms_version === offer.termsVersion &&
    order.amount === approvedPlan.amount && order.price_id === priceId && order.validity_days === validityDays);
  const findOrder = () => db.prepare("SELECT * FROM billing_orders WHERE account_id = ? AND payment_mode = ? AND state = 'open'")
    .bind(account.id, config.mode).first();
  let order = await findOrder();
  if (offer && order && !order.session_id && !order.subscription_id && now >= order.created_at + CHECKOUT_SECONDS * 1000) {
    await db.prepare(`UPDATE billing_orders SET state = 'expired'
      WHERE id = ? AND state = 'open' AND session_id IS NULL AND subscription_id IS NULL`).bind(order.id).run();
    order = await findOrder();
  }
  if (order?.session_id) {
    assertBilling(stripeId(order.session_id, config.sessionPrefix), 502, "Invalid stored Stripe session.");
    const session = await stripe("checkout/sessions/" + order.session_id);
    if (session.status === "expired") {
      await db.prepare("UPDATE billing_orders SET state = 'expired' WHERE id = ? AND state = 'open'").bind(order.id).run();
      order = null;
    } else {
      assertBilling(session.status === "open" && order.plan === plan, 409,
        "Another checkout is open or awaiting Stripe confirmation.");
      assertBilling(matchesOffer(order), 409, "Warunki uległy zmianie. Poczekaj na wygaśnięcie poprzedniej sesji płatności.");
      return { url: hostedUrl(session.url, "checkout.stripe.com") };
    }
  }
  if (!order) {
    const price = await stripe("prices/" + priceId);
    assertBilling(price.active && price.id === priceId && Number.isSafeInteger(price.unit_amount) &&
      price.unit_amount > 0 && /^[a-z]{3}$/u.test(price.currency) &&
      (plan === "suite" ? price.type === "recurring" && price.recurring?.usage_type === "licensed" : price.type === "one_time"),
    502, "Stripe could not verify the price for this plan.");
    assertBilling(!approvedPlan || (price.unit_amount === approvedPlan.amount && price.currency === offer.currency && price.billing_scheme === "per_unit" &&
      (plan === "invoice" || (price.recurring.interval === offer.interval && price.recurring.interval_count === 1))),
    502, "Stripe nie potwierdził ceny i okresu widocznych w ofercie.");
    await db.prepare(`
      INSERT OR IGNORE INTO billing_orders (id,account_id,plan,price_id,amount,currency,validity_days,created_at,state,
        payment_mode,terms_version,terms_accepted_at)
      VALUES (?,?,?,?,?,?,?,?,'open',?,?,?)
    `).bind(crypto.randomUUID(), account.id, plan, priceId, price.unit_amount, price.currency,
      validityDays, now, config.mode, offer?.termsVersion ?? null, offer ? now : null).run();
    order = await findOrder();
  }
  assertBilling(order?.plan === plan, 409, "Another checkout is already open.");
  assertBilling(matchesOffer(order), 409, "Warunki uległy zmianie. Poczekaj na wygaśnięcie poprzedniej sesji płatności.");
  const form = {
    mode: plan === "suite" ? "subscription" : "payment",
    client_reference_id: order.id, "metadata[order_id]": order.id,
    "line_items[0][price]": order.price_id, "line_items[0][quantity]": "1",
    success_url: origin + "/invoice/account?checkout=success",
    cancel_url: origin + "/invoice/account?checkout=cancelled",
  };
  if (plan === "suite") {
    form["subscription_data[metadata][order_id]"] = order.id;
    const customer = stripeId(await billingCustomer(db, account.id, config.mode), "cus_");
    if (customer) form.customer = customer;
  }
  if (offer) {
    const expiresAt = Math.floor(order.created_at / 1000) + CHECKOUT_SECONDS;
    assertBilling(expiresAt - Math.floor(now / 1000) > 1800, 409, "Spróbuj ponownie po wygaśnięciu poprzedniej sesji płatności.");
    form.expires_at = String(expiresAt);
    form.locale = "pl";
    form.billing_address_collection = "required";
    form["tax_id_collection[enabled]"] = "true";
    form["adaptive_pricing[enabled]"] = "false";
    form["consent_collection[terms_of_service]"] = "required";
    if (plan === "invoice") {
      form["invoice_creation[enabled]"] = "true";
    }
    if (form.customer) {
      form["customer_update[address]"] = "auto";
      form["customer_update[name]"] = "auto";
    }
  }
  const session = await stripe("checkout/sessions", form, "invoice-checkout-" + order.id);
  assertBilling(stripeId(session, config.sessionPrefix) && session.client_reference_id === order.id && session.status === "open",
    502, "Stripe returned an unexpected session.");
  const url = hostedUrl(session.url, "checkout.stripe.com");
  await db.prepare("UPDATE billing_orders SET session_id = COALESCE(session_id, ?) WHERE id = ?")
    .bind(session.id, order.id).run();
  return { url };
}

async function billingCustomer(db, accountId, mode) {
  return await db.prepare(`
    SELECT customer_id FROM billing_orders WHERE account_id=? AND payment_mode=? AND plan='suite' AND customer_id IS NOT NULL
    ORDER BY created_at DESC LIMIT 1
  `).bind(accountId, mode).first("customer_id");
}

export async function billingOrders(db, accountId, mode, forCustomer = false) {
  const { results } = await db.prepare(`
    SELECT orders.*,
      EXISTS (SELECT 1 FROM billing_refunds AS refunds
        WHERE refunds.intent_id = receipt.intent_id AND refunds.payment_mode = orders.payment_mode) AS refunded,
      EXISTS (SELECT 1 FROM billing_disputes AS disputes
        WHERE disputes.intent_id = receipt.intent_id AND disputes.blocked = 1 AND orders.payment_mode = 'live') AS disputed
    FROM billing_orders AS orders
    LEFT JOIN billing_receipts AS receipt ON receipt.provider_reference = (
      SELECT provider_reference FROM billing_receipts WHERE order_id = orders.id
      ORDER BY expires_at DESC LIMIT 1
    )
    WHERE orders.account_id = ? AND orders.payment_mode = ?
      AND (? = 0 OR (orders.plan = 'suite' AND (orders.customer_id IS NOT NULL OR orders.payment_status = 'failed')))
    ORDER BY orders.created_at DESC LIMIT ?
  `).bind(accountId, mode, Number(forCustomer), forCustomer ? 1 : 10).all();
  return results.map((order) => ({
    ...order, paymentStatus: order.refunded ? "refunded" : order.disputed ? "disputed" : order.payment_status,
  }));
}

export async function billingStatus(db, accountId, mode) {
  const [record] = await billingOrders(db, accountId, mode, true);
  return record ? {
    canManage: Boolean(record.customer_id), state: record.state, payment: record.paymentStatus,
    cancellationScheduled: Boolean(record.cancellation_scheduled), cancellationAt: record.cancellation_at,
  } : null;
}

export async function openBillingPortal(env, account, origin, send = fetch) {
  const config = billingConfig(env);
  assertBilling(config.configured, 503, "Billing is currently unavailable.");
  const customer = stripeId(await billingCustomer(env.DB, account.id, config.mode), "cus_");
  assertBilling(customer, 404, "There is no subscription to manage for this account.");
  const stripe = provider(config, send);
  const response = await stripe("billing_portal/sessions", { customer, return_url: origin + "/invoice/account" });
  return { url: hostedUrl(response.url, "billing.stripe.com") };
}

async function webhookPayload(request, config, now) {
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
  const key = await crypto.subtle.importKey("raw", encoder.encode(config.secret), { name: "HMAC", hash: "SHA-256" }, false, ["verify"]);
  const checks = await Promise.all(signatures.slice(0, 5).map(([, hex]) =>
    crypto.subtle.verify("HMAC", key, Uint8Array.from(hex.match(/../gu), (pair) => Number.parseInt(pair, 16)), signed)));
  assertBilling(checks.some(Boolean), 400, "Invalid Stripe signature.");
  let event;
  try { event = JSON.parse(new TextDecoder().decode(saved.subarray(0, length))); }
  catch { throw new BillingError(400, "Invalid Stripe event."); }
  assertBilling(stripeId(event, "evt_") && event.livemode === config.live && typeof event.type === "string" &&
    event.data?.object && typeof event.data.object === "object", 400, "Invalid Stripe event.");
  return event;
}

function receiptStatements(db, order, reference, intent, expiry, starts, now, eventAt, customer = null, subscription = null) {
  const statements = [
    db.prepare(`
      UPDATE billing_orders SET state = CASE WHEN state = 'ended' THEN state
        WHEN plan = 'invoice' AND EXISTS (SELECT 1 FROM billing_refunds WHERE intent_id = ? AND payment_mode = ?) THEN 'refunded' ELSE 'paid' END,
        customer_id = COALESCE(customer_id, ?), subscription_id = COALESCE(subscription_id, ?),
        payment_status = CASE WHEN payment_event_at <= ? THEN 'paid' ELSE payment_status END,
        payment_event_at = MAX(payment_event_at, ?) WHERE id = ?
    `).bind(intent, order.payment_mode, customer, subscription, eventAt, eventAt, order.id),
    db.prepare("INSERT OR IGNORE INTO billing_receipts(provider_reference,order_id,intent_id,expires_at,starts_at) VALUES (?,?,?,?,?)")
      .bind(reference, order.id, intent, expiry, starts),
  ];
  if (order.payment_mode === "sandbox") {
    statements.push(db.prepare(`
      INSERT OR IGNORE INTO product_grants(id,account_id,product,source,starts_at,expires_at,revoked_at)
      SELECT ?,?,?, 'stripe-test',?,?, CASE WHEN EXISTS (SELECT 1 FROM billing_refunds WHERE intent_id=? AND payment_mode='sandbox')
        OR EXISTS (SELECT 1 FROM billing_orders WHERE id=? AND state='ended') THEN ? ELSE NULL END
      WHERE EXISTS (SELECT 1 FROM billing_receipts WHERE provider_reference=? AND order_id=? AND intent_id=?)
    `).bind("stripe:" + reference, order.account_id, order.plan === "suite" ? "suite" : "invoice-extractor",
      starts, expiry, intent, order.id, now, reference, order.id, intent));
  }
  return statements;
}

function acceptedTerms(order) {
  return order.terms_version && Number.isSafeInteger(order.terms_accepted_at);
}

async function sessionPayment(db, stripe, config, object, eventType, now, eventAt) {
  const id = stripeId(object, config.sessionPrefix);
  if (!id) return [];
  const session = await stripe("checkout/sessions/" + id + "?expand[]=line_items");
  const order = await db.prepare("SELECT * FROM billing_orders WHERE id=? AND payment_mode=?")
    .bind(session.client_reference_id ?? "", config.mode).first();
  if (!order || session.metadata?.order_id !== order.id || (order.session_id && order.session_id !== id)) return [];
  if (eventType === "checkout.session.expired" && session.status === "expired") {
    return [db.prepare("UPDATE billing_orders SET state='expired' WHERE id=? AND state='open'").bind(order.id)];
  }
  if (order.plan !== "invoice" || session.mode !== "payment" || session.status !== "complete" || session.payment_status !== "paid") return [];
  if (config.live && (!acceptedTerms(order) || session.consent?.terms_of_service !== "accepted")) return [];
  const [line] = session.line_items?.data ?? [];
  const intent = stripeId(session.payment_intent, "pi_");
  if (!intent || session.amount_total !== order.amount || session.currency !== order.currency ||
      session.line_items?.has_more || session.line_items?.data?.length !== 1 || line?.quantity !== 1 || line.price?.id !== order.price_id) return [];
  return receiptStatements(db, order, id, intent, order.validity_days === null ? null : now + order.validity_days * DAY, now, now, eventAt);
}

async function suiteOrder(db, subscription, id, mode) {
  const order = await db.prepare("SELECT * FROM billing_orders WHERE id=? AND plan='suite' AND payment_mode=?")
    .bind(subscription.metadata?.order_id ?? "", mode).first();
  if (!order || (order.subscription_id && order.subscription_id !== id) ||
      (order.customer_id && order.customer_id !== stripeId(subscription.customer, "cus_"))) return null;
  return order;
}

async function subscriptionPayment(db, stripe, config, object, now, eventAt) {
  const id = stripeId(object, "in_");
  if (!id) return [];
  const invoice = await stripe("invoices/" + id);
  const subscriptionId = stripeId(invoice.parent?.subscription_details?.subscription, "sub_");
  if (!subscriptionId || invoice.status !== "paid") return [];
  const subscription = await stripe("subscriptions/" + subscriptionId);
  const order = await suiteOrder(db, subscription, subscriptionId, config.mode);
  if (!order ||
      (config.live && (!acceptedTerms(order) ||
        invoice.collection_method !== "charge_automatically" || invoice.lines?.has_more || invoice.lines?.data?.length !== 1)) ||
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

async function failedSubscriptionPayment(db, stripe, config, object, eventAt) {
  const id = stripeId(object, "in_");
  if (!id) return [];
  const invoice = await stripe("invoices/" + id);
  const subscriptionId = stripeId(invoice.parent?.subscription_details?.subscription, "sub_");
  if (!subscriptionId || !["open", "uncollectible"].includes(invoice.status)) return [];
  const subscription = await stripe("subscriptions/" + subscriptionId);
  const order = await suiteOrder(db, subscription, subscriptionId, config.mode);
  const customer = stripeId(subscription.customer, "cus_");
  if (!order || !customer || stripeId(invoice.customer, "cus_") !== customer) return [];
  return [db.prepare(`
    UPDATE billing_orders SET payment_status='failed', payment_event_at=?,
      customer_id=COALESCE(customer_id, ?), subscription_id=COALESCE(subscription_id, ?)
    WHERE id=? AND state NOT IN ('ended','refunded') AND payment_event_at<=?
  `).bind(eventAt, customer, subscriptionId, order.id, eventAt)];
}

async function subscriptionChanged(db, stripe, config, object, now) {
  const id = stripeId(object, "sub_");
  if (!id) return [];
  const subscription = await stripe("subscriptions/" + id);
  const order = await suiteOrder(db, subscription, id, config.mode);
  if (!order) return [];
  if (!["canceled", "incomplete_expired"].includes(subscription.status)) {
    const cancellationAt = Number.isSafeInteger(subscription.cancel_at) ? subscription.cancel_at * 1000 : null;
    return [db.prepare(`
      UPDATE billing_orders SET cancellation_scheduled=?, cancellation_at=?
      WHERE id=? AND state!='ended'
    `).bind(Number(Boolean(subscription.cancel_at_period_end || cancellationAt)), cancellationAt, order.id)];
  }
  const statements = [
    db.prepare(`
      UPDATE billing_orders SET state='ended', cancellation_scheduled=0, cancellation_at=NULL WHERE id=?
    `).bind(order.id),
  ];
  if (!config.live) {
    statements.push(db.prepare(`UPDATE product_grants SET revoked_at=COALESCE(revoked_at,?) WHERE id IN (
      SELECT 'stripe:' || provider_reference FROM billing_receipts JOIN billing_orders ON order_id=billing_orders.id
      WHERE billing_orders.id=? AND payment_mode='sandbox')`).bind(now, order.id));
  }
  return statements;
}

async function refundStatements(db, stripe, config, object, now) {
  const id = stripeId(object.charge || object, "ch_");
  if (!id) return [];
  const charge = await stripe("charges/" + id);
  const intent = stripeId(charge.payment_intent, "pi_");
  if (!intent || !charge.refunded || charge.amount <= 0) return [];
  const refunds = await stripe("refunds?charge=" + id + "&limit=100");
  if (refunds.has_more || (refunds.data || []).filter((item) => item.livemode === config.live && item.status === "succeeded")
      .reduce((sum, item) => sum + item.amount, 0) < charge.amount) return [];
  const refund = db.prepare("INSERT OR IGNORE INTO billing_refunds(intent_id,refunded_at,payment_mode) VALUES (?,?,?)")
    .bind(intent, now, config.mode);
  const statements = [
    refund,
    db.prepare(`UPDATE billing_orders SET state='refunded' WHERE plan='invoice' AND payment_mode=? AND id IN (
      SELECT order_id FROM billing_receipts WHERE intent_id=?)`).bind(config.mode, intent),
  ];
  if (!config.live) {
    statements.push(db.prepare(`UPDATE product_grants SET revoked_at=COALESCE(revoked_at,?) WHERE id IN (
      SELECT 'stripe:' || provider_reference FROM billing_receipts JOIN billing_orders ON order_id=billing_orders.id
      WHERE intent_id=? AND payment_mode='sandbox')`).bind(now, intent));
  }
  return statements;
}

async function disputeStatements(db, stripe, object, eventAt) {
  const id = stripeId(object, "du_");
  if (!id) return [];
  const dispute = await stripe("disputes/" + id);
  const intent = stripeId(dispute.payment_intent, "pi_");
  if (!intent || dispute.id !== id) return [];
  const blocked = !["won", "prevented", "warning_closed", "warning_needs_response", "warning_under_review"].includes(dispute.status);
  return [db.prepare(`
    INSERT INTO billing_disputes(id,intent_id,blocked,event_at) VALUES (?,?,?,?)
    ON CONFLICT(id) DO UPDATE SET blocked=excluded.blocked, event_at=excluded.event_at
    WHERE billing_disputes.event_at<=excluded.event_at
  `).bind(id, intent, Number(blocked), eventAt)];
}

export async function receiveStripeEvent(env, request, now, send = fetch) {
  const config = billingConfig(env);
  assertBilling(config.configured, 503, "Stripe notifications are disabled.");
  const event = await webhookPayload(request, config, now);
  const db = env.DB;
  if (await db.prepare("SELECT id FROM billing_events WHERE id=?").bind(event.id).first()) return;
  const stripe = provider(config, send);
  const object = event.data.object;
  const eventAt = Number.isSafeInteger(event.created) ? event.created * 1000 : now;
  let work = [];
  if (["checkout.session.completed", "checkout.session.async_payment_succeeded", "checkout.session.expired"].includes(event.type)) {
    work = await sessionPayment(db, stripe, config, object, event.type, now, eventAt);
  }
  if (event.type === "invoice.paid") work = await subscriptionPayment(db, stripe, config, object, now, eventAt);
  if (event.type === "invoice.payment_failed") work = await failedSubscriptionPayment(db, stripe, config, object, eventAt);
  if (["customer.subscription.updated", "customer.subscription.deleted"].includes(event.type)) {
    work = await subscriptionChanged(db, stripe, config, object, now);
  }
  if (["charge.refunded", "refund.updated"].includes(event.type)) work = await refundStatements(db, stripe, config, object, now);
  if (config.live && ["charge.dispute.created", "charge.dispute.updated", "charge.dispute.closed"].includes(event.type)) {
    work = await disputeStatements(db, stripe, object, eventAt);
  }
  await db.batch([...work, db.prepare("INSERT OR IGNORE INTO billing_events(id,type,received_at) VALUES (?,?,?)")
    .bind(event.id, event.type, now)]);
}
