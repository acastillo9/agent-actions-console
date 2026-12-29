#!/usr/bin/env bash
set -euo pipefail

# Forced-command SSH wrapper for automated Agent Actions Console deployments.
# Install privately outside the repository (mode 0700):
#   install -d -m 700 /home/acastillo/.local/bin
#   install -m 700 /opt/agent-actions-console/scripts/ops/deploy-trigger.sh \
#     /home/acastillo/.local/bin/aac-deploy-trigger
#
# Bind a dedicated deploy key in ~/.ssh/authorized_keys:
#   command="/home/acastillo/.local/bin/aac-deploy-trigger",restrict ssh-ed25519 <PUBKEY> agent-actions-console-deploy
#
# Accepts ONLY:
#   deploy <40-char-lowercase-hex-commit-sha>
#   rollback <rollback-tag>

umask 077
export PATH="/usr/local/bin:/usr/bin:/bin:${PATH:-}"

REPO_DIR="${AAC_REPO_DIR:-/opt/agent-actions-console}"
EXPECTED_REMOTE="https://github.com/acastillo9/agent-actions-console"
RAW_CMD="${SSH_ORIGINAL_COMMAND:-}"

case "${RAW_CMD}" in
  ""|*$'\n'*|*$'\r'*|*$'\t'*)
    printf '%s\n' "Rejected: invalid deploy command" >&2
    exit 1
    ;;
esac

if ! [[ "${RAW_CMD}" =~ ^(deploy|rollback)\ [A-Za-z0-9._-]+$ ]]; then
  printf '%s\n' "Rejected: invalid deploy command syntax" >&2
  exit 1
fi

ACTION="${RAW_CMD%% *}"
ARG="${RAW_CMD#* }"

if [ ! -d "${REPO_DIR}/.git" ]; then
  printf '%s\n' "Rejected: repository directory missing" >&2
  exit 1
fi

ACTUAL_REMOTE="$(git -C "${REPO_DIR}" remote get-url origin 2>/dev/null || true)"
ACTUAL_REMOTE="${ACTUAL_REMOTE%.git}"
if [ "${ACTUAL_REMOTE}" != "${EXPECTED_REMOTE}" ]; then
  printf '%s\n' "Rejected: repository remote mismatch" >&2
  exit 1
fi

case "${ACTION}" in
  deploy)
    if ! [[ "${ARG}" =~ ^[0-9a-f]{40}$ ]]; then
      printf '%s\n' "Rejected: invalid commit SHA" >&2
      exit 1
    fi
    git -C "${REPO_DIR}" fetch --quiet origin main
    if ! git -C "${REPO_DIR}" cat-file -e "${ARG}^{commit}" 2>/dev/null; then
      printf '%s\n' "Rejected: commit not found on origin" >&2
      exit 1
    fi
    if ! git -C "${REPO_DIR}" merge-base --is-ancestor "${ARG}" origin/main 2>/dev/null; then
      printf '%s\n' "Rejected: commit is not on origin/main" >&2
      exit 1
    fi
    if [ -x "${REPO_DIR}/scripts/ops/deploy.sh" ]; then
      exec "${REPO_DIR}/scripts/ops/deploy.sh" deploy "${ARG}"
    fi
    # Bootstrap path when deploy.sh is introduced by the verified origin/main commit.
    if ! git -C "${REPO_DIR}" cat-file -e "${ARG}:scripts/ops/deploy.sh" 2>/dev/null; then
      printf '%s\n' "Rejected: deploy.sh not found in target commit" >&2
      exit 1
    fi
    STATE_DIR="${AAC_STATE_DIR:-${HOME}/.local/state/agent-actions-console}"
    mkdir -p -m 700 "${STATE_DIR}"
    BOOTSTRAP_DIR="$(mktemp -d "${STATE_DIR}/deploy-bootstrap.XXXXXX")"
    cleanup() {
      rm -rf -- "${BOOTSTRAP_DIR}"
    }
    trap cleanup EXIT
    git -C "${REPO_DIR}" show "${ARG}:scripts/ops/deploy.sh" > "${BOOTSTRAP_DIR}/deploy.sh"
    chmod 700 "${BOOTSTRAP_DIR}/deploy.sh"
    AAC_REPO_DIR="${REPO_DIR}" "${BOOTSTRAP_DIR}/deploy.sh" deploy "${ARG}"
    ;;
  rollback)
    if ! [[ "${ARG}" =~ ^(rollback-[A-Za-z0-9._-]{1,80}|pre-[A-Za-z0-9._-]{1,80}-rollback)$ ]]; then
      printf '%s\n' "Rejected: invalid rollback tag" >&2
      exit 1
    fi
    if [ ! -x "${REPO_DIR}/scripts/ops/deploy.sh" ]; then
      printf '%s\n' "Rejected: deploy.sh not installed" >&2
      exit 1
    fi
    exec "${REPO_DIR}/scripts/ops/deploy.sh" rollback "${ARG}"
    ;;
  *)
    printf '%s\n' "Rejected: unsupported action" >&2
    exit 1
    ;;
esac
