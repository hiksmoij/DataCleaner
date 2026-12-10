ALTER TABLE accounts ADD COLUMN suspended_at INTEGER;

CREATE TABLE admin_activity (
  id INTEGER PRIMARY KEY,
  actor_id TEXT NOT NULL REFERENCES accounts(id),
  account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  action TEXT NOT NULL,
  product TEXT,
  expires_at INTEGER,
  occurred_at INTEGER NOT NULL
);
CREATE INDEX admin_activity_by_customer ON admin_activity(account_id, id DESC);

ALTER TABLE billing_orders ADD COLUMN payment_status TEXT CHECK(payment_status IN ('paid', 'failed'));
ALTER TABLE billing_orders ADD COLUMN payment_event_at INTEGER NOT NULL DEFAULT 0;
ALTER TABLE billing_orders ADD COLUMN cancellation_scheduled INTEGER NOT NULL DEFAULT 0 CHECK(cancellation_scheduled IN (0, 1));
ALTER TABLE billing_orders ADD COLUMN cancellation_at INTEGER;
