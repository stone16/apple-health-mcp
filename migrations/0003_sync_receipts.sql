CREATE TABLE IF NOT EXISTS sync_receipts (
  id TEXT PRIMARY KEY NOT NULL,
  received_at TEXT NOT NULL,
  source TEXT NOT NULL CHECK (source IN ('shortcut_base', 'shortcut_sleep', 'shortcut_watch', 'hae', 'rest', 'unknown')),
  segment TEXT NOT NULL CHECK (segment IN ('all', 'base', 'activity', 'active_kcal', 'exercise_min', 'rhr', 'hrv', 'stand', 'sleep', 'weight_kg', 'unknown')),
  http_status INTEGER NOT NULL CHECK (http_status IN (200, 400, 413, 415, 500)),
  error_code TEXT CHECK (error_code IN ('invalid_json', 'invalid_payload', 'unsupported_content_type', 'body_too_large', 'invalid_body', 'too_many_days', 'conflicting_values', 'internal_error')),
  received INTEGER,
  parsed INTEGER NOT NULL,
  written INTEGER NOT NULL,
  dropped INTEGER,
  drop_reasons TEXT NOT NULL DEFAULT '{}'
);
