#!/usr/bin/env bash
# Clone the committed repo into a temp dir and start it with ONLY `docker compose up`.
# Passes if /api/health answers within TIMEOUT seconds (wall clock, build included) of `docker compose up` (and, if web/ exists, the UI and its /api proxy on WEB_PORT). Uncommitted changes are NOT included — commit first.
set -euo pipefail

PORT="${PORT:-8080}"
WEB_PORT="${WEB_PORT:-8080}"
TIMEOUT="${TIMEOUT:-60}"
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

# SPEC: healthy "within 60 seconds of docker compose up". The deadline is wall-clock time from just before
# `docker compose up --build`, so the image build and container start count. Images that compose pulls by name
# (e.g. postgres) are pulled before the clock starts; the Dockerfile's base image pull is counted.
# EXCLUDE_BUILD=1 starts the clock after the build instead (diagnostics only, not the release gate).
docker compose -p "$project" pull --quiet --ignore-buildable >/dev/null 2>&1 || true

now() { date +%s; }

# SPEC:33 health contract, checked exactly: HTTP 200, a JSON content type, and the body {"status":"ok"}
# (whitespace ignored). Any other 2xx, body or content type is NOT healthy. Leaves the last result in $last_health.
last_health="no response"
health_ok() {
  local out code ctype body
  : > "$tmp/health.body"
  out=$(curl -sS --max-time 2 -o "$tmp/health.body" -w '%{http_code} %{content_type}' "$1" 2>/dev/null) || {
    last_health="no response"; return 1; }
  code=${out%% *}; ctype=${out#* }
  body=$(tr -d ' \t\r\n' < "$tmp/health.body" | head -c 300)
  last_health="HTTP $code, Content-Type '$ctype', body $body"
  [ "$code" = "200" ] || return 1
  case "$ctype" in application/json*) ;; *) return 1 ;; esac
  [ "$body" = '{"status":"ok"}' ]
}
echo "▶ docker compose up --build (fresh clone at $(git rev-parse --short HEAD)), deadline ${TIMEOUT}s"
t0=$(now)
docker compose -p "$project" build --quiet
t_build=$(( $(now) - t0 ))
[ "${EXCLUDE_BUILD:-0}" = "1" ] && t0=$(now)
docker compose -p "$project" up -d
echo "  build ${t_build}s"

healthy=0
while [ $(( $(now) - t0 )) -lt "$TIMEOUT" ]; do
  if health_ok "http://localhost:$PORT/api/health"; then healthy=1; break; fi
  sleep 1
done
elapsed=$(( $(now) - t0 ))

if [ "$healthy" != "1" ] || [ "$elapsed" -gt "$TIMEOUT" ]; then
  echo "❌ not healthy within ${TIMEOUT}s of docker compose up (elapsed ${elapsed}s, build ${t_build}s)."
  echo "   Last /api/health result: $last_health (expected HTTP 200, application/json, {\"status\":\"ok\"}). Last logs:"
  docker compose -p "$project" logs --tail 60
  exit 1
fi
echo "✅ API healthy ${elapsed}s after docker compose up (build ${t_build}s, start→healthy $(( elapsed - t_build ))s): $last_health"

if [ -f web/package.json ]; then
  for j in $(seq 1 60); do
    if curl -fsS --max-time 2 "http://localhost:$WEB_PORT/" >/dev/null 2>&1 && health_ok "http://localhost:$WEB_PORT/api/health"; then
      echo "✅ UI serves on :$WEB_PORT and proxies /api"; exit 0
    fi
    sleep 1
  done
  echo "❌ UI not reachable on :$WEB_PORT (or /api proxy broken). Last logs:"
  docker compose -p "$project" logs --tail 60 web
  exit 1
fi
exit 0
