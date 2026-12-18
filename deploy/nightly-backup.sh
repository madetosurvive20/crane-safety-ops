#!/bin/sh
# The nightly backup, run by the backup service in deploy/compose.yaml.
#
# Every night at BACKUP_AT (HH:MM, UTC) it makes a backup into
# /backups/<time>, checks it against its own manifest, and prints the
# manifest's SHA-256 to the service's log (and POSTs it to BACKUP_HASH_URL
# when set), so that the hash is written down somewhere other than beside the
# backup. Backups older than BACKUP_KEEP_DAYS days are deleted from here.
#
#   BACKUP_NOW=1   make one backup now and stop (for a test, or before an upgrade)
set -eu

dir="${BACKUP_DIR:-/backups}"
by="${BACKUP_BY:?BACKUP_BY names who the backup is made by}"
at="${BACKUP_AT:-07:30}"
keep="${BACKUP_KEEP_DAYS:-35}"
cli() { node --import tsx src/db/cli.ts "$@"; }

backup_once() {
  stamp=$(date -u +%Y-%m-%dT%H%M%SZ)
  out="$dir/$stamp"
  report="$dir/$stamp.txt"
  if cli backup make --by "$by" --out "$out" >"$report" 2>&1; then
    hash=$(sed -n 's/^manifest.json SHA-256 //p' "$report")
    if cli backup verify "$out" --manifest-sha256 "$hash" >>"$report" 2>&1; then
      echo "$stamp ok manifest.json SHA-256 $hash" | tee -a "$dir/backup-log.txt"
      if [ -n "${BACKUP_HASH_URL:-}" ]; then
        node -e 'fetch(process.argv[1], { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ text: process.argv[2] }) }).then((r) => { if (!r.ok) { console.error("The hash was not accepted by BACKUP_HASH_URL: " + r.status); process.exitCode = 1 } }, (e) => { console.error("The hash could not be sent to BACKUP_HASH_URL: " + e.message); process.exitCode = 1 })' \
          "$BACKUP_HASH_URL" "Crane Safety Ops backup $stamp: manifest.json SHA-256 $hash" || true
      fi
    else
      echo "$stamp FAILED: the backup does not check out against its manifest" | tee -a "$dir/backup-log.txt"
      cat "$report"
      return 1
    fi
  else
    echo "$stamp FAILED: no backup was made" | tee -a "$dir/backup-log.txt"
    cat "$report"
    return 1
  fi
  # Old backups go; the log of hashes stays.
  find "$dir" -mindepth 1 -maxdepth 1 -name '20*' -mtime +"$keep" -exec rm -rf {} +
}

if [ "${BACKUP_NOW:-}" = 1 ]; then
  backup_once
  exit $?
fi

echo "Backups every day at $at UTC into $dir, kept $keep days."
while true; do
  now=$(date -u +%s)
  next=$(date -u -d "today $at" +%s)
  [ "$next" -gt "$now" ] || next=$(date -u -d "tomorrow $at" +%s)
  sleep $((next - now))
  backup_once || echo "The backup failed; it is tried again tomorrow. Look at the report above."
done
