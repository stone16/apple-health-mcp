import { applyD1Migrations, createExecutionContext, env, waitOnExecutionContext } from "cloudflare:test";
import { afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import worker from "../src/index";
import type { Env } from "../src/db";
import { parseIngest } from "../src/ingest";

const bindings = {
  DB: env.DB as D1Database,
  ALLOWED_ORIGINS: "https://allowed.example",
  TIMEZONE: "Asia/Singapore",
  API_TOKEN: "synthetic-test-token-for-local-workerd-only",
};
const auth = { authorization: `Bearer ${bindings.API_TOKEN}` };
const req = (path: string, init?: RequestInit, overrides?: Partial<Env>, ctx = createExecutionContext()) =>
  worker.fetch(new Request("https://worker.example" + path, init), { ...bindings, ...overrides }, ctx);
const ingest = (payload: unknown, headers = auth) => req("/ingest", {
  method: "POST", headers: { ...headers, "content-type": "application/json" }, body: JSON.stringify(payload),
});
const sample = "2001-02-03";

beforeAll(async () => {
  await applyD1Migrations(bindings.DB, env.MIGRATIONS);
  await applyD1Migrations(bindings.DB, env.MIGRATIONS);
  await (env.SCHEMA_DB as D1Database).exec((env.SCHEMA as string).replace(/\s+/g, " ").trim());
});
beforeEach(async () => { await bindings.DB.exec("DELETE FROM daily_metrics"); });
afterEach(() => { vi.restoreAllMocks(); vi.useRealTimers(); });

it("creates the same sqlite_master from source schema and repeatable migrations", async () => {
  const catalog = (db: D1Database) => db.prepare(
    "SELECT type,name,tbl_name,sql FROM sqlite_master WHERE tbl_name = 'daily_metrics' ORDER BY name",
  ).all();
  const schema = (await catalog(env.SCHEMA_DB)).results;
  const migration = (await catalog(bindings.DB)).results;
  expect(migration).toHaveLength(2);
  const normalize = (rows: typeof migration) => rows.map(row => ({ ...row, sql: String(row.sql).replace(/\s+/g, " ") }));
  expect(normalize(migration)).toEqual(normalize(schema));
});

it("authenticates before route dispatch or body size, with no protected caching or CORS", async () => {
  expect(await (await req("/health")).text()).toBe('{"ok":true}');
  for (const [path, init] of [
    ["/health", { method: "HEAD" }],
    ["/unknown", { headers: { authorization: "Bearer short" } }],
    [`/mcp?token=${bindings.API_TOKEN}`, { headers: { authorization: "Basic ZmFrZQ==" } }],
    ["/ingest", { method: "POST", body: "x".repeat(270000) }],
  ] as [string, RequestInit][]) {
    const response = await req(path, init);
    expect(response.status).toBe(401);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(response.headers.has("access-control-allow-origin")).toBe(false);
  }
  expect((await req("/health", { method: "POST", headers: auth })).status).toBe(404);
  expect((await req("/unknown", { headers: auth }, { API_TOKEN: undefined })).status).toBe(500);
  expect((await req("/unknown", { headers: auth }, { API_TOKEN: "short" })).status).toBe(500);
  expect((await ingest("x".repeat(270000))).status).toBe(413);
});

it("applies atomic sparse writes, preserves zeros, and keeps replays unchanged", async () => {
  const results = await Promise.all([ingest({ date: sample, steps: 0 }), ingest({ date: sample, weight_kg: 42 })]);
  expect(results.map(response => response.status)).toEqual([200, 200]);
  const get = () => bindings.DB.prepare("SELECT * FROM daily_metrics").first();
  const original = await get();
  expect(original).toMatchObject({ steps: 0, weight_kg: 42 });
  expect((await ingest([{ date: sample, steps: 0, weight_kg: null }, { date: "2001-02-30", steps: 5 }])).status).toBe(400);
  expect((await ingest({ days: [{ date: sample, steps: 0, weight_kg: "" }] })).status).toBe(200);
  expect(await get()).toEqual(original);
  expect(await (await ingest({ date: sample })).json()).toEqual({ ok: true, written: 0, warnings: [] });
  expect(await (await req("/ingest", { method: "POST", headers: auth })).json()).toEqual({ ok: true, written: 0, warnings: [] });
  expect(await (await ingest({ lines: " \n" })).json()).toEqual({ ok: true, written: 0, warnings: [] });
});

it("distinguishes a zero-row Shortcut upload from accepted source-local days", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-12-09T00:00:00Z"));
  const latest = async () => (await req("/api/latest.json?days=90", { headers: auth })).json();
  const upload = (date: string) => ingest({ lines: `steps|${date}|1\ndistance_km|${date}|0.25` });
  expect(await (await ingest({ lines: " " })).json()).toEqual({ ok: true, written: 0, warnings: [] });
  expect(await latest()).toEqual({ days: 90, rows: [] });
  for (const date of ["2026-02-30", "2026/2/30", "2026年12月8日 25:00", "12/8/2026",
    "Dec 8, 2026 at 0:37 AM", "2026-12-08T00:37:00"]) {
    const response = await upload(date);
    expect(response.status, date).toBe(400);
    expect(await response.json()).toEqual({ ok: false, error: "invalid_payload" });
  }
  expect(await latest()).toEqual({ days: 90, rows: [] });
  const formats = ["2026-12-08T00:37:00+08:00", "2026-12-08", "2026/12/8",
    "2026年12月8日 10:37", "Dec 8, 2026 at 10:37\u202fAM"];
  for (const date of formats) {
    const response = await upload(date);
    expect(response.status, date).toBe(200);
    expect(await response.json()).toEqual({ ok: true, written: 1, warnings: [] });
  }
  const { rows } = await latest();
  expect(rows).toHaveLength(1);
  expect(rows[0]).toMatchObject({ date: "2026-12-08", steps: 1, distance_km: 0.25 });
});

it("reads the same Singapore calendar window in JSON and Markdown", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2025-02-09T17:00:00Z"));
  expect((await ingest([
    { date: "2025-02-03", steps: 12 },
    { date: "2025-02-04", steps: 34 },
    { date: "2025-02-10", steps: 56, notes: "<tag>|synthetic" },
  ])).status).toBe(200);
  const { days, rows } = await (await req("/api/latest.json", { headers: auth })).json();
  expect(days).toBe(7);
  expect(rows.map(row => row.date)).toEqual(["2025-02-10", "2025-02-04"]);
  const md = await (await req("/api/latest.md", { headers: auth })).text();
  expect(md.split("\n")[0]).toBe("| date | steps | distance_km | active_kcal | sleep_hours | weight_kg | sleep_raw | notes | updated_at |");
  expect(md).toContain("| 2025-02-10 | 56 |");
  expect(md).toContain("| 2025-02-04 | 34 |");
  expect(md).toContain("&#60;tag&#62;&#124;synthetic");
  expect(md).not.toContain("2025-02-03");
  expect((await req("/api/latest.md?days=91", { headers: auth })).status).toBe(400);
});

it("parses HAE v2 totals, same-day duplicates, units and local calendar dates", async () => {
  const date = "2001-02-03 23:30:00 -0800";
  const metric = (name, units, qty) => ({ name, units, data: [{ date, qty }] });
  const metrics = [
    metric("Step Count", "count", 0), metric("step_count", "count", 0),
    metric("walking_running_distance", "mi", 1), metric("active_energy", "kJ", 418.4),
    metric("weight_body_mass", "lb", 100),
    { name: "sleep_analysis", units: "hr", data: [{ date, totalSleep: 7, core: 5, rem: 2 }] },
  ];
  expect((await ingest({ data: { metrics } })).status).toBe(200);
  expect(await bindings.DB.prepare("SELECT * FROM daily_metrics").first()).toMatchObject({
    date: sample, steps: 0, distance_km: 1.609344, active_kcal: 100, weight_kg: 45.359237, sleep_hours: 7,
  });
  expect((await ingest({ data: { metrics: [...metrics, metric("step_count", "count", 1)] } })).status).toBe(400);
  expect(parseIngest("steps|2001-02-03T00:30:00+08:00|8,123\ndistance_km|2001-02-04|6,25").days)
    .toEqual([{ date: sample, steps: 8123 }, { date: "2001-02-04", distance_km: 6.25 }]);
  expect(parseIngest("steps|2001-02-03|8.123\ndistance_km|2001-02-03|6.25").days[0])
    .toMatchObject({ steps: 8123, distance_km: 6.25 });
});

it("merges overlapping sleep and protects a previously complete window-edge day", async () => {
  const lines = [
    "since|2001-02-02T23:00:00+08:00",
    "sleep|2001-02-02T23:00:00+08:00|2001-02-03T01:00:00+08:00|Core|2:00:00",
    "sleep|2001-02-03T23:00:00+08:00|2001-02-04T03:00:00+08:00|Core|4:00:00",
    "sleep|2001-02-04T02:00:00+08:00|2001-02-04T06:00:00+08:00|REM|4:00:00",
    "sleep|2001-02-04T14:00:00+08:00|2001-02-04T15:00:00+08:00|Asleep|1:00:00",
    "sleep|2001-02-04T06:00:00+08:00|2001-02-04T07:00:00+08:00|Awake|1:00:00",
    "sleep|2001-02-04T19:00:00+08:00|2001-02-04T20:00:00+08:00|Asleep|1:00:00",
  ];
  await ingest({ date: sample, sleep_hours: 8 });
  const response = await req("/ingest", { method: "POST", headers: { ...auth, "content-type": "text/plain" }, body: lines.join("\n") });
  expect(await response.json()).toEqual({ ok: true, written: 2, warnings: ["incomplete_sleep_day"] });
  const { results } = await bindings.DB.prepare("SELECT sleep_hours FROM daily_metrics ORDER BY date").all();
  expect(results.map(row => row.sleep_hours)).toEqual([8, 8, 1]);
  const segments = lines.slice(1, 4).map(line => {
    const [, start, end, value] = line.split("|");
    return { startDate: start, endDate: end, value };
  });
  expect(parseIngest({ data: { metrics: [{ name: "sleep_analysis", units: "hr", data: segments }] } }).days[0])
    .toMatchObject({ date: "2001-02-04", sleep_hours: 7 });
  expect(parseIngest(lines.slice(0, 3).join("\n") + "\n" + lines[3].replace("REM", "Unknown")).days).toEqual([]);
});

it("supports uncategorized sleep labels and preserves history when a stage is unknown", async () => {
  const date = "2001-02-04";
  const segments = [
    { start: "2001-02-02 23:00:00 +0800", end: "2001-02-03 06:00:00 +0800", value: "Core" },
    { start: "2001-02-03 23:00:00 +0800", end: "2001-02-04 06:00:00 +0800", value: "Unspecified" },
    { start: "2001-02-03 22:00:00 +0800", end: "2001-02-04 07:00:00 +0800", value: "inBed" },
  ];
  const upload = () => ingest({ data: { metrics: [{ name: "sleep_analysis", units: "hr", data: segments }] } });
  const sleep = () => bindings.DB.prepare("SELECT sleep_hours FROM daily_metrics WHERE date = ?").bind(date).first("sleep_hours");
  expect(await (await upload()).json()).toEqual({ ok: true, written: 1, warnings: ["incomplete_sleep_day"] });
  expect(await sleep()).toBe(7);
  segments[2].value = "Unknown";
  expect(await (await upload()).json()).toEqual({ ok: true, written: 0, warnings: ["unknown_sleep_stage", "incomplete_sleep_day"] });
  expect(await sleep()).toBe(7);
});

it("writes after waking and updates the same day before 18:00 local time", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2025-02-10T08:00:00+08:00"));
  const lines = [
    "since|2025-02-09T18:00:00+08:00",
    "sleep|2025-02-09T23:00:00+08:00|2025-02-10T07:00:00+08:00|Core|8:00:00",
  ];
  const upload = () => ingest({ lines: lines.join("\n") });
  const sleep = () => bindings.DB.prepare("SELECT sleep_hours FROM daily_metrics WHERE date = ?").bind("2025-02-10").first("sleep_hours");
  expect(await (await upload()).json()).toEqual({ ok: true, written: 1, warnings: [] });
  expect(await sleep()).toBe(8);
  vi.setSystemTime(new Date("2025-02-10T15:00:00+08:00"));
  lines.push("sleep|2025-02-10T13:00:00+08:00|2025-02-10T14:00:00+08:00|Asleep Unspecified|1:00:00");
  expect(await (await upload()).json()).toEqual({ ok: true, written: 1, warnings: [] });
  expect(await sleep()).toBe(9);
});

it("only forwards a minimal event after a successful nonempty write", async () => {
  let received: unknown;
  const send = vi.spyOn(globalThis, "fetch").mockImplementation(async (url, options) => {
    received = {
      url, body: JSON.parse(String(options?.body)), authorization: new Headers(options?.headers).get("Authorization"),
      steps: await bindings.DB.prepare("SELECT steps FROM daily_metrics WHERE date = ?").bind(sample).first("steps"),
    };
    throw new Error("synthetic receiver failure");
  });
  const ctx = createExecutionContext();
  const submit = (data, db = bindings.DB) => req("/ingest", {
    method: "POST", body: JSON.stringify(data), headers: { ...auth, "content-type": "application/json" },
  }, { DB: db, WEBHOOK_FORWARD_URL: "https://hook.example/" }, ctx);
  await ingest({ date: sample, steps: 0 });
  await submit({ date: sample });
  await submit({ date: sample, steps: -1 });
  expect((await submit({ date: sample, steps: 2 }, {
    ...bindings.DB,
    prepare: bindings.DB.prepare.bind(bindings.DB),
    batch: async () => { throw new Error("synthetic database failure"); },
  })).status).toBe(500);
  expect(send).not.toHaveBeenCalled();
  expect((await submit({ date: sample, steps: 3 })).status).toBe(200);
  await waitOnExecutionContext(ctx);
  expect(send).toHaveBeenCalledTimes(1);
  expect(received).toEqual({
    url: "https://hook.example/", body: { event: "health.ingested", written: 1 }, authorization: null, steps: 3,
  });
});

const legacy = "2025-11-25";
const modern = "2026-07-28";
function rpc(method: string, params = {}, version = legacy, options: { notification?: boolean; headers?: Record<string, string> } = {}) {
  const latest = version !== legacy && version !== "2025-06-18";
  const name = "name" in params ? String(params.name) : undefined;
  return req("/mcp", {
    method: "POST",
    headers: {
      ...auth, "Content-Type": "application/json", Accept: "application/json, text/event-stream",
      "MCP-Protocol-Version": version, ...(latest ? { "Mcp-Method": method } : {}),
      ...(latest && name ? { "Mcp-Name": name } : {}), ...options.headers,
    },
    body: JSON.stringify({
      jsonrpc: "2.0", ...(!options.notification ? { id: 1 } : {}), method,
      params: latest ? { ...params, _meta: { "io.modelcontextprotocol/protocolVersion": version, "io.modelcontextprotocol/clientCapabilities": {} } } : params,
    }),
  });
}
async function packet(response: Response) {
  const body = await response.text();
  return JSON.parse(body.startsWith("{") ? body : body.split("\n").find(line => line.startsWith("data: "))!.slice(6));
}

it("handles legacy MCP initialization and modern discovery on workerd", async () => {
  for (const protocolVersion of [legacy, "2025-06-18"]) {
    const response = await rpc("initialize", { protocolVersion, capabilities: {}, clientInfo: { name: "synthetic-client", version: "1" } }, protocolVersion);
    expect(response.status).toBe(200);
    expect((await packet(response)).result.protocolVersion).toBe(protocolVersion);
  }
  expect((await rpc("notifications/initialized", {}, legacy, { notification: true })).status).toBe(202);
  const discover = await rpc("server/discover", {}, modern);
  expect(discover.status).toBe(200);
  expect((await packet(discover)).result.supportedVersions).toContain(modern);
});

it.each([legacy, modern])("lists and calls all four tools over %s", async version => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2025-02-09T17:00:00Z"));
  const list = await packet(await rpc("tools/list", {}, version));
  expect(list.result.tools.map(tool => tool.name).sort()).toEqual(
    ["get_daily_metrics", "get_health_summary", "get_trends", "log_weight"]);
  expect(list.result.tools.find(tool => tool.name === "log_weight").annotations).toMatchObject({
    idempotentHint: true, destructiveHint: true, readOnlyHint: false,
  });
  const call = async (name, args = {}) => {
    const reply = await packet(await rpc("tools/call", { name, arguments: args }, version));
    expect(reply.result.isError).not.toBe(true);
    return JSON.parse(reply.result.content[0].text);
  };
  await ingest({ date: "2025-02-10", steps: 5 });
  expect(await call("log_weight", { weight_kg: 42 })).toEqual({ ok: true, date: "2025-02-10" });
  expect(await call("get_daily_metrics", { date: "2025-02-10" })).toMatchObject({ steps: 5, weight_kg: 42 });
  expect(await call("get_health_summary")).toMatchObject({ days_with_data: 1, latest_weight: 42 });
  expect(await call("get_trends")).toMatchObject({ steps: { current: { average: 5, count: 1 }, difference: null } });
  expect((await packet(await rpc("tools/call", { name: "log_weight", arguments: { weight_kg: -5 } }, version))).result.isError).toBe(true);
});

it("enforces MCP origin, methods, negotiation and error framing", async () => {
  expect((await rpc("tools/list", {}, legacy, { headers: { Origin: "https://other.example" } })).status).toBe(403);
  expect((await rpc("tools/list", {}, legacy, { headers: { Origin: "https://allowed.example" } })).status).toBe(200);
  expect((await rpc("tools/list", {}, legacy, { headers: { authorization: "" } })).status).toBe(401);
  expect((await rpc("tools/list", {}, legacy, { headers: { Accept: "application/json" } })).status).toBe(406);
  for (const method of ["GET", "DELETE"]) expect((await req("/mcp", { method, headers: auth })).status).toBe(405);
  expect((await packet(await rpc("invalid/method"))).error.code).toBe(-32601);
  expect((await packet(await rpc("tools/call", { name: "invalid", arguments: {} }))).error.code).toBe(-32602);
  expect((await packet(await rpc("tools/call", { name: "log_weight", arguments: {} }, modern, {
    headers: { "Mcp-Name": "other" },
  }))).error.code).toBe(-32020);
  expect((await packet(await rpc("tools/list", {}, "2099-01-01"))).error.code).toBe(-32022);
  const malformed = await req("/mcp", { method: "POST", headers: {
    ...auth, Accept: "application/json, text/event-stream", "Content-Type": "application/json",
  }, body: "{" });
  expect((await packet(malformed)).error.code).toBe(-32700);
});

it("enforces the day cap and keeps payloads and credentials out of application logs", async () => {
  const spies = (["log", "info", "warn", "error", "debug"] as const).map(method =>
    vi.spyOn(console, method).mockImplementation(() => {}));
  const days = Array.from({ length: 41 }, (_, i) => ({
    date: new Date(Date.UTC(2001, 0, 1 + i)).toISOString().slice(0, 10), steps: 1,
  }));
  expect(await (await ingest(days)).json()).toEqual({ ok: false, error: "too_many_days" });
  expect(await bindings.DB.prepare("SELECT COUNT(*) AS n FROM daily_metrics").first("n")).toBe(0);
  expect((await ingest({ date: sample, steps: 5 })).status).toBe(200);
  const logged = spies.flatMap(spy => spy.mock.calls).flat().map(String).join("\n");
  expect(logged).not.toContain(bindings.API_TOKEN);
  expect(logged).not.toContain(sample);
});

it("logs only allowlisted ingest diagnostics and preserves the auth-first boundary", async () => {
  const log = vi.spyOn(console, "log").mockImplementation(() => {});
  const upload = (body: string, contentType: string, authorized = true, enabled = true) => req("/ingest", {
    method: "POST",
    headers: { ...(authorized ? auth : {}), "content-type": contentType },
    body,
  }, enabled ? { INGEST_DIAGNOSTICS: "1" } : undefined);
  const malformed = "☃";
  const statuses = await Promise.all([
    upload("must not measure", "evil/payload", false),
    upload(malformed, "application/json; charset=utf-8"),
    upload('{"lines":" "}', "application/json"),
    upload(`{"lines":"steps|${sample}|27"}`, "application/json"),
    upload("body", "evil/payload"),
  ]);
  expect(statuses.map(response => response.status)).toEqual([401, 400, 200, 200, 415]);
  expect(log.mock.calls).toHaveLength(5);
  expect(log.mock.calls).toEqual(expect.arrayContaining([
    [{ status: 401, contentType: "other", bodyLength: null, parsedRows: null, errorCode: "unauthorized" }],
    [{ status: 400, contentType: "application/json", bodyLength: 3, parsedRows: null, errorCode: "invalid_json" }],
    [{ status: 200, contentType: "application/json", bodyLength: 13, parsedRows: 0, errorCode: null }],
    [{ status: 200, contentType: "application/json", bodyLength: 31, parsedRows: 1, errorCode: null }],
    [{ status: 415, contentType: "other", bodyLength: 4, parsedRows: null, errorCode: "unsupported_content_type" }],
  ]));
  log.mockClear();
  await upload(" ", "text/plain", true, false);
  await req("/health", undefined, { INGEST_DIAGNOSTICS: "1" });
  expect(log).not.toHaveBeenCalled();
});
