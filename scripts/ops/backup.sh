#!/usr/bin/env bash
set -euo pipefail

# Backs up the single-node PostgreSQL database and encrypted artifact volume as
# one paired generation. Usage: scripts/ops/backup.sh [backup-dir]
# Keep backups private (mode 700 dir, mode 600 files); they contain encrypted
# artifacts plus database metadata/auth-session ciphertext.

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=common.sh
. "${SCRIPT_DIR}/common.sh"

BACKUP_DIR="${1:-.local/backups/$(date -u +%Y%m%dT%H%M%SZ)}"
umask 077

if ! docker compose version >/dev/null 2>&1; then
  ac_log ERROR "backup: docker compose is required"
  exit 1
fi

if [ -e "$BACKUP_DIR" ]; then
  ac_log ERROR "backup: target directory already exists; refusing to overwrite a generation"
  exit 1
fi

parent="$(dirname "$BACKUP_DIR")"
if [ ! -d "$parent" ]; then
  mkdir -p -m 700 -- "$parent"
  chmod 700 "$parent"
fi
stage="${BACKUP_DIR}.tmp.$$"
cleanup() {
  rm -rf -- "${stage}"
}
trap cleanup EXIT

mkdir -p -m 700 -- "$stage"

if ! ac_docker_compose exec -T postgres pg_dump -U aac -d aac -Fc > "${stage}/database.dump"; then
  ac_log ERROR "backup: pg_dump failed"
  exit 1
fi
if ! ac_docker_compose exec -T control-plane tar -C /var/lib/aac -czf - artifacts > "${stage}/artifacts.tgz"; then
  ac_log ERROR "backup: artifact archive failed"
  exit 1
fi

db_sha="$(ac_sha256 "${stage}/database.dump")"
art_sha="$(ac_sha256 "${stage}/artifacts.tgz")"
if [ ! -s "${stage}/database.dump" ] || [ ! -s "${stage}/artifacts.tgz" ]; then
  ac_log ERROR "backup: produced an empty backup file"
  exit 1
fi

# Content-free schema/row-count snapshot for restore verification.
counts="$(ac_docker_compose exec -T postgres psql -U aac -d aac -At -v ON_ERROR_STOP=1 -c "
  SELECT 'schema_migrations_max=' || COALESCE(MAX(id),0)::text FROM schema_migrations;
  SELECT 'runs=' || COUNT(*)::text FROM runs;
  SELECT 'run_events=' || COUNT(*)::text FROM run_events;
  SELECT 'commands=' || COUNT(*)::text FROM commands;
  SELECT 'audit_log=' || COUNT(*)::text FROM audit_log;
  SELECT 'work_items=' || COUNT(*)::text FROM work_items;
  SELECT 'jira_outbox_operations=' || COUNT(*)::text FROM jira_outbox_operations;
  SELECT 'jira_work_item_sync_states=' || COUNT(*)::text FROM jira_work_item_sync_states;
  SELECT 'publication_requests=' || COUNT(*)::text FROM publication_requests;
  SELECT 'publication_receipts=' || COUNT(*)::text FROM publication_receipts;
  SELECT 'checkpoints=' || COUNT(*)::text FROM checkpoints;
")"

cat > "${stage}/manifest.txt" <<EOF
backup_utc=$(ac_timestamp)
database=database.dump
artifacts=artifacts.tgz
database_sha256=${db_sha}
artifacts_sha256=${art_sha}
${counts}
note=Encrypted artifact store blobs require the original ARTIFACT_ENCRYPTION_KEY (or previous key ring).
EOF

if ! ac_docker_compose exec -T postgres pg_restore --list < "${stage}/database.dump" >/dev/null 2>&1; then
  ac_log ERROR "backup: pg_restore could not read the new dump"
  exit 1
fi
if ! tar -tzf "${stage}/artifacts.tgz" >/dev/null 2>&1; then
  ac_log ERROR "backup: new artifact archive is not readable"
  exit 1
fi

chmod 600 "${stage}/database.dump" "${stage}/artifacts.tgz" "${stage}/manifest.txt"
chmod 700 "${stage}"
mv -- "${stage}" "${BACKUP_DIR}"
trap - EXIT
echo "Backup written to ${BACKUP_DIR}"
