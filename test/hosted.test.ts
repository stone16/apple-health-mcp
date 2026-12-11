import { applyD1Migrations, env } from "cloudflare:test";
import { beforeAll, beforeEach, expect, it, vi } from "vitest";
import worker from "../src/hosted";
import privateWorker from "../src/index";
import { shift } from "../src/db";

const db = env.HOSTED_DB as D1Database;
const allow = { limit: async () => ({ success: true }) };
const bindings = {
  HOSTED_DB: db, ISSUE_LIMIT: allow, AUTH_LIMIT: allow, TENANT_LIMIT: allow,
  MODE: "anonymous_hosted", ISSUANCE_ENABLED: "true", RETENTION_DAYS: "30",
  IDLE_DAYS: "45", ISSUE_PER_DAY: "20", MAX_TENANTS: "100", TENANT_REQUESTS_PER_DAY: "300",
};
const date = () => new Date().toISOString().slice(0, 10);
async function request(path: string, init: RequestInit = {}, token?: string, overrides = {}) {
  const headers = new Headers(init.headers);
  if (token) headers.set("Authorization", "Bearer " + token);
  const response = await worker.fetch(new Request("https://hosted.example" + path, { ...init, headers }),
    { ...bindings, ...overrides });
  expect(response.headers.get("Cache-Control")).toBe("no-store");
  expect(response.headers.has("Access-Control-Allow-Origin")).toBe(false);
  return response;
}
const issue = (overrides = {}) => request("/v1/tokens", { method: "POST" }, undefined, overrides);
async function token() {
  const response = await issue();
  expect(response.status).toBe(201);
  const body = await response.json<{ token: string; ingest_path: string }>();
  expect(body.ingest_path).toBe("/ingest");
  expect(body.token).toMatch(/^ahm_[A-Za-z0-9_-]{43}$/);
  expect(Uint8Array.fromBase64(body.token.slice(4), { alphabet: "base64url" })).toHaveLength(32);
  return body.token;
}
const post = (bearer: string, input: unknown, headers = {}) => request("/ingest", {
  method: "POST", headers: { "Content-Type": "application/json", ...headers }, body: JSON.stringify(input),
}, bearer);
const count = (table: string) => db.prepare(`SELECT count(*) AS n FROM ${table}`).first<number>("n");
const keyOf = async (bearer: string) => new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(bearer)));
const names = ["get_daily_metrics", "get_health_summary", "get_trends", "log_weight"];
const legacy = "2025-11-25";
const modern = "2026-07-28";
async function rpc(bearer: string, method: string, params: object = {}, version = modern) {
  const headers = { Accept: "application/json, text/event-stream", "Content-Type": "application/json",
    "MCP-Protocol-Version": version, ...(version === modern ? { "Mcp-Method": method } : {}),
    ...("name" in params && version === modern ? { "Mcp-Name": String(params.name) } : {}) };
  return request("/mcp", { method: "POST", headers, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method,
    params: version === modern ? { ...params, _meta: { "io.modelcontextprotocol/protocolVersion": version,
      "io.modelcontextprotocol/clientCapabilities": {} } } : params }) }, bearer);
}
async function packet(response: Response) {
  const body = await response.text();
  return JSON.parse(body.startsWith("{") ? body : body.split("\n").find(line => line.startsWith("data: "))!.slice(6));
}

beforeAll(() => applyD1Migrations(db, env.HOSTED_MIGRATIONS, "d1_hosted_migrations"));
beforeEach(async () => {
  await db.prepare("DELETE FROM tenants").run();
  await db.prepare("UPDATE issuance_budget SET issued = 0").run();
  vi.restoreAllMocks();
});

it("fails closed on wrong mode and bindings and closes issuance before reaching D1", async () => {
  expect((await issue({ ISSUANCE_ENABLED: "false", HOSTED_DB: { prepare: () => { throw Error("unexpected query"); } } })).status).toBe(503);
  for (const overrides of [{ MODE: "private" }, { DB: env.DB }, { API_TOKEN: "" }, { WEBHOOK_FORWARD_URL: "https://example.test" },
    { INGEST_DIAGNOSTICS: "0" }, { RETENTION_DAYS: "91" }, { IDLE_DAYS: "30" }, { HOSTED_DB: env.DB }]) {
    expect((await request("/health", {}, undefined, overrides)).status).toBe(503);
  }
  expect(await count("tenants")).toBe(0);
});

it("keeps same-day metrics, receipt IDs, segments and both MCP transports scoped", async () => {
  const a = await token();
  const b = await token();
  const send = (key: string, steps: number) => post(key, { date: date(), steps }, {
    "X-Sync-Source": "shortcut_watch", "X-Sync-Segment": "activity",
  });
  const [aWrite, bWrite] = await Promise.all([send(a, 71), send(b, 882)]);
  expect(await aWrite.json()).toMatchObject({ ok: true, written: 1, actual_written: 1 });
  expect(await (await send(a, 71)).json()).toMatchObject({ written: 1, actual_written: 0 });
  const latest = await (await request("/api/latest.json", {}, a)).json<{ rows: object[] }>();
  expect(latest.rows).toHaveLength(1);
  expect(latest.rows[0]).toMatchObject({ steps: 71 });
  expect(latest.rows[0]).not.toHaveProperty("k");
  expect(await (await request("/api/latest.md", {}, a)).text()).toContain("| 71 |");
  for (const [id, length] of [[aWrite.headers.get("X-Sync-Receipt-Id"), 1], [bWrite.headers.get("X-Sync-Receipt-Id"), 0]]) {
    expect((await (await request("/api/sync-status?id=" + id + "&segment=activity", {}, a)).json<{ attempts: object[] }>()).attempts)
      .toHaveLength(length as number);
  }
  expect((await packet(await rpc(a, "initialize", { protocolVersion: legacy, capabilities: {}, clientInfo: { name: "synthetic", version: "1" } }, legacy))).result.protocolVersion).toBe(legacy);
  expect((await packet(await rpc(a, "server/discover"))).result.supportedVersions).toContain(modern);
  for (const version of [legacy, modern]) {
    expect((await packet(await rpc(a, "tools/list", {}, version))).result.tools.map((tool: { name: string }) => tool.name).sort()).toEqual(names);
    const call = async (name: string, args: object = {}) => JSON.parse((await packet(await rpc(a, "tools/call", { name, arguments: args }, version))).result.content[0].text);
    expect(await call("get_daily_metrics", { date: date() })).toMatchObject({ steps: 71 });
    expect(await call("get_health_summary")).toMatchObject({ rows: [{ steps: 71 }] });
    expect(await call("get_trends")).toMatchObject({ steps: { current: { average: 71, count: 1 } } });
    expect(await call("log_weight", { weight_kg: 42 })).toEqual({ ok: true, date: date() });
  }
  expect(await (await request("/api/latest.json", {}, b)).json()).toMatchObject({ rows: [{ steps: 882, weight_kg: null }] });
});

it("preserves partitioned sleep across Watch formats without storing text or crossing tenants", async () => {
  const [a, b] = await Promise.all([token(), token()]);
  const day = shift(date(), -1);
  const stamp = (hour: string) => `${day}T${hour}:00:00.000Z`;
  const headers = { "X-Sync-Source": "shortcut_watch", "X-Sync-Segment": "sleep" };
  const decoy = "synthetic-sleeper@example.test";
  const aOld = { date: day, sleep_hours: 8, sleep_core_hours: 4, sleep_deep_hours: 2, sleep_rem_hours: 2 };
  expect(await (await post(a, aOld)).json()).toMatchObject({ actual_written: 1 });
  const columns = { lines: `watch_window|${day}\nwatch_columns_v1|sleep`, count: 5,
    start: ["00", "01", "03", "06", "02"].map(stamp).join("\n"),
    end: ["06", "04", "05", "07", "03"].map(stamp).join("\n"), value: "Asleep\nCore\nDeep\nAwake\nCore" };
  const aWrite = await post(a, columns, headers);
  expect(aWrite.status).toBe(200);
  expect(await aWrite.json()).toMatchObject({ ok: true, written: 1, actual_written: 1 });
  const lines = { lines: [`watch_window|${day}`, `sleep|${stamp("01")}|${stamp("03")}|REM|`,
    `sleep_raw|${day}|{"method":"interval_union","name":"${decoy}"}`,
    `notes|${day}|${decoy}`, `steps|${day}|56`].join("\n") };
  const bWrite = await post(b, lines, headers);
  expect(bWrite.status).toBe(200);
  expect(await bWrite.json()).toEqual({ ok: true, written: 1, actual_written: 1, warnings: ["text_fields_discarded"] });
  const strict = await request("/ingest", { method: "POST", headers: { "Content-Type": "text/plain", ...headers },
    body: lines.lines.replace(`watch_window|${day}`, `since|${shift(day, -1)}T00:00:00Z`) }, b);
  expect(strict.status).toBe(200);
  expect(await strict.json()).toEqual({ ok: true, written: 1, actual_written: 0, warnings: ["text_fields_discarded"] });
  expect(await (await post(a, columns, headers)).json()).toEqual({ ok: true, written: 1, actual_written: 0, warnings: [] });

  const aSleep = { date: day, sleep_hours: 6, sleep_core_hours: 2, sleep_deep_hours: 1, sleep_rem_hours: 0, sleep_awake_hours: 1 };
  const bSleep = { date: day, sleep_hours: 2, sleep_core_hours: 0, sleep_deep_hours: 0, sleep_rem_hours: 2, steps: 56 };
  const responses: unknown[] = [];
  for (const [bearer, own, other, expected] of [
    [a, aWrite, bWrite, aSleep], [b, bWrite, aWrite, bSleep],
  ] as const) {
    const latest = await (await request("/api/latest.json", {}, bearer)).json<{ rows: unknown[] }>();
    expect(latest.rows).toEqual([expect.objectContaining({ ...expected, sleep_raw: null, notes: null })]);
    const mcp = await packet(await rpc(bearer, "tools/call", { name: "get_daily_metrics", arguments: { date: day } }));
    expect(JSON.parse(mcp.result.content[0].text)).toEqual(latest.rows[0]);
    const receipt = async (write: Response) => (await request("/api/sync-status?id=" + write.headers.get("X-Sync-Receipt-Id")
      + "&segment=sleep", {}, bearer)).json<{ attempts: unknown[] }>();
    const ownReceipt = await receipt(own);
    expect(ownReceipt.attempts).toEqual([expect.objectContaining({ parsed: 1, written: 1, error_code: null,
      ...(bearer === a ? { received: 5, dropped: 0, drop_reasons: {} }
        : { received: 4, dropped: 2, drop_reasons: { text_fields_discarded: 2 } }) })]);
    expect((await receipt(other)).attempts).toEqual([]);
    responses.push(latest, mcp, ownReceipt, await (await request("/api/latest.md", {}, bearer)).text());
  }
  const stored = await Promise.all(["daily_metrics", "sync_receipts"].map(async table =>
    (await db.prepare(`SELECT * FROM ${table}`).all()).results));
  expect(JSON.stringify({ stored, responses })).not.toMatch(/synthetic-sleeper@example\.test|stage_partition|interval_union/);
});

it("atomically revokes, cascades and rejects an upload authenticated before deletion", async () => {
  const a = await token();
  const b = await token();
  await post(a, { date: date(), steps: 1 });
  await post(b, { date: date(), steps: 2 });
  const quota = { TENANT_REQUESTS_PER_DAY: "2" };
  const { readable, writable } = new TransformStream();
  const pending = request("/ingest", { method: "POST", headers: { "Content-Type": "application/json" }, body: readable,
    duplex: "half" } as RequestInit, a, quota);
  for (let attempts = 0; ; attempts++) {
    if (await db.prepare("SELECT 1 FROM tenants WHERE used = 2").first()) break;
    if (attempts === 100) throw Error("upload did not reserve quota");
  }
  expect((await request("/api/latest.json", {}, a, quota)).status).toBe(429);
  expect((await request("/api/data", { method: "DELETE" }, a, quota)).status).toBe(204);
  const writer = writable.getWriter();
  await writer.write(new TextEncoder().encode(JSON.stringify({ date: date(), steps: 999 })));
  await writer.close();
  expect((await pending).status).toBe(401);
  expect((await post(a, { date: date(), steps: 10 })).status).toBe(401);
  expect((await request("/api/data", { method: "DELETE" }, a)).status).toBe(401);
  expect(await count("tenants")).toBe(1);
  expect(await count("daily_metrics")).toBe(1);
  expect(await count("sync_receipts")).toBe(1);
});

it("bounds the UTC write window, expires at equality and renews an active lease", async () => {
  const a = await token();
  expect((await post(a, [{ date: shift(date(), -29), steps: 1 }, { date: date(), steps: 2 }])).status).toBe(200);
  expect((await post(a, [{ date: shift(date(), -30), steps: 3 }, { date: date(), steps: 4 }])).status).toBe(400);
  expect((await post(a, { date: shift(date(), 1), steps: 9 })).status).toBe(400);
  expect((await request("/api/latest.json?days=31", {}, a)).status).toBe(400);
  expect(await (await request("/api/latest.json?days=30", {}, a)).json()).toMatchObject({ rows: [{ steps: 2 }, { steps: 1 }] });
  await db.prepare("UPDATE tenants SET expires_at = unixepoch() + 100").run();
  expect((await request("/api/latest.json", {}, a)).status).toBe(200);
  expect(await db.prepare("SELECT expires_at - unixepoch() AS ttl FROM tenants").first<number>("ttl")).toBeGreaterThan(44 * 86400);
  await db.prepare("UPDATE tenants SET expires_at = unixepoch()").run();
  expect((await request("/api/latest.json", {}, a)).status).toBe(401);
  await worker.scheduled({} as ScheduledController, bindings);
  expect(await count("tenants")).toBe(0);
  expect(await count("daily_metrics")).toBe(0);
  expect(await count("sync_receipts")).toBe(0);
});

it("rejects mixed and unmarked databases at both runtime entries", async () => {
  const privateDB = env.LEGACY_DB as D1Database;
  await privateDB.prepare("CREATE TABLE daily_metrics (date TEXT PRIMARY KEY NOT NULL, steps INTEGER)").run();
  const probe = () => request("/health", {}, undefined, { HOSTED_DB: privateDB });
  expect((await probe()).status).toBe(503);
  await privateDB.prepare("CREATE TABLE hosted_deployment (kind TEXT, version INTEGER)").run();
  await privateDB.prepare("INSERT INTO hosted_deployment VALUES ('anonymous_hosted', 1)").run();
  expect((await probe()).status).toBe(503);
  const secret = "local-synthetic-private-test-credential";
  const read = () => new Request("https://private.example/api/latest.json", {
    headers: { Authorization: "Bearer " + secret },
  });
  expect((await privateWorker.fetch(read(), { DB: db, API_TOKEN: secret }, {} as ExecutionContext)).status).toBe(500);
  await db.prepare("DELETE FROM hosted_deployment").run();
  expect((await request("/health")).status).toBe(503);
  expect((await privateWorker.fetch(read(), { DB: db, API_TOKEN: secret }, {} as ExecutionContext)).status).toBe(500);
  await db.prepare("INSERT INTO hosted_deployment VALUES ('anonymous_hosted', 1)").run();
});

it("limits issuance input, global bursts, daily allocations and physical tenant slots", async () => {
  const issueWith = (init: RequestInit) => request("/v1/tokens", { ...init, method: "POST" });
  expect((await issueWith({ headers: { Origin: "https://elsewhere.example" } })).status).toBe(403);
  expect((await issueWith({ headers: { "Sec-Fetch-Site": "cross-site" } })).status).toBe(403);
  expect((await issueWith({ body: "{}" })).status).toBe(415);
  expect((await issueWith({ body: "{}", headers: { "Content-Type": "application/json" } })).status).toBe(201);
  expect((await issueWith({ body: "{\"identity\":\"synthetic@example.test\"}", headers: { "Content-Type": "application/json" } })).status).toBe(400);
  expect((await issueWith({ body: " ".repeat(65), headers: { "Content-Type": "application/json" } })).status).toBe(413);
  const limiter = vi.fn(async () => ({ success: false }));
  expect((await issue({ ISSUE_LIMIT: { limit: limiter } })).status).toBe(429);
  expect(limiter).toHaveBeenCalledWith({ key: "issue" });
  expect(await count("tenants")).toBe(1);

  const cap = { MAX_TENANTS: "2", ISSUE_PER_DAY: "2" };
  const concurrent = await Promise.all(Array.from({ length: 6 }, () => issue(cap)));
  expect(concurrent.filter(result => result.status === 201)).toHaveLength(1);
  const second = await concurrent.find(result => result.status === 201)!.json<{ token: string }>();
  expect((await request("/api/data", { method: "DELETE" }, second.token, cap)).status).toBe(204);
  expect((await issue(cap)).status).toBe(503);
  await db.prepare("UPDATE issuance_budget SET day = date('now','-1 day')").run();
  expect((await issue(cap)).status).toBe(201);
  await db.prepare("UPDATE tenants SET expires_at = unixepoch()").run();
  expect((await issue(cap)).status).toBe(503);
  await worker.scheduled({} as ScheduledController, bindings);
  expect((await issue(cap)).status).toBe(201);
});

it("bounds unknown authentication and concurrent daily quota without penalizing deletion", async () => {
  const a = await token();
  const authLimit = vi.fn(async () => ({ success: true }));
  const tenantLimit = vi.fn(async () => ({ success: true }));
  const overrides = { AUTH_LIMIT: { limit: authLimit }, TENANT_LIMIT: { limit: tenantLimit }, TENANT_REQUESTS_PER_DAY: "2" };
  const malformed = await request("/api/latest.json", {}, "wrong", overrides);
  expect(malformed.status).toBe(401);
  expect(authLimit).not.toHaveBeenCalled();
  const unknown = await request("/api/latest.json", {}, a.slice(0, 4) + "A".repeat(43), overrides);
  expect(unknown.status).toBe(401);
  expect(await unknown.text()).toBe(await malformed.text());
  expect(authLimit).toHaveBeenCalledWith({ key: "authenticate" });
  expect(tenantLimit).not.toHaveBeenCalled();
  const requests = await Promise.all(Array.from({ length: 6 }, () => request("/api/latest.json", {}, a, overrides)));
  expect(requests.filter(response => response.status === 200)).toHaveLength(2);
  expect(requests.filter(response => response.status === 429)).toHaveLength(4);
  const blocked = { limit: async ({ key }: { key: string }) => ({ success: key === "delete" }) };
  expect((await request("/api/latest.json", {}, a, { AUTH_LIMIT: blocked })).status).toBe(429);
  await db.prepare("UPDATE tenants SET quota_day = date('now','-1 day')").run();
  expect((await request("/api/latest.json", {}, a, overrides)).status).toBe(200);
  expect((await request("/api/data", { method: "DELETE" }, a, { AUTH_LIMIT: blocked, TENANT_LIMIT: blocked })).status).toBe(204);
});

it("preserves old Watch lines and new Watch columns without storing or echoing metadata", async () => {
  const methods = ["log", "warn", "error", "info", "debug"] as const;
  const logs = methods.map(method => vi.spyOn(console, method).mockImplementation(() => {}));
  const network = vi.spyOn(globalThis, "fetch").mockImplementation(async () => { throw Error("unexpected fetch"); });
  const a = await token();
  try {
    const decoy = "case-person@example.test";
    const prev = shift(date(), -1);
    const old = { lines: `watch_window|${date()}\nhrv_ms_sample|${prev}T01:00:00Z|25\nhrv_ms_sample|${prev}T02:00:00Z|35` };
    const columns = { lines: `watch_window|${date()}\nwatch_columns_v1|hrv`, count: 2,
      start: `${prev}T01:00:00.000Z\n${prev}T02:00:00.000Z`, value: "25\n35" };
    expect(await (await post(a, old)).json()).toMatchObject({ written: 1, actual_written: 1 });
    expect(await (await post(a, columns)).json()).toMatchObject({ written: 1, actual_written: 0 });
    const failure = await post(a, { ...columns, start: decoy });
    expect(failure.status).toBe(200);
    expect(await failure.json()).toMatchObject({ ok: false, error: "invalid_payload" });
    const metadata = await post(a, { date: date(), steps: 52, notes: decoy.repeat(50),
      sleep_raw: { method: "stage_partition", name: decoy }, name: decoy, email: decoy }, {
      "X-Sync-Source": decoy, "X-Sync-Segment": decoy, "CF-Connecting-IP": "192.0.2.1",
    });
    expect(await metadata.json()).toMatchObject({ warnings: ["text_fields_discarded"] });
    const toolError = await rpc(a, "tools/call", { name: decoy });
    const noteError = await rpc(a, "tools/call", { name: "log_weight", arguments: { weight_kg: 42, note: decoy } });
    const batch = await request("/mcp", { method: "POST", headers: { "Content-Type": "application/json" },
      body: '[{"jsonrpc":"2.0","id":1,"method":"tools/list"}]' }, a);
    expect(batch.status).toBe(400);
    const results = await Promise.all([toolError.text(), noteError.text(),
      ...["/api/latest.json", "/api/latest.md", "/api/sync-status"].map(async path => (await request(path, {}, a)).text())]);
    expect(results[2]).toContain('"hrv_ms":30');
    expect(results[4]).toContain('"source":"unknown"');
    const stored = await Promise.all(["daily_metrics", "sync_receipts", "tenants"].map(async table =>
      (await db.prepare(`SELECT * FROM ${table}`).all()).results));
    expect(await db.prepare("SELECT length(k) AS bytes, typeof(k) AS type FROM tenants").first()).toEqual({ bytes: 32, type: "blob" });
    expect(JSON.stringify({ stored, results })).not.toMatch(/case-person@example\.test|192\.0\.2\.1|ahm_/);
    expect(network).not.toHaveBeenCalled();
    for (const spy of logs) expect(spy).not.toHaveBeenCalled();
  } finally {
    vi.restoreAllMocks();
  }
});

it("rolls back a partially failed batch and scopes best-effort receipts to the owning tenant", async () => {
  const a = await token();
  const b = await token();
  const prev = shift(date(), -1);
  const bWrite = await post(b, { date: date(), steps: 9 });
  const key = await keyOf(a);
  await db.prepare(`CREATE TRIGGER test_error BEFORE INSERT ON daily_metrics WHEN new.steps = 733
    BEGIN SELECT RAISE(ABORT, 'synthetic SQL error'); END`).run();
  const failed = await post(a, [{ date: prev, steps: 1 }, { date: date(), steps: 733 }]);
  expect(failed.status).toBe(500);
  expect(await failed.json()).toEqual({ ok: false, error: "internal_error" });
  expect((await (await request("/api/latest.json", {}, a)).json<{ rows: object[] }>()).rows).toEqual([]);
  expect((await (await request("/api/sync-status", {}, a)).json<{ attempts: object[] }>()).attempts).toMatchObject([
    { http_status: 500, written: 0, drop_reasons: { write_failed: 2 } },
  ]);
  await db.prepare("DROP TRIGGER test_error").run();
  await db.prepare(`CREATE TRIGGER test_receipt_error BEFORE INSERT ON sync_receipts
    BEGIN SELECT RAISE(ABORT, 'synthetic receipt error'); END`).run();
  const accepted = await post(a, { date: prev, steps: 23 });
  expect(accepted.status).toBe(200);
  expect(accepted.headers.has("X-Sync-Receipt-Id")).toBe(false);
  expect(await db.prepare("SELECT steps FROM daily_metrics WHERE k = ?").bind(key).first("steps")).toBe(23);
  expect(await db.prepare("SELECT COUNT(*) AS n FROM sync_receipts WHERE id = ?")
    .bind(bWrite.headers.get("X-Sync-Receipt-Id")).first("n")).toBe(1);
  await db.prepare("DROP TRIGGER test_receipt_error").run();
  expect(await count("hosted_assertion")).toBe(0);
});

it("prunes the 31st date and 201st receipt without evicting another tenant", async () => {
  const a = await token();
  const b = await token();
  const key = await keyOf(a);
  const bWrite = await post(b, { date: date(), steps: 7 });
  await db.prepare(`WITH RECURSIVE days(n) AS (VALUES(1) UNION ALL SELECT n+1 FROM days WHERE n<30)
    INSERT INTO daily_metrics(k,date,steps,updated_at) SELECT ?, date('now','-'||n||' days'), n, 'synthetic' FROM days`).bind(key).run();
  const before = await (await request("/api/latest.json?days=30", {}, a)).json<{ rows: { date: string }[] }>();
  expect(before.rows).toHaveLength(29);
  expect(before.rows.at(-1)?.date).toBe(shift(date(), -29));
  await db.prepare(`WITH RECURSIVE attempts(n) AS (VALUES(1) UNION ALL SELECT n+1 FROM attempts WHERE n<200)
    INSERT INTO sync_receipts(k,id,received_at,source,segment,http_status,parsed,written)
      SELECT ?, printf('%03d',n), strftime('%Y-%m-%dT%H:%M:%fZ','now','-1 minute'), 'rest', 'all', 200, 0, 0 FROM attempts`)
    .bind(key).run();
  await db.prepare(`UPDATE sync_receipts SET received_at = strftime('%Y-%m-%dT%H:%M:%fZ','now','-7 days') WHERE k = ? AND id = '001'`)
    .bind(key).run();
  expect((await request("/api/sync-status?segment=all&limit=50", {}, a)).status).toBe(200);
  const mixed = await post(a, [{ date: shift(date(), -1), steps: 1 }, { date: date(), steps: 3 }]);
  expect(await mixed.json()).toMatchObject({ written: 2, actual_written: 1 });
  expect(await db.prepare("SELECT COUNT(*) AS n FROM daily_metrics WHERE k = ?").bind(key).first("n")).toBe(30);
  expect(await db.prepare("SELECT COUNT(*) AS n FROM sync_receipts WHERE k = ?").bind(key).first("n")).toBe(200);
  expect(await db.prepare("SELECT id FROM sync_receipts WHERE k = ? AND id = '001'").bind(key).first()).toBeNull();
  await post(a, { date: date(), steps: 3 });
  expect(await db.prepare("SELECT COUNT(*) AS n FROM sync_receipts WHERE k = ?").bind(key).first("n")).toBe(200);
  expect(await db.prepare("SELECT id FROM sync_receipts WHERE id = ?").bind(bWrite.headers.get("X-Sync-Receipt-Id")).first()).not.toBeNull();
  const oldDate = await packet(await rpc(a, "tools/call", { name: "get_daily_metrics", arguments: { date: shift(date(), -30) } }));
  expect(oldDate.result.content[0].text).toBe("null");
  expect((await packet(await rpc(a, "tools/call", { name: "get_trends", arguments: { days: 16 } }))).result.isError).toBe(true);
});

it.each(["bad ingest", "MCP weight", "receipt"])("rejects %s paused until expiration", async operation => {
  const a = await token();
  const secret = await keyOf(a);
  const { readable, writable } = new TransformStream();
  let reached!: () => void;
  const rateCheck = new Promise<void>(resolve => { reached = resolve; });
  let release!: () => void;
  const paused = new Promise<void>(resolve => { release = resolve; });
  const overrides = { TENANT_LIMIT: { limit: async () => {
    reached();
    await paused;
    return { success: true };
  } } };
  let pending: Promise<Response>;
  let payload: string;
  if (operation === "MCP weight") {
    pending = request("/mcp", { method: "POST", headers: { Accept: "application/json, text/event-stream",
      "Content-Type": "application/json", "MCP-Protocol-Version": legacy }, body: readable, duplex: "half" } as RequestInit, a, overrides);
    payload = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: {
      name: "log_weight", arguments: { date: date(), weight_kg: 41 },
    } });
  } else {
    pending = request("/ingest", { method: "POST", headers: { "Content-Type": "application/json" },
      body: readable, duplex: "half" } as RequestInit, a, overrides);
    payload = operation === "bad ingest" ? "{" : JSON.stringify({ days: [] });
  }
  await rateCheck;
  await db.prepare("UPDATE tenants SET expires_at = unixepoch() WHERE k = ?").bind(secret).run();
  release();
  const writer = writable.getWriter();
  await writer.write(new TextEncoder().encode(payload));
  await writer.close();
  const result = await pending;
  expect(result.status).toBe(401);
  expect(result.headers.has("X-Sync-Receipt-Id")).toBe(false);
  expect(await count("daily_metrics")).toBe(0);
  expect(await count("sync_receipts")).toBe(0);
  expect(await count("tenants")).toBe(1);
});

it("restarts bounded Cron cleanup and preserves a tenant renewed before a scan", async () => {
  const a = await token();
  const b = await token();
  await post(a, { date: date(), steps: 42 });
  const aKey = await keyOf(a);
  const bKey = await keyOf(b);
  await db.prepare("UPDATE tenants SET expires_at = unixepoch() + 50 WHERE k = ?").bind(aKey).run();
  await db.prepare("UPDATE tenants SET expires_at = unixepoch() WHERE k = ?").bind(bKey).run();
  await db.prepare(`WITH RECURSIVE expired(n) AS (VALUES(1) UNION ALL SELECT n+1 FROM expired WHERE n<11)
    INSERT INTO tenants(k,expires_at,quota_day) SELECT CAST(printf('%032d',n) AS BLOB), unixepoch(), date('now') FROM expired`).run();
  await db.prepare(`INSERT INTO daily_metrics(k,date,steps,updated_at)
    VALUES (?, date('now','-30 days'),1,'synthetic')`).bind(aKey).run();
  await db.prepare(`UPDATE sync_receipts SET received_at = strftime('%Y-%m-%dT%H:%M:%fZ','now','-8 days') WHERE k = ?`).bind(aKey).run();
  expect(await (await request("/api/sync-status", {}, a)).json()).toMatchObject({ attempts: [] });
  await worker.scheduled({} as ScheduledController, bindings);
  expect(await count("tenants")).toBe(3);
  expect(await count("daily_metrics")).toBe(1);
  expect(await count("sync_receipts")).toBe(0);
  await worker.scheduled({} as ScheduledController, bindings);
  expect(await count("tenants")).toBe(1);
  expect(await db.prepare("SELECT expires_at - unixepoch() AS ttl FROM tenants").first<number>("ttl")).toBeGreaterThan(44 * 86400);
});
