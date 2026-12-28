#!/usr/bin/env bash
# Proves that a backup can be opened: restores it into a scratch database, looks inside, and drops that again. Never touches the live one.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
DATABASE_URL="${DATABASE_URL:-postgresql://booking:booking@localhost:5432/booking}"
SCRATCH_DB="${RESTORE_SCRATCH_DB:-booking_restore_check}"
OUT_DIR="${BACKUP_DIR:-$ROOT/backups}"
FILE="${1:-$(ls -1t "$OUT_DIR"/booking-*.dump "$OUT_DIR"/booking-*.dump.enc 2>/dev/null | head -n 1 || true)}"

if [[ -z "$FILE" || ! -f "$FILE" ]]; then
  echo "No backup found. Run scripts/backup.sh first." >&2
  exit 1
fi
[[ "$SCRATCH_DB" =~ ^[a-z_][a-z0-9_]*$ ]] || { echo "RESTORE_SCRATCH_DB must be a plain name." >&2; exit 1; }

LIVE_URL="$(node "$ROOT/scripts/db-url.mjs" "$DATABASE_URL")"
ADMIN_URL="$(node "$ROOT/scripts/db-url.mjs" "$DATABASE_URL" postgres)"
SCRATCH_URL="$(node "$ROOT/scripts/db-url.mjs" "$DATABASE_URL" "$SCRATCH_DB")"
if [[ "$LIVE_URL" == "$SCRATCH_URL" ]]; then
  echo "RESTORE_SCRATCH_DB is the live database." >&2
  exit 1
fi

DUMP="$FILE"
PLAIN=""
trap 'if [[ -n "$PLAIN" ]]; then rm -f "$PLAIN"; fi' EXIT
if [[ "$FILE" == *.enc ]]; then
  : "${BACKUP_PASSPHRASE:?Set BACKUP_PASSPHRASE to the one the backup was made with.}"
  export BACKUP_PASSPHRASE
  PLAIN="$(mktemp)"
  openssl enc -d -aes-256-cbc -pbkdf2 -iter 600000 -pass env:BACKUP_PASSPHRASE -in "$FILE" -out "$PLAIN"
  DUMP="$PLAIN"
fi

psql "$ADMIN_URL" -qv ON_ERROR_STOP=1 -c "DROP DATABASE IF EXISTS $SCRATCH_DB WITH (FORCE)" -c "CREATE DATABASE $SCRATCH_DB"
pg_restore --exit-on-error --no-owner --no-acl --dbname="$SCRATCH_URL" "$DUMP"

# People go on booking after a backup, so the numbers may differ a little. An empty table where there should be rows may not.
for table in users events bookings payments tickets ticket_inventories; do
  live="$(psql "$LIVE_URL" -Atc "SELECT count(*) FROM $table")"
  restored="$(psql "$SCRATCH_URL" -Atc "SELECT count(*) FROM $table")"
  echo "$table live=$live restored=$restored"
  if [[ "$live" -gt 0 && "$restored" -eq 0 ]]; then
    echo "$table came back empty." >&2
    exit 1
  fi
done

psql "$ADMIN_URL" -qv ON_ERROR_STOP=1 -c "DROP DATABASE $SCRATCH_DB"
echo "Restore check passed for $FILE"
