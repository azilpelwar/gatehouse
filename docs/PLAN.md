# Build plan

Contract: `docs/API.md`. Data model: `docs/ARCHITECTURE.md`. Interpretations: `docs/DECISIONS.md`.
API only (D-001). Each slice = endpoints + migration + tests, then stop for review and commit.

Scoring weights (SPEC:352–360): hidden functional tests 40 · security 25 · correctness under load 15 · docs 10 ·
speed 10 (only with ≥ 80 % hidden tests). So: core purchase flow early, concurrency right the first time, ship early.

## Slices

### 0. `/scaffold` (cross-cutting, before any slice)
- docker compose: `db` (postgres:16, healthcheck, volume, no host port) + `app` on **8080** with `ORDER_HOLD_SECONDS=600`,
  `WEBHOOK_RETRY_BASE_SECONDS=2`, `WEBHOOK_ALLOWED_HOSTS=` defaults; `depends_on: service_healthy`.
- `GET /api/health`; migrations on boot under advisory lock; `app_secrets` bootstrap (D-006).
- Error handler with spec shape (D-002), deferred body-parse errors (D-009), 415→400 (D-010), 413, unknown route 404.
- Helpers: cursor pagination (sign/verify, limit parse) (D-003), `withTransaction`, `parseId` (non-UUID → 404, D-008),
  access-check preHandlers (`requireAuth`, `loadOrgMember`, `requireRole`).
- Single error formatter for every error source (D-002); `.strict()` zod schemas helper (D-050); DB-clock helper (D-051);
  `withTransaction` with lock-order helpers (`lockEvent`, `lockTicketTypes(sortedIds)`, ...) and 40P01/40001 retry
  that counts retries (D-049).
- Built in the scaffold step: error formatter, deferred body parsing, `parseBody`/`parseQuery`, `parseLimit` +
  signed cursors + `toPage`, `parseId`, `sortedIds`, `withTransaction` (retry counter), `dbNow`, `app_secrets`,
  `requireAuth` (JWT only). **Deferred to the slice that creates the tables:** session check in `requireAuth`
  (slice 1), `loadOrgMember`/`requireRole` (slice 2), `lockEvent`/`lockTicketTypes(sortedIds)` and friends (the
  events/ticket-type slices). Repos must pass `created_at::text` as the cursor `t` (microsecond precision).
- Tests: health · **exact error key set `{"error":{"code","message"}}`** (deep-equal on keys) for: unknown route 404,
  bad JSON 400, wrong content-type 400, unknown body field 400, 413 body limit, 401 from the JWT plugin, 429 from the
  rate limiter, forced 500 (generic message, no stack) · error responses are `application/json` · pagination util
  (limit 0/101/abc, forged cursor, cursor from another list).

### 1. `auth` — register, login, logout, me ✅ done
Tables: `users`, `sessions`, `login_failures`.
Tests: register 201 shape (no hash/token in user) · duplicate email any casing 409 `email_taken` · password 9/10/1024/1025
chars · bad email · login 200 · wrong password and unknown email give identical 401 body · 10 failures then 11th
(right password) → 429, window passes → 200 (short window via config in tests) · **concurrency**: 20 parallel wrong
attempts on a fresh email → exactly 10 × 401 and 10 × 429; 10 failures then 5 parallel right-password attempts → all 429;
parallel attempts on two different emails don't block each other · logout 204 then same token 401 · other token still
works · expired token (clock) 401 · tampered / `alg:none` token 401 · `/me` 200/401.

### 2. `orgs` — orgs and members ✅ done
Tables: `orgs`, `memberships`.
Tests: create 201 + creator owner · slug rules (2/3/40/41 chars, uppercase, underscore) · `slug_taken` · list only
mine with role · non-member GET → 404 · members list · add member: 201, unknown email 404, already member 409 (both
roles), staff caller 403 · PATCH/DELETE non-member target 404 · last owner demote/remove 409 · **concurrency**: two
owners demote each other in parallel → exactly one 200, one 409, one owner remains · removed member loses access (404).

### 3. `events` — events, ticket types, publish, public routes (cancel comes in slice 9) ✅ done
Tables: `events`, `ticket_types`.
Tests: create draft 201, UTC conversion (`2027-03-14T10:00` Toronto → `14:00Z`, after DST) · DST gap
`2027-03-14T02:30` → 400 `invalid_local_time` · overlap `2027-11-07T01:30` Toronto → earlier (`05:30Z`) · unknown tz
400 · ends ≤ starts 400 · offset in local time 400 · PATCH partial, tz-only change recomputes · publish without
ticket types 409 `no_ticket_types` · publish twice 200 · ticket type bounds (price 0/100,000,000/+1, qty 0/1/1,000,000/+1,
max_per_order 0/1/1000/1001, default 10) · `remaining` · quantity below sold+held 409 (after slice 5 adds orders,
extend) · public list only published, `?org=` unknown slug → empty list · public detail draft → 404 · staff can
create/publish · non-member 404 · attendee (non-member) on org routes 404 · pagination over events.

### 4. `webhooks` — registration, outbox, delivery worker, SSRF guard ✅ done
Tables: `webhooks`, `webhook_events`, `webhook_deliveries`, `webhook_attempts`.
Provides `emit(client, orgId, type, data)` used by later slices (writes event + fan-out rows in the caller's transaction).
Tests: create 201 returns secret once, list hides secret · staff 403 · scheme `ftp:` 400 · `http://127.0.0.1`,
`localhost`, `10.0.0.1`, `169.254.169.254`, `[::1]`, `[::ffff:127.0.0.1]`, `0.0.0.0` → 400 · allowed host exempt
(case-insensitive) · unknown event type 400 · delivery to a local test receiver: body shape, signature verifies, same
`id` on retry · 500 then 200 → 2 attempts with backoff (base set to small value) · 3xx not followed = failure · 5 s
timeout · max 5 attempts · deliveries list · delete stops delivery · delivery-time re-check blocks a host that now
resolves private.

### 5. `orders` — create, get, list, cancel, expiry sweeper
Tables: `orders`, `order_items`, `idempotency_keys`.
Tests: create 201 pending with `expires_at` = now + hold · draft/cancelled/unknown event 404 · foreign ticket type 400 ·
lines summed > max_per_order 400 `max_per_order_exceeded` · before `sales_start` / at `sales_end` / after start 409
`sales_closed` · sold out all-or-nothing (second line fails → first not held) · free order paid immediately, tickets
issued, no ledger · idempotency: missing key 400, 256-char key 400, non-printable 400, replay same status+body,
reordered/split lines = same body, different body 409, failed request (sold_out) doesn't burn key · **replay after
rules change returns the original 201 body**: after `max_per_order` is lowered below the order, after `sales_end`
passes, after the type sells out, after the order is paid or cancelled, after the event is cancelled · replay with a
malformed body → 400, with a different body → 409 · same key used for a refund doesn't collide · cancel 200,
releases stock, non-pending 409 · buyer vs org staff (403) vs stranger (404) on cancel · GET by staff 200 without
codes · `/me/orders`, org orders list · expiry (`ORDER_HOLD_SECONDS` small in tests) → `expired`, stock released,
cancel after `expires_at` 409 · **concurrency**: 50 parallel buyers on 10 units → exactly 10 units held, rest 409;
20 parallel same-key requests on the **last** units → one order, all 20 responses identical 201 (none `sold_out`);
multi-type orders in opposite line orders don't deadlock (zero retries).

### 6. `payments` — pay, ledger write, tickets, `/me/tickets`
Tables: `tickets`, `ledger_entries`.
Tests: pay 4242 → 200 paid, `card_last4`, one ticket per unit, codes 43-char base64url and unique, ledger payment =
total, `order.paid` emitted · 4000…0002 → 402, still pending · other card / number type / missing → 400
`invalid_card` · pay twice → 409 · pay after `expires_at` → 409 even if still pending · org staff pays someone's
order → 403, stranger 404 · card number absent from logs and DB · `/me/tickets` by holder email (case-insensitive) ·
**concurrency**: 20 parallel pays → one 200, one ledger entry, N tickets.

### 7. `refunds` — refunds and ledger endpoint
Tables: `refunds`, `refund_tickets`.
Tests: partial refund 201 → `partially_refunded`, then the rest → `refunded` · amount = ticket prices ·
**zero-cent refunds (D-048)**: refund a free paid order → 201, `refund.amount_cents` 0, exactly one `refund` ledger
entry with `amount_cents` 0, summary unchanged, `order.refunded` emitted, order `refunded`; refund only the 0-price
tickets of a mixed order → 0-cent entry, order `partially_refunded` · replay of a refund after the order became
`refunded` → original 201 · replay by an owner since demoted to staff → 403 · tickets void,
`remaining` back up · ticket of another order 400 · void ticket 409 `already_refunded` · checked-in 409
`ticket_checked_in` (after slice 10, extend) · mixed list → nothing refunded · pending order 409 · staff 403 ·
idempotency replay / conflict · ledger: pagination + summary over whole org on every page, net = gross − refunded ·
**concurrency**: parallel refunds of the same ticket with different keys → one succeeds; parallel buy+pay+refund
storm → `gross_cents` = Σ ever-paid order totals, `refunded_cents` = Σ refunded ticket prices.

### 8. `waitlist` — join, leave, position, promotion
Tables: `waitlist_entries`.
Tests (contract in API.md "Waitlist contract"): join when remaining 0 → position 1, 2, 3 · remaining > 0 → 409
`not_sold_out` · twice → 409 · started event 409 `sales_closed` · draft event 404 · type of another event 404 · leave
204 then positions behind shift by one · leave and re-join → back of the line · leave when absent 404 · `/me` 404 when
absent · promotion on buyer cancel, expiry and refund: first by `seq` gets a pending order of quantity 1 at current
price with fresh `expires_at`, removed from list, `waitlist.promoted` emitted, synchronous for cancel/refund and
≤ 2 s after `expires_at` for expiry · cancel of a 3-unit order with 2 people waiting → 2 promoted in order, 1 unit back
to `remaining` · promoted order expires → next person promoted · promoted order cancelled → next promoted · free
type → promoted order `paid` with ticket + `order.paid` · sales_end passed → still promoted · **event already started
(PATCH start into the past) → still promoted, `remaining` stays 0, and the promoted order can be paid** · join after
start → 409 `sales_closed` · raising `quantity` → no promotion · stock goes public only after
list empty (a buyer racing the release gets `sold_out` while anyone waits) · **concurrency**: 50 parallel joins →
positions exactly 1..50; a leave racing a promotion → user either promoted or gone, never both, and nobody skipped.

### 9. `event-cancel` — cancel an event
Tests: owner 200, staff 403 · cancel draft OK · all non-void tickets void incl. checked-in · paid orders refunded with
ledger entries + `order.refunded` per order · partially_refunded order refunds only remaining tickets · **free paid
order (D-037, D-048)** → `refunded`, one 0-cent refund + one 0-cent ledger entry + `order.refunded`; summary unchanged ·
pending order after a declined card (402) → `cancelled`, no refund, no ledger entry, no `order.refunded`, hold released · mixed event (paid, free, comp, pending, checked-in) → ledger `refunded_cents` rises by exactly the paid non-void
ticket prices · pending orders
cancelled · waitlist cleared, no promotion · comps voided, no ledger · `event.cancelled` emitted · second cancel 409 ·
edit/publish/add ticket type/orders after → 409 `event_cancelled` / 404 public · ledger invariants hold.

### 10. `check-in` — check-in, attendees, CSV export
Tests: valid → 200 checked_in + `checked_in_at` + `ticket.checked_in` emitted · second → 409 `already_checked_in` ·
void → 409 `ticket_void` · unknown code / other event's code → 404 · **concurrency**: 20 parallel scans → exactly one
200 · attendees list all statuses, no codes · `?q=` case-insensitive on name/email, `%` and `_` literal · export header
and rows, formula cells (`=1+1`, `+`, `-`, `@`) neutralised, quotes/newlines in names round-trip · content type.

### 11. `csv-import` — attendee import
Tests: 3 valid rows → imported 3, comps with order_id null, no ledger, `remaining` down · invalid rows reported with
1-based row numbers while valid rows import · unknown ticket type name · header missing column → 400 · not multipart
→ 400 · 1,048,577-byte file → 413 · 1,001 rows → 413 (1,000 OK) · valid rows exceed remaining → 409 `sold_out`, nothing
created · BOM and quoted fields · cancelled event 409 · staff allowed, non-member 404.

### 12. `covers` — upload and serve
Tables: `event_covers`.
Tests: PNG and JPEG detected by bytes (wrong filename/content-type ignored) · GIF / text / PNG-named text → 400
`unsupported_media_type` · 5,242,881 bytes → 413 (5,242,880 OK) · replace · `cover_url` on event, null before ·
public GET correct `Content-Type` for published, 404 for draft · non-member 404.

### Interaction tests (`test/interactions.test.ts`, written alongside the slices that make them possible)
Each fires the two operations in parallel ~20 times and asserts the end state plus zero deadlock retries (D-049):
- pay vs event cancel → either (paid then refunded with ledger payment + refund) or (cancelled, 409 to pay, no ledger)
- order create vs event cancel → no pending/paid order survives without being cancelled/refunded
- pay vs expiry at the boundary (`ORDER_HOLD_SECONDS=1`) → never `paid` with a pay timestamp after `expires_at`, held/sold counts exact
- buyer cancel vs pay → exactly one wins
- refund vs check-in on the same ticket → exactly one wins with the matching 409 for the other
- refund vs refund (different keys, overlapping tickets) → each ticket refunded once, ledger matches
- ticket-type quantity PATCH (down to sold+held) vs order create → never `sold + held > quantity`
- **inline expiry on a multi-type order (D-053)**: order O holds types A and B and is overdue; in parallel run create
  order on A only, create order on B only, the sweeper, and pay of O → O expired exactly once, A and B counts exact,
  zero deadlock retries (repeat 20×)
- waitlist leave vs release-promotion → see slice 8
- mutual owner demotion → see slice 2
- storm: 50 clients buying, paying, cancelling and refunding across 3 types → `load/verify.sql` invariants:
  `sold_count`/`held_count` equal recount from tickets/orders; `gross_cents` = Σ totals of orders ever paid;
  `refunded_cents` = Σ prices of tickets voided by refund or cancellation; no ticket in two refunds.

### Then
**Requested for `/load-test` (human, 2026-12-05):** implement and run the SPEC:347 benchmark for
`GET /api/events` and `GET /api/events/{eventId}` on an **isolated** seeded stack (its own compose project and volume,
not the dev DB) with 100 events, 10,000 tickets and 5,000 ledger entries in one org. Default list `limit`, 50
concurrent clients, each route tagged with its own `p(95)<500` threshold. Check every successful response's shape
(list: `items` of 50 events + `next_cursor`; detail: `{event, ticket_types}`), and count and report every non-200 by
status, including 429, failing the run on any. Fast error responses must never help the latency gate pass. A
preliminary run (2026-12-05, 100 events × 3 types only, no tickets or ledger yet): list p95 24 ms, detail p95 32 ms,
0 failures at the 1,000,000/min default (D-012).

`/edge-cases` → `/security-review` → `/redteam` (mid-way: run after slice 6) → `/load-test` (seed: 1 org, 100
events, 10,000 tickets, 5,000 ledger entries; p95 < 500 ms at 50 VUs on the routes in SPEC:347) → `/docs`
(README, ARCHITECTURE, root `DECISIONS.md` + `HARNESS.md` per D-046) → `/ship` (`make fresh-clone`).
Addenda will arrive mid-event (SPEC:17): handle each with `/change-request`.

## Release gates (all must pass before `/ship`; D-052)

| Gate | Target (SPEC line) | How |
|---|---|---|
| Boot | `GET /api/health` → `200 {"status":"ok"}` on **:8080** within **60 s** of `docker compose up` (SPEC:33) | `make fresh-clone`: wall-clock deadline from just before `docker compose build` + `up -d` (build counted), `curl --max-time 2`, a late success fails; prints build and start→healthy times. Budgets: build ≤ 40 s (multi-stage, `npm ci` with lockfile, prod deps only), start→healthy ≤ 15 s (DB healthcheck every 1 s, migrations < 2 s). |
| Restart | data survives `docker compose restart`; healthy again ≤ 60 s (SPEC:34) | redteam boot probe: create user → restart → login works with the old token |
| Reset | `docker compose down -v && up` gives an empty, healthy app (SPEC:34) | redteam boot probe |
| Latency | p95 < 500 ms **per route** at **50 constant VUs** (SPEC:347) | `load/gatehouse.js` (k6) with per-route tags and thresholds `http_req_duration{route:X}: p(95)<500` for: public event list, public event detail, order detail, org order list, attendee list, ledger, order creation, all at default `limit`. Seeded by `load/seed.sql` in one transaction: 1 org, 100 published events, 10,000 tickets, 5,000 ledger entries. Contention scenarios run separately so they don't distort the measured p95. |
| Integrity | invariants hold after the load run | `load/verify.sql` (see Interaction tests storm) returns zero violating rows |
| Errors | `http_req_failed` < 1 %, no 5xx at all | k6 thresholds + grep app logs for `"statusCode":5` |

`Makefile` `BASE_URL` and `load/smoke.js` default to port 8080 (SPEC:32), overriding the harness's 3000.

## Risks

| Risk | Why | Mitigation |
|---|---|---|
| Oversell | scored as the most expensive bug (SPEC:191) | row locks in id order + DB `CHECK (sold+held ≤ quantity)`; 50-way parallel test |
| Double pay / double tickets | concurrent pay | conditional `UPDATE ... WHERE status='pending'` + unique payment ledger row |
| Ledger drift | refunds + cancellation + concurrency (SPEC:266) | ledger written only in the same tx as the state change; invariant test after storm |
| Idempotency races | concurrent same key (SPEC:221) | PK insert in the same tx; loser blocks then replays |
| SSRF via webhooks | security score, metadata IP | resolve, block ranges incl. IPv4-mapped v6, pin IP at connect, no redirects, recheck at delivery |
| Error precedence | 401→404→403→400→409 is unusual | access checks before body validation; per-endpoint tests |
| Webhook exactly-once across restart | SPEC:335 | transactional outbox + leased worker; same `id` per retry |
| DST conversion | SPEC:173–174 | round-trip via Intl, explicit gap/overlap tests |
| p95 on lists with 10k tickets | SPEC:347 | composite indexes `(scope, created_at, id)`, keyset cursor, ledger SUM on index, pool 20 |
| Rate limiter blocks the graders | harness default 10/min; all clients share Docker's gateway IP | per-email lockout + 1,000,000/min per-IP backstop (D-012); burst test in `test/errors.test.ts` |
| CSV formula injection, huge uploads | SPEC:303, 308, 313 | escaping (D-038), multipart limits, row cap |
| Secrets in logs | SPEC:348 | pino redact `authorization`, `password`, `card_number`, `secret`, `token`; never log bodies |
| Release checks pass while spec targets fail | smoke p95 is blended on an empty DB; boot check used to count iterations, not time (D-052) | Release gates above; wall-clock deadline including build |
| Out-of-order locks in inline expiry | multi-type overdue orders (D-053) | two-phase discover → lock union → re-check |
| Cross-operation races | pay vs cancel, refund vs check-in, expiry vs pay (D-049) | global lock order + interaction tests |
| Replays failing after rules change | idempotency checked after business rules (D-031) | key lookup under advisory lock first; replay tests |
| Parallel password guessing | count-then-insert race (D-015) | per-email advisory lock across count, verify and insert |
| 0-cent refund hits a CHECK → 500 | ledger `amount > 0` (D-048) | `>= 0` for refunds; tests |

## Trap list

Each line: what a hidden test can catch → what we do · SPEC line.

**Contract basics**
1. Port 8080, routes under `/api`, health `200 {"status":"ok"}` within 60 s · SPEC:32–33
2. Data survives `docker compose restart` (named volume, no in-memory state, secrets in DB) · SPEC:34
3. Timestamps end in `Z`; money integer cents · SPEC:36
4. Error body exactly `{"error":{"code","message"}}` from every source (plugins too), lowercase codes, exact spelling · SPEC:48–84
5. Precedence 401 → 404 → 403 → 400 → 409 (e.g. staff + bad body on cancel → 403; non-member + bad body → 404) · SPEC:69
6. Cross-tenant always 404, never 403 · SPEC:67
7. Pagination: default 50, `limit=101` → 100 items max, `limit=0` → 400, forged cursor → 400, oldest first, `next_cursor: null` at end · SPEC:86
8. Malformed input (bad JSON, wrong types, huge strings, unexpected fields) → 4xx never 500; unexpected body fields → 400 (D-050) · SPEC:350

**Auth**
9. Password 10 OK / 9 → 400; 1,024 OK / 1,025 → 400 · SPEC:143
10. Email case-insensitive duplicate → 409 `email_taken`; login with different casing works · SPEC:144
11. Same 401 message for unknown email and wrong password · SPEC:145
12. Token valid 24 h; logged-out token → 401 · SPEC:146
13. >10 failed logins / 60 s / email → 429 even with right password; per email, not per IP; parallel guesses can't exceed 10 × 401 · SPEC:147 (D-015)
14. `user` never has hash or token fields · SPEC:151

**Orgs**
15. Slug 3–40, `[a-z0-9-]`; 409 `slug_taken` · SPEC:148
16. Add member: unknown email 404; existing member 409 `already_member` whatever role; PATCH/DELETE non-member 404 · SPEC:149
17. Last owner demote/remove → 409 `last_owner`, including concurrent mutual demotion · SPEC:150
18. Staff doing owner-only action → 403; non-member → 404 · SPEC:119

**Events**
19. Create returns `status: "draft"` · SPEC:157
20. Unknown tz → 400 `validation_error`; DST gap → 400 `invalid_local_time`; overlap → earlier instant · SPEC:170–174
21. Responses carry both `starts_at_local`/`ends_at_local` and UTC `starts_at`/`ends_at` · SPEC:172
22. `ends_at` must be strictly after `starts_at` → else 400 · SPEC:175
23. Publish with no ticket types → 409 `no_ticket_types`; publish published → 200 no change · SPEC:180
24. Any change to a cancelled event or its ticket types → 409 `event_cancelled` · SPEC:181
25. Draft/cancelled → 404 on public routes; `?org=unknown` → empty list · SPEC:165–166, 182
26. price 0–100,000,000; quantity 1–1,000,000; max_per_order 1–1,000 default 10 (all inclusive) · SPEC:183
27. No `sales_end` → open until start; sales always close at start · SPEC:184
28. `remaining` = quantity − sold − held (held includes pending orders) · SPEC:185
29. Lower quantity below sold+held → 409 `quantity_below_sold` · SPEC:186
30. Org event detail returns `{event, ticket_types}`, any status · SPEC:159

**Orders and payment**
31. Order on draft/cancelled/unknown event → 404 · SPEC:207
32. All-or-nothing; failure → 409 `sold_out`, nothing held · SPEC:208
33. Ticket type of another event → 400 `validation_error` · SPEC:209
34. Lines summed per type; > max_per_order → 400 `max_per_order_exceeded` · SPEC:210
35. Outside window or after start → 409 `sales_closed` · SPEC:211
36. `expires_at` = now + `ORDER_HOLD_SECONDS` (seconds, from env) · SPEC:44, 212
37. Total 0 → created `paid`, tickets issued, no ledger entry · SPEC:213
38. Idempotency-Key required, 1–255 printable ASCII; per user; same body → same status+body; reordered/split lines
    = same body; different → 409 `idempotency_conflict`; failed request doesn't consume key; concurrent → one order;
    replay returns the original status+body even after rules/state changed (D-031) · SPEC:217–221
39. Card 4242… → paid; 4000…0002 → 402 `payment_declined`, order stays pending; anything else 400 `invalid_card` · SPEC:225
40. Pay non-pending → 409 `invalid_order_state`; never double charge · SPEC:226
41. Card number never stored/logged; `card_last4` allowed · SPEC:227
42. One `payment` ledger entry = total; one ticket per unit · SPEC:228
43. Pay/cancel at or after `expires_at` → 409 even if status still `pending` · SPEC:232
44. Cancel releases stock immediately; non-pending → 409 · SPEC:233
45. Pay/cancel by org owner/staff who isn't buyer → 403; others 404 · SPEC:117, 121
46. Ticket codes ≥ 128 bits random; `holder_email` defaults to buyer email · SPEC:238–239
47. `/me/tickets` by holder email · SPEC:200

**Refunds, ledger, waitlist**
48. Refund only `paid`/`partially_refunded` else 409 `invalid_order_state` · SPEC:253
49. Ticket from other order → 400; void → 409 `already_refunded`; checked-in → 409 `ticket_checked_in`; any failure → nothing refunded · SPEC:257
50. Status → `refunded` when all tickets void, else `partially_refunded` · SPEC:256
51. Refund idempotent with key; a refund of free tickets is a 0-cent refund with exactly one ledger entry (D-048) · SPEC:258–259
52. Summary covers whole org on every page; net = gross − refunded; invariants after concurrency · SPEC:263–266
53. Waitlist join: not started (409 `sales_closed`), remaining 0 (409 `not_sold_out`), twice 409 `already_on_waitlist`; promotion has no start/sales-window condition · SPEC:270–274 (D-036)
54. Positions 1-based, strict FIFO by commit order, shift on leave/promote; leave when absent 404; `/me` 404 when absent · SPEC:249, 271 (D-036)
55. Release → first in line gets pending order for **1** ticket, removed, `waitlist.promoted`; price 0 → paid · SPEC:272
56. Promoted order expires/cancelled → next promoted; stock public only when list empty · SPEC:273–274
57. Event cancel: voids checked-in too, refunds paid (free paid orders → 0-cent refund), cancels pending, clears waitlist, fires `event.cancelled` · SPEC:187 (D-037)

**Check-in, CSV, covers**
58. Second check-in 409 `already_checked_in`; concurrent → exactly one 200; void → 409 `ticket_void`; other event / unknown → 404 · SPEC:290–291
59. `?q=` case-insensitive substring of name or email; `%` `_` literal · SPEC:295
60. Import: `row` counts data rows from 1; invalid rows skipped, valid imported; over remaining → 409 `sold_out` all-or-nothing · SPEC:300–302
61. Import > 1,048,576 bytes or > 1,000 rows → 413 `payload_too_large` (exactly 1,000 rows OK) · SPEC:303
62. Export columns exactly `ticket_id,email,name,ticket_type,status,checked_in_at`; every status; formula-safe · SPEC:307–308
63. Cover sniffed from bytes; else 400 `unsupported_media_type`; > 5,242,880 → 413; correct Content-Type; `cover_url` null by default · SPEC:312–315

**Webhooks**
64. Secret only in create response · SPEC:321–322
65. Body `{id, type, created_at, data}`; `id` same on retries; no ticket codes · SPEC:330–331
66. Signature `sha256=` + hex HMAC of `timestamp + "." + raw_body`; timestamp in **seconds** · SPEC:332
67. Async; never slows or fails the triggering request · SPEC:333
68. Non-2xx / redirect / > 5 s = failure; no redirect following; 5 attempts total; delay `base × 2^(n−1)` **seconds** · SPEC:334
69. Exactly one logical delivery per action per webhook, across restart · SPEC:335
70. Only http/https; private/loopback/link-local/metadata rejected at register (400) and delivery; `WEBHOOK_ALLOWED_HOSTS` exact, case-insensitive · SPEC:339–341
71. Deliveries list items have `status_code` (null when no response) and `created_at` · SPEC:324

## Open questions (answer in chat; defaults are already planned)
1. D-005: spec says 24 h tokens; harness says ≤ 1 h. Planned: spec (24 h + server-side revocation).
2. ~~D-012: harness wants 10/min per IP on `/auth/*`, which would likely fail the hidden tests.~~ **Resolved:** per-email
   lockout + per-IP backstop of 1,000,000/min (the old 20,000/min returned 429 to 92 % of a 50-client k6 run).
3. D-050: spec says unexpected fields get a 4xx; AGENTS.md says strip them. Planned: reject with 400.
