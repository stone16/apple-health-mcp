import { timingSafeEqual } from "node:crypto";
import { baseFields, watchFields, today, windowRows, write, type Env } from "./db";
import { InputError, parseIngest, WatchColumnError, type IngestTally } from "./ingest";
import { handleMcp } from "./mcp";
import { recordReceipt, syncStatus, type ReceiptError } from "./receipts";

const limit = 256 * 1024;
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

const mediaType = (request: Request) => request.headers.get("Content-Type")?.split(";")[0].trim().toLowerCase();

function ingestErrorCode(cause: unknown): ReceiptError {
  if (!(cause instanceof InputError)) return "internal_error";
  switch (cause.message) {
    case "body_too_large": return "body_too_large";
    case "invalid_body":
    case "invalid_json":
    case "unsupported_content_type":
    case "too_many_days": return cause.message;
    default: return cause.message.startsWith("conflicting_") ? "conflicting_values" : "invalid_payload";
  }
}

async function readBody(request: Request) {
  if (Number(request.headers.get("content-length")) > limit) throw new InputError("body_too_large");
  const reader = request.body?.getReader();
  if (!reader) return { text: "", bytes: 0 };
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let bytes = 0;
  let text = "";
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > limit) throw new InputError("body_too_large");
      text += decoder.decode(value, { stream: true });
    }
    return { text: text + decoder.decode(), bytes };
  } catch (cause) {
    await reader.cancel().catch(() => {});
    throw cause instanceof InputError ? cause : new InputError("invalid_body");
  }
}

async function forward(url: string, written: number) {
  try {
    if (new URL(url).protocol !== "https:") return;
    await fetch(url, {
      method: "POST", redirect: "error", signal: AbortSignal.timeout(5000),
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ event: "health.ingested", written }),
    });
  } catch {
    // Forwarding is best-effort and the receiver URL can contain a credential.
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
    const contentType = mediaType(request);
    const { text: body, bytes } = await readBody(request);
    if (diagnostics) diagnostics.bodyLength = bytes;
    let input: unknown = body;
    if (body.trim() && contentType === "application/json") {
      try { input = JSON.parse(body); } catch { throw new InputError("invalid_json"); }
      if (typeof input === "string") throw new InputError("invalid_payload");
    } else if (body.trim() && contentType !== "text/plain") {
      throw new InputError("unsupported_content_type");
    }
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
  const denied = await authenticate(request, env.API_TOKEN);
  if (denied) {
    if (diagnostics) diagnostics.errorCode = denied.status === 401 ? "unauthorized" : "token_unconfigured";
    return denied;
  }
  if (url.pathname === "/mcp") {
    const origin = request.headers.get("Origin");
    const allowed = (env.ALLOWED_ORIGINS ?? "").split(",").map(value => value.trim()).filter(Boolean);
    if (origin !== null && !allowed.includes(origin)) return error("origin_forbidden", 403);
    return handleMcp(request, env);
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
    if (url.pathname.endsWith(".json")) return Response.json({ days, rows });
    const columns = ["date", ...baseFields, "updated_at", ...watchFields] as const;
    const cell = (value: unknown) => String(value ?? "").replace(/[&<>|\\`*_!\[\]~]/g, char => `&#${char.charCodeAt(0)};`).replace(/[\r\n]+/g, " ");
    const line = (values: unknown[]) => "| " + values.map(cell).join(" | ") + " |";
    return new Response(["| " + columns.join(" | ") + " |", line(columns.map(() => "---")),
      ...rows.map(row => line(columns.map(column => row[column])))].join("\n") + "\n",
    { headers: { "Content-Type": "text/markdown; charset=utf-8", "X-Content-Type-Options": "nosniff" } });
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
    const headers = new Headers(response.headers);
    headers.set("Cache-Control", "no-store");
    return new Response(response.body, { status: response.status, headers });
  },
} satisfies ExportedHandler<Env>;
