#!/usr/bin/env bash
# Clone the committed repo into a temp dir and start it with ONLY `docker compose up`.
# Passes if /health answers within the timeout (and, if web/ exists, the UI and its /api proxy on WEB_PORT). Uncommitted changes are NOT included — commit first.
set -euo pipefail

PORT="${PORT:-3000}"
WEB_PORT="${WEB_PORT:-8080}"
TIMEOUT="${TIMEOUT:-180}"
src="$(git rev-parse --show-toplevel)"
tmp="$(mktemp -d)"
project="freshclone$$"

if [ -n "$(git -C "$src" status --porcelain)" ]; then
  echo "⚠️  Uncommitted changes exist — they are not part of this check."
fi

cleanup() { (cd "$tmp/repo" && docker compose -p "$project" down -v >/dev/null 2>&1) || true; rm -rf "$tmp"; }
trap cleanup EXIT

# Free the port if the dev stack is running.
(cd "$src" && docker compose down >/dev/null 2>&1) || true

git clone -q "$src" "$tmp/repo"
cd "$tmp/repo"
echo "▶ docker compose up (fresh clone at $(git rev-parse --short HEAD))"
docker compose -p "$project" up -d --build

for i in $(seq 1 "$TIMEOUT"); do
  if curl -fsS "http://localhost:$PORT/health" >/dev/null 2>&1; then
    echo "✅ API healthy after ${i}s: $(curl -fsS "http://localhost:$PORT/health")"
    if [ -f web/package.json ]; then
      for j in $(seq 1 60); do
        if curl -fsS "http://localhost:$WEB_PORT/" >/dev/null 2>&1 && curl -fsS "http://localhost:$WEB_PORT/api/health" >/dev/null 2>&1; then
          echo "✅ UI serves on :$WEB_PORT and proxies /api"; exit 0
        fi
        sleep 1
      done
      echo "❌ UI not reachable on :$WEB_PORT (or /api proxy broken). Last logs:"
      docker compose -p "$project" logs --tail 60 web
      exit 1
    fi
    exit 0
  fi
  sleep 1
done

echo "❌ not healthy after ${TIMEOUT}s. Last logs:"
docker compose -p "$project" logs --tail 60
exit 1
