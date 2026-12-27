import { timingSafeEqual } from "node:crypto";
import { today, windowRows, write, type Env } from "./db";
import { InputError, parseIngest, WatchColumnError, type IngestTally } from "./ingest";
import { handleMcp } from "./mcp";
import { recordReceipt, syncStatus, type ReceiptError } from "./receipts";
import { ingestErrorCode, ingestInput, latestResponse, mediaType, noStore, readBody } from "./http";

const encoder = new TextEncoder();
const error = (message: string, status: number, headers?: HeadersInit) =>
  Response.json({ ok: false, error: message }, { status, headers });

async function authenticate(request: Request, secret?: string) {
  if (!secret || secret.length < 32 || !/^[A-Za-z0-9._~+/=-]+$/.test(secret)) return error("token_unconfigured", 500);
  const candidate = /^Bearer ([A-Za-z0-9._~+/=-]+)$/i.exec(request.headers.get("Authorization") ?? "")?.[1];
  if (candidate) {
    const digests = await Promise.all([candidate, secret].map(value => crypto.subtle.digest("SHA-256", encoder.encode(value))));
    if (timingSafeEqual(new Uint8Array(digests[0]), new Uint8Array(digests[1]))) return;
  }
  return error("unauthorized", 401, { "WWW-Authenticate": "Bearer" });
}

type IngestErrorCode = ReceiptError | "unauthorized" | "token_unconfigured";

interface IngestDiagnostics {
  contentType: "application/json" | "text/plain" | "missing" | "other";
  bodyLength: number | null;
  parsedRows: number | null;
  errorCode: IngestErrorCode | null;
}

function isAllowedForwardUrl(raw: string): boolean {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return false;
  }
  if (url.protocol !== "https:") return false;
  const host = url.hostname.toLowerCase().replace(/\.+$/, "");
  if (!host || host === "localhost" || host.endsWith(".localhost") || host.endsWith(".internal")) return false;
  // URL canonicalizes IPv6 literals and normalizes IPv4 to dotted decimal.
  if (host.startsWith("[")) {
    return host !== "[::]" && host !== "[::1]" && !host.startsWith("[::ffff:")
      && !/^\[(?:fe[89ab][0-9a-f]|f[cd][0-9a-f]{2}):/.test(host);
  }
  if (!/^\d+\.\d+\.\d+\.\d+$/.test(host)) return true;
  const [a, b] = host.split(".").map(Number);
  return !(a === 0 || a === 10 || a === 127 || (a === 100 && b >= 64 && b <= 127)
    || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168));
}

async function forward(url: string, written: number) {
  if (!isAllowedForwardUrl(url)) {
    console.warn({ event: "forward_failed", error: "destination_not_allowed" });
    return;
  }
  try {
    // At this compatibility date Workers refuse redirect: "error" before anything is sent.
    const { ok, status } = await fetch(url, {
      method: "POST", redirect: "manual", signal: AbortSignal.timeout(5000),
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ event: "health.ingested", written }),
    });
    if (!ok) console.warn({ event: "forward_failed", status });
  } catch (cause) {
    // Forwarding is best-effort. The receiver URL can contain a credential, so log only the error's name.
    console.warn({ event: "forward_failed", error: cause instanceof Error ? cause.name : "unknown" });
  }
}

async function ingest(request: Request, env: Env, ctx: ExecutionContext, diagnostics?: IngestDiagnostics) {
  const receivedAt = new Date().toISOString();
  const tally: IngestTally = { records: null };
  let parsed = 0;
  let written = 0;
  let code: ReceiptError | null = null;
  let response: Response;
  try {
    const { text: body, bytes } = await readBody(request);
    if (diagnostics) diagnostics.bodyLength = bytes;
    const input = ingestInput(body, mediaType(request));
    const { days, warnings } = parseIngest(input, tally);
    parsed = days.length;
    if (diagnostics) diagnostics.parsedRows = parsed;
    written = await write(env.DB, days);
    if (parsed && env.WEBHOOK_FORWARD_URL) ctx.waitUntil(forward(env.WEBHOOK_FORWARD_URL, parsed));
    response = Response.json({ ok: true, written: parsed, warnings });
  } catch (cause) {
    code = ingestErrorCode(cause);
    if (diagnostics) diagnostics.errorCode = code;
    // Versioned Watch clients can proceed to the next independent POST after a business rejection.
    const status = cause instanceof WatchColumnError ? 200 : code === "internal_error" ? 500 : code === "body_too_large" ? 413
      : code === "unsupported_content_type" ? 415 : 400;
    response = error(cause instanceof InputError ? cause.message : code, status);
  }
  const id = await recordReceipt(env.DB, request, receivedAt, response.status, code, tally, parsed, written);
  if (id) response.headers.set("X-Sync-Receipt-Id", id);
  return response;
}

async function protectedRoute(request: Request, url: URL, env: Env, ctx: ExecutionContext, diagnostics?: IngestDiagnostics) {
  if (env.MODE !== undefined || env.HOSTED_DB !== undefined || !env.DB) return error("token_unconfigured", 500);
  const denied = await authenticate(request, env.API_TOKEN);
  if (denied) {
    if (diagnostics) diagnostics.errorCode = denied.status === 401 ? "unauthorized" : "token_unconfigured";
    return denied;
  }
  if (!await env.DB.prepare(`SELECT 1 FROM pragma_table_info('daily_metrics')
    WHERE name = 'date' AND pk = 1
      AND NOT EXISTS (SELECT 1 FROM sqlite_schema WHERE name = 'hosted_deployment')`).first()) {
    return error("token_unconfigured", 500);
  }
  if (url.pathname === "/mcp") {
    const origin = request.headers.get("Origin");
    const allowed = (env.ALLOWED_ORIGINS ?? "").split(",").map(value => value.trim()).filter(Boolean);
    if (origin !== null && !allowed.includes(origin)) return error("origin_forbidden", 403);
    return handleMcp(request, {
      today: () => today(env.TIMEZONE),
      read: (end, days) => windowRows(env.DB, end, days),
      write: days => write(env.DB, days),
    });
  }
  if (request.method === "POST" && url.pathname === "/ingest") {
    return ingest(request, env, ctx, diagnostics);
  }
  if (request.method === "GET" && url.pathname === "/api/sync-status") {
    return syncStatus(env.DB, url.searchParams);
  }
  if (request.method === "GET" && ["/api/latest.json", "/api/latest.md"].includes(url.pathname)) {
    const raw = url.searchParams.get("days") ?? "7";
    const days = Number(raw);
    if (!/^\d{1,2}$/.test(raw) || days < 1 || days > 90) return error("invalid_days", 400);
    const rows = await windowRows(env.DB, today(env.TIMEZONE), days);
    return latestResponse(url.pathname, days, rows);
  }
  return error("not_found", 404);
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    if (request.method === "GET" && url.pathname === "/health") return Response.json({ ok: true });
    let diagnostics: IngestDiagnostics | undefined;
    if (env.INGEST_DIAGNOSTICS === "1" && request.method === "POST" && url.pathname === "/ingest") {
      const type = mediaType(request);
      const contentType = type === "application/json" || type === "text/plain" ? type : type === undefined ? "missing" : "other";
      diagnostics = { contentType, bodyLength: null, parsedRows: null, errorCode: null };
    }
    let response: Response;
    try {
      response = await protectedRoute(request, url, env, ctx, diagnostics);
    } catch (cause) {
      if (diagnostics) diagnostics.errorCode = ingestErrorCode(cause);
      response = cause instanceof InputError ? error(cause.message, cause.message === "body_too_large" ? 413 : 400)
        : error("internal_error", 500);
    }
    if (diagnostics) console.log({ status: response.status, ...diagnostics });
    return noStore(response);
  },
} satisfies ExportedHandler<Env>;
