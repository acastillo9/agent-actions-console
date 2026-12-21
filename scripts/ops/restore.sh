#!/usr/bin/env bash
set -euo pipefail

# Restores PostgreSQL and the encrypted artifact volume into a disposable or
# recovered single-node deployment. Stop the control-plane service first so no
# writes race the restore.
# Usage: scripts/ops/restore.sh <backup-dir>
# Required env: POSTGRES_PASSWORD, PUBLIC_URL, PUBLIC_DOMAIN (compose variables).

BACKUP_DIR="${1:-}"
if [ -z "${BACKUP_DIR}" ] || [ ! -d "${BACKUP_DIR}" ]; then
  echo "Usage: scripts/ops/restore.sh <backup-dir>" >&2
  exit 1
fi
for file in database.dump artifacts.tgz; do
  if [ ! -f "${BACKUP_DIR}/${file}" ]; then
    echo "Missing backup file: ${BACKUP_DIR}/${file}" >&2
    exit 1
  fi
done

if ! docker compose version >/dev/null 2>&1; then
  echo "docker compose is required" >&2
  exit 1
fi

docker compose stop control-plane caddy
docker compose up -d postgres
until docker compose exec -T postgres pg_isready -U aac -d aac >/dev/null 2>&1; do
  sleep 1
done

docker compose exec -T postgres pg_restore --clean --if-exists --no-owner -U aac -d aac < "${BACKUP_DIR}/database.dump"
docker compose run --rm -T --no-deps --entrypoint sh control-plane -c 'find /var/lib/aac/artifacts -mindepth 1 -delete'
docker compose run --rm -T --no-deps --entrypoint sh control-plane -c 'tar -C /var/lib/aac -xzf -' < "${BACKUP_DIR}/artifacts.tgz"
docker compose up -d control-plane caddy

echo "Restore complete; verify /readyz and run repository access/audit checks before resuming operators."
