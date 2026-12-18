#!/bin/sh
# The monthly restore drill: restores a backup into a scratch database on the
# same PostgreSQL server, lets the restore prove itself against the backup's
# seals, keeps the printed result beside the backups, and drops the scratch
# database. The live database is not touched.
#
#   docker compose -f deploy/compose.yaml run --rm backup sh deploy/restore-drill.sh [<backup> [<manifest-sha256>]]
#
# With no arguments it drills the newest backup, with the hash the nightly
# log wrote down for it. Give the hash from wherever else it was written down
# to check the backup against that copy instead.
set -eu

dir="${BACKUP_DIR:-/backups}"
name="${1:-$(ls -1 "$dir" | grep -E '^20[0-9-]+T[0-9]+Z$' | sort | tail -n 1)}"
[ -n "$name" ] || { echo "There is no backup in $dir to drill."; exit 1; }
folder="$dir/$name"
hash="${2:-$(sed -n "s/^$name ok manifest.json SHA-256 //p" "$dir/backup-log.txt" | tail -n 1)}"
[ -n "$hash" ] || { echo "No hash is written down for $name. Give it as the second argument."; exit 1; }

scratch=crane_restore_drill
admin="$DATABASE_URL"
drill=$(node -e 'const u = new URL(process.argv[1]); u.pathname = "/" + process.argv[2]; console.log(u.href)' "$admin" "$scratch")
sql() { node -e 'const pg = require("pg"); const c = new pg.Client(process.argv[1]); c.connect().then(() => c.query(process.argv[2])).then(() => c.end(), (e) => { console.error(e.message); process.exit(1) })' "$admin" "$1"; }
cli() { node --import tsx src/db/cli.ts "$@"; }

stamp=$(date -u +%Y-%m-%dT%H%M%SZ)
report="$dir/restore-drill-$stamp.txt"

drill() {
  echo "Restore drill, $stamp UTC: backup $name, manifest.json SHA-256 $hash"
  sql "drop database if exists $scratch" || return 1
  sql "create database $scratch" || return 1
  if DATABASE_URL="$drill" cli migrate up && DATABASE_URL="$drill" cli backup restore "$folder" --manifest-sha256 "$hash"; then
    result=0
  else
    result=1
  fi
  sql "drop database $scratch" || echo "The scratch database $scratch was not dropped: drop it by hand."
  return $result
}

if drill >"$report" 2>&1; then
  echo "The drill passed." >>"$report"
  cat "$report"
else
  echo "The drill FAILED. Keep this report and find out why before relying on the backups." >>"$report"
  cat "$report"
  exit 1
fi
