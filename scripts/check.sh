#!/usr/bin/env bash
# Definition-of-done checks. Exit non-zero on the first failure.
# The web block runs only when the project has a UI (web/ exists, created by /scaffold when docs/SCREENS.md exists).
set -euo pipefail
echo "▶ lint";      npm run -s lint
echo "▶ typecheck"; npm run -s typecheck
echo "▶ no focused or skipped tests"
if grep -rnE "\b(it|test|describe)\.(only|skip)\(|\bx(it|describe)\(" test web/src web/e2e 2>/dev/null; then
  echo "❌ remove .only/.skip above (a skipped test hides a failure)"; exit 1
fi
echo "▶ tests";     npm test --silent
if [ -f web/package.json ]; then
  echo "▶ web lint";      npm --prefix web run -s lint
  echo "▶ web typecheck"; npm --prefix web run -s typecheck
  echo "▶ web tests";     npm --prefix web test --silent
  if [ "${SKIP_E2E:-0}" = "1" ]; then
    echo "⚠️  web e2e skipped (SKIP_E2E=1)"
  else
    echo "▶ web e2e + axe"; npm --prefix web run -s e2e
  fi
fi
echo "✅ all checks passed"
