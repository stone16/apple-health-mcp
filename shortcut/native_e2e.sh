#!/usr/bin/env bash
set -euo pipefail
umask 077
cd "$(dirname "$0")/.."
export WRANGLER_SEND_METRICS=false
unset HTTP_PROXY HTTPS_PROXY ALL_PROXY http_proxy https_proxy all_proxy
wrangler="$PWD/node_modules/.bin/wrangler"
port=18782

case "${1:-}" in
  prepare)
    work="$(mktemp -d /tmp/apple-health-native.XXXXXX)"
    printf 'Workspace: %s\n' "$work"
    name="AH-MCP-Native-${work##*.}"
    python3 - "$work" <<'PY'
import json
import sys
from pathlib import Path

sys.path.insert(0, str(Path("shortcut").resolve()))
from build_shortcut import FIXTURE_TOKEN

root = Path.cwd()
config = {
    "name": "apple-health-mcp-native-fixture",
    "main": str(root / "src/index.ts"),
    "compatibility_date": "2026-08-22",
    "compatibility_flags": ["nodejs_compat"],
    "observability": {"enabled": False},
    "vars": {"API_TOKEN": FIXTURE_TOKEN, "INGEST_DIAGNOSTICS": "1"},
    "d1_databases": [{
        "binding": "DB", "database_name": "native-fixture",
        "database_id": "00000000-0000-4000-8000-000000001282",
        "migrations_dir": str(root / "migrations"),
    }],
}
(Path(sys.argv[1]) / "wrangler.json").write_text(json.dumps(config))
PY
    printf '%s\n' "$name" > "$work/fixture-name"
    for fixture in populated empty; do
      python3 shortcut/build_shortcut.py --native-fixture "$fixture" \
        --fixture-url "http://127.0.0.1:$port/ingest" --output "$work/$fixture.plist"
      plutil -lint "$work/$fixture.plist"
      plutil -convert binary1 -o "$work/$fixture.unsigned.shortcut" "$work/$fixture.plist"
      /usr/bin/shortcuts sign --mode anyone --input "$work/$fixture.unsigned.shortcut" \
        --output "$work/$name-$fixture.shortcut"
    done
    "$wrangler" d1 migrations apply DB --local --config "$work/wrangler.json" --persist-to "$work/state"
    printf 'Import these two named fixtures from %s, then run serve and verify in separate terminals.\n' "$work"
    ;;
  serve|verify)
    work="${2:?Pass the workspace printed by prepare}"
    [[ "$work" == /tmp/apple-health-native.* && -f "$work/fixture-name" ]] || exit 2
    name="$(cat "$work/fixture-name")"
    config=(--local --config "$work/wrangler.json" --persist-to "$work/state")
    if [[ "$1" == serve ]]; then
      exec "$wrangler" dev "${config[@]}" --ip 127.0.0.1 --port "$port"
    fi
    query() {
      "$wrangler" d1 execute DB "${config[@]}" --json --command "$1"
    }
    cleanup() {
      query "DELETE FROM daily_metrics WHERE date IN ('2001-02-03','2001-02-04');" > "$work/cleanup.json"
      query 'SELECT COUNT(*) AS remaining FROM daily_metrics;' > "$work/remaining.json"
      python3 - "$work/remaining.json" <<'PY'
import json
import sys
from pathlib import Path

assert json.loads(Path(sys.argv[1]).read_text())[0]["results"] == [{"remaining": 0}]
print("D1 rows after exact fixture cleanup: 0")
PY
    }
    query 'SELECT date FROM daily_metrics;' > "$work/initial.json"
    python3 - "$work/initial.json" <<'PY'
import json
import sys
from pathlib import Path

assert json.loads(Path(sys.argv[1]).read_text())[0]["results"] == []
PY
    trap cleanup EXIT
    run() {
      /usr/bin/shortcuts run "$name-$1" --output-type public.plain-text --output-path "$work/$2.txt"
    }
    run populated populated
    query 'SELECT date, steps, distance_km, updated_at FROM daily_metrics ORDER BY date;' > "$work/populated.json"
    run populated replay
    query 'SELECT date, steps, distance_km, updated_at FROM daily_metrics ORDER BY date;' > "$work/replay.json"
    run empty empty
    query 'SELECT date, steps, distance_km, updated_at FROM daily_metrics ORDER BY date;' > "$work/empty.json"
    python3 - "$work" <<'PY'
import json
import sys
from pathlib import Path

work = Path(sys.argv[1])
def rows(name):
    return json.loads((work / f"{name}.json").read_text())[0]["results"]

assert rows("populated") == rows("replay") == rows("empty")
assert [(row["date"], row["steps"], row["distance_km"]) for row in rows("populated")] == [
    ("2001-02-03", 27, 1.25), ("2001-02-04", 27, None),
]
for name, counts in (("populated", (2, 1, 2)), ("replay", (2, 1, 2)), ("empty", (0, 0, 0))):
    output = (work / f"{name}.txt").read_text().splitlines()
    assert output == [f"讀到步數樣本條數：{counts[0]}", f"距離樣本條數：{counts[1]}",
                      f"伺服器 written 天數：{counts[2]}"], output
    print(name, *output, sep=" | ")
print("Native outputs, D1 values and unchanged replay timestamps verified.")
PY
    trap - EXIT
    cleanup
    ;;
  *)
    printf 'Usage: bash shortcut/native_e2e.sh prepare | serve WORKSPACE | verify WORKSPACE\n' >&2
    exit 2
    ;;
esac
