#!/usr/bin/env bash
# Set up this OS user for ops-qol-agents (a new PC is just its first user).
#
#   ./install.sh --lane personal|work [--user-only] [--port <n>] [--dry-run]
#
# The same as `bin/ops-pc setup` (src/setup/setup.ts). Each step is skipped when already done: npm packages, this
# user's config (~/.config/ops-qol-agents: lane, concierge port and hostname), the device key (your keychain), the feed
# timers and the concierge unit (systemd --user), and linger. A second run changes nothing. Sign-ins, the device
# registration and the tunnel route are printed as `next:` lines: it never handles a password or a token.
# --user-only adds a user to a PC that is already set up: the concierge gets the next free port and its own hostname.
# --dry-run prints the plan and changes nothing.
set -euo pipefail
# Only bash builtins here (no dirname/readlink), so it runs on a bare PATH.
src="${BASH_SOURCE[0]}"
case "$src" in */*) here="${src%/*}" ;; *) here=. ;; esac
here="$(cd "$here" && pwd)"
case "${1:-}" in -h|--help) sed -n '2,11p' "$0"; exit 0 ;; esac
if [ ! -d "$here/node_modules" ]; then
  case " $* " in
    *" --dry-run "*) echo "[npm] would run: npm ci (in $here); the rest of the plan needs it, so run without --dry-run"; exit 0 ;;
  esac
  echo "[npm] run: npm ci"
  (cd "$here" && npm ci --silent)
fi
exec node --no-warnings=ExperimentalWarning "$here/src/cli.ts" setup "$@"
