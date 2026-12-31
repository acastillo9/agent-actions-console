#!/usr/bin/env bash
set -euo pipefail

# Content-free production operations monitor for Agent Actions Console.
# Checks public/local health and readiness, containers and baseline drift, disk,
# PostgreSQL/artifact storage, backup/retention/off-host state, dispatch/runner,
# publication, Jira queue/sync/lag, and auth denial anomalies. Payloads contain
# fixed check ids, counts, ages, and codes only - never issue/objective text,
# prompts, sessions, actor identities, tokens, or credentials.

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=common.sh
. "${SCRIPT_DIR}/common.sh"

ac_acquire_lock "monitor" || exit 0

REPO_DIR="$(ac_repo_dir)"
STATE="$(ac_state_dir)"
LOG_DIR="$(ac_log_dir)"
BASELINE="${AAC_BASELINE_FILE:-${STATE}/baseline.env}"
INGRESS_URL="${AAC_LOCAL_INGRESS_URL:-http://127.0.0.1:4330}"
PUBLIC_HEALTH_URL="${AAC_PUBLIC_HEALTH_URL:-https://console.acastillo.dev/healthz}"
PUBLIC_READY_URL="${AAC_PUBLIC_READY_URL:-https://console.acastillo.dev/readyz}"
CP_URL="${AAC_CONTROL_PLANE_URL:-http://127.0.0.1:4320}"

TMP="$(mktemp -d "${STATE}/monitor.XXXXXX")"
cleanup() { rm -rf -- "$TMP"; }
trap cleanup EXIT

CHECKS_JSONL="${TMP}/checks.jsonl"
: > "$CHECKS_JSONL"
FAILED_ALERTS=()
OK_CHECKS=()

add_summary() {
  local name="$1" status="$2" severity="$3" message="$4"
  jq -nc \
    --arg name "$name" \
    --arg status "$status" \
    --arg severity "$severity" \
    --arg message "$message" \
    '{name:$name,status:$status,severity:$severity,message:$message}' >> "$CHECKS_JSONL"
}

record_ok() {
  local name="$1" message="$2"
  OK_CHECKS+=("$name")
  add_summary "$name" "ok" "info" "$message"
}

record_fail() {
  local name="$1" severity="$2" message="$3"
  FAILED_ALERTS+=("${severity}|${name}|${message}")
  add_summary "$name" "failed" "$severity" "$message"
}

record_skip() {
  local name="$1" message="$2"
  add_summary "$name" "skipped" "info" "$message"
}

on_internal_error() {
  local rc=$?
  ac_log ERROR "monitor: internal failure exit=${rc}"
  "${SCRIPT_DIR}/alert.sh" send critical "monitor-internal-error" "Operations monitor failed internally (exit ${rc}); inspect user journal." >/dev/null 2>&1 || true
  exit "$rc"
}
trap on_internal_error ERR

int_ge() { [ "$1" -ge "$2" ]; }

http_json_check() {
  local name="$1" url="$2" expr="$3" body="${TMP}/${1}.json" code
  code="$(curl -sS --max-time 10 -o "$body" -w '%{http_code}' "$url" 2>/dev/null)" || code="000"
  if [ "$code" = "200" ] && jq -e "$expr" "$body" >/dev/null 2>&1; then
    record_ok "$name" "HTTP 200"
    return 0
  fi
  record_fail "$name" "critical" "Endpoint check failed with HTTP ${code}"
  return 1
}

psql_scalar() {
  local sql="$1"
  ac_docker_compose exec -T postgres psql -U aac -d aac -At -v ON_ERROR_STOP=1 -c "$sql" 2>/dev/null
}

# --- Health and readiness -----------------------------------------------------
http_json_check "health-public" "$PUBLIC_HEALTH_URL" '.ok == true and .service == "agent-actions-console-control-plane"' || true
if http_json_check "health-local-ingress" "${INGRESS_URL}/healthz" '.ok == true'; then
  cp -f "${TMP}/health-local-ingress.json" "${TMP}/rollout.json"
else
  printf '{}\n' > "${TMP}/rollout.json"
fi
http_json_check "health-control-plane" "${CP_URL}/healthz" '.ok == true' || true
http_json_check "readiness-public" "$PUBLIC_READY_URL" '.ready == true' || true
http_json_check "readiness-internal" "${INGRESS_URL}/readyz" '.ready == true' || true

JIRA_ENABLED="$(jq -r '.rollout.jiraEnabled // false' "${TMP}/rollout.json" 2>/dev/null || printf 'false')"
PUBLISHING_ENABLED="$(jq -r '.rollout.publishingEnabled // false' "${TMP}/rollout.json" 2>/dev/null || printf 'false')"

# --- Console schedule uniqueness/activity ------------------------------------
if command -v systemctl >/dev/null 2>&1; then
  backup_timers_enabled="$(systemctl --user list-unit-files --state=enabled --no-pager 2>/dev/null | { grep -E 'agent-actions-console-.*backup.*\.timer' || true; } | wc -l | tr -d '[:space:]')"
  retention_active="$(systemctl --user is-active agent-actions-console-retention.timer 2>/dev/null || true)"
  monitor_active="$(systemctl --user is-active agent-actions-console-monitor.timer 2>/dev/null || true)"
  backup_active="$(systemctl --user is-active agent-actions-console-backup.timer 2>/dev/null || true)"
  if [ "$backup_timers_enabled" = "1" ] && [ "$backup_active" = "active" ] && [ "$retention_active" = "active" ] && [ "$monitor_active" = "active" ]; then
    record_ok "console-schedules" "One backup timer enabled; backup, retention, and monitor timers active."
  else
    record_fail "console-schedules" "critical" "Console schedule state is not exactly one active backup timer plus active retention/monitor timers (backupTimers=${backup_timers_enabled}; backup=${backup_active:-unknown}; retention=${retention_active:-unknown}; monitor=${monitor_active:-unknown})."
  fi
fi

# --- Containers, restart loops, image/config drift ---------------------------
baseline_get() {
  local key="$1"
  if [ -f "$BASELINE" ]; then
    grep -E "^${key}=" "$BASELINE" 2>/dev/null | tail -n 1 | cut -d= -f2-
  fi
}

inspect_container() {
  local name="$1"
  docker inspect -f '{{.State.Status}}|{{.RestartCount}}|{{if .State.Health}}{{.State.Health.Status}}{{else}}none{{end}}' "$name" 2>/dev/null
}

check_container() {
  local name="$1" container="$2" baseline_key="$3"
  local info status restarts health baseline_restarts
  if ! info="$(inspect_container "$container")"; then
    record_fail "container-${name}" "critical" "Container ${container} is not inspectable or missing."
    return
  fi
  status="${info%%|*}"
  restarts="${info#*|}"
  restarts="${restarts%%|*}"
  health="${info#*|*|}"
  if [ "$status" != "running" ]; then
    record_fail "container-${name}" "critical" "Container ${container} status is ${status}."
  elif [ "$health" != "none" ] && [ "$health" != "healthy" ]; then
    record_fail "container-${name}" "critical" "Container ${container} health is ${health}."
  else
    record_ok "container-${name}" "Container running; restarts=${restarts}; health=${health}"
  fi
  baseline_restarts="$(baseline_get "$baseline_key" || true)"
  if ac_is_uint "${baseline_restarts:-}" && ac_is_uint "${restarts:-}"; then
    if [ "$status" = "restarting" ] || [ "$restarts" -ge $((baseline_restarts + 3)) ]; then
      record_fail "container-restart-loop" "critical" "Container ${container} restart count=${restarts}; approved baseline=${baseline_restarts}."
    elif [ "$restarts" -gt "$baseline_restarts" ]; then
      record_fail "container-restart-loop" "warning" "Container ${container} restart count increased to ${restarts}; approved baseline=${baseline_restarts}."
    else
      record_ok "container-restart-loop-${name}" "Restart count ${restarts} not above approved baseline ${baseline_restarts}."
    fi
  else
    record_fail "container-restart-loop" "warning" "Container ${container} restart baseline is missing or invalid."
  fi
}

# Ensure restart-loop is summarized once per failing container; aggregate header check is emitted below.
check_container "control-plane" "agent-actions-console-control-plane-1" "CONTROL_PLANE_RESTARTS" || true
check_container "postgres" "agent-actions-console-postgres-1" "POSTGRES_RESTARTS" || true
check_container "console-ingress" "agent-actions-console-console-ingress-1" "INGRESS_RESTARTS" || true

if [ -f "$BASELINE" ]; then
  drift_parts=()
  running_image="$(docker inspect -f '{{.Image}}' agent-actions-console-control-plane-1 2>/dev/null || true)"
  tagged_image="$(docker image inspect -f '{{.Id}}' agent-actions-console-control-plane:local 2>/dev/null || true)"
  base_image="$(baseline_get "CONTROL_PLANE_IMAGE_ID" || true)"
  if [ -n "$base_image" ] && { [ "$running_image" != "$base_image" ] || [ "$tagged_image" != "$base_image" ]; }; then
    drift_parts+=("control-plane-image")
  fi
  baseline_file_sha() { ac_sha256 "$1" 2>/dev/null || printf 'missing'; }
  compare_hash() {
    local label="$1" path="$2" key="$3"
    local expected current
    expected="$(baseline_get "$key" || true)"
    if [ ! -z "$expected" ]; then
      current="$(baseline_file_sha "$path")"
      if [ "$current" != "$expected" ]; then
        drift_parts+=("$label")
      fi
    fi
  }
  compare_hash "env" "${REPO_DIR}/.env.production" "ENV_SHA256"
  compare_hash "compose" "${REPO_DIR}/docker-compose.yml" "COMPOSE_SHA256"
  if [ -f "${REPO_DIR}/docker-compose.proxy.yml" ]; then
    compare_hash "compose-proxy" "${REPO_DIR}/docker-compose.proxy.yml" "PROXY_COMPOSE_SHA256"
  fi
  compare_hash "ingress-caddy" "${REPO_DIR}/.local/console-ingress/Caddyfile" "INGRESS_CADDY_SHA256"
  if [ "${#drift_parts[@]}" -gt 0 ]; then
    changed_list="$(printf '%s,' "${drift_parts[@]}" | sed 's/,$//')"
    record_fail "image-config-drift" "warning" "Approved baseline drift detected for: ${changed_list}."
  else
    record_ok "image-config-drift" "Running image, tagged image, env, compose, and ingress config match approved baseline."
  fi
else
  record_fail "baseline-missing" "warning" "Approved operations baseline file is missing; refresh it from the runbook."
fi

# --- Host disk, inode, PostgreSQL, artifact storage --------------------------
disk_pct="$(df -P / | awk 'NR==2 {gsub(/%/,"",$5); print $5}')"
disk_warn="${AAC_DISK_WARN_PCT:-85}"
disk_crit="${AAC_DISK_CRIT_PCT:-92}"
if ! ac_is_uint "$disk_pct"; then
  record_fail "disk-usage" "warning" "Unable to determine root filesystem usage."
elif int_ge "$disk_pct" "$disk_crit"; then
  record_fail "disk-usage" "critical" "Root filesystem usage=${disk_pct}% (critical threshold=${disk_crit}%)."
elif int_ge "$disk_pct" "$disk_warn"; then
  record_fail "disk-usage" "warning" "Root filesystem usage=${disk_pct}% (warning threshold=${disk_warn}%)."
else
  record_ok "disk-usage" "Root filesystem usage=${disk_pct}%."
fi

inode_pct="$(df -Pi / | awk 'NR==2 {gsub(/%/,"",$5); print $5}')"
inode_warn="${AAC_INODE_WARN_PCT:-85}"
if ! ac_is_uint "$inode_pct"; then
  record_fail "inode-usage" "warning" "Unable to determine root filesystem inode usage."
elif int_ge "$inode_pct" "$inode_warn"; then
  record_fail "inode-usage" "warning" "Root filesystem inode usage=${inode_pct}% (threshold=${inode_warn}%)."
else
  record_ok "inode-usage" "Root filesystem inode usage=${inode_pct}%."
fi

if docker exec agent-actions-console-postgres-1 pg_isready -U aac -d aac >/dev/null 2>&1; then
  record_ok "postgres-health" "PostgreSQL is accepting connections."
else
  record_fail "postgres-health" "critical" "PostgreSQL pg_isready failed."
fi

pg_warn_mb="${AAC_PG_DB_WARN_MB:-5120}"
if db_size_mb="$(psql_scalar "SELECT (pg_database_size('aac') / 1024 / 1024)::text;")" && ac_is_uint "$db_size_mb"; then
  if [ "$db_size_mb" -ge "$pg_warn_mb" ]; then
    record_fail "postgres-storage" "warning" "Database size=${db_size_mb} MiB (threshold=${pg_warn_mb} MiB)."
  else
    record_ok "postgres-storage" "Database size=${db_size_mb} MiB."
  fi
else
  record_fail "postgres-storage" "critical" "Unable to query database size."
fi

artifact_warn_mb="${AAC_ARTIFACT_VOLUME_WARN_MB:-5120}"
if artifact_kb="$(docker exec agent-actions-console-control-plane-1 sh -c 'du -sk /var/lib/aac/artifacts 2>/dev/null | awk "{print \$1}"' 2>/dev/null | tr -d '[:space:]')" && ac_is_uint "${artifact_kb:-}"; then
  artifact_mb=$(( artifact_kb / 1024 ))
  if [ "$artifact_mb" -ge "$artifact_warn_mb" ]; then
    record_fail "artifact-volume" "warning" "Artifact volume size=${artifact_mb} MiB (threshold=${artifact_warn_mb} MiB)."
  else
    record_ok "artifact-volume" "Artifact volume size=${artifact_mb} MiB."
  fi
else
  record_fail "artifact-volume" "warning" "Unable to measure artifact volume size."
fi

# --- Backup, off-host copy, and retention state ------------------------------
age_state_check() {
  local name="$1" file="$2" max_hours="$3" label="$4"
  local ts epoch now age_hours
  if [ ! -f "$file" ]; then
    record_fail "$name" "critical" "No successful ${label} state is recorded."
    return
  fi
  ts="$(jq -r '.timestamp // empty' "$file" 2>/dev/null || true)"
  if [ -z "$ts" ] || ! epoch="$(ac_iso_to_epoch "$ts" 2>/dev/null)"; then
    record_fail "$name" "critical" "Latest ${label} state timestamp is invalid."
    return
  fi
  now="$(date -u +%s)"
  if [ "$epoch" -gt "$now" ]; then
    record_fail "$name" "warning" "Latest ${label} timestamp is in the future."
    return
  fi
  age_hours=$(( (now - epoch) / 3600 ))
  if [ $((now - epoch)) -gt $((max_hours * 3600)) ]; then
    record_fail "$name" "critical" "Latest ${label} is ${age_hours} hours old (threshold=${max_hours} hours)."
  else
    record_ok "$name" "Latest ${label} is ${age_hours} hours old."
  fi
}

failure_state_check() {
  local name="$1" success_file="$2" failure_file="$3" label="$4"
  if [ ! -f "$failure_file" ]; then
    record_ok "$name" "No active ${label} failure state."
    return
  fi
  if [ -f "$success_file" ] && [ "$success_file" -nt "$failure_file" ]; then
    record_ok "$name" "Latest ${label} success is newer than the recorded failure."
    return
  fi
  stage="$(jq -r '.stage // "unknown"' "$failure_file" 2>/dev/null || printf 'unknown')"
  record_fail "$name" "critical" "Latest ${label} job failed at stage ${stage}."
}

backup_max_age="${AAC_BACKUP_MAX_AGE_HOURS:-26}"
retention_max_age="${AAC_RETENTION_MAX_AGE_HOURS:-26}"
age_state_check "backup-age" "${STATE}/backup-last-success.json" "$backup_max_age" "backup"
failure_state_check "backup-failure" "${STATE}/backup-last-success.json" "${STATE}/backup-last-failure.json" "backup"
age_state_check "retention-age" "${STATE}/retention-last-success.json" "$retention_max_age" "retention"
failure_state_check "retention-failure" "${STATE}/retention-last-success.json" "${STATE}/retention-last-failure.json" "retention"

backup_root="${AAC_BACKUP_ROOT:-${REPO_DIR}/backups/agent-actions-console}"
if [ -f "${STATE}/backup-last-success.json" ]; then
  gen="$(jq -r '.generation // empty' "${STATE}/backup-last-success.json" 2>/dev/null || true)"
  if [ -n "$gen" ] && [ -d "${backup_root}/${gen}" ] && \
     [ -f "${backup_root}/${gen}/database.dump" ] && [ -f "${backup_root}/${gen}/artifacts.tgz" ] && [ -f "${backup_root}/${gen}/manifest.txt" ] && \
     [ "$(ac_file_mode "${backup_root}/${gen}")" = "700" ] && \
     [ "$(ac_file_mode "${backup_root}/${gen}/database.dump")" = "600" ] && \
     [ "$(ac_file_mode "${backup_root}/${gen}/artifacts.tgz")" = "600" ] && \
     [ "$(ac_file_mode "${backup_root}/${gen}/manifest.txt")" = "600" ]; then
    record_ok "backup-integrity" "Latest backup generation files and private modes are present."
  else
    record_fail "backup-integrity" "critical" "Latest backup generation is missing required files or private modes."
  fi
else
  record_fail "backup-integrity" "critical" "No backup generation state available to verify."
fi

if [ "${AAC_OFFHOST_ENABLED:-false}" = "true" ]; then
  age_state_check "offhost-age" "${STATE}/offhost-last-success.json" "$backup_max_age" "off-host copy"
  failure_state_check "offhost-failure" "${STATE}/offhost-last-success.json" "${STATE}/offhost-last-failure.json" "off-host copy"
else
  record_skip "offhost-copy" "Off-host copy is disabled (documented local-only interim); exit criterion remains BLOCKED."
fi

# --- Dispatch, runner, publication -------------------------------------------
dispatch_window="${AAC_DISPATCH_FAILURE_WINDOW_MINUTES:-60}"
dispatch_threshold="${AAC_DISPATCH_FAILURE_WARN_COUNT:-3}"
runner_threshold="${AAC_RUNNER_OFFLINE_WARN_COUNT:-1}"
pub_window="${AAC_DISPATCH_FAILURE_WINDOW_MINUTES:-60}"
pub_failure_threshold="${AAC_PUBLICATION_FAILURE_WARN_COUNT:-1}"
pub_stuck_minutes="${AAC_PUBLICATION_STUCK_MINUTES:-30}"

if dispatch_count="$(psql_scalar "SELECT COUNT(*)::text FROM runs WHERE ended_at >= now() - interval '${dispatch_window} minutes' AND (dispatch_state = 'failed' OR result->>'reason' IN ('dispatch_timeout','dispatch_failed'));")" && ac_is_uint "$dispatch_count"; then
  if [ "$dispatch_count" -ge "$dispatch_threshold" ]; then
    record_fail "dispatch-failures" "warning" "Dispatch failures/timeouts=${dispatch_count} in last ${dispatch_window} minutes (threshold=${dispatch_threshold})."
  else
    record_ok "dispatch-failures" "Dispatch failures/timeouts=${dispatch_count} in last ${dispatch_window} minutes."
  fi
else
  record_fail "dispatch-failures" "warning" "Unable to query dispatch failure metrics."
fi

if runner_counts="$(psql_scalar "SELECT (SELECT COUNT(*) FROM runs WHERE ended_at >= now() - interval '${dispatch_window} minutes' AND result->>'reason' = 'runner_unreachable')::text || '|' || (SELECT COUNT(*) FROM runs WHERE ended_at IS NULL AND status = 'disconnected')::text;")"; then
  runner_unreachable="${runner_counts%%|*}"
  runner_active_disconnected="${runner_counts#*|}"
  if ac_is_uint "$runner_unreachable" && ac_is_uint "$runner_active_disconnected"; then
    runner_total=$(( runner_unreachable + runner_active_disconnected ))
    if [ "$runner_total" -ge "$runner_threshold" ]; then
      record_fail "runner-offline" "warning" "Runner unreachable=${runner_unreachable} in last ${dispatch_window} minutes; currently disconnected=${runner_active_disconnected} (threshold=${runner_threshold})."
    else
      record_ok "runner-offline" "Runner unreachable=${runner_unreachable}; currently disconnected=${runner_active_disconnected}."
    fi
  else
    record_fail "runner-offline" "warning" "Unable to parse runner offline metrics."
  fi
else
  record_fail "runner-offline" "warning" "Unable to query runner offline metrics."
fi

if pub_failed="$(psql_scalar "SELECT COUNT(*)::text FROM publication_requests WHERE status = 'failed' AND updated_at >= now() - interval '${pub_window} minutes';")" && ac_is_uint "$pub_failed"; then
  if [ "$pub_failed" -ge "$pub_failure_threshold" ]; then
    record_fail "publication-failure" "warning" "Publication failures=${pub_failed} in last ${pub_window} minutes (threshold=${pub_failure_threshold})."
  else
    record_ok "publication-failure" "Publication failures=${pub_failed} in last ${pub_window} minutes."
  fi
else
  record_fail "publication-failure" "warning" "Unable to query publication failure metrics."
fi

if pub_stuck="$(psql_scalar "SELECT COUNT(*)::text FROM publication_requests WHERE status IN ('uploading','publishing','pushed','pr_created') AND updated_at < now() - interval '${pub_stuck_minutes} minutes';")" && ac_is_uint "$pub_stuck"; then
  if [ "$pub_stuck" -gt 0 ]; then
    record_fail "publication-stuck" "critical" "Publication requests=${pub_stuck} stuck in active leased states older than ${pub_stuck_minutes} minutes."
  else
    record_ok "publication-stuck" "No publication requests stuck in active leased states."
  fi
else
  record_fail "publication-stuck" "warning" "Unable to query stuck publication metrics."
fi

# --- Jira queue, sync retries/dead letters, verified PR to In Review lag ------
if [ "$JIRA_ENABLED" = "true" ]; then
  jira_queue_age_warn="${AAC_JIRA_QUEUE_AGE_WARN_MINUTES:-60}"
  if jira_queue="$(psql_scalar "SELECT COUNT(*)::text || '|' || COALESCE(ROUND(EXTRACT(EPOCH FROM (now() - MIN(created_at))) / 60)::bigint, 0)::text FROM work_items WHERE active AND state IN ('queued','dispatching');")"; then
    jira_q_count="${jira_queue%%|*}"
    jira_q_age="${jira_queue#*|}"
    if ac_is_uint "$jira_q_count" && ac_is_uint "$jira_q_age"; then
      if [ "$jira_q_count" -gt 0 ] && [ "$jira_q_age" -gt "$jira_queue_age_warn" ]; then
        record_fail "jira-queue-age" "warning" "Queued Jira work items=${jira_q_count}; oldest=${jira_q_age} minutes (threshold=${jira_queue_age_warn})."
      else
        record_ok "jira-queue-age" "Queued Jira work items=${jira_q_count}; oldest=${jira_q_age} minutes."
      fi
    else
      record_fail "jira-queue-age" "warning" "Unable to parse Jira queue metrics."
    fi
  else
    record_fail "jira-queue-age" "warning" "Unable to query Jira queue metrics."
  fi

  jira_retry_warn="${AAC_JIRA_RETRY_WARN_COUNT:-5}"
  jira_dead_warn="${AAC_JIRA_DEAD_LETTER_WARN_COUNT:-1}"
  if jira_outbox="$(psql_scalar "SELECT COUNT(*) FILTER (WHERE state IN ('pending','processing'))::text || '|' || COUNT(*) FILTER (WHERE state IN ('pending','processing') AND attempts >= 2)::text || '|' || COUNT(*) FILTER (WHERE state = 'dead_letter')::text || '|' || COALESCE(ROUND(MAX(EXTRACT(EPOCH FROM (now() - created_at))) FILTER (WHERE state IN ('pending','processing')) / 60)::bigint, 0)::text FROM jira_outbox_operations;")"; then
    IFS='|' read -r outbox_pending outbox_retries outbox_dead outbox_age <<< "$jira_outbox"
    if ac_is_uint "${outbox_pending:-}" && ac_is_uint "${outbox_retries:-}" && ac_is_uint "${outbox_dead:-}" && ac_is_uint "${outbox_age:-}"; then
      if [ "$outbox_dead" -ge "$jira_dead_warn" ]; then
        record_fail "jira-dead-letter" "critical" "Dead-letter Jira sync operations=${outbox_dead} (threshold=${jira_dead_warn})."
      else
        record_ok "jira-dead-letter" "Dead-letter Jira sync operations=${outbox_dead}."
      fi
      if [ "$outbox_retries" -ge "$jira_retry_warn" ]; then
        record_fail "jira-sync-retries" "warning" "Retried pending Jira sync operations=${outbox_retries} (threshold=${jira_retry_warn}); pending=${outbox_pending}."
      else
        record_ok "jira-sync-retries" "Retried pending Jira sync operations=${outbox_retries}; pending=${outbox_pending}."
      fi
      if [ "$outbox_pending" -gt 0 ] && [ "$outbox_age" -gt "$jira_queue_age_warn" ]; then
        record_fail "jira-sync-age" "warning" "Pending Jira sync operations=${outbox_pending}; oldest=${outbox_age} minutes (threshold=${jira_queue_age_warn})."
      else
        record_ok "jira-sync-age" "Pending Jira sync operations=${outbox_pending}; oldest=${outbox_age} minutes."
      fi
    else
      record_fail "jira-dead-letter" "warning" "Unable to parse Jira outbox metrics."
      record_fail "jira-sync-retries" "warning" "Unable to parse Jira outbox metrics."
      record_fail "jira-sync-age" "warning" "Unable to parse Jira outbox metrics."
    fi
  else
    record_fail "jira-dead-letter" "warning" "Unable to query Jira outbox metrics."
    record_fail "jira-sync-retries" "warning" "Unable to query Jira outbox metrics."
    record_fail "jira-sync-age" "warning" "Unable to query Jira outbox metrics."
  fi

  jira_lag_warn="${AAC_JIRA_IN_REVIEW_LAG_WARN_MINUTES:-30}"
  if jira_lag="$(psql_scalar "SELECT COUNT(*)::text || '|' || COALESCE(ROUND(MAX(EXTRACT(EPOCH FROM (now() - pr.verified_at)) / 60))::bigint, 0)::text FROM work_items w JOIN jira_work_item_sync_states s ON s.work_item_id = w.id JOIN publication_receipts pr ON pr.run_id = w.run_id WHERE w.active AND s.desired_state = 'in_review' AND (s.applied_state IS DISTINCT FROM 'in_review' OR s.applied_version IS NULL OR s.applied_version < s.desired_version);")"; then
    lag_count="${jira_lag%%|*}"
    lag_minutes="${jira_lag#*|}"
    if ac_is_uint "$lag_count" && ac_is_uint "$lag_minutes"; then
      if [ "$lag_count" -gt 0 ] && [ "$lag_minutes" -gt "$jira_lag_warn" ]; then
        record_fail "jira-in-review-lag" "warning" "Verified PRs awaiting Jira In Review=${lag_count}; oldest=${lag_minutes} minutes (threshold=${jira_lag_warn})."
      else
        record_ok "jira-in-review-lag" "Verified PRs awaiting Jira In Review=${lag_count}; oldest=${lag_minutes} minutes."
      fi
    else
      record_fail "jira-in-review-lag" "warning" "Unable to parse Jira In Review lag metrics."
    fi
  else
    record_fail "jira-in-review-lag" "warning" "Unable to query Jira In Review lag metrics."
  fi
else
  record_skip "jira-queue-age" "Jira intake/sync is disabled in rollout state."
  record_skip "jira-dead-letter" "Jira intake/sync is disabled in rollout state."
  record_skip "jira-sync-retries" "Jira intake/sync is disabled in rollout state."
  record_skip "jira-sync-age" "Jira intake/sync is disabled in rollout state."
  record_skip "jira-in-review-lag" "Jira intake/sync is disabled in rollout state."
fi

if [ "$PUBLISHING_ENABLED" != "true" ]; then
  record_skip "publication-rollout" "Hosted publishing is disabled in rollout state."
fi

# --- Auth/authorization denial anomalies -------------------------------------
auth_window="${AAC_AUTH_DENIAL_WINDOW_MINUTES:-15}"
auth_threshold="${AAC_AUTH_DENIAL_WARN_COUNT:-20}"
if auth_denials="$(psql_scalar "SELECT COUNT(*)::text FROM audit_log WHERE occurred_at >= now() - interval '${auth_window} minutes' AND action IN ('authorization','auth_login') AND result IN ('denied','failure');")" && ac_is_uint "$auth_denials"; then
  if [ "$auth_denials" -ge "$auth_threshold" ]; then
    record_fail "auth-denial-anomaly" "warning" "Authentication/authorization denials=${auth_denials} in last ${auth_window} minutes (threshold=${auth_threshold})."
  else
    record_ok "auth-denial-anomaly" "Authentication/authorization denials=${auth_denials} in last ${auth_window} minutes."
  fi
else
  record_fail "auth-denial-anomaly" "warning" "Unable to query auth denial metrics."
fi

# --- Deliver alerts/recoveries and write content-free state ------------------
if [ "${#FAILED_ALERTS[@]}" -gt 0 ]; then
  for entry in "${FAILED_ALERTS[@]}"; do
    severity="${entry%%|*}"
    rest="${entry#*|}"
    check="${rest%%|*}"
    message="${rest#*|}"
    "${SCRIPT_DIR}/alert.sh" send "$severity" "$check" "$message" >/dev/null 2>&1 || true
  done
fi
RECOVERY_CHECKS=()
if [ "${#OK_CHECKS[@]}" -gt 0 ]; then
  RECOVERY_CHECKS+=("${OK_CHECKS[@]}")
fi
RECOVERY_CHECKS+=("monitor-internal-error")
if [ "${#FAILED_ALERTS[@]}" -eq 0 ]; then
  RECOVERY_CHECKS+=("systemd-failure")
fi
for check in "${RECOVERY_CHECKS[@]}"; do
  "${SCRIPT_DIR}/alert.sh" recovery "$check" "Check recovered." >/dev/null 2>&1 || true
done

failed_count="${#FAILED_ALERTS[@]}"
ok_bool="true"
if [ "$failed_count" -gt 0 ]; then ok_bool="false"; fi
offhost_backend="none"
if [ "${AAC_OFFHOST_ENABLED:-false}" = "true" ]; then
  offhost_backend="${AAC_OFFHOST_BACKEND:-ssh}"
fi
checks_json="$(jq -s '.' "$CHECKS_JSONL")"
ac_write_private_json "${STATE}/monitor-last-run.json" "$(jq -n \
  --arg timestamp "$(ac_timestamp)" \
  --argjson ok "$ok_bool" \
  --argjson failedCount "$failed_count" \
  --arg offhostEnabled "${AAC_OFFHOST_ENABLED:-false}" \
  --arg offhostBackend "$offhost_backend" \
  --arg alertEnabled "${AAC_ALERT_ENABLED:-false}" \
  --arg jiraEnabled "$JIRA_ENABLED" \
  --arg publishingEnabled "$PUBLISHING_ENABLED" \
  --argjson checks "$checks_json" \
  '{timestamp:$timestamp,ok:$ok,failedCount:$failedCount,offhostEnabled:$offhostEnabled,offhostBackend:$offhostBackend,alertEnabled:$alertEnabled,jiraEnabled:$jiraEnabled,publishingEnabled:$publishingEnabled,checks:$checks}')"

ac_log INFO "monitor: completed failedCount=${failed_count} checks=${#OK_CHECKS[@]}"
trap - EXIT
cleanup
