#!/usr/bin/env bash
set -euo pipefail

# Encrypt one verified paired backup generation (GPG AES-256) and copy it to
# the approved off-host destination (SSH or S3-compatible object storage such
# as Cloudflare R2 / Backblaze B2). Disabled by default for the documented
# local-only interim. Never prints credentials or encryption key material.
# Usage: scripts/ops/offhost-copy.sh <generation-dir>

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=common.sh
. "${SCRIPT_DIR}/common.sh"

GEN_DIR="${1:-}"
if [ -z "$GEN_DIR" ] || [ ! -d "$GEN_DIR" ]; then
  ac_log ERROR "offhost-copy: generation directory is missing"
  exit 1
fi
GEN_DIR="$(cd "$GEN_DIR" && pwd)"

STATE="$(ac_state_dir)"
gen_name="$(basename "$GEN_DIR")"
if [ "${AAC_OFFHOST_ENABLED:-false}" != "true" ]; then
  ac_log WARN "offhost-copy: disabled (local-only interim); generation remains on this host"
  ac_write_private_json "${STATE}/offhost-last-skipped.json" "$(jq -n \
    --arg timestamp "$(ac_timestamp)" \
    --arg generation "$gen_name" \
    '{timestamp:$timestamp,generation:$generation,status:"disabled"}')"
  exit 0
fi

START_EPOCH="$(date -u +%s)"
BACKEND="${AAC_OFFHOST_BACKEND:-ssh}"
STAGE="config"
tmp_dir=""

cleanup() {
  if [ -n "$tmp_dir" ] && [ -d "$tmp_dir" ]; then
    rm -rf -- "$tmp_dir"
  fi
}

on_error() {
  local rc=$?
  local duration="$(( $(date -u +%s) - START_EPOCH ))"
  ac_write_private_json "${STATE}/offhost-last-failure.json" "$(jq -n \
    --arg timestamp "$(ac_timestamp)" \
    --arg backend "$BACKEND" \
    --arg stage "$STAGE" \
    --arg generation "$gen_name" \
    --argjson exitCode "$rc" \
    --argjson durationSeconds "$duration" \
    '{timestamp:$timestamp,backend:$backend,stage:$stage,generation:$generation,exitCode:$exitCode,durationSeconds:$durationSeconds,status:"failed"}')" || true
  exit "$rc"
}

trap cleanup EXIT
trap on_error ERR

fail() {
  ac_log ERROR "offhost-copy: $*"
  return 1
}

if [ "$gen_name" = "." ] || [ "$gen_name" = ".." ] || ! [[ "$gen_name" =~ ^[A-Za-z0-9._-]{1,128}$ ]]; then
  fail "invalid generation directory name"
fi

pass_file="${AAC_BACKUP_PASSPHRASE_FILE:-/home/acastillo/.config/agent-actions-console/secrets/backup-passphrase}"
keep_days="${AAC_BACKUP_OFFHOST_KEEP_DAYS:-30}"

if ! ac_is_uint "$keep_days" || [ "$keep_days" -lt 1 ] || [ "$keep_days" -gt 3650 ]; then
  fail "invalid off-host retention days"
fi
if [ ! -f "$pass_file" ] || [ "$(ac_file_mode "$pass_file")" != "600" ] || [ ! -s "$pass_file" ]; then
  fail "backup passphrase file missing, empty, or not mode 600"
fi
if ! command -v gpg >/dev/null 2>&1; then
  fail "required tool gpg is not installed"
fi

case "$BACKEND" in
  ssh)
    user="${AAC_OFFHOST_SSH_USER:-}"
    host="${AAC_OFFHOST_SSH_HOST:-}"
    port="${AAC_OFFHOST_SSH_PORT:-22}"
    remote_dir="${AAC_OFFHOST_REMOTE_DIR:-}"
    key_file="${AAC_OFFHOST_SSH_KEY:-/home/acastillo/.config/agent-actions-console/offhost_ed25519}"
    known_hosts="${AAC_OFFHOST_KNOWN_HOSTS:-/home/acastillo/.config/agent-actions-console/known_hosts_offhost}"

    if [ -z "$user" ] || [ -z "$host" ] || [ -z "$remote_dir" ] || \
       [[ "$user" == *CHANGE_ME* ]] || [[ "$host" == *CHANGE_ME* ]] || [[ "$remote_dir" == *CHANGE_ME* ]]; then
      fail "off-host SSH destination is not configured"
    fi
    if ! [[ "$user" =~ ^[A-Za-z0-9._-]{1,64}$ ]]; then
      fail "invalid SSH user"
    fi
    if ! [[ "$host" =~ ^[A-Za-z0-9._:-]{1,255}$ ]]; then
      fail "invalid SSH host"
    fi
    if ! [[ "$port" =~ ^[0-9]{1,5}$ ]] || [ "$port" -lt 1 ] || [ "$port" -gt 65535 ]; then
      fail "invalid SSH port"
    fi
    if ! [[ "$remote_dir" =~ ^/[A-Za-z0-9._/-]{1,400}$ ]] || [[ "/${remote_dir}/" == *"/../"* ]]; then
      fail "invalid remote directory"
    fi
    if [ ! -f "$key_file" ] || [ "$(ac_file_mode "$key_file")" != "600" ]; then
      fail "SSH key missing or not mode 600"
    fi
    if ! command -v ssh >/dev/null 2>&1; then
      fail "required tool ssh is not installed"
    fi
    ac_ensure_dir "$(dirname "$known_hosts")"
    touch "$known_hosts"
    chmod 600 "$known_hosts"
    ;;
  s3)
    s3_endpoint="${AAC_OFFHOST_S3_ENDPOINT:-}"
    s3_bucket="${AAC_OFFHOST_S3_BUCKET:-}"
    s3_prefix="${AAC_OFFHOST_S3_PREFIX-agent-actions-console}"
    s3_region="${AAC_OFFHOST_S3_REGION:-auto}"
    s3_creds_file="${AAC_OFFHOST_S3_CREDENTIALS_FILE:-/home/acastillo/.config/agent-actions-console/secrets/offhost-s3.env}"
    s3_addr_style="${AAC_OFFHOST_S3_ADDRESSING_STYLE:-path}"

    if [ -z "$s3_endpoint" ] || [ -z "$s3_bucket" ] || \
       [[ "$s3_endpoint" == *CHANGE_ME* ]] || [[ "$s3_bucket" == *CHANGE_ME* ]] || \
       [[ "$s3_prefix" == *CHANGE_ME* ]] || [[ "$s3_region" == *CHANGE_ME* ]]; then
      fail "off-host S3 destination is not configured"
    fi
    case "$s3_endpoint" in
      https://*|http://127.0.0.1:*|http://127.0.0.1|http://localhost:*|http://localhost) ;;
      *) fail "S3 endpoint must use HTTPS (or loopback HTTP for local tests)" ;;
    esac
    if ! [[ "$s3_bucket" =~ ^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$ ]] || [[ "$s3_bucket" == *".."* ]]; then
      fail "invalid S3 bucket name"
    fi
    s3_prefix="${s3_prefix%/}"
    if [ -n "$s3_prefix" ]; then
      if [[ "$s3_prefix" == /* ]] || [[ "/${s3_prefix}/" == *"/../"* ]] || ! [[ "$s3_prefix" =~ ^[A-Za-z0-9._/-]{1,200}$ ]]; then
        fail "invalid S3 prefix"
      fi
    fi
    if ! [[ "$s3_region" =~ ^[a-z0-9-]{1,64}$ ]]; then
      fail "invalid S3 region"
    fi
    if [ "$s3_addr_style" != "path" ] && [ "$s3_addr_style" != "virtual" ]; then
      fail "invalid S3 addressing style"
    fi
    if [ ! -f "$s3_creds_file" ] || [ "$(ac_file_mode "$s3_creds_file")" != "600" ] || [ ! -s "$s3_creds_file" ]; then
      fail "S3 credentials file missing, empty, or not mode 600"
    fi
    if ! command -v python3 >/dev/null 2>&1; then
      fail "required tool python3 is not installed"
    fi
    if [ ! -f "${SCRIPT_DIR}/s3-sigv4.py" ]; then
      fail "required helper scripts/ops/s3-sigv4.py is missing"
    fi
    ;;
  *)
    fail "unsupported AAC_OFFHOST_BACKEND '${BACKEND}' (expected ssh or s3)"
    ;;
esac

STAGE="encrypt"
archive_name="agent-actions-console-${gen_name}.tar.gz.gpg"
manifest_name="${archive_name}.sha256"
tmp_dir="$(mktemp -d "${STATE}/offhost.XXXXXX")"
chmod 700 "$tmp_dir"
archive="${tmp_dir}/${archive_name}"
sha_manifest="${tmp_dir}/${manifest_name}"

if ! tar -C "$(dirname "$GEN_DIR")" -czf - "$gen_name" | \
  gpg --batch --yes --quiet --pinentry-mode loopback --passphrase-file "$pass_file" \
    --symmetric --cipher-algo AES256 --s2k-mode 3 --s2k-digest-algo SHA512 --s2k-count 65011712 \
    --output "$archive"; then
  fail "archive encryption failed"
fi
chmod 600 "$archive"

STAGE="self-check"
if ! gpg --batch --quiet --pinentry-mode loopback --passphrase-file "$pass_file" \
  --decrypt "$archive" | tar -tzf - >/dev/null 2>&1; then
  fail "encrypted archive self-check failed"
fi
local_sha="$(ac_sha256 "$archive")"
size_bytes="$(stat -c '%s' "$archive")"
printf '%s  %s\n' "$local_sha" "$archive_name" > "$sha_manifest"
chmod 600 "$sha_manifest"

pruned_remote=0

if [ "$BACKEND" = "ssh" ]; then
  STAGE="upload"
  ssh_opts=(-i "$key_file" -p "$port" -o BatchMode=yes -o IdentitiesOnly=yes \
    -o StrictHostKeyChecking=accept-new -o "UserKnownHostsFile=${known_hosts}" \
    -o ConnectTimeout=15 -o ServerAliveInterval=15 -o ServerAliveCountMax=4)
  target="${user}@${host}"
  if ! ssh "${ssh_opts[@]}" "$target" "umask 077; mkdir -p -- '${remote_dir}' && chmod 700 -- '${remote_dir}'" >/dev/null 2>&1; then
    fail "unable to prepare remote destination"
  fi
  if ! ssh "${ssh_opts[@]}" "$target" "umask 077; cat > '${remote_dir}/${archive_name}.tmp'" < "$archive"; then
    fail "archive upload failed"
  fi
  if ! ssh "${ssh_opts[@]}" "$target" "umask 077; cat > '${remote_dir}/${manifest_name}.tmp'" < "$sha_manifest"; then
    fail "checksum manifest upload failed"
  fi

  STAGE="verify"
  remote_check="$(ssh "${ssh_opts[@]}" "$target" "
    chmod 600 -- '${remote_dir}/${archive_name}.tmp' '${remote_dir}/${manifest_name}.tmp' &&
    sha256sum -- '${remote_dir}/${archive_name}.tmp' | awk '{print \$1}' &&
    cat -- '${remote_dir}/${manifest_name}.tmp'
  " 2>/dev/null || true)"
  remote_sha="$(printf '%s\n' "$remote_check" | sed -n '1p')"
  remote_manifest_line="$(printf '%s\n' "$remote_check" | sed -n '2p')"
  if [ -z "$remote_sha" ] || [ "$remote_sha" != "$local_sha" ] || \
     [ "$remote_manifest_line" != "${local_sha}  ${archive_name}" ]; then
    ssh "${ssh_opts[@]}" "$target" "rm -f -- '${remote_dir}/${archive_name}.tmp' '${remote_dir}/${manifest_name}.tmp'" >/dev/null 2>&1 || true
    fail "remote checksum verification failed"
  fi
  if ! ssh "${ssh_opts[@]}" "$target" "
    mv -f -- '${remote_dir}/${archive_name}.tmp' '${remote_dir}/${archive_name}' &&
    mv -f -- '${remote_dir}/${manifest_name}.tmp' '${remote_dir}/${manifest_name}' &&
    chmod 600 -- '${remote_dir}/${archive_name}' '${remote_dir}/${manifest_name}'
  " >/dev/null 2>&1; then
    fail "failed to finalize remote backup files"
  fi

  STAGE="prune"
  pruned_raw="$(ssh "${ssh_opts[@]}" "$target" "
    pruned=0
    for f in '${remote_dir}'/agent-actions-console-[0-9][0-9][0-9][0-9][0-9][0-9][0-9][0-9]T[0-9][0-9][0-9][0-9][0-9][0-9]Z.tar.gz.gpg; do
      [ -f \"\$f\" ] || continue
      base=\$(basename \"\$f\")
      [ \"\$base\" = '${archive_name}' ] && continue
      if [ -n \"\$(find \"\$f\" -maxdepth 0 -mtime +${keep_days} 2>/dev/null)\" ]; then
        rm -f -- \"\$f\" \"\${f}.sha256\"
        pruned=\$((pruned + 1))
      fi
    done
    printf '%s\n' \"\$pruned\"
  " 2>/dev/null || printf '0')"
  if ac_is_uint "$pruned_raw"; then
    pruned_remote="$pruned_raw"
  fi
else
  s3_run() {
    AAC_OFFHOST_S3_ENDPOINT="$s3_endpoint" \
    AAC_OFFHOST_S3_BUCKET="$s3_bucket" \
    AAC_OFFHOST_S3_REGION="$s3_region" \
    AAC_OFFHOST_S3_CREDENTIALS_FILE="$s3_creds_file" \
    AAC_OFFHOST_S3_ADDRESSING_STYLE="$s3_addr_style" \
      python3 "${SCRIPT_DIR}/s3-sigv4.py" "$@"
  }

  if [ -n "$s3_prefix" ]; then
    s3_key="${s3_prefix}/${archive_name}"
    s3_sha_key="${s3_prefix}/${manifest_name}"
    s3_list_prefix="${s3_prefix}/agent-actions-console-"
  else
    s3_key="${archive_name}"
    s3_sha_key="${manifest_name}"
    s3_list_prefix="agent-actions-console-"
  fi

  STAGE="upload"
  if ! s3_run put "$s3_key" "$archive" --content-type "application/octet-stream" --meta-sha256 "$local_sha"; then
    fail "S3 archive upload failed"
  fi
  if ! s3_run put "$s3_sha_key" "$sha_manifest" --content-type "text/plain"; then
    fail "S3 checksum manifest upload failed"
  fi

  STAGE="verify"
  if ! head_json="$(s3_run head "$s3_key")"; then
    fail "S3 remote HEAD verification failed"
  fi
  remote_len="$(printf '%s' "$head_json" | jq -r '.contentLength // -1')"
  remote_meta_sha="$(printf '%s' "$head_json" | jq -r '.sha256Meta // ""')"
  if [ "$remote_len" != "$size_bytes" ] || [ "$remote_meta_sha" != "$local_sha" ]; then
    fail "S3 remote size or metadata checksum mismatch"
  fi
  remote_manifest_path="${tmp_dir}/remote.sha256"
  if ! s3_run get "$s3_sha_key" "$remote_manifest_path"; then
    fail "S3 remote manifest read-back failed"
  fi
  remote_manifest_line="$(tr -d '\r\n' < "$remote_manifest_path")"
  if [ "$remote_manifest_line" != "${local_sha}  ${archive_name}" ]; then
    fail "S3 remote checksum manifest mismatch"
  fi
  if ! s3_run verify-sha256 "$s3_key" "$local_sha" >/dev/null; then
    fail "S3 remote archive SHA-256 verification failed"
  fi

  STAGE="prune"
  if list_json="$(s3_run list "$s3_list_prefix" 2>/dev/null)"; then
    list_file="${tmp_dir}/list.json"
    printf '%s\n' "$list_json" > "$list_file"
    chmod 600 "$list_file"
    prune_plan="$(python3 - "$s3_prefix" "$gen_name" "$keep_days" "$list_file" <<'PY'
import datetime as dt
import json
import pathlib
import re
import sys

prefix = sys.argv[1]
current_gen = sys.argv[2]
keep_days = int(sys.argv[3])
items = json.loads(pathlib.Path(sys.argv[4]).read_text(encoding="utf-8") or "[]")
prefix_part = f"{prefix}/" if prefix else ""
pat = re.compile(
    r"^" + re.escape(prefix_part) + r"agent-actions-console-([0-9]{8}T[0-9]{6}Z)\.tar\.gz\.gpg(\.sha256)?$"
)
cutoff = dt.datetime.now(dt.timezone.utc) - dt.timedelta(days=keep_days)
delete_keys = []
for item in items:
    key = str(item.get("key", ""))
    match = pat.match(key)
    if not match:
        continue
    gen = match.group(1)
    if gen == current_gen:
        continue
    try:
        gen_dt = dt.datetime.strptime(gen, "%Y%m%dT%H%M%SZ").replace(tzinfo=dt.timezone.utc)
    except ValueError:
        continue
    if gen_dt < cutoff:
        delete_keys.append(key)
print(json.dumps({"keys": delete_keys}))
PY
    )" || prune_plan='{"keys":[]}'

    delete_failures=0
    while IFS= read -r del_key; do
      [ -n "$del_key" ] || continue
      if s3_run delete "$del_key" >/dev/null 2>&1; then
        if [[ "$del_key" == *.tar.gz.gpg ]]; then
          pruned_remote=$((pruned_remote + 1))
        fi
      else
        delete_failures=$((delete_failures + 1))
      fi
    done < <(printf '%s' "$prune_plan" | jq -r '.keys[]')
    if [ "$delete_failures" -gt 0 ]; then
      ac_log WARN "offhost-copy: S3 remote retention failed to delete ${delete_failures} expired object(s)"
    fi
  else
    ac_log WARN "offhost-copy: S3 remote listing for retention pruning failed; skipping remote prune"
  fi
fi

STAGE="state"
duration="$(( $(date -u +%s) - START_EPOCH ))"
ac_write_private_json "${STATE}/offhost-last-success.json" "$(jq -n \
  --arg timestamp "$(ac_timestamp)" \
  --arg backend "$BACKEND" \
  --arg generation "$gen_name" \
  --arg archive "$archive_name" \
  --arg sha256 "$local_sha" \
  --argjson bytes "$size_bytes" \
  --argjson prunedRemote "$pruned_remote" \
  --argjson durationSeconds "$duration" \
  '{timestamp:$timestamp,backend:$backend,generation:$generation,archive:$archive,sha256:$sha256,bytes:$bytes,prunedRemote:$prunedRemote,durationSeconds:$durationSeconds,status:"ok"}')"
rm -f "${STATE}/offhost-last-failure.json" 2>/dev/null || true
trap - ERR
ac_log INFO "offhost-copy: encrypted generation copied and checksum-verified backend=${BACKEND} bytes=${size_bytes} prunedRemote=${pruned_remote} durationSeconds=${duration}"
