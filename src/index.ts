import { timingSafeEqual } from "node:crypto";
import { fields, today, windowRows, write, type Env } from "./db";
import { InputError, parseIngest } from "./ingest";
import { handleMcp } from "./mcp";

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

async function readBody(request: Request) {
  if (Number(request.headers.get("content-length")) > limit) throw new InputError("body_too_large");
  const reader = request.body?.getReader();
  if (!reader) return "";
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
    return text + decoder.decode();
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

async function protectedRoute(request: Request, url: URL, env: Env, ctx: ExecutionContext) {
  const denied = await authenticate(request, env.API_TOKEN);
  if (denied) return denied;
  if (url.pathname === "/mcp") {
    const origin = request.headers.get("Origin");
    const allowed = (env.ALLOWED_ORIGINS ?? "").split(",").map(value => value.trim()).filter(Boolean);
    if (origin !== null && !allowed.includes(origin)) return error("origin_forbidden", 403);
    return handleMcp(request, env);
  }
  if (request.method === "POST" && url.pathname === "/ingest") {
    const contentType = request.headers.get("Content-Type")?.split(";")[0].trim().toLowerCase();
    const body = await readBody(request);
    let input: unknown = body;
    if (body.trim() && contentType === "application/json") {
      try { input = JSON.parse(body); } catch { return error("invalid_json", 400); }
      if (typeof input === "string") return error("invalid_payload", 400);
    } else if (body.trim() && contentType !== "text/plain") {
      return error("unsupported_content_type", 415);
    }
    const { days, warnings } = parseIngest(input);
    await write(env.DB, days);
    if (days.length && env.WEBHOOK_FORWARD_URL) ctx.waitUntil(forward(env.WEBHOOK_FORWARD_URL, days.length));
    return Response.json({ ok: true, written: days.length, warnings });
  }
  if (request.method === "GET" && ["/api/latest.json", "/api/latest.md"].includes(url.pathname)) {
    const raw = url.searchParams.get("days") ?? "7";
    const days = Number(raw);
    if (!/^\d{1,2}$/.test(raw) || days < 1 || days > 90) return error("invalid_days", 400);
    const rows = await windowRows(env.DB, today(env.TIMEZONE), days);
    if (url.pathname.endsWith(".json")) return Response.json({ days, rows });
    const columns = ["date", ...fields, "updated_at"] as const;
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
    let response: Response;
    try {
      response = await protectedRoute(request, url, env, ctx);
    } catch (cause) {
      response = cause instanceof InputError ? error(cause.message, cause.message === "body_too_large" ? 413 : 400)
        : error("internal_error", 500);
    }
    const headers = new Headers(response.headers);
    headers.set("Cache-Control", "no-store");
    return new Response(response.body, { status: response.status, headers });
  },
} satisfies ExportedHandler<Env>;
