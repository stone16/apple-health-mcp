import { readFileSync } from "node:fs";
import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

export default defineConfig({
  plugins: [cloudflareTest(async () => ({
    wrangler: { configPath: "./wrangler.jsonc" },
    miniflare: {
      d1Databases: ["DB", "SCHEMA_DB", "LEGACY_DB", "NO_RECEIPTS_DB"],
      bindings: {
        MIGRATIONS: await readD1Migrations("./migrations"),
        SCHEMA: readFileSync("schema.sql", "utf8"),
      },
    },
  }))],
});
