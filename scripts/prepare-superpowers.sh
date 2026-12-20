#!/usr/bin/env bash
set -euo pipefail

# Pins obra/superpowers to an exact commit in a repo-local checkout so Pi can
# load it as a temporary package (-e <path>) without touching global Pi config.
SUPERPOWERS_COMMIT="522986dabe61efd8bee711a6ffe30df679cf6195"
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
CHECKOUT="${ROOT}/.local/checkouts/superpowers"

mkdir -p "$(dirname "${CHECKOUT}")"

if [ ! -d "${CHECKOUT}/.git" ]; then
  git clone --filter=blob:none https://github.com/obra/superpowers.git "${CHECKOUT}"
fi

git -C "${CHECKOUT}" fetch --depth 1 origin "${SUPERPOWERS_COMMIT}"
git -C "${CHECKOUT}" checkout --detach "${SUPERPOWERS_COMMIT}"
ACTUAL="$(git -C "${CHECKOUT}" rev-parse HEAD)"
if [ "${ACTUAL}" != "${SUPERPOWERS_COMMIT}" ]; then
  echo "Superpowers checkout mismatch: expected ${SUPERPOWERS_COMMIT}, got ${ACTUAL}" >&2
  exit 1
fi

echo "Superpowers pinned at ${ACTUAL} (version 7.1.0) in ${CHECKOUT}"
