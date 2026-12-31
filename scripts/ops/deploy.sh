#!/usr/bin/env bash
set -euo pipefail

# Automated single-node deployment and rollback for Agent Actions Console.
# Follows docs/operations.md invariants:
# - Never runs an unqualified `docker compose up` (never starts base Caddy on 80/443).
# - Touches only the `control-plane` service (preserves postgres, console-ingress,
#   and all unrelated host applications).
# - Takes a verified paired backup before updating, pulls a SHA-pinned GHCR image
#   with OCI revision verification (or falls back to a local multi-stage build)
#   while the live container keeps serving, drains active publication leases, swaps
#   only `control-plane`, verifies Docker health + loopback/public health/readiness
#   + auth denial, automatically rolls back on failure, refreshes the Phase-5
#   approved baseline, and prunes older rollback tags, stale registry tags,
#   dangling images, and excess BuildKit cache.
#
# Usage:
#   scripts/ops/deploy.sh deploy <40-char-lowercase-hex-sha> [--skip-backup]
#   scripts/ops/deploy.sh rollback <rollback-tag>

export PATH="/usr/local/bin:/usr/bin:/bin:${PATH:-}"
export XDG_RUNTIME_DIR="${XDG_RUNTIME_DIR:-/run/user/$(id -u)}"
if [ -z "${DBUS_SESSION_BUS_ADDRESS:-}" ] && [ -S "${XDG_RUNTIME_DIR}/bus" ]; then
  export DBUS_SESSION_BUS_ADDRESS="unix:path=${XDG_RUNTIME_DIR}/bus"
fi

REPO_DIR="${AAC_REPO_DIR:-$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)}"
# shellcheck source=common.sh
. "${REPO_DIR}/scripts/ops/common.sh"

usage() {
  printf '%s\n' "Usage: deploy.sh deploy <40-hex-sha> [--skip-backup] | rollback <rollback-tag>" >&2
  exit 2
}

# Load literal KEY=VALUE settings from host-side ops.env without shell evaluation.
load_ops_env() {
  local ops_env="${AAC_OPS_ENV:-/home/acastillo/.config/agent-actions-console/ops.env}"
  if [ ! -f "${ops_env}" ]; then
    return 0
  fi
  if [ "$(ac_file_mode "${ops_env}")" != "600" ]; then
    ac_log WARN "deploy: ignoring ops.env because mode is not 600"
    return 0
  fi
  local line key val
  while IFS= read -r line || [ -n "$line" ]; do
    case "$line" in
      ''|'#'*) continue ;;
    esac
    if [[ "$line" =~ ^(AAC_[A-Z0-9_]+)=(.*)$ ]]; then
      key="${BASH_REMATCH[1]}"
      val="${BASH_REMATCH[2]}"
      if [ -z "${!key+x}" ]; then
        export "${key}=${val}"
      fi
    fi
  done < "${ops_env}"
}

load_ops_env

IMAGE_REPO="agent-actions-console-control-plane"
LOCAL_IMAGE="${IMAGE_REPO}:local"
CONTAINER_NAME="agent-actions-console-control-plane-1"
IMAGE_SOURCE="${AAC_DEPLOY_IMAGE_SOURCE:-auto}"
GHCR_IMAGE="${AAC_GHCR_IMAGE:-ghcr.io/acastillo9/agent-actions-console-control-plane}"
CP_URL="${AAC_CONTROL_PLANE_URL:-http://127.0.0.1:4320}"
INGRESS_URL="${AAC_LOCAL_INGRESS_URL:-http://127.0.0.1:4330}"
PUBLIC_HEALTH_URL="${AAC_PUBLIC_HEALTH_URL:-https://console.acastillo.dev/healthz}"
PUBLIC_READY_URL="${AAC_PUBLIC_READY_URL:-https://console.acastillo.dev/readyz}"
VERIFY_TIMEOUT_SECONDS="${AAC_DEPLOY_VERIFY_TIMEOUT_SECONDS:-60}"
DRAIN_TIMEOUT_SECONDS="${AAC_DEPLOY_DRAIN_TIMEOUT_SECONDS:-90}"
KEEP_ROLLBACK_TAGS="${AAC_DEPLOY_KEEP_ROLLBACK_TAGS:-5}"
BUILDER_CACHE_KEEP_STORAGE="${AAC_DEPLOY_BUILDER_CACHE_KEEP_STORAGE:-2GB}"

send_deploy_alert() {
  local severity="$1" check="$2" message="$3"
  "${REPO_DIR}/scripts/ops/alert.sh" send "$severity" "$check" "$message" >/dev/null 2>&1 || true
}

require_host_prereqs() {
  local env_file="${REPO_DIR}/.env.production"
  local proxy_compose="${REPO_DIR}/docker-compose.proxy.yml"
  for cmd in docker git curl jq; do
    if ! command -v "$cmd" >/dev/null 2>&1; then
      ac_log ERROR "deploy: required command missing: ${cmd}"
      exit 1
    fi
  done
  if ! docker compose version >/dev/null 2>&1; then
    ac_log ERROR "deploy: docker compose v2 is required"
    exit 1
  fi
  if [ ! -f "${env_file}" ] || [ "$(ac_file_mode "${env_file}")" != "600" ]; then
    ac_log ERROR "deploy: ${env_file} is missing or does not have mode 600"
    exit 1
  fi
  if [ ! -f "${proxy_compose}" ]; then
    ac_log ERROR "deploy: host proxy overlay ${proxy_compose} is missing; refusing unsafe base compose deploy"
    exit 1
  fi
  case "${IMAGE_SOURCE}" in
    auto|registry|local) ;;
    *)
      ac_log ERROR "deploy: unsupported AAC_DEPLOY_IMAGE_SOURCE=${IMAGE_SOURCE} (expected auto|registry|local)"
      exit 1
      ;;
  esac
}

check_http_json() {
  local url="$1" expr="$2" timeout_s="${3:-5}" tmp code
  tmp="$(mktemp)"
  code="$(curl -sS --max-time "${timeout_s}" -o "${tmp}" -w '%{http_code}' "${url}" 2>/dev/null)" || code="000"
  if [ "${code}" = "200" ] && jq -e "${expr}" "${tmp}" >/dev/null 2>&1; then
    rm -f -- "${tmp}"
    return 0
  fi
  rm -f -- "${tmp}"
  return 1
}

check_auth_denied() {
  local url="$1" code
  code="$(curl -sS --max-time 5 -o /dev/null -w '%{http_code}' "${url}" 2>/dev/null)" || code="000"
  [ "${code}" = "401" ]
}

verify_control_plane() {
  local expected_image_id="$1"
  local deadline=$(( $(date -u +%s) + VERIFY_TIMEOUT_SECONDS ))
  local last_reason="not_checked"

  while [ "$(date -u +%s)" -le "${deadline}" ]; do
    local status restarts running_image health
    status="$(docker inspect -f '{{.State.Status}}' "${CONTAINER_NAME}" 2>/dev/null || true)"
    restarts="$(docker inspect -f '{{.RestartCount}}' "${CONTAINER_NAME}" 2>/dev/null || printf '999')"
    running_image="$(docker inspect -f '{{.Image}}' "${CONTAINER_NAME}" 2>/dev/null || true)"
    health="$(docker inspect -f '{{if .State.Health}}{{.State.Health.Status}}{{else}}none{{end}}' "${CONTAINER_NAME}" 2>/dev/null || printf 'unknown')"

    if [ "${status}" != "running" ]; then
      last_reason="container_status_${status:-missing}"
    elif [ "${running_image}" != "${expected_image_id}" ]; then
      last_reason="image_id_mismatch"
    elif ! ac_is_uint "${restarts}" || [ "${restarts}" -ne 0 ]; then
      last_reason="unexpected_restart_count_${restarts}"
    elif [ "${health}" != "none" ] && [ "${health}" != "healthy" ]; then
      last_reason="container_health_${health}"
    elif ! check_http_json "${CP_URL}/healthz" '.ok == true and .service == "agent-actions-console-control-plane"' 5; then
      last_reason="loopback_cp_healthz"
    elif ! check_http_json "${CP_URL}/readyz" '.ready == true' 5; then
      last_reason="loopback_cp_readyz"
    elif ! check_http_json "${INGRESS_URL}/healthz" '.ok == true' 5; then
      last_reason="loopback_ingress_healthz"
    elif ! check_http_json "${INGRESS_URL}/readyz" '.ready == true' 5; then
      last_reason="loopback_ingress_readyz"
    elif ! check_auth_denied "${INGRESS_URL}/api/runs"; then
      last_reason="auth_denial_check"
    elif ! check_http_json "${PUBLIC_HEALTH_URL}" '.ok == true and .service == "agent-actions-console-control-plane"' 10; then
      last_reason="public_healthz"
    elif ! check_http_json "${PUBLIC_READY_URL}" '.ready == true' 10; then
      last_reason="public_readyz"
    else
      ac_log INFO "deploy: post-deploy verification passed image=${expected_image_id:0:19} health=${health}"
      return 0
    fi
    sleep 2
  done

  ac_log ERROR "deploy: verification timed out after ${VERIFY_TIMEOUT_SECONDS}s lastCheck=${last_reason}"
  return 1
}

drain_active_publications() {
  local deadline=$(( $(date -u +%s) + DRAIN_TIMEOUT_SECONDS ))
  local active_pubs active_runs

  active_runs="$(ac_psql -c "SELECT COUNT(*)::text FROM runs WHERE ended_at IS NULL;" 2>/dev/null || printf 'unknown')"
  ac_log INFO "deploy: pre-swap activeRuns=${active_runs}"

  while true; do
    active_pubs="$(ac_psql -c "SELECT COUNT(*)::text FROM publication_requests WHERE status IN ('uploading','publishing','pushed','pr_created') AND updated_at >= now() - interval '5 minutes';" 2>/dev/null || printf '0')"
    if ! ac_is_uint "${active_pubs}" || [ "${active_pubs}" -eq 0 ]; then
      return 0
    fi
    if [ "$(date -u +%s)" -ge "${deadline}" ]; then
      ac_log WARN "deploy: proceeding after drain timeout with activePublications=${active_pubs}"
      return 0
    fi
    ac_log INFO "deploy: waiting for activePublications=${active_pubs} to finish before container swap"
    sleep 5
  done
}

prepare_target_image() {
  local target_sha="$1"
  local remote_ref="${GHCR_IMAGE}:sha-${target_sha}"

  if [ "${IMAGE_SOURCE}" = "registry" ] || [ "${IMAGE_SOURCE}" = "auto" ]; then
    ac_log INFO "deploy: pulling registry image ${remote_ref}"
    if docker pull "${remote_ref}" >/dev/null 2>&1; then
      local actual_revision
      actual_revision="$(docker image inspect -f '{{index .Config.Labels "org.opencontainers.image.revision"}}' "${remote_ref}" 2>/dev/null || true)"
      if [ "${actual_revision}" != "${target_sha}" ]; then
        ac_log ERROR "deploy: pulled image revision label mismatch expected=${target_sha} actual=${actual_revision:-missing}"
        docker rmi "${remote_ref}" >/dev/null 2>&1 || true
        return 1
      fi
      docker tag "${remote_ref}" "${LOCAL_IMAGE}"
      ac_log INFO "deploy: verified and tagged registry image ${remote_ref} -> ${LOCAL_IMAGE}"
      return 0
    fi
    if [ "${IMAGE_SOURCE}" = "registry" ]; then
      ac_log ERROR "deploy: failed to pull required registry image ${remote_ref}"
      return 1
    fi
    ac_log WARN "deploy: registry image ${remote_ref} unavailable; falling back to local multi-stage build"
  fi

  ac_log INFO "deploy: building control-plane image locally for ${target_sha:0:7}"
  ac_docker_compose build --build-arg "VCS_REF=${target_sha}" control-plane
}

refresh_baseline_and_monitor() {
  "${REPO_DIR}/scripts/ops/install-user-units.sh"
  if command -v systemctl >/dev/null 2>&1; then
    systemctl --user start agent-actions-console-monitor.service || true
  fi
  local monitor_json state drift_status
  state="$(ac_state_dir)"
  monitor_json="${state}/monitor-last-run.json"
  if [ -f "${monitor_json}" ]; then
    drift_status="$(jq -r '.checks[] | select(.name == "image-config-drift") | .status' "${monitor_json}" 2>/dev/null || printf 'unknown')"
    ac_log INFO "deploy: monitor refreshed imageConfigDrift=${drift_status}"
    if [ "${drift_status}" != "ok" ]; then
      ac_log WARN "deploy: monitor still reports image-config-drift=${drift_status}"
    fi
  fi
}

prune_old_rollback_tags() {
  local current_sha="${1:-}"
  if ! ac_is_uint "${KEEP_ROLLBACK_TAGS}" || [ "${KEEP_ROLLBACK_TAGS}" -lt 1 ]; then
    return 0
  fi
  local start_line=$(( KEEP_ROLLBACK_TAGS + 1 ))
  local auto_tags auto_count old_tags tag running_image_id tag_image_id
  running_image_id="$(docker inspect -f '{{.Image}}' "${CONTAINER_NAME}" 2>/dev/null || true)"

  auto_tags="$(docker images --format '{{.Tag}}' "${IMAGE_REPO}" \
    | { grep -E '^rollback-[0-9]{8}T[0-9]{6}Z-[0-9a-f]{7}$' || true; } \
    | sort -r || true)"
  auto_count="$(printf '%s\n' "${auto_tags}" | { grep -c '.' || true; })"

  old_tags="$(printf '%s\n' "${auto_tags}" | tail -n +"${start_line}" || true)"
  for tag in ${old_tags}; do
    docker rmi "${IMAGE_REPO}:${tag}" >/dev/null 2>&1 || true
    ac_log INFO "deploy: pruned old rollback tag=${tag}"
  done

  # Once at least KEEP_ROLLBACK_TAGS timestamped rollback tags exist, safely
  # prune legacy non-timestamped rollback tags (never removing the active image).
  if [ "${auto_count}" -ge "${KEEP_ROLLBACK_TAGS}" ]; then
    local legacy_tags
    legacy_tags="$(docker images --format '{{.Tag}}' "${IMAGE_REPO}" \
      | { grep -E '^(pre-[A-Za-z0-9._-]+-rollback|rollback-[0-9a-f]{7,40})$' || true; } || true)"
    for tag in ${legacy_tags}; do
      tag_image_id="$(docker image inspect -f '{{.Id}}' "${IMAGE_REPO}:${tag}" 2>/dev/null || true)"
      if [ -n "${running_image_id}" ] && [ "${tag_image_id}" = "${running_image_id}" ]; then
        continue
      fi
      docker rmi "${IMAGE_REPO}:${tag}" >/dev/null 2>&1 || true
      ac_log INFO "deploy: pruned legacy rollback tag=${tag}"
    done
  fi

  # Prune stale pulled GHCR sha-* tags other than the active target commit.
  local remote_tags
  remote_tags="$(docker images --format '{{.Tag}}' "${GHCR_IMAGE}" \
    | { grep -E '^sha-[0-9a-f]{40}$' || true; } || true)"
  for tag in ${remote_tags}; do
    if [ -n "${current_sha}" ] && [ "${tag}" = "sha-${current_sha}" ]; then
      continue
    fi
    docker rmi "${GHCR_IMAGE}:${tag}" >/dev/null 2>&1 || true
    ac_log INFO "deploy: pruned old registry tag=${tag}"
  done
}

prune_docker_storage() {
  docker image prune -f >/dev/null 2>&1 || true
  if [ -n "${BUILDER_CACHE_KEEP_STORAGE}" ]; then
    docker builder prune -f --keep-storage="${BUILDER_CACHE_KEEP_STORAGE}" >/dev/null 2>&1 || true
  fi
  ac_log INFO "deploy: pruned dangling images and bounded BuildKit cache (keep=${BUILDER_CACHE_KEEP_STORAGE})"
}

run_pre_deploy_backup() {
  ac_log INFO "deploy: running pre-change paired backup"
  if command -v systemctl >/dev/null 2>&1 && systemctl --user cat agent-actions-console-backup.service >/dev/null 2>&1; then
    systemctl --user start agent-actions-console-backup.service
  else
    "${REPO_DIR}/scripts/ops/scheduled-backup.sh"
  fi
}

cmd_deploy() {
  local target_sha="$1"
  local skip_backup="$2"

  if ! [[ "${target_sha}" =~ ^[0-9a-f]{40}$ ]]; then
    ac_log ERROR "deploy: target SHA must be a 40-char lowercase hex string"
    exit 2
  fi

  require_host_prereqs

  if ! ac_acquire_lock "deploy"; then
    ac_log ERROR "deploy: another deployment is already in progress"
    exit 1
  fi

  cd "${REPO_DIR}"

  local current_branch
  current_branch="$(git rev-parse --abbrev-ref HEAD)"
  if [ "${current_branch}" != "main" ]; then
    ac_log ERROR "deploy: expected checkout on branch main, found ${current_branch}"
    exit 1
  fi

  if ! git diff --quiet || ! git diff --cached --quiet; then
    ac_log ERROR "deploy: tracked files in ${REPO_DIR} have local modifications; refusing automated deploy"
    exit 1
  fi

  local prev_sha prev_image_id rollback_tag
  prev_sha="$(git rev-parse --verify HEAD)"
  prev_image_id="$(docker image inspect -f '{{.Id}}' "${LOCAL_IMAGE}" 2>/dev/null || true)"
  if [ -z "${prev_image_id}" ]; then
    ac_log ERROR "deploy: current ${LOCAL_IMAGE} image not found; refusing blind deploy without rollback reference"
    exit 1
  fi
  rollback_tag="rollback-$(date -u +%Y%m%dT%H%M%SZ)-${prev_sha:0:7}"

  ac_log INFO "deploy: starting from=${prev_sha:0:7} to=${target_sha:0:7} rollbackTag=${rollback_tag} source=${IMAGE_SOURCE}"

  git fetch --quiet origin main
  if ! git cat-file -e "${target_sha}^{commit}" 2>/dev/null; then
    ac_log ERROR "deploy: target commit ${target_sha:0:7} not found after fetch"
    exit 1
  fi
  if ! git merge-base --is-ancestor "${target_sha}" origin/main 2>/dev/null; then
    ac_log ERROR "deploy: target commit ${target_sha:0:7} is not an ancestor of origin/main"
    exit 1
  fi
  if ! git merge-base --is-ancestor "${prev_sha}" "${target_sha}" 2>/dev/null; then
    ac_log ERROR "deploy: target commit ${target_sha:0:7} is not a fast-forward from ${prev_sha:0:7}; use rollback for older commits"
    exit 1
  fi

  if [ "${skip_backup}" != "true" ]; then
    run_pre_deploy_backup
  fi

  docker tag "${prev_image_id}" "${IMAGE_REPO}:${rollback_tag}"
  ac_log INFO "deploy: tagged rollback image ${IMAGE_REPO}:${rollback_tag}"

  if [ "${prev_sha}" != "${target_sha}" ]; then
    if ! git merge --ff-only "${target_sha}"; then
      ac_log ERROR "deploy: git merge --ff-only failed"
      exit 1
    fi
  fi

  if ! prepare_target_image "${target_sha}"; then
    ac_log ERROR "deploy: control-plane image preparation failed; restoring checkout to ${prev_sha:0:7}"
    git reset --hard "${prev_sha}"
    send_deploy_alert warning "deploy-build-failed" "Control-plane image preparation failed for commit ${target_sha:0:7}; live container unchanged."
    exit 1
  fi

  local new_image_id
  new_image_id="$(docker image inspect -f '{{.Id}}' "${LOCAL_IMAGE}" 2>/dev/null || true)"
  if [ -z "${new_image_id}" ]; then
    ac_log ERROR "deploy: prepared image ${LOCAL_IMAGE} missing; restoring checkout to ${prev_sha:0:7}"
    git reset --hard "${prev_sha}"
    exit 1
  fi

  drain_active_publications

  ac_log INFO "deploy: recreating control-plane container only"
  if ! ac_docker_compose up -d --no-deps --no-build --force-recreate control-plane || ! verify_control_plane "${new_image_id}"; then
    ac_log ERROR "deploy: new control-plane failed verification; rolling back to ${rollback_tag}"
    docker tag "${IMAGE_REPO}:${rollback_tag}" "${LOCAL_IMAGE}"
    git reset --hard "${prev_sha}"
    if ac_docker_compose up -d --no-deps --no-build --force-recreate control-plane && verify_control_plane "${prev_image_id}"; then
      ac_log WARN "deploy: automatic rollback to ${rollback_tag} succeeded"
      send_deploy_alert critical "deploy-rollback" "Deployment of ${target_sha:0:7} failed verification and automatically rolled back to ${rollback_tag}."
    else
      ac_log ERROR "deploy: automatic rollback to ${rollback_tag} also failed verification; immediate operator action required"
      send_deploy_alert critical "deploy-rollback-failed" "Deployment of ${target_sha:0:7} failed and automatic rollback to ${rollback_tag} did not pass verification."
    fi
    exit 1
  fi

  refresh_baseline_and_monitor
  prune_old_rollback_tags "${target_sha}"
  prune_docker_storage
  ac_log INFO "deploy: succeeded commit=${target_sha:0:7} rollbackTag=${rollback_tag}"
}

cmd_rollback() {
  local tag="$1"
  if ! [[ "${tag}" =~ ^(rollback-[A-Za-z0-9._-]{1,80}|pre-[A-Za-z0-9._-]{1,80}-rollback)$ ]]; then
    ac_log ERROR "deploy: invalid rollback tag format"
    exit 2
  fi

  require_host_prereqs

  if ! ac_acquire_lock "deploy"; then
    ac_log ERROR "deploy: another deployment is already in progress"
    exit 1
  fi

  local target_image_id current_image_id safety_tag
  target_image_id="$(docker image inspect -f '{{.Id}}' "${IMAGE_REPO}:${tag}" 2>/dev/null || true)"
  if [ -z "${target_image_id}" ]; then
    ac_log ERROR "deploy: rollback image ${IMAGE_REPO}:${tag} does not exist"
    exit 1
  fi

  current_image_id="$(docker image inspect -f '{{.Id}}' "${LOCAL_IMAGE}" 2>/dev/null || true)"
  if [ -n "${current_image_id}" ] && [ "${current_image_id}" != "${target_image_id}" ]; then
    safety_tag="pre-manual-rollback-$(date -u +%Y%m%dT%H%M%SZ)-rollback"
    docker tag "${current_image_id}" "${IMAGE_REPO}:${safety_tag}"
    ac_log INFO "deploy: saved current image as ${IMAGE_REPO}:${safety_tag}"
  fi

  ac_log WARN "deploy: manually rolling back control-plane to ${IMAGE_REPO}:${tag} (database/migrations untouched)"
  docker tag "${IMAGE_REPO}:${tag}" "${LOCAL_IMAGE}"
  drain_active_publications
  ac_docker_compose up -d --no-deps --no-build --force-recreate control-plane
  verify_control_plane "${target_image_id}"
  refresh_baseline_and_monitor
  send_deploy_alert warning "deploy-manual-rollback" "Control-plane manually rolled back to image tag ${tag}."
  ac_log INFO "deploy: manual rollback succeeded tag=${tag}"
}

action="${1:-}"
case "${action}" in
  deploy)
    [ "$#" -ge 2 ] && [ "$#" -le 3 ] || usage
    target_sha="$2"
    skip_backup="false"
    if [ "${3:-}" = "--skip-backup" ]; then
      skip_backup="true"
    elif [ -n "${3:-}" ]; then
      usage
    fi
    cmd_deploy "${target_sha}" "${skip_backup}"
    ;;
  rollback)
    [ "$#" -eq 2 ] || usage
    cmd_rollback "$2"
    ;;
  *)
    usage
    ;;
esac
