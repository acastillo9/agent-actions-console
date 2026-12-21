#!/usr/bin/env bash
set -euo pipefail

# Backs up the single-node PostgreSQL database and encrypted artifact volume.
# Usage: scripts/ops/backup.sh [backup-dir]
# Required env: POSTGRES_PASSWORD, PUBLIC_URL, PUBLIC_DOMAIN (compose variables).
# Keep backups private (mode 700 dir, mode 600 files); they contain encrypted
# artifacts plus database metadata/auth-session ciphertext.

BACKUP_DIR="${1:-.local/backups/$(date -u +%Y%m%dT%H%M%SZ)}"
umask 077
mkdir -p "${BACKUP_DIR}"

if ! docker compose version >/dev/null 2>&1; then
  echo "docker compose is required" >&2
  exit 1
fi

docker compose exec -T postgres pg_dump -U aac -d aac -Fc > "${BACKUP_DIR}/database.dump"
docker compose exec -T control-plane tar -C /var/lib/aac -czf - artifacts > "${BACKUP_DIR}/artifacts.tgz"

cat > "${BACKUP_DIR}/manifest.txt" <<EOF
backup_utc=$(date -u +%Y-%m-%dT%H:%M:%SZ)
database=database.dump
artifacts=artifacts.tgz
note=Encrypted artifact store blobs require the original ARTIFACT_ENCRYPTION_KEY (or previous key ring).
EOF

chmod 600 "${BACKUP_DIR}/database.dump" "${BACKUP_DIR}/artifacts.tgz" "${BACKUP_DIR}/manifest.txt"
chmod 700 "${BACKUP_DIR}"
echo "Backup written to ${BACKUP_DIR}"
