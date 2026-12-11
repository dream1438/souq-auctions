#!/bin/sh
# Backups for Souq Mania. Runs inside the "backup" container.
#
#   backup.sh loop   (default) wait, and make one backup every night at BACKUP_HOUR (local time, TZ)
#   backup.sh now    make one backup right away
#
# Each backup is a folder /backups/YYYY-MM-DD_HHMM with:
#   database.dump    the whole database (pg_dump custom format, restore with pg_restore)
#   files.tar.gz     every uploaded photo and ID document
#   SHA256SUMS       to check the files are intact
# Folders older than KEEP_DAYS are deleted. If OFFSITE_REMOTE is set (an rclone
# remote configured in /config/rclone/rclone.conf, ideally an encrypted "crypt"
# remote), each backup is also copied there.
set -eu
umask 077

BACKUP_HOUR="${BACKUP_HOUR:-03}"
KEEP_DAYS="${KEEP_DAYS:-14}"
export RCLONE_CONFIG=/config/rclone/rclone.conf

log() { echo "$(date '+%Y-%m-%d %H:%M:%S') $*"; }

backup() {
  stamp="$(date +%Y-%m-%d_%H%M)"
  work="/backups/.in-progress-$stamp"
  rm -rf "$work"
  mkdir -p "$work"
  chmod 700 /backups "$work"
  log "backup $stamp: database"
  pg_dump --format=custom --compress=6 --file="$work/database.dump"
  log "backup $stamp: uploaded files"
  tar -C /data -czf "$work/files.tar.gz" storage
  (cd "$work" && sha256sum database.dump files.tar.gz > SHA256SUMS)
  mv "$work" "/backups/$stamp"
  find /backups -mindepth 1 -maxdepth 1 -type d -name '20*' -mtime "+$KEEP_DAYS" -exec rm -rf {} +
  if [ -n "${OFFSITE_REMOTE:-}" ]; then
    if [ -f "$RCLONE_CONFIG" ]; then
      log "backup $stamp: copying off-site to $OFFSITE_REMOTE"
      rclone copy "/backups/$stamp" "$OFFSITE_REMOTE/$stamp"
      rclone delete --min-age "${KEEP_DAYS}d" "$OFFSITE_REMOTE" || true
      rclone rmdirs --leave-root "$OFFSITE_REMOTE" || true
    else
      log "OFFSITE_REMOTE is set but $RCLONE_CONFIG does not exist; skipped the off-site copy"
    fi
  fi
  size="$(du -sh "/backups/$stamp" | cut -f1)"
  echo "$stamp $size" > /backups/LAST_SUCCESS
  log "backup $stamp done ($size)"
}

case "${1:-loop}" in
  now)
    backup
    ;;
  loop)
    log "backups run every night at ${BACKUP_HOUR}:00 ($TZ), kept for $KEEP_DAYS days"
    while true; do
      today="$(date +%Y-%m-%d)"
      if [ "$(date +%H)" = "$BACKUP_HOUR" ] && [ "$(cat /backups/.last-run 2>/dev/null || true)" != "$today" ]; then
        echo "$today" > /backups/.last-run
        backup || log "BACKUP FAILED (see the messages above)"
      fi
      sleep 300
    done
    ;;
  *)
    echo "usage: backup.sh [loop|now]" >&2
    exit 1
    ;;
esac
