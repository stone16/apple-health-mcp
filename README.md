# Apple Health MCP

Sync daily Apple Health totals from an iPhone to a Cloudflare Worker and read
them over REST or MCP. A single Worker and D1 database can run within Cloudflare's
free plan limits. One instance shares one data store and one bearer credential.

## Deploy

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/stone16/apple-health-mcp)

The button is a deployment candidate. Cloudflare requires a public source
repository for this flow. After publication, the expected setup is to provision
the D1 binding, supply `API_TOKEN` as a secret and accept the detected
`npm run deploy` command. The button's live provisioning still needs verification.
See the [Cloudflare deployment button documentation](https://developers.cloudflare.com/workers/platform/deploy-buttons/).

### CLI setup

Install Node.js 22 or newer and run `npm ci`. In a clone, use a private,
ignored copy of the deployment config. Create an empty D1 database once and
copy its returned `database_id` into the existing `DB` entry in that copy.
Use a unique Worker and database name if your account already has those names.

```sh
cp wrangler.jsonc wrangler.local.jsonc
npx wrangler d1 create apple-health-mcp
# Set database_id in wrangler.local.jsonc before running the next commands.
npx wrangler d1 migrations apply DB --remote --config wrangler.local.jsonc
npx wrangler deploy --config wrangler.local.jsonc
npx wrangler secret put API_TOKEN --config wrangler.local.jsonc
```

Supply a randomly generated bearer token of at least 32 characters at the
Wrangler prompt. Manage the copy in your secret manager. Protected routes fail
closed until a valid secret is configured. Repeat the migration and deploy
commands on upgrades. D1 tracks applied migrations, so rerunning them against an
up-to-date database is a no-op. Deployments that already have a bound D1 database
in the active config can use `npm run deploy` for both steps.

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
shortcuts sign --mode anyone -i unsigned-sleep.shortcut -o Apple-Health-Sync-With-Sleep.shortcut

python3 shortcut/build_shortcut.py --watch --output unsigned-watch.shortcut
plutil -lint unsigned-watch.shortcut
shortcuts sign --mode anyone -i unsigned-watch.shortcut -o Apple-Health-Sync-Watch.shortcut
```

Import the signed file on the iPhone. Enter your own direct HTTPS Worker URL
ending in `/ingest`, with no query, fragment or redirects. Leave the second
import value as `ASK_EACH_RUN`. Run manually with the iPhone unlocked, allow
the requested Health and network permissions and enter the token at the run-time
prompt. The prompt displays its entry on screen. The base version requests
Steps and Walking + Running Distance. The optional version also requests Sleep.
Active Energy can be sent through REST. A successful Shortcut notification
requires at least one day accepted by the Worker. If no dates are accepted,
check Health access and recent samples. Shortcuts may show its own error when
the network action fails.

Before relying on a generated Shortcut, verify import prompts, URL rejection,
token cancellation and the wrong-token path on your iPhone. Compare Find Health
Samples daily totals, units, date fields and the no-samples path to Health.
For the sleep version, check category labels and sample start/end/duration
properties on your iOS version and language. The run-time token prompt requires
interaction. Review signing identity metadata before distributing a signed file.

### Apple Watch

Import Apple-Health-Sync-Watch with the same URL and token settings. Choose
all metrics or one section to fill in. Steps and distance upload first, followed
by the selected sections in order: active calories and exercise minutes,
resting heart rate, HRV (SDNN), stand hours, and sleep. The iPhone queries eight
days of samples, or nine for sleep, to buffer the earliest boundary. The Worker
only writes the seven calendar days ending on the phone's run date. The result
shows each Find action's sample count and each section's own written-day count.

Stand hours count distinct local clock hours with a Stood sample. Resting heart
rate and HRV average distinct samples per source-local day. The same instant
with two different values leaves that metric's day untouched. Sleep uses the
existing 18:00 cutoff and unions overlapping intervals within each stage.
Different stages may overlap across sources. An omitted stage preserves its
previous value, including when Health removes a stage from an earlier night.

An empty result leaves stored fields intact and the Shortcut continues. If
Shortcuts raises No Samples Found or a permission error, earlier uploads are
already saved. Rerun with a specific section, or use the base or Sleep-only
Shortcut. The picker names and units come from macOS ActionKit. Verify the
menu, Health permissions, units, locale-specific numbers and earliest day on
the iPhone. The Watch Shortcut leaves out VO₂ max while its ActionKit unit
is unverified. Use HAE v2 Day with an explicit mL/kg/min unit, or upload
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
- `POST /mcp` serves Streamable HTTP, including legacy stateless initialization
  and modern `server/discover`. Tools are `get_health_summary(days?)`,
  `get_daily_metrics(date)`, `get_trends(days?)` and
  `log_weight(weight_kg, date?, note?)`.

Dates are source-local calendar dates. For daily line fields, prefer
`YYYY-MM-DD` or an ISO timestamp with an offset. The line parser also accepts
year-first slash dates (`2026/12/8`), Chinese year/month/day with 24-hour time
(`2026年12月8日 10:37`), and English abbreviated month with 12-hour time
(`Dec 8, 2026 at 10:37 AM`). Sleep intervals still require offset timestamps.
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
For sleep segments, overlapping asleep intervals count once. Day assignment
uses the local end time with an 18:00 boundary. Upload after waking to record
that day even before 18:00. A later upload can replace the same day’s total,
so include the full available collection window each time. The parser skips
days with unknown stages, days cut off at the start of the window, and the
first segmented day when no window start is supplied. For historical exports,
select complete end days. Awake and in-bed segments contribute no sleep time.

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
