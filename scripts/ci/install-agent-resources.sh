#!/usr/bin/env bash
set -euo pipefail

# Installs pinned Pi and Superpowers resources into a local, non-global directory.
# Never touches global package managers, prints environment values, or runs
# unpinned branches/tags.

PI_VERSION="1.12.0"
PI_SUBAGENTS_VERSION="0.91.0"
PNPM_VERSION="11.5.3"
SUPERPOWERS_VERSION="7.1.0"
SUPERPOWERS_COMMIT="522986dabe61efd8bee711a6ffe30df679cf6195"
RESOURCE_DIR="${AGENT_RESOURCES_DIR:-${RUNNER_TEMP:-${TMPDIR:-/tmp}}/agent-resources}"

node -e '
  const [major, minor] = process.versions.node.split(".").map(Number);
  if (major < 22 || (major === 22 && minor < 19)) {
    console.error("Node.js >= 22.19 is required");
    process.exit(1);
  }
'

mkdir -p "${RESOURCE_DIR}"

PI_DIR="${RESOURCE_DIR}/pi"
PI_SUBAGENTS_DIR="${PI_DIR}/node_modules/pi-subagents"
if [ ! -x "${PI_DIR}/node_modules/.bin/pi" ] \
  || [ ! -x "${PI_DIR}/node_modules/.bin/pnpm" ] \
  || ! grep -q "\"pnpm\": \"${PNPM_VERSION}\"" "${PI_DIR}/package.json" 2>/dev/null \
  || [ ! -f "${PI_SUBAGENTS_DIR}/bundle/index.js" ] \
  || ! grep -q "\"@earendil-works/pi-coding-agent\": \"${PI_VERSION}\"" "${PI_DIR}/package.json" 2>/dev/null \
  || ! grep -q "\"pi-subagents\": \"${PI_SUBAGENTS_VERSION}\"" "${PI_DIR}/package.json" 2>/dev/null; then
  rm -rf "${PI_DIR}"
  mkdir -p "${PI_DIR}"
  cat > "${PI_DIR}/package.json" <<EOF
{
  "name": "agent-actions-console-pinned-pi",
  "private": true,
  "dependencies": {
    "@earendil-works/pi-coding-agent": "${PI_VERSION}",
    "pi-subagents": "${PI_SUBAGENTS_VERSION}",
    "pnpm": "${PNPM_VERSION}"
  },
  "overrides": {
    "protobufjs": "7.6.6"
  }
}
EOF
  npm install --prefix "${PI_DIR}" --no-audit --no-fund --ignore-scripts
fi

PI_BIN="${PI_DIR}/node_modules/.bin/pi"
if [ ! -x "${PI_BIN}" ]; then
  echo "Pinned Pi executable is missing after install" >&2
  exit 1
fi
ACTUAL_PI_VERSION="$("${PI_BIN}" --version | tr -d '\r')"
if [ "${ACTUAL_PI_VERSION}" != "${PI_VERSION}" ]; then
  echo "Pi version mismatch: expected ${PI_VERSION}, got ${ACTUAL_PI_VERSION}" >&2
  exit 1
fi

if [ ! -f "${PI_SUBAGENTS_DIR}/bundle/index.js" ]; then
  echo "Pinned pi-subagents extension bundle is missing after install" >&2
  exit 1
fi
ACTUAL_PI_SUBAGENTS_VERSION="$(node -e 'console.log(require(process.argv[1]).version)' "${PI_SUBAGENTS_DIR}/package.json")"
if [ "${ACTUAL_PI_SUBAGENTS_VERSION}" != "${PI_SUBAGENTS_VERSION}" ]; then
  echo "pi-subagents version mismatch: expected ${PI_SUBAGENTS_VERSION}, got ${ACTUAL_PI_SUBAGENTS_VERSION}" >&2
  exit 1
fi

SUPERPOWERS_DIR="${RESOURCE_DIR}/superpowers"
if [ ! -d "${SUPERPOWERS_DIR}/.git" ]; then
  rm -rf "${SUPERPOWERS_DIR}"
  mkdir -p "${SUPERPOWERS_DIR}"
  git -C "${SUPERPOWERS_DIR}" init --quiet
  git -C "${SUPERPOWERS_DIR}" remote add origin https://github.com/obra/superpowers.git
fi

git -C "${SUPERPOWERS_DIR}" fetch --quiet --depth 1 origin "${SUPERPOWERS_COMMIT}"
git -C "${SUPERPOWERS_DIR}" checkout --quiet --detach --force FETCH_HEAD
ACTUAL_COMMIT="$(git -C "${SUPERPOWERS_DIR}" rev-parse HEAD)"
if [ "${ACTUAL_COMMIT}" != "${SUPERPOWERS_COMMIT}" ]; then
  echo "Superpowers commit mismatch: expected ${SUPERPOWERS_COMMIT}, got ${ACTUAL_COMMIT}" >&2
  exit 1
fi
if [ ! -f "${SUPERPOWERS_DIR}/.pi/extensions/superpowers.ts" ]; then
  echo "Superpowers extension is missing from the pinned checkout" >&2
  exit 1
fi
ACTUAL_SUPERPOWERS_VERSION="$(node -e 'console.log(require(process.argv[1]).version)' "${SUPERPOWERS_DIR}/package.json")"
if [ "${ACTUAL_SUPERPOWERS_VERSION}" != "${SUPERPOWERS_VERSION}" ]; then
  echo "Superpowers version mismatch: expected ${SUPERPOWERS_VERSION}, got ${ACTUAL_SUPERPOWERS_VERSION}" >&2
  exit 1
fi

chmod +x "${PI_BIN}" 2>/dev/null || true
printf 'Installed pinned Pi %s at %s\n' "${PI_VERSION}" "${PI_BIN}"
printf 'Installed pinned pi-subagents %s at %s\n' "${PI_SUBAGENTS_VERSION}" "${PI_SUBAGENTS_DIR}"
printf 'Installed pinned Superpowers %s (%s) at %s\n' "${SUPERPOWERS_VERSION}" "${SUPERPOWERS_COMMIT}" "${SUPERPOWERS_DIR}"
