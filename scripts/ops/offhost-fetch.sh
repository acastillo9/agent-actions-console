#!/usr/bin/env bash
set -euo pipefail

# Fetch, checksum-verify, GPG-decrypt, safely extract, and validate an encrypted
# off-host paired backup generation (S3-compatible or SSH) into a private directory.
# Never prints credentials, passphrases, or secret content.
# Usage: scripts/ops/offhost-fetch.sh --out-dir <dir> [--generation <UTC-or-archive>]

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=common.sh
. "${SCRIPT_DIR}/common.sh"

usage() {
  printf '%s\n' "Usage: scripts/ops/offhost-fetch.sh --out-dir <dir> [--generation <YYYYMMDDTHHMMSSZ|archive-name>]" >&2
  exit 2
}

OUT_DIR=""
REQ_GEN=""

while [ "$#" -gt 0 ]; do
  case "$1" in
    --out-dir)
      [ "$#" -ge 2 ] || usage
      OUT_DIR="$2"
      shift 2
      ;;
    --generation)
      [ "$#" -ge 2 ] || usage
      REQ_GEN="$2"
      shift 2
      ;;
    *)
      usage
      ;;
  esac
done

if [ -z "$OUT_DIR" ]; then
  usage
fi

BACKEND="${AAC_OFFHOST_BACKEND:-ssh}"
pass_file="${AAC_BACKUP_PASSPHRASE_FILE:-/home/acastillo/.config/agent-actions-console/secrets/backup-passphrase}"

if [ ! -f "$pass_file" ] || [ "$(ac_file_mode "$pass_file")" != "600" ] || [ ! -s "$pass_file" ]; then
  ac_log ERROR "offhost-fetch: backup passphrase file missing, empty, or not mode 600"
  exit 1
fi
for tool in gpg python3 jq; do
  if ! command -v "$tool" >/dev/null 2>&1; then
    ac_log ERROR "offhost-fetch: required tool ${tool} is not installed"
    exit 1
  fi
done

if [ -n "$REQ_GEN" ]; then
  if [[ "$REQ_GEN" =~ ^agent-actions-console-([0-9]{8}T[0-9]{6}Z)\.tar\.gz\.gpg$ ]]; then
    REQ_GEN="${BASH_REMATCH[1]}"
  elif ! [[ "$REQ_GEN" =~ ^[0-9]{8}T[0-9]{6}Z$ ]]; then
    ac_log ERROR "offhost-fetch: invalid generation identifier"
    exit 1
  fi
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
      ac_log ERROR "offhost-fetch: off-host SSH destination is not configured"
      exit 1
    fi
    if ! [[ "$user" =~ ^[A-Za-z0-9._-]{1,64}$ ]]; then
      ac_log ERROR "offhost-fetch: invalid SSH user"
      exit 1
    fi
    if ! [[ "$host" =~ ^[A-Za-z0-9._:-]{1,255}$ ]]; then
      ac_log ERROR "offhost-fetch: invalid SSH host"
      exit 1
    fi
    if ! [[ "$port" =~ ^[0-9]{1,5}$ ]] || [ "$port" -lt 1 ] || [ "$port" -gt 65535 ]; then
      ac_log ERROR "offhost-fetch: invalid SSH port"
      exit 1
    fi
    if ! [[ "$remote_dir" =~ ^/[A-Za-z0-9._/-]{1,400}$ ]] || [[ "/${remote_dir}/" == *"/../"* ]]; then
      ac_log ERROR "offhost-fetch: invalid remote directory"
      exit 1
    fi
    if [ ! -f "$key_file" ] || [ "$(ac_file_mode "$key_file")" != "600" ]; then
      ac_log ERROR "offhost-fetch: SSH key missing or not mode 600"
      exit 1
    fi
    if ! command -v ssh >/dev/null 2>&1; then
      ac_log ERROR "offhost-fetch: required tool ssh is not installed"
      exit 1
    fi
    ac_ensure_dir "$(dirname "$known_hosts")"
    touch "$known_hosts"
    chmod 600 "$known_hosts"
    ssh_opts=(-i "$key_file" -p "$port" -o BatchMode=yes -o IdentitiesOnly=yes \
      -o StrictHostKeyChecking=accept-new -o "UserKnownHostsFile=${known_hosts}" \
      -o ConnectTimeout=15 -o ServerAliveInterval=15 -o ServerAliveCountMax=4)
    target="${user}@${host}"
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
      ac_log ERROR "offhost-fetch: off-host S3 destination is not configured"
      exit 1
    fi
    case "$s3_endpoint" in
      https://*|http://127.0.0.1:*|http://127.0.0.1|http://localhost:*|http://localhost) ;;
      *) ac_log ERROR "offhost-fetch: S3 endpoint must use HTTPS (or loopback HTTP for local tests)"; exit 1 ;;
    esac
    if ! [[ "$s3_bucket" =~ ^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$ ]] || [[ "$s3_bucket" == *".."* ]]; then
      ac_log ERROR "offhost-fetch: invalid S3 bucket name"
      exit 1
    fi
    s3_prefix="${s3_prefix%/}"
    if [ -n "$s3_prefix" ]; then
      if [[ "$s3_prefix" == /* ]] || [[ "/${s3_prefix}/" == *"/../"* ]] || ! [[ "$s3_prefix" =~ ^[A-Za-z0-9._/-]{1,200}$ ]]; then
        ac_log ERROR "offhost-fetch: invalid S3 prefix"
        exit 1
      fi
    fi
    if ! [[ "$s3_region" =~ ^[a-z0-9-]{1,64}$ ]]; then
      ac_log ERROR "offhost-fetch: invalid S3 region"
      exit 1
    fi
    if [ "$s3_addr_style" != "path" ] && [ "$s3_addr_style" != "virtual" ]; then
      ac_log ERROR "offhost-fetch: invalid S3 addressing style"
      exit 1
    fi
    if [ ! -f "$s3_creds_file" ] || [ "$(ac_file_mode "$s3_creds_file")" != "600" ] || [ ! -s "$s3_creds_file" ]; then
      ac_log ERROR "offhost-fetch: S3 credentials file missing, empty, or not mode 600"
      exit 1
    fi
    if [ ! -f "${SCRIPT_DIR}/s3-sigv4.py" ]; then
      ac_log ERROR "offhost-fetch: required helper scripts/ops/s3-sigv4.py is missing"
      exit 1
    fi
    s3_run() {
      AAC_OFFHOST_S3_ENDPOINT="$s3_endpoint" \
      AAC_OFFHOST_S3_BUCKET="$s3_bucket" \
      AAC_OFFHOST_S3_REGION="$s3_region" \
      AAC_OFFHOST_S3_CREDENTIALS_FILE="$s3_creds_file" \
      AAC_OFFHOST_S3_ADDRESSING_STYLE="$s3_addr_style" \
        python3 "${SCRIPT_DIR}/s3-sigv4.py" "$@"
    }
    ;;
  *)
    ac_log ERROR "offhost-fetch: unsupported AAC_OFFHOST_BACKEND '${BACKEND}'"
    exit 1
    ;;
esac

ac_ensure_dir "$OUT_DIR"
OUT_DIR="$(cd "$OUT_DIR" && pwd)"
STAGE_DIR="$(mktemp -d "${OUT_DIR}/.fetch-stage.XXXXXX")"
chmod 700 "$STAGE_DIR"
cleanup() {
  rm -rf -- "$STAGE_DIR"
}
trap cleanup EXIT

GEN_NAME="$REQ_GEN"
if [ -z "$GEN_NAME" ]; then
  if [ "$BACKEND" = "ssh" ]; then
    latest_archive="$(ssh "${ssh_opts[@]}" "$target" "
      for f in '${remote_dir}'/agent-actions-console-[0-9][0-9][0-9][0-9][0-9][0-9][0-9][0-9]T[0-9][0-9][0-9][0-9][0-9][0-9]Z.tar.gz.gpg; do
        [ -f \"\$f\" ] || continue
        basename \"\$f\"
      done | sort | tail -n 1
    " 2>/dev/null || true)"
    if [[ "$latest_archive" =~ ^agent-actions-console-([0-9]{8}T[0-9]{6}Z)\.tar\.gz\.gpg$ ]]; then
      GEN_NAME="${BASH_REMATCH[1]}"
    fi
  else
    if [ -n "$s3_prefix" ]; then
      s3_list_prefix="${s3_prefix}/agent-actions-console-"
    else
      s3_list_prefix="agent-actions-console-"
    fi
    if ! list_json="$(s3_run list "$s3_list_prefix")"; then
      ac_log ERROR "offhost-fetch: failed to list S3 off-host archives"
      exit 1
    fi
    list_file="${STAGE_DIR}/list.json"
    printf '%s\n' "$list_json" > "$list_file"
    chmod 600 "$list_file"
    GEN_NAME="$(python3 - "$s3_prefix" "$list_file" <<'PY'
import json
import pathlib
import re
import sys

prefix = sys.argv[1]
items = json.loads(pathlib.Path(sys.argv[2]).read_text(encoding="utf-8") or "[]")
prefix_part = f"{prefix}/" if prefix else ""
pat = re.compile(
    r"^" + re.escape(prefix_part) + r"agent-actions-console-([0-9]{8}T[0-9]{6}Z)\.tar\.gz\.gpg$"
)
gens = []
for item in items:
    m = pat.match(str(item.get("key", "")))
    if m:
        gens.append(m.group(1))
if gens:
    print(sorted(gens)[-1])
PY
    )"
  fi
fi

if [ -z "$GEN_NAME" ] || ! [[ "$GEN_NAME" =~ ^[0-9]{8}T[0-9]{6}Z$ ]]; then
  ac_log ERROR "offhost-fetch: no encrypted off-host backup generation found"
  exit 1
fi

ARCHIVE_NAME="agent-actions-console-${GEN_NAME}.tar.gz.gpg"
MANIFEST_NAME="${ARCHIVE_NAME}.sha256"
LOCAL_ARCHIVE="${STAGE_DIR}/${ARCHIVE_NAME}"
LOCAL_MANIFEST="${STAGE_DIR}/${MANIFEST_NAME}"
TARGET_DIR="${OUT_DIR}/${GEN_NAME}"

if [ -e "$TARGET_DIR" ]; then
  ac_log ERROR "offhost-fetch: target generation directory already exists"
  exit 1
fi

if [ "$BACKEND" = "ssh" ]; then
  if ! ssh "${ssh_opts[@]}" "$target" "cat -- '${remote_dir}/${ARCHIVE_NAME}'" > "$LOCAL_ARCHIVE"; then
    ac_log ERROR "offhost-fetch: failed to download archive over SSH"
    exit 1
  fi
  if ! ssh "${ssh_opts[@]}" "$target" "cat -- '${remote_dir}/${MANIFEST_NAME}'" > "$LOCAL_MANIFEST"; then
    ac_log ERROR "offhost-fetch: failed to download checksum manifest over SSH"
    exit 1
  fi
else
  if [ -n "$s3_prefix" ]; then
    s3_key="${s3_prefix}/${ARCHIVE_NAME}"
    s3_sha_key="${s3_prefix}/${MANIFEST_NAME}"
  else
    s3_key="${ARCHIVE_NAME}"
    s3_sha_key="${MANIFEST_NAME}"
  fi
  if ! s3_run get "$s3_key" "$LOCAL_ARCHIVE"; then
    ac_log ERROR "offhost-fetch: failed to download archive from S3"
    exit 1
  fi
  if ! s3_run get "$s3_sha_key" "$LOCAL_MANIFEST"; then
    ac_log ERROR "offhost-fetch: failed to download checksum manifest from S3"
    exit 1
  fi
fi

chmod 600 "$LOCAL_ARCHIVE" "$LOCAL_MANIFEST"

manifest_line="$(tr -d '\r\n' < "$LOCAL_MANIFEST")"
if ! [[ "$manifest_line" =~ ^([0-9a-f]{64})\ \ (.+)$ ]] || [ "${BASH_REMATCH[2]}" != "$ARCHIVE_NAME" ]; then
  ac_log ERROR "offhost-fetch: remote checksum manifest is missing or malformed"
  exit 1
fi
expected_sha="${BASH_REMATCH[1]}"
actual_sha="$(ac_sha256 "$LOCAL_ARCHIVE")"
if [ "$actual_sha" != "$expected_sha" ]; then
  ac_log ERROR "offhost-fetch: downloaded archive checksum mismatch against remote manifest"
  exit 1
fi

LOCAL_TAR="${STAGE_DIR}/generation.tar.gz"
if ! gpg --batch --quiet --pinentry-mode loopback --passphrase-file "$pass_file" \
  --decrypt --output "$LOCAL_TAR" "$LOCAL_ARCHIVE" 2>/dev/null; then
  ac_log ERROR "offhost-fetch: GPG archive decryption failed"
  exit 1
fi
chmod 600 "$LOCAL_TAR"

EXTRACTED_PARENT="${STAGE_DIR}/extracted"
mkdir -p -m 700 -- "$EXTRACTED_PARENT"

if ! python3 - "$LOCAL_TAR" "$EXTRACTED_PARENT" "$GEN_NAME" <<'PY'
import os
import pathlib
import sys
import tarfile

tar_path = pathlib.Path(sys.argv[1])
dest_root = pathlib.Path(sys.argv[2])
gen_name = sys.argv[3]
required_files = {"database.dump", "artifacts.tgz", "manifest.txt"}
allowed_dirs = {gen_name}
allowed_files = {f"{gen_name}/{name}" for name in required_files}
seen_files = set()

gen_dir = dest_root / gen_name
gen_dir.mkdir(mode=0o700, parents=False, exist_ok=False)
os.chmod(gen_dir, 0o700)

with tarfile.open(tar_path, "r:gz") as tf:
    for member in tf.getmembers():
        raw_name = member.name
        if raw_name.startswith("/") or "\\" in raw_name:
            raise SystemExit("unsafe tar member path")
        norm = raw_name.rstrip("/")
        parts = norm.split("/")
        if any(p in ("", ".", "..") for p in parts):
            raise SystemExit("unsafe tar member traversal")
        if member.isdir():
            if norm not in allowed_dirs:
                raise SystemExit("unexpected directory in backup archive")
            continue
        if not member.isfile():
            raise SystemExit("unsafe non-regular member (symlink/hardlink/device) in backup archive")
        if norm not in allowed_files:
            raise SystemExit("unexpected file in backup archive")
        if norm in seen_files:
            raise SystemExit("duplicate file in backup archive")
        seen_files.add(norm)
        src = tf.extractfile(member)
        if src is None:
            raise SystemExit("unreadable member in backup archive")
        out_path = gen_dir / parts[1]
        fd = os.open(out_path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
        with os.fdopen(fd, "wb") as dst:
            while True:
                chunk = src.read(65536)
                if not chunk:
                    break
                dst.write(chunk)
        os.chmod(out_path, 0o600)

if seen_files != allowed_files:
    raise SystemExit("backup archive is missing required files")
PY
then
  ac_log ERROR "offhost-fetch: unsafe or incomplete decrypted backup tar archive"
  exit 1
fi

rm -f -- "$LOCAL_TAR" "$LOCAL_ARCHIVE" "$LOCAL_MANIFEST"

if ! "${SCRIPT_DIR}/verify-backup.sh" "${EXTRACTED_PARENT}/${GEN_NAME}" >&2; then
  ac_log ERROR "offhost-fetch: extracted generation failed verify-backup.sh"
  exit 1
fi

mv -- "${EXTRACTED_PARENT}/${GEN_NAME}" "$TARGET_DIR"
rm -rf -- "$STAGE_DIR"
trap - EXIT

ac_log INFO "offhost-fetch: verified and extracted off-host generation=${GEN_NAME} backend=${BACKEND}"
jq -nc \
  --arg backend "$BACKEND" \
  --arg generation "$GEN_NAME" \
  --arg archive "$ARCHIVE_NAME" \
  --arg sha256 "$actual_sha" \
  --arg path "$TARGET_DIR" \
  '{backend:$backend,generation:$generation,archive:$archive,sha256:$sha256,path:$path}'
