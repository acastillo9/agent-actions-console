#!/usr/bin/env bash
set -euo pipefail

# Encrypt one verified paired backup generation and copy it to the approved
# separate SSH host. Disabled by default for the documented local-only interim.
# Never prints credentials or encryption key material.
# Usage: scripts/ops/offhost-copy.sh <generation-dir>

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=common.sh
. "${SCRIPT_DIR}/common.sh"

GEN_DIR="${1:-}"
if [ -z "$GEN_DIR" ] || [ ! -d "$GEN_DIR" ]; then
  ac_log ERROR "offhost-copy: generation directory is missing"
  exit 1
fi

STATE="$(ac_state_dir)"
if [ "${AAC_OFFHOST_ENABLED:-false}" != "true" ]; then
  ac_log WARN "offhost-copy: disabled (local-only interim); generation remains on this host"
  gen_name="$(basename "$GEN_DIR")"
  ac_write_private_json "${STATE}/offhost-last-skipped.json" "$(jq -n \
    --arg timestamp "$(ac_timestamp)" \
    --arg generation "$gen_name" \
    '{timestamp:$timestamp,generation:$generation,status:"disabled"}')"
  exit 0
fi

user="${AAC_OFFHOST_SSH_USER:-}"
host="${AAC_OFFHOST_SSH_HOST:-}"
port="${AAC_OFFHOST_SSH_PORT:-22}"
remote_dir="${AAC_OFFHOST_REMOTE_DIR:-}"
key_file="${AAC_OFFHOST_SSH_KEY:-/home/acastillo/.config/agent-actions-console/offhost_ed25519}"
known_hosts="${AAC_OFFHOST_KNOWN_HOSTS:-/home/acastillo/.config/agent-actions-console/known_hosts_offhost}"
pass_file="${AAC_BACKUP_PASSPHRASE_FILE:-/home/acastillo/.config/agent-actions-console/secrets/backup-passphrase}"
keep_days="${AAC_BACKUP_OFFHOST_KEEP_DAYS:-30}"

if [ -z "$user" ] || [ -z "$host" ] || [ -z "$remote_dir" ] || \
   [[ "$user" == *CHANGE_ME* ]] || [[ "$host" == *CHANGE_ME* ]] || [[ "$remote_dir" == *CHANGE_ME* ]]; then
  ac_log ERROR "offhost-copy: off-host destination is not configured"
  exit 1
fi
if ! [[ "$user" =~ ^[A-Za-z0-9._-]{1,64}$ ]]; then
  ac_log ERROR "offhost-copy: invalid SSH user"
  exit 1
fi
if ! [[ "$host" =~ ^[A-Za-z0-9._:-]{1,255}$ ]]; then
  ac_log ERROR "offhost-copy: invalid SSH host"
  exit 1
fi
if ! [[ "$port" =~ ^[0-9]{1,5}$ ]] || [ "$port" -lt 1 ] || [ "$port" -gt 65535 ]; then
  ac_log ERROR "offhost-copy: invalid SSH port"
  exit 1
fi
if ! [[ "$remote_dir" =~ ^/[A-Za-z0-9._/-]{1,400}$ ]] || [[ "/${remote_dir}/" == *"/../"* ]]; then
  ac_log ERROR "offhost-copy: invalid remote directory"
  exit 1
fi
if ! ac_is_uint "$keep_days" || [ "$keep_days" -lt 1 ] || [ "$keep_days" -gt 3650 ]; then
  ac_log ERROR "offhost-copy: invalid off-host retention days"
  exit 1
fi
if [ ! -f "$key_file" ] || [ "$(ac_file_mode "$key_file")" != "600" ]; then
  ac_log ERROR "offhost-copy: SSH key missing or not mode 600"
  exit 1
fi
if [ ! -f "$pass_file" ] || [ "$(ac_file_mode "$pass_file")" != "600" ] || [ ! -s "$pass_file" ]; then
  ac_log ERROR "offhost-copy: backup passphrase file missing, empty, or not mode 600"
  exit 1
fi
for tool in gpg ssh; do
  if ! command -v "$tool" >/dev/null 2>&1; then
    ac_log ERROR "offhost-copy: required tool ${tool} is not installed"
    exit 1
  fi
done
ac_ensure_dir "$(dirname "$known_hosts")"
touch "$known_hosts"
chmod 600 "$known_hosts"

start_epoch="$(date -u +%s)"
gen_name="$(basename "$GEN_DIR")"
archive_name="agent-actions-console-${gen_name}.tar.gz.gpg"
tmp_dir="$(mktemp -d "${STATE}/offhost.XXXXXX")"
cleanup() { rm -rf -- "$tmp_dir"; }
trap cleanup EXIT
archive="${tmp_dir}/${archive_name}"

if ! tar -C "$(dirname "$GEN_DIR")" -czf - "$gen_name" | \
  gpg --batch --yes --quiet --pinentry-mode loopback --passphrase-file "$pass_file" \
    --symmetric --cipher-algo AES256 --s2k-mode 3 --s2k-digest-algo SHA512 --s2k-count 65011712 \
    --output "$archive"; then
  ac_log ERROR "offhost-copy: archive encryption failed"
  exit 1
fi
chmod 600 "$archive"
if ! gpg --batch --quiet --pinentry-mode loopback --passphrase-file "$pass_file" \
  --decrypt "$archive" | tar -tzf - >/dev/null 2>&1; then
  ac_log ERROR "offhost-copy: encrypted archive self-check failed"
  exit 1
fi

ssh_opts=(-i "$key_file" -p "$port" -o BatchMode=yes -o IdentitiesOnly=yes \
  -o StrictHostKeyChecking=accept-new -o "UserKnownHostsFile=${known_hosts}" \
  -o ConnectTimeout=15 -o ServerAliveInterval=15 -o ServerAliveCountMax=4)
target="${user}@${host}"
if ! ssh "${ssh_opts[@]}" "$target" "umask 077; mkdir -p -- '${remote_dir}' && chmod 700 -- '${remote_dir}'" >/dev/null 2>&1; then
  ac_log ERROR "offhost-copy: unable to prepare remote destination"
  exit 1
fi
if ! ssh "${ssh_opts[@]}" "$target" "umask 077; cat > '${remote_dir}/${archive_name}.tmp'" < "$archive"; then
  ac_log ERROR "offhost-copy: upload failed"
  exit 1
fi
remote_sha="$(ssh "${ssh_opts[@]}" "$target" "mv -f -- '${remote_dir}/${archive_name}.tmp' '${remote_dir}/${archive_name}' && sha256sum -- '${remote_dir}/${archive_name}' | awk '{print \$1}'" 2>/dev/null || true)"
local_sha="$(ac_sha256 "$archive")"
if [ -z "$remote_sha" ] || [ "$remote_sha" != "$local_sha" ]; then
  ac_log ERROR "offhost-copy: remote checksum verification failed"
  exit 1
fi

ssh "${ssh_opts[@]}" "$target" "find '${remote_dir}' -maxdepth 1 -type f -name 'agent-actions-console-*.tar.gz.gpg' -mtime +${keep_days} -delete" >/dev/null 2>&1 || true

duration="$(( $(date -u +%s) - start_epoch ))"
size_bytes="$(stat -c '%s' "$archive")"
ac_write_private_json "${STATE}/offhost-last-success.json" "$(jq -n \
  --arg timestamp "$(ac_timestamp)" \
  --arg generation "$gen_name" \
  --arg archive "$archive_name" \
  --argjson bytes "$size_bytes" \
  --argjson durationSeconds "$duration" \
  '{timestamp:$timestamp,generation:$generation,archive:$archive,bytes:$bytes,durationSeconds:$durationSeconds,status:"ok"}')"
rm -f "${STATE}/offhost-last-failure.json" 2>/dev/null || true
ac_log INFO "offhost-copy: encrypted generation copied and checksum-verified bytes=${size_bytes} durationSeconds=${duration}"
