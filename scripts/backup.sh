#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
STAMP="$(date -u +%Y%m%dT%H%M%SZ)"
OUT_DIR="${BACKUP_DIR:-$ROOT/backups}"
DATABASE_URL="${DATABASE_URL:-postgresql://booking:booking@localhost:5432/booking}"

mkdir -p "$OUT_DIR"
FILE="$OUT_DIR/booking-$STAMP.dump"

pg_dump --format=custom --no-owner --no-acl --dbname="$DATABASE_URL" --file="$FILE"
echo "$FILE"
