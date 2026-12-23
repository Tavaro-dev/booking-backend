#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT"

PORT="${LOAD_PORT:-3010}"
BASE_URL="${BASE_URL:-http://127.0.0.1:${PORT}}"
RESULTS_DIR="$ROOT/load/results"
mkdir -p "$RESULTS_DIR"
STAMP="$(date -u +%Y%m%dT%H%M%SZ)"
SUMMARY="$RESULTS_DIR/k6-$STAMP.json"
STATS="$RESULTS_DIR/runtime-$STAMP.txt"

if ! curl -sf "$BASE_URL/health" >/dev/null; then
  echo "Load server is not reachable at $BASE_URL" >&2
  exit 1
fi

sample() {
  {
    echo "timestamp=$(date -u +%Y-%m-%dT%H:%M:%SZ)"
    echo "--- process ---"
    ps -axo pid,pcpu,pmem,rss,command | awk '/dist\/main|nest start|booking-backend/ && !/awk/'
    echo "--- postgres ---"
    psql "${DATABASE_URL:-postgresql://booking:booking@localhost:5432/booking}" -Atc \
      "SELECT count(*) FROM pg_stat_activity WHERE datname = 'booking';"
    echo "--- redis ---"
    redis-cli INFO clients | awk -F: '/connected_clients|used_memory_human/ {print}'
    echo "--- queue ---"
    redis-cli --scan --pattern 'booking-development:*' | wc -l | awk '{print "booking-development keys="$1}'
  } >>"$STATS"
}

sample
k6 run --summary-trend-stats='avg,min,med,max,p(90),p(95),p(99)' --summary-export "$SUMMARY" "$ROOT/load/k6/booking.js"
sample

CONTENTION_EVENT="$(python3 - "$SUMMARY" <<'PY'
import json,sys
print("")
PY
)"

echo "k6 summary: $SUMMARY"
echo "runtime samples: $STATS"
