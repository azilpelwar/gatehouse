---
description: "Attack the running app from outside: spec conformance, security, concurrency, idempotency, limits, fresh boot, load"
argument-hint: "[focus area, optional]"
---

# /redteam

Arguments: $ARGUMENTS

You are now the attacker and the judges' hidden test suite. Your goal is to make this app fail. Work **black-box**
against the running app over HTTP, not by reading the code. Expectations come from **SPEC.md** (quote the line),
never from docs/API.md or the tests, because those were written from the same reading of the spec that may be wrong.
Use `docs/harness/FAILURE-DRILL.md` as the checklist. Run it once mid-way (after the core slices) and again before
`/ship`. If arguments are given, focus on that area but still do step 1.

1. **Fresh boot.** `docker compose down -v`, then `docker compose up -d --build`. Time until `/health` is ok; read the
   logs for errors or warnings. Restart the app container (`docker compose restart app`) and confirm it comes back
   and data survives. Anything that needs a manual step is a failure.
2. **Write the attacks as a repeatable script** in `redteam/` (`redteam/run.sh` calling a Node script that uses `fetch`
   against `BASE_URL`, default `http://localhost:3000`). It creates its own users and data, prints one line per
   probe (`PASS|FAIL  <probe>  expected <x> (SPEC.md:<line>)  got <y>`) and exits non-zero on any FAIL.
   `make redteam` runs it.
3. **Spec conformance.** For every status code, error code, field name, limit, default, unit and TTL that SPEC.md
   states, send the request that should trigger it, including just inside and just outside each limit.
4. **Security.** Two users: user B on every one of user A's resources (read, update, delete, list filters) → 404.
   Tokens: none, garbage, tampered payload, `alg: none`, wrong secret, expired → 401. Mass assignment of
   server-owned fields. Injection strings in every string field and query param. Body over the size limit, malformed
   JSON, wrong content type, invalid UUIDs, huge or negative pagination. Login timing for unknown vs known email.
   If `web/` exists: stored XSS through any field the UI renders.
5. **Concurrency and idempotency.** Fire 50–200 parallel requests at the same scarce resource (last seat, same
   balance, same hold). Replay the same request with the same idempotency key, sequentially and in parallel; replay
   without the key. Then run the invariant queries in `load/verify.sql` (no oversell, no negative values, no
   duplicates, totals add up).
6. **Time.** Anything with a TTL or expiry: just before, at, and just after the boundary (use the test clock or a
   short configured TTL). Timezone offsets in inputs.
7. **Change requests** (if `docs/CHANGE-REQUESTS.md` exists): requests in the old format still work, and data
   created before each CR's migration still reads and updates correctly.
8. **Short load.** `make load` with the thresholds from `/load-test`; note p95 and error rate.
9. **Fix and report.** For every FAIL: add a regression test in `test/`, fix the code, rerun `make check` and
   `make redteam` until clean. Write `docs/REDTEAM.md`: date, a table `probe | expected (SPEC line) | before | after`,
   anything you could not fix or chose to accept (with why), and the load numbers.
10. Do not commit. Start your reply with the review flag
    (🔴 REVIEW CAREFULLY: the FAIL → fixed list, every accepted or unfixed item, and any expectation where you
    had to interpret the spec), then the summary, then the "Ready to commit" block with suggested message
    `test(redteam): <summary>`.
