#!/usr/bin/env bash
set -euo pipefail

# Disposable restore + artifact decryption + key-rotation drill.
# Uses a separate Compose project/network/volumes, loopback-only unpublished-to-
# internet port, a sanitized copy of the base Compose file with .env.production
# removed, new DB/session/dummy GitHub credentials, Jira and publishing disabled,
# and dead loopback GitHub endpoints. Never touches production. The original
# private artifact key ring is read only inside the disposable container for
# decryption/key-rotation validation.
# Usage:
#   scripts/ops/restore-drill.sh [backup-generation-dir]
#   scripts/ops/restore-drill.sh --from-offhost [YYYYMMDDTHHMMSSZ|archive-name]

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=common.sh
. "${SCRIPT_DIR}/common.sh"

REPO_DIR="$(ac_repo_dir)"
STATE="$(ac_state_dir)"
ENV_FILE="$(ac_env_file)"
BACKUP_ROOT="${AAC_BACKUP_ROOT:-${REPO_DIR}/backups/agent-actions-console}"

if ! command -v python3 >/dev/null 2>&1; then
  ac_log ERROR "restore-drill: python3 is required for disposable drill validation"
  exit 1
fi

DRILL_SOURCE="local"
OFFHOST_GEN_ARG=""
OFFHOST_BACKEND=""
OFFHOST_ARCHIVE=""
OFFHOST_SHA256=""
BACKUP_DIR=""

if [ "${1:-}" = "--from-offhost" ]; then
  DRILL_SOURCE="offhost"
  OFFHOST_GEN_ARG="${2:-}"
  if [ "$#" -gt 2 ]; then
    ac_log ERROR "restore-drill: unexpected extra arguments after --from-offhost"
    exit 2
  fi
elif [ "$#" -gt 1 ]; then
  ac_log ERROR "restore-drill: unexpected extra arguments"
  exit 2
else
  BACKUP_DIR="${1:-}"
fi

if [ ! -f "$ENV_FILE" ]; then
  ac_log ERROR "restore-drill: production env file is missing"
  exit 1
fi

WORK="$(mktemp -d "${STATE}/drill.XXXXXX")"
chmod 700 "$WORK"
BASE_COMPOSE="${WORK}/base-compose.yml"
PROJECT=""
cleanup_done="false"
cleanup() {
  if [ "$cleanup_done" = "true" ]; then return; fi
  cleanup_done="true"
  if [ -n "$PROJECT" ] && [ -f "${WORK}/compose.env" ] && [ -f "${BASE_COMPOSE}" ] && [ -f "${WORK}/override.yml" ]; then
    docker compose -p "$PROJECT" --env-file "${WORK}/compose.env" \
      -f "${BASE_COMPOSE}" -f "${WORK}/override.yml" \
      down -v --remove-orphans --timeout 15 >/dev/null 2>&1 || true
    docker rm -f $(docker ps -aq --filter "label=com.docker.compose.project=${PROJECT}" 2>/dev/null) >/dev/null 2>&1 || true
  fi
  rm -rf -- "$WORK" 2>/dev/null || true
}
trap cleanup EXIT

if [ "$DRILL_SOURCE" = "offhost" ]; then
  fetch_args=(--out-dir "${WORK}/offhost-extracted")
  if [ -n "$OFFHOST_GEN_ARG" ]; then
    fetch_args+=(--generation "$OFFHOST_GEN_ARG")
  fi
  if ! offhost_meta="$("${SCRIPT_DIR}/offhost-fetch.sh" "${fetch_args[@]}" 2>>"$(ac_log_dir)/restore-drill.log")"; then
    ac_log ERROR "restore-drill: failed to fetch and verify off-host encrypted backup"
    exit 1
  fi
  BACKUP_DIR="$(printf '%s' "$offhost_meta" | jq -r '.path // empty')"
  OFFHOST_BACKEND="$(printf '%s' "$offhost_meta" | jq -r '.backend // empty')"
  OFFHOST_ARCHIVE="$(printf '%s' "$offhost_meta" | jq -r '.archive // empty')"
  OFFHOST_SHA256="$(printf '%s' "$offhost_meta" | jq -r '.sha256 // empty')"
  if [ -z "$BACKUP_DIR" ] || [ ! -d "$BACKUP_DIR" ]; then
    ac_log ERROR "restore-drill: off-host fetch returned invalid generation directory"
    exit 1
  fi
else
  if [ -z "$BACKUP_DIR" ]; then
    BACKUP_DIR="$(find "$BACKUP_ROOT" -mindepth 1 -maxdepth 1 -type d -name '20*T*Z' 2>/dev/null | sort | tail -n 1)"
  fi
  if [ -z "$BACKUP_DIR" ] || [ ! -d "$BACKUP_DIR" ]; then
    ac_log ERROR "restore-drill: no backup generation found"
    exit 1
  fi
  # Verify the selected local generation on the host before spinning up isolated resources.
  if ! "${SCRIPT_DIR}/verify-backup.sh" "$BACKUP_DIR" >>"$(ac_log_dir)/restore-drill.log" 2>&1; then
    ac_log ERROR "restore-drill: backup verification failed"
    exit 1
  fi
fi

BACKUP_DIR="$(cd "$BACKUP_DIR" && pwd)"
GEN_NAME="$(basename "$BACKUP_DIR")"

manifest_get() {
  local key="$1"
  sed -n "s/^${key}=//p" "${BACKUP_DIR}/manifest.txt" | head -n 1
}
env_get() {
  local key="$1"
  sed -n "s/^${key}=//p" "$ENV_FILE" | tail -n 1 | tr -d '\r' | sed -E 's/^"(.*)"$/\1/; s/^'\''(.*)'\''$/\1/'
}

backup_utc="$(manifest_get backup_utc)"
if [ -z "$backup_utc" ]; then
  ac_log ERROR "restore-drill: manifest backup_utc is missing"
  exit 1
fi
backup_epoch="$(ac_iso_to_epoch "$backup_utc")"

PROD_RUNS_BEFORE="$(ac_docker_compose exec -T postgres psql -U aac -d aac -At -v ON_ERROR_STOP=1 -c "SELECT COUNT(*)::text FROM runs;" | tr -d '[:space:]')"
PROD_AUDIT_BEFORE="$(ac_docker_compose exec -T postgres psql -U aac -d aac -At -v ON_ERROR_STOP=1 -c "SELECT COUNT(*)::text FROM audit_log;" | tr -d '[:space:]')"
PROD_RECEIPTS_BEFORE="$(ac_docker_compose exec -T postgres psql -U aac -d aac -At -v ON_ERROR_STOP=1 -c "SELECT COUNT(*)::text FROM publication_receipts;" | tr -d '[:space:]')"
PROD_ACTIVE_RUNS_BEFORE="$(ac_docker_compose exec -T postgres psql -U aac -d aac -At -v ON_ERROR_STOP=1 -c "SELECT COUNT(*)::text FROM runs WHERE ended_at IS NULL;" | tr -d '[:space:]')"
PROD_ACTIVE_WORK_BEFORE="$(ac_docker_compose exec -T postgres psql -U aac -d aac -At -v ON_ERROR_STOP=1 -c "SELECT COUNT(*)::text FROM work_items WHERE active;" | tr -d '[:space:]')"

if ! python3 - "$REPO_DIR" "$BASE_COMPOSE" <<'PY'
import json
import pathlib
import re
import sys

repo = pathlib.Path(sys.argv[1])
out = pathlib.Path(sys.argv[2])
text = (repo / "docker-compose.yml").read_text()
text = re.sub(
    r"(?m)^[ \t]*env_file:\n(?:[ \t]*-[ \t]*\.env\.production[ \t]*\n)+",
    "",
    text,
)
if ".env.production" in text:
    raise SystemExit("sanitized drill compose still references .env.production")
text = re.sub(
    r"(?m)^([ \t]*)build:\s*\.\s*$",
    lambda match: f"{match.group(1)}build: {json.dumps(str(repo))}",
    text,
)
text = re.sub(
    r"(?m)^([ \t]*)-\s+\./deploy/Caddyfile(:.*)$",
    lambda match: f"{match.group(1)}- {json.dumps(str(repo / 'deploy' / 'Caddyfile') + match.group(2))}",
    text,
)
out.write_text(text)
PY
then
  rm -rf -- "$WORK"
  ac_log ERROR "restore-drill: failed to build sanitized disposable Compose file"
  exit 1
fi
chmod 600 "$BASE_COMPOSE"
PROJECT="aac-drill-$(date -u +%Y%m%d%H%M%S)-$$"
DRILL_PORT=""
for candidate in $(seq 14420 14460); do
  if ! ss -ltn 2>/dev/null | awk '{print $4}' | grep -qE "[:.]${candidate}$"; then
    DRILL_PORT="$candidate"
    break
  fi
done
if [ -z "$DRILL_PORT" ]; then
  ac_log ERROR "restore-drill: no free loopback drill port found"
  exit 1
fi

DRILL_POSTGRES_PASSWORD="$(openssl rand -hex 24)"
DRILL_SESSION_SECRET="$(openssl rand -hex 32)"
DRILL_OAUTH_SECRET="$(openssl rand -hex 32)"
DRILL_APP_KEY_PEM="$(openssl genpkey -algorithm RSA -pkeyopt rsa_keygen_bits:2048 2>/dev/null)"
DRILL_PUBLISHER_KEY_PEM="$(openssl genpkey -algorithm RSA -pkeyopt rsa_keygen_bits:2048 2>/dev/null)"
DRILL_APP_KEY_ESC="$(printf '%s\n' "$DRILL_APP_KEY_PEM" | awk 'NR>1{printf "\\n"} {printf "%s",$0}')"
DRILL_PUBLISHER_KEY_ESC="$(printf '%s\n' "$DRILL_PUBLISHER_KEY_PEM" | awk 'NR>1{printf "\\n"} {printf "%s",$0}')"

umask 077
cat > "${WORK}/compose.env" <<EOF
POSTGRES_PASSWORD=${DRILL_POSTGRES_PASSWORD}
PUBLIC_URL=https://drill.invalid
PUBLIC_DOMAIN=drill.invalid
EOF
cat > "${WORK}/override.yml" <<EOF
services:
  postgres:
    restart: "no"
  control-plane:
    restart: "no"
    ports:
      - "127.0.0.1:${DRILL_PORT}:4320"
    environment:
      NODE_ENV: production
      HOST: 0.0.0.0
      PORT: "4320"
      DATABASE_URL: "postgres://aac:${DRILL_POSTGRES_PASSWORD}@postgres:5432/aac"
      DATABASE_SSL: "false"
      WEB_DIR: /app/apps/web/dist
      ARTIFACT_STORE_DIR: /var/lib/aac/artifacts
      PUBLIC_URL: https://drill.invalid
      COOKIE_SECURE: "true"
      SESSION_SECRET: "${DRILL_SESSION_SECRET}"
      GITHUB_OAUTH_CLIENT_ID: drill-client-id
      GITHUB_OAUTH_CLIENT_SECRET: "${DRILL_OAUTH_SECRET}"
      GITHUB_OAUTH_SCOPE: ""
      GITHUB_OAUTH_REDIRECT_URL: https://drill.invalid/api/auth/github/callback
      GITHUB_OAUTH_BASE_URL: http://127.0.0.1:9
      GITHUB_API_BASE_URL: http://127.0.0.1:9
      GITHUB_OIDC_AUDIENCE: drill-audience-invalid
      GITHUB_OIDC_ISSUER: http://127.0.0.1:9
      GITHUB_OIDC_JWKS_URL: http://127.0.0.1:9/.well-known/jwks
      GITHUB_APP_ID: "999999"
      GITHUB_APP_PRIVATE_KEY: '${DRILL_APP_KEY_ESC}'
      GITHUB_PUBLISHER_APP_ID: "999998"
      GITHUB_PUBLISHER_APP_PRIVATE_KEY: '${DRILL_PUBLISHER_KEY_ESC}'
      GITHUB_PUBLISHER_API_BASE_URL: http://127.0.0.1:9
      PUBLISHING_ENABLED: "false"
      JIRA_ENABLED: "false"
      JIRA_DRY_RUN: "true"
      JIRA_SYNC_MODE: "disabled"
      PUBLISHER_TEMP_DIR: /tmp
EOF
chmod 600 "${WORK}/compose.env" "${WORK}/override.yml"
# Avoid keeping key material in shell variables longer than needed.
unset DRILL_APP_KEY_PEM DRILL_PUBLISHER_KEY_PEM DRILL_APP_KEY_ESC DRILL_PUBLISHER_KEY_ESC

drill_compose() {
  local extra=()
  if [ -f "${WORK}/override-rotated.yml" ]; then
    extra+=(-f "${WORK}/override-rotated.yml")
  fi
  docker compose -p "$PROJECT" --env-file "${WORK}/compose.env" \
    -f "${BASE_COMPOSE}" -f "${WORK}/override.yml" "${extra[@]}" "$@"
}

DRILL_START_EPOCH="$(date -u +%s)"
backup_age_minutes=$(( (DRILL_START_EPOCH - backup_epoch) / 60 ))
if [ "$backup_age_minutes" -lt 0 ]; then backup_age_minutes=0; fi

ac_log INFO "restore-drill: starting isolated project=${PROJECT} port=${DRILL_PORT} generation=${GEN_NAME} source=${DRILL_SOURCE}"

# 1. Start isolated PostgreSQL and restore the verified paired backup.
if ! drill_compose up -d postgres >>"$(ac_log_dir)/restore-drill.log" 2>&1; then
  ac_log ERROR "restore-drill: failed to start isolated PostgreSQL"
  exit 1
fi
for _ in $(seq 1 60); do
  if drill_compose exec -T postgres pg_isready -U aac -d aac >/dev/null 2>&1; then break; fi
  sleep 1
done
if ! drill_compose exec -T postgres pg_isready -U aac -d aac >/dev/null 2>&1; then
  ac_log ERROR "restore-drill: isolated PostgreSQL did not become ready"
  exit 1
fi
if ! drill_compose exec -T postgres pg_restore --clean --if-exists --no-owner --exit-on-error -U aac -d aac < "${BACKUP_DIR}/database.dump" >>"$(ac_log_dir)/restore-drill.log" 2>&1; then
  ac_log ERROR "restore-drill: pg_restore into isolated database failed"
  exit 1
fi
if ! drill_compose run --rm -T --no-deps --entrypoint sh control-plane -c 'find /var/lib/aac/artifacts -mindepth 1 -delete' >>"$(ac_log_dir)/restore-drill.log" 2>&1; then
  ac_log ERROR "restore-drill: failed to clear isolated artifact volume"
  exit 1
fi
if ! drill_compose run --rm -T --no-deps --entrypoint sh control-plane -c 'tar -C /var/lib/aac -xzf -' < "${BACKUP_DIR}/artifacts.tgz" >>"$(ac_log_dir)/restore-drill.log" 2>&1; then
  ac_log ERROR "restore-drill: failed to extract artifacts into isolated volume"
  exit 1
fi

# 2. Start isolated control plane, wait for readiness, measure restore-to-ready.
if ! drill_compose up -d --no-deps control-plane >>"$(ac_log_dir)/restore-drill.log" 2>&1; then
  ac_log ERROR "restore-drill: failed to start isolated control plane"
  exit 1
fi
ready_json=""
for _ in $(seq 1 90); do
  ready_json="$(curl -fsS --max-time 5 "http://127.0.0.1:${DRILL_PORT}/readyz" 2>/dev/null || true)"
  if printf '%s' "$ready_json" | jq -e '.ready == true' >/dev/null 2>&1; then break; fi
  sleep 1
done
if ! printf '%s' "$ready_json" | jq -e '.ready == true' >/dev/null 2>&1; then
  ac_log ERROR "restore-drill: isolated control plane did not become ready"
  exit 1
fi
restore_to_ready_seconds="$(( $(date -u +%s) - DRILL_START_EPOCH ))"

# 3. Verify restored schema, data counts, metadata, and external integration flags.
ac_log INFO "restore-drill: restored and ready in ${restore_to_ready_seconds}s; verifying data and integration boundaries"
if ! schema_max="$(drill_compose exec -T postgres psql -U aac -d aac -At -v ON_ERROR_STOP=1 -c "SELECT COALESCE(MAX(id),0)::text FROM schema_migrations;" 2>>"$(ac_log_dir)/restore-drill.log" | tr -d '[:space:]')"; then
  ac_log ERROR "restore-drill: failed to query restored schema migrations"
  exit 1
fi
expected_pairs=()
for key in schema_migrations_max runs run_events commands audit_log work_items jira_outbox_operations jira_work_item_sync_states publication_requests publication_receipts checkpoints; do
  expected_pairs+=("${key}=$(manifest_get "$key")")
done
counts_ok="true"
counts_json="{}"
for pair in "${expected_pairs[@]}"; do
  key="${pair%%=*}"
  expected="${pair#*=}"
  if [ -z "$expected" ]; then
    ac_log ERROR "restore-drill: manifest is missing expected count ${key}"
    exit 1
  fi
  if [ "$key" = "schema_migrations_max" ]; then
    actual="$schema_max"
    sql="SELECT COALESCE(MAX(id),0)::text FROM schema_migrations;"
  else
    sql="SELECT COUNT(*)::text FROM ${key};"
    if ! actual="$(drill_compose exec -T postgres psql -U aac -d aac -At -v ON_ERROR_STOP=1 -c "$sql" 2>>"$(ac_log_dir)/restore-drill.log" | tr -d '[:space:]')"; then
      ac_log ERROR "restore-drill: failed to query restored count for ${key}"
      exit 1
    fi
  fi
  if [ "$actual" != "$expected" ]; then
    counts_ok="false"
  fi
  counts_json="$(printf '%s' "$counts_json" | jq --arg key "$key" --argjson expected "$expected" --argjson actual "$actual" '.[$key]={expected:$expected,actual:$actual}')"
done
if [ "$counts_ok" != "true" ]; then
  ac_log ERROR "restore-drill: restored counts did not match the backup manifest"
  exit 1
fi
if ! migration_count="$(drill_compose exec -T postgres psql -U aac -d aac -At -v ON_ERROR_STOP=1 -c "SELECT COUNT(*)::text FROM schema_migrations;" 2>>"$(ac_log_dir)/restore-drill.log" | tr -d '[:space:]')"; then
  ac_log ERROR "restore-drill: failed to query restored migration count"
  exit 1
fi
if ! checkpoint_count="$(drill_compose exec -T postgres psql -U aac -d aac -At -v ON_ERROR_STOP=1 -c "SELECT COUNT(*)::text FROM checkpoints;" 2>>"$(ac_log_dir)/restore-drill.log" | tr -d '[:space:]')"; then
  ac_log ERROR "restore-drill: failed to query restored checkpoint count"
  exit 1
fi
if ! checkpoint_artifact_count="$(drill_compose exec -T postgres psql -U aac -d aac -At -v ON_ERROR_STOP=1 -c "SELECT COUNT(*)::text FROM checkpoint_artifacts;" 2>>"$(ac_log_dir)/restore-drill.log" | tr -d '[:space:]')"; then
  ac_log ERROR "restore-drill: failed to query restored checkpoint artifact count"
  exit 1
fi

if ! health_json="$(curl -fsS --max-time 5 "http://127.0.0.1:${DRILL_PORT}/healthz")"; then
  ac_log ERROR "restore-drill: isolated healthz request failed"
  exit 1
fi
if ! printf '%s' "$health_json" | jq -e '.ok == true and .rollout.jiraEnabled == false and .rollout.publishingEnabled == false and .rollout.jiraSyncMode == "disabled"' >/dev/null 2>&1; then
  ac_log ERROR "restore-drill: isolated rollout flags are not all disabled"
  exit 1
fi

anon_runs="$(curl -sS --max-time 5 -o /dev/null -w '%{http_code}' "http://127.0.0.1:${DRILL_PORT}/api/runs")"
anon_audit="$(curl -sS --max-time 5 -o /dev/null -w '%{http_code}' "http://127.0.0.1:${DRILL_PORT}/api/audit")"
anon_metrics="$(curl -sS --max-time 5 -o /dev/null -w '%{http_code}' "http://127.0.0.1:${DRILL_PORT}/api/metrics")"
anon_checkpoint="$(curl -sS --max-time 5 -o /dev/null -w '%{http_code}' "http://127.0.0.1:${DRILL_PORT}/api/runner/checkpoints/00000000-0000-4000-8000-000000000000")"
for code in "$anon_runs" "$anon_audit" "$anon_metrics" "$anon_checkpoint"; do
  if [ "$code" != "401" ]; then
    ac_log ERROR "restore-drill: anonymous route was not denied with 401"
    exit 1
  fi
done

# 4. Decrypt restored encrypted artifacts with the original private key ring.
ac_log INFO "restore-drill: verifying restored artifact decryption with original key ring"
if ! artifact_pre_json="$(drill_compose exec -T control-plane node --input-type=module 2>>"$(ac_log_dir)/restore-drill.log" <<'JS'
import { createHash } from "node:crypto";
import { loadControlPlaneConfigFromEnv, EncryptedArtifactStore, createPool } from "./apps/control-plane/dist/index.js";
const config = loadControlPlaneConfigFromEnv(process.env);
const store = new EncryptedArtifactStore(config.artifactStoreDir, config.artifactEncryptionKeys);
const pool = createPool({ connectionString: config.databaseUrl, ssl: config.databaseSsl });
const pub = await pool.query("SELECT storage_key, bytes, sha256 FROM publication_artifacts ORDER BY storage_key");
const chk = await pool.query("SELECT storage_key, bytes, sha256 FROM checkpoint_artifacts ORDER BY storage_key");
let verified = 0, failed = 0, missing = 0;
for (const row of [...pub.rows, ...chk.rows]) {
  try {
    const data = await store.get(row.storage_key);
    if (!data) { missing += 1; continue; }
    const sha = createHash("sha256").update(data).digest("hex");
    if (data.byteLength === Number(row.bytes) && sha === row.sha256) verified += 1; else failed += 1;
  } catch { failed += 1; }
}
await pool.end();
console.log(JSON.stringify({ publicationArtifacts: pub.rows.length, checkpointArtifacts: chk.rows.length, verified, failed, missing }));
JS
)"; then
  ac_log ERROR "restore-drill: artifact decryption check command failed"
  exit 1
fi
if ! printf '%s' "$artifact_pre_json" | jq -e '.failed == 0 and .missing == 0 and (.publicationArtifacts + .checkpointArtifacts) > 0 and .verified == (.publicationArtifacts + .checkpointArtifacts)' >/dev/null 2>&1; then
  ac_log ERROR "restore-drill: restored artifact decryption verification failed"
  exit 1
fi

# 5. Disposable key rotation: new active key + old key as previous, restart, verify.
OLD_ARTIFACT_KEY="$(env_get ARTIFACT_ENCRYPTION_KEY)"
OLD_PREVIOUS_KEYS="$(env_get ARTIFACT_ENCRYPTION_PREVIOUS_KEYS)"
if [ -z "$OLD_ARTIFACT_KEY" ]; then
  ac_log ERROR "restore-drill: production artifact encryption key is unavailable for drill"
  exit 1
fi
NEW_ARTIFACT_KEY="$(openssl rand -base64 32 | tr -d '\n')"
if [ -n "$OLD_PREVIOUS_KEYS" ]; then
  PREVIOUS_KEYS="${OLD_ARTIFACT_KEY},${OLD_PREVIOUS_KEYS}"
else
  PREVIOUS_KEYS="${OLD_ARTIFACT_KEY}"
fi
cat > "${WORK}/override-rotated.yml" <<EOF
services:
  control-plane:
    environment:
      ARTIFACT_ENCRYPTION_KEY: "${NEW_ARTIFACT_KEY}"
      ARTIFACT_ENCRYPTION_PREVIOUS_KEYS: "${PREVIOUS_KEYS}"
EOF
chmod 600 "${WORK}/override-rotated.yml"
unset OLD_ARTIFACT_KEY OLD_PREVIOUS_KEYS NEW_ARTIFACT_KEY PREVIOUS_KEYS

if ! drill_compose up -d --no-deps --force-recreate control-plane >>"$(ac_log_dir)/restore-drill.log" 2>&1; then
  ac_log ERROR "restore-drill: failed to restart isolated control plane with rotated key ring"
  exit 1
fi
rot_ready=""
for _ in $(seq 1 90); do
  rot_ready="$(curl -fsS --max-time 5 "http://127.0.0.1:${DRILL_PORT}/readyz" 2>/dev/null || true)"
  if printf '%s' "$rot_ready" | jq -e '.ready == true' >/dev/null 2>&1; then break; fi
  sleep 1
done
if ! printf '%s' "$rot_ready" | jq -e '.ready == true' >/dev/null 2>&1; then
  ac_log ERROR "restore-drill: isolated control plane did not become ready after key rotation"
  exit 1
fi

ac_log INFO "restore-drill: restarting isolated control plane with new active key + previous key"
if ! rotation_json="$(drill_compose exec -T control-plane node --input-type=module 2>>"$(ac_log_dir)/restore-drill.log" <<'JS'
import { createHash, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { loadControlPlaneConfigFromEnv, EncryptedArtifactStore, createPool } from "./apps/control-plane/dist/index.js";
const sha = (b) => createHash("sha256").update(b).digest("hex");
const config = loadControlPlaneConfigFromEnv(process.env);
if (config.artifactEncryptionKeys.length < 2) throw new Error("expected previous key in ring");
const [active, ...previous] = config.artifactEncryptionKeys;
const store = new EncryptedArtifactStore(config.artifactStoreDir, config.artifactEncryptionKeys);
const activeOnly = new EncryptedArtifactStore(config.artifactStoreDir, [active]);
const previousOnly = new EncryptedArtifactStore(config.artifactStoreDir, [previous[0]]);
const pool = createPool({ connectionString: config.databaseUrl, ssl: config.databaseSsl });
const row = (await pool.query("SELECT storage_key, bytes, sha256 FROM publication_artifacts ORDER BY storage_key LIMIT 1")).rows[0];
if (!row) throw new Error("no restored publication artifact");
const oldData = await store.get(row.storage_key);
if (!oldData || oldData.byteLength !== Number(row.bytes) || sha(oldData) !== row.sha256) throw new Error("old artifact unreadable with ring");
let oldWithPreviousOnly = false;
try { const d = await previousOnly.get(row.storage_key); oldWithPreviousOnly = !!d && sha(d) === row.sha256; } catch {}
let oldRejectedByActiveOnly = false;
try { await activeOnly.get(row.storage_key); } catch (error) { oldRejectedByActiveOnly = String(error.message).includes("key id is not configured"); }
const probeKey = `checkpoints/drill-${randomUUID()}/probe.aac`;
const payload = Buffer.from("disposable-key-rotation-probe");
await activeOnly.put(probeKey, payload);
const newData = await activeOnly.get(probeKey);
if (!newData || !newData.equals(payload)) throw new Error("new write unreadable with active key");
let newRejectedByPreviousOnly = false;
try { await previousOnly.get(probeKey); } catch (error) { newRejectedByPreviousOnly = String(error.message).includes("key id is not configured"); }
const oldRecord = readFileSync(join(config.artifactStoreDir, row.storage_key));
const newRecord = readFileSync(join(config.artifactStoreDir, probeKey));
const oldKeyId = oldRecord.subarray(4, 12).toString("hex");
const newKeyId = newRecord.subarray(4, 12).toString("hex");
await pool.end();
console.log(JSON.stringify({
  oldArtifactReadableWithRing: true,
  oldArtifactReadableWithPreviousOnly: oldWithPreviousOnly,
  oldArtifactRejectedByNewActiveOnly: oldRejectedByActiveOnly,
  newWriteReadableWithActiveOnly: true,
  newWriteRejectedByOldOnly: newRejectedByPreviousOnly,
  keyIdsDiffer: oldKeyId !== newKeyId
}));
JS
)"; then
  ac_log ERROR "restore-drill: key rotation verification command failed"
  exit 1
fi
if ! printf '%s' "$rotation_json" | jq -e '.oldArtifactReadableWithRing == true and .oldArtifactReadableWithPreviousOnly == true and .oldArtifactRejectedByNewActiveOnly == true and .newWriteReadableWithActiveOnly == true and .newWriteRejectedByOldOnly == true and .keyIdsDiffer == true' >/dev/null 2>&1; then
  ac_log ERROR "restore-drill: disposable key rotation verification failed"
  exit 1
fi

# 6. Cleanup and verify production remained unchanged.
cleanup
# Verify no project container/volume remains and loopback drill port closed.
remaining_containers="$(docker ps -aq --filter "label=com.docker.compose.project=${PROJECT}" 2>/dev/null | wc -l | tr -d '[:space:]')"
remaining_volumes="$(docker volume ls -q --filter "label=com.docker.compose.project=${PROJECT}" 2>/dev/null | wc -l | tr -d '[:space:]')"
port_open="false"
if ss -ltn 2>/dev/null | awk '{print $4}' | grep -qE "[:.]${DRILL_PORT}$"; then port_open="true"; fi
if [ "$remaining_containers" != "0" ] || [ "$remaining_volumes" != "0" ] || [ "$port_open" = "true" ]; then
  ac_log ERROR "restore-drill: disposable resources were not fully cleaned up"
  exit 1
fi
PROD_RUNS_AFTER="$(ac_docker_compose exec -T postgres psql -U aac -d aac -At -v ON_ERROR_STOP=1 -c "SELECT COUNT(*)::text FROM runs;" | tr -d '[:space:]')"
PROD_AUDIT_AFTER="$(ac_docker_compose exec -T postgres psql -U aac -d aac -At -v ON_ERROR_STOP=1 -c "SELECT COUNT(*)::text FROM audit_log;" | tr -d '[:space:]')"
PROD_RECEIPTS_AFTER="$(ac_docker_compose exec -T postgres psql -U aac -d aac -At -v ON_ERROR_STOP=1 -c "SELECT COUNT(*)::text FROM publication_receipts;" | tr -d '[:space:]')"
PROD_ACTIVE_RUNS_AFTER="$(ac_docker_compose exec -T postgres psql -U aac -d aac -At -v ON_ERROR_STOP=1 -c "SELECT COUNT(*)::text FROM runs WHERE ended_at IS NULL;" | tr -d '[:space:]')"
PROD_ACTIVE_WORK_AFTER="$(ac_docker_compose exec -T postgres psql -U aac -d aac -At -v ON_ERROR_STOP=1 -c "SELECT COUNT(*)::text FROM work_items WHERE active;" | tr -d '[:space:]')"
if [ "$PROD_RUNS_BEFORE" != "$PROD_RUNS_AFTER" ] || [ "$PROD_AUDIT_BEFORE" != "$PROD_AUDIT_AFTER" ] || \
   [ "$PROD_RECEIPTS_BEFORE" != "$PROD_RECEIPTS_AFTER" ] || [ "$PROD_ACTIVE_RUNS_BEFORE" != "$PROD_ACTIVE_RUNS_AFTER" ] || \
   [ "$PROD_ACTIVE_WORK_BEFORE" != "$PROD_ACTIVE_WORK_AFTER" ]; then
  ac_log ERROR "restore-drill: production database counts changed during drill"
  exit 1
fi
prod_health="$(curl -fsS --max-time 10 "${AAC_PUBLIC_HEALTH_URL:-https://console.acastillo.dev/healthz}" | jq -r '.ok // false' 2>/dev/null || printf 'false')"
prod_ready="$(curl -fsS --max-time 10 "${AAC_PUBLIC_READY_URL:-https://console.acastillo.dev/readyz}" | jq -r '.ready // false' 2>/dev/null || printf 'false')"
if [ "$prod_health" != "true" ] || [ "$prod_ready" != "true" ]; then
  ac_log ERROR "restore-drill: production health/readiness check failed after drill"
  exit 1
fi

end_epoch="$(date -u +%s)"
total_seconds="$(( end_epoch - DRILL_START_EPOCH ))"
ac_write_private_json "${STATE}/restore-drill-last-result.json" "$(jq -n \
  --arg timestamp "$(ac_timestamp)" \
  --arg source "$DRILL_SOURCE" \
  --arg offhostBackend "$OFFHOST_BACKEND" \
  --arg offhostArchive "$OFFHOST_ARCHIVE" \
  --arg offhostArchiveSha256 "$OFFHOST_SHA256" \
  --arg generation "$GEN_NAME" \
  --arg backupUtc "$backup_utc" \
  --argjson backupAgeAtStartMinutes "$backup_age_minutes" \
  --argjson restoreToReadySeconds "$restore_to_ready_seconds" \
  --argjson totalDrillSeconds "$total_seconds" \
  --argjson rpoTargetHours 24 \
  --argjson rtoTargetHours 4 \
  --argjson schemaMax "$schema_max" \
  --argjson migrationCount "$migration_count" \
  --argjson counts "$counts_json" \
  --argjson checkpointCount "$checkpoint_count" \
  --argjson checkpointArtifactCount "$checkpoint_artifact_count" \
  --argjson artifactDecryption "$artifact_pre_json" \
  --argjson keyRotation "$rotation_json" \
  --argjson anonRuns "$anon_runs" \
  --argjson anonAudit "$anon_audit" \
  --argjson anonMetrics "$anon_metrics" \
  --argjson anonCheckpoint "$anon_checkpoint" \
  --arg clearedContainerCount "$remaining_containers" \
  --arg clearedVolumeCount "$remaining_volumes" \
  --argjson portClosed "$( [ "$port_open" = "false" ] && printf true || printf false )" \
  --arg productionsHealth "$prod_health" \
  --arg productionReady "$prod_ready" \
  '{timestamp:$timestamp,source:$source,generation:$generation,backupUtc:$backupUtc,backupAgeAtStartMinutes:$backupAgeAtStartMinutes,restoreToReadySeconds:$restoreToReadySeconds,totalDrillSeconds:$totalDrillSeconds,rpoTargetHours:$rpoTargetHours,rtoTargetHours:$rtoTargetHours,schemaMax:$schemaMax,migrationCount:$migrationCount,counts:$counts,checkpointCount:$checkpointCount,checkpointArtifactCount:$checkpointArtifactCount,artifactDecryption:$artifactDecryption,keyRotation:$keyRotation,anonymousDenial:{runs:$anonRuns,audit:$anonAudit,metrics:$anonMetrics,runnerCheckpoint:$anonCheckpoint},cleanup:{containers:$clearedContainerCount,volumes:$clearedVolumeCount,portClosed:$portClosed},productionHealth:$productionsHealth,productionReady:$productionReady,status:"ok"} + (if $source == "offhost" then {offhostBackend:$offhostBackend,offhostArchive:$offhostArchive,offhostArchiveSha256:$offhostArchiveSha256} else {} end)')"

ac_log INFO "restore-drill: succeeded source=${DRILL_SOURCE} generation=${GEN_NAME} restoreToReadySeconds=${restore_to_ready_seconds} backupAgeMinutes=${backup_age_minutes} artifactsVerified=$(printf '%s' "$artifact_pre_json" | jq -r '.verified')"
printf '%s\n' "$(jq -c . "${STATE}/restore-drill-last-result.json")"
