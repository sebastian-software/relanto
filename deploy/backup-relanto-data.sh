#!/usr/bin/env bash

set -euo pipefail

VOLUME_NAME="${RELANTO_VOLUME_NAME:-relanto-data}"
CONTAINER_IMAGE="${RELANTO_BACKUP_IMAGE:-docker.io/library/alpine:3.22}"
# Database file name inside the volume. Must match the basename of MAILER_DB_PATH
# (default deployment: /var/lib/relanto/mailer.sqlite -> "mailer.sqlite").
DB_FILENAME="${RELANTO_DB_FILENAME:-mailer.sqlite}"

timestamp() {
  date +"%Y%m%d-%H%M%S"
}

resolve_existing_dir() {
  local dir_path="$1"
  (
    cd "$dir_path"
    pwd -P
  )
}

print_usage() {
  cat <<'EOF'
Usage:
  deploy/backup-relanto-data.sh [ARCHIVE_PATH]

Creates a gzipped tar archive of the persistent Relanto volume.

The SQLite database is captured with a consistent online snapshot
(sqlite3 ".backup"), so the backup can run while Relanto keeps writing
and stays consistent even in WAL mode. The resulting archive contains a
standalone database snapshot (no -wal/-shm sidecars) plus any other files
found in the volume.

Failure behavior:
  The backup fails (non-zero exit, no "Backup written to" line) when the
  Podman volume does not exist, when the configured database file is missing
  from the volume, when copying any other volume entry fails, or when the
  SQLite snapshot fails. A missing volume is never created. In every failure
  case an existing archive at the target path is left untouched: the archive
  is first written to a hidden temporary file ".<name>.partial.XXXXXX" in the
  target directory and only renamed over the target after a successful run.
  The temporary file is removed on failure and on INT/TERM; it can only be
  left behind after a hard kill (SIGKILL). It holds personal data, so check
  for and delete such leftovers.

  The published archive has mode 0600 (readable by its owner only), because
  it contains personal mailer data.

Arguments:
  ARCHIVE_PATH  Optional target archive path on the host.
                Default: ./relanto-backup-YYYYMMDD-HHMMSS.tar.gz
                Must name a file: it must not end in "/" and must not be a
                symlink or an existing directory or other non-regular file.

Environment:
  RELANTO_VOLUME_NAME   Podman volume name to back up. Default: relanto-data
  RELANTO_BACKUP_IMAGE  Helper image (needs sqlite3; alpine installs it on the
                        fly). Default: docker.io/library/alpine:3.22
  RELANTO_DB_FILENAME   Database file name inside the volume. Default: mailer.sqlite
                        Must be a plain file name at the volume root matching
                        ^[A-Za-z0-9][A-Za-z0-9._-]*$ (no path parts, whitespace
                        or glob characters).
EOF
}

if [[ "${1:-}" == "--help" || "${1:-}" == "-h" ]]; then
  print_usage
  exit 0
fi

if ! command -v podman >/dev/null 2>&1; then
  echo "podman is required for backup." >&2
  exit 1
fi

archive_path="${1:-./relanto-backup-$(timestamp).tar.gz}"
archive_dir="$(dirname "$archive_path")"
archive_name="$(basename "$archive_path")"

# Validate all inputs before anything is written, not even the target
# directory. The database name is used as a pattern in the find exclusions and
# inside the container, so restrict it to a plain basename at the volume root.
db_filename_pattern='^[A-Za-z0-9][A-Za-z0-9._-]*$'
if [[ ! "$DB_FILENAME" =~ $db_filename_pattern ]]; then
  echo "Invalid RELANTO_DB_FILENAME '${DB_FILENAME}': expected a plain file name at the volume root matching ${db_filename_pattern}." >&2
  exit 1
fi

# dirname/basename would silently turn "dir/" into a file named "dir".
if [[ "$archive_path" == */ ]]; then
  echo "ARCHIVE_PATH must name a file, not a directory: ${archive_path}" >&2
  exit 1
fi

# The final rename must replace a regular file (or create a new one); renaming
# onto a directory or through a symlink would put the archive somewhere else.
if [[ -L "$archive_path" ]] || { [[ -e "$archive_path" ]] && [[ ! -f "$archive_path" ]]; }; then
  echo "ARCHIVE_PATH must not be a symlink or an existing non-regular file: ${archive_path}" >&2
  exit 1
fi

# "podman run --volume" would silently create a missing (empty) volume, which
# turns a misspelled RELANTO_VOLUME_NAME into a stray volume and a misleading
# error. Check explicitly instead.
if ! podman volume exists "$VOLUME_NAME"; then
  echo "Podman volume '${VOLUME_NAME}' does not exist. Check RELANTO_VOLUME_NAME." >&2
  exit 1
fi

mkdir -p "$archive_dir"
archive_dir_absolute="$(resolve_existing_dir "$archive_dir")"

# Write the archive into a temporary file next to the target so the final mv
# is an atomic rename on the same filesystem, and a failed or interrupted run
# never clobbers an earlier good archive. The host owns the temp file: traps
# inside the container are unreliable (its shell runs as PID 1 and a stop can
# end in SIGKILL). The traps are installed before mktemp, with tmp still empty,
# so they are safe under "set -u" even if mktemp fails. INT/TERM exit through
# the EXIT trap; bash only runs them after "podman run" returns, so the mv
# below is never reached after a signal.
tmp=""
trap 'rm -f -- ${tmp:+"$tmp"}' EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
tmp="$(mktemp "${archive_dir_absolute}/.${archive_name}.partial.XXXXXX")"

# The volume is mounted read-write on purpose. The SQLite online backup opens
# the live database, and in WAL mode SQLite needs to create/update the shared
# memory (-shm) file and acquire read locks -- both impossible on a ":ro" mount,
# which would break the online backup. We never modify the actual data: the
# helper only reads the volume and writes the snapshot into a private temp dir
# before tarring it, so the live database stays untouched.
podman run --rm \
  --volume "${VOLUME_NAME}:/volume" \
  --volume "${archive_dir_absolute}:/backup" \
  --env ARCHIVE_TMP_NAME="$(basename "$tmp")" \
  --env DB_FILENAME="${DB_FILENAME}" \
  --env VOLUME_NAME="${VOLUME_NAME}" \
  "${CONTAINER_IMAGE}" \
  sh -eu -c '
    # Fail closed before anything else (also before apk add, so the diagnosis
    # appears on an offline host): without the configured database there is
    # no consistent snapshot, and a typo would otherwise let the copy below
    # pick up a live database and its sidecars as raw files.
    if [ ! -f "/volume/${DB_FILENAME}" ]; then echo "Database file '"'"'${DB_FILENAME}'"'"' not found in volume '"'"'${VOLUME_NAME}'"'"'. Check RELANTO_DB_FILENAME." >&2; exit 1; fi

    apk add --no-cache sqlite >/dev/null

    work="$(mktemp -d)"
    db="/volume/${DB_FILENAME}"

    # Copy every volume entry except the live database and its WAL/journal
    # sidecars. The database is snapshotted separately via the online backup API.
    # The "-exec ... {} +" form makes find exit non-zero when cp fails, so a
    # copy failure aborts the backup ("-exec ... \;" ignores the status).
    find /volume -mindepth 1 -maxdepth 1 \
      ! -name "${DB_FILENAME}" \
      ! -name "${DB_FILENAME}-wal" \
      ! -name "${DB_FILENAME}-shm" \
      ! -name "${DB_FILENAME}-journal" \
      -exec sh -c '"'"'cp -a -- "$@" "$0"'"'"' "${work}" {} +

    # Consistent, WAL-safe snapshot into a single consolidated file. The
    # ".backup" command uses the SQLite online backup API and produces a
    # standalone database without accompanying -wal/-shm files. It fails for
    # a file that is not a SQLite database, which aborts the backup.
    sqlite3 "${db}" ".backup ${work}/${DB_FILENAME}"

    # Only write the host-owned temp file; the host fixes its mode and
    # publishes it after this container exits successfully.
    tar -C "${work}" -czf "/backup/${ARCHIVE_TMP_NAME}" .
  '

# Publish only after a successful run. Set the mode explicitly (the archive
# holds personal data) instead of relying on the container umask.
chmod 600 "$tmp"
mv -f -- "$tmp" "${archive_dir_absolute}/${archive_name}"
tmp=""

echo "Backup written to ${archive_dir_absolute}/${archive_name}"
