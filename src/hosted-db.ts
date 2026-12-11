import { numericFields, shift, type Day, type Row } from "./db";
import { InputError } from "./ingest";
import { receiptQuery, receiptResponse, retention } from "./receipts";

const fields = Object.keys(numericFields) as (keyof typeof numericFields)[];
const projection = ["date", ...fields, "updated_at"].map(column => "m." + column).join(", ");
const receiptColumns = "id, received_at, source, segment, http_status, error_code, received, parsed, written, dropped, drop_reasons";
const active = "SELECT k FROM tenants WHERE k = ? AND expires_at > unixepoch()";
const utcBounds = "BETWEEN date('now', ?) AND date('now')";
const receiptCutoff = `strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '-${retention.max_days} days')`;

export class InactiveTenant extends Error {}

export async function hostedDatabase(db: D1Database) {
  try {
    return await db.prepare(`SELECT 1 FROM hosted_deployment
      WHERE kind = 'anonymous_hosted' AND version = 1
        AND NOT EXISTS (SELECT 1 FROM sqlite_schema WHERE name = 'd1_migrations')
        AND (SELECT count(*) FROM sqlite_schema WHERE type = 'table'
          AND name IN ('tenants', 'daily_metrics', 'sync_receipts', 'issuance_budget', 'hosted_assertion')) = 5`).first() !== null;
  } catch {
    return false;
  }
}

export async function createTenant(db: D1Database, key: Uint8Array, idleDays: number, perDay: number, maxTenants: number) {
  return db.prepare(`INSERT INTO tenants (k, expires_at, quota_day)
    SELECT ?, unixepoch() + ?, date('now') FROM issuance_budget
    WHERE singleton = 1 AND (day < date('now') OR (day = date('now') AND issued < ?))
      AND NOT EXISTS (SELECT 1 FROM tenants LIMIT 1 OFFSET ?)
    RETURNING strftime('%Y-%m-%dT%H:%M:%SZ', expires_at, 'unixepoch') AS expires_at`)
    .bind(key, idleDays * 86400, perDay, maxTenants - 1).first<string>("expires_at");
}

export function reserveRequest(db: D1Database, key: Uint8Array, idleDays: number, quota: number) {
  return db.prepare(`UPDATE tenants SET used = CASE WHEN quota_day = date('now') THEN used + 1 ELSE 1 END,
      quota_day = date('now'), expires_at = max(expires_at, unixepoch() + ?)
    WHERE k = ? AND expires_at > unixepoch()
      AND (quota_day < date('now') OR (quota_day = date('now') AND used < ?))
    RETURNING date('now') AS today`).bind(idleDays * 86400, key, quota).first<string>("today");
}

export async function activeTenant(db: D1Database, key: Uint8Array) {
  return await db.prepare(`SELECT 1 FROM (${active})`).bind(key).first() !== null;
}

export async function deleteTenant(db: D1Database, key: Uint8Array) {
  return await db.prepare("DELETE FROM tenants WHERE k = ? AND expires_at > unixepoch() RETURNING 1").bind(key).first() !== null;
}

export function tenantData(db: D1Database, key: Uint8Array, retentionDays: number) {
  const modifier = `-${retentionDays - 1} days`;
  const clearCheck = db.prepare("DELETE FROM hosted_assertion");
  async function read(end: string, days: number) {
    try {
      const { results } = await db.prepare(`SELECT ${projection}, NULL AS notes, NULL AS sleep_raw
        FROM daily_metrics m JOIN tenants t ON t.k = m.k
        WHERE m.k = ? AND t.expires_at > unixepoch()
          AND m.date BETWEEN max(?, date('now', ?)) AND min(?, date('now'))
        ORDER BY m.date DESC`).bind(key, shift(end, 1 - days), modifier, end).all<Row>();
      return results;
    } catch {
      throw new Error("internal_error");
    }
  }

  async function write(days: Day[]) {
    if (!days.length) return 0;
    const dates = days.map(day => day.date).sort();
    const range = (start: string, end: string) => db.prepare(`SELECT ? ${utcBounds} AND ? <= date('now') AS valid`)
      .bind(start, modifier, end).first<number>("valid");
    const check = () => db.prepare(`INSERT INTO hosted_assertion
      SELECT EXISTS (${active}) AND ? ${utcBounds} AND ? <= date('now')`)
      .bind(key, dates[0], modifier, dates.at(-1)!);
    try {
      const results = await db.batch([
        check(), clearCheck,
        db.prepare(`DELETE FROM daily_metrics WHERE k = ? AND date < date('now', ?)`).bind(key, modifier),
        ...days.map(day => db.prepare(`INSERT INTO daily_metrics (k, date, ${fields.join(", ")}, updated_at)
          SELECT k, ?, ${fields.map(() => "?").join(", ")}, strftime('%Y-%m-%dT%H:%M:%fZ', 'now') FROM (${active}) WHERE 1
          ON CONFLICT(k, date) DO UPDATE SET updated_at = excluded.updated_at,
            ${fields.map(field => `${field} = COALESCE(excluded.${field}, daily_metrics.${field})`).join(", ")}
          WHERE ${fields.map(field => `(excluded.${field} IS NOT NULL AND excluded.${field} IS NOT daily_metrics.${field})`).join(" OR ")}`)
          .bind(day.date, ...fields.map(field => day[field] ?? null), key)),
        // The final guard rolls back the entire batch if time advances across
        // expiry or midnight during the preceding statements.
        check(), clearCheck,
      ]);
      return results.slice(3, -2).reduce((total, result) => total + result.meta.changes, 0);
    } catch {
      if (!await activeTenant(db, key)) throw new InactiveTenant("unauthorized");
      if (!await range(dates[0], dates.at(-1)!)) throw new InputError("invalid_payload");
      throw new Error("internal_error");
    }
  }

  async function receipt(values: readonly (string | number | null)[]) {
    try {
      const [id] = values;
      const results = await db.batch([
        db.prepare(`INSERT INTO sync_receipts (k, ${receiptColumns})
          SELECT k, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ? FROM (${active})`).bind(...values, key),
        db.prepare(`DELETE FROM sync_receipts WHERE k = ? AND EXISTS (${active}) AND received_at <= ${receiptCutoff}`)
          .bind(key, key),
        db.prepare(`DELETE FROM sync_receipts WHERE k = ? AND EXISTS (${active}) AND (received_at, id) <=
          (SELECT received_at, id FROM sync_receipts WHERE k = ? ORDER BY received_at DESC, id DESC LIMIT 1 OFFSET ?)`)
          .bind(key, key, key, retention.max_rows),
        db.prepare(`SELECT id FROM sync_receipts WHERE k = ? AND id = ? AND EXISTS (${active})`).bind(key, id, key),
        db.prepare(`INSERT INTO hosted_assertion SELECT EXISTS (${active})`).bind(key),
        clearCheck,
      ]);
      return results[3].results.length > 0;
    } catch {
      // Receipt failure leaves the committed health write intact.
      return false;
    }
  }

  async function status(params: URLSearchParams) {
    const query = receiptQuery(params);
    if (query instanceof Response) return query;
    const byId = query.id === null ? "" : "AND id = ?";
    const bySegment = query.segment === null ? "" : "AND segment = ?";
    const filters = [query.id, query.segment].filter(value => value !== null);
    const { results } = await db.prepare(`SELECT ${receiptColumns} FROM sync_receipts
      WHERE k = ? AND EXISTS (${active}) AND received_at > ${receiptCutoff} ${byId} ${bySegment}
      ORDER BY received_at DESC, id DESC LIMIT ?`).bind(key, key, ...filters, query.limit)
      .all<{ drop_reasons: string; dropped: number | null }>();
    return receiptResponse(results);
  }

  return { read, write, receipt, status };
}

export async function purgeHosted(db: D1Database, days: number) {
  await db.batch([
    db.prepare(`DELETE FROM tenants WHERE k IN
      (SELECT k FROM tenants WHERE expires_at <= unixepoch() ORDER BY expires_at, k LIMIT 10)`),
    db.prepare(`DELETE FROM daily_metrics WHERE rowid IN
      (SELECT rowid FROM daily_metrics WHERE date < date('now', ?) ORDER BY date, k LIMIT 500)`).bind(`-${days - 1} days`),
    db.prepare(`DELETE FROM sync_receipts WHERE rowid IN
      (SELECT rowid FROM sync_receipts WHERE received_at <= ${receiptCutoff} ORDER BY received_at LIMIT 500)`),
  ]);
}
