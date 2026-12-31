#!/usr/bin/env bash
set -euo pipefail

# Single scheduled paired backup job:
# 1) create+verify one PostgreSQL/artifact generation
# 2) copy it off-host when enabled (or record the approved local-only interim)
# 3) prune only timestamped console generations older than retention
# 4) write content-free success/failure state and alert on failure

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=common.sh
. "${SCRIPT_DIR}/common.sh"

ac_acquire_lock "backup" || exit 0

REPO_DIR="$(ac_repo_dir)"
STATE="$(ac_state_dir)"
BACKUP_ROOT="${AAC_BACKUP_ROOT:-${REPO_DIR}/backups/agent-actions-console}"
KEEP_DAYS="${AAC_BACKUP_LOCAL_KEEP_DAYS:-30}"
TIMEOUT_SECONDS="${AAC_BACKUP_TIMEOUT_SECONDS:-1200}"
START_EPOCH="$(date -u +%s)"
STAGE="start"
GEN_DIR=""
GENERATION=""

on_error() {
  local rc=$?
  local end_epoch duration
  end_epoch="$(date -u +%s)"
  duration="$(( end_epoch - START_EPOCH ))"
  ac_write_private_json "${STATE}/backup-last-failure.json" "$(jq -n \
    --arg timestamp "$(ac_timestamp)" \
    --arg stage "$STAGE" \
    --argjson exitCode "$rc" \
    --argjson durationSeconds "$duration" \
    '{timestamp:$timestamp,stage:$stage,exitCode:$exitCode,durationSeconds:$durationSeconds,status:"failed"}')" || true
  ac_log ERROR "scheduled-backup: failed stage=${STAGE} exitCode=${rc} durationSeconds=${duration}"
  "${SCRIPT_DIR}/alert.sh" send critical "backup-failed" "Daily backup failed at stage ${STAGE} (exit ${rc}); inspect user journal." >/dev/null 2>&1 || true
  exit "$rc"
}
trap on_error ERR

if ! ac_is_uint "$KEEP_DAYS" || [ "$KEEP_DAYS" -lt 1 ] || [ "$KEEP_DAYS" -gt 3650 ]; then
  STAGE="config"; ac_log ERROR "scheduled-backup: invalid local retention days"; exit 1
fi
if ! ac_is_uint "$TIMEOUT_SECONDS" || [ "$TIMEOUT_SECONDS" -lt 60 ] || [ "$TIMEOUT_SECONDS" -gt 7200 ]; then
  STAGE="config"; ac_log ERROR "scheduled-backup: invalid timeout"; exit 1
fi

ac_ensure_dir "$BACKUP_ROOT"
GENERATION="$(date -u +%Y%m%dT%H%M%SZ)"
GEN_DIR="${BACKUP_ROOT}/${GENERATION}"
if [ -e "$GEN_DIR" ]; then
  STAGE="precheck"; ac_log ERROR "scheduled-backup: generation directory already exists"; exit 1
fi

ac_log INFO "scheduled-backup: starting generation=${GENERATION}"

STAGE="backup"
if ! timeout --kill-after=30s "${TIMEOUT_SECONDS}" "${SCRIPT_DIR}/backup.sh" "$GEN_DIR" >>"$(ac_log_dir)/backup.log" 2>&1; then
  exit 1
fi

STAGE="verify"
if ! timeout --kill-after=30s 300 "${SCRIPT_DIR}/verify-backup.sh" "$GEN_DIR" >>"$(ac_log_dir)/backup.log" 2>&1; then
  exit 1
fi

STAGE="offhost"
OFFHOST_STATUS="disabled"
if [ "${AAC_OFFHOST_ENABLED:-false}" = "true" ]; then
  if ! timeout --kill-after=30s 900 "${SCRIPT_DIR}/offhost-copy.sh" "$GEN_DIR" >>"$(ac_log_dir)/backup.log" 2>&1; then
    OFFHOST_STATUS="failed"
    exit 1
  fi
  OFFHOST_STATUS="ok"
else
  if ! timeout --kill-after=30s 60 "${SCRIPT_DIR}/offhost-copy.sh" "$GEN_DIR" >>"$(ac_log_dir)/backup.log" 2>&1; then
    exit 1
  fi
fi

STAGE="prune"
now_epoch="$(date -u +%s)"
pruned=0
shopt -s nullglob
for candidate in "${BACKUP_ROOT}"/*; do
  [ -d "$candidate" ] || continue
  name="$(basename "$candidate")"
  if ! [[ "$name" =~ ^[0-9]{8}T[0-9]{6}Z$ ]]; then
    continue
  fi
  if [ "$name" = "$GENERATION" ]; then
    continue
  fi
  mtime="$(stat -c '%Y' "$candidate" 2>/dev/null || printf '0')"
  if ac_is_uint "$mtime" && [ $((now_epoch - mtime)) -gt $((KEEP_DAYS * 86400)) ]; then
    rm -rf -- "$candidate"
    pruned=$((pruned + 1))
  fi
done
shopt -u nullglob

STAGE="state"
duration="$(( $(date -u +%s) - START_EPOCH ))"
db_bytes="$(stat -c '%s' "${GEN_DIR}/database.dump")"
art_bytes="$(stat -c '%s' "${GEN_DIR}/artifacts.tgz")"
db_sha="$(ac_sha256 "${GEN_DIR}/database.dump")"
art_sha="$(ac_sha256 "${GEN_DIR}/artifacts.tgz")"
ac_write_private_json "${STATE}/backup-last-success.json" "$(jq -n \
  --arg timestamp "$(ac_timestamp)" \
  --arg generatedAt "$(ac_timestamp)" \
  --arg generation "$GENERATION" \
  --argjson databaseBytes "$db_bytes" \
  --argjson artifactsBytes "$art_bytes" \
  --arg databaseSha256 "$db_sha" \
  --arg artifactsSha256 "$art_sha" \
  --arg offhost "$OFFHOST_STATUS" \
  --argjson prunedLocal "$pruned" \
  --argjson durationSeconds "$duration" \
  '{timestamp:$timestamp,generation:$generation,databaseBytes:$databaseBytes,artifactsBytes:$artifactsBytes,databaseSha256:$databaseSha256,artifactsSha256:$artifactsSha256,offhost:$offhost,prunedLocal:$prunedLocal,durationSeconds:$durationSeconds,status:"ok"}')"
rm -f "${STATE}/backup-last-failure.json" 2>/dev/null || true
trap - ERR
"${SCRIPT_DIR}/alert.sh" recovery "backup-failed" "Daily backup succeeded (generation=${GENERATION}; offhost=${OFFHOST_STATUS})." >/dev/null 2>&1 || true
ac_log INFO "scheduled-backup: succeeded generation=${GENERATION} offhost=${OFFHOST_STATUS} prunedLocal=${pruned} durationSeconds=${duration}"
