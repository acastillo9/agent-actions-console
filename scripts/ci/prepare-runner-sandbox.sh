#!/usr/bin/env bash
set -euo pipefail

# Run only on an ephemeral Ubuntu Actions VM, before any target code or secrets.
test "${GITHUB_ACTIONS:-}" = true
sudo apt-get update -qq
sudo apt-get install -y --no-install-recommends bubblewrap openssl curl
test -x /usr/bin/bwrap
test -x /usr/bin/openssl

# Ubuntu 24.04 restricts unprivileged user namespaces. Use the same per-binary
# userns grant as the distribution's linux-sandbox profile. Never change the
# host sysctl or replace an existing profile. The guest disables nested userns.
restriction=/proc/sys/kernel/apparmor_restrict_unprivileged_userns
if [ -r "$restriction" ] && [ "$(cat "$restriction")" = 1 ] && [ ! -f /etc/apparmor.d/bwrap ] &&
  ! /usr/bin/bwrap --unshare-user --disable-userns --unshare-net --ro-bind /usr /usr \
    --ro-bind /lib /lib --ro-bind-try /lib64 /lib64 -- /usr/bin/true 2>/dev/null; then
  sudo apparmor_parser --add <<'PROFILE'
abi <abi/4.0>,
include <tunables/global>
profile aac-runner-bwrap /usr/bin/bwrap flags=(unconfined) {
  userns,
}
PROFILE
fi
