# Remote Watch sync acceptance

Run only in a separately authorized production session after the reviewed
Worker and migrations are deployed. Keep credentials, health rows and
snapshots private.

Confirm the configured custom domain, exact zone route and disabled Preview
URLs against the authorized deployment settings. Save private D1 or MCP
snapshots for the original twelve-day backfill and the seven-day Active Energy,
Exercise Time and resting heart rate window for comparison after acceptance.

1. Verify the deployed timezone. Proceed while UTC and the deployed timezone
   (Asia/Singapore for the intended deployment) agree on today and both dates
   will stay unchanged through cleanup. Use their common tomorrow as `D`.
   Reserve `D` against other writers, imports and manual entries through cleanup.
   Stop if exclusivity or the time window is uncertain.
2. Use MCP `get_daily_metrics(D)` and a D1 point query to verify `D` is absent.
   Generate a random marker `sync-acceptance-<UUID>` and verify its absence
   from all business rows. Record an ordered private snapshot or digest of all
   rows outside `D` and include their `updated_at` values.
3. Send eight authenticated POSTs with `X-Sync-Source: rest` and the Watch
   segment names. Use `watch_window|D` and only synthetic inputs that map to
   `D`. Add `notes|D|<marker>` in the base POST. Use offset-bearing sleep
   timestamps between 01:00 and 02:00 local on `D` for core, deep, REM and awake
   intervals. Use the `watch_columns_v1` format for HRV, Stand and Sleep, with
   three fractional-second digits and the original offset. Record the expected
   totals and stage values before writing.
   Capture the `X-Sync-Receipt-Id` from each response and verify each receipt by
   that exact ID. Optionally interleave a malformed JSON request and replay
   one valid segment to verify HTTP 400 and zero-change replay. Send an over-cap
   column request with empty columns before a successful later segment. Check
   the HTTP 200 rejection envelope, its `sample_cap_reached` receipt with zero
   parsed and written rows, and the later segment's successful receipt. Capture
   IDs for those requests too. Investigate a missing ID or an unexpected
   response before cleanup.
4. Point-read `D` using MCP and D1. Verify every column against the expected
   values, including the marker, `sleep_raw`, null columns and the observed
   `updated_at`. Compare rows outside `D` against the preflight baseline.
5. Via authorized D1 access, delete the synthetic row with a bound
   `DELETE FROM daily_metrics` using `date = ? AND notes = ?` and one null-safe
   `column IS ?` predicate for every other column, including `updated_at`.
   Bind the full verified expected row. Expect exactly one change. Stop and
   reconcile any mismatch. Delete only the individual `sync_receipts` UUIDs
   captured and verified in step 3. Check that `D` and those exact receipts
   are absent, then compare the rest of the rows and the twelve-day and
   seven-day snapshots with their baselines again.

For iPhone acceptance, install the reviewed Watch variant and grant Health and
network access. With other syncs paused, record a receipt baseline and run once
while unlocked. Check all eight new receipts and the expected metrics in MCP.
Run the automation separately to observe locked-device behavior. A permission
failure, no-source dialog or transport error can stop later segments.
