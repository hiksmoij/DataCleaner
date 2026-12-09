CREATE TABLE accounts (
  id TEXT PRIMARY KEY NOT NULL,
  login TEXT UNIQUE NOT NULL,
  code_hash TEXT NOT NULL CHECK (length(code_hash) = 64),
  role TEXT NOT NULL CHECK (role IN ('admin', 'client'))
);

CREATE TABLE sessions (
  token_hash TEXT PRIMARY KEY NOT NULL,
  account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  expires_at INTEGER NOT NULL
);
CREATE INDEX sessions_account_id ON sessions(account_id);
CREATE INDEX sessions_expires_at ON sessions(expires_at);

CREATE TABLE licenses (
  account_id TEXT PRIMARY KEY NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  expires_at INTEGER NOT NULL,
  revoked_at INTEGER
);
