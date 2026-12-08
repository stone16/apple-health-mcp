CREATE TABLE daily_metrics (
  date TEXT PRIMARY KEY NOT NULL CHECK (length(date) = 10),
  steps INTEGER,
  distance_km REAL,
  active_kcal REAL,
  sleep_hours REAL,
  sleep_raw TEXT,
  weight_kg REAL,
  notes TEXT,
  updated_at TEXT NOT NULL
);
