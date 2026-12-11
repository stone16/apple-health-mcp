import { numericFields, shift } from "./db";
import { ingestErrorCode, ingestInput, latestResponse, mediaType, noStore, readBody } from "./http";
import { InputError, parseIngest, WatchColumnError, type IngestTally } from "./ingest";
import { handleMcp } from "./mcp";
import { receiptValues, type ReceiptError } from "./receipts";
import { activeTenant, createTenant, deleteTenant, hostedDatabase, InactiveTenant, purgeHosted,
  reserveRequest, tenantData } from "./hosted-db";

interface Limiter {
  limit(input: { key: string }): Promise<{ success: boolean }>;
}
interface Env {
  HOSTED_DB: D1Database;
  ISSUE_LIMIT: Limiter;
  AUTH_LIMIT: Limiter;
  TENANT_LIMIT: Limiter;
  MODE: string;
  ISSUANCE_ENABLED: string;
  RETENTION_DAYS: string;
  IDLE_DAYS: string;
  ISSUE_PER_DAY: string;
  MAX_TENANTS: string;
  TENANT_REQUESTS_PER_DAY: string;
}
const keys = new Set<keyof Env>(["HOSTED_DB", "ISSUE_LIMIT", "AUTH_LIMIT", "TENANT_LIMIT", "MODE",
  "ISSUANCE_ENABLED", "RETENTION_DAYS", "IDLE_DAYS", "ISSUE_PER_DAY", "MAX_TENANTS", "TENANT_REQUESTS_PER_DAY"]);
const metricFields = Object.keys(numericFields) as (keyof typeof numericFields)[];
const encoder = new TextEncoder();
const base64url = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const digest = async (token: string) => new Uint8Array(await crypto.subtle.digest("SHA-256", encoder.encode(token)));
const error = (message: string, status: number, headers?: HeadersInit) =>
  Response.json({ ok: false, error: message }, { status, headers });
const unauthorized = () => error("unauthorized", 401, { "WWW-Authenticate": "Bearer" });
const misconfigured = () => error("misconfigured", 503);
const rateLimited = () => error("rate_limited", 429, { "Retry-After": "60" });

function integer(raw: string, min: number, max: number) {
  if (typeof raw !== "string" || !/^[1-9][0-9]{0,2}$/.test(raw)) return;
  const value = Number(raw);
  return value >= min && value <= max ? value : undefined;
}

function settings(env: Env) {
  if (Object.keys(env).some(key => !keys.has(key as keyof Env)) || env.MODE !== "anonymous_hosted"
    || (env.ISSUANCE_ENABLED !== "true" && env.ISSUANCE_ENABLED !== "false")
    || typeof env.HOSTED_DB?.prepare !== "function" || typeof env.ISSUE_LIMIT?.limit !== "function"
    || typeof env.AUTH_LIMIT?.limit !== "function" || typeof env.TENANT_LIMIT?.limit !== "function") return;
  const retention = integer(env.RETENTION_DAYS, 1, 90);
  const idle = retention && integer(env.IDLE_DAYS, retention + 7, 180);
  const cap = integer(env.MAX_TENANTS, 1, 100);
  const issue = cap && integer(env.ISSUE_PER_DAY, 1, Math.min(20, cap));
  const quota = integer(env.TENANT_REQUESTS_PER_DAY, 1, 300);
  if (!retention || !idle || !cap || !issue || !quota) return;
  return { retention, idle, cap, issue, quota };
}

async function issueToken(request: Request, env: Env, config: NonNullable<ReturnType<typeof settings>>) {
  if (request.headers.has("Origin") || request.headers.get("Sec-Fetch-Site") === "cross-site") return error("origin_forbidden", 403);
  if (env.ISSUANCE_ENABLED !== "true") return error("issuance_closed", 503);
  if (!(await env.ISSUE_LIMIT.limit({ key: "issue" })).success) return rateLimited();
  const { text } = await readBody(request, 64);
  if (text.length || request.headers.has("Content-Type")) {
    if (mediaType(request) !== "application/json") return error("unsupported_content_type", 415);
    if (!/^\s*\{\s*\}\s*$/.test(text)) return error("invalid_payload", 400);
  }
  if (new URL(request.url).search) return error("invalid_payload", 400);
  if (!await hostedDatabase(env.HOSTED_DB)) return misconfigured();
  const token = "ahm_" + base64url(crypto.getRandomValues(new Uint8Array(32)));
  const expires_at = await createTenant(env.HOSTED_DB, await digest(token), config.idle, config.issue, config.cap);
  if (!expires_at) return error("issuance_closed", 503);
  return Response.json({ ok: true, token, expires_at, ingest_path: "/ingest", retention_days: config.retention }, { status: 201 });
}

async function ingest(request: Request, data: ReturnType<typeof tenantData>, retention: number) {
  const receivedAt = new Date().toISOString();
  const tally: IngestTally = { records: null };
  let parsed = 0;
  let written = 0;
  let code: ReceiptError | null = null;
  let response: Response;
  try {
    const { text } = await readBody(request);
    const { days, warnings } = parseIngest(ingestInput(text, mediaType(request)), tally);
    const metrics = days.map(day => ({ date: day.date, ...Object.fromEntries(metricFields
      .filter(field => typeof day[field] === "number").map(field => [field, day[field]])) }))
      .filter(day => Object.keys(day).length > 1);
    parsed = metrics.length;
    if (parsed > Math.min(retention, 30)) throw new InputError("too_many_days");
    if (days.some(day => day.notes !== undefined || day.sleep_raw !== undefined)) warnings.push("text_fields_discarded");
    written = await data.write(metrics);
    response = Response.json({ ok: true, written: parsed, actual_written: written, warnings });
  } catch (cause) {
    if (cause instanceof InactiveTenant) throw cause;
    code = ingestErrorCode(cause);
    const status = cause instanceof WatchColumnError ? 200 : code === "internal_error" ? 500
      : code === "body_too_large" ? 413 : code === "unsupported_content_type" ? 415 : 400;
    response = error(code, status);
  }
  const values = receiptValues(request, receivedAt, response.status, code, tally, parsed, written);
  if (await data.receipt(values)) response.headers.set("X-Sync-Receipt-Id", values[0]);
  return response;
}

const rpcMethods = new Set(["initialize", "notifications/initialized", "server/discover", "ping", "tools/list", "tools/call"]);
async function mcp(request: Request, data: Parameters<typeof handleMcp>[1]) {
  if (request.headers.has("Origin")) return error("origin_forbidden", 403);
  if (request.method !== "POST") return error("method_not_allowed", 405, { Allow: "POST" });
  if (mediaType(request) !== "application/json") return error("unsupported_content_type", 415);
  const { text } = await readBody(request);
  let call: { method?: unknown };
  try { call = JSON.parse(text); } catch { return error("invalid_json", 400); }
  // One quota reservation covers one RPC. In particular, subscriptions and legacy batches are excluded.
  if (typeof call?.method !== "string" || !rpcMethods.has(call.method)) return error("invalid_request", 400);
  const reply = await handleMcp(new Request(request.url, { method: "POST", headers: request.headers, body: text }), data);
  if (!reply.body) return reply;
  const body = await reply.text();
  function scrub(raw: string) {
    const packet = JSON.parse(raw);
    if (packet.error) packet.error = { code: packet.error.code, message: "Request failed" };
    if (packet.result?.isError) packet.result = { isError: true, content: [{ type: "text", text: "Tool request failed" }] };
    return JSON.stringify(packet);
  }
  const type = mediaType(reply);
  const sanitized = type === "application/json" ? scrub(body)
    : type === "text/event-stream" ? body.replace(/^data: (\{[^\n]*\})$/gm, (_, data) => "data: " + scrub(data))
      : reply.ok ? body : "Request failed";
  const headers = new Headers(reply.headers);
  headers.delete("Content-Length");
  return new Response(sanitized, { status: reply.status, headers });
}

async function route(request: Request, env: Env) {
  const config = settings(env);
  if (!config) return misconfigured();
  const db = env.HOSTED_DB;
  const url = new URL(request.url);
  const path = url.pathname;
  if (path === "/v1/tokens" && request.method === "POST") return issueToken(request, env, config);
  if (path === "/health" && request.method === "GET") {
    if (!(await env.AUTH_LIMIT.limit({ key: "health" })).success) return rateLimited();
    return await hostedDatabase(db) ? Response.json({ ok: true }) : misconfigured();
  }
  const bearer = /^Bearer (ahm_[A-Za-z0-9_-]{43})$/i.exec(request.headers.get("Authorization") ?? "")?.[1];
  if (!bearer?.startsWith("ahm_")) return unauthorized();
  const deleting = path === "/api/data" && request.method === "DELETE";
  if (!(await env.AUTH_LIMIT.limit({ key: deleting ? "delete" : "authenticate" })).success) return rateLimited();
  if (!await hostedDatabase(db)) return misconfigured();
  const key = await digest(bearer);
  if (deleting) return await deleteTenant(db, key) ? new Response(null, { status: 204 }) : unauthorized();
  const day = await reserveRequest(db, key, config.idle, config.quota);
  if (!day) return await activeTenant(db, key) ? error("daily_quota_exceeded", 429) : unauthorized();
  if (!(await env.TENANT_LIMIT.limit({ key: base64url(key) })).success) return rateLimited();
  const data = tenantData(db, key, config.retention);
  let response: Response;
  if (path === "/ingest" && request.method === "POST") {
    response = await ingest(request, data, config.retention);
  } else if (path === "/mcp") {
    response = await mcp(request, { ...data, today: () => day, hostedRetention: config.retention });
  } else if (path === "/api/sync-status" && request.method === "GET") {
    response = await data.status(url.searchParams);
  } else if ((path === "/api/latest.json" || path === "/api/latest.md") && request.method === "GET") {
    const raw = url.searchParams.get("days") ?? String(Math.min(7, config.retention));
    const days = Number(raw);
    if (!/^\d{1,2}$/.test(raw) || days < 1 || days > config.retention) return error("invalid_days", 400);
    response = latestResponse(path, days, await data.read(day, days));
  } else {
    return error("not_found", 404);
  }
  return await activeTenant(db, key) ? response : unauthorized();
}

export default {
  async fetch(request, env) {
    try {
      return noStore(await route(request, env));
    } catch (cause) {
      if (cause instanceof InactiveTenant) return noStore(unauthorized());
      if (cause instanceof InputError) {
        const code = ingestErrorCode(cause);
        return noStore(error(code, code === "body_too_large" ? 413 : 400));
      }
      return noStore(error("unavailable", 503));
    }
  },
  async scheduled(_controller, env) {
    const config = settings(env);
    if (config && await hostedDatabase(env.HOSTED_DB)) await purgeHosted(env.HOSTED_DB, config.retention);
  },
} satisfies ExportedHandler<Env>;
