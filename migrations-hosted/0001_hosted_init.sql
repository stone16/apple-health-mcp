-- Guard direct application too. Wrangler creates its migration ledger before
-- running this file, so the CLI preflight is required to avoid even a new ledger.
CREATE TABLE hosted_assertion (v INTEGER NOT NULL CHECK (v = 1));
INSERT INTO hosted_assertion SELECT NOT EXISTS (
  SELECT 1 FROM sqlite_schema WHERE NOT (
    (type = 'table' AND name IN ('_cf_KV', 'sqlite_sequence', 'd1_hosted_migrations', 'hosted_assertion'))
    OR (type = 'index' AND name = 'sqlite_autoindex_d1_hosted_migrations_1' AND tbl_name = 'd1_hosted_migrations')
  )
);
DELETE FROM hosted_assertion;

CREATE TABLE hosted_deployment (
  kind TEXT PRIMARY KEY NOT NULL CHECK (kind = 'anonymous_hosted'),
  version INTEGER NOT NULL CHECK (version = 1)
);
INSERT INTO hosted_deployment VALUES ('anonymous_hosted', 1);

CREATE TABLE tenants (
  k BLOB PRIMARY KEY NOT NULL CHECK (typeof(k) = 'blob' AND length(k) = 32),
  expires_at INTEGER NOT NULL,
  quota_day TEXT NOT NULL,
  used INTEGER NOT NULL DEFAULT 0 CHECK (used >= 0)
);
CREATE INDEX tenants_expiry ON tenants(expires_at, k);

CREATE TABLE issuance_budget (
  singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
  day TEXT NOT NULL,
  issued INTEGER NOT NULL CHECK (issued >= 0)
);
INSERT INTO issuance_budget VALUES (1, date('now'), 0);
CREATE TRIGGER count_issuance AFTER INSERT ON tenants BEGIN
  UPDATE issuance_budget SET issued = CASE WHEN day = date('now') THEN issued + 1 ELSE 1 END,
    day = date('now') WHERE singleton = 1;
END;

CREATE TABLE daily_metrics (
  k BLOB NOT NULL REFERENCES tenants(k) ON DELETE CASCADE,
  date TEXT NOT NULL CHECK (length(date) = 10),
  steps INTEGER,
  distance_km REAL,
  active_kcal REAL,
  sleep_hours REAL,
  weight_kg REAL,
  updated_at TEXT NOT NULL,
  exercise_min REAL,
  stand_hours INTEGER,
  resting_hr REAL,
  hrv_ms REAL,
  vo2_max REAL,
  sleep_deep_hours REAL,
  sleep_rem_hours REAL,
  sleep_core_hours REAL,
  sleep_awake_hours REAL,
  PRIMARY KEY (k, date)
);

CREATE TABLE sync_receipts (
  k BLOB NOT NULL REFERENCES tenants(k) ON DELETE CASCADE,
  id TEXT NOT NULL,
  received_at TEXT NOT NULL,
  source TEXT NOT NULL CHECK (source IN ('shortcut_base', 'shortcut_sleep', 'shortcut_watch', 'hae', 'rest', 'unknown')),
  segment TEXT NOT NULL CHECK (segment IN ('all', 'base', 'activity', 'active_kcal', 'exercise_min', 'rhr', 'hrv', 'stand', 'sleep', 'weight_kg', 'unknown')),
  http_status INTEGER NOT NULL CHECK (http_status IN (200, 400, 413, 415, 500)),
  error_code TEXT CHECK (error_code IN ('invalid_json', 'invalid_payload', 'unsupported_content_type', 'body_too_large', 'invalid_body', 'too_many_days', 'conflicting_values', 'internal_error')),
  received INTEGER,
  parsed INTEGER NOT NULL,
  written INTEGER NOT NULL,
  dropped INTEGER,
  drop_reasons TEXT NOT NULL DEFAULT '{}',
  PRIMARY KEY (k, id)
);

CREATE INDEX hosted_metric_expiry ON daily_metrics(date, k);
CREATE INDEX hosted_receipt_tenant ON sync_receipts(k, received_at DESC, id DESC);
CREATE INDEX hosted_receipt_expiry ON sync_receipts(received_at);
