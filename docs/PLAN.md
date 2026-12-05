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

### 2b. `teams` — nested teams, team members, team-scoped access (CR-1) ✅ done
Tables: `teams`, `team_memberships`; columns `events.team_id`, `webhooks.lead_user_id` (migration 010).
Provides `src/modules/teams/access.ts` (`loadAccess`, `canSee`, `leads`, `eventTeamFilter`, `ledTeamFilter`): every
later slice uses it for rule 8 and the lead rules. Scope and tests: "CR integration → CR-1" below.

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

### 5. `orders` — create, get, list, cancel, expiry sweeper ✅ done
Tables: `orders`, `order_items`, `idempotency_keys`, plus `tickets` (pulled forward for free orders, D-067).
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
- [CR-1.20] `GET /orders/{id}`: staff in a team who don't cover the order's event → 404 (unless buyer); pay/cancel by
  such staff → 404, not 403; `GET /orgs/{orgId}/orders` filtered with `eventTeamFilter`. Order creation is public
  (rule 9): a team-restricted staff member buys and reads their own order on any published event.
- [CR-1.28b] `emit(client, orgId, eventId, 'order.paid', ...)` for free orders passes the order's event id.

### 6. `payments` — pay, ledger write, tickets, `/me/tickets` ✅ done
Tables: `ledger_entries` (`tickets` already exists, D-067).
Tests: pay 4242 → 200 paid, `card_last4`, one ticket per unit, codes 43-char base64url and unique, ledger payment =
total, `order.paid` emitted · 4000…0002 → 402, still pending · other card / number type / missing → 400
`invalid_card` · pay twice → 409 · pay after `expires_at` → 409 even if still pending · org staff pays someone's
order → 403, stranger 404 · card number absent from logs and DB · `/me/tickets` by holder email (case-insensitive) ·
**concurrency**: 20 parallel pays → one 200, one ledger entry, N tickets.
- **Post-lock expiry (D-070):** pay locks L2 → L3 all the order's types → L4 via `lockOrderForStateChange`
  (src/modules/orders/service.ts) and checks expiry before deciding whether to decline. An approval checks expiry
  again atomically with the paid update, using the same timestamp as `paid_at`. Test: hold the
  order row `FOR UPDATE` in a test transaction while the buyer's pay waits on it, let `expires_at` pass, release →
  `409 invalid_order_state`, order still `pending`, no tickets, no ledger entry, `sold_count`/`held_count` unchanged.
  A second test expires the hold between the locked read and the update and verifies the same outcome and no outbox event.
- [CR-1.28b] `order.paid` emitted with the order's event id (a lead of that event's team receives it, others don't).
- [CR-1.30] `/me/tickets` and the buyer's own order are unaffected by the buyer's team memberships.

### 7. `refunds` — refunds and ledger endpoint ✅ done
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
- [CR-1.25] Refunds: owner, or a lead of the order's event (any ancestor team) → 201. Lead of another team who can
  still see the event (e.g. a no-team event, or a sibling team they also belong to) → 403; staff who can't see it
  → 404; non-lead staff → 403. A lead whose lead role was removed → 403 (and replays: access checked first).
- [CR-1.26] Ledger: owner sees all; lead sees only entries whose order's event they lead, `summary` over exactly those
  (on every page, same snapshot); staff who lead nothing → 403. Moving an event to another team moves its entries.
- [CR-1.28b] `order.refunded` emitted with the event id.

### 8. `waitlist` — join, leave, position, promotion ✅ done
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
- [CR-1.28b] `waitlist.promoted` emitted with the event id. [CR-1.30] Waitlist routes are public: teams don't apply.

### 9. `event-cancel` — cancel an event ✅ done
Tests: owner 200, staff 403 · cancel draft OK · all non-void tickets void incl. checked-in · paid orders refunded with
ledger entries + `order.refunded` per order · partially_refunded order refunds only remaining tickets · **free paid
order (D-037, D-048)** → `refunded`, one 0-cent refund + one 0-cent ledger entry + `order.refunded`; summary unchanged ·
pending order after a declined card (402) → `cancelled`, no refund, no ledger entry, no `order.refunded`, hold released · mixed event (paid, free, comp, pending, checked-in) → ledger `refunded_cents` rises by exactly the paid non-void
ticket prices · pending orders
cancelled · waitlist cleared, no promotion · comps voided, no ledger · `event.cancelled` emitted · second cancel 409 ·
edit/publish/add ticket type/orders after → 409 `event_cancelled` / 404 public · ledger invariants hold.
- [CR-1.24] Staff in a team who can't see the event → 404 (before 403); others staff → 403.
- [CR-1.28b] `event.cancelled` and each `order.refunded` emitted with the event id.

### 10. `check-in` — check-in, attendees, CSV export ✅ done
Tests: valid → 200 checked_in + `checked_in_at` + `ticket.checked_in` emitted · second → 409 `already_checked_in` ·
void → 409 `ticket_void` · unknown code / other event's code → 404 · **concurrency**: 20 parallel scans → exactly one
200 · attendees list all statuses, no codes · `?q=` case-insensitive on name/email, `%` and `_` literal · export header
and rows, formula cells (`=1+1`, `+`, `-`, `@`) neutralised, quotes/newlines in names round-trip · content type.
- [CR-1.21] Check-in, attendees list and CSV export on an event the caller doesn't cover → 404 (check-in: before the
  code lookup); covered events work as before.
- [CR-1.28b] `ticket.checked_in` emitted with the event id.

### 11. `csv-import` — attendee import ✅ done
Tests: 3 valid rows → imported 3, comps with order_id null, no ledger, `remaining` down · invalid rows reported with
1-based row numbers while valid rows import · unknown ticket type name · header missing column → 400 · not multipart
→ 400 · 1,048,577-byte file → 413 · 1,001 rows → 413 (1,000 OK) · valid rows exceed remaining → 409 `sold_out`, nothing
created · BOM and quoted fields · cancelled event 409 · staff allowed, non-member 404.
- [CR-1.22] Import on an event the caller doesn't cover → 404 before the multipart is read (before 413/400).
- Comps must raise `sold_count` (`addSold`): event cancel (slice 9) lowers `sold_count` for every voided comp, so
  without it a cancel with comps would fail `CHECK (sold_count >= 0)`. Add a cancel test with imported comps here
  (comps void, `sold_count` back to its earlier value, no refund or ledger entry).

### 12. `covers` — upload and serve ✅ done
Tables: `event_covers`.
Tests: PNG and JPEG detected by bytes (wrong filename/content-type ignored) · GIF / text / PNG-named text → 400
`unsupported_media_type` · 5,242,881 bytes → 413 (5,242,880 OK) · replace · `cover_url` on event, null before ·
public GET correct `Content-Type` for published, 404 for draft · non-member 404.
- [CR-1.23] Upload on an event the caller doesn't cover → 404 before 413/400; the public cover GET is unaffected.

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
**Done 2026-12-05:** `make load` (`load/bench.sh`) runs all seven SPEC:347 routes on the isolated seed and checks
`load/verify.sql`; all p95 values are 12–93 ms and no invariant was violated (README "Load results"). The two requests
below are covered by it, except the stale-holds order-creation comparison, which is still open.

**Requested for `/load-test` (human, 2026-12-05):** implement and run the SPEC:347 benchmark for
`GET /api/events` and `GET /api/events/{eventId}` on an **isolated** seeded stack (its own compose project and volume,
not the dev DB) with 100 events, 10,000 tickets and 5,000 ledger entries in one org. Default list `limit`, 50
concurrent clients, each route tagged with its own `p(95)<500` threshold. Check every successful response's shape
(list: `items` of 50 events + `next_cursor`; detail: `{event, ticket_types}`), and count and report every non-200 by
status, including 429, failing the run on any. Fast error responses must never help the latency gate pass. A
preliminary run (2026-12-05, 100 events × 3 types only, no tickets or ledger yet): list p95 24 ms, detail p95 32 ms,
0 failures at the 1,000,000/min default (D-012).

**Requested for `/load-test` (human, 2026-12-05), orders:** on the same isolated SPEC:347 seed (1 org, 100
events, 10,000 tickets, 5,000 ledger entries), benchmark **order creation**, **order detail** (`GET /api/orders/{id}`)
and the **org order list** (`GET /api/orgs/{orgId}/orders`, default `limit`) as separate tagged scenarios, 50
concurrent clients each, each route with its own `p(95)<500` threshold measured on successful responses only. Check
every success's shape (create: 201 `{order, tickets}`; detail: `{order, tickets}`; list: `items` + `next_cursor`).
Count and report every non-2xx by route and status (409 `sold_out` included) separately, so fast failures can't
help a p95 pass, and fail the run on any 5xx. After the run, verify inventory: `sold_count`/`held_count` equal the
recount from tickets and pending orders for every type (`load/verify.sql`). Plus a separate scenario with many
overdue holds on the purchased types (sweeper off or lagging) that reports order-creation p50/p95 with and without
the stale holds (D-070 inline expiry, up to Σ requested units of stale holds per request).

`/edge-cases` → `/security-review` → `/redteam` (mid-way: run after slice 6) → `/load-test` (seed: 1 org, 100
events, 10,000 tickets, 5,000 ledger entries; p95 < 500 ms at 50 VUs on the routes in SPEC:347) → `/docs`
(README, ARCHITECTURE, root `DECISIONS.md` + `HARNESS.md` per D-046) → `/ship` (`make fresh-clone`).
Addenda will arrive mid-event (SPEC:17): handle each with `/change-request`.

## CR integration

### CR-1 Teams (Addendum A, docs/CHANGE-REQUESTS.md; decisions D-062–D-066)

**Items and where they land** (✅ built in this change · ⬜ scheduled in a slice not built yet)

| Item | Rule | Slices | State |
|---|---|---|---|
| CR-1.1 | `POST /teams`: roots owner-only; children by owner or a lead of the parent/ancestor; others 403 | 2b teams | ✅ |
| CR-1.2 | `GET /teams`: any member, paginated | 2b | ✅ |
| CR-1.3 | `PATCH /teams/{id}`: owner only; rename / move / make root | 2b | ✅ |
| CR-1.4 | `team_cycle` on self/descendant parent, also under concurrent moves | 2b | ✅ |
| CR-1.5 | `team_too_deep` beyond 5 levels, on create and on move | 2b | ✅ |
| CR-1.6 | `DELETE /teams/{id}`: owner; `team_not_empty` (children or events); memberships removed | 2b | ✅ |
| CR-1.7 | `GET /teams/{id}/members`: any member, `{user, role}` | 2b | ✅ |
| CR-1.8 | Add team member: must be an org member, else 404 | 2b | ✅ |
| CR-1.9 | Add team member twice → 409 `already_member` whatever the role | 2b | ✅ |
| CR-1.10 | Lead adds only within subtree, only users already in that subtree; never a first team → 403 | 2b | ✅ |
| CR-1.11 | Remove team member: owner anywhere; not in team → 404 | 2b | ✅ |
| CR-1.12 | Lead can't remove anyone's last team (self included) → 403, also under concurrency | 2b | ✅ |
| CR-1.13 | Removing a user from the org removes all their team memberships | 2 orgs (FK cascade) | ✅ |
| CR-1.14 | `team_id` settable on event create/PATCH, on every event object (public too) | 3 events | ✅ |
| CR-1.15 | `team_id` not a team of this org → 404 | 3 | ✅ |
| CR-1.16 | Create: staff in teams → no team or a covered team, else 403; owners and staff in no team any | 3 | ✅ |
| CR-1.17 | Change `team_id`: owner, or lead of current **and** new team; leads never to null; others 403 | 3 | ✅ |
| CR-1.18 | Rules 2–4, 6–8 on event routes and the org event list (404, filtered) | 3 | ✅ |
| CR-1.19 | Staff who leave their last team see every event again | 2b + 3 | ✅ |
| CR-1.20 | Rule 8 on orders (detail, pay/cancel 404, org orders list) | 5 orders, 6 payments | ✅ |
| CR-1.21 | Rule 8 on check-in, attendees, CSV export | 10 check-in | ✅ |
| CR-1.22 | Rule 8 on CSV import | 11 csv-import | ✅ |
| CR-1.23 | Rule 8 on covers | 12 covers | ✅ |
| CR-1.24 | Rule 8 on event cancel | 9 event-cancel | ✅ |
| CR-1.25 | Leads refund orders of events they lead | 7 refunds | ✅ |
| CR-1.26 | Leads read the ledger: only led events' entries; `summary` over the same | 7 refunds | ✅ |
| CR-1.27 | Leads create/list/delete their own webhooks; owners see all; others 403 | 4 webhooks | ✅ |
| CR-1.28a | Lead webhook receives only events the lead leads at fire time (`emit` filter) | 4 webhooks | ✅ |
| CR-1.28b | Every emitting action passes its event id to `emit` | 5 ✅, 6 ✅, 7 ✅, 8 ✅, 9 ✅, 10 ✅ | ✅ |
| CR-1.29 | Lead removed from team keeps webhooks, which receive nothing until they lead again | 4 webhooks | ✅ |
| CR-1.30 | Public routes and buyers' own orders/tickets unaffected (rule 9) | 3 ✅, 5 ✅, 6 ✅, 8 ✅ | ✅ |
| CR-1.32 | Body references checked (404 → 403) before unrelated field 400s | 2b, 3 | ✅ |
| CR-1.33 | Team moves vs event writes: move first → write 404; write first → move waits | 2b, 3 | ✅ |
| CR-1.31 | Data from before CR-1 (no team, org-wide webhooks) reads, lists, updates, receives | 3, 4 | ✅ |

No conflict with SPEC.md beyond what the addendum changes: staff who can't see an event get 404 where SPEC:121 gave
403 for org staff (D-066).

**Retrofit now (done in this change):** migration `010_teams.sql` → `src/modules/teams/` (repo, access, service,
routes) → events (`team_id`, visibility in route preHandler and under lock, list filter) → webhooks (`lead_user_id`,
manager scope, `emit` filter) → `test/teams.test.ts`; `EVENT_KEYS` in `test/events.test.ts` gains `team_id`;
`emit` calls in `test/webhooks.test.ts` pass an event id.

**Merged into unbuilt slices:** lines tagged `[CR-1.k]` in slices 5–12 above.

**New slices:** 2b `teams` (inserted after orgs, before events; built in this change).

**Checklist** (ticked only when the named test exists and passes)
- [x] CR-1.1 team create permissions — 2b — test/teams.test.ts:"a lead creates child teams anywhere under the team they lead, but not roots or elsewhere"
- [x] CR-1.2 team list — 2b — test/teams.test.ts:"any member lists every team, oldest first, paginated; non-member 404"
- [x] CR-1.3 team PATCH — 2b — test/teams.test.ts:"owner renames and moves a team; null makes it a root; empty body is a no-op"
- [x] CR-1.4 team_cycle — 2b — test/teams.test.ts:"parent = itself or a descendant → 400 team_cycle", "two owners moving A under B and B under A at once → one 200, one 400 team_cycle (no deadlock)"
- [x] CR-1.5 team_too_deep — 2b — test/teams.test.ts:"teams nest 5 levels deep; a 6th level → 400 team_too_deep", "a move that would put any team below level 5 → 400 team_too_deep; exactly 5 is fine"
- [x] CR-1.6 team delete — 2b — test/teams.test.ts:"owner deletes an empty team → 204; its memberships go with it", "a team with child teams or with events (any status) → 409 team_not_empty"
- [x] CR-1.7 team members list — 2b — test/teams.test.ts:"any org member lists {user, role} in join order; non-member and unknown team 404"
- [x] CR-1.8 add: org members only — 2b — test/teams.test.ts:"user not in the org (registered, unknown, malformed) → 404 (rule 1)"
- [x] CR-1.9 add: already_member — 2b — test/teams.test.ts:"already in the team, whatever the role → 409 already_member"
- [x] CR-1.10 lead add limits — 2b — test/teams.test.ts:"a lead adds members and leads to teams of their subtree, but only users already in that subtree"
- [x] CR-1.11 remove — 2b — test/teams.test.ts:"owner removes anyone → 204, even from their last team", "404 for a user not in the team; 403 for staff and for leads outside the subtree"
- [x] CR-1.12 last team — 2b — test/teams.test.ts:"a lead removes from their subtree, never from someone's last team (themselves included)", "two leads removing a user from their two teams at once → one 204, one 403; the user keeps a team"
- [x] CR-1.13 org removal — 2 — test/teams.test.ts:"removing a user from the org removes them from all its teams"
- [x] CR-1.14 team_id on events — 3 — test/teams.test.ts:"every event object carries team_id, public routes included"
- [x] CR-1.15 team_id 404 — 3 — test/teams.test.ts:"team_id of another org, unknown or malformed → 404; not a string → 400"
- [x] CR-1.16 create rules — 3 — test/teams.test.ts:"owners and staff in no team set any team of the org; staff in teams only teams they cover, or none"
- [x] CR-1.17 change rules — 3 — test/teams.test.ts:"owner moves an event to any team or to no team", "a lead of both the current and the new team may move it; never to or from no team", "anyone else who can see the event → 403; sending the current team_id is no change"
- [x] CR-1.18 visibility — 3 — test/teams.test.ts:"a member of Toronto > Music sees no-team and Music events only; the rest are 404 on every event route", "a member of Toronto covers the whole subtree; access never flows up or sideways", "staff in no team see every event; owners see everything whatever their teams", "a staff member's write waiting on the event lock re-checks their teams: added to a team meanwhile → 404"
- [x] CR-1.19 last team → full access — 3 — test/teams.test.ts:"a staff member removed from their last team sees every event again (rule 3)"
- [x] CR-1.20 orders rule 8 — slices 5 and 6 — test/orders.test.ts covers detail, cancel and org list. test/payments.test.ts covers 404 and 403 for pay by non-buyers.
- [x] CR-1.21 check-in/attendees/CSV rule 8 — slice 10 — test/check-in.test.ts:"returns 404 to staff who do not cover the event (check-in before the code lookup); covering staff work as before"
- [x] CR-1.22 CSV import rule 8 — slice 11 — test/csv-import.test.ts
- [x] CR-1.23 covers rule 8 — slice 12 — test/covers.test.ts
- [x] CR-1.24 event cancel rule 8 — slice 9 — test/event-cancel.test.ts:"[CR-1.24] staff in a team that does not cover the event → 404; staff who can see it → 403"
- [x] CR-1.25 lead refunds — slice 7 — test/refunds.test.ts:"owner and leads of the event's team or an ancestor refund; others get 403, or 404 if they can't see it", "a lead removed from their team gets 403, also when replaying their own refund"
- [x] CR-1.26 lead ledger — slice 7 — test/refunds.test.ts:"a lead sees only entries of events they lead, with the summary over exactly those; moving an event moves them [CR-1.26]"
- [x] CR-1.27 lead webhook management — 4 — test/teams.test.ts:"a lead creates, lists and deletes only their own webhooks; owners see all; others 403"
- [x] CR-1.28a lead webhook fan-out — 4 — test/teams.test.ts:"a lead's webhook receives only events they lead at fire time; owner webhooks receive everything"
- [x] CR-1.28b orders and payments pass event id — slices 5 and 6 — test/orders.test.ts and test/payments.test.ts verify event-specific fan-out on free orders and paid orders.
- [x] CR-1.28b remaining emitters pass event id — slices 7–10 — test/refunds.test.ts:"order.refunded reaches the owner's webhook and leads of the order's event only [CR-1.28b]", test/waitlist.test.ts:"[CR-1.28b] waitlist.promoted on a Music event reaches the owner's and the Music lead's webhooks, not the Sports lead's", test/event-cancel.test.ts:"[CR-1.28b] event.cancelled and order.refunded reach the owner and the event's team lead, not another team's lead", test/check-in.test.ts:"emits ticket.checked_in for the event: the owner and the event's lead receive it, another team's lead does not"
- [x] CR-1.29 removed lead keeps webhooks — 4 — test/teams.test.ts:"a lead removed from their team keeps the webhook, which receives nothing until they lead again"
- [x] CR-1.30 buyer and holder access — slices 5 and 6 — test/orders.test.ts and test/payments.test.ts verify buyers can order, pay, and view their own orders and tickets across teams.
- [x] CR-1.30 rule 9 on the waitlist — slice 8 — test/waitlist.test.ts:"[CR-1.30] a Music member joins, reads and leaves the waitlist of a Sports event (public routes)", "[CR-1.30] a Music member on a Sports waitlist is promoted like any buyer"
- [x] CR-1.31 old data — 3, 4 — test/teams.test.ts:"events and webhooks inserted without the new columns still read, list, update and receive"
- [x] CR-1.32 reference 404/403 before unrelated 400s (D-062, review fix) — 2b, 3 — test/teams.test.ts:"precedence: references are checked before unrelated field validation (D-062)" (7 tests)
- [x] CR-1.33 team moves ordered with hierarchy-dependent event writes, L2c (D-064, review fix) — 2b, 3 — test/teams.test.ts:"move takes effect first: the overlapping write gets 404 and the event is unchanged", "write takes effect first: the move waits for it, then follows; another org stays responsive"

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
| Event cancel on a very large event holds the event lock long | cancel refunds order by order (~8 statements each) under L2 FOR UPDATE, so purchases, pay and check-in for that event wait | accepted (one-off action; the 5 s timeout is per statement, not per transaction); `/load-test`: time a cancel of an event with 10,000 tickets, batch the refunds if it is slow |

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
