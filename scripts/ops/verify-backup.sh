#!/usr/bin/env bash
set -euo pipefail

# Verify a paired console backup generation (private modes, manifest hashes,
# restorable PostgreSQL custom dump, readable artifact archive).
# Usage: scripts/ops/verify-backup.sh <backup-dir>

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=common.sh
. "${SCRIPT_DIR}/common.sh"

BACKUP_DIR="${1:-}"
if [ -z "$BACKUP_DIR" ] || [ ! -d "$BACKUP_DIR" ]; then
  ac_log ERROR "verify-backup: backup directory is missing"
  exit 1
fi

dir_mode="$(ac_file_mode "$BACKUP_DIR")"
if [ "$dir_mode" != "700" ]; then
  ac_log ERROR "verify-backup: backup directory mode must be 700 (found ${dir_mode})"
  exit 1
fi

for file in database.dump artifacts.tgz manifest.txt; do
  path="${BACKUP_DIR}/${file}"
  if [ ! -f "$path" ]; then
    ac_log ERROR "verify-backup: missing required file ${file}"
    exit 1
  fi
  mode="$(ac_file_mode "$path")"
  if [ "$mode" != "600" ]; then
    ac_log ERROR "verify-backup: ${file} mode must be 600 (found ${mode})"
    exit 1
  fi
done

manifest="${BACKUP_DIR}/manifest.txt"
db_sha="$(ac_sha256 "${BACKUP_DIR}/database.dump")"
art_sha="$(ac_sha256 "${BACKUP_DIR}/artifacts.tgz")"
expected_db_sha="$(sed -n 's/^database_sha256=//p' "$manifest" | head -n1)"
expected_art_sha="$(sed -n 's/^artifacts_sha256=//p' "$manifest" | head -n1)"
if [ -n "$expected_db_sha" ] && [ "$expected_db_sha" != "$db_sha" ]; then
  ac_log ERROR "verify-backup: database.dump sha256 does not match manifest"
  exit 1
fi
if [ -n "$expected_art_sha" ] && [ "$expected_art_sha" != "$art_sha" ]; then
  ac_log ERROR "verify-backup: artifacts.tgz sha256 does not match manifest"
  exit 1
fi

if command -v pg_restore >/dev/null 2>&1; then
  if ! pg_restore --list "${BACKUP_DIR}/database.dump" >/dev/null 2>&1; then
    ac_log ERROR "verify-backup: pg_restore could not read database.dump"
    exit 1
  fi
else
  if ! ac_docker_compose exec -T postgres pg_restore --list < "${BACKUP_DIR}/database.dump" >/dev/null 2>&1; then
    ac_log ERROR "verify-backup: container pg_restore could not read database.dump"
    exit 1
  fi
fi

if ! tar_entries="$(tar -tzf "${BACKUP_DIR}/artifacts.tgz" 2>/dev/null)"; then
  ac_log ERROR "verify-backup: artifacts.tgz is not a readable gzip tar archive"
  exit 1
fi
if ! grep -Fx 'artifacts/' <<< "${tar_entries}" >/dev/null; then
  ac_log ERROR "verify-backup: artifacts.tgz does not contain the artifacts directory"
  exit 1
fi

ac_log INFO "verify-backup: verified generation files, private modes, hashes, dump TOC, and artifact archive"
