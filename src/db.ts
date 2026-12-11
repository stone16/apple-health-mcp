const baseNumericFields = {
  steps: [0, 200000],
  distance_km: [0, 500],
  active_kcal: [0, 20000],
  sleep_hours: [0, 24],
  weight_kg: [1, 500],
} as const;
const watchNumericFields = {
  exercise_min: [0, Infinity],
  stand_hours: [0, 24],
  resting_hr: [0, Infinity],
  hrv_ms: [0, Infinity],
  vo2_max: [0, Infinity],
  sleep_deep_hours: [0, Infinity],
  sleep_rem_hours: [0, Infinity],
  sleep_core_hours: [0, Infinity],
  sleep_awake_hours: [0, Infinity],
} as const;
export const numericFields = { ...baseNumericFields, ...watchNumericFields };
export const watchFields = Object.keys(watchNumericFields) as (keyof typeof watchNumericFields)[];
export const baseFields = [...Object.keys(baseNumericFields) as (keyof typeof baseNumericFields)[], "sleep_raw", "notes"] as const;
export const fields = [...baseFields, ...watchFields] as const;
export type Field = typeof fields[number];
export type Day = { date: string } & Partial<Record<Field, number | string>>;
export type Row = { date: string; updated_at: string } & Record<Field, number | string | null>;
export interface Env {
  DB: D1Database;
  HOSTED_DB?: unknown;
  MODE?: unknown;
  API_TOKEN?: string;
  INGEST_DIAGNOSTICS?: string;
  TIMEZONE?: string;
  ALLOWED_ORIGINS?: string;
  WEBHOOK_FORWARD_URL?: string;
}

export function shift(date: string, days: number): string {
  const d = new Date(date + "T00:00:00Z");
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

export function today(timeZone = "UTC", now = new Date()): string {
  const parts = new Intl.DateTimeFormat("en", {
    timeZone, year: "numeric", month: "2-digit", day: "2-digit",
  }).formatToParts(now);
  return ["year", "month", "day"].map(type => parts.find(part => part.type === type)!.value).join("-");
}

export function validDate(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value) || value < "2000-01-01") return false;
  const timestamp = Date.parse(value + "T00:00:00Z");
  return Number.isFinite(timestamp) && shift(value, 0) === value && value <= shift(today(), 1);
}

const upsert = `INSERT INTO daily_metrics (date, ${fields.join(", ")}, updated_at)
  VALUES (?, ${fields.map(() => "?").join(", ")}, ?)
  ON CONFLICT(date) DO UPDATE SET
    ${fields.map(field => `${field} = COALESCE(excluded.${field}, daily_metrics.${field})`).join(", ")},
    updated_at = excluded.updated_at
  WHERE ${fields.map(field => `(excluded.${field} IS NOT NULL AND excluded.${field} IS NOT daily_metrics.${field})`).join(" OR ")}`;

export async function write(db: D1Database, days: Day[]): Promise<number> {
  if (!days.length) return 0;
  const now = new Date().toISOString();
  const results = await db.batch(days.map(day => db.prepare(upsert).bind(day.date, ...fields.map(field => day[field] ?? null), now)));
  return results.reduce((total, result) => total + result.meta.changes, 0);
}

export async function windowRows(db: D1Database, end: string, days: number): Promise<Row[]> {
  const { results } = await db.prepare("SELECT * FROM daily_metrics WHERE date BETWEEN ? AND ? ORDER BY date DESC")
    .bind(shift(end, 1 - days), end).all<Row>();
  return results;
}

export function mean(values: number[]): number | null {
  if (!values.length) return null;
  const sum = values.reduce((total, value) => total + value, 0);
  // Keep the existing arithmetic for ordinary samples, with an overflow-safe
  // mean for the new quantities that have no arbitrary upper bound.
  return Number.isFinite(sum) ? sum / values.length
    : values.reduce((average, value, i) => average + (value - average) / (i + 1), 0);
}

export function average(rows: Row[], field: keyof typeof numericFields) {
  const values = rows.map(row => row[field]).filter((value): value is number => typeof value === "number");
  return { average: mean(values), count: values.length };
}
