import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

const hosted = "wrangler.hosted.jsonc";
const privateConfig = "wrangler.jsonc";
const wrangler = "node_modules/wrangler/bin/wrangler.js";
const wrapper = "scripts/migrate.mjs";
const dbId = "00000000-0000-4000-8000-000000000001";
const env = { ...process.env, WRANGLER_SEND_METRICS: "false", NO_COLOR: "1" };
const run = (script, args) => spawnSync(process.execPath, [script, ...args], { env, encoding: "utf8" });
const pass = result => assert.equal(result.status, 0, result.stderr || result.stdout);
const reject = (result, reason) => {
  assert.equal(result.status, 1);
  assert.match(result.stderr, reason);
};
const local = (config, persist) => ["--local", "--persist-to", persist, "--config", config];
const migrate = (mode, config, persist, ...extra) => run(wrapper, [mode, ...local(config, persist), ...extra]);
const binding = mode => mode === "hosted" ? "HOSTED_DB" : "DB";
function sql(mode, config, persist, command) {
  const result = run(wrangler, ["d1", "execute", binding(mode), ...local(config, persist), "--command", command, "--json"]);
  pass(result);
  return JSON.parse(result.stdout)[0].results;
}
const catalog = (mode, config, persist) =>
  sql(mode, config, persist, "SELECT name, type, sql FROM sqlite_schema ORDER BY name");

async function serve(t, config, persist, vars = []) {
  const child = spawn(process.execPath, [wrangler, "dev", ...local(config, persist),
    "--ip", "127.0.0.1", "--port", "0", ...vars.flatMap(value => ["--var", value])], {
    stdio: ["ignore", "pipe", "pipe"], env,
  });
  const exited = new Promise(resolve => child.once("close", resolve));
  t.after(async () => {
    child.kill();
    await exited;
  });
  return new Promise((resolve, reject) => {
    let output = "";
    const timeout = setTimeout(() => reject(new Error("Local Wrangler did not start")), 10000);
    child.once("error", reject);
    child.once("close", () => {
      clearTimeout(timeout);
      reject(new Error("Local Wrangler exited before becoming ready"));
    });
    function started(chunk) {
      output += chunk;
      const url = /Ready on (http:\/\/127\.0\.0\.1:\d+)/.exec(output)?.[1];
      if (url) {
        clearTimeout(timeout);
        resolve(url);
      }
    }
    child.stdout.on("data", started);
    child.stderr.on("data", started);
  });
}

test("Wrangler timeout reports only the operation outcome", () => {
  const stub = `
    import child from "node:child_process";
    import { syncBuiltinESMExports } from "node:module";
    child.spawnSync = (command, args, options) => ({
      status: null, error: { code: options.timeout === 180_000 ? "ETIMEDOUT" : "EINVAL" },
      stdout: "synthetic response", stderr: "synthetic config",
    });
    syncBuiltinESMExports();
  `;
  const result = run("--import", [`data:text/javascript,${encodeURIComponent(stub)}`, wrapper,
    "private", ...local(privateConfig, tmpdir())]);
  assert.equal(result.status, 1);
  assert.equal(result.stdout, "");
  assert.equal(result.stderr.trim(), "Wrangler timed out before completing the requested operation.");
});

test("Wrangler preflight verifies isolation, zero wrong-target mutations, and repeatable local migrations", t => {
  const scratch = mkdtempSync(join(tmpdir(), "apple-health-mcp-cli-"));
  const fixtures = mkdtempSync(".cli-migrations-");
  const fileSuffix = fixtures.slice(1);
  const configPaths = [`.${fileSuffix}-private.jsonc`, `.${fileSuffix}-hosted.jsonc`, `.${fileSuffix}-bad.jsonc`];
  t.after(() => {
    rmSync(scratch, { recursive: true, force: true });
    rmSync(fixtures, { recursive: true, force: true });
    for (const file of configPaths) rmSync(file, { force: true });
  });
  const [privateFixture, hostedFixture, wrongConfig] = configPaths;
  const writeConfig = (source, path, change = () => {}) => {
    const config = JSON.parse(readFileSync(source, "utf8"));
    config.d1_databases[0].database_id = dbId;
    change(config);
    writeFileSync(path, JSON.stringify(config));
  };
  writeConfig(privateConfig, privateFixture);
  writeConfig(hosted, hostedFixture);
  writeConfig(hosted, wrongConfig, config => { config.workers_dev = true; });

  const privatePersist = mkdtempSync(join(scratch, "private-"));
  const hostedPersist = mkdtempSync(join(scratch, "hosted-"));
  const expected = ["--expect-db", dbId];
  reject(migrate("hosted", wrongConfig, privatePersist, ...expected), /offline hosted config/);
  reject(migrate("hosted", hostedFixture, privatePersist), /D1 identifier/);
  reject(migrate("hosted", privateFixture, privatePersist, ...expected), /does not match the selected mode/);
  pass(migrate("private", privateFixture, privatePersist, ...expected));
  pass(migrate("private", privateFixture, privatePersist, ...expected));
  sql("private", privateFixture, privatePersist,
    "INSERT INTO daily_metrics(date,steps,updated_at) VALUES ('2001-02-03',37,'2001-02-03T00:00:00Z')");
  const before = catalog("private", privateFixture, privatePersist);
  const history = sql("private", privateFixture, privatePersist, "SELECT name FROM d1_migrations ORDER BY id");
  assert.ok(before.some(row => row.name === "d1_migrations"));
  assert.equal(history.length, 3);
  // Distinct binding names with the same ID reach the same local physical database.
  assert.deepEqual(catalog("hosted", hostedFixture, privatePersist), before);
  reject(migrate("hosted", hostedFixture, privatePersist, ...expected), /without the selected mode's migration ledger/);
  assert.deepEqual(catalog("private", privateFixture, privatePersist), before);
  assert.deepEqual(sql("private", privateFixture, privatePersist, "SELECT name FROM d1_migrations ORDER BY id"), history);
  assert.deepEqual(sql("private", privateFixture, privatePersist, "SELECT steps FROM daily_metrics"), [{ steps: 37 }]);

  pass(migrate("hosted", hostedFixture, hostedPersist, ...expected));
  pass(migrate("hosted", hostedFixture, hostedPersist, ...expected));
  const cleanHosted = catalog("hosted", hostedFixture, hostedPersist);
  reject(migrate("private", privateFixture, hostedPersist, ...expected), /without the selected mode's migration ledger/);
  assert.deepEqual(catalog("hosted", hostedFixture, hostedPersist), cleanHosted);
  sql("hosted", hostedFixture, hostedPersist, "UPDATE d1_hosted_migrations SET name = 'unrecognized.sql'");
  reject(migrate("hosted", hostedFixture, hostedPersist, ...expected), /rejected the migration history/);
  assert.deepEqual(catalog("hosted", hostedFixture, hostedPersist), cleanHosted);

  const legacy = mkdtempSync(join(scratch, "legacy-"));
  pass(run(wrangler, ["d1", "execute", "HOSTED_DB", ...local(hosted, legacy), "--file", "migrations/0001_init.sql"]));
  const oldCatalog = catalog("hosted", hosted, legacy);
  reject(migrate("hosted", hosted, legacy), /without the selected mode's migration ledger/);
  assert.deepEqual(catalog("hosted", hosted, legacy), oldCatalog);
  const direct = run(wrangler, ["d1", "migrations", "apply", "HOSTED_DB", ...local(hosted, legacy)]);
  reject(direct, /CHECK constraint failed/);
  assert.deepEqual(catalog("hosted", hosted, legacy).filter(row =>
    !["d1_hosted_migrations", "sqlite_autoindex_d1_hosted_migrations_1", "sqlite_sequence"].includes(row.name)), oldCatalog);
  assert.deepEqual(sql("hosted", hosted, legacy, "SELECT name FROM d1_hosted_migrations"), []);

  const foreign = mkdtempSync(join(scratch, "foreign-"));
  sql("hosted", hosted, foreign, "CREATE TABLE unrelated (v TEXT)");
  const oldForeign = catalog("hosted", hosted, foreign);
  reject(migrate("hosted", hosted, foreign), /without the selected mode's migration ledger/);
  assert.deepEqual(catalog("hosted", hosted, foreign), oldForeign);

  const partial = mkdtempSync(join(scratch, "partial-"));
  writeConfig(hosted, wrongConfig, config => { config.d1_databases[0].migrations_dir = fixtures; });
  writeFileSync(join(fixtures, "0001_test_rollback.sql"),
    "CREATE TABLE would_be_partial (v INTEGER CHECK (v = 1)); INSERT INTO would_be_partial VALUES (0);");
  reject(migrate("hosted", wrongConfig, partial, ...expected), /migration target/);
  reject(run(wrangler, ["d1", "migrations", "apply", "HOSTED_DB", ...local(wrongConfig, partial)]), /CHECK constraint failed/);
  assert.equal(catalog("hosted", wrongConfig, partial).some(row => row.name === "would_be_partial"), false);
  assert.deepEqual(sql("hosted", wrongConfig, partial, "SELECT name FROM d1_hosted_migrations"), []);
});

test("real Wrangler dev serves the separate offline Worker bundles with local D1", async t => {
  const state = mkdtempSync(join(tmpdir(), "apple-health-mcp-http-"));
  const privateState = mkdtempSync(join(state, "private-"));
  const hostedState = mkdtempSync(join(state, "hosted-"));
  pass(migrate("private", privateConfig, privateState));
  pass(migrate("hosted", hosted, hostedState));
  const privateClosed = await serve(t, privateConfig, privateState);
  assert.equal((await fetch(privateClosed + "/api/latest.json")).status, 500);
  const secret = "synthetic-wrangler-dev-test-credential";
  const single = await serve(t, privateConfig, privateState, ["API_TOKEN:" + secret]);
  const anonymous = await serve(t, hosted, hostedState, ["ISSUANCE_ENABLED:true"]);
  t.after(() => rmSync(state, { recursive: true, force: true }));
  const issued = await fetch(anonymous + "/v1/tokens", { method: "POST" });
  assert.equal(issued.status, 201);
  const { token } = await issued.json();
  const date = new Date().toISOString().slice(0, 10);
  for (const [base, bearer, steps] of [[single, secret, 11], [anonymous, token, 22]]) {
    const auth = { Authorization: "Bearer " + bearer };
    const uploaded = await fetch(base + "/ingest", {
      method: "POST", headers: { ...auth, "Content-Type": "application/json" }, body: JSON.stringify({ date, steps }),
    });
    assert.equal(uploaded.status, 200);
    assert.ok(uploaded.headers.get("x-sync-receipt-id"));
    const read = await fetch(base + "/api/latest.json", { headers: auth });
    assert.equal(read.headers.get("cache-control"), "no-store");
    const body = await read.json();
    assert.equal(body.rows.length, 1);
    assert.equal(body.rows[0].steps, steps);
    assert.equal(Object.hasOwn(body.rows[0], "k"), false);
  }
});
