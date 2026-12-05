#!/usr/bin/env bash
#
# Regression test for deploy/backup-relanto-data.sh and
# deploy/restore-relanto-data.sh (issue #36: backup must fail closed).
#
# The test uses throwaway podman volumes named relanto-backup-test-<pid>-<name>
# and a helper image for seeding data and running sqlite3, so sqlite3 is not
# needed on the host. It is not wired into CI; run it on a host with podman.
#
# Usage: scripts/test-backup-script.sh [--help]
#
# Environment variables:
#   RELANTO_BACKUP_IMAGE                 Helper image (default:
#                                        docker.io/library/alpine:3.22). Passed
#                                        explicitly to every script call.
#   RELANTO_BACKUP_TEST_REQUIRE_PODMAN   Set to 1 to treat a missing podman as a
#                                        failure (exit 1) instead of a skip.
#
# Exit codes:
#   0   no scenario failed (individual scenarios may be reported as SKIP)
#   1   at least one scenario failed, preflight failed, or podman is required
#       but missing
#   77  podman is not installed (whole test skipped)
#
# Network: one image pull plus one "apk add sqlite" in each container that
# needs sqlite3: the preflight, the sqlite seeding runs, the integrity check and
# backup runs that pass the database check (about 7 of about 15 container
# starts). Other seeding and fingerprint containers do not run apk add.

set -euo pipefail

print_usage() {
  cat <<'EOF'
Usage:
  scripts/test-backup-script.sh [--help]

Runs the backup/restore regression scenarios against throwaway podman volumes.

Environment:
  RELANTO_BACKUP_IMAGE                Helper image. Default: docker.io/library/alpine:3.22
  RELANTO_BACKUP_TEST_REQUIRE_PODMAN  Set to 1 to fail (exit 1) instead of skip when
                                      podman is missing.

Exit codes:
  0   no scenario failed (skipped scenarios are listed as SKIP)
  1   a scenario or the preflight failed
  77  skipped because podman is not installed
EOF
}

if [[ "${1:-}" == "--help" || "${1:-}" == "-h" ]]; then
  print_usage
  exit 0
fi

if ! command -v podman >/dev/null 2>&1; then
  if [[ "${RELANTO_BACKUP_TEST_REQUIRE_PODMAN:-}" == "1" ]]; then
    echo "FAIL: podman is required (RELANTO_BACKUP_TEST_REQUIRE_PODMAN=1) but was not found." >&2
    exit 1
  fi
  echo "SKIP: podman not found; backup/restore tests were not run." >&2
  exit 77
fi

REPO_ROOT="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd -P)"
BACKUP_SCRIPT="${REPO_ROOT}/deploy/backup-relanto-data.sh"
RESTORE_SCRIPT="${REPO_ROOT}/deploy/restore-relanto-data.sh"
IMAGE="${RELANTO_BACKUP_IMAGE:-docker.io/library/alpine:3.22}"
VOLUME_PREFIX="relanto-backup-test-$$-"
TMP_ROOT="$(mktemp -d)" || TMP_ROOT=""
if [[ -z "$TMP_ROOT" || ! -d "$TMP_ROOT" ]]; then
  echo "FAIL: could not create a temporary directory." >&2
  exit 1
fi
OUT="${TMP_ROOT}/stdout.txt"
ERR="${TMP_ROOT}/stderr.txt"
rc=0
scenario_failed=0
failed_count=0
skipped_count=0
# Return status of a scenario that was skipped (not run, not failed).
SKIP_STATUS=77

cleanup() {
  local name
  while IFS= read -r name; do
    case "$name" in
      "${VOLUME_PREFIX}"*) podman volume rm -f "$name" >/dev/null 2>&1 || true ;;
    esac
  done < <(podman volume ls --format '{{.Name}}' 2>/dev/null || true)
  if [[ -n "${TMP_ROOT:-}" && -d "$TMP_ROOT" ]]; then
    rm -rf -- "$TMP_ROOT"
  fi
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

fatal() {
  echo "FAIL: $*" >&2
  exit 1
}

# --- helpers -----------------------------------------------------------------
#
# Scenarios run under "if"/"||" in the runner, so "set -e" is not in effect
# inside them. Every helper therefore checks its own failures explicitly, and
# every "$(...)" call site that must not continue with an empty value ends in
# "|| fatal ..." so the whole run aborts in the main shell.

# Refuses any volume name that is not one of this run's throwaway volumes, so a
# failed helper can never widen the blast radius to the production default
# volume (the backup/restore scripts fall back to it when the name is empty).
require_test_volume() {
  case "${1:-}" in
    "${VOLUME_PREFIX}"?*) ;;
    *) fatal "refusing to use volume '${1:-}': not a test volume (${VOLUME_PREFIX}*)" ;;
  esac
}

assert() {
  local description="$1"
  shift
  if ! "$@"; then
    echo "  assertion failed: ${description}" >&2
    scenario_failed=1
  fi
}

# Runs a script inside the helper image with the named volume at /volume.
# Usage: in_volume <volume> <sh-script> [args...]  (args are $1.. in the script)
in_volume() {
  local volume="${1:-}" script="${2:-}"
  require_test_volume "$volume"
  shift 2
  podman run --rm --volume "${volume}:/volume" "$IMAGE" sh -eu -c "$script" sh "$@"
}

new_volume() {
  local name="${VOLUME_PREFIX}${1:-}"
  require_test_volume "$name"
  podman volume create "$name" >/dev/null || fatal "could not create volume ${name}"
  printf '%s\n' "$name"
}

seed_sqlite() {
  local volume="${1:-}" filename="${2:-}"
  require_test_volume "$volume"
  in_volume "$volume" \
    'apk add --no-cache sqlite >/dev/null && sqlite3 "/volume/$1" "create table t(a); insert into t values(1);"' \
    "$filename" >/dev/null || fatal "could not seed ${filename} in ${volume}"
}

# Prints a checksum + entry listing of the volume contents.
volume_fingerprint() {
  require_test_volume "${1:-}"
  in_volume "$1" 'cd /volume && find . -type f -exec sha256sum {} + | sort; ls -A' \
    || fatal "could not fingerprint volume $1"
}

# Runs the backup script with all RELANTO_* variables set explicitly.
# Sets rc; stdout/stderr go to $OUT/$ERR.
run_backup() {
  local volume="${1:-}" db="${2:-}"
  require_test_volume "$volume"
  shift 2
  rc=0
  env -u RELANTO_VOLUME_NAME -u RELANTO_DB_FILENAME -u RELANTO_BACKUP_IMAGE \
    RELANTO_VOLUME_NAME="$volume" RELANTO_DB_FILENAME="$db" RELANTO_BACKUP_IMAGE="$IMAGE" \
    bash "$BACKUP_SCRIPT" "$@" >"$OUT" 2>"$ERR" || rc=$?
}

run_restore() {
  local volume="${1:-}"
  require_test_volume "$volume"
  shift
  rc=0
  env -u RELANTO_VOLUME_NAME -u RELANTO_DB_FILENAME -u RELANTO_BACKUP_IMAGE \
    RELANTO_VOLUME_NAME="$volume" RELANTO_BACKUP_IMAGE="$IMAGE" \
    bash "$RESTORE_SCRIPT" "$@" >"$OUT" 2>"$ERR" || rc=$?
}

new_dir() {
  [[ -n "${1:-}" ]] || return 1
  local dir="${TMP_ROOT}/$1"
  mkdir -p -- "$dir" || return 1
  printf '%s\n' "$dir"
}

# Saves a byte-exact reference copy of a file outside the scenario's target
# directory and prints its path; compare later with "cmp -s".
save_reference() {
  local src="${1:-}" ref="${TMP_ROOT}/${2:-}"
  [[ -n "${2:-}" && -f "$src" ]] || return 1
  cp -p -- "$src" "$ref" || return 1
  printf '%s\n' "$ref"
}

show_stderr() {
  echo "  --- stderr ---" >&2
  sed 's/^/  | /' "$ERR" >&2 || true
}

# Common assertions for a failed backup that must leave the target dir untouched.
assert_failed_backup() {
  local fragment="$1"
  assert "exit status is non-zero (got ${rc})" test "$rc" -ne 0
  assert "stderr contains '${fragment}'" grep -qF -- "$fragment" "$ERR"
  assert "stdout does not report success" bash -c '! grep -q "Backup written" "$1"' _ "$OUT"
}

# --- preflight ---------------------------------------------------------------

echo "Preflight: pulling ${IMAGE} and installing sqlite in it ..."
podman pull --quiet "$IMAGE" >/dev/null \
  || fatal "preflight: could not pull helper image ${IMAGE}"
podman run --rm "$IMAGE" sh -eu -c 'apk add --no-cache sqlite >/dev/null' \
  || fatal "preflight: could not install sqlite in ${IMAGE}"

# --- scenarios ---------------------------------------------------------------

scenario_1_empty_volume() {
  local volume dir before
  volume="$(new_volume empty)" || fatal "could not create test volume empty"
  dir="$(new_dir s1)" || fatal "could not create directory s1"
  : >"${dir}/keep.txt"
  before="$(ls -A "$dir")"

  run_backup "$volume" mailer.sqlite "${dir}/out.tar.gz"
  assert_failed_backup "Database file 'mailer.sqlite' not found"
  assert "stderr names RELANTO_DB_FILENAME" grep -qF -- "RELANTO_DB_FILENAME" "$ERR"
  assert "no archive at target path" test ! -e "${dir}/out.tar.gz"
  assert "target directory unchanged (no partial files)" test "$(ls -A "$dir")" = "$before"
}

scenario_2_misspelled_filename() {
  local volume dir before reference
  volume="$(new_volume typo)" || fatal "could not create test volume typo"
  seed_sqlite "$volume" mailer.sqlite
  dir="$(new_dir s2)" || fatal "could not create directory s2"
  printf 'earlier good archive\n' >"${dir}/out.tar.gz"
  reference="$(save_reference "${dir}/out.tar.gz" "${dir##*/}-reference.tar.gz")" \
    || fatal "could not save reference copy of ${dir}/out.tar.gz"
  before="$(ls -A "$dir")"

  run_backup "$volume" mailer.sqlte "${dir}/out.tar.gz"
  assert_failed_backup "Database file 'mailer.sqlte' not found"
  assert "stderr names RELANTO_DB_FILENAME" grep -qF -- "RELANTO_DB_FILENAME" "$ERR"
  assert "existing archive is byte-identical" cmp -s -- "$reference" "${dir}/out.tar.gz"
  assert "target directory unchanged (no partial files)" test "$(ls -A "$dir")" = "$before"
}

scenario_3_custom_filename() {
  local volume dir archive extract listing integrity
  volume="$(new_volume custom)" || fatal "could not create test volume custom"
  seed_sqlite "$volume" custom.sqlite
  in_volume "$volume" 'printf "sibling\n" >/volume/notes.txt' || fatal "could not seed notes.txt"
  dir="$(new_dir s3)" || fatal "could not create directory s3"
  archive="${dir}/out.tar.gz"

  run_backup "$volume" custom.sqlite "$archive"
  assert "exit status is 0 (got ${rc})" test "$rc" -eq 0
  assert "stdout reports the written archive" grep -qF -- "Backup written to" "$OUT"
  assert "archive exists" test -f "$archive"
  if [[ ! -f "$archive" ]]; then
    show_stderr
    return 0
  fi

  listing="$(tar -tzf "$archive")"
  assert "archive contains ./custom.sqlite" grep -qxF -- "./custom.sqlite" <<<"$listing"
  assert "archive contains ./notes.txt" grep -qxF -- "./notes.txt" <<<"$listing"
  assert "archive has no -wal/-shm entries" bash -c '! grep -Eq -- "-(wal|shm)$" <<<"$1"' _ "$listing"
  assert "archive mode is 0600" test -n "$(find "$archive" -prune -perm 600)"
  assert "no leftover partial files" test "$(ls -A "$dir")" = "out.tar.gz"

  extract="$(new_dir s3-extract)" || fatal "could not create directory s3-extract"
  tar -xzf "$archive" -C "$extract" || fatal "could not extract ${archive}"
  integrity="$(podman run --rm --volume "${extract}:/volume" "$IMAGE" sh -eu -c \
    'apk add --no-cache sqlite >/dev/null && sqlite3 /volume/custom.sqlite "PRAGMA integrity_check;"')" \
    || fatal "integrity check could not run"
  assert "PRAGMA integrity_check returns ok (got '${integrity}')" test "$integrity" = "ok"
}

scenario_4_not_a_database() {
  local volume dir before reference
  volume="$(new_volume notdb)" || fatal "could not create test volume notdb"
  in_volume "$volume" 'head -c 4096 /dev/zero | tr "\0" x >/volume/custom.sqlite' \
    || fatal "could not seed fake database"
  dir="$(new_dir s4)" || fatal "could not create directory s4"
  printf 'earlier good archive\n' >"${dir}/out.tar.gz"
  reference="$(save_reference "${dir}/out.tar.gz" "${dir##*/}-reference.tar.gz")" \
    || fatal "could not save reference copy of ${dir}/out.tar.gz"
  before="$(ls -A "$dir")"

  run_backup "$volume" custom.sqlite "${dir}/out.tar.gz"
  assert_failed_backup "not a database"
  assert "existing archive is byte-identical" cmp -s -- "$reference" "${dir}/out.tar.gz"
  assert "target directory unchanged (no partial files)" test "$(ls -A "$dir")" = "$before"
}

scenario_5_invalid_filename() {
  local volume dir
  volume="$(new_volume invalid)" || fatal "could not create test volume invalid"
  dir="${TMP_ROOT}/s5/not-yet-created"

  run_backup "$volume" '../x' "${dir}/out.tar.gz"
  assert_failed_backup "Invalid RELANTO_DB_FILENAME"
  assert "target directory was not created" test ! -e "$dir"
}

scenario_6_target_is_directory() {
  local volume dir before
  volume="$(new_volume dirtarget)" || fatal "could not create test volume dirtarget"
  dir="$(new_dir s6)" || fatal "could not create directory s6"
  mkdir "${dir}/target-is-dir"
  before="$(ls -A "$dir")"

  run_backup "$volume" mailer.sqlite "${dir}/target-is-dir"
  assert_failed_backup "must not be a symlink or an existing non-regular file"
  assert "target directory unchanged" test "$(ls -A "$dir")" = "$before"
  assert "directory at target path is empty" test -z "$(ls -A "${dir}/target-is-dir")"
}

scenario_7_missing_volume() {
  local volume dir before
  volume="${VOLUME_PREFIX}missing"
  dir="$(new_dir s7)" || fatal "could not create directory s7"
  : >"${dir}/keep.txt"
  before="$(ls -A "$dir")"

  run_backup "$volume" mailer.sqlite "${dir}/out.tar.gz"
  assert_failed_backup "RELANTO_VOLUME_NAME"
  assert "stderr says the volume does not exist" grep -qF -- "does not exist" "$ERR"
  assert "volume was not created" bash -c '! podman volume exists "$1"' _ "$volume"
  assert "target directory unchanged" test "$(ls -A "$dir")" = "$before"
}

scenario_8_restore_unreadable_archive() {
  local volume dir archive before after
  if [[ "$(id -u)" -eq 0 ]]; then
    echo "  skipping: running as root, mode 000 does not make the archive unreadable" >&2
    return "$SKIP_STATUS"
  fi
  volume="$(new_volume restore)" || fatal "could not create test volume restore"
  seed_sqlite "$volume" mailer.sqlite
  in_volume "$volume" 'printf "keep me\n" >/volume/notes.txt' || fatal "could not seed notes.txt"
  before="$(volume_fingerprint "$volume")" || fatal "could not fingerprint volume ${volume}"
  [[ -n "$before" ]] || fatal "empty fingerprint for volume ${volume}"

  dir="$(new_dir s8)" || fatal "could not create directory s8"
  mkdir "${dir}/content"
  printf 'from archive\n' >"${dir}/content/restored.txt"
  archive="${dir}/backup.tar.gz"
  tar -C "${dir}/content" -czf "$archive" . || fatal "could not create test archive"
  chmod 000 "$archive"
  if [[ -r "$archive" ]]; then
    chmod 600 "$archive"
    echo "  skipping: archive stays readable despite mode 000" >&2
    return "$SKIP_STATUS"
  fi

  run_restore "$volume" --yes "$archive"
  chmod 600 "$archive"
  assert "exit status is non-zero (got ${rc})" test "$rc" -ne 0
  assert "stderr contains 'Cannot read backup archive'" grep -qF -- "Cannot read backup archive" "$ERR"
  after="$(volume_fingerprint "$volume")" || fatal "could not fingerprint volume ${volume}"
  assert "volume contents unchanged" test "$after" = "$before"
}

scenario_9_fatal_copy_form() {
  local probe_out
  # The backup script's copy form must make find exit non-zero when cp fails.
  # Only stdout is captured: podman may print warnings on stderr.
  probe_out="$(podman run --rm "$IMAGE" sh -eu -c '
    mkdir -p /src /dst
    touch /src/a
    # Control: copy into an existing directory succeeds.
    find /src -mindepth 1 -maxdepth 1 -exec sh -c '"'"'cp -a -- "$@" "$0"'"'"' /dst {} +
    test -e /dst/a
    # Failing cp (target parent directory is missing) must fail find.
    if find /src -mindepth 1 -maxdepth 1 -exec sh -c '"'"'cp -a -- "$@" "$0"'"'"' /nonexistent-dir/sub {} + 2>/dev/null; then
      echo "find succeeded despite cp failure"
      exit 1
    fi
    echo probe-ok
  ')" || {
    echo "  probe output: ${probe_out}" >&2
    scenario_failed=1
    return 0
  }
  assert "probe confirms fatal copy form (got '${probe_out}')" grep -qxF -- probe-ok <<<"$probe_out"
}

scenario_10_restore_missing_volume() {
  local volume dir archive
  volume="${VOLUME_PREFIX}restore-missing"
  dir="$(new_dir s10)" || fatal "could not create directory s10"
  mkdir "${dir}/content"
  printf 'from archive\n' >"${dir}/content/restored.txt"
  archive="${dir}/backup.tar.gz"
  tar -C "${dir}/content" -czf "$archive" . || fatal "could not create test archive"

  run_restore "$volume" --yes "$archive"
  assert "exit status is non-zero (got ${rc})" test "$rc" -ne 0
  assert "stderr names the volume" grep -qF -- "'${volume}' does not exist" "$ERR"
  assert "stderr names RELANTO_VOLUME_NAME" grep -qF -- "RELANTO_VOLUME_NAME" "$ERR"
  assert "stdout does not report success" bash -c '! grep -q "Restore completed" "$1"' _ "$OUT"
  assert "volume was not created" bash -c '! podman volume exists "$1"' _ "$volume"
}

# --- runner ------------------------------------------------------------------

run_scenario() {
  local fn="$1" title="$2" status=0
  scenario_failed=0
  : >"$ERR"
  "$fn" || status=$?
  if ((status == SKIP_STATUS && scenario_failed == 0)); then
    echo "SKIP: ${title}"
    skipped_count=$((skipped_count + 1))
    return 0
  fi
  if ((status != 0)); then
    scenario_failed=1
  fi
  if ((scenario_failed == 0)); then
    echo "PASS: ${title}"
  else
    echo "FAIL: ${title}"
    [[ -s "$ERR" ]] && show_stderr
    failed_count=$((failed_count + 1))
  fi
}

run_scenario scenario_1_empty_volume "1 empty volume fails closed"
run_scenario scenario_2_misspelled_filename "2 misspelled filename keeps earlier archive"
run_scenario scenario_3_custom_filename "3 custom database filename produces a valid 0600 archive"
run_scenario scenario_4_not_a_database "4 non-SQLite database fails and keeps earlier archive"
run_scenario scenario_5_invalid_filename "5 invalid RELANTO_DB_FILENAME writes nothing"
run_scenario scenario_6_target_is_directory "6 target path that is a directory is rejected"
run_scenario scenario_7_missing_volume "7 missing volume fails without creating it"
run_scenario scenario_8_restore_unreadable_archive "8 restore refuses an unreadable archive"
run_scenario scenario_9_fatal_copy_form "9 copy form makes find fail when cp fails"
run_scenario scenario_10_restore_missing_volume "10 restore against a missing volume fails without creating it"

if ((failed_count > 0)); then
  echo "FAIL: ${failed_count} scenario(s) failed." >&2
  exit 1
fi
if ((skipped_count > 0)); then
  echo "No scenario failed; ${skipped_count} scenario(s) skipped (see SKIP lines above)."
else
  echo "All scenarios passed."
fi
