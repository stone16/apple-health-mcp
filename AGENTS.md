# Apple Health MCP

## Where things live

| Change | Path |
| --- | --- |
| HTTP routing, bearer checks, forwarding | `src/index.ts` |
| Hosted Worker and storage | `src/hosted.ts`, `src/hosted-db.ts` |
| Shared HTTP helpers and sync receipts | `src/http.ts`, `src/receipts.ts` |
| Ingest formats and sleep aggregation | `src/ingest.ts` |
| Daily rows, writes and calendar windows | `src/db.ts` |
| MCP tools and transport | `src/mcp.ts` |
| Schema and initial migration | `schema.sql`, `migrations/0001_init.sql` |
| Watch metrics and sync receipts | `migrations/0002_watch_metrics.sql`, `migrations/0003_sync_receipts.sql` |
| Hosted schema | `migrations-hosted/0001_hosted_init.sql` |
| Migration CLI and verification | `scripts/migrate.mjs`, `test/cli-migrations.mjs` |
| Worker and D1 verification | `test/worker.test.ts`, `test/hosted.test.ts` |
| Shortcut generator and structure tests | `shortcut/` |
| Installation and hosted setup | `README.md`, `HOSTED.md` |
| Clients and skills | `clients/`, `skills/` |

Run `npm run check`, `npm test`, and `npm run test:migrations` before handing off
changes. For deployment changes, also run `npx wrangler deploy --dry-run`.
After the initial migration is released, add subsequent migration files and update the reference schema.

Use synthetic data in tests and examples. Keep personal records, deployment
configuration, credentials and signed Shortcut containers outside the repository.
