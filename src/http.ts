import { baseFields, watchFields, type Row } from "./db";
import { InputError } from "./ingest";
import type { ReceiptError } from "./receipts";

export const mediaType = (request: Pick<Request, "headers">) => request.headers.get("Content-Type")?.split(";")[0].trim().toLowerCase();

export function ingestErrorCode(cause: unknown): ReceiptError {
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

export async function readBody(request: Request, limit = 256 * 1024) {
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

export function ingestInput(body: string, contentType?: string): unknown {
  let input: unknown = body;
  if (body.trim() && contentType === "application/json") {
    try { input = JSON.parse(body); } catch { throw new InputError("invalid_json"); }
    if (typeof input === "string") throw new InputError("invalid_payload");
  } else if (body.trim() && contentType !== "text/plain") {
    throw new InputError("unsupported_content_type");
  }
  return input;
}

export function latestResponse(pathname: string, days: number, rows: Row[]) {
  if (pathname.endsWith(".json")) return Response.json({ days, rows });
  const columns = ["date", ...baseFields, "updated_at", ...watchFields] as const;
  const cell = (value: unknown) => String(value ?? "").replace(/[&<>|\\`*_!\[\]~]/g, char => `&#${char.charCodeAt(0)};`).replace(/[\r\n]+/g, " ");
  const line = (values: unknown[]) => "| " + values.map(cell).join(" | ") + " |";
  return new Response(["| " + columns.join(" | ") + " |", line(columns.map(() => "---")),
    ...rows.map(row => line(columns.map(column => row[column])))].join("\n") + "\n",
  { headers: { "Content-Type": "text/markdown; charset=utf-8", "X-Content-Type-Options": "nosniff" } });
}

export function noStore(response: Response) {
  const headers = new Headers(response.headers);
  headers.set("Cache-Control", "no-store");
  return new Response(response.body, { status: response.status, headers });
}
