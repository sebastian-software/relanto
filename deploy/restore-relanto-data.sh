#!/usr/bin/env bash

set -euo pipefail

VOLUME_NAME="${RELANTO_VOLUME_NAME:-relanto-data}"
CONTAINER_IMAGE="${RELANTO_BACKUP_IMAGE:-docker.io/library/alpine:3.22}"
# Database file name inside the volume. Must match the basename of MAILER_DB_PATH
# and the value used by backup-relanto-data.sh (default "mailer.sqlite").
DB_FILENAME="${RELANTO_DB_FILENAME:-mailer.sqlite}"
confirmed="false"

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
  deploy/restore-relanto-data.sh --yes ARCHIVE_PATH

Restores the persistent Relanto volume from a gzipped tar archive.

The archive holds a consistent standalone SQLite snapshot (created by
backup-relanto-data.sh via the online ".backup" API) without -wal/-shm
sidecars. Restore validates the archive before it changes anything:

  1. The archive listing must be readable (a truncated archive fails here)
     and must contain exactly one file entry named RELANTO_DB_FILENAME.
     Archives with a ".." path component, a top-level ".restore-*" entry or
     a -wal/-shm/-journal file of the database are rejected.
  2. The archive is extracted into a staging directory on the same volume
     (/volume/.restore-staging-<ts>). The staged database must be a regular
     file that starts with the SQLite header.
  3. Only then are the current volume entries parked in
     /volume/.restore-previous-<ts> and the staged entries moved into place.
     The parked copy is deleted after the swap completed.

The volume is fully replaced: entries that are not in the archive, including
any stale -wal/-shm or -journal files, do not survive a successful restore.
If any step fails, restore puts the original entries back and exits non-zero.
If even that fails, nothing is deleted: the state marker
/volume/.restore-state-<ts>-<originals|placing|done> names the recovery
procedure, which restore prints together with the command to open a shell
in the volume. A restore refuses to start while ".restore-*" entries of an
earlier run are left in the volume.

Only restore archives you created yourself with backup-relanto-data.sh.
Apart from the database file and the rejections listed above, member types
(symlinks, hardlinks) are not checked. A backup taken while an earlier
restore was unresolved is rejected.

Important:
  Stop the Relanto container or Quadlet unit before running restore.
  Podman allows one restore helper per volume on the same engine.
  The volume needs free space for roughly one extra copy of its contents.
  Restore needs no network access.
  Run restore as the user whose Podman storage holds the volume (normally
  the archive owner). Use root only for rootful deployments: root has its own
  Podman storage and does not see a rootless user's volumes.
  The volume must already exist (on a fresh host, create it first as that
  user with "podman volume create") and the archive must be readable by the
  invoking user. Backups are written with mode 0600, so make the archive
  readable for that user first if needed; otherwise restore fails before
  the volume is touched.

Arguments:
  ARCHIVE_PATH  Required backup archive path on the host.

Options:
  --yes         Required confirmation flag for destructive restore.
  --help, -h    Show this help message.

Environment:
  RELANTO_VOLUME_NAME   Podman volume name to restore. Default: relanto-data
  RELANTO_BACKUP_IMAGE  Helper image used for tar. Default: docker.io/library/alpine:3.22
  RELANTO_DB_FILENAME   Database file name inside the volume. Default: mailer.sqlite
EOF
}

# The helper runs inside the container with the volume at VOLUME_DIR and the
# archive directory (read-only) at BACKUP_DIR. It only uses POSIX sh features
# and tool flags that busybox, GNU and BSD support alike, and it calls tar, mv
# and rm through PATH. Every step that can fail is checked explicitly; the
# script deliberately does not rely on "set -e".
# shellcheck disable=SC2016 # expanded by the helper shell, not by bash
helper_script='
V="$VOLUME_DIR"
archive="$BACKUP_DIR/$ARCHIVE_NAME"
DB="$DB_FILENAME"

if ! tmpd=$(mktemp -d); then
  echo "Restore aborted: could not create a temporary directory. The volume was not changed." >&2
  exit 1
fi
trap '"'"'rm -rf "$tmpd"'"'"' EXIT

# --- Recovery procedures -------------------------------------------------

print_entry_step() {
  echo "  1. Open a shell in the volume with the entry command printed at the end of this output."
  echo "  2. Read the marker again and set the timestamp of this restore run:"
  echo "       ls -A /volume"
  echo "       ts='"'"'$1'"'"'"
  echo "  3. Define the move helper:"
  echo "       move_all() { find \"\$1\" -mindepth 1 -maxdepth 1 ! -name '"'"'.restore-*'"'"' > /tmp/restore-list || return 1; while IFS= read -r p; do t=\"\$2/\$(basename \"\$p\")\"; if [ -e \"\$t\" ] || [ -L \"\$t\" ] || ! mv -- \"\$p\" \"\$t\"; then echo \"move failed: \$p\" >&2; return 1; fi; done < /tmp/restore-list; }"
}

print_procedure_a_command() {
  echo "       [ ! -e \"/volume/.restore-state-\$ts-placing\" ] && [ ! -e \"/volume/.restore-state-\$ts-done\" ] && if [ -d \"/volume/.restore-previous-\$ts\" ]; then move_all \"/volume/.restore-previous-\$ts\" /volume && rmdir \"/volume/.restore-previous-\$ts\"; fi && rm -rf \"/volume/.restore-staging-\$ts\" && rm -f \"/volume/.restore-state-\$ts-originals\""
}

print_procedure() {
  case "$1" in
    a)
      echo "Recovery procedure (a) for marker \"originals\": the volume root holds the original entries."
      echo "Never delete root entries."
      print_entry_step "$2"
      echo "  4. Move the parked originals (if any) back into the root, then remove the parked"
      echo "     directory, the staging directory and the marker:"
      print_procedure_a_command
      ;;
    b)
      echo "Recovery procedure (b) for marker \"placing\": the root holds no or partial new data and"
      echo ".restore-previous-<ts> holds all original entries."
      print_entry_step "$2"
      echo "  4. Move every root entry except .restore-* into the staging directory, then rename the"
      echo "     marker to \"originals\":"
      echo "       [ -f \"/volume/.restore-state-\$ts-placing\" ] && move_all /volume \"/volume/.restore-staging-\$ts\" && mv -- \"/volume/.restore-state-\$ts-placing\" \"/volume/.restore-state-\$ts-originals\""
      echo "  5. Continue like procedure (a): move the parked originals back into the root, then"
      echo "     remove the parked directory, the staging directory and the marker:"
      print_procedure_a_command
      ;;
    c)
      echo "Recovery procedure (c) for marker \"done\": the swap completed and the root holds the"
      echo "restored data. Move nothing."
      print_entry_step "$2"
      echo "  4. Remove the parked originals, the staging directory and the marker:"
      echo "       [ -f \"/volume/.restore-state-\$ts-done\" ] && rm -rf \"/volume/.restore-previous-\$ts\" \"/volume/.restore-staging-\$ts\" && rm -f \"/volume/.restore-state-\$ts-done\""
      ;;
  esac
  echo "Each command checks the marker first and does nothing if it does not match. If a command"
  echo "fails, stop and check the volume. After an interruption, start again at step 1: read the"
  echo "marker and follow the procedure for the marker it shows now (after step 4 of procedure (b)"
  echo "it reads \"originals\")."
}

list_restore_entries() {
  if find "$V" -mindepth 1 -maxdepth 1 -name ".restore-*" > "$tmpd/left"; then
    while IFS= read -r entry; do
      echo "  $entry"
    done < "$tmpd/left"
  else
    echo "  (could not list the volume)"
  fi
}

# --- Leftover entries of an earlier run -----------------------------------

if ! find "$V" -mindepth 1 -maxdepth 1 -name ".restore-*" > "$tmpd/leftover"; then
  echo "Restore aborted: could not list the volume. The volume was not changed." >&2
  exit 1
fi
if [ -s "$tmpd/leftover" ]; then
  {
    echo "Restore refused: the volume contains entries of an earlier, unfinished restore:"
    while IFS= read -r entry; do
      echo "  $entry"
    done < "$tmpd/leftover"
    echo "Nothing was changed."
    marker_state=""
    marker_ts=""
    if find "$V" -mindepth 1 -maxdepth 1 -name ".restore-state-*" > "$tmpd/markers" &&
      [ "$(grep -c "" "$tmpd/markers")" = 1 ]; then
      IFS= read -r marker_path < "$tmpd/markers"
      marker_name=$(basename "$marker_path")
      marker_rest=${marker_name#.restore-state-}
      marker_ts=${marker_rest%-*}
      case "${marker_rest##*-}" in
        originals) marker_state=a ;;
        placing) marker_state=b ;;
        done) marker_state=c ;;
      esac
      if [ -z "$marker_ts" ] || [ "$marker_ts" = "$marker_rest" ] || [ ! -f "$marker_path" ]; then
        marker_state=""
      fi
    fi
    if [ -n "$marker_state" ]; then
      echo "The marker $marker_name selects this procedure:"
      print_procedure "$marker_state" "$marker_ts"
    else
      echo "No readable state marker was found. Treat the volume root as the original entries"
      echo "(procedure (a)) unless you know that the swap had started. Take <ts> from the names of"
      echo "the .restore-* entries listed above."
      print_procedure a "<ts>"
      print_procedure b "<ts>"
      print_procedure c "<ts>"
    fi
  } >&2
  exit 1
fi

# --- Pre-check: nothing is written before the archive passed it ------------

reject() {
  echo "Archive rejected: $1" >&2
  echo "The volume was not changed." >&2
  exit 1
}

list="$tmpd/archive-list"
if ! tar -tzf "$archive" > "$list"; then
  reject "cannot read $ARCHIVE_NAME (truncated, damaged or not a gzipped tar archive)."
fi
n=$(grep -cFx -e "./$DB" -e "$DB" "$list" || true)
if [ "$n" != 1 ]; then
  reject "$ARCHIVE_NAME must contain exactly one file entry named $DB (found $n)."
fi
if grep -Eq "(^|/)\.\.(/|\$)" "$list"; then
  reject "$ARCHIVE_NAME contains a path with a \"..\" component."
fi
if grep -Eq "^(\./)?\.restore-[^/]*(/|\$)" "$list"; then
  entry=$(grep -E "^(\./)?\.restore-[^/]*(/|\$)" "$list" | sed -n 1p)
  reject "$ARCHIVE_NAME contains the entry $entry. The backup was taken while an earlier restore was unresolved; use another archive."
fi
sidecars=$(grep -cFx -e "./$DB-wal" -e "$DB-wal" -e "./$DB-shm" -e "$DB-shm" -e "./$DB-journal" -e "$DB-journal" "$list" || true)
if [ "$sidecars" != 0 ]; then
  reject "$ARCHIVE_NAME contains a -wal, -shm or -journal file of $DB."
fi

# --- State marker and staging ---------------------------------------------

ts=$(date -u +%Y%m%d-%H%M%S)
stage="$V/.restore-staging-$ts"
prev="$V/.restore-previous-$ts"
marker="$V/.restore-state-$ts"

if ! : > "$marker-originals"; then
  echo "Restore aborted: could not create the state marker. The volume was not changed." >&2
  exit 1
fi

staging_failed() {
  echo "Restore aborted: $1" >&2
  if rm -rf "$stage" && rm -f "$marker-originals"; then
    echo "The volume was not changed." >&2
    exit 1
  fi
  {
    echo "The live entries were not touched, but the restore entries could not be removed:"
    list_restore_entries
    print_procedure a "$ts"
  } >&2
  exit 1
}

if ! mkdir "$stage"; then
  staging_failed "could not create the staging directory $stage."
fi
if ! tar -C "$stage" -xzf "$archive"; then
  staging_failed "extracting $ARCHIVE_NAME into $stage failed."
fi
staged_db="$stage/$DB"
if [ -L "$staged_db" ] || [ ! -f "$staged_db" ]; then
  staging_failed "$DB in $ARCHIVE_NAME is not a regular file."
fi
hdr="$tmpd/sqlite-header"
if ! printf "SQLite format 3\000" > "$hdr"; then
  staging_failed "could not write the SQLite header reference file."
fi
if ! head -c 16 "$staged_db" | cmp -s - "$hdr"; then
  staging_failed "$DB in $ARCHIVE_NAME is not a SQLite database."
fi

# --- Park and swap ----------------------------------------------------------

# Moves every top-level entry of $1 except .restore-* into $2. Stops at the
# first entry whose target already exists or whose move fails.
move_entries() {
  if ! find "$1" -mindepth 1 -maxdepth 1 ! -name ".restore-*" > "$3"; then
    echo "Listing $1 failed." >&2
    return 1
  fi
  while IFS= read -r p; do
    t="$2/$(basename "$p")"
    if [ -e "$t" ] || [ -L "$t" ]; then
      echo "Cannot move $p: $t already exists." >&2
      return 1
    fi
    if ! mv -- "$p" "$t"; then
      echo "Moving $p to $t failed." >&2
      return 1
    fi
  done < "$3"
  return 0
}

rollback_failed() {
  {
    echo "Restore failed: $1"
    echo "Rollback failed: $2"
    echo "Nothing was deleted. Original entries that are not back in the volume root are in"
    echo "  $prev"
    echo "New data from the archive that is not in the volume root is in"
    echo "  $stage"
    echo "Do not start Relanto before the volume is recovered."
    print_procedure "$3" "$ts"
  } >&2
  exit 1
}

# Runs with the marker reading "originals": puts every parked entry back.
rollback_originals() {
  if [ -d "$prev" ] && ! move_entries "$prev" "$V" "$tmpd/unpark"; then
    rollback_failed "$1" "moving the parked originals back into the volume root failed." a
  fi
  if rm -rf "$stage" && { [ ! -d "$prev" ] || rmdir "$prev"; } && rm -f "$marker-originals"; then
    echo "Restore failed: $1" >&2
    echo "The original volume entries were put back in place." >&2
    exit 1
  fi
  {
    echo "Restore failed: $1"
    echo "The original volume entries are back in place, but these restore entries could not be removed:"
    list_restore_entries
    print_procedure a "$ts"
  } >&2
  exit 1
}

# Runs with the marker reading "placing": all originals are parked.
rollback_placing() {
  if ! move_entries "$V" "$stage" "$tmpd/unplace"; then
    rollback_failed "$1" "moving the placed archive entries back into the staging directory failed." b
  fi
  if ! mv -- "$marker-placing" "$marker-originals"; then
    rollback_failed "$1" "renaming the state marker to \"originals\" failed." b
  fi
  rollback_originals "$1"
}

if ! mkdir "$prev"; then
  rollback_originals "could not create the directory $prev for the current entries."
fi
if ! move_entries "$V" "$prev" "$tmpd/live"; then
  rollback_originals "parking the current volume entries in $prev failed."
fi
if ! mv -- "$marker-originals" "$marker-placing"; then
  rollback_originals "renaming the state marker to \"placing\" failed."
fi
if ! move_entries "$stage" "$V" "$tmpd/staged"; then
  rollback_placing "moving the archive entries from $stage into the volume failed."
fi
if ! mv -- "$marker-placing" "$marker-done"; then
  rollback_placing "renaming the state marker to \"done\" failed."
fi

echo "Restore swap completed: the volume now holds the archive contents."
if rm -rf "$prev" && rm -rf "$stage" && rm -f "$marker-done"; then
  exit 0
fi
{
  echo "The swap completed, but these restore entries could not be removed:"
  list_restore_entries
  echo "The restored data in the volume root is complete; do not move anything back."
  print_procedure c "$ts"
} >&2
exit 1
'

while (($# > 0)); do
  case "$1" in
    --yes)
      confirmed="true"
      shift
      ;;
    --help|-h)
      print_usage
      exit 0
      ;;
    *)
      break
      ;;
  esac
done

if [[ "$confirmed" != "true" ]]; then
  echo "Restore requires --yes because it overwrites the current volume contents." >&2
  exit 1
fi

if (($# != 1)); then
  print_usage >&2
  exit 1
fi

if [[ -z "$DB_FILENAME" || "$DB_FILENAME" == *"/"* || "$DB_FILENAME" == "." || "$DB_FILENAME" == ".." ]]; then
  echo "RELANTO_DB_FILENAME must be a plain file name: ${DB_FILENAME}" >&2
  exit 1
fi

if ! command -v podman >/dev/null 2>&1; then
  echo "podman is required for restore." >&2
  exit 1
fi

# "podman run --volume" would silently create a missing (empty) volume, e.g.
# in root's Podman storage when restore runs as root on a rootless deployment,
# and then report a successful restore while the real volume is unchanged.
# Check explicitly instead.
if ! podman volume exists "$VOLUME_NAME"; then
  echo "Podman volume '${VOLUME_NAME}' does not exist. Check RELANTO_VOLUME_NAME and run restore as the user whose Podman owns the volume. On a fresh host, create it first as that user: podman volume create ${VOLUME_NAME}" >&2
  exit 1
fi

archive_path="$1"

if [[ ! -f "$archive_path" ]]; then
  echo "Backup archive not found: $archive_path" >&2
  exit 1
fi

# Check readability on the host before starting the restore helper.
if [[ ! -r "$archive_path" ]]; then
  echo "Cannot read backup archive: ${archive_path}. Run restore as the user whose Podman owns the volume (normally the archive owner), or make the archive readable for that user first." >&2
  exit 1
fi

archive_dir_absolute="$(resolve_existing_dir "$(dirname "$archive_path")")"
archive_name="$(basename "$archive_path")"

# Podman reserves container names atomically, before the helper can touch a
# volume. Keep the reservation until Podman removes the helper on exit.
restore_container="relanto-restore-${VOLUME_NAME}"
if podman run --rm --name "$restore_container" \
  --volume "${VOLUME_NAME}:/volume" \
  --volume "${archive_dir_absolute}:/backup:ro" \
  --env ARCHIVE_NAME="${archive_name}" \
  --env DB_FILENAME="${DB_FILENAME}" \
  --env VOLUME_DIR=/volume \
  --env BACKUP_DIR=/backup \
  "${CONTAINER_IMAGE}" \
  sh -u -c "${helper_script}"; then
  echo "Restore completed for volume ${VOLUME_NAME} from ${archive_dir_absolute}/${archive_name}"
  exit 0
else
  status=$?
fi

if podman container exists "$restore_container"; then
  {
    echo "Restore of volume ${VOLUME_NAME} failed (exit status ${status})."
    echo "The restore helper ${restore_container} still exists. Check its state before recovery:"
    echo "  podman container inspect \"${restore_container}\""
  } >&2
  exit "$status"
fi

{
  echo "Restore of volume ${VOLUME_NAME} failed (exit status ${status})."
  echo "Entry command to open a shell in the volume (for checks or a recovery procedure above):"
  echo "  podman run --rm -it --volume \"${VOLUME_NAME}:/volume\" \"${CONTAINER_IMAGE}\" sh"
} >&2
exit "$status"
