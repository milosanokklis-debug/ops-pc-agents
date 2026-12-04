#!/usr/bin/env bash
# Green light = this script exits 0. The pre-push hook and CI both run it.
# It guesses your stack; replace the guesses with your real lint/typecheck/test commands as the project grows.
# Set VERIFY_REQUIRE_TESTS=1 to fail when no checks are found.
set -euo pipefail
cd "$(git rev-parse --show-toplevel)"
ran=0

if [ -f package.json ]; then
  if [ -n "${CI:-}" ] && [ -f package-lock.json ]; then npm ci --silent
  elif [ ! -d node_modules ]; then npm install --silent; fi
  # ops-qol-agents: Node 22.18+ runs the .ts sources directly (type stripping) and has node:sqlite.
  node -e 'const [a,b]=process.versions.node.split(".").map(Number); process.exit(a>22||(a===22&&b>=18)?0:1)' \
    || { echo "verify: Node $(node --version) is too old; ops-qol-agents needs Node 22.18 or newer" >&2; exit 1; }
  # Browser tests use Playwright's Chromium in CI (real Chrome on the owner's PC).
  if [ -n "${CI:-}" ]; then npx playwright install --with-deps chromium >/dev/null; fi
  for s in lint typecheck test; do
    if node -e "process.exit(require('./package.json').scripts?.['$s'] ? 0 : 1)"; then
      npm run -s "$s"; ran=1
    fi
  done
fi

py_tests=0
compgen -G "test_*.py" >/dev/null || compgen -G "tests/*.py" >/dev/null || compgen -G "test/*.py" >/dev/null && py_tests=1
if [ -f pyproject.toml ] || [ -f requirements.txt ] || [ "$py_tests" = 1 ]; then
  if [ -n "${CI:-}" ]; then
    python3 -m venv "${RUNNER_TEMP:-/tmp}/verify-venv"
    # shellcheck disable=SC1091
    . "${RUNNER_TEMP:-/tmp}/verify-venv/bin/activate"
    [ -f requirements.txt ] && pip install -q -r requirements.txt
    [ -f pyproject.toml ] && { pip install -q -e ".[test]" 2>/dev/null || pip install -q -e . 2>/dev/null || true; }
    pip install -q pytest
  fi
  if [ "$py_tests" = 1 ]; then
    command -v pytest >/dev/null 2>&1 || { echo "verify: this project has tests but pytest isn't installed here (pip install pytest)"; exit 1; }
    rc=0; pytest -q || rc=$?
    [ "$rc" = 5 ] && echo "verify: pytest found no tests yet"     # 5 = nothing collected, not a failure
    [ "$rc" = 0 ] || [ "$rc" = 5 ] || exit "$rc"
    ran=1
  fi
fi

[ -f Cargo.toml ] && { cargo test --quiet; ran=1; }
[ -f go.mod ] && { go test ./...; ran=1; }

if [ "$ran" = 0 ]; then
  echo "verify: no checks found — add your test command to scripts/verify.sh"
  [ "${VERIFY_REQUIRE_TESTS:-}" = 1 ] && exit 1
fi
exit 0
