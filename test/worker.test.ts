import { applyD1Migrations, createExecutionContext, env, waitOnExecutionContext } from "cloudflare:test";
import { afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import worker from "../src/index";
import { fields, today, watchFields, type Env } from "../src/db";
import { parseIngest } from "../src/ingest";
import shortcutTokens from "./shortcut-token-cases.json";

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
beforeEach(async () => {
  await bindings.DB.exec("DELETE FROM daily_metrics");
  await bindings.DB.exec("DELETE FROM sync_receipts");
});
afterEach(() => { vi.restoreAllMocks(); vi.useRealTimers(); });

it("creates the same sqlite_master from source schema and repeatable migrations", async () => {
  const catalog = (db: D1Database) => db.prepare(
    "SELECT type,name,tbl_name,sql FROM sqlite_master WHERE tbl_name IN ('daily_metrics', 'sync_receipts') ORDER BY name",
  ).all();
  const schema = (await catalog(env.SCHEMA_DB)).results;
  const migration = (await catalog(bindings.DB)).results;
  expect(migration).toHaveLength(4);
  const normalize = (rows: typeof migration) => rows.map(row => ({ ...row, sql: String(row.sql).replace(/\s+/g, " ").replace(/\s*([,()])\s*/g, "$1") }));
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

it("agrees with the Shortcut token format and rejects a valid-shaped wrong token before writing", async () => {
  const post = (candidate: string, API_TOKEN: string) => req("/ingest", {
    method: "POST",
    headers: { authorization: `Bearer ${candidate}`, "content-type": "application/json" },
    body: JSON.stringify({ date: sample, steps: 27 }),
  }, { API_TOKEN });
  for (const invalid of shortcutTokens.invalid) {
    // Check the binding directly. The Headers constructor can trim whitespace or reject newlines.
    const response = await post(bindings.API_TOKEN, invalid);
    expect(response.status).toBe(500);
    expect(await response.json()).toEqual({ ok: false, error: "token_unconfigured" });
  }
  const rowCount = () => bindings.DB.prepare("SELECT COUNT(*) AS count FROM daily_metrics").first<number>("count");
  expect(await rowCount()).toBe(0);
  const [configured, wrong] = shortcutTokens.valid;
  const denied = await post(wrong, configured);
  expect(denied.status).toBe(401);
  expect(await denied.json()).toEqual({ ok: false, error: "unauthorized" });
  expect(await rowCount()).toBe(0);
  for (const valid of shortcutTokens.valid) {
    const accepted = await post(valid, valid);
    expect(accepted.status).toBe(200);
    expect(await accepted.json()).toEqual({ ok: true, written: 1, warnings: [] });
  }
  expect(await rowCount()).toBe(1);
  await bindings.DB.prepare("DELETE FROM daily_metrics WHERE date = ?").bind(sample).run();
  expect(await rowCount()).toBe(0);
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
  expect(md.split("\n")[0]).toBe("| date | steps | distance_km | active_kcal | sleep_hours | weight_kg | sleep_raw | notes | updated_at | " + watchFields.join(" | ") + " |");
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
      redirect: new Request(url, options).redirect, // the runtime throws here on options a real fetch would refuse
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
    redirect: "manual", url: "https://hook.example/", body: { event: "health.ingested", written: 1 }, authorization: null, steps: 3,
  });
});

it("keeps writes independent of the configured forwarding destination", async () => {
  const send = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(null, { status: 204 }));
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  let steps = 0;
  async function submit(url: string) {
    const ctx = createExecutionContext();
    const response = await req("/ingest", {
      method: "POST", body: JSON.stringify({ date: sample, steps: ++steps }), headers: { ...auth, "content-type": "application/json" },
    }, { WEBHOOK_FORWARD_URL: url }, ctx);
    await waitOnExecutionContext(ctx);
    expect(response.status).toBe(200);
    expect(await bindings.DB.prepare("SELECT steps FROM daily_metrics WHERE date = ?").bind(sample).first("steps")).toBe(steps);
  }
  for (const url of [
    "hook.example/secret", "https://user:pass@localhost/secret", "http://hook.example/", "https://169.254.169.254/latest/meta-data/",
    ...["127.0.0.1", "localhost", "app.localhost.", "[::1]", "10.0.0.1", "metadata.google.internal",
      "0.1.2.3", "100.64.0.1", "100.127.0.1", "172.16.0.1", "172.31.0.1", "192.168.0.1",
      "[::]", "[fe80::1]", "[febf::1]", "[fc00::1]", "[fdff::1]", "[::ffff:192.0.2.1]"]
      .map(host => `https://${host}/hook`),
  ]) {
    await submit(url);
    expect(send, url).not.toHaveBeenCalled();
    expect(warn.mock.calls).toEqual([[{ event: "forward_failed", error: "destination_not_allowed" }]]);
    warn.mockClear();
  }
  for (const url of ["https://hook.example/secret", "https://user:pass@hook.example/", "https://[2606:4700::1]/"]) {
    await submit(url);
    expect(send).toHaveBeenLastCalledWith(url, expect.objectContaining({
      method: "POST", redirect: "manual", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ event: "health.ingested", written: 1 }),
    }));
  }
});

it("logs a failed forward without the receiver URL", async () => {
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  const send = vi.spyOn(globalThis, "fetch");
  for (const [answer, line] of [
    [async () => new Response(null, { status: 204 })],
    [async () => new Response(null, { status: 302, headers: { Location: "https://elsewhere.example/" } }), { event: "forward_failed", status: 302 }],
    [async () => { throw new TypeError("https://hook.example/secret is unreachable"); }, { event: "forward_failed", error: "TypeError" }],
  ]) {
    send.mockClear().mockImplementation(answer);
    warn.mockClear();
    const ctx = createExecutionContext();
    const response = await req("/ingest", {
      method: "POST", body: JSON.stringify({ date: sample, steps: 3 }), headers: { ...auth, "content-type": "application/json" },
    }, { WEBHOOK_FORWARD_URL: "https://hook.example/secret" }, ctx);
    expect(response.status).toBe(200);
    await waitOnExecutionContext(ctx);
    expect(send).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls).toEqual(line ? [[line]] : []);
  }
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
  await ingest({ date: "2025-02-09", vo2_max: 41.2 });
  expect((await ingest({ date: "2025-02-10", steps: 5, stand_hours: 0, exercise_min: 2, hrv_ms: 12 })).status).toBe(200);
  expect(await call("log_weight", { weight_kg: 42 })).toEqual({ ok: true, date: "2025-02-10" });
  expect(await call("get_daily_metrics", { date: "2025-02-10" })).toMatchObject({ steps: 5, weight_kg: 42, exercise_min: 2, stand_hours: 0, hrv_ms: 12, vo2_max: null });
  expect(await call("get_health_summary")).toMatchObject({
    days_with_data: 2, latest_weight: 42, latest_vo2_max: 41.2, latest_vo2_max_date: "2025-02-09",
    averages: { stand_hours: { average: 0, count: 1 }, resting_hr: { average: null, count: 0 } },
  });
  expect(await call("get_trends")).toMatchObject({
    steps: { current: { average: 5, count: 1 }, difference: null },
    stand_hours: { current: { average: 0, count: 1 } },
    vo2_max: { current: { average: 41.2, count: 1 } },
  });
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

it("upgrades an independent 0001 database without rewriting any legacy column", async () => {
  const db = env.LEGACY_DB as D1Database;
  await applyD1Migrations(db, env.MIGRATIONS.slice(0, 1));
  await db.prepare("INSERT INTO daily_metrics VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)")
    .bind(sample, 0, 1.25, null, 7.5, '{"method":"synthetic"}', 42, "synthetic note", "2001-02-04T01:02:03.456Z").run();
  const get = () => db.prepare("SELECT * FROM daily_metrics").first();
  const legacyRow = await get();
  expect(Object.keys(legacyRow!)).toHaveLength(9);
  await applyD1Migrations(db, env.MIGRATIONS.slice(0, 2));
  expect(await get()).toEqual({ ...legacyRow, ...Object.fromEntries(watchFields.map(field => [field, null])) });
  await db.prepare(`UPDATE daily_metrics SET ${watchFields.map(field => field + " = ?").join(", ")} WHERE date = ?`)
    .bind(...watchFields.map((_, index) => index), sample).run();
  const watchRow = await get();
  await applyD1Migrations(db, env.MIGRATIONS);
  await applyD1Migrations(db, env.MIGRATIONS);
  expect(await get()).toEqual(watchRow);
  expect(await db.prepare("SELECT count(*) AS count FROM d1_migrations").first("count")).toBe(3);
});

it("exposes all Watch columns over REST and preserves sparse zeroes and replay timestamps", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2001-02-04T00:00:00Z"));
  const watch = Object.fromEntries(watchFields.map((field, i) => [field, i]));
  await ingest({ date: sample, steps: 6, weight_kg: 42, ...watch });
  const get = () => bindings.DB.prepare("SELECT * FROM daily_metrics").first();
  const first = await get();
  vi.setSystemTime(new Date("2001-02-04T01:00:00Z"));
  await ingest([{ date: sample, steps: 6, hrv_ms: null }, { date: sample, exercise_min: 0, sleep_rem_hours: "" }]);
  await ingest({ days: [{ date: sample, steps: 6 }] });
  expect(await get()).toEqual(first);
  for (const input of [{ exercise_min: -1 }, { resting_hr: "Infinity" }, { stand_hours: 2.5 }, { stand_hours: 25 }]) {
    expect((await ingest({ date: sample, ...input })).status).toBe(400);
  }
  await ingest({ lines: "steps|2001-02-03|7\ndistance_km|2001-02-03|0" });
  const { rows } = await (await req("/api/latest.json", { headers: auth })).json();
  expect(rows).toEqual([expect.objectContaining({ steps: 7, distance_km: 0, weight_kg: 42, ...watch,
    updated_at: "2001-02-04T01:00:00.000Z" })]);
  const md = await (await req("/api/latest.md", { headers: auth })).text();
  expect(md).toContain("| 2001-02-04T01:00:00.000Z | 0 | 1 | 2 | 3 | 4 | 5 | 6 | 7 | 8 |");
});

it("applies the seven-day Watch window, deduplicates wall-clock Stand hours and isolates raw conflicts", async () => {
  await ingest({ date: "2025-11-02", hrv_ms: 44 });
  const submit = (lines: string[]) => ingest({ lines: lines.join("\n") });
  const samples = [
    "watch_window|2025-11-06",
    "steps|2025-10-30|99",
    "active_kcal|2025-10-31|1,234.000000",
    "exercise_min|2025-10-31|20",
    "stand|2025-10-30T23:30:00-04:00|Stood",
    "stand|2025-11-02T01:00:00-04:00|Stood",
    "stand|2025-11-02T01:23:00-05:00|Stood",
    "stand|2025-11-02T02:00:00-05:00|Stood",
    "stand|2025-11-03T00:00:00-05:00|Idle",
    "stand|2025-11-04T00:00:00-05:00|Unknown",
    "resting_hr_sample|2025-11-02T23:59:00.100-05:00|54.000000",
    "resting_hr_sample|2025-11-02T23:59:00.100-05:00|54,000000",
    "resting_hr_sample|2025-11-02T23:59:00.101-05:00|60,000000",
    "hrv_ms_sample|2025-11-02T08:00:00.999-05:00|25.000000",
    "hrv_ms_sample|2025-11-02T08:00:00.999-05:00|26.000000",
    "hrv_ms_sample|2025-11-03T08:00:00.123-05:00|1.234,125000",
    "hrv_ms_sample|2025-11-03T09:00:00.124-05:00|1,234.375000",
    "hrv_ms_sample|2025-11-03T10:00:00.125-05:00|1\u202f234,250000",
    "hrv_ms_sample|2025-11-05T08:00:00.125-05:00|0,125000",
  ];
  expect(await (await submit(samples)).json()).toEqual({ ok: true, written: 4,
    warnings: ["unknown_stand_value", "conflicting_watch_samples"] });
  const get = async () => (await bindings.DB.prepare("SELECT * FROM daily_metrics ORDER BY date").all()).results;
  const rows = await get();
  expect(rows).toEqual([
    expect.objectContaining({ date: "2025-10-31", steps: null, active_kcal: 1234, exercise_min: 20 }),
    expect.objectContaining({ date: "2025-11-02", stand_hours: 2, resting_hr: 57, hrv_ms: 44 }),
    expect.objectContaining({ date: "2025-11-03", stand_hours: 0, hrv_ms: 1234.25 }),
    expect.objectContaining({ date: "2025-11-05", stand_hours: null, hrv_ms: 0.125 }),
  ]);
  await submit(samples.reverse());
  expect(await (await submit(["watch_window|2025-11-06"])).json()).toEqual({ ok: true, written: 0, warnings: [] });
  expect(await get()).toEqual(rows);
  const raw = ["stand|2025-11-02T01:00:00-04:00|Stood", "stand|2025-11-03T01:00:00-05:00|Idle",
    "hrv_ms_sample|2025-11-03T08:00:00.100-05:00|1.125000"];
  expect(await (await submit(raw)).json()).toEqual({ ok: true, written: 1, warnings: ["incomplete_watch_day"] });
  expect(await (await submit(["since|2025-11-02T00:00:00-04:00", ...raw])).json())
    .toEqual({ ok: true, written: 2, warnings: [] });
  expect((await get())[2].hrv_ms).toBe(1.125);
});

it("partitions overlapping sleep and preserves the window edge", async () => {
  await ingest([{ date: sample, sleep_hours: 8, sleep_deep_hours: 2 }, { date: "2001-02-04", sleep_deep_hours: 2 }]);
  const lines = [
    "since|2001-02-02T23:00:00+08:00",
    "sleep|2001-02-02T23:00:00+08:00|2001-02-03T01:00:00+08:00|Deep|",
    "sleep|2001-02-03T23:00:00+08:00|2001-02-04T03:00:00+08:00|Core|",
    "sleep|2001-02-04T02:00:00+08:00|2001-02-04T04:00:00+08:00|Core|",
    "sleep|2001-02-04T03:00:00+08:00|2001-02-04T06:00:00+08:00|REM|",
    "sleep|2001-02-04T05:00:00+08:00|2001-02-04T07:00:00+08:00|Awake|",
    "sleep|2001-02-04T17:30:00+08:00|2001-02-04T18:00:00+08:00|Deep|",
  ].join("\n");
  const response = await req("/ingest", { method: "POST", headers: { ...auth, "content-type": "text/plain" }, body: lines });
  expect(await response.json()).toEqual({ ok: true, written: 2, warnings: ["incomplete_sleep_day"] });
  const { results } = await bindings.DB.prepare("SELECT * FROM daily_metrics ORDER BY date").all();
  expect(results).toEqual([
    expect.objectContaining({ date: sample, sleep_hours: 8, sleep_deep_hours: 2 }),
    expect.objectContaining({ date: "2001-02-04", sleep_hours: 7, sleep_deep_hours: 0,
      sleep_core_hours: 4, sleep_rem_hours: 2, sleep_awake_hours: 2,
      sleep_raw: '{"method":"stage_partition","unspecified_ms":0,"conflict_ms":3600000}' }),
    expect.objectContaining({ date: "2001-02-05", sleep_hours: 0.5, sleep_deep_hours: 0.5, sleep_rem_hours: 0 }),
  ]);
});

it("writes sleep from the buffered first Watch night and only an observed awake stage", async () => {
  const lines = [
    "watch_window|2001-02-09",
    "sleep|2001-02-02T05:00:00.000+08:00|2001-02-02T06:00:00.000+08:00|Deep|",
    "sleep|2001-02-02T23:00:00.000+08:00|2001-02-03T05:00:00.000+08:00|Core|",
    "sleep|2001-02-04T05:00:00.000+08:00|2001-02-04T05:30:00.000+08:00|Awake|",
    "sleep|2001-02-05T00:00:00.000+08:00|2001-02-05T05:30:00.000+08:00|InBed|",
    "sleep|2001-02-09T18:00:00.000+08:00|2001-02-09T19:00:00.000+08:00|REM|",
  ].join("\n");
  expect(await (await ingest({ lines })).json()).toEqual({ ok: true, written: 2, warnings: [] });
  const { results } = await bindings.DB.prepare("SELECT * FROM daily_metrics ORDER BY date").all();
  expect(results).toEqual([
    expect.objectContaining({ date: sample, sleep_hours: 6, sleep_core_hours: 6, sleep_deep_hours: 0 }),
    expect.objectContaining({ date: "2001-02-04", sleep_hours: null, sleep_raw: null, sleep_awake_hours: 0.5 }),
  ]);
});

it("reads HAE Watch day metrics, accepts explicit sleep zeros and skips unknown Watch units", async () => {
  const date = "2001-02-03 23:30:00 -0800";
  const metric = (name, units, qty) => ({ name, units, data: [{ date, qty }] });
  await ingest({ date: sample, sleep_core_hours: 4, hrv_ms: 12 });
  const response = await ingest({ data: { metrics: [
    metric("Apple Exercise Time", "min", 0), metric("Resting Heart Rate", "count/min", 61),
    metric("Heart Rate Variability (SDNN)", "s", 12), metric("apple_stand_hour", "count", 5),
    metric("vo2_max", "mL/kg/min", 42.25), metric("Step Count", "count", 3),
    { name: "sleep_analysis", units: "hr", data: [{ date, totalSleep: 7, deep: 0, rem: 2 }] },
  ] } });
  expect(await response.json()).toEqual({ ok: true, written: 1, warnings: ["unknown_watch_unit"] });
  expect(await bindings.DB.prepare("SELECT * FROM daily_metrics").first()).toMatchObject({
    date: sample, exercise_min: 0, resting_hr: 61, hrv_ms: 12, stand_hours: null, vo2_max: 42.25, steps: 3,
    sleep_deep_hours: 0, sleep_core_hours: 4, sleep_rem_hours: 2, sleep_awake_hours: null,
    sleep_raw: '{"deep":0,"rem":2}',
  });
  expect((await ingest({ data: { metrics: [metric("Step Count", "unknown", 3)] } })).status).toBe(400);
  expect(await (await ingest({ data: { metrics: [metric("Heart Rate Variability (SDNN)", "ms", 0)] } })).json())
    .toEqual({ ok: true, written: 1, warnings: [] });
  expect(await bindings.DB.prepare("SELECT hrv_ms FROM daily_metrics").first("hrv_ms")).toBe(0);
});

const attempt = async (response: Response) => {
  const id = response.headers.get("X-Sync-Receipt-Id");
  expect(id).toMatch(/^[0-9a-f-]{36}$/);
  const status = await req(`/api/sync-status?id=${id}`, { headers: auth });
  expect(status.headers.get("Cache-Control")).toBe("no-store");
  const { attempts } = await status.json();
  expect(attempts).toHaveLength(1);
  expect(String(attempts[0].id)).toBe(id);
  return attempts[0];
};

it("runs eight localized Watch segments through isolated workerd at a shared UTC/Singapore tomorrow", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2099-01-07T10:00:00Z"));
  expect(today()).toBe(today("Asia/Singapore"));
  const date = "2099-01-08";
  const db = bindings.DB;
  const marker = `sync-acceptance-${crypto.randomUUID()}`;
  const earlier = await ingest({ date: sample, notes: "old row", vo2_max: 49 });
  const business = async () => (await db.prepare("SELECT * FROM daily_metrics WHERE date != ? ORDER BY date").bind(date).all()).results;
  const baseline = await business();
  expect(await db.prepare("SELECT date FROM daily_metrics WHERE notes = ?").bind(marker).first()).toBeNull();
  const upload = (segment: string, ...lines: string[]) => {
    const headers = { ...auth, "X-Sync-Source": "shortcut_watch", "X-Sync-Segment": segment };
    if (segment !== "sleep") return ingest({ lines: [`watch_window|${date}`, ...lines].join("\n") }, headers);
    const entries = lines.map(line => line.split("|"));
    return ingest(columnBody("sleep", entries.map(([, start]) => start), entries.map(([, , , label]) => label),
      entries.map(([, , end]) => end), date), headers);
  };
  const get = async () => {
    const reply = await packet(await rpc("tools/call", { name: "get_daily_metrics", arguments: { date } }));
    expect(reply.result.isError).not.toBe(true);
    return JSON.parse(reply.result.content[0].text);
  };
  expect(await get()).toBeNull();
  const stand = (hour: string, label: string) => `stand|${date}T${hour}:00:00+08:00|${label}`;
  const sleep = (start: string, end: string, label: string, startOffset = "+08:00", endOffset = "+08:00") =>
    `sleep|${date}T${start}:00.000${startOffset}|${date}T${end}:00.000${endOffset}|${label}|ignored duration`;
  const segments = [
    ["base", `steps|${date}|8.123`, `distance_km|${date}|0,123`, `notes|${date}|${marker}`],
    ["active_kcal", `active_kcal|${date}|1.234,56 千卡`],
    ["exercise_min", `exercise_min|${date}|20`],
    ["rhr", `resting_hr_sample|${date}T01:00:00+08:00|60 次/分`, `resting_hr_sample|${date}T02:00:00+08:00|54 bpm`],
    ["hrv", `hrv_ms_sample|${date}T01:00:00+08:00|0.125000 毫秒`],
    ["stand", stand("06", "站立"), stand("07", "Stood"), stand("08", "静息"), stand("09", "閒置"), stand("10", "静止")],
    ["sleep", sleep("00:00", "01:00", "臥牀時間"), sleep("01:00", "02:00", "深層睡眠"),
      sleep("01:30", "03:00", "核心睡眠"), sleep("03:00", "04:00", "快速動眼期"),
      sleep("04:00", "05:00", "清醒時間"), sleep("07:00", "08:00", "Asleep"),
      sleep("08:00", "10:00", "睡眠时间", "+08:00", "+09:00")],
    ["weight_kg", `weight_kg|${date}|68.125`],
  ];
  const ids: string[] = [];
  for (const [segment, ...lines] of segments) {
    const response = await upload(segment, ...lines);
    expect(await response.json()).toEqual({ ok: true, written: 1, warnings: [] });
    const receipt = await attempt(response);
    ids.push(receipt.id);
    expect(receipt).toMatchObject({ source: "shortcut_watch", segment, received: lines.length,
      parsed: 1, written: 1, dropped: 0, drop_reasons: {}, received_at: "2099-01-07T10:00:00.000Z" });
  }
  const expected = { date, steps: 8123, distance_km: 0.123,
    active_kcal: 1234.56, exercise_min: 20, resting_hr: 57, hrv_ms: 0.125, stand_hours: 2,
    sleep_hours: 5, sleep_deep_hours: 0.5, sleep_rem_hours: 1, sleep_core_hours: 1, sleep_awake_hours: 1,
    weight_kg: 68.125, sleep_raw: '{"method":"stage_partition","unspecified_ms":7200000,"conflict_ms":1800000}',
    vo2_max: null, notes: marker,
    updated_at: "2099-01-07T10:00:00.000Z" };
  expect(await get()).toEqual(expected);
  vi.setSystemTime(new Date("2099-01-07T11:00:00Z"));
  const sleepReplay = await upload("sleep", ...segments[6].slice(1).reverse());
  expect(await sleepReplay.json()).toEqual({ ok: true, written: 1, warnings: [] });
  const sleepReceipt = await attempt(sleepReplay);
  expect(sleepReceipt).toMatchObject({ parsed: 1, written: 0, dropped: 0, received_at: "2099-01-07T11:00:00.000Z" });
  ids.push(sleepReceipt.id);
  expect(await get()).toEqual(expected);
  const empty = await upload("weight_kg");
  expect(await attempt(empty)).toMatchObject({ received: 0, parsed: 0, written: 0, dropped: 0 });
  const repeat = await upload("weight_kg", segments[7][1]);
  expect(await repeat.json()).toEqual({ ok: true, written: 1, warnings: [] });
  expect(await attempt(repeat)).toMatchObject({ received: 1, parsed: 1, written: 0, dropped: 0 });
  const tooFar = await ingest({ date: "2099-01-09", steps: 1 });
  expect(tooFar.status).toBe(400);
  for (const response of [empty, repeat, tooFar]) ids.push((await attempt(response)).id);
  expect(await business()).toEqual(baseline);
  const result = await db.prepare(`DELETE FROM daily_metrics WHERE date = ?
    AND ${fields.map(field => field + " IS ?").join(" AND ")} AND updated_at IS ?`)
    .bind(date, ...fields.map(field => expected[field]), expected.updated_at).run();
  expect(result.meta.changes).toBe(1);
  expect(await get()).toBeNull();
  const deleted = await db.batch(ids.map(id => db.prepare("DELETE FROM sync_receipts WHERE id = ?").bind(id)));
  expect(deleted.every(row => row.meta.changes === 1)).toBe(true);
  for (const id of ids) {
    expect((await (await req(`/api/sync-status?id=${id}`, { headers: auth })).json()).attempts).toEqual([]);
  }
  expect(await attempt(earlier)).toMatchObject({ written: 1 });
  expect(await business()).toEqual(baseline);
});

it("counts dropped input once and preserves old sleep and unrelated metrics", async () => {
  await ingest({ date: sample, sleep_hours: 7, sleep_deep_hours: 2, hrv_ms: 4 });
  const response = await ingest({ lines: [
    `watch_window|${sample}`, `steps|${sample}|1,234.56`, `weight_kg|${sample}|6 8,125`,
    `weight_kg|${sample}|68,125`, `active_kcal|${sample}|123 大卡`,
    `hrv_ms_sample|${sample}T00:00:00Z|4 s`, `stand|${sample}T00:00:00Z|Mystery`,
    `stand|${sample}T01:00:00Z|站立`,
    `sleep|${sample}T02:00:00Z|${sample}T03:00:00Z|深度睡眠|`,
    `sleep|${sample}T03:00:00Z|${sample}T04:00:00Z|Mystery|`,
    "steps|2001-01-01|5",
  ].join("\n") });
  expect(response.status).toBe(200);
  expect(await attempt(response)).toMatchObject({ received: 10, parsed: 1, written: 1, dropped: 8,
    drop_reasons: { invalid_value: 2, unknown_watch_unit: 1, unknown_stand_value: 2,
      unknown_sleep_stage: 2, outside_window: 1 } });
  expect(await bindings.DB.prepare("SELECT * FROM daily_metrics").first()).toMatchObject({
    date: sample, steps: null, weight_kg: 68.125, active_kcal: 123,
    sleep_hours: 7, sleep_deep_hours: 2, hrv_ms: 4, stand_hours: null,
  });
  expect((await ingest({ date: sample, weight_kg: "68,125" })).status).toBe(400);
});

it("records authenticated failure classes without exposing client metadata", async () => {
  const bait = "private-input-2099-03-04";
  const headers = { ...auth, "X-Sync-Source": bait, "X-Sync-Segment": bait, "X-Sync-Run-Id": bait,
    "X-Forwarded-For": "192.0.2.103", "User-Agent": bait };
  const submit = (body: string, overrides?: Partial<Env>, type = "application/json", authorized = true) =>
    req("/ingest", { method: "POST", body, headers: { ...headers, "Content-Type": type,
      ...(!authorized && { authorization: "" }) } }, overrides);
  for (const [response, http_status, error_code, received, parsed, dropped] of [
    [await submit(bait), 400, "invalid_json", null, 0, null],
    [await req("/ingest", { method: "POST", headers: { ...headers, "Content-Type": "text/plain" },
      body: new Uint8Array([0xff]) }), 400, "invalid_body", null, 0, null],
    [await ingest({ date: sample, steps: -1, notes: bait }), 400, "invalid_payload", 1, 0, 1],
    [await submit(bait.repeat(20000)), 413, "body_too_large", null, 0, null],
    [await submit(bait, undefined, "application/xml"), 415, "unsupported_content_type", null, 0, null],
    [await submit(JSON.stringify({ date: sample, steps: 42 }), { DB: {
      prepare: bindings.DB.prepare.bind(bindings.DB),
      batch: (statements: D1PreparedStatement[]) => statements.length === 1
        ? Promise.reject(new Error(bait)) : bindings.DB.batch(statements),
    } as D1Database }), 500, "internal_error", 1, 1, 1],
  ] as const) {
    expect(response.status).toBe(http_status);
    const item = await attempt(response);
    expect(item).toMatchObject({ http_status, error_code, received, parsed, dropped, written: 0,
      source: "unknown", segment: "unknown" });
    for (const forbidden of [bait, sample, bindings.API_TOKEN, "192.0.2.103"]) {
      expect(JSON.stringify(item)).not.toContain(forbidden);
    }
  }
  for (const response of [await submit(bait, undefined, "application/json", false),
    await submit(bait, { API_TOKEN: undefined })]) {
    expect(response.headers.has("X-Sync-Receipt-Id")).toBe(false);
  }
  expect((await req("/api/sync-status")).status).toBe(401);
  const list = await (await req("/api/sync-status", { headers: auth })).json();
  expect(list.attempts).toHaveLength(6);
  expect((await req("/api/sync-status?id=1%20OR%201", { headers: auth })).status).toBe(400);
});

it("keeps committed business writes independent of receipt failure", async () => {
  const db = env.NO_RECEIPTS_DB as D1Database;
  await applyD1Migrations(db, env.MIGRATIONS.slice(0, 2));
  const response = await req("/ingest", {
    method: "POST", headers: { ...auth, "Content-Type": "application/json" },
    body: JSON.stringify({ date: "2001-09-09", steps: 11 }),
  }, { DB: db });
  expect(await response.json()).toEqual({ ok: true, written: 1, warnings: [] });
  expect(response.headers.has("X-Sync-Receipt-Id")).toBe(false);
  expect(await db.prepare("SELECT steps FROM daily_metrics WHERE date = ?").bind("2001-09-09").first("steps")).toBe(11);
});

it("hides expired receipts at read time and prunes to the newest hard limit", async () => {
  const response = await ingest({ date: sample, steps: 1 });
  const id = response.headers.get("X-Sync-Receipt-Id");
  expect(id).toMatch(/^[0-9a-f-]{36}$/);
  const db = bindings.DB;
  await db.prepare("UPDATE sync_receipts SET received_at = ? WHERE id = ?").bind("2001-02-04T00:00:00.000Z", id).run();
  expect((await (await req(`/api/sync-status?id=${id}`, { headers: auth })).json()).attempts).toEqual([]);
  await db.prepare(`WITH RECURSIVE n(i) AS (VALUES (1) UNION ALL SELECT i + 1 FROM n WHERE i < 220)
    INSERT INTO sync_receipts (id, received_at, source, segment, http_status, received, parsed, written, dropped)
    SELECT CAST(i AS TEXT), ?, 'unknown', 'unknown', 200, 0, 0, 0, 0 FROM n`).bind(new Date().toISOString()).run();
  await ingest({ date: sample, steps: 1 });
  expect(await db.prepare("SELECT COUNT(*) AS n FROM sync_receipts").first("n")).toBe(200);
  expect((await (await req("/api/sync-status", { headers: auth })).json()).attempts).toHaveLength(20);
  expect((await req("/api/sync-status?limit=51", { headers: auth })).status).toBe(400);
});

it.each([
  ["en", ["Asleep Unspecified", "Asleep Core", "Asleep Deep", "Asleep REM", "Awake", "InBed"]],
  ["en short", ["Unspecified", "Core", "Deep", "REM", "Awake", "In Bed"]],
  ["CN", ["睡眠时间", "核心睡眠", "深度睡眠", "快速动眼睡眠", "清醒时间", "卧床时间"]],
  ["TW", ["睡眠時間", "核心睡眠", "深睡", "快速動眼期", "清醒", "床上時間"]],
  ["HK", ["睡眠時間", "核心睡眠", "深層睡眠", "快速眼動期", "清醒時間", "臥牀時間"]],
])("accepts each %s sleep label without treating in-bed as sleep time", async (_locale, labels) => {
  const at = (hour: number) => `${sample}T0${hour}:00:00+08:00`;
  const lines = [`watch_window|${sample}`, ...labels.map((label, i) =>
    `sleep|${at(i)}|${at(i + 1)}|${label}|discarded display duration`)];
  const response = await ingest({ lines: lines.join("\n") });
  expect(await response.json()).toEqual({ ok: true, written: 1, warnings: [] });
  expect(await attempt(response)).toMatchObject({ received: 6, parsed: 1, written: 1, dropped: 0 });
  expect(await bindings.DB.prepare("SELECT * FROM daily_metrics").first()).toMatchObject({
    sleep_hours: 4, sleep_core_hours: 1, sleep_deep_hours: 1, sleep_rem_hours: 1, sleep_awake_hours: 1,
  });
});

it("validates locale grouping and isolates conflicts between duplicate summaries", async () => {
  await ingest({ date: sample, steps: 51 });
  const response = await ingest({ lines: [
    `watch_window|${sample}`, `steps|${sample}|1,234`, `steps|${sample}|2.345`,
    "distance_km|2001年2月3日 下午5:25|1.234", "weight_kg|2001/2/3|68,125000",
    "active_kcal|Feb 3, 2001 at 5:25 PM|1’234.125",
    `exercise_min|${sample}|1\u202f234,125`, `exercise_min|${sample}|12,34.125`,
    `hrv_ms_sample|${sample}T01:00:00+0800|1’234.125000`,
    `hrv_ms_sample|${sample}T01:00:00+08:00|1.234,125000`,
  ].join("\n") });
  expect(await response.json()).toMatchObject({ written: 1 });
  expect(await attempt(response)).toMatchObject({ received: 9, dropped: 3, written: 1,
    drop_reasons: { conflicting_watch_samples: 2, invalid_value: 1 } });
  expect(await bindings.DB.prepare("SELECT * FROM daily_metrics").first()).toMatchObject({
    steps: 51, distance_km: 1.234, weight_kg: 68.125, active_kcal: 1234.125, exercise_min: 1234.125, hrv_ms: 1234.125,
  });
  const hae = await ingest({ data: { metrics: [
    { name: "vo2_max", units: "mL/(kg·min)", data: [{ date: sample, qty: 44 }] },
    { name: "apple_stand_hour", units: "count", data: [{ date: sample, qty: 6 }] },
    { name: "heart_rate_variability_sdnn", units: "s", data: [{ date: sample, qty: 5 }] },
  ] } }, { ...auth, "X-Sync-Source": "hae", "X-Sync-Segment": "all" });
  expect(await attempt(hae)).toMatchObject({ source: "hae", segment: "all", received: 3, parsed: 1, written: 1,
    dropped: 2, drop_reasons: { unsupported_metric: 1, unknown_watch_unit: 1 } });
  expect(await bindings.DB.prepare("SELECT vo2_max FROM daily_metrics").first("vo2_max")).toBe(44);
});

it.each([
  ["HRV with unknown unit", "hrv_ms_sample", "90.000000 ms", "90.000000 s", "unknown_watch_unit",
    { hrv_ms: 42 }, { hrv_ms: 31 }, "31.000000 ms"],
  ["resting HR with invalid value", "resting_hr_sample", "60.000000 bpm", "-1", "invalid_value",
    { resting_hr: 53 }, { resting_hr: 55 }, "55.000000 bpm"],
  ["HRV with ambiguous value", "hrv_ms_sample", "90.000000 ms", "1,234 ms", "ambiguous_value",
    { hrv_ms: 42 }, { hrv_ms: 31 }, "31.000000 ms"],
] as const)("preserves a complete day after %s", async (_label, field, valid, bad, reason, old, other, otherSample) => {
  const prior = "2001-02-02";
  const stored = { date: sample, ...old, stand_hours: 12, notes: "existing" };
  const missing = `${field}|${sample}T02:00:00Z|${bad}`;
  const partial = `${field}|${sample}T01:00:00Z|${valid}`;
  for (const group of [[partial, missing], [missing, partial]]) {
    await bindings.DB.exec("DELETE FROM daily_metrics");
    await ingest(stored);
    const lines = [...group, `${field}|${prior}T02:00:00Z|${otherSample}`, `steps|${sample}|32`];
    const legacy = await ingest({ lines: lines.join("\n") });
    expect(legacy.status).toBe(400);
    expect(await legacy.json()).toEqual({ ok: false, error: reason === "ambiguous_value" ? reason : "invalid_payload" });
    expect(await attempt(legacy)).toMatchObject({ http_status: 400, error_code: "invalid_payload", received: 4,
      parsed: 0, written: 0, dropped: 4, drop_reasons: { [reason]: 1, payload_rejected: 3 } });
    const watch = await ingest({ lines: [`watch_window|${sample}`, ...lines].join("\n") });
    expect(await watch.json()).toEqual({ ok: true, written: 2, warnings: [reason] });
    expect(await attempt(watch)).toMatchObject({ http_status: 200, error_code: null, received: 4,
      parsed: 2, written: 2, dropped: 2, drop_reasons: { [reason]: 2 } });
    const { results } = await bindings.DB.prepare("SELECT * FROM daily_metrics ORDER BY date").all();
    expect(results).toEqual([expect.objectContaining({ date: prior, ...other }),
      expect.objectContaining({ ...stored, steps: 32 })]);
  }
});

it("counts a raw day's different failures once per record in either order", async () => {
  await ingest({ date: sample, hrv_ms: 42 });
  const lines = [
    `hrv_ms_sample|${sample}T01:00:00Z|90 ms`,
    `hrv_ms_sample|${sample}T02:00:00Z|90 s`,
    `hrv_ms_sample|${sample}T03:00:00Z`,
  ];
  for (const group of [lines, [...lines].reverse()]) {
    const response = await ingest({ lines: [`watch_window|${sample}`, ...group].join("\n") });
    expect(await response.json()).toEqual({ ok: true, written: 0, warnings: ["unknown_watch_unit", "invalid_value"] });
    expect(await attempt(response)).toMatchObject({ received: 3, parsed: 0, written: 0, dropped: 3,
      drop_reasons: { unknown_watch_unit: 2, invalid_value: 1 } });
  }
  expect(await bindings.DB.prepare("SELECT hrv_ms FROM daily_metrics").first("hrv_ms")).toBe(42);
});

it.each([
  ["zero duration", "2001-02-03T05:00:00Z"],
  ["reversed duration", "2001-02-03T06:00:00Z"],
  ["over 24 hours", "2001-02-02T04:59:00Z"],
  ["malformed start", "bad-start"],
])("preserves a complete sleep day with a %s segment", async (_label, start) => {
  const prior = "2001-02-02";
  const stored = { date: sample, sleep_hours: 9, sleep_core_hours: 5, sleep_deep_hours: 2, sleep_rem_hours: 2,
    sleep_awake_hours: 0.5, sleep_raw: '{"method":"synthetic_prior"}' };
  const valid = `sleep|${sample}T01:00:00Z|${sample}T03:00:00Z|Core|ignored`;
  const bad = `sleep|${start}|${sample}T05:00:00Z|Deep|ignored`;
  for (const group of [[valid, bad], [bad, valid]]) {
    await bindings.DB.exec("DELETE FROM daily_metrics");
    await ingest(stored);
    const lines = [...group, `sleep|${prior}T01:00:00Z|${prior}T03:00:00Z|REM|ignored`, `steps|${sample}|32`];
    const legacy = await ingest({ lines: lines.join("\n") });
    expect(await legacy.json()).toEqual({ ok: false, error: "invalid_payload" });
    expect(legacy.status).toBe(400);
    expect(await attempt(legacy)).toMatchObject({ http_status: 400, written: 0, dropped: 4,
      drop_reasons: { invalid_value: 1, payload_rejected: 3 } });
    const watch = await ingest({ lines: [`watch_window|${sample}`, ...lines].join("\n") });
    expect(await watch.json()).toEqual({ ok: true, written: 2, warnings: ["invalid_value"] });
    expect(await attempt(watch)).toMatchObject({ received: 4, parsed: 2, written: 2, dropped: 2,
      drop_reasons: { invalid_value: 2 } });
    const { results } = await bindings.DB.prepare("SELECT * FROM daily_metrics ORDER BY date").all();
    expect(results).toEqual([expect.objectContaining({ date: prior, sleep_hours: 2, sleep_rem_hours: 2 }),
      expect.objectContaining({ ...stored, steps: 32 })]);
  }
});

it("rejects ambiguous group-sized decimals and keeps unambiguous text and JSON numbers", async () => {
  const old = { date: sample, active_kcal: 1234, exercise_min: 1200, resting_hr: 58, hrv_ms: 42, vo2_max: 45 };
  await ingest(old);
  const ambiguous = ["active_kcal|1,234 kcal", "active_kcal|1.234", "exercise_min|1.200 min",
    "resting_hr|1,234 bpm", "hrv_ms|1.234 ms", "vo2_max|1,234"]
    .map(line => line.replace("|", `|${sample}|`));
  for (const line of ambiguous) {
    const strict = await req("/ingest", { method: "POST", headers: { ...auth, "Content-Type": "text/plain" }, body: line });
    expect(strict.status).toBe(400);
    expect(await strict.json()).toEqual({ ok: false, error: "ambiguous_value" });
    expect(await attempt(strict)).toMatchObject({ http_status: 400, error_code: "invalid_payload", received: 1,
      parsed: 0, written: 0, dropped: 1, drop_reasons: { ambiguous_value: 1 } });
  }
  const mixed = await ingest({ lines: [`watch_window|${sample}`, ...ambiguous,
    `steps|${sample}|1.234`, `distance_km|${sample}|1.234 km`, `weight_kg|${sample}|68,125 kg`].join("\n") });
  expect(await mixed.json()).toEqual({ ok: true, written: 1, warnings: ["ambiguous_value"] });
  expect(await attempt(mixed)).toMatchObject({ http_status: 200, error_code: null, received: 9,
    parsed: 1, written: 1, dropped: 6, drop_reasons: { ambiguous_value: 6 } });
  const get = () => bindings.DB.prepare("SELECT * FROM daily_metrics").first();
  expect(await get()).toMatchObject({ ...old, steps: 1234, distance_km: 1.234, weight_kg: 68.125 });

  const accepted = await ingest({ lines: [
    `active_kcal|${sample}|1234 kcal`, `exercise_min|${sample}|1.234,125 min`,
    `resting_hr|${sample}|1,234.125000 bpm`, `hrv_ms|${sample}|0.123 ms`,
    `vo2_max|${sample}|1.234000`,
  ].join("\n") });
  expect(await accepted.json()).toEqual({ ok: true, written: 1, warnings: [] });
  expect(await attempt(accepted)).toMatchObject({ received: 5, parsed: 1, dropped: 0 });
  expect(await get()).toMatchObject({ active_kcal: 1234, exercise_min: 1234.125, resting_hr: 1234.125,
    hrv_ms: 0.123, vo2_max: 1.234 });
  expect((await ingest({ date: sample, active_kcal: 1.234 })).status).toBe(200);
  expect(await get()).toMatchObject({ active_kcal: 1.234 });
});

const columnBody = (kind: "hrv" | "stand" | "sleep", start: string[], value: string[], end?: string[], window = "2001-02-09") => ({
  lines: `watch_window|${window}\nwatch_columns_v1|${kind}`,
  count: start.length,
  start: start.join("\n"),
  value: value.join("\n"),
  ...(end && { end: end.join("\n") }),
});

it.each(["text", "columns", "HAE"] as const)("partitions cross-source sleep over %s and replaces old stages", async route => {
  const date = "2001-02-04";
  const segment = (from: string, to: string, value: string) => {
    const at = (clock: string) => `${clock >= "18:00" ? sample : date}T${clock}:00.000+08:00`;
    return { startDate: at(from), endDate: at(to), value };
  };
  const core = segment("23:00", "03:00", "Core");
  const deep = segment("03:00", "04:00", "Deep");
  const rem = segment("04:00", "06:00", "REM");
  const episodes = [
    { entries: [core, deep, rem, segment("23:00", "01:00", "Deep"),
      segment("01:00", "06:00", "Core")], hours: [7, 2, 0, 0, 0, 5] },
    { entries: [core, deep, rem, core], hours: [7, 4, 1, 2, 0, 0] },
    { entries: [core, deep, segment("04:30", "06:00", "REM"), segment("02:30", "03:30", "Asleep Core"),
      segment("04:00", "05:00", "Core")], hours: [7, 4.5, 0.5, 1, 0, 1] },
    { entries: [core, segment("23:00", "03:00", "Deep")], hours: [4, 0, 0, 0, 0, 4] },
    { entries: [segment("23:00", "06:00", "Asleep Unspecified")], hours: [7, 0, 0, 0, 7, 0] },
    { entries: [core, segment("23:00", "06:00", "睡眠時間")], hours: [7, 4, 0, 0, 3, 0] },
  ];
  const upload = (entries: typeof episodes[number]["entries"]) => {
    if (route === "columns") return ingest(columnBody("sleep", entries.map(entry => entry.startDate),
      entries.map(entry => entry.value), entries.map(entry => entry.endDate), date));
    const data = [{ startDate: "2001-02-02T23:00:00.000+08:00", endDate: "2001-02-03T01:00:00.000+08:00",
      value: "Core" }, ...entries];
    if (route === "HAE") return ingest({ data: { metrics: [{ name: "sleep_analysis", units: "hr", data }] } });
    return req("/ingest", { method: "POST", headers: { ...auth, "Content-Type": "text/plain" },
      body: data.map(({ startDate, endDate, value }) => `sleep|${startDate}|${endDate}|${value}|`).join("\n") });
  };
  const get = () => bindings.DB.prepare("SELECT * FROM daily_metrics WHERE date = ?").bind(date).first();
  vi.useFakeTimers({ toFake: ["Date"] });
  for (const { entries, hours: [total, coreHours, deepHours, remHours, unspecified, conflict] } of episodes) {
    vi.setSystemTime(new Date("2001-02-05T00:00:00Z"));
    await ingest({ date, sleep_hours: 6, sleep_core_hours: 5, sleep_deep_hours: 3, sleep_rem_hours: 2,
      sleep_raw: '{"method":"interval_union"}', sleep_awake_hours: 2, steps: 13 });
    const response = await upload(entries);
    const edge = Number(route !== "columns");
    const expected = { ok: true, written: 1, warnings: edge ? ["incomplete_sleep_day"] : [] };
    expect(await response.json()).toEqual(expected);
    expect(await attempt(response)).toMatchObject({ received: entries.length + edge, parsed: 1, written: 1, dropped: edge });
    const row = await get();
    expect(row).toMatchObject({ date, steps: 13, sleep_hours: total, sleep_core_hours: coreHours,
      sleep_deep_hours: deepHours, sleep_rem_hours: remHours, sleep_awake_hours: 2,
      sleep_raw: JSON.stringify({ method: "stage_partition", unspecified_ms: unspecified * 3600000,
        conflict_ms: conflict * 3600000 }) });
    vi.setSystemTime(new Date("2001-02-05T01:00:00Z"));
    const replay = await upload([...entries].reverse());
    expect(await replay.json()).toEqual(expected);
    expect(await attempt(replay)).toMatchObject({ parsed: 1, written: 0, dropped: edge });
    expect(await get()).toEqual(row);
  }
});

it("partitions integer milliseconds across the fall-back hour and keeps awake independently unioned", async () => {
  const date = "2001-10-28";
  const entries = [
    ["2001-10-27T23:59:59.999-04:00", "2001-10-28T01:30:00.002-04:00", "Core"],
    ["2001-10-28T01:30:00.001-04:00", "2001-10-28T01:30:00.003-05:00", "Deep"],
    ["2001-10-28T01:30:00.002-05:00", "2001-10-28T01:30:00.005-05:00", "REM"],
    ["2001-10-28T01:30:00.005-05:00", "2001-10-28T01:30:00.007-05:00", "Asleep"],
    ["2001-10-28T01:30:00.001-04:00", "2001-10-28T01:30:00.002-05:00", "Awake"],
    ["2001-10-28T01:30:00.000-05:00", "2001-10-28T01:30:00.004-05:00", "清醒"],
    ["2001-10-27T22:59:59.999-04:00", "2001-10-28T02:30:00.000-05:00", "In Bed"],
  ];
  const response = await ingest(columnBody("sleep", entries.map(([start]) => start), entries.map(([, , label]) => label),
    entries.map(([, end]) => end), date));
  expect(await response.json()).toEqual({ ok: true, written: 1, warnings: [] });
  expect(await attempt(response)).toMatchObject({ received: 7, written: 1, dropped: 0 });
  const row = await bindings.DB.prepare("SELECT * FROM daily_metrics").first();
  const [total, core, deep, rem, awake] = ["sleep_hours", "sleep_core_hours", "sleep_deep_hours",
    "sleep_rem_hours", "sleep_awake_hours"].map(field => Math.round(Number(row?.[field]) * 3600000));
  expect([row?.date, total, core, deep, rem, awake]).toEqual([date, 9000008, 5400002, 3600000, 2, 3600003]);
  const raw = JSON.parse(String(row?.sleep_raw));
  expect(raw).toEqual({ method: "stage_partition", unspecified_ms: 2, conflict_ms: 2 });
  expect(core + deep + rem + raw.unspecified_ms + raw.conflict_ms).toBe(total);
});

it("rejects a Watch sleep group atomically in either input order and accepts matching direct fields", async () => {
  const prior = "2001-02-02";
  const old = { date: sample, sleep_hours: 6, sleep_core_hours: 4, sleep_deep_hours: 3, sleep_rem_hours: 2,
    sleep_awake_hours: 0.5, sleep_raw: '{"method":"interval_union"}' };
  const core = `sleep|${sample}T01:00:00Z|${sample}T02:00:00Z|Core|`;
  const directTotal = `sleep_hours|${sample}|1`;
  const directCore = `sleep_core_hours|${sample}|1`;
  const raw = '{"method":"stage_partition","unspecified_ms":0,"conflict_ms":0}';
  const directRaw = `sleep_raw|${sample}|${raw}`;
  const cases = [
    { lines: [core, directTotal, `sleep_core_hours|${sample}|9`], reason: "conflicting_watch_samples" },
    { lines: [core, directTotal, directCore, `sleep_deep_hours|${sample}|9`], reason: "conflicting_watch_samples" },
    { lines: [core, `sleep|${sample}T02:00:00Z|${sample}T04:00:00Z|Awake|`,
      directTotal, directCore, directRaw, `sleep_awake_hours|${sample}|1`], reason: "conflicting_watch_samples" },
    { lines: [core, directTotal, directCore, `sleep_core_hours|${sample}|9`, directRaw], reason: "conflicting_watch_samples" },
    { lines: [core, `sleep|${sample}T03:00:00Z|${sample}T03:00:00Z|Deep|`,
      directTotal, directCore, directRaw], reason: "invalid_value" },
    { lines: [`sleep|${prior}T06:00:00+12:00|${sample}T02:00:00+12:00|Core|`,
      `sleep|${prior}T06:00:00-12:00|${sample}T02:00:00-12:00|REM|`,
      `sleep_core_hours|${sample}|20`], reason: "invalid_value" },
    { lines: [core, `sleep|${sample}T03:00:00Z|${sample}T04:00:00Z|Mystery|`, directTotal, directCore, directRaw],
      reason: "unknown_sleep_stage" },
    { lines: [core, directTotal, directCore, `sleep_deep_hours|${sample}|0`, directRaw], reason: null },
  ];
  for (const { lines, reason } of cases) {
    for (const ordered of [lines, [...lines].reverse()]) {
      await bindings.DB.exec("DELETE FROM daily_metrics");
      await ingest(old);
      const response = await ingest({ lines: [`watch_window|${sample}`, ...ordered,
        `sleep|${prior}T01:00:00Z|${prior}T03:00:00Z|REM|`, `steps|${sample}|12`].join("\n") });
      const warnings = reason === "unknown_sleep_stage" ? [reason, "incomplete_sleep_day"] : reason ? [reason] : [];
      expect(await response.json()).toEqual({ ok: true, written: 2, warnings });
      expect(await attempt(response)).toMatchObject({ received: lines.length + 2, parsed: 2, written: 2,
        dropped: reason ? lines.length : 0, drop_reasons: reason ? { [reason]: lines.length } : {} });
      const { results } = await bindings.DB.prepare("SELECT * FROM daily_metrics ORDER BY date").all();
      const sleep = reason ? old : { ...old, sleep_hours: 1, sleep_core_hours: 1, sleep_deep_hours: 0,
        sleep_rem_hours: 0, sleep_raw: raw };
      expect(results).toEqual([expect.objectContaining({ date: prior, sleep_hours: 2, sleep_rem_hours: 2 }),
        expect.objectContaining({ ...sleep, steps: 12 })]);
    }
  }
});

it("keeps explicit sleep patches sparse and rejects qualifying mixed totals on strict routes", async () => {
  const date = "2001-02-04";
  const haeBody = (data: Record<string, unknown>[]) => ({
    data: { metrics: [{ name: "sleep_analysis", units: "hr", data }] },
  });
  await ingest({ date, sleep_hours: 6, sleep_core_hours: 4, sleep_deep_hours: 3, sleep_rem_hours: 2,
    sleep_raw: '{"method":"interval_union"}' });
  const upload = await ingest(haeBody([{ date, totalSleep: 0, core: null, rem: 0 }]));
  expect(await upload.json()).toEqual({ ok: true, written: 1, warnings: [] });
  const get = () => bindings.DB.prepare("SELECT * FROM daily_metrics").first();
  expect(await get()).toMatchObject({ sleep_hours: 0, sleep_core_hours: 4, sleep_deep_hours: 3, sleep_rem_hours: 0,
    sleep_raw: '{"rem":0}' });
  const patch = await ingest({ date, sleep_hours: null, sleep_deep_hours: 0, sleep_rem_hours: null });
  expect(await patch.json()).toEqual({ ok: true, written: 1, warnings: [] });
  const row = await get();
  expect(row).toMatchObject({ sleep_hours: 0, sleep_core_hours: 4, sleep_deep_hours: 0, sleep_rem_hours: 0,
    sleep_raw: '{"rem":0}' });

  const edge = { startDate: `${sample}T01:00:00Z`, endDate: `${sample}T02:00:00Z`, value: "Core" };
  const core = { startDate: `${date}T01:00:00Z`, endDate: `${date}T02:00:00Z`, value: "Core" };
  const hae = await ingest(haeBody([edge, { date, totalSleep: 1 }, core]));
  const legacy = await ingest({ lines: [
    `sleep|${edge.startDate}|${edge.endDate}|Core|`, `sleep_hours|${date}|1`,
    `sleep|${core.startDate}|${core.endDate}|Core|`, `steps|${date}|14`,
  ].join("\n") });
  expect([hae.status, legacy.status]).toEqual([400, 400]);
  expect(await attempt(hae)).toMatchObject({ written: 0, dropped: 3 });
  expect(await attempt(legacy)).toMatchObject({ written: 0, dropped: 4 });
  expect(await get()).toEqual(row);

  const separateDays = await ingest(haeBody([{ date: sample, totalSleep: 1 }, edge, core]));
  expect(await separateDays.json()).toEqual({ ok: true, written: 2, warnings: ["incomplete_sleep_day"] });
  const { results } = await bindings.DB.prepare("SELECT * FROM daily_metrics ORDER BY date").all();
  expect(results).toEqual([expect.objectContaining({ date: sample, sleep_hours: 1, sleep_core_hours: null }),
    expect.objectContaining({ date, sleep_hours: 1, sleep_core_hours: 1, sleep_deep_hours: 0, sleep_rem_hours: 0 })]);
});

it.each([
  ["hrv", "hrv_ms_sample", [
    "2001-02-03T01:00:00.000+05:30", "2001-02-03T05:00:00.000+05:30", "2001-02-03T05:00:00.000+05:30",
    "2001-02-04T01:00:00.000Z", "2001-02-04T01:00:00.000Z", "2001-02-10T01:00:00.000Z",
  ], ["40.000000", "43.000000", "43,000000", "43.000000", "44.000000", "1.000000"], undefined],
  ["stand", "stand", [
    "2001-02-02T23:00:00.000-03:30", "2001-02-03T00:00:00.000-03:30",
    "2001-02-03T01:00:00.000-04:00", "2001-02-03T01:00:00.000-05:00", "2001-02-03T03:00:00.000-04:00",
    "2001-02-04T01:00:00.000Z",
  ], ["Stood", "站立", "Stood", "Stood", "靜止", "unknown"], undefined],
  ["sleep", "sleep", [
    "2001-02-02T17:00:00.000+05:30", "2001-02-02T18:00:00.000+05:30", "2001-02-02T23:00:00.000+05:30",
    "2001-02-03T01:00:00.000-04:00", "2001-02-04T01:00:00.000Z",
  ], ["Asleep", "核心睡眠", "深層睡眠", "REM", "unknown"],
  ["2001-02-02T17:59:59.999+05:30", "2001-02-03T01:00:00.000+05:30", "2001-02-03T03:00:00.000+05:30",
    "2001-02-03T01:00:00.000-05:00", "2001-02-04T02:00:00.000Z"]],
] as const)("matches old %s lines, receipts and replays through D1", async (kind, field, starts, values, ends) => {
  const headers = { ...auth, "X-Sync-Source": "shortcut_watch", "X-Sync-Segment": kind };
  const body = columnBody(kind, [...starts], [...values], ends ? [...ends] : undefined);
  const legacy = { lines: body.lines.split("\n")[0] + "\n" + starts.map((start, i) => ends
    ? `${field}|${start}|${ends[i]}|${values[i]}|some duration` : `${field}|${start}|${values[i]}`).join("\n") };
  const get = async () => (await bindings.DB.prepare("SELECT * FROM daily_metrics ORDER BY date").all()).results;
  const receipt = async (response: Response) => (await bindings.DB.prepare(
    "SELECT source, segment, http_status, error_code, received, parsed, written, dropped, drop_reasons FROM sync_receipts WHERE id = ?",
  ).bind(response.headers.get("X-Sync-Receipt-Id")).first());
  const old = await ingest(legacy, headers);
  expect(old.status).toBe(200);
  const oldRows = (await get()).map(({ updated_at, ...row }) => row);
  expect(oldRows).toHaveLength(1);
  if (kind === "hrv") expect(oldRows[0]).toMatchObject({ date: sample, hrv_ms: 41.5 });
  if (kind === "stand") expect(oldRows[0]).toMatchObject({ date: sample, stand_hours: 2 });
  await bindings.DB.exec("DELETE FROM daily_metrics");
  const next = await ingest(body, headers);
  expect(next.status).toBe(200);
  expect(await next.json()).toEqual(await old.json());
  expect(await receipt(next)).toEqual(await receipt(old));
  const rows = await get();
  expect(rows.map(({ updated_at, ...row }) => row)).toEqual(oldRows);
  expect((await ingest(body, headers)).status).toBe(200);
  expect(await get()).toEqual(rows);
});

it("keeps legacy JSON formats and extra keys independent of column opt-in", async () => {
  const extras = { kind: "sleep", count: "-bad", start: false, value: {}, end: null };
  for (const legacy of [
    { lines: `watch_window|2001-02-09\nsteps|${sample}|2` },
    { data: { metrics: [] } }, { days: [{ date: sample, steps: 3 }] }, { date: sample, steps: 4 },
  ]) {
    expect((await ingest({ ...legacy, ...extras })).status).toBe(200);
  }
  expect((await ingest([{ date: sample, ...extras, steps: 5 }])).status).toBe(200);
});

it.each([["hrv", 1500], ["stand", 400], ["sleep", 1500]] as const)(
  "accepts %s count zero and cap, rejects malformed columns and overflows with bounded receipts", async (kind, cap) => {
    const headers = { ...auth, "X-Sync-Source": "shortcut_watch", "X-Sync-Segment": kind };
    const date = "2001-02-03T01:00:00.000+05:30";
    const end = "2001-02-03T02:00:00.000+05:30";
    const value = kind === "sleep" ? "快速动眼睡眠" : kind === "stand" ? "站立" : "43.000000";
    const payload = (n: number, start = date) => columnBody(kind, Array(n).fill(start),
      Array(n).fill(value), kind === "sleep" ? Array(n).fill(end) : undefined);
    const get = () => bindings.DB.prepare("SELECT * FROM daily_metrics").first();
    const post = async (body: object, error: string | null, count: number | null, reasons: object | null, status = 200) => {
      const response = await ingest(body, headers);
      expect(response.status).toBe(status);
      const result = await response.json();
      if (error) expect(result).toEqual({ ok: false, error });
      else expect(result).toMatchObject({ ok: true });
      const id = response.headers.get("X-Sync-Receipt-Id");
      const receipt = await (await req(`/api/sync-status?id=${id}`, { headers: auth })).json<{ attempts: object[] }>();
      expect(receipt.attempts).toEqual([expect.objectContaining({
        source: "shortcut_watch", segment: kind, http_status: status, error_code: error, received: count,
        dropped: error ? count : 0, drop_reasons: reasons,
        ...(error || count === 0 ? { parsed: 0, written: 0 } : {}),
      })]);
    };
    await post(payload(0), null, 0, {});
    await post({ ...payload(0), count: "0" }, null, 0, {});
    for (const n of [cap - 1, cap]) {
      const body = payload(n);
      expect(new TextEncoder().encode(JSON.stringify(body)).byteLength).toBeLessThan(256 * 1024);
      await post(body, null, n, {});
    }
    const row = await get();
    expect(row).not.toBeNull();
    for (const count of [cap + 1, cap + 2, 2 ** 40]) {
      await post({ ...payload(0), count }, "invalid_payload", count, { sample_cap_reached: count });
    }
    // Reject before window filtering, including when the entire prefix is outside.
    await post(payload(cap + 1, "2001-02-02T17:00:00.000+05:30"), "invalid_payload", cap + 1,
      { sample_cap_reached: cap + 1 });
    for (const body of [
      { ...payload(2), start: date }, { ...payload(2), value },
      { ...payload(2), start: date, value }, { ...payload(2), start: date, value: `\n${value}` },
      { ...payload(1), start: "2001-02-30T01:00:00.000Z" }, { ...payload(1), start: "2001-02-03T01:00:00Z" },
      { ...payload(1), value: `${value}\r` }, { ...payload(1), value: "synthetic|private" },
      { ...payload(1), value: ["synthetic-private"] }, { ...payload(1), value: null },
      { ...payload(1), extra: "synthetic-private" }, { ...payload(0), start: date },
    ]) await post(body, "invalid_payload", body.count, { column_mismatch: body.count });
    for (const count of ["1.001", "1,50", "1e3", "-1", " 1", "01", "", null, 1.5, Number.MAX_SAFE_INTEGER + 1]) {
      await post({ ...payload(1), count }, "invalid_payload", null, null);
    }
    for (const suffix of ["\nsteps|2001-02-03|1", `\nwatch_columns_v1|${kind}`, "\nwatch_window|2001-02-09"]) {
      const body = payload(1);
      await post({ ...body, lines: body.lines + suffix }, "invalid_payload", null, null, 400);
    }
    await post({ ...payload(1), lines: payload(1).lines.replace("_v1", "_v2") }, "invalid_payload", null, null, 400);
    expect(await get()).toEqual(row);

    const next = await ingest({ lines: `watch_window|2001-02-09\nweight_kg|${sample}|42` },
      { ...headers, "X-Sync-Segment": "weight_kg" });
    expect(next.status).toBe(200);
    expect(await next.json()).toMatchObject({ ok: true, written: 1 });
    expect(await get()).toMatchObject({ weight_kg: 42 });
  },
);

it("authenticates column requests and keeps a business rejection out of forwarding", async () => {
  const body = JSON.stringify({ ...columnBody("hrv", [], []), count: 1501 });
  const headers = { ...auth, "content-type": "application/json", "X-Sync-Source": "shortcut_watch", "X-Sync-Segment": "hrv" };
  const send = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(null, { status: 204 }));
  const ctx = createExecutionContext();
  const rejected = await req("/ingest", { method: "POST", headers, body },
    { WEBHOOK_FORWARD_URL: "https://hook.example/" }, ctx);
  expect(rejected.status).toBe(200);
  expect(await rejected.json()).toEqual({ ok: false, error: "invalid_payload" });
  await waitOnExecutionContext(ctx);
  expect(send).not.toHaveBeenCalled();
  const denied = await req("/ingest", { method: "POST", headers: { ...headers, authorization: "Bearer wrong" }, body });
  expect(denied.status).toBe(401);
  expect(denied.headers.has("X-Sync-Receipt-Id")).toBe(false);
});
