#!/usr/bin/env bash
# Claude Code "Stop" hook: runs when Claude finishes a turn.
# Runs lint + typecheck (+ tests if the DB container is up), and web lint + typecheck if web/ exists. If they fail, exit code 2
# blocks the stop and stderr is shown to Claude so it fixes the problem.
# Loop guard: Claude Code sets stop_hook_active=true when the stop was already blocked once.
# Skips when nothing changed since the last passing run. Log: .harness/last-check.log
set -uo pipefail
cd "${CLAUDE_PROJECT_DIR:-.}"

input="$(cat)"
case "$input" in *'"stop_hook_active":true'*|*'"stop_hook_active": true'*) exit 0 ;; esac

# Nothing to check before /scaffold has run.
[ -f package.json ] || exit 0

mkdir -p .harness
state="$( (git status --porcelain; git diff) 2>/dev/null | shasum | cut -c1-40)"
[ -f .harness/last-pass ] && [ "$(cat .harness/last-pass)" = "$state" ] && exit 0

log=.harness/last-check.log
{
  echo "== lint";      npm run -s lint;      lint=$?
  echo "== typecheck"; npm run -s typecheck; tc=$?
  if [ -f web/package.json ]; then   # UI projects: fast web checks only (e2e runs in make check)
    echo "== web lint";      npm --prefix web run -s lint      || lint=1
    echo "== web typecheck"; npm --prefix web run -s typecheck || tc=1
  fi
  tests=0
  if docker compose ps --status running -q db 2>/dev/null | grep -q .; then
    echo "== tests"; npm test --silent; tests=$?
  else
    echo "== tests skipped (db not running: docker compose up -d db)"
  fi
  echo "== exit codes lint=$lint typecheck=$tc tests=$tests"
  [ $lint -eq 0 ] && [ $tc -eq 0 ] && [ $tests -eq 0 ]
} >"$log" 2>&1

if [ $? -eq 0 ]; then
  echo "$state" > .harness/last-pass
  exit 0
fi

{
  echo "Automated checks failed (full log: .harness/last-check.log). Fix before finishing:"
  tail -n 40 "$log"
} >&2
exit 2
