---
description: "Adapt and run the k6 load test, verify data integrity, fix bottlenecks"
---

# /load-test

1. Adapt `load/smoke.js` to this API: register/login in `setup()`, then exercise the main read and write
   endpoints in proportion to realistic use (e.g. 70% reads, 30% writes). Include one scenario where many VUs
   write to the SAME record (race detector).
2. `docker compose up -d --build`, then `make load`.
3. Read the k6 summary: p95 latency, error rate, failed checks. Thresholds: p95 < 500ms, errors < 1%.
4. After the run, verify data integrity with SQL (e.g. sum of transactions = balance, no negative values,
   no duplicates). Put the query in `load/verify.sql`.
5. If anything fails: check missing indexes (`EXPLAIN ANALYZE`), pool exhaustion (leaked clients, pool size),
   N+1 queries, missing locks. Fix, rerun, compare.
6. Record results (before/after numbers) in docs/ARCHITECTURE.md "Performance" section. Do not commit. Review flag: 🟡 SPOT-CHECK (p95, error rate, the `load/verify.sql` invariants and their result). End with the "Ready to commit" block, suggested message `perf: ...`.
