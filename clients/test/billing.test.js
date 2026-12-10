import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { beginCheckout, billingConfig, billingStatus, openBillingPortal, receiveStripeEvent } from "../src/billing.js";
import { productAccess } from "../src/products.js";

const now = Date.parse("2026-12-09T12:00:00Z");
const account = { id: "fixture-account", role: "client", expires_at: null };
const origin = "https://portal.example.invalid";
const sandbox = {
  PORTAL_ENVIRONMENT: "sandbox", BILLING_MODE: "sandbox", STRIPE_TEST_KEY: "sk_test_fixture",
  STRIPE_TEST_WEBHOOK_SECRET: "whsec_fixture",
  STRIPE_TEST_SUITE_PRICE: "price_suite", STRIPE_TEST_INVOICE_PRICE: "price_invoice",
  STRIPE_TEST_INVOICE_TERM: "lifetime",
};
const liveOffer = {
  amount: 4900, seller: "Fictional Software Seller", address: "Fikcyjna 1, 00-000",
  email: "billing@example.invalid", terms: "https://example.invalid/terms",
  privacy: "https://example.invalid/privacy", withdrawal: "https://example.invalid/withdrawal",
  termsVersion: "fixture-1", invoice: { amount: 7900, validityDays: 180 },
};
const live = {
  PORTAL_ENVIRONMENT: "public", BILLING_MODE: "live", LIVE_SALES_APPROVED: "yes",
  STRIPE_LIVE_KEY: "sk_live_fixture", STRIPE_LIVE_WEBHOOK_SECRET: "whsec_live_fixture",
  STRIPE_LIVE_SUITE_PRICE: "price_monthly", STRIPE_LIVE_INVOICE_PRICE: "price_standalone",
  LIVE_OFFER_JSON: JSON.stringify(liveOffer),
};

function fixture(t, settings = sandbox) {
  const sqlite = new DatabaseSync(":memory:");
  t.after(() => sqlite.close());
  for (const migration of [
    "0001_accounts_and_licenses.sql", "0002_ecosystem.sql", "0003_customer_operations.sql", "0004_commercial_billing.sql",
  ]) {
    sqlite.exec(readFileSync(new URL("../migrations/" + migration, import.meta.url), "utf8"));
  }
  sqlite.prepare("INSERT INTO accounts (id,login,code_hash,role) VALUES (?,?,?,'client')")
    .run(account.id, "fixture", "0".repeat(64));
  const DB = {
    prepare(sql) {
      return { bind(...values) {
        const statement = sqlite.prepare(sql);
        return {
          first: async (key) => {
            const row = statement.get(...values);
            return key ? row?.[key] ?? null : row ?? null;
          },
          all: async () => ({ results: statement.all(...values) }),
          run: async () => statement.run(...values),
          execute: () => statement.run(...values),
        };
      } };
    },
    async batch(statements) {
      sqlite.exec("BEGIN");
      try {
        const results = statements.map((statement) => statement.execute());
        sqlite.exec("COMMIT");
        return results;
      } catch (error) {
        sqlite.exec("ROLLBACK");
        throw error;
      }
    },
  };
  const providerCalls = [];
  const response = new Map();
  const send = async (target, options) => {
    const url = new URL(target);
    assert.equal(url.origin, "https://api.stripe.com");
    const route = url.pathname.replace("/v1/", "");
    providerCalls.push({ route, options });
    const object = response.get(route);
    assert.ok(object, "Unexpected test-provider request " + route);
    return Response.json(typeof object === "function" ? object(options, url.searchParams) : object);
  };
  return { DB, env: { ...settings, DB }, sqlite, response, send, providerCalls };
}

function event(type, object, id, options = {}) {
  const { key = sandbox.STRIPE_TEST_WEBHOOK_SECRET, time = now, livemode = false } = options;
  const body = JSON.stringify({ id: "evt_" + id, type, livemode, created: Math.floor(time / 1000), data: { object } });
  const seconds = Math.floor(time / 1000);
  const signature = createHmac("sha256", key).update(seconds + "." + body).digest("hex");
  return new Request(origin + "/api/commerce/webhook", {
    method: "POST", body,
    headers: { "Content-Type": "application/json", "Stripe-Signature": "t=" + seconds + ",v1=" + signature },
  });
}

function checkout(f, plan) {
  const config = billingConfig(f.env);
  const mode = plan === "suite" ? "subscription" : "payment";
  const price = config.live ? (plan === "suite" ? live.STRIPE_LIVE_SUITE_PRICE : live.STRIPE_LIVE_INVOICE_PRICE) : "price_" + plan;
  const id = config.sessionPrefix + plan;
  const url = "https://checkout.stripe.com/c/pay/" + id;
  f.response.set("prices/" + price, { livemode: config.live, id: price, active: true,
    unit_amount: (plan === "suite" ? config.offer?.amount : config.offer?.invoice?.amount) ?? 2500,
    currency: "pln", billing_scheme: "per_unit",
    type: plan === "suite" ? "recurring" : "one_time", recurring: { usage_type: "licensed", interval: "month", interval_count: 1 } });
  f.response.set("checkout/sessions", ({ body, headers }) => {
    const reference = body.get("client_reference_id");
    assert.equal(body.get("line_items[0][price]"), price);
    assert.match(headers["Idempotency-Key"], /invoice-checkout-/u);
    assert.equal(body.get("mode"), mode);
    assert.match(body.get("success_url"), /checkout=success/u);
    if (config.live) {
      assert.equal(headers.Authorization, "Bearer " + live.STRIPE_LIVE_KEY);
      assert.equal(body.get("locale"), "pl");
      assert.equal(Number(body.get("expires_at")), now / 1000 + 3600);
      assert.equal(body.get("tax_id_collection[enabled]"), "true");
      assert.equal(body.get("consent_collection[terms_of_service]"), "required");
      assert.equal(body.get("adaptive_pricing[enabled]"), "false");
      assert.equal(body.get("invoice_creation[enabled]"), plan === "invoice" ? "true" : null);
    }
    const session = { id, url, livemode: config.live, status: "open", mode,
      client_reference_id: reference, metadata: { order_id: reference } };
    f.response.set("checkout/sessions/" + id, session);
    return session;
  });
  return async (terms = config.offer?.termsVersion) =>
    beginCheckout(f.env, account, await productAccess(f.DB, account, now, config.mode), plan, origin, now, f.send, terms);
}

test("disabled or mismatched billing cannot create a Stripe checkout", async (t) => {
  const f = fixture(t);
  const env = { ...f.env, STRIPE_TEST_KEY: "sk_live_invalid_fixture" };
  assert.equal(billingConfig(env).configured, false);
  assert.equal(billingConfig({ ...f.env, PORTAL_ENVIRONMENT: "public" }).configured, false);
  await assert.rejects(beginCheckout(env, account, await productAccess(f.DB, account, now),
    "suite", origin, now, f.send), { status: 503 });
  await assert.rejects(receiveStripeEvent(env, event("invoice.paid", {}, "disabled"), now, f.send), { status: 503 });
  assert.equal(f.providerCalls.length, 0);
});

test("live checkout validates the published offer, consent version and Stripe price before purchasing", async (t) => {
  const f = fixture(t, live);
  for (const override of [
    { LIVE_SALES_APPROVED: "" },
    { STRIPE_LIVE_KEY: sandbox.STRIPE_TEST_KEY },
    { STRIPE_LIVE_WEBHOOK_SECRET: "" },
    { PORTAL_ENVIRONMENT: "sandbox" },
    { LIVE_OFFER_JSON: "null" },
    { LIVE_OFFER_JSON: JSON.stringify({ ...liveOffer, terms: "http://example.invalid/terms" }) },
    { LIVE_OFFER_JSON: JSON.stringify({ ...liveOffer, seller: "" }) },
  ]) {
    const env = { ...f.env, ...override };
    assert.equal(billingConfig(env).suite, false);
    await assert.rejects(beginCheckout(env, account, await productAccess(f.DB, account, now),
      "suite", origin, now, f.send, liveOffer.termsVersion), { status: 503 });
  }
  const begin = checkout(f, "suite");
  assert.equal(billingConfig({ ...f.env, STRIPE_LIVE_INVOICE_PRICE: "" }).invoice, false);
  await assert.rejects(begin(""), { status: 400 });
  await assert.rejects(begin("previous"), { status: 400 });
  assert.equal(f.providerCalls.length, 0);
  const price = f.response.get("prices/" + live.STRIPE_LIVE_SUITE_PRICE);
  price.livemode = false;
  await assert.rejects(begin(), { status: 502 });
  price.livemode = true;
  price.unit_amount += 1;
  await assert.rejects(begin(), { status: 502 });
  price.unit_amount = liveOffer.amount;
  price.recurring.interval = "year";
  await assert.rejects(begin(), { status: 502 });
  assert.equal(f.sqlite.prepare("SELECT count(*) AS total FROM billing_orders").get().total, 0);
  price.recurring.interval = "month";
  f.sqlite.prepare(`
    INSERT INTO billing_orders(id,account_id,plan,price_id,amount,currency,created_at,state,payment_mode,terms_version)
    VALUES('abandoned', ?, 'suite', ?, ?, 'pln', ?, 'open', 'live', ?)
  `).run(account.id, live.STRIPE_LIVE_SUITE_PRICE, liveOffer.amount, now - 3_600_000, "previous");
  await Promise.all([begin(), begin()]);
  const keys = f.providerCalls.filter(({ route }) => route === "checkout/sessions").map(({ options }) => options.headers["Idempotency-Key"]);
  assert.equal(new Set(keys).size, 1);
  const orders = f.sqlite.prepare("SELECT payment_mode, terms_version, terms_accepted_at FROM billing_orders WHERE state = 'open'").all();
  assert.equal(orders.length, 1);
  assert.equal(f.sqlite.prepare("SELECT state FROM billing_orders WHERE id = 'abandoned'").get().state, "expired");
  assert.deepEqual({ ...orders[0] }, { payment_mode: "live", terms_version: liveOffer.termsVersion, terms_accepted_at: now });
  assert.equal((await productAccess(f.DB, account, now)).suite.active, false);
});

test("live standalone purchase requires checkout consent and grants Invoice Extractor only", async (t) => {
  const f = fixture(t, live);
  const { url } = await checkout(f, "invoice")();
  const id = "cs_live_invoice";
  assert.ok(url.endsWith(id));
  const session = f.response.get("checkout/sessions/" + id);
  const amount = liveOffer.invoice.amount;
  Object.assign(session, { status: "complete", payment_status: "paid", amount_total: amount, currency: "pln",
    payment_intent: "pi_live_invoice", line_items: { has_more: false, data: [{ quantity: 1, price: { id: live.STRIPE_LIVE_INVOICE_PRICE } }] } });
  const deliver = (type, object, eventId) => receiveStripeEvent(f.env,
    event(type, object, eventId, { key: live.STRIPE_LIVE_WEBHOOK_SECRET, livemode: true }), now, f.send);
  await deliver("checkout.session.completed", { id }, "missing_consent");
  assert.equal((await productAccess(f.DB, account, now))["invoice-extractor"].active, false);
  session.consent = { terms_of_service: "accepted" };
  await deliver("checkout.session.completed", { id }, "paid");
  const expiry = now + liveOffer.invoice.validityDays * 86_400_000;
  const granted = await productAccess(f.DB, account, now);
  assert.deepEqual(granted["invoice-extractor"], { active: true, expiresAt: expiry, source: "stripe-live", includedBy: "invoice-extractor" });
  assert.equal(granted.datacleaner.active, false);
  assert.equal((await productAccess(f.DB, account, expiry))["invoice-extractor"].active, false);
  f.response.set("charges/ch_standalone", { id: "ch_standalone", livemode: true, payment_intent: session.payment_intent, amount, refunded: true });
  f.response.set("refunds", { object: "list", data: [{ livemode: true, status: "succeeded", amount }] });
  await deliver("charge.refunded", { id: "ch_standalone" }, "refund");
  await deliver("checkout.session.completed", { id }, "redelivery");
  assert.equal((await productAccess(f.DB, account, now))["invoice-extractor"].active, false);
});

test("standalone access requires a confirmed matching signed event, then a full successful refund revokes it", async (t) => {
  const f = fixture(t);
  const begin = checkout(f, "invoice");
  assert.deepEqual(await Promise.all([begin(), begin()]), [
    { url: "https://checkout.stripe.com/c/pay/cs_test_invoice" }, { url: "https://checkout.stripe.com/c/pay/cs_test_invoice" },
  ]);
  assert.equal(f.sqlite.prepare("SELECT count(*) AS total FROM billing_orders").get().total, 1);
  const keys = f.providerCalls.filter(({ route }) => route === "checkout/sessions").map(({ options }) => options.headers["Idempotency-Key"]);
  assert.equal(new Set(keys).size, 1);
  const access = () => productAccess(f.DB, account, now, "sandbox");
  assert.equal((await access())["invoice-extractor"].active, false);
  const id = "cs_test_invoice";
  const finish = (eventId, options) =>
    receiveStripeEvent(f.env, event("checkout.session.completed", { id }, eventId, options), now, f.send);
  await assert.rejects(finish("bad", { key: "whsec_other_fixture" }), { status: 400 });
  await assert.rejects(finish("old", { time: now - 301_000 }), { status: 400 });
  await assert.rejects(finish("live", { livemode: true }), { status: 400 });
  const session = f.response.get("checkout/sessions/" + id);
  Object.assign(session, { status: "complete", payment_status: "unpaid", amount_total: 2500, currency: "pln",
    payment_intent: "pi_invoice", line_items: { has_more: false, data: [{ quantity: 1, price: { id: "price_invoice" } }] } });
  await finish("unpaid");
  session.payment_status = "paid";
  session.amount_total = 2499;
  await finish("wrong_amount");
  assert.equal((await access())["invoice-extractor"].active, false);
  session.amount_total = 2500;
  await Promise.all([finish("paid"), finish("paid")]);
  assert.equal(f.sqlite.prepare("SELECT count(*) AS total FROM billing_receipts").get().total, 1);
  assert.deepEqual((await access())["invoice-extractor"],
    { active: true, expiresAt: null, source: "stripe-test", includedBy: "invoice-extractor" });
  assert.equal((await access()).datacleaner.active, false);
  assert.equal((await productAccess(f.DB, account, now))["invoice-extractor"].active, false);
  await assert.rejects(begin(), { status: 409 });

  const charge = { id: "ch_invoice", livemode: false, payment_intent: "pi_invoice", amount: 2500, refunded: false };
  f.response.set("charges/ch_invoice", charge);
  const refund = (eventId) => receiveStripeEvent(f.env, event("refund.updated", { charge: charge.id }, eventId), now, f.send);
  await refund("partial");
  assert.equal((await access())["invoice-extractor"].active, true);
  charge.refunded = true;
  const item = { status: "pending", amount: 2500, livemode: false };
  f.response.set("refunds", { object: "list", has_more: false, data: [item] });
  await refund("pending");
  assert.equal((await access())["invoice-extractor"].active, true);
  item.status = "succeeded";
  await refund("refunded");
  await finish("paid_redelivery");
  assert.equal((await access())["invoice-extractor"].active, false);
  assert.equal(f.sqlite.prepare("SELECT state FROM billing_orders").get().state, "refunded");
});

async function exerciseSubscription(t, settings) {
  const f = fixture(t, settings);
  const { mode, live: liveMode, secret, offer } = billingConfig(f.env);
  const price = liveMode ? settings.STRIPE_LIVE_SUITE_PRICE : settings.STRIPE_TEST_SUITE_PRICE;
  const amount = offer?.amount ?? 2500;
  await checkout(f, "suite")();
  const { id } = f.sqlite.prepare("SELECT id FROM billing_orders").get();
  const subscription = { id: "sub_suite", livemode: liveMode, status: "active", customer: "cus_fixture", metadata: { order_id: id } };
  f.response.set("subscriptions/sub_suite", subscription);
  const access = (time = now) => productAccess(f.DB, account, time, mode);
  const deliver = (type, object, eventId, options = {}) => receiveStripeEvent(f.env,
    event(type, object, eventId, { key: secret, livemode: liveMode, ...options }), now, f.send);
  const invoice = { livemode: liveMode, id: "in_start", status: "open", parent: { subscription_details: { subscription: "sub_suite" } },
    collection_method: "charge_automatically",
    amount_paid: amount, currency: "pln", customer: "cus_fixture", lines: { data: [{
      quantity: 1, pricing: { price_details: { price } },
      parent: { subscription_item_details: { proration: false } }, period: { start: now / 1000 - 20, end: now / 1000 + 60 },
    }] } };
  f.response.set("invoices/in_start", invoice);
  let recordedPayment = false;
  f.response.set("invoice_payments", (_, params) => ({
    object: "list", has_more: false, data: recordedPayment ? [{
      livemode: liveMode, status: "paid", amount_paid: amount, currency: "pln", invoice: params.get("invoice"),
      payment: { type: "payment_intent", payment_intent: "pi_" + params.get("invoice") },
    }] : [],
  }));
  await deliver("invoice.payment_failed", { id: invoice.id }, "failed");
  assert.equal((await access()).suite.active, false);
  assert.equal((await billingStatus(f.DB, account.id, mode)).payment, "failed");
  invoice.status = "paid";
  await deliver("invoice.paid", { id: invoice.id }, "paid_outside");
  assert.equal((await access()).suite.active, false);
  recordedPayment = true;
  await assert.rejects(deliver("invoice.paid", { id: invoice.id }, "mixed_mode", { livemode: !liveMode }), { status: 400 });
  if (liveMode) {
    f.env.LIVE_SALES_APPROVED = "no";
    assert.equal(billingConfig(f.env).suite, false);
  }
  await deliver("invoice.paid", { id: invoice.id }, "start");
  assert.equal((await billingStatus(f.DB, account.id, mode)).payment, "paid");
  assert.equal((await access()).datacleaner.active, true);
  assert.equal((await access())["invoice-extractor"].active, true);
  assert.equal((await access()).suite.source, liveMode ? "stripe-live" : "stripe-test");
  assert.equal((await productAccess(f.DB, account, now, liveMode ? "sandbox" : "live")).suite.active, false);
  assert.equal((await access(now + 61_000)).suite.active, false);
  if (liveMode) {
    const intent = "pi_" + invoice.id;
    const dispute = { id: "du_fixture", livemode: true, status: "needs_response", payment_intent: intent };
    f.response.set("disputes/" + dispute.id, dispute);
    await deliver("charge.dispute.created", { id: dispute.id }, "disputed");
    assert.equal((await access()).suite.active, false);
    dispute.status = "won";
    await deliver("charge.dispute.closed", { id: dispute.id }, "dispute_won");
    assert.equal((await access()).suite.active, true);
    f.response.set("charges/ch_start", { id: "ch_start", livemode: true, payment_intent: intent, amount, refunded: true });
    f.response.set("refunds", { object: "list", data: [{ livemode: true, status: "succeeded", amount }] });
    await deliver("charge.refunded", { id: "ch_start" }, "fully_refunded");
    await deliver("invoice.paid", { id: invoice.id }, "paid_again");
    assert.equal((await access()).suite.active, false);
  }

  const renewal = { ...invoice, id: "in_renewal",
    lines: { data: [{ ...invoice.lines.data[0], period: { start: now / 1000 + 60, end: now / 1000 + 160 } }] } };
  f.response.set("invoices/in_renewal", renewal);
  await deliver("invoice.paid", { id: renewal.id }, "renewal");
  assert.equal((await access(now + 61_000)).suite.active, true);
  f.response.set("billing_portal/sessions", { livemode: liveMode, url: "https://billing.stripe.com/p/session/fixture" });
  assert.deepEqual(await openBillingPortal(f.env, account, origin, f.send),
    { url: "https://billing.stripe.com/p/session/fixture" });
  subscription.cancel_at_period_end = true;
  subscription.cancel_at = now / 1000 + 160;
  await deliver("customer.subscription.updated", { id: subscription.id }, "scheduled");
  assert.equal((await billingStatus(f.DB, account.id, mode)).cancellationAt, now + 160_000);
  assert.equal((await access(now + 61_000)).suite.active, true);
  subscription.status = "canceled";
  await deliver("customer.subscription.deleted", { id: subscription.id }, "ended");
  assert.equal((await access()).suite.active, false);
  assert.equal((await access(now + 61_000)).datacleaner.active, false);
}

test("Sandbox renewals grant both tools through the paid period and cancellation ends access",
  (t) => exerciseSubscription(t, sandbox));
test("live-mode fixtures cover settlement, disputes, refunds, renewal and cancellation when new sales are paused",
  (t) => exerciseSubscription(t, live));
