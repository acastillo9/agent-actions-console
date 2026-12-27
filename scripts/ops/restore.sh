#!/usr/bin/env bash
set -euo pipefail

# Restores PostgreSQL and the encrypted artifact volume into a recovered
# single-node deployment. NEVER run against production without a separate
# explicitly approved maintenance plan; this script requires
# RESTORE_LIVE_CONFIRM=YES as a guard. For safe validation use
# scripts/ops/restore-drill.sh against isolated disposable resources.
# Usage: RESTORE_LIVE_CONFIRM=YES scripts/ops/restore.sh <backup-dir>

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=common.sh
. "${SCRIPT_DIR}/common.sh"

BACKUP_DIR="${1:-}"
if [ -z "$BACKUP_DIR" ] || [ ! -d "$BACKUP_DIR" ]; then
  echo "Usage: RESTORE_LIVE_CONFIRM=YES scripts/ops/restore.sh <backup-dir>" >&2
  exit 1
fi
if [ "${RESTORE_LIVE_CONFIRM:-}" != "YES" ]; then
  echo "Refusing to restore over a live stack without RESTORE_LIVE_CONFIRM=YES and explicit maintenance approval. Use scripts/ops/restore-drill.sh for disposable validation." >&2
  exit 2
fi
if ! docker compose version >/dev/null 2>&1; then
  echo "docker compose is required" >&2
  exit 1
fi

"${SCRIPT_DIR}/verify-backup.sh" "$BACKUP_DIR"

REPO_DIR="$(ac_repo_dir)"
overlay="false"
if [ -f "${REPO_DIR}/docker-compose.proxy.yml" ]; then overlay="true"; fi
if [ "$overlay" = "true" ]; then
  ac_docker_compose stop control-plane console-ingress
else
  ac_docker_compose stop control-plane caddy
fi
ac_docker_compose up -d postgres
until ac_docker_compose exec -T postgres pg_isready -U aac -d aac >/dev/null 2>&1; do
  sleep 1
done

ac_docker_compose exec -T postgres pg_restore --clean --if-exists --no-owner -U aac -d aac < "${BACKUP_DIR}/database.dump"
ac_docker_compose run --rm -T --no-deps --entrypoint sh control-plane -c 'find /var/lib/aac/artifacts -mindepth 1 -delete'
ac_docker_compose run --rm -T --no-deps --entrypoint sh control-plane -c 'tar -C /var/lib/aac -xzf -' < "${BACKUP_DIR}/artifacts.tgz"
if [ "$overlay" = "true" ]; then
  ac_docker_compose up -d control-plane console-ingress
else
  ac_docker_compose up -d control-plane caddy
fi

echo "Restore complete; verify /readyz, repository authorization, history, audit, and checkpoint decryption before resuming operators."
