import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync, readdirSync, realpathSync, statSync } from "node:fs";
import { parseArgs } from "node:util";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../", import.meta.url));
const wrangler = resolve(root, "node_modules/wrangler/bin/wrangler.js");
const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const accountId = /^[0-9a-f]{32}$/i;
const ledger = (name, table) => [
  ["table", name, name],
  ["index", `sqlite_autoindex_${name}_1`, name],
  ["table", "sqlite_sequence", "sqlite_sequence"],
].some(([type, object, owner]) => table.type === type && table.name === object && table.tbl_name === owner);
const internal = object => object.type === "table" && object.name === "_cf_KV" && object.tbl_name === "_cf_KV";

function requireCondition(condition, message) {
  if (!condition) throw new Error(message);
}

function run(args, env, capture = false) {
  const result = spawnSync(process.execPath, [wrangler, ...args], {
    cwd: root, env, timeout: 180_000, encoding: "utf8", stdio: capture ? ["ignore", "pipe", "pipe"] : "inherit",
  });
  requireCondition(result.error?.code !== "ETIMEDOUT", "Wrangler timed out before completing the requested operation.");
  requireCondition(!result.error && !result.signal && result.status === 0, "Wrangler did not complete the requested operation.");
  return result.stdout;
}

function readTarget(mode, options) {
  const hosted = mode === "hosted";
  requireCondition(hosted || mode === "private", "Select hosted or private.");
  requireCondition(Boolean(options.local) !== Boolean(options.remote) && (!hosted || options.local)
    && (!options.deploy || (options.remote && !hosted)), "Select an explicit supported local or remote mode.");
  const configPath = realpathSync(resolve(options.config ?? ""));
  requireCondition(dirname(configPath) === realpathSync(root), "Select an explicit Wrangler config in this checkout.");
  const config = JSON.parse(readFileSync(configPath, "utf8"));
  const binding = hosted ? "HOSTED_DB" : "DB";
  const migrationsDir = hosted ? "migrations-hosted" : "migrations";
  const migrationsTable = hosted ? "d1_hosted_migrations" : "d1_migrations";
  const target = config.d1_databases?.[0];
  requireCondition(config.main === (hosted ? "src/hosted.ts" : "src/index.ts")
    && /^[a-z0-9][a-z0-9-]{0,62}$/.test(config.name ?? "")
    && (hosted ? config.name === "apple-health-mcp-hosted" : config.name !== "apple-health-mcp-hosted")
    && !Object.hasOwn(config, "env") && config.d1_databases?.length === 1
    && target.binding === binding && typeof target.database_name === "string"
    && Object.keys(target).every(key => ["binding", "database_name", "database_id", "migrations_dir", "migrations_table"].includes(key))
    && (target.migrations_dir ?? "migrations") === migrationsDir
    && (target.migrations_table ?? "d1_migrations") === migrationsTable,
  "Config entry point, Worker name, D1 binding or migration target does not match the selected mode.");
  if (hosted) {
    const template = JSON.parse(readFileSync(resolve(root, "wrangler.hosted.jsonc"), "utf8"));
    requireCondition(Object.keys(config).every(key => Object.hasOwn(template, key))
      && config.vars?.MODE === "anonymous_hosted" && config.vars.ISSUANCE_ENABLED === "false"
      && Object.keys(config.vars).every(key => Object.hasOwn(template.vars, key))
      && config.workers_dev === false && config.preview_urls === false
      && config.observability?.enabled === false && config.observability?.logs?.enabled === false
      && config.observability?.logs?.invocation_logs === false && config.observability?.traces?.enabled === false
      && !config.observability?.logs?.destinations && !config.observability?.traces?.destinations,
    "Hosted migration requires the offline hosted config.");
  } else {
    requireCondition(!process.env.WRANGLER_CI_OVERRIDE_NAME || process.env.WRANGLER_CI_OVERRIDE_NAME === config.name,
      "Workers Builds must target the Worker named in the private config.");
    requireCondition(!Object.hasOwn(config.vars ?? {}, "MODE") && !Object.hasOwn(config.vars ?? {}, "HOSTED_DB"),
      "Private config contains hosted settings.");
  }
  requireCondition(!Object.hasOwn(target, "database_id") || (uuid.test(target.database_id)
    && (options.remote && !options["expect-db"] || options["expect-db"] === target.database_id)),
  "D1 identifier does not match the explicit migration target.");
  requireCondition(!options["expect-db"] || options["expect-db"] === target.database_id, "Unexpected D1 identifier.");
  requireCondition(!options.remote || uuid.test(target.database_id ?? ""), "Remote migration requires a provisioned D1 identifier.");

  const env = { ...process.env, WRANGLER_SEND_METRICS: "false" };
  const args = ["--config", configPath];
  if (options.local) {
    requireCondition(options["persist-to"], "Local migration requires an explicit persistence directory.");
    const persist = realpathSync(options["persist-to"]);
    requireCondition(statSync(persist).isDirectory(), "Local persistence target must be an existing directory.");
    args.push("--local", "--persist-to", persist);
  } else {
    const account = options["expect-account"] ?? env.CLOUDFLARE_ACCOUNT_ID ?? config.account_id;
    requireCondition(accountId.test(account ?? "") && (!config.account_id || config.account_id === account)
      && (!env.CLOUDFLARE_ACCOUNT_ID || env.CLOUDFLARE_ACCOUNT_ID === account) && !options["persist-to"],
    "Remote migration requires a matching Cloudflare account identifier.");
    env.CLOUDFLARE_ACCOUNT_ID = account;
    args.push("--remote");
  }
  return { args, env, configPath, binding, migrationsDir, migrationsTable };
}

function preflight(mode, target) {
  const { args, env, binding, migrationsDir, migrationsTable } = target;
  function query(sql) {
    const stdout = run(["d1", "execute", binding, ...args, "--command", sql, "--json"], env, true);
    const results = JSON.parse(stdout);
    requireCondition(results.length === 1 && results[0].success === true && Array.isArray(results[0].results),
      "D1 preflight could not confirm its target.");
    return results[0].results;
  }
  const catalog = query("SELECT type, name, tbl_name, sql FROM sqlite_schema ORDER BY name").filter(object => !internal(object));
  if (!catalog.length) return;
  const hasLedger = catalog.some(object => object.type === "table" && object.name === migrationsTable);
  requireCondition(hasLedger, "D1 preflight rejected an existing database without the selected mode's migration ledger.");
  const migrations = readdirSync(resolve(root, migrationsDir)).filter(name => name.endsWith(".sql")).sort();
  const applied = query(`SELECT name FROM ${migrationsTable} ORDER BY id`).map(row => row.name);
  requireCondition(applied.length > 0 && applied.every((name, index) => name === migrations[index]),
    "D1 preflight rejected the migration history.");
  const app = catalog.filter(object => !ledger(migrationsTable, object));
  if (mode === "hosted") {
    // The normalized SQLite catalog of the version 1 app objects. A future
    // schema version must retain an explicit preflight check for each upgrade source.
    const snapshot = app.map(({ type, name, tbl_name, sql }) => [type, name, tbl_name, sql?.replace(/\s+/g, " ") ?? null]);
    const fingerprint = createHash("sha256").update(JSON.stringify(snapshot)).digest("hex");
    requireCondition(applied.length === 1 && fingerprint === "49c695b5bd0e0269792f499d5987c279634cf5d492ab09c8f9a1dde4561f5c3e",
      "D1 preflight rejected the hosted schema.");
    const marker = query("SELECT kind, version FROM hosted_deployment");
    requireCondition(marker.length === 1 && marker[0].kind === "anonymous_hosted" && marker[0].version === 1,
      "D1 preflight rejected the hosted marker.");
  } else {
    const expected = ["table:daily_metrics:daily_metrics", "index:sqlite_autoindex_daily_metrics_1:daily_metrics"];
    if (applied.includes("0003_sync_receipts.sql")) {
      expected.push("table:sync_receipts:sync_receipts", "index:sqlite_autoindex_sync_receipts_1:sync_receipts");
    }
    const names = app.map(row => [row.type, row.name, row.tbl_name].join(":")).sort();
    requireCondition(JSON.stringify(names) === JSON.stringify(expected.sort()), "D1 preflight rejected the private schema.");
  }
}

try {
  const [mode, ...args] = process.argv.slice(2);
  const { values } = parseArgs({ args, options: {
    config: { type: "string" }, local: { type: "boolean" }, remote: { type: "boolean" },
    "persist-to": { type: "string" }, "expect-db": { type: "string" }, "expect-account": { type: "string" }, deploy: { type: "boolean" },
  } });
  requireCondition(values.config, "An explicit --config argument is required.");
  const target = readTarget(mode, values);
  preflight(mode, target);
  run(["d1", "migrations", "apply", target.binding, ...target.args], target.env);
  if (values.deploy) run(["deploy", "--config", target.configPath], target.env);
} catch (cause) {
  // Do not dump the contents of a user-supplied config or remote response.
  console.error(cause instanceof SyntaxError ? "D1 preflight could not parse its config or target." : cause.message);
  process.exitCode = 1;
}
