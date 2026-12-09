CREATE TABLE account_recovery (
  account_id TEXT PRIMARY KEY REFERENCES accounts(id) ON DELETE CASCADE,
  token_hash TEXT NOT NULL UNIQUE CHECK(length(token_hash) = 64)
);

CREATE TABLE product_grants (
  id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  product TEXT NOT NULL,
  source TEXT NOT NULL CHECK(source IN ('manual', 'stripe-test')),
  starts_at INTEGER NOT NULL,
  expires_at INTEGER,
  revoked_at INTEGER
);
CREATE INDEX product_grants_account ON product_grants(account_id, product);

CREATE TABLE billing_orders (
  id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  plan TEXT NOT NULL CHECK(plan IN ('invoice', 'suite')),
  price_id TEXT NOT NULL,
  amount INTEGER NOT NULL CHECK(amount > 0),
  currency TEXT NOT NULL,
  validity_days INTEGER,
  created_at INTEGER NOT NULL,
  state TEXT NOT NULL CHECK(state IN ('open', 'paid', 'expired', 'ended', 'refunded')),
  session_id TEXT UNIQUE,
  customer_id TEXT,
  subscription_id TEXT UNIQUE
);
CREATE UNIQUE INDEX billing_one_pending_checkout ON billing_orders(account_id) WHERE state = 'open';
CREATE INDEX billing_orders_account ON billing_orders(account_id, plan, state);

CREATE TABLE billing_receipts (
  provider_reference TEXT PRIMARY KEY,
  order_id TEXT NOT NULL REFERENCES billing_orders(id),
  intent_id TEXT NOT NULL UNIQUE,
  expires_at INTEGER
);
CREATE TABLE billing_refunds (intent_id TEXT PRIMARY KEY, refunded_at INTEGER NOT NULL);
CREATE TABLE billing_events (id TEXT PRIMARY KEY, type TEXT NOT NULL, received_at INTEGER NOT NULL);
