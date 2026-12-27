#!/usr/bin/env bash
# Shared helpers for Agent Actions Console host operations scripts.
# Never print environment values, credentials, tokens, or key material.

umask 077

ac_timestamp() {
  date -u +%Y-%m-%dT%H:%M:%SZ
}

ac_repo_dir() {
  if [ -n "${AAC_REPO_DIR:-}" ]; then
    printf '%s\n' "${AAC_REPO_DIR}"
  else
    (cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)
  fi
}

ac_env_file() {
  if [ -n "${AAC_ENV_FILE:-}" ]; then
    printf '%s\n' "${AAC_ENV_FILE}"
  else
    printf '%s\n' "$(ac_repo_dir)/.env.production"
  fi
}

ac_ensure_dir() {
  mkdir -p -m 700 -- "$1"
  chmod 700 "$1"
}

ac_state_dir() {
  local dir="${AAC_STATE_DIR:-/home/acastillo/.local/state/agent-actions-console}"
  ac_ensure_dir "$dir"
  printf '%s\n' "$dir"
}

ac_log_dir() {
  local dir="${AAC_LOG_DIR:-$(ac_state_dir)/logs}"
  ac_ensure_dir "$dir"
  printf '%s\n' "$dir"
}

ac_log_line() {
  local file="$1"
  shift
  umask 077
  printf '%s %s\n' "$(ac_timestamp)" "$*" >> "$file"
  chmod 600 "$file" 2>/dev/null || true
}

# Log a sanitized operational line to stderr/journald and the private log file.
ac_log() {
  local level="$1"
  shift
  local line
  line="[$(ac_timestamp)] ${level} $*"
  printf '%s\n' "$line" >&2
  local dir
  dir="$(ac_log_dir)"
  ac_log_line "${dir}/operations.log" "${level} $*"
}

ac_docker_compose() {
  local repo env_file
  repo="$(ac_repo_dir)"
  env_file="$(ac_env_file)"
  local args=()
  if [ -f "${env_file}" ]; then
    args+=(--env-file "${env_file}")
  fi
  args+=(-f "${repo}/docker-compose.yml")
  if [ -f "${repo}/docker-compose.proxy.yml" ]; then
    args+=(-f "${repo}/docker-compose.proxy.yml")
  fi
  docker compose "${args[@]}" "$@"
}

ac_psql() {
  ac_docker_compose exec -T postgres psql -U aac -d aac -At -v ON_ERROR_STOP=1 "$@"
}

ac_sha256() {
  sha256sum "$1" | awk '{print $1}'
}

ac_file_mode() {
  stat -c '%a' "$1" 2>/dev/null || true
}

ac_is_uint() {
  [[ "${1:-}" =~ ^[0-9]+$ ]]
}

ac_iso_to_epoch() {
  date -u -d "$1" +%s
}

ac_acquire_lock() {
  local name="$1"
  local state
  state="$(ac_state_dir)"
  if command -v flock >/dev/null 2>&1; then
    exec 9>"${state}/${name}.lock"
    chmod 600 "${state}/${name}.lock" 2>/dev/null || true
    if ! flock -n 9; then
      ac_log INFO "${name} already running; exiting without duplicate work"
      return 1
    fi
  fi
  return 0
}

ac_write_private_json() {
  local target="$1"
  local content="$2"
  local dir tmp
  dir="$(dirname "$target")"
  ac_ensure_dir "$dir"
  umask 077
  tmp="${target}.tmp.$$"
  printf '%s\n' "$content" > "$tmp"
  chmod 600 "$tmp"
  mv -f "$tmp" "$target"
}
