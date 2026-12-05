#!/usr/bin/env bash
# Black-box red team against the running app. Usage: make redteam   (or ./redteam/run.sh)
#
#   BASE_URL                    default http://localhost:8080
#   ORDER_HOLD_SECONDS          what the app was started with (default 600). Expiry probes need ≤ 30, e.g. 5.
#   WEBHOOK_RETRY_BASE_SECONDS  what the app was started with (default 2).
#   RECEIVER_HOST               how the app reaches this machine (default host.docker.internal). Webhook delivery
#                               probes need it in the app's WEBHOOK_ALLOWED_HOSTS, exactly like the hidden suite:
#       WEBHOOK_ALLOWED_HOSTS=host.docker.internal ORDER_HOLD_SECONDS=5 WEBHOOK_RETRY_BASE_SECONDS=1 \
#         docker compose up -d --build
#   SKIP_LOG_SCAN=1             skip the docker log scan (when the app is not the local compose stack).
#   SKIP_VERIFY=1               skip the DB invariant queries (redteam/verify.sql via docker compose exec db).
#
# Exit code: non-zero on any FAIL (probes, log scan or invariant violation).
set -uo pipefail
cd "$(dirname "$0")/.."

export BASE_URL="${BASE_URL:-http://localhost:8080}"
secrets="$(mktemp)"
trap 'rm -f "$secrets"' EXIT
export REDTEAM_SECRETS_FILE="$secrets"

status=0
node redteam/attack.mjs || status=1

if [ "${SKIP_LOG_SCAN:-0}" != "1" ]; then
  echo "## log scan"
  logs="$(docker compose logs app 2>/dev/null)"
  if [ -z "$logs" ]; then
    echo "SKIP  log scan  no docker compose app logs (set SKIP_LOG_SCAN=1 for a remote app)"
  else
    if printf '%s' "$logs" | grep -q '4242424242424242\|4000000000000002'; then
      echo "FAIL  card numbers in app logs  expected none (SPEC.md:227,348)  got a match"; status=1
    else
      echo "PASS  card numbers in app logs  expected none (SPEC.md:227,348)  got none"
    fi
    if printf '%s' "$logs" | grep -qi 'correct horse battery staple'; then
      echo "FAIL  passwords in app logs  expected none (SPEC.md:348)  got a match"; status=1
    else
      echo "PASS  passwords in app logs  expected none (SPEC.md:348)  got none"
    fi
    if [ -s "$secrets" ] && printf '%s' "$logs" | grep -qF -f "$secrets"; then
      echo "FAIL  ticket codes / webhook secrets in app logs  expected none (SPEC.md:348)  got a match"; status=1
    else
      echo "PASS  ticket codes / webhook secrets in app logs  expected none (SPEC.md:348)  got none ($(wc -l < "$secrets" | tr -d ' ') values checked)"
    fi
    if printf '%s' "$logs" | grep -q 'eyJ[A-Za-z0-9_-]*\.[A-Za-z0-9_-]*\.[A-Za-z0-9_-]*'; then
      echo "FAIL  JWTs in app logs  expected none (SPEC.md:348)  got a match"; status=1
    else
      echo "PASS  JWTs in app logs  expected none (SPEC.md:348)  got none"
    fi
    n5xx="$(printf '%s' "$logs" | grep -c '"res":{"statusCode":5')"
    if [ "$n5xx" != "0" ]; then
      echo "FAIL  5xx responses during the run  expected 0 (SPEC.md:350)  got $n5xx"; status=1
    else
      echo "PASS  5xx responses during the run  expected 0 (SPEC.md:350)  got 0"
    fi
  fi
fi

if [ "${SKIP_VERIFY:-0}" != "1" ]; then
  echo "## invariants (redteam/verify.sql)"
  if docker compose ps --status running -q db 2>/dev/null | grep -q .; then
    result="$(docker compose exec -T db psql -U app -d app -v ON_ERROR_STOP=1 -At -f - < redteam/verify.sql 2>&1)"
    rc=$?
    echo "$result" | sed 's/^/  /'
    if [ $rc -ne 0 ]; then
      echo "FAIL  invariant queries ran  expected success  got exit $rc"; status=1
    elif echo "$result" | grep -q '^VIOLATION'; then
      echo "FAIL  DB invariants  expected 0 violating rows (SPEC.md:185,191,226,266)  got violations above"; status=1
    else
      echo "PASS  DB invariants  expected 0 violating rows (SPEC.md:185,191,226,266)  got 0"
    fi
  else
    echo "SKIP  DB invariants  db container not running"
  fi
fi

if [ $status -ne 0 ]; then echo "# REDTEAM: FAIL"; else echo "# REDTEAM: PASS"; fi
exit $status
