#!/usr/bin/env bash
# Checks backup.sh and restore-check.sh against DATABASE_URL, which has to be a throwaway database.
set -euo pipefail
cd "$(dirname "$0")/.."
export BACKUP_DIR; BACKUP_DIR="$(mktemp -d)"
trap 'rm -rf "$BACKUP_DIR"' EXIT
fail() { echo "FAILED: $1" >&2; exit 1; }
refuses() { local why="$1"; shift; if "$@" >/dev/null 2>&1; then fail "$why"; fi; }

unset BACKUP_PASSPHRASE BACKUP_REMOTE
refuses 'an open backup in production' env NODE_ENV=production bash scripts/backup.sh
[[ -z "$(ls -A "$BACKUP_DIR")" ]] || fail 'something was written anyway'

touch -d '20 days ago' "$BACKUP_DIR/booking-old.dump.enc" "$BACKUP_DIR/something-else.txt"
touch -d '3 days ago' "$BACKUP_DIR/booking-recent.dump.enc"
export BACKUP_PASSPHRASE='only for this test'
refuses 'a database that is not there' env DATABASE_URL=postgresql://nobody@127.0.0.1:1/none bash scripts/backup.sh
[[ -f "$BACKUP_DIR/booking-old.dump.enc" ]] || fail 'an old backup was deleted though the new one failed'

FILE="$(bash scripts/backup.sh)"
[[ "$(head -c 8 "$FILE")" == Salted__ ]] || fail 'the backup is not encrypted'
[[ ! -e "$BACKUP_DIR/booking-old.dump.enc" ]] || fail 'the old backup is still there'
[[ -e "$BACKUP_DIR/booking-recent.dump.enc" && -e "$BACKUP_DIR/something-else.txt" ]] || fail 'too much was deleted'
[[ -z "$(ls "$BACKUP_DIR" | grep part || true)" ]] || fail 'half a backup was left behind'

export RESTORE_SCRATCH_DB=booking_backup_test
refuses 'the wrong passphrase' env BACKUP_PASSPHRASE=wrong bash scripts/restore-check.sh "$FILE"
bash scripts/restore-check.sh "$FILE"
echo 'Backups work.'
