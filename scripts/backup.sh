#!/usr/bin/env bash
# Backs the database up. See "Backup and restore" in docs/production.md.
#   BACKUP_PASSPHRASE  encrypts the file. Needed in production. Keep it somewhere else than the backups: without it they can't be opened.
#   BACKUP_REMOTE      an rclone place, such as "offsite:tavaro-backups", to keep a second copy away from this machine
#   BACKUP_KEEP_DAYS   older backups in BACKUP_DIR are deleted once a new one worked (14)
set -euo pipefail
umask 077

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
STAMP="$(date -u +%Y%m%dT%H%M%SZ)"
OUT_DIR="${BACKUP_DIR:-$ROOT/backups}"
KEEP="${BACKUP_KEEP_DAYS:-14}"
DATABASE_URL="$(node "$ROOT/scripts/db-url.mjs" "${DATABASE_URL:-postgresql://booking:booking@localhost:5432/booking}")"

if [[ -z "${BACKUP_PASSPHRASE:-}" && ( "${NODE_ENV:-}" == production || -n "${BACKUP_REMOTE:-}" ) ]]; then
  echo "Set BACKUP_PASSPHRASE: this has guests' names, emails and phone numbers in it." >&2
  exit 1
fi
[[ "$KEEP" =~ ^[1-9][0-9]*$ ]] || { echo "BACKUP_KEEP_DAYS must be a number of days, 1 or more." >&2; exit 1; }

mkdir -p "$OUT_DIR"
FILE="$OUT_DIR/booking-$STAMP.dump${BACKUP_PASSPHRASE:+.enc}"
PART="$FILE.part" # only a finished backup gets the real name
trap 'rm -f "$PART"' EXIT

if [[ -n "${BACKUP_PASSPHRASE:-}" ]]; then
  export BACKUP_PASSPHRASE
  pg_dump --format=custom --no-owner --no-acl --dbname="$DATABASE_URL" |
    openssl enc -aes-256-cbc -pbkdf2 -iter 600000 -salt -pass env:BACKUP_PASSPHRASE -out "$PART"
else
  pg_dump --format=custom --no-owner --no-acl --dbname="$DATABASE_URL" --file="$PART"
fi
mv "$PART" "$FILE"

if [[ -n "${BACKUP_REMOTE:-}" ]]; then
  rclone copy "$FILE" "$BACKUP_REMOTE"
fi
find "$OUT_DIR" -maxdepth 1 -type f \( -name 'booking-*.dump' -o -name 'booking-*.dump.enc' \) -mtime "+$KEEP" -delete
echo "$FILE"
