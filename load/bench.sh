#!/usr/bin/env bash
# SPEC:347 benchmark (`make load`). Reproducible: every run
#   1. starts an isolated stack (Compose project `gatehouse-bench`, own volume, port 127.0.0.1:${BENCH_PORT:-18080}),
#      wiping that project's previous volume first, so the dev stack and its data are untouched;
#   2. seeds 1 org, 100 events, 10,000 tickets and 5,000 ledger entries through the API (load/seed.mjs);
#   3. runs the seven routes one after another, 50 concurrent clients each, default limit (load/bench.js, pinned k6);
#   4. checks the inventory and ledger invariants (load/verify.sql);
#   5. writes load/results/latest.json and load/results/latest-verify.txt, then removes the stack (KEEP=1 keeps it).
# Exit status is non-zero if any p95 threshold, shape check, unexpected status or invariant fails.
set -euo pipefail

cd "$(dirname "$0")/.."
PROJECT=gatehouse-bench
K6_IMAGE=grafana/k6:2.4.0
export BENCH_PORT=${BENCH_PORT:-18080}
COMPOSE=(docker compose -p "$PROJECT" -f docker-compose.yml -f load/docker-compose.bench.yml)
WORK=load/.bench
RESULTS=load/results

cleanup() {
  if [[ "${KEEP:-0}" != 1 ]]; then "${COMPOSE[@]}" down -v --remove-orphans >/dev/null 2>&1 || true; fi
}
trap cleanup EXIT

rm -rf "$WORK" && mkdir -p "$WORK" "$RESULTS"
echo "== 1/4 fresh isolated stack ($PROJECT, port $BENCH_PORT)"
"${COMPOSE[@]}" down -v --remove-orphans >/dev/null 2>&1 || true
"${COMPOSE[@]}" up -d --build --wait

echo "== 2/4 seed"
SEED_URL="http://127.0.0.1:$BENCH_PORT" node load/seed.mjs "$WORK/fixture.json"

echo "== 3/4 k6 ($K6_IMAGE)"
k6_status=0
docker run --rm --network "${PROJECT}_default" \
  -v "$PWD/load:/bench" \
  -e BASE_URL=http://app:8080 -e FIXTURE=/bench/.bench/fixture.json -e SUMMARY=/bench/.bench/summary.json \
  -e VUS="${VUS:-50}" -e DURATION_S="${DURATION_S:-30}" \
  "$K6_IMAGE" run --quiet /bench/bench.js || k6_status=$?

echo "== 4/4 invariants (load/verify.sql)"
"${COMPOSE[@]}" exec -T db psql -U app -d app -v ON_ERROR_STOP=1 -At -F ' | ' < load/verify.sql > "$WORK/verify.txt"
cat "$WORK/verify.txt"
# -At prints only rows: any row before the summary section is a violation.
violations=$(awk '/^== summary/ { exit } !/^==/ && NF { n++ } END { print n + 0 }' "$WORK/verify.txt")

cp "$WORK/summary.json" "$RESULTS/latest.json"
{
  echo "# load/verify.sql after the benchmark run of $(date -u +%Y-%m-%dT%H:%M:%SZ)"
  echo "# violating rows: $violations"
  cat "$WORK/verify.txt"
} > "$RESULTS/latest-verify.txt"

echo
echo "k6 exit: $k6_status · invariant violations: $violations · results: $RESULTS/latest.json, $RESULTS/latest-verify.txt"
[[ "$k6_status" == 0 && "$violations" == 0 ]]
