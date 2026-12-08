# Apple Health MCP

## Where things live

| Change | Path |
| --- | --- |
| HTTP routing, bearer checks, forwarding | `src/index.ts` |
| Ingest formats and sleep aggregation | `src/ingest.ts` |
| Daily rows, writes and calendar windows | `src/db.ts` |
| MCP tools and transport | `src/mcp.ts` |
| Schema and initial migration | `schema.sql`, `migrations/0001_init.sql` |
| Worker and D1 verification | `test/worker.test.ts` |
| Shortcut generator and structure tests | `shortcut/` |
| Installation and client support | `README.md` |

Run `npm run check` and `npm test` before handing off changes. For deployment
changes, also run `npx wrangler deploy --dry-run`. After the initial migration is
released, add subsequent migration files and update the reference schema.

Use synthetic data in tests and examples. Keep personal records, deployment
configuration, credentials and signed Shortcut containers outside the repository.
