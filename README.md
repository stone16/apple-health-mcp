# Apple Health MCP

Sync daily Apple Health totals from an iPhone to a Cloudflare Worker and read
them over REST or MCP. The root config uses one D1 database and one bearer
credential for a private single-tenant deployment.

## Deploy

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/stone16/apple-health-mcp)

The button uses the root config for a single-tenant deployment. Cloudflare
requires a public source repository. Confirm that your intended account uses
Workers Free and review the resources before approving provisioning. The setup
is expected to provision D1, write the new database ID into the root config,
prompt for `API_TOKEN` and detect `npm run deploy`. That command preflights the provisioned database
and migrates by binding name (`DB`). While the source is private, validation
is limited to local migrations and dry-runs. Live provisioning and secret
setup still need verification. [Cloudflare deployment button documentation](https://developers.cloudflare.com/workers/platform/deploy-buttons/)

The separate [anonymous hosted Worker](HOSTED.md) is available for local testing.

### CLI setup

Install Node.js 22 or newer and run `npm ci`. In a clone, use a private,
ignored copy of the deployment config. These commands provision live resources.
Select your intended Workers Free account before creating an empty D1 database.
Copy its returned `database_id` into the existing `DB` entry in that copy.
Set `account_id` in that copy or supply `CLOUDFLARE_ACCOUNT_ID` in the shell
for the account that owns this database.
Use a unique Worker and database name if your account already has those names.

```sh
cp wrangler.jsonc wrangler.local.jsonc
npx wrangler d1 create apple-health-mcp
# Set database_id in wrangler.local.jsonc before running the next commands.
node scripts/migrate.mjs private --remote --config wrangler.local.jsonc --deploy
npx wrangler secret put API_TOKEN --config wrangler.local.jsonc
```

Supply a randomly generated bearer token of at least 32 characters at the
Wrangler prompt. Use ASCII letters, digits or `._~+/=-`, with no whitespace.
Manage the copy in your secret manager. Protected routes fail
closed until a valid secret is configured. Repeat the migration and deploy
commands on upgrades. D1 tracks applied migrations, so rerunning them against an
up-to-date database is a no-op. Deployments that already have a bound D1 database
in the root config can use `npm run deploy` for both steps. If the button
fails after provisioning, check the generated config and build account for
the expected IDs, then rerun the build or use the CLI path above with those
same resources.

`TIMEZONE` is an IANA time zone for the read window and the default MCP weight
date. It defaults to UTC. `ALLOWED_ORIGINS` is an optional comma-separated list
of exact MCP Origin values. Requests without Origin can use MCP. Cross-origin
browser fetch has no CORS support.

To enable optional forwarding, add a secret named `WEBHOOK_FORWARD_URL` with an
HTTPS destination. After a successful ingest with at least one date to write,
one best-effort POST sends `{"event":"health.ingested","written":1}` with the
count for that request. Failures leave the D1 write intact.

## Sync from an iPhone

Generate a Shortcut using Python 3.10+ and sign it on a Mac signed in to Apple.

```sh
python3 shortcut/build_shortcut.py --output unsigned.shortcut
plutil -lint unsigned.shortcut
shortcuts sign --mode anyone -i unsigned.shortcut -o Apple-Health-Sync.shortcut

python3 shortcut/build_shortcut.py --with-sleep --output unsigned-sleep.shortcut
plutil -lint unsigned-sleep.shortcut
shortcuts sign --mode anyone -i unsigned-sleep.shortcut -o Apple-Health-Sync-Sleep.shortcut

python3 shortcut/build_shortcut.py --watch --output unsigned-watch.shortcut
plutil -lint unsigned-watch.shortcut
shortcuts sign --mode anyone -i unsigned-watch.shortcut -o Apple-Health-Sync-Watch.shortcut
```

Import the signed file on the iPhone. Fill in the two import questions once.

1. Enter your direct HTTPS Worker URL ending in `/ingest`, with no query,
   fragment or redirects. A custom domain uses the same format, for example
   `https://health.example.com/ingest`.
2. Paste the exact Worker `API_TOKEN` with no `Bearer` prefix or whitespace.

The configured copy stores both values in plain text, visible in its Shortcuts
editor. When Shortcuts **iCloud Sync** is enabled, the configured copy also syncs
to your other devices. To update the credentials, edit the first two Text
actions or reimport the signed file. See [Sync shortcuts](https://support.apple.com/guide/shortcuts/sync-shortcuts-apdb3a4240b0/ios).

Run the shortcut manually with the iPhone unlocked and grant the requested
Health and network permissions. Choose **Always Allow** when Shortcuts offers
it. The base version requests Steps and Walking + Running Distance. The Sleep
version also requests Sleep. Active Energy can be sent through REST. Successful
runs finish silently. Invalid setup stops with a prompt before Health or network
access. If the token has the correct format but the value differs, the Worker
returns HTTP 401.

In Shortcuts, create a personal automation that runs the configured shortcut.
Use a trigger that supports running without confirmation and enable that option
in the automation settings. Apple's current guide places **Allow Running When
Locked** under **Privacy**. Personal automations are disabled by default when
synced to another device. HealthKit may block reads when the phone locks, even
if the automation can run. See [Add automations](https://support.apple.com/guide/shortcuts/add-automations-apdfbdbd7123/ios)
and [HealthKit privacy](https://developer.apple.com/documentation/healthkit/protecting-user-privacy).

Shortcuts can still surface system permission prompts, HealthKit errors and
network errors. Check the iPhone's Health permissions and recent samples if
data is missing. For Sleep, verify category labels and sample start, end and
duration on your iOS version and language.

### Apple Watch

Import Apple-Health-Sync-Watch with the same URL and token settings. It uploads
eight independent POSTs in order: steps and distance, active calories, exercise
minutes, resting heart rate, HRV (SDNN), stand hours, sleep, and weight (kg).
The iPhone queries eight days of samples, or nine for sleep, to buffer the
earliest boundary. The Worker accepts samples for the seven calendar days ending
on the phone's run date, which the Shortcut captures once. The extra day buffers
can produce `outside_window` receipt counts. They cover the first full local day
and sleep intervals that start before it. Samples captured after midnight in a
run that crosses midnight can also be outside that run's fixed window.

HRV, Stand and Sleep send columns from a single sample collection per segment.
Each segment counts the entire query result before formatting columns. If the
count exceeds 1,500 HRV samples, 400 Stand samples or 1,500 Sleep samples, the
Shortcut sends the count with empty columns. The Worker refuses to write any
part of an oversized segment. An empty query that returns to Shortcuts still
sends a zero-count POST and preserves the stored values.

Use a Worker that supports `watch_columns_v1` with this Watch Shortcut.
The Worker returns HTTP 200 with `{"ok":false,"error":"invalid_payload"}` for
business rejections of a recognized column request so the Shortcut can continue
to the next POST. Check the receipt's error and counts to see whether a segment
was accepted. The other Shortcuts and existing HTTP requests use their original
formats and status codes.

Stand hours count distinct local clock hours with a Stood sample. Resting heart
rate and HRV average distinct samples per source-local day. The same instant
with two different values leaves that metric's day untouched. Sleep uses the
existing 18:00 local cutoff. English and Simplified, Taiwan and Hong Kong
Traditional Chinese stage and stand labels are supported.

For text lines, Watch columns and HAE sleep segments, the Worker counts each
asleep millisecond once using offset-bearing timestamps. Repeated samples of the
same stage count once. A millisecond with one named stage (Core, Deep or REM)
belongs to that stage, even if an unspecified sample also covers it. Time with
multiple named stages goes into `conflict_ms`. Time with only unspecified
samples goes into `unspecified_ms`. The private Worker stores both integer
millisecond counts in `sleep_raw` with `method: "stage_partition"`. The three
stages and the two residuals add up to total asleep time at millisecond precision.

A complete interval day with asleep time replaces the total, all three named
stages and `sleep_raw` together. Zero means the upload contains no time that
can be assigned to that stage. Stage averages include these zeros. Awake time
is unioned separately when present. In-bed time contributes to neither total.
The [hosted Worker](HOSTED.md#issuance-and-sync) keeps the same numeric interval
totals and omits `sleep_raw`.

HealthKit errors such as a locked health database, a system **No Samples Found**
dialog when a metric has no visible source, and DNS, TLS or timeout errors
can stop the run. Weight goes last because some users have never recorded weight.
The Watch Shortcut leaves out VO₂ max while its
ActionKit unit is unverified. Use HAE v2 Day with an explicit mL/kg/min unit, or upload
`vo2_max` in mL/kg/min on its sampling date via standard JSON. HAE Apple
Stand Hour summaries are skipped because the aggregate meaning is unverified.

## HTTP API

Only `GET /health` is anonymous and returns `{"ok":true}`. Use
`Authorization: Bearer …` for every other request.

- `POST /ingest` accepts `application/json` with a row, an array of rows,
  `{"days":[…]}` or `{"lines":"…"}`. For example,
  `{"date":"2001-02-03","steps":0,"distance_km":1.25}`.
- `POST /ingest` also accepts `text/plain`, one field per line, such as
  `steps|2001-02-03|0`. Sleep lines use
  `sleep|start-timestamp|end-timestamp|stage|duration`. An optional
  `since|timestamp` indicates the lower edge of the collection window.
- `GET /api/latest.json?days=7` and `GET /api/latest.md?days=7` read the same
  calendar window ending today. The default is 7 days and the range is 1–90.
- `GET /api/sync-status` reads the most recent 20 authenticated ingest receipts.
  It accepts `limit=1..50`, a known `segment`, or an exact receipt `id` from the
  ingest response's `X-Sync-Receipt-Id` header. The response is `no-store`.
- `POST /mcp` serves Streamable HTTP, including legacy stateless initialization
  and modern `server/discover`. Tools are `get_health_summary(days?)`,
  `get_daily_metrics(date)`, `get_trends(days?)` and
  `log_weight(weight_kg, date?, note?)`.

Dates are source-local calendar dates. For daily line fields, prefer
`YYYY-MM-DD` or an ISO timestamp with an offset. The line parser also accepts
year-first slash dates (`2026/12/8`), Chinese year/month/day with 24-hour time
(`2026年12月8日 10:37`), and English abbreviated month with 12-hour time
(`Dec 8, 2026 at 10:37 AM`). Sleep intervals still require offset timestamps.
In a `watch_window` upload, one unusable raw heart-rate or HRV sample suppresses
that metric on its identified day. An invalid sleep interval with a usable end
timestamp, an unknown stage, or an incomplete collection window suppresses
that day's sleep group. When direct Watch fields agree with the interval
values, they can be sent together. If they conflict, the Worker skips the day's
sleep fields as a group. Other metrics and days can still update. Without a
Watch window, a malformed raw sample or sleep interval rejects the line upload.

For decimal line fields whose range includes 1000, `1,234` and `1.234` are
ambiguous. Use `1234`, a clearly grouped decimal such as `1,234.50` or
`1.234,50`, an explicit six-place decimal such as `1.234000`, or a standard
JSON number. `0.123` is unambiguous. For fields capped below 1000, `1.234` km
and `68,125` kg are decimals. Step lines still accept strict integer grouping
such as `1,234`. Ambiguous input returns HTTP 400 with `ambiguous_value` for a
strict line upload. A Watch upload skips it with the same warning. Both receipts
count affected records under `drop_reasons.ambiguous_value`.

Fields are `steps`, `distance_km`,
`active_kcal`, `sleep_hours`, `sleep_raw`, `weight_kg` and `notes`.
Empty values preserve existing fields. Zero overwrites the field where valid.
Each write batch is atomic. Keep batches to 40 dates and 256 KiB. Replaying
identical values preserves the row. Later arrivals can replace earlier totals for
the same day. Success returns `{ok,written,warnings}`, including `written:0`
for empty input. `written` counts accepted dates and includes identical
replays.

For [Health Auto Export REST](https://help.healthyapps.dev/en/health-auto-export/automations/rest-api/),
select JSON v2 with **Summarize Data** and **Day** for cumulative metrics. Set
the Authorization header on a trusted device. The server accepts steps,
distance (km, mi, m), active energy (kcal, kJ), weight (kg, lb), and both
forms of [sleep data](https://help.healthyapps.dev/en/health-auto-export/export-format/health-metrics/).
Same-day repeated values collapse. Conflicting values reject the batch.
Sleep segments use the local end time with an 18:00 boundary. Upload after
waking to record that day even before 18:00, and include the full available
collection window each time. The parser skips interval-derived values for days
with unknown stages, days cut off at the start of the window, and the first
segmented day when no window start is supplied. For historical exports, select
complete end days.

HAE daily sleep summaries and standard daily JSON keep their sparse update
behavior. A supplied zero writes zero, and omitted or null values preserve the
stored fields. The interval breakdown describes the upload that wrote it.
Later direct updates can change sleep fields while preserving that breakdown.

### Sync receipts

The Shortcut variants send `X-Sync-Source` (`shortcut_base`, `shortcut_sleep`
or `shortcut_watch`) and `X-Sync-Segment` (`base`, `all` or the Watch segment).
Other clients may send `hae` or `rest` as the source. The segment list also
accepts the legacy `activity` label. Missing or unrecognized values become
`unknown`. Labels come only from these headers and are informational.

The Worker attempts a receipt after each authenticated `POST /ingest`, including
rejected bodies and storage failures. Each insertion caps storage at 200 rows
and removes rows aged seven days or more. The read endpoint excludes expired
rows even during periods without uploads. Each receipt has a server-generated
ID, UTC receipt time, source, segment, HTTP status, a fixed error code and counts.

- `received` counts nonblank business lines excluding `watch_window` and
  `since`, submitted JSON rows, or elements of HAE metric data arrays. For a
  versioned Watch column request it reports the original sample count.
- `parsed` counts sparse daily rows prepared for writing.
- `written` counts changed D1 rows. An identical replay changes zero rows.
  The legacy ingest response still uses `written` for the prepared row count.
- `dropped` and `drop_reasons` count each skipped input once. Out-of-window
  rows, empty values and unsupported HAE metrics are intentional omissions.
  Rejected inputs are counted by fixed reason per record, including each
  discarded member of a suppressed group. Aggregation, agreeing duplicates
  and unchanged replays do not count as drops. If input cannot be enumerated,
  `received`, `dropped` and `drop_reasons` are null.
  A Watch column request with a valid count can report `sample_cap_reached`
  or `column_mismatch` for an entire rejected segment.

Receipts omit sample dates, values, raw lines, credentials, IP addresses and
exceptions. Authentication failures create no receipt. A receipt storage failure
leaves the ingest result intact.

To verify one device run, pause other syncs, save the latest receipts, run once
and check the eight new Watch receipts in order. The UUID identifies one request.
Overlapping Watch runs cannot be attributed to a specific run from the list.
For HTTP acceptance tests, capture each response's `X-Sync-Receipt-Id` for exact
request attribution. See [remote acceptance](shortcut/WATCH_ACCEPTANCE.md).

## Client compatibility

- **Local native Bearer**. Codex supports `bearer_token_env_var` or
  `http_headers_helper`. Claude Code supports headers and `headersHelper`.
  Use a local secret source instead of committing a credential.
  [Codex MCP settings](https://learn.chatgpt.com/docs/extend/mcp?surface=cli)
  · [Claude Code MCP settings](https://code.claude.com/docs/en/mcp)
- **Cloud connectors**. Claude documents custom request headers, but the
  connection is made by the cloud service. Keep your personal instance token
  in local clients. ChatGPT public remote MCP submission does not accept
  fixed Bearer tokens or custom server headers. Private ChatGPT web setup
  with static Bearer is unverified. This Worker uses bearer authentication.
  [Claude custom connectors](https://claude.com/docs/connectors/custom/add-unlisted)
  · [ChatGPT plugin authentication](https://developers.openai.com/plugins/deploy/submission#authentication-limitations)
- **Other clients**. Use the authenticated REST routes directly or a bridge
  you operate that adds the bearer header and supports Streamable HTTP.

## Local verification

Run `npm ci`, `npm run check`, and `npm test`. Tests use synthetic fixtures,
workerd and local D1. For local manual testing, apply
`npx wrangler d1 migrations apply DB --local` before `npx wrangler dev`.
Set a synthetic token in an ignored `.dev.vars` for that local run.
Use `npx wrangler deploy --dry-run` to check the deployment bundle.
