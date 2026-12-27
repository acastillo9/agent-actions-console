#!/usr/bin/env bash
set -euo pipefail

# Installs only Agent Actions Console-owned systemd user units, refuses
# duplicate console cron entries, enables the single backup/retention/monitor
# timers, and writes an approved operational baseline for drift monitoring.

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=common.sh
. "${SCRIPT_DIR}/common.sh"

REPO_DIR="$(ac_repo_dir)"
STATE="$(ac_state_dir)"
OPS_ENV="${AAC_OPS_ENV:-/home/acastillo/.config/agent-actions-console/ops.env}"
UNIT_SRC="${REPO_DIR}/deploy/systemd/user"
UNIT_DST="${HOME}/.config/systemd/user"

if ! command -v systemctl >/dev/null 2>&1; then
  ac_log ERROR "install-units: systemctl is required"
  exit 1
fi
if [ ! -f "$OPS_ENV" ]; then
  ac_log ERROR "install-units: host operations config ${OPS_ENV} is missing; copy deploy/ops.env.example and populate privately"
  exit 1
fi
if [ "$(ac_file_mode "$OPS_ENV")" != "600" ]; then
  ac_log ERROR "install-units: ${OPS_ENV} must be mode 600"
  exit 1
fi
if [ -d "$UNIT_SRC" ]; then
  if crontab -l 2>/dev/null | grep -E '(^|[[:space:]])[^#].*(agent-actions-console|scheduled-backup|scheduled-retention|scripts/ops/backup\.sh)' >/dev/null 2>&1; then
    ac_log ERROR "install-units: duplicate console cron entry detected; remove only the legacy console entry after cutover approval"
    exit 1
  fi
  mkdir -p -m 700 "$STATE" "$STATE/logs"
  ac_ensure_dir "$UNIT_DST"
  # Copy only console-owned units.
  shopt -s nullglob
  units=("$UNIT_SRC"/agent-actions-console-*.service "$UNIT_SRC"/agent-actions-console-*.timer)
  if [ "${#units[@]}" -eq 0 ]; then
    ac_log ERROR "install-units: no console unit templates found"
    exit 1
  fi
  for unit in "${units[@]}"; do
    install -m 644 "$unit" "${UNIT_DST}/$(basename "$unit")"
  done
  shopt -u nullglob
  systemctl --user daemon-reload
  # Ensure only one console backup timer can be enabled.
  enabled_backup_timers="$(systemctl --user list-unit-files --state=enabled --no-pager 2>/dev/null | grep -E 'agent-actions-console-.*backup.*\.timer' | wc -l | tr -d '[:space:]')"
  systemctl --user enable --now \
    agent-actions-console-backup.timer \
    agent-actions-console-retention.timer \
    agent-actions-console-monitor.timer
  enabled_backup_timers="$(systemctl --user list-unit-files --state=enabled --no-pager 2>/dev/null | grep -E 'agent-actions-console-.*backup.*\.timer' | wc -l | tr -d '[:space:]')"
  if [ "$enabled_backup_timers" != "1" ]; then
    ac_log ERROR "install-units: expected exactly one enabled console backup timer"
    exit 1
  fi
else
  ac_log ERROR "install-units: unit templates missing at ${UNIT_SRC}"
  exit 1
fi

# Write content-free approved baseline (image IDs/digests, file hashes, restart counts).
BASELINE="${STATE}/baseline.env"
image_id="$(docker inspect -f '{{.Image}}' agent-actions-console-control-plane-1 2>/dev/null || true)"
if [ -z "$image_id" ]; then
  ac_log ERROR "install-units: production control-plane container is not available for baseline"
  exit 1
fi
tagged_id="$(docker image inspect -f '{{.Id}}' agent-actions-console-control-plane:local 2>/dev/null || true)"
container_restarts() {
  docker inspect -f '{{.RestartCount}}' "$1" 2>/dev/null || printf '0'
}
umask 077
tmp="${BASELINE}.tmp.$$"
{
  printf 'BASELINE_CREATED_UTC=%s\n' "$(ac_timestamp)"
  printf 'CONTROL_PLANE_IMAGE_ID=%s\n' "$image_id"
  printf 'CONTROL_PLANE_TAGGED_IMAGE_ID=%s\n' "$tagged_id"
  printf 'CONTROL_PLANE_RESTARTS=%s\n' "$(container_restarts agent-actions-console-control-plane-1)"
  printf 'POSTGRES_RESTARTS=%s\n' "$(container_restarts agent-actions-console-postgres-1)"
  printf 'INGRESS_RESTARTS=%s\n' "$(container_restarts agent-actions-console-console-ingress-1)"
  printf 'ENV_SHA256=%s\n' "$(ac_sha256 "${REPO_DIR}/.env.production")"
  printf 'COMPOSE_SHA256=%s\n' "$(ac_sha256 "${REPO_DIR}/docker-compose.yml")"
  if [ -f "${REPO_DIR}/docker-compose.proxy.yml" ]; then
    printf 'PROXY_COMPOSE_SHA256=%s\n' "$(ac_sha256 "${REPO_DIR}/docker-compose.proxy.yml")"
  fi
  if [ -f "${REPO_DIR}/.local/console-ingress/Caddyfile" ]; then
    printf 'INGRESS_CADDY_SHA256=%s\n' "$(ac_sha256 "${REPO_DIR}/.local/console-ingress/Caddyfile")"
  fi
} > "$tmp"
chmod 600 "$tmp"
mv -f "$tmp" "$BASELINE"
ac_log INFO "install-units: installed console user units, enabled one backup/retention/monitor timer each, refreshed approved baseline"
