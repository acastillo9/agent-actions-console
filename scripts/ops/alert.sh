#!/usr/bin/env bash
set -euo pipefail

# Content-free alert delivery and recovery state.
# Usage:
#   alert.sh send <info|warning|critical> <check-id> <message>
#   alert.sh recovery <check-id> [message]
#   alert.sh self-test
#   alert.sh systemd-failure
# Message text is caller-controlled fixed/count-only text; credentials and
# issue/objective content must never be passed here.

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=common.sh
. "${SCRIPT_DIR}/common.sh"

usage() {
  printf '%s\n' "Usage: alert.sh send <info|warning|critical> <check-id> <message> | recovery <check-id> [message] | self-test | systemd-failure" >&2
  exit 2
}

valid_check_id() {
  [[ "${1:-}" =~ ^[a-z0-9][a-z0-9._-]{0,63}$ ]]
}

sanitize_message() {
  printf '%s' "${1:-}" | tr '\r\n\t' '   ' | cut -c1-500
}

deliver() {
  local event="$1"
  local severity="$2"
  local check="$3"
  local message="$4"
  local type="${AAC_ALERT_CHANNEL_TYPE:-generic}"
  local url="${AAC_ALERT_WEBHOOK_URL:-}"
  local enabled="${AAC_ALERT_ENABLED:-true}"
  local state log_dir ts logfile
  state="$(ac_state_dir)"
  log_dir="$(ac_log_dir)"
  ts="$(ac_timestamp)"
  logfile="${log_dir}/alerts.log"
  ac_log_line "$logfile" "event=${event} severity=${severity} check=${check} message=${message}"

  if [ "$enabled" != "true" ]; then
    ac_log WARN "alert delivery disabled; recorded local sanitized alert check=${check} event=${event}"
    return 0
  fi
  if [ -z "$url" ] || [[ "$url" == *CHANGE_ME* ]]; then
    ac_log ERROR "alert webhook not configured; recorded local sanitized alert check=${check} event=${event}"
    return 2
  fi
  case "$url" in
    https://*|http://127.0.0.1:*|http://localhost:*) ;;
    *)
      ac_log ERROR "alert webhook URL is not HTTPS or loopback HTTP; recorded local sanitized alert check=${check}"
      return 2
      ;;
  esac
  case "$type" in
    generic|ntfy|slack|discord) ;;
    *)
      ac_log ERROR "unsupported alert channel type; recorded local sanitized alert check=${check}"
      return 2
      ;;
  esac

  local tmp body http_code
  tmp="$(mktemp -d)"
  # shellcheck disable=SC2064
  trap "rm -rf -- '${tmp}'" EXIT
  body="${tmp}/body"

  if [ "$type" = "generic" ]; then
    jq -n \
      --arg source "agent-actions-console" \
      --arg event "$event" \
      --arg severity "$severity" \
      --arg check "$check" \
      --arg message "$message" \
      --arg timestamp "$ts" \
      --arg text "[AAC][${severity}] ${check}: ${message}" \
      '{source:$source,event:$event,severity:$severity,check:$check,message:$message,timestamp:$timestamp,text:$text}' > "$body"
  elif [ "$type" = "slack" ]; then
    jq -n --arg text "[AAC][${severity}] ${check}: ${message}" '{text:$text}' > "$body"
  elif [ "$type" = "discord" ]; then
    jq -n --arg content "[AAC][${severity}] ${check}: ${message}" '{content:$content}' > "$body"
  else
    printf '%s\n' "[${severity}] ${check}: ${message}" > "$body"
  fi

  if [ "$type" = "ntfy" ]; then
    local priority="default"
    if [ "$severity" = "critical" ]; then priority="high"; fi
    if [ "$severity" = "warning" ]; then priority="high"; fi
    http_code="$(curl -sS --max-time 10 --retry 2 --retry-delay 1 -o /dev/null -w '%{http_code}' \
      -X POST -H "Content-Type: text/plain" \
      -H "Title: Agent Actions Console ${severity}" \
      -H "Priority: ${priority}" \
      --data-binary @"$body" "$url" 2>/dev/null)" || http_code="000"
  else
    http_code="$(curl -sS --max-time 10 --retry 2 --retry-delay 1 -o /dev/null -w '%{http_code}' \
      -X POST -H "Content-Type: application/json" \
      --data-binary @"$body" "$url" 2>/dev/null)" || http_code="000"
  fi

  if [[ "$http_code" =~ ^2[0-9][0-9]$ ]]; then
    ac_log INFO "alert delivered event=${event} check=${check} severity=${severity} status=${http_code}"
    return 0
  fi
  ac_log ERROR "alert delivery failed event=${event} check=${check} severity=${severity} status=${http_code}"
  return 3
}

cmd="${1:-}"
case "$cmd" in
  send)
    [ "$#" -eq 4 ] || usage
    severity="$2"
    check="$3"
    message="$(sanitize_message "$4")"
    case "$severity" in info|warning|critical) ;; *) usage ;; esac
    valid_check_id "$check" || { ac_log ERROR "invalid check id"; exit 2; }
    state="$(ac_state_dir)"
    active_dir="${state}/alerts/active"
    cooldown_dir="${state}/alerts/cooldown"
    ac_ensure_dir "$state/alerts"
    ac_ensure_dir "$active_dir"
    ac_ensure_dir "$cooldown_dir"
    cooldown_min="${AAC_ALERT_COOLDOWN_MINUTES:-60}"
    ac_is_uint "$cooldown_min" || cooldown_min=60
    now="$(date -u +%s)"
    last_file="${cooldown_dir}/${check}.alert"
    if [ -f "$last_file" ]; then
      last="$(cat "$last_file" 2>/dev/null || printf '0')"
      if ac_is_uint "$last" && [ $((now - last)) -lt $((cooldown_min * 60)) ]; then
        exit 0
      fi
    fi
    if deliver alert "$severity" "$check" "$message"; then
      umask 077
      printf '%s\n' "$now" > "$last_file"
      printf '%s|%s|%s\n' "$severity" "$(ac_timestamp)" "$message" > "${active_dir}/${check}.active"
      exit 0
    else
      rc=$?
      # Still mark active so recovery can be tracked, but do not cooldown a failed send.
      umask 077
      printf '%s|%s|%s\n' "$severity" "$(ac_timestamp)" "$message" > "${active_dir}/${check}.active"
      exit "$rc"
    fi
    ;;
  recovery)
    [ "$#" -ge 2 ] && [ "$#" -le 3 ] || usage
    check="$2"
    message="$(sanitize_message "${3:-check recovered}")"
    valid_check_id "$check" || { ac_log ERROR "invalid check id"; exit 2; }
    state="$(ac_state_dir)"
    active_file="${state}/alerts/active/${check}.active"
    if [ ! -f "$active_file" ]; then
      exit 0
    fi
    if deliver recovery info "$check" "$message"; then
      rm -f -- "$active_file"
    fi
    exit 0
    ;;
  self-test)
    state="$(ac_state_dir)"
    if deliver test info "alert-self-test" "Alert channel self-test from Agent Actions Console; no issue, objective, or secret content."; then
      exit 0
    else
      exit $?
    fi
    ;;
  systemd-failure)
    state="$(ac_state_dir)"
    active_dir="${state}/alerts/active"
    if [ -d "$active_dir" ]; then
      # Avoid a duplicate generic alert if a job already alerted in the last 5 minutes.
      if find "$active_dir" -type f -name '*.active' -mmin -5 2>/dev/null | grep -q .; then
        exit 0
      fi
    fi
    if deliver alert critical "systemd-failure" "A scheduled console operations service failed; inspect journalctl --user for agent-actions-console units."; then
      ac_ensure_dir "$active_dir"
      umask 077
      printf 'critical|%s|scheduled service failed\n' "$(ac_timestamp)" > "${active_dir}/systemd-failure.active"
      exit 0
    else
      exit $?
    fi
    ;;
  *)
    usage
    ;;
esac
