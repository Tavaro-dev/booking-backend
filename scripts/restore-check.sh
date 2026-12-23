#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
DATABASE_URL="${DATABASE_URL:-postgresql://booking:booking@localhost:5432/booking}"
SCRATCH_DB="${RESTORE_SCRATCH_DB:-booking_restore_check}"
DUMP_FILE="${1:-}"

if [[ -z "$DUMP_FILE" ]]; then
  DUMP_FILE="$(ls -1t "$ROOT/backups"/booking-*.dump 2>/dev/null | head -n 1 || true)"
fi

if [[ -z "$DUMP_FILE" || ! -f "$DUMP_FILE" ]]; then
  echo "No dump file found. Run scripts/backup.sh first." >&2
  exit 1
fi

ADMIN_URL="$(python3 - "$DATABASE_URL" <<'PY'
import sys
from urllib.parse import urlparse, urlunparse
parsed = urlparse(sys.argv[1])
print(urlunparse(parsed._replace(path="/postgres")))
PY
)"
SCRATCH_URL="$(python3 - "$DATABASE_URL" "$SCRATCH_DB" <<'PY'
import sys
from urllib.parse import urlparse, urlunparse
parsed = urlparse(sys.argv[1])
print(urlunparse(parsed._replace(path=f"/{sys.argv[2]}")))
PY
)"

psql "$ADMIN_URL" -v ON_ERROR_STOP=1 -c "SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = '$SCRATCH_DB' AND pid <> pg_backend_pid();" >/dev/null
psql "$ADMIN_URL" -v ON_ERROR_STOP=1 -c "DROP DATABASE IF EXISTS $SCRATCH_DB;"
psql "$ADMIN_URL" -v ON_ERROR_STOP=1 -c "CREATE DATABASE $SCRATCH_DB;"

pg_restore --no-owner --no-acl --dbname="$SCRATCH_URL" "$DUMP_FILE"

compare() {
  local table="$1"
  local live scratch
  live="$(psql "$DATABASE_URL" -Atc "SELECT COUNT(*) FROM $table")"
  scratch="$(psql "$SCRATCH_URL" -Atc "SELECT COUNT(*) FROM $table")"
  if [[ "$live" != "$scratch" ]]; then
    echo "Count mismatch for $table: live=$live restore=$scratch" >&2
    exit 1
  fi
  echo "$table live=$live restore=$scratch"
}

compare users
compare events
compare bookings
compare payments
compare tickets
compare ticket_inventories

psql "$ADMIN_URL" -v ON_ERROR_STOP=1 -c "DROP DATABASE $SCRATCH_DB;"
echo "Restore check passed for $DUMP_FILE"
