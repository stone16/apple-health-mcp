# Anonymous hosted Worker

`wrangler.hosted.jsonc` uses the separate `apple-health-mcp-hosted` Worker,
`HOSTED_DB` binding, and `migrations-hosted` directory and ledger. It ships
with issuance, `workers.dev`, preview URLs, and observability disabled and
has no public routes or outbound forwarding. Its rate limiter namespace
numbers are template values. Select unused namespaces in the intended account
before any authorized deployment.

## Local validation

Use Node.js 22+, Wrangler from the lockfile, and synthetic data. Run these from
the repository root.

```sh
npm ci
npm run check
npm test
npm run test:migrations
npx wrangler deploy --dry-run --config wrangler.jsonc
npx wrangler deploy --dry-run --config wrangler.hosted.jsonc

state="$(mktemp -d)"
node scripts/migrate.mjs hosted --local --config wrangler.hosted.jsonc --persist-to "$state"
npx wrangler dev --local --ip 127.0.0.1 --config wrangler.hosted.jsonc --persist-to "$state" --var ISSUANCE_ENABLED:true
```

The migration command reads the catalog with Wrangler before applying any
migration. It accepts a fresh database or the supported hosted schema with its
matching ledger. Repeating it is safe. A test config containing a synthetic
`database_id` also requires `--expect-db` with that ID. Run migrations while
other processes are disconnected from the local database. The hosted script
supports local migration only. Keep private deployment configs outside Git.

## Issuance and sync

`POST /v1/tokens` accepts an absent body or an empty JSON object up to 64 bytes.
It rejects query parameters and browser Origin requests. A successful response
returns one 256-bit bearer token, its initial idle expiry, and `/ingest`.
Store the token in a secret manager and enter it once in the Shortcut's Token
field. Use the Worker's HTTPS URL plus `/ingest` for a native Shortcut once an
endpoint is authorized. There is no token recovery. D1 stores the SHA-256 digest
and the lease and quota counters.

Example with a synthetic local tenant. The terminal displays the one-time issuance
response. The subsequent prompt reads the token without echo and passes it to curl
via standard input.

```sh
curl --fail-with-body -X POST http://127.0.0.1:8787/v1/tokens
read -rs hosted_bearer
printf 'header = "Authorization: Bearer %s"\n' "$hosted_bearer" |
  curl --config - --fail-with-body http://127.0.0.1:8787/api/latest.json
unset hosted_bearer
```

Hosted uses the existing ingest payloads, REST JSON and Markdown, receipt lookup
by ID and segment, and modern and legacy MCP handshakes with the four health
tools. Send one MCP RPC per HTTP request. Hosted discards client-supplied
`notes` and `sleep_raw` before comparing sleep fields, so older line uploads
can still update numeric metrics. Ingest reports `text_fields_discarded` when
these fields contain values. JSON and MCP return `null` for these columns, and
Markdown leaves them blank. The MCP `log_weight` tool accepts weight and date.

Watch columns and older interval lines use the same stage partitioning as the
private Worker. `sleep_hours` includes unspecified sleep and overlapping time
that cannot be assigned to one stage. The named stage hours can sum to less than
`sleep_hours` because Hosted omits the two residual counts in `sleep_raw`.
Ingest returns `written` for accepted daily rows and `actual_written` for changed rows.
Receipt `written` tracks actual changes. Receipt metadata uses fixed codes and
allowlisted source categories. A receipt failure leaves a committed health write
intact. No response contains the tenant digest. Responses use `Cache-Control:
no-store`.

## Retention and deletion

- Hosted compares the day labels in uploads to the current UTC date. A 30-day
  window includes UTC today and the previous 29 dates. The lower bound moves
  at 00:00 UTC. Source-local labels immediately after local midnight can be
  a day ahead of UTC and get rejected until the UTC date catches up.
- A successful authenticated quota reservation extends the idle lease, even if
  later body validation fails. The default lease is 45 days. Tokens expire at
  equality with the D1 clock. Reads, writes and receipt storage check the
  current lease in D1. The UTC daily counters reset at midnight.
- The default strict limits are 20 new tokens per UTC day, 100 physical tenant
  slots and 60 authenticated attempts per tenant per UTC day. Deletion uses a
  separate short-term authentication bucket and bypasses the tenant limits.
  Location-level rate limits use constant keys for issuance and initial auth.
  The short per-tenant bucket uses the digest as its key. The app does not
  collect source IPs. Location-level counters are approximate. [Cloudflare
  Rate Limiting binding](https://developers.cloudflare.com/workers/runtime-apis/bindings/rate-limit/)
- Retention is configurable from 1 to 90 days and the idle lease from
  retention plus 7 days to 180 days. The per-day issuance maximum is 20
  and cannot exceed the slot limit, which is at most 100. Tenant daily quota
  is at most 300. Ingest accepts at most 30 daily rows per request and trends
  can use at most half the retention window for each comparison period.
  Receipts are visible for 7 days and capped at 200 per tenant. Scheduled
  cleanup runs hourly and deletes expired data in bounded batches. Expired
  tenants still occupy slots until cleanup.
- `DELETE /api/data` returns 204 after atomically revoking the token and
  cascading deletion of its daily rows and receipts in the live database.
  In-flight requests cannot recreate the tenant. A replay receives 401.
  Responses already read remain with their recipients. D1 Time Travel is on
  by default and allows recovery for 7 days on Workers Free and 30 days on
  Workers Paid. A historic restore can also resurrect revoked credentials.
  Keep restored data offline and use a fresh database for new live issuance.
  [D1 Time Travel](https://developers.cloudflare.com/d1/reference/time-travel/)

## Before public operation

Local workerd checks protocol and storage behavior. On an independently
authorized Free account, verify the 10 ms CPU limit with maximum Watch
payloads, D1 and Rate Limiting binding availability and limits, Cron, and real
Shortcut and MCP client connectivity. Check platform request metadata separately.
Invalid and unauthenticated traffic still uses platform resources. Paid does
not provide a hard zero-cost ceiling, and its account-level Workers spending
limit excludes D1. [Workers limits](https://developers.cloudflare.com/workers/platform/limits/) ·
[D1 pricing](https://developers.cloudflare.com/d1/platform/pricing/) ·
[Workers spending limits](https://developers.cloudflare.com/workers/platform/spend-management/)
