#!/usr/bin/env bash
set -euo pipefail

# Single scheduled retention job. Runs the compiled control-plane CLI in the
# production container with bounded timeout, validates JSON/cutoffs/active
# preservation/audit trigger, writes content-free state, and alerts on failure.

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=common.sh
. "${SCRIPT_DIR}/common.sh"

ac_acquire_lock "retention" || exit 0

STATE="$(ac_state_dir)"
LOG_DIR="$(ac_log_dir)"
TIMEOUT_SECONDS="${AAC_RETENTION_TIMEOUT_SECONDS:-900}"
EXPECTED_RUN_DAYS="${AAC_RUN_RETENTION_EXPECTED:-30}"
EXPECTED_AUDIT_DAYS="${AAC_AUDIT_RETENTION_EXPECTED:-365}"
EXPECTED_WORK_ITEM_DAYS="${AAC_WORK_ITEM_RETENTION_EXPECTED:-365}"
START_EPOCH="$(date -u +%s)"
STAGE="start"

on_error() {
  local rc=$?
  local end_epoch duration
  end_epoch="$(date -u +%s)"
  duration="$(( end_epoch - START_EPOCH ))"
  ac_write_private_json "${STATE}/retention-last-failure.json" "$(jq -n \
    --arg timestamp "$(ac_timestamp)" \
    --arg stage "$STAGE" \
    --argjson exitCode "$rc" \
    --argjson durationSeconds "$duration" \
    '{timestamp:$timestamp,stage:$stage,exitCode:$exitCode,durationSeconds:$durationSeconds,status:"failed"}')" || true
  ac_log ERROR "scheduled-retention: failed stage=${STAGE} exitCode=${rc} durationSeconds=${duration}"
  "${SCRIPT_DIR}/alert.sh" send critical "retention-failed" "Daily retention cleanup failed at stage ${STAGE} (exit ${rc}); inspect user journal." >/dev/null 2>&1 || true
  exit "$rc"
}
trap on_error ERR

for value in "$EXPECTED_RUN_DAYS" "$EXPECTED_AUDIT_DAYS" "$EXPECTED_WORK_ITEM_DAYS" "$TIMEOUT_SECONDS"; do
  if ! ac_is_uint "$value"; then
    STAGE="config"; ac_log ERROR "scheduled-retention: invalid numeric configuration"; exit 1
  fi
done

psql_num() {
  local sql="$1"
  local value
  value="$(ac_docker_compose exec -T postgres psql -U aac -d aac -At -v ON_ERROR_STOP=1 -c "$sql")"
  if ! ac_is_uint "$value"; then
    ac_log ERROR "scheduled-retention: expected numeric database result"
    return 1
  fi
  printf '%s\n' "$value"
}

STAGE="precheck"
active_runs_before="$(psql_num "SELECT COUNT(*)::text FROM runs WHERE ended_at IS NULL;")"
active_work_before="$(psql_num "SELECT COUNT(*)::text FROM work_items WHERE active;")"
audit_max_before="$(psql_num "SELECT COALESCE(MAX(id),0)::text FROM audit_log;")"
audit_count="$(psql_num "SELECT COUNT(*)::text FROM audit_log;")"
trigger_enabled="$(ac_docker_compose exec -T postgres psql -U aac -d aac -At -v ON_ERROR_STOP=1 -c "SELECT tgenabled FROM pg_trigger WHERE tgname='audit_log_append_only_trigger' AND tgrelid='audit_log'::regclass;")"
if [ "$trigger_enabled" != "O" ]; then
  ac_log ERROR "scheduled-retention: audit append-only trigger missing or not enabled"
  exit 1
fi

STAGE="cleanup"
out_file="$(mktemp "${STATE}/retention-output.XXXXXX")"
err_file="$(mktemp "${STATE}/retention-error.XXXXXX")"
cleanup_tmp() { rm -f -- "$out_file" "$err_file"; }
trap cleanup_tmp EXIT
set +e
timeout --kill-after=30s "${TIMEOUT_SECONDS}" \
  bash -c 'source "$1"; shift; ac_docker_compose "$@"' _ "${SCRIPT_DIR}/common.sh" \
  exec -T control-plane node apps/control-plane/dist/cli.js --retention-cleanup \
  > "$out_file" 2> "$err_file"
cleanup_rc=$?
set -e
if [ "$cleanup_rc" -ne 0 ]; then
  STAGE="cleanup"
  ac_log ERROR "scheduled-retention: cleanup CLI exited nonzero exitCode=${cleanup_rc}"
  exit 1
fi

STAGE="validate-json"
json_line="$(tail -n 1 "$out_file")"
if ! printf '%s' "$json_line" | jq -e '
  type == "object" and
  ([.deletedRuns,.deletedCheckpoints,.deletedArtifactFiles,.deletedAuditRecords,.deletedWorkItems,
    .deletedJiraReceipts,.deletedJiraSyncStates,.deletedJiraOutboxOperations,
    .clearedJiraOutboxPayloads,.deletedDispatchRequests,.prunedSessions,.prunedOidcReplays]
   | all(type == "number" and . >= 0 and . == floor)) and
  (.runCutoff | type == "string") and
  (.auditCutoff | type == "string") and
  (.workItemCutoff | type == "string")
' >/dev/null 2>&1; then
  ac_log ERROR "scheduled-retention: CLI output was not the expected count JSON"
  exit 1
fi

STAGE="validate-cutoffs"
run_cutoff="$(printf '%s' "$json_line" | jq -r '.runCutoff')"
audit_cutoff="$(printf '%s' "$json_line" | jq -r '.auditCutoff')"
work_cutoff="$(printf '%s' "$json_line" | jq -r '.workItemCutoff')"
now_epoch="$(date -u +%s)"
check_cutoff_days() {
  local label="$1" iso="$2" expected="$3"
  local cutoff_epoch diff
  if ! cutoff_epoch="$(ac_iso_to_epoch "$iso" 2>/dev/null)"; then
    ac_log ERROR "scheduled-retention: invalid ${label} cutoff timestamp"
    return 1
  fi
  diff="$((now_epoch - cutoff_epoch))"
  # Allow a one-hour skew between cleanup execution and verification.
  if [ "$diff" -lt $((expected * 86400 - 3600)) ] || [ "$diff" -gt $((expected * 86400 + 3600)) ]; then
    ac_log ERROR "scheduled-retention: ${label} cutoff does not match expected retention days"
    return 1
  fi
}
check_cutoff_days run "$run_cutoff" "$EXPECTED_RUN_DAYS"
check_cutoff_days audit "$audit_cutoff" "$EXPECTED_AUDIT_DAYS"
check_cutoff_days work_item "$work_cutoff" "$EXPECTED_WORK_ITEM_DAYS"

STAGE="validate-audit"
active_runs_after="$(psql_num "SELECT COUNT(*)::text FROM runs WHERE ended_at IS NULL;")"
active_work_after="$(psql_num "SELECT COUNT(*)::text FROM work_items WHERE active;")"
if [ "$active_runs_after" -ne "$active_runs_before" ] || [ "$active_work_after" -ne "$active_work_before" ]; then
  ac_log ERROR "scheduled-retention: active run/work-item counts changed during cleanup"
  exit 1
fi
audit_row="$(ac_docker_compose exec -T postgres psql -U aac -d aac -At -v ON_ERROR_STOP=1 -c "SELECT id::text || '|' || result || '|' || action FROM audit_log WHERE id > ${audit_max_before} AND action = 'retention_cleanup' ORDER BY id DESC LIMIT 1;")"
if ! printf '%s' "$audit_row" | grep -Eq '^[0-9]+\|success\|retention_cleanup$'; then
  ac_log ERROR "scheduled-retention: no successful retention_cleanup audit row was recorded"
  exit 1
fi
audit_row_id="${audit_row%%|*}"

append_only_verified="false"
if [ "$audit_count" -gt 0 ]; then
  set +e
  trap - ERR
  update_err="$(ac_docker_compose exec -T postgres psql -U aac -d aac -v ON_ERROR_STOP=1 -c "BEGIN; UPDATE audit_log SET action = action WHERE id = (SELECT MIN(id) FROM audit_log); ROLLBACK;" 2>&1 >/dev/null)"
  update_rc=$?
  trap on_error ERR
  set -e
  if [ "$update_rc" -eq 0 ] || ! printf '%s' "$update_err" | grep -q 'audit_log is append-only'; then
    ac_log ERROR "scheduled-retention: append-only audit enforcement check failed"
    exit 1
  fi
  append_only_verified="true"
fi

STAGE="state"
duration="$(( $(date -u +%s) - START_EPOCH ))"
deleted_runs="$(printf '%s' "$json_line" | jq -r '.deletedRuns')"
deleted_audit="$(printf '%s' "$json_line" | jq -r '.deletedAuditRecords')"
deleted_work="$(printf '%s' "$json_line" | jq -r '.deletedWorkItems')"
ac_write_private_json "${STATE}/retention-last-success.json" "$(jq -n \
  --arg timestamp "$(ac_timestamp)" \
  --argjson durationSeconds "$duration" \
  --argjson deletedRuns "$deleted_runs" \
  --argjson deletedAuditRecords "$deleted_audit" \
  --argjson deletedWorkItems "$deleted_work" \
  --argjson activeRunsPreserved "$active_runs_before" \
  --argjson activeWorkItemsPreserved "$active_work_before" \
  --argjson appendOnlyVerified "$append_only_verified" \
  --argjson auditRowId "$audit_row_id" \
  --argjson runRetentionDays "$EXPECTED_RUN_DAYS" \
  --argjson auditRetentionDays "$EXPECTED_AUDIT_DAYS" \
  --argjson workItemRetentionDays "$EXPECTED_WORK_ITEM_DAYS" \
  '{timestamp:$timestamp,durationSeconds:$durationSeconds,deletedRuns:$deletedRuns,deletedAuditRecords:$deletedAuditRecords,deletedWorkItems:$deletedWorkItems,activeRunsPreserved:$activeRunsPreserved,activeWorkItemsPreserved:$activeWorkItemsPreserved,appendOnlyVerified:$appendOnlyVerified,auditRowId:$auditRowId,runRetentionDays:$runRetentionDays,auditRetentionDays:$auditRetentionDays,workItemRetentionDays:$workItemRetentionDays,status:"ok"}')"
rm -f "${STATE}/retention-last-failure.json" 2>/dev/null || true
rm -f -- "$out_file" "$err_file"
trap - EXIT
trap - ERR
"${SCRIPT_DIR}/alert.sh" recovery "retention-failed" "Daily retention cleanup succeeded." >/dev/null 2>&1 || true
ac_log INFO "scheduled-retention: succeeded deletedRuns=${deleted_runs} deletedAuditRecords=${deleted_audit} deletedWorkItems=${deleted_work} activeRunsPreserved=${active_runs_before} activeWorkItemsPreserved=${active_work_before} appendOnlyVerified=${append_only_verified} durationSeconds=${duration}"
