# Verification report

Date: December 5, 2026. Scope: the release fixes made on that date, the SPEC:347 load benchmark, and the
data invariants after load. The black-box red-team probe suite (`make redteam`) was not run for this report. Its results go in the
"Red-team probes" section below once it has run.

## Fixes verified

| Probe | Expected (SPEC) | Before | After | How it was verified |
|---|---|---|---|---|
| Buyer cancels while the hold runs out between the locked read and the cancelling `UPDATE` (sweeper disabled) | 409 `invalid_order_state`; order stays `pending`, its hold stays, nobody is promoted (SPEC:232–233, 272) | 200: the order was cancelled after its deadline, the hold was released and the next waitlisted buyer was promoted | 409; status, `held_count`, waitlist and outbox unchanged | `test/waitlist.test.ts` "409 when the hold runs out…". The test moves `expires_at` inside the transaction, so it doesn't depend on timing. With the `expires_at` condition removed from the `UPDATE`, the test fails with 200. |
| Staff member invites an unknown email to the org | 404 before 403 (SPEC:69) | 403 | 404 | `test/orgs.test.ts` "follows 401 → 404 (org) → 404 (readable email…)" |
| Owner invites an unknown email with an invalid `role` | 404 before 400 (SPEC:69) | 400 | 404 | same test |
| Staff member who leads no team creates a team under an unknown, other-org or non-UUID `parent_team_id` | 404 before 403 (SPEC:69, Addendum A) | 403 | 404 | `test/teams.test.ts` "team create: staff who leads nothing…" |
| Caller who can't manage the team adds a `user_id` that isn't an org member | 404 before 403 (SPEC:69, Addendum A rule 1) | 403 | 404 | `test/teams.test.ts` "team invite: a caller who cannot manage the team…" |
| Staff member PATCHes a team with an unknown, other-org or non-UUID `parent_team_id` | 404 before 403 (SPEC:69, Addendum A) | 403 | 404; a valid parent gives 403; teams unchanged | `test/teams.test.ts` "PATCH …: parent resolved before the owner check" |
| Ledger totals above `Number.MAX_SAFE_INTEGER` | exact integers (SPEC:263–266) | 500 | exact JSON integer literals, e.g. `"gross_cents":18014398509484484` | `test/refunds.test.ts` "exact totals past Number.MAX_SAFE_INTEGER" checks the raw response body (D-084) |
| Demoted owner sends PATCH or DELETE against the sole owner who demoted them, **after** the demotion committed | 403 `forbidden` (SPEC:69, 61) | 409 `last_owner` | 403; memberships unchanged | `test/orgs.test.ts` "a request started after the caller was demoted…" (PATCH and DELETE) |
| Same, but the request was **in flight** (access check passed as owner, then waited on the org lock while the demotion committed) | 409 `last_owner` (SPEC:150) | 409 | 409; memberships unchanged; one owner left | `test/orgs.test.ts` "a request in flight when the target demoted the caller…". The test holds the org lock, so the order of events is fixed. |
| Same routes: no token; known reference without permission; wrong-typed or malformed reference | 401 first; 403; 400 for authorized callers (SPEC:69) | unchanged | unchanged | the tests above plus the D-083 tests in `test/teams.test.ts` |

With the old files put back, these new tests fail: 403 or 400 instead of 404, and 500 for the ledger. All other
tests pass. Decisions: [D-019](DECISIONS.md), [D-083](DECISIONS.md), [D-084](DECISIONS.md). For D-019, the
"started after" test fails (409) when the `roleAtStart` condition is removed and the pre-lock check lets staff through.

## Load (SPEC:347)

`make load` ran on an isolated, freshly seeded stack: 1 org, 100 events, 10,000 tickets (500 void) and 5,000
ledger entries (4,500 payments and 500 refunds). Each of the seven routes ran for 30 s at 50 concurrent
clients with the default `limit`.

| Route | p95 | Other statuses |
|---|---:|---:|
| `GET /api/events` | 31 ms | 0 |
| `GET /api/events/{eventId}` | 12 ms | 0 |
| `GET /api/orders/{orderId}` | 16 ms | 0 |
| `GET /api/orgs/{orgId}/orders` | 36 ms | 0 |
| `GET /api/orgs/{orgId}/events/{eventId}/attendees` | 37 ms | 0 |
| `GET /api/orgs/{orgId}/ledger` | 39 ms | 0 |
| `POST /api/events/{eventId}/orders` | 93 ms | 0 |

p95 is measured on successful responses only. Any other status fails the run, so no 429s or errors were hidden.
All 609,754 shape checks passed. Full numbers: [`load/results/latest.json`](../load/results/latest.json).

## Invariants after load

[`load/verify.sql`](../load/verify.sql) returned **0 violating rows** on all 8 checks: sold and held counters
match recounts, nothing is oversold, each paid order has exactly one payment entry, ledger gross and refunded
totals match orders and voided tickets, each refund matches its tickets, and only paid orders have tickets.
Output: [`load/results/latest-verify.txt`](../load/results/latest-verify.txt).

## Red-team probes (`make redteam`, 2026-12-05)

Black-box run of `redteam/run.sh` against `http://localhost:8080` started with
`WEBHOOK_ALLOWED_HOSTS=host.docker.internal ORDER_HOLD_SECONDS=5 WEBHOOK_RETRY_BASE_SECONDS=1` (the dev override
`docker-compose.dev.yml` as well, so the test suite can reach Postgres). Every expectation cites a SPEC.md line.

**Fresh boot.** `docker compose down -v && docker compose up -d --build`: `/api/health` ok after 4 s; no errors or
warnings in the logs; `docker compose restart app` back in 1–2 s with orgs, users and tokens still valid (the JWT
secret persists in the volume). No manual step. One 500 on register right after the first boot came from the
previous session's stop hook recreating the DB container 17 s after boot, not from the app; the boot was redone
cleanly.

**Final run: 693 probes passed, 0 failed, 0 skipped.** Log scan clean: no card numbers, passwords, ticket codes,
webhook secrets or JWTs in `docker compose logs app`; no API 5xx. `redteam/verify.sql` (17 invariants: oversell,
counters, tickets per paid unit, ledger consistency, void tickets vs order status, pending expiry, duplicate codes,
check-in, idempotency and delivery duplicates, attempts ≤ 5, owner per org, `card_last4`, team depth and cycles)
returned 0 violating rows, also after the load run below.

Sections: error shape and precedence, pagination bounds, auth (garbage, tampered, `alg: none`, wrong secret, expired,
no-signature tokens; logout; lockout), orgs, events (local time, time zones, sales window, publish rules), orders
(holds, idempotency keys sequential and 50 parallel, replay without key, mass assignment), payments (declined,
expired, wrong CVC; card numbers never echoed), refunds (partial, mixed, double), waitlist, cancel, check-in,
CSV export (formula injection with `=`, `+`, `-`, `@`, tab, CR, full-width and invisible prefixes) and import
(limits, bad rows, duplicates), covers (PNG/JPEG magic bytes with wrong content type and vice versa, truncated
headers, polyglot, oversize → 413), webhooks (37 SSRF probes: loopback in every notation, 0.0.0.0, decimal and hex
IPv4, `[::1]`, IPv4-mapped IPv6, 10/8, 172.16/12, 192.168/16, 169.254.169.254, `fd00::`, `fe80::`,
`metadata.google.internal`, 100.64/10, nip.io rebinding names, `db:5432`, `app:8080`, userinfo tricks,
`ftp`/`file`/`gopher`/`javascript`/`dict` schemes; redirects not followed; HMAC `sha256=` over `timestamp.body`
verified; retry schedule; 5 attempts then stop; delete cancels pending deliveries), teams (CR-1 visibility, depth,
cycles, lead rules, old-format requests without `team_id`), concurrency (200 parallel buyers on 1 seat, 50 on 3,
parallel cancels, parallel refunds, parallel check-ins, parallel member adds) and time (hold expiry just before, at
and after `ORDER_HOLD_SECONDS`).

| Probe | Expected (SPEC line) | Before | After |
|---|---|---|---|
| Two owners demote each other at the same moment, over HTTP, 30 repeats | one 200, one 409 `last_owner` (SPEC:150) | 29 × `200 + 409`, 1 × `200 + 403` | **not changed, see open item 1** |
| Webhook retry while another receiver hangs for the 5 s timeout, `WEBHOOK_RETRY_BASE_SECONDS=1` | second attempt about 1 s after the first (SPEC:334) | 5.22 s: the worker awaited the whole batch before polling again | 1.0 s; `test/webhooks.test.ts` "a receiver that hangs does not delay other webhooks" fails on the old worker (435 ms gap with a 100 ms base vs expected ~100 ms) and passes on the new one (D-060) |
| Everything else above (691 probes) | per SPEC line printed by the script | pass | pass |

Probe-script fixes along the way (not app bugs): staff fixtures were not members of per-section orgs; replayed
idempotent responses were compared as text although JSONB reorders keys; `example.com` resolves to 127.0.0.1 inside
Docker on this machine, so the public-host probe uses `https://1.1.1.1/`; the 5xx log grep matched the worker's
own `statusCode` warn lines.

### Open items for the reviewer

1. **Mutual demotion over HTTP is 409 in 29 of 30 races and 403 in 1.** SPEC:150 asks for 409 "also when two owners
   demote each other at the same moment". Two sessions fixed this differently on 2026-12-05: this run first made the
   pre-lock role check let through a caller who was demoted by the target and whose change would leave no owner
   (12/12 gave 409), which a parallel session then replaced with the `roleAtStart` rule now in D-019 (a request whose
   access check already saw the caller as staff gets 403). Either way exactly one owner remains and the loser changes
   nothing. The probe stays strict on SPEC:150 and will fail about 3 % of runs under the current code. Decide: keep
   D-019 as written and relax the probe to accept 403 for the loser, or restore the pre-lock exception.
2. **Login lockout boundary.** SPEC:147 says "more than 10 failed logins". The app returns 429 on the request after
   the 10th failure even with the right password, so the 11th request is rejected rather than the 11th failure
   (D-015). Reported as INFO, not FAIL.
3. **Refund of a pending order → 400.** The script first expected 409; SPEC:69 precedence puts the validation error
   (no tickets to refund on a pending order) at 400 before any 409. Expectation corrected to 400.
4. **CR-1 old data.** "Data created before migration 010 still reads and updates" is covered by `test/teams.test.ts`
   CR-1.31, not by a black-box probe (no pre-migration data exists on a fresh boot).

### Short load (`redteam/load.js`, 50 VUs, 30 s, all seven SPEC:347 routes mixed)

Thresholds `p95 < 500 ms` per route and `http_req_failed < 1 %` all passed; 41,357 requests in 30 s (1,305/s),
0 failed; `redteam/verify.sql` returned 0 violating rows afterwards. This is a mixed run on the shared dev stack,
not the isolated SPEC:347 benchmark above.

| Route | p95 | max |
|---|---:|---:|
| `GET /api/events` | 13 ms | 144 ms |
| `GET /api/events/{eventId}` | 23 ms | 113 ms |
| `GET /api/orders/{orderId}` | 43 ms | 160 ms |
| `GET /api/orgs/{orgId}/orders` | 45 ms | 159 ms |
| `GET /api/orgs/{orgId}/events/{eventId}/attendees` | 44 ms | 158 ms |
| `GET /api/orgs/{orgId}/ledger` | 34 ms | 133 ms |
| `POST /api/events/{eventId}/orders` | 165 ms | 286 ms |

## Accepted risks

- A staff member can learn whether an email has an account (404 vs 403 on invite). Any signed-in user could already
  learn this by inviting the address to an org they own (D-083).
- The benchmark ran on one machine, under Docker Desktop. The numbers show headroom; they are not a capacity
  figure for production.
