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

function fixture(t) {
  const sqlite = new DatabaseSync(":memory:");
  t.after(() => sqlite.close());
  for (const migration of ["0001_accounts_and_licenses.sql", "0002_ecosystem.sql", "0003_customer_operations.sql"]) {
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
  return { DB, env: { ...sandbox, DB }, sqlite, response, send, providerCalls };
}

function event(type, object, id, options = {}) {
  const { key = sandbox.STRIPE_TEST_WEBHOOK_SECRET, time = now, livemode = false } = options;
  const body = JSON.stringify({ id: "evt_" + id, type, livemode, data: { object } });
  const seconds = Math.floor(time / 1000);
  const signature = createHmac("sha256", key).update(seconds + "." + body).digest("hex");
  return new Request(origin + "/api/commerce/webhook", {
    method: "POST", body,
    headers: { "Content-Type": "application/json", "Stripe-Signature": "t=" + seconds + ",v1=" + signature },
  });
}

function checkout(f, plan) {
  const mode = plan === "suite" ? "subscription" : "payment";
  const price = "price_" + plan;
  const id = "cs_test_" + plan;
  const url = "https://checkout.stripe.com/c/pay/" + id;
  f.response.set("prices/" + price, { livemode: false, id: price, active: true, unit_amount: 2500, currency: "pln",
    type: plan === "suite" ? "recurring" : "one_time", recurring: { usage_type: "licensed" } });
  f.response.set("checkout/sessions", ({ body, headers }) => {
    const reference = body.get("client_reference_id");
    assert.equal(body.get("line_items[0][price]"), price);
    assert.match(headers["Idempotency-Key"], /invoice-checkout-/u);
    assert.equal(body.get("mode"), mode);
    assert.match(body.get("success_url"), /checkout=success/u);
    const session = { id, url, livemode: false, status: "open", mode,
      client_reference_id: reference, metadata: { order_id: reference } };
    f.response.set("checkout/sessions/" + id, session);
    return session;
  });
  return async () => beginCheckout(f.env, account, await productAccess(f.DB, account, now, true), plan, origin, now, f.send);
}

test("disabled or live checkout credentials never call the provider", async (t) => {
  const f = fixture(t);
  const env = { ...f.env, STRIPE_TEST_KEY: "sk_live_invalid_fixture" };
  assert.equal(billingConfig(env).sandbox, false);
  assert.equal(billingConfig({ ...f.env, PORTAL_ENVIRONMENT: "public" }).sandbox, false);
  await assert.rejects(beginCheckout(env, account, await productAccess(f.DB, account, now),
    "suite", origin, now, f.send), { status: 503 });
  await assert.rejects(receiveStripeEvent(env, event("invoice.paid", {}, "disabled"), now, f.send), { status: 503 });
  assert.equal(f.providerCalls.length, 0);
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
  const access = () => productAccess(f.DB, account, now, true);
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

test("subscription renewals grant both tools through the paid period and cancellation ends access", async (t) => {
  const f = fixture(t);
  await checkout(f, "suite")();
  const { id } = f.sqlite.prepare("SELECT id FROM billing_orders").get();
  const subscription = { id: "sub_suite", livemode: false, status: "active", customer: "cus_fixture", metadata: { order_id: id } };
  f.response.set("subscriptions/sub_suite", subscription);
  const access = (time = now) => productAccess(f.DB, account, time, true);
  const invoice = { livemode: false, id: "in_start", status: "open", parent: { subscription_details: { subscription: "sub_suite" } },
    amount_paid: 2500, currency: "pln", customer: "cus_fixture", lines: { data: [{
      quantity: 1, pricing: { price_details: { price: "price_suite" } },
      parent: { subscription_item_details: { proration: false } }, period: { start: now / 1000 - 20, end: now / 1000 + 60 },
    }] } };
  f.response.set("invoices/in_start", invoice);
  let recordedPayment = false;
  f.response.set("invoice_payments", (_, params) => ({
    object: "list", has_more: false, data: recordedPayment ? [{
      livemode: false, status: "paid", amount_paid: 2500, currency: "pln", invoice: params.get("invoice"),
      payment: { type: "payment_intent", payment_intent: "pi_" + params.get("invoice") },
    }] : [],
  }));
  await receiveStripeEvent(f.env, event("invoice.payment_failed", { id: invoice.id }, "failed"), now, f.send);
  assert.equal((await access()).suite.active, false);
  assert.equal((await billingStatus(f.DB, account.id)).payment, "failed");
  invoice.status = "paid";
  await receiveStripeEvent(f.env, event("invoice.paid", { id: invoice.id }, "paid_outside"), now, f.send);
  assert.equal((await access()).suite.active, false);
  recordedPayment = true;
  await receiveStripeEvent(f.env, event("invoice.paid", { id: invoice.id }, "start"), now, f.send);
  assert.equal((await billingStatus(f.DB, account.id)).payment, "paid");
  assert.equal((await access()).datacleaner.active, true);
  assert.equal((await access())["invoice-extractor"].active, true);
  assert.equal((await access(now + 61_000)).suite.active, false);

  const renewal = { ...invoice, id: "in_renewal",
    lines: { data: [{ ...invoice.lines.data[0], period: { start: now / 1000 + 60, end: now / 1000 + 160 } }] } };
  f.response.set("invoices/in_renewal", renewal);
  await receiveStripeEvent(f.env, event("invoice.paid", { id: renewal.id }, "renewal"), now, f.send);
  assert.equal((await access(now + 61_000)).suite.active, true);
  f.response.set("billing_portal/sessions", { livemode: false, url: "https://billing.stripe.com/p/session/fixture" });
  assert.deepEqual(await openBillingPortal(f.env, account, origin, f.send),
    { url: "https://billing.stripe.com/p/session/fixture" });
  subscription.cancel_at_period_end = true;
  subscription.cancel_at = now / 1000 + 160;
  await receiveStripeEvent(f.env, event("customer.subscription.updated", { id: subscription.id }, "scheduled"), now, f.send);
  assert.equal((await billingStatus(f.DB, account.id)).cancellationAt, now + 160_000);
  assert.equal((await access(now + 61_000)).suite.active, true);
  subscription.status = "canceled";
  await receiveStripeEvent(f.env, event("customer.subscription.deleted", { id: subscription.id }, "ended"), now, f.send);
  assert.equal((await access()).suite.active, false);
  assert.equal((await access(now + 61_000)).datacleaner.active, false);
});
