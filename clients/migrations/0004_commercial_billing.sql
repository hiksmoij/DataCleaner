ALTER TABLE billing_orders ADD COLUMN payment_mode TEXT NOT NULL DEFAULT 'sandbox' CHECK(payment_mode IN ('sandbox', 'live'));
ALTER TABLE billing_orders ADD COLUMN terms_version TEXT;
ALTER TABLE billing_orders ADD COLUMN terms_accepted_at INTEGER;
ALTER TABLE billing_receipts ADD COLUMN starts_at INTEGER;
ALTER TABLE billing_refunds ADD COLUMN payment_mode TEXT NOT NULL DEFAULT 'sandbox' CHECK(payment_mode IN ('sandbox', 'live'));

CREATE INDEX billing_receipts_by_order ON billing_receipts(order_id, expires_at);

CREATE TABLE billing_disputes (
  id TEXT PRIMARY KEY,
  intent_id TEXT NOT NULL,
  blocked INTEGER NOT NULL CHECK(blocked IN (0, 1)),
  event_at INTEGER NOT NULL
);
CREATE INDEX billing_disputes_by_intent ON billing_disputes(intent_id) WHERE blocked = 1;
