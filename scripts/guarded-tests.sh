#!/usr/bin/env bash
# Runs the tests that need a working OS sandbox (guarded mode), on Linux and as
# an ordinary user. They only skip elsewhere; here a skip for want of a sandbox
# is a failure. The models are fake; no credential is needed.
#
#   npm ci
#   scripts/guarded-tests.sh --setup   # once: bubblewrap, socat, the AppArmor profile (sudo, apt)
#   scripts/guarded-tests.sh           # or with the packages to test, e.g. agent-codex
set -euo pipefail
cd "$(dirname "$0")/.."

if [ "${1:-}" = --setup ]; then
  sudo apt-get update
  sudo apt-get install -y --no-install-recommends bubblewrap socat curl git
  # Ubuntu 24.04 and later; docs/architecture.md, section 10.
  if [ "$(sysctl -n kernel.apparmor_restrict_unprivileged_userns 2>/dev/null || echo 0)" = 1 ]; then
    sudo tee /etc/apparmor.d/bwrap >/dev/null <<'PROFILE'
abi <abi/4.0>,
include <tunables/global>

profile bwrap /usr/bin/bwrap flags=(unconfined) {
  userns,
}
PROFILE
    sudo apparmor_parser -r /etc/apparmor.d/bwrap
  fi
  exit
fi

if [ "$(id -u)" = 0 ]; then
  echo "Run this as an ordinary user: root may read what the tests check is hidden." >&2
  exit 1
fi
socat -V >/dev/null
bwrap --ro-bind / / --unshare-all --proc /proc --dev /dev true

[ $# -gt 0 ] || set -- agent-codex agent-claude-sdk agent-pi agent runner
log=$(mktemp)
trap 'rm -f "$log"' EXIT
failed=0
for package in "$@"; do
  echo "== $package"
  # One file at a time: some tests are timed.
  (cd "packages/$package" && node --test --test-concurrency=1 --test-reporter=spec tests/*.test.ts) 2>&1 | tee "$log" || failed=1
  if grep -E "# .*(sandbox doesn't work|bubblewrap and socat don't work)" "$log" >/dev/null; then
    echo "$package skipped tests for want of a sandbox." >&2
    failed=1
  fi
done
exit "$failed"
