import type { IngestTally } from "./ingest";

const sources = ["shortcut_base", "shortcut_sleep", "shortcut_watch", "hae", "rest", "unknown"];
const segments = ["all", "base", "activity", "active_kcal", "exercise_min", "rhr", "hrv", "stand", "sleep", "weight_kg", "unknown"];
export const retention = { max_rows: 200, max_days: 7 };
const cutoff = () => new Date(Date.now() - retention.max_days * 86400000).toISOString();
const receiptId = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

export type ReceiptError = "invalid_json" | "invalid_payload" | "unsupported_content_type"
  | "body_too_large" | "invalid_body" | "too_many_days" | "conflicting_values" | "internal_error";

function classify(value: string | null, allowed: string[]) {
  return value && allowed.includes(value) ? value : "unknown";
}

export function receiptValues(request: Request, receivedAt: string, status: number,
  error: ReceiptError | null, tally: IngestTally, parsed: number, written: number) {
  const dropReasons: Record<string, number> = {};
  let dropped = 0;
  const received = tally.rejected?.count ?? tally.records?.length ?? null;
  if (tally.rejected) {
    dropped = tally.rejected.count;
    dropReasons[tally.rejected.reason] = dropped;
  } else if (tally.records !== null) {
    for (const reason of tally.records) {
      const code = reason ?? (status === 500 ? "write_failed" : error ? "payload_rejected" : null);
      if (code) {
        dropReasons[code] = (dropReasons[code] ?? 0) + 1;
        dropped++;
      }
    }
  }
  const id = crypto.randomUUID();
  return [id, receivedAt, classify(request.headers.get("X-Sync-Source"), sources),
    classify(request.headers.get("X-Sync-Segment"), segments), status, error,
    received, parsed, written, received === null ? null : dropped, JSON.stringify(dropReasons)] as const;
}

export async function recordReceipt(db: D1Database, request: Request, receivedAt: string, status: number,
  error: ReceiptError | null, tally: IngestTally, parsed: number, written: number): Promise<string | undefined> {
  try {
    const values = receiptValues(request, receivedAt, status, error, tally, parsed, written);
    const id = values[0];
    await db.batch([
      db.prepare(`INSERT INTO sync_receipts
        (id, received_at, source, segment, http_status, error_code, received, parsed, written, dropped, drop_reasons)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
        .bind(...values),
      db.prepare(`DELETE FROM sync_receipts WHERE received_at <= ? OR rowid <=
        (SELECT rowid FROM sync_receipts ORDER BY rowid DESC LIMIT 1 OFFSET ?)`).bind(cutoff(), retention.max_rows),
    ]);
    return id;
  } catch {
    // Receipt storage is independent of the committed business write.
  }
}

export function receiptQuery(params: URLSearchParams) {
  const limit = params.get("limit") ?? "20";
  const id = params.get("id");
  const segment = params.get("segment");
  const reject = (error: string) => Response.json({ ok: false, error }, { status: 400 });
  if (!/^(?:[1-9]|[1-4][0-9]|50)$/.test(limit)) return reject("invalid_limit");
  if (id !== null && !receiptId.test(id)) return reject("invalid_id");
  if (segment !== null && !segments.includes(segment)) return reject("invalid_segment");
  return { limit: Number(limit), id, segment };
}

export async function syncStatus(db: D1Database, params: URLSearchParams) {
  const query = receiptQuery(params);
  if (query instanceof Response) return query;
  const { id, segment, limit } = query;
  const { results } = await db.prepare(`SELECT id, received_at, source, segment, http_status, error_code,
      received, parsed, written, dropped, drop_reasons FROM sync_receipts
    WHERE received_at > ? AND (? IS NULL OR id = ?) AND (? IS NULL OR segment = ?) ORDER BY rowid DESC LIMIT ?`)
    .bind(cutoff(), id, id, segment, segment, Number(limit)).all<{ drop_reasons: string; dropped: number | null }>();
  return receiptResponse(results);
}

export function receiptResponse(results: { drop_reasons: string; dropped: number | null }[]) {
  return Response.json({
    ok: true, retention,
    attempts: results.map(row => ({ ...row, drop_reasons: row.dropped === null ? null : JSON.parse(row.drop_reasons) })),
  });
}
