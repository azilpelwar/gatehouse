# Decisions

Judgment calls where SPEC.md was silent, ambiguous, or conflicts with a harness default. SPEC.md wins over the
harness defaults wherever it is explicit. Line references are to `SPEC.md`.

## Suspicious spec content

None found. `./scripts/spec-scan.sh SPEC.md` returned 22 hits, all benign product text: hackathon rules (line 15
mentions CLAUDE.md as an allowed harness file), webhook features (lines 45–46, 103, 114, 187, 272, 317–341),
`DELETE .../webhooks` (323), the API URL (32) and the no-credentials requirement (349). Line 22 asks the
*participant* to email a repo link. That is a submission step for the human. The agent does not send anything.

---

## D-001 UI layer: no
- Context: SPEC:7 "There is no frontend: the API is what gets tested and scored."
- Decision: API only. No `docs/SCREENS.md`, no `web/`.

## D-002 Error shape: exactly `{"error": {"code", "message"}}`, from every source
- Context: SPEC:48–84 says every non-2xx response has this body. The harness example adds `details`, and the first
  plan also allowed an extra `details` key. That is inconsistent with "this body".
- Decision: exactly two keys, `code` and `message`, nothing else. Field paths for validation errors go in the
  message text (`"items.0.quantity: must be at least 1"`). One error formatter handles every source: our
  AppErrors, zod, JSON parse errors, body limit (413), multipart limits (413), the JWT plugin (401),
  `@fastify/rate-limit` (429, whose default body differs), the not-found handler (404) and 500s
  (`internal_error`, generic message, details only in logs). Content type is always `application/json`. A scaffold
  test asserts the exact key set for each of these sources.
- Trade-off: `internal_error` isn't in the spec's list, but the spec defines no 500 code. Clients get less
  structured field errors.

## D-003 Pagination follows the spec
- Context: SPEC:86. The harness default (limit 20, newest first) conflicts.
- Decision: `limit` default 50, max 100 (clamped), < 1 or non-integer → 400; opaque cursor = base64url of
  `(created_at, id, list-scope)` plus an HMAC. A bad signature, a cursor from another list, or garbage → 400.
  Order `created_at ASC, id ASC`.
- Revised (2026-12-05, orgs slice review): a cursor is accepted only in the exact text the server issued. Both parts
  must be canonical base64url (no padding, no `+`/`/`, re-encodes to itself) and the signature is compared as text,
  not as decoded bytes. Node's base64url decoder ignores stray characters and the unused low bits of the last
  character, so comparing bytes would have accepted strings the server never issued.

## D-004 Port 8080, `/api` prefix, health at `/api/health`
- Context: SPEC:32–33. The harness scripts (`scripts/fresh-clone-check.sh`, `Makefile` `BASE_URL`) assume port
  3000, `/health` and a 180 s timeout.
- Decision: the app listens on 8080 inside and outside the container. With the human's approval (2026-12-05) the
  harness defaults were changed to match the spec: `scripts/fresh-clone-check.sh` now uses `PORT=8080`, probes
  `/api/health` and has `TIMEOUT=60`, and `Makefile` `BASE_URL` and `load/smoke.js` default to port 8080. Release
  gates are in PLAN.md "Release gates" (D-052).

## D-005 Tokens: 24 h JWT backed by a sessions row
- Context: SPEC:146 says tokens expire after 24 h and are rejected after logout. The harness default says `exp` ≤ 1 h.
- Decision: SPEC wins. HS256 JWT with `exp` = 24 h and `jti` = `sessions.id`. Every authenticated request checks
  that the session exists, isn't revoked and hasn't expired. `alg` pinned to HS256.
- Trade-off: one indexed DB read per authenticated request.

## D-006 No committed secrets
- Context: SPEC:349 says no hardcoded credentials, config from env in `docker-compose.yml`.
- Decision: `JWT_SECRET` and `CURSOR_SECRET` are read from env if set. If not, a 32-byte random value is generated on
  first boot and stored in `app_secrets`, so it survives `docker compose restart` and is reset by `down -v`. The
  Postgres password in compose comes from `${POSTGRES_PASSWORD:-…}` and the DB port is not published to the host.
- Revised (2026-12-05, review): the app itself has no credential fallback. `DATABASE_URL` is required and the app
  exits at startup with `Invalid environment: DATABASE_URL: is required` if it is unset. The only remaining default
  is the dev `POSTGRES_PASSWORD` in `docker-compose.yml`, where SPEC:349 says config belongs; the DB is not
  reachable from outside the compose network (D-054). Confirmed by the human (2026-12-05): keep
  the compose default as the spec asks; no generated DB password.

## D-007 Password length 10–1,024 characters
- Context: SPEC:143 (the harness default is a minimum of 8). Counted in characters (JS string length), inclusive.
  Stored with scrypt and a per-user salt, compared with `timingSafeEqual`. A dummy hash is computed for unknown
  emails so login timing doesn't reveal whether the email exists.

## D-008 Malformed IDs return 404, not 400
- Context: SPEC:37 (IDs are opaque) and SPEC:69 (404 comes before 400). The harness default is 400 for a bad UUID.
- Decision: a path id that isn't a UUID is treated as a resource that doesn't exist → 404 `not_found`. The value
  never reaches SQL as a uuid cast.

## D-009 Body validation runs after access checks
- Context: SPEC:69 says the order is 401 → 404 → 403 → 400 → 409.
- Decision: auth runs in `onRequest`. Org/event/order lookup and role checks run in `preHandler`. Zod body
  validation runs in the handler, after them. Body-parse failures (bad JSON) are deferred the same way: the content
  parser records the error and the handler reports it as 400 after the access checks.

## D-010 Malformed JSON and wrong Content-Type return 400 `validation_error`
- Context: SPEC:350 (malformed input → 4xx). Fastify returns 415 for an unknown content type by default.
- Decision: map both to 400 `validation_error`. A route with no body ignores the body.

## D-011 Body size limits
- JSON bodies: 100 KB → 413 `payload_too_large`. Multipart: CSV import 1 MiB (SPEC:303) and cover 5 MiB (SPEC:313).
  Over the limit → 413. Strings have max lengths (titles 200, description 10,000, email 254, URL 2,048).

## D-012 Rate limiting
- Context: SPEC:147 requires a per-email failed-login lockout. During a k6 run at 50 clients, roughly
  2,550 requests per second shared one apparent IP and 92% received 429 under the former 20,000/min setting.
  Docker's published port can present clients as the gateway IP because Fastify does not trust proxy headers.
- Decision (2026-12-05): `RATE_LIMIT_PER_MINUTE` defaults to 1,000,000 requests per IP per minute, per API process,
  in application config and Compose. Operators can override it. Requests above it return `429 rate_limited`.
  The separate PostgreSQL-backed login lockout applies after 10 failed attempts per email in 60 seconds (D-015).
- Trade-off: the global default gives limited flood protection. A lower setting can throttle legitimate clients
  sharing an IP. A test covers a 21,000-request burst from one IP at the default.

## D-013 Email casing
- Stored as registered (trimmed). Uniqueness via a unique index on `lower(email)`. All lookups (login, add member,
  `/me/tickets` holder match) compare lowercased. Responses show the stored form.

## D-014 Logout revokes only the presented token
- SPEC:146 says "that token is rejected". Other sessions of the same user stay valid.

## D-015 Failed-login lockout counting and concurrency
- Context: SPEC:147 "More than 10 failed logins for one email within 60 seconds returns 429."
- Decision: before checking the password, count failures for `lower(email)` in the last 60 s. If the count is
  **≥ 10**, return 429, so attempts 1–10 can each fail with 401 and attempt 11 onward gets 429. The 429 itself isn't
  recorded as a failure, so the lock lifts 60 s after the 10th-most-recent failure. Applies to unknown emails too, so
  the behaviour reveals nothing. A successful login doesn't clear past failures.
- Concurrency: a count-then-insert would let N parallel wrong guesses all see "< 10" and all get 401. That is
  unbounded guessing. Rule: each login runs in one short transaction holding `pg_advisory_xact_lock(hash('login',
  lower(email)))` across count → scrypt verify → failure insert. Attempts for one email are therefore strictly
  serial: with N parallel wrong attempts exactly `min(N, 10)` get 401, and a right password racing them gets 200
  only if fewer than 10 failures precede it. Different emails don't contend.
- Revised (2026-12-05, slice 1 review, second and third pass). History, so the reasons aren't lost:
  (a) holding the lock and a pool connection through scrypt starved the pool at 300 parallel logins;
  (b) pre-recording every attempt as a failure counted in-flight *valid* logins, so 10 overlapping correct logins
  could lock out an 11th, and a crash left a phantom failure, but SPEC:147 counts failed logins only;
  (c) waiting on a blocking advisory lock held a connection per waiter, so 6,000 parallel logins on one email gave
  1,850 × 500 and broke other users' requests. A late `markFailed` timeout could also leave a wrong guess unrecorded.
- Current design (`src/modules/auth/service.ts`):
  1. **Admission**, at most one at a time per email: a per-process `KeyedMutex` (so a flood on one email holds at
     most one connection), plus `pg_try_advisory_xact_lock` across processes, which never waits: if it isn't
     acquired, back off with no connection held. A lock-free fast path answers 429 when ≥ 10 failures are already in
     the window (failed rows only leave the window with time, so that read is final). Under the lock, one SELECT
     (one snapshot) counts `failed` rows in the window and live `pending` rows. ≥ 10 failed → 429 lockout.
     failed + pending < 10 → insert `pending`, admitted. Otherwise the outcome depends on attempts in flight:
     sleep 10–30 ms and ask again; after 5 s → 429 "Server is busy" (never the lockout message, which SPEC:147
     reserves for real failures).
  2. Password check with no connection held, through the bounded queue (D-057).
  3. Wrong → the row becomes `failed`, `created_at` reset to the failure time. Right → the row is deleted and the
     session created. Both writes retry with backoff for up to 10 s after admission.
     Retries must be idempotent, because a commit can land and its acknowledgement be lost. `markFailed` is one
     upsert keyed by the attempt id: pending → failed (timed now); already failed → unchanged; pruned → re-created
     under the same id. A retried attempt is therefore never counted twice. `deletePending` is naturally idempotent.
     A retried session transaction can at worst leave one extra, never-issued session row, which expires in 24 h.
- Counting in one statement matters: `markFailed` runs outside the lock, so two separate counts could miss a row
  that flips pending → failed between them and admit an 11th wrong attempt (a test caught 11 × 401 once).
- Crash and error safety: a `pending` row older than 30 s (`PENDING_TTL_SECONDS`) is ignored, so a crashed request
  leaves nothing that counts as a failure. It can delay that email's deciding attempts (busy 429) for at most 30 s.
  30 s is above the longest a live attempt stays pending (≤ 1.5 s queue + 10 s retries + one last write of
  ≤ 5 s connect and 5 s statement ≈ 21.5 s), so a live attempt is never mistaken for a dead one.
- If a write still fails after its retries, the client gets the generic 500 whether the password was right or
  wrong, so an unrecorded wrong guess tells an attacker nothing: only 401 (always recorded) and 200 carry
  information, and there are at most 10 informative failures per window.
- Result: only real failures count; N parallel wrong attempts give exactly `min(N, 10)` × 401; overlapping valid
  logins never lock each other out; other emails and routes are unaffected by one email's flood (6,000 parallel:
  10 × 401, 5,990 × 429, no 5xx, another user's login 51 ms). A timer deletes attempts older than 1 h and expired
  sessions every 5 minutes.
- Trade-off: the per-email mutex is in-process coordination, not shared state; the database lock and rows stay the
  source of truth with several instances. Waiting attempts poll every ~20 ms, but only while one email has close
  to 10 attempts in flight. The other reading of the spec (the 11th failure is a 401 and the 12th is a 429) is
  possible; the chosen one matches "more than 10 failed → 429".

## D-016 Missing login fields return 400
- A body without `email`/`password` strings is 400 `validation_error`, not 401.

## D-017 Org objects
- `GET /api/orgs/{id}` returns `{org}` without `role`. `GET /api/orgs` items add the caller's `role` (SPEC:134).

## D-018 Slugs are not lowercased for you
- An uppercase slug is 400 `validation_error` (SPEC:148 "lowercase letters, digits and hyphens").

## D-019 Members
- Add: `201 {user, role}`. PATCH to the same role: 200 no-op. A user holds only one role (SPEC:90).
- Every membership change locks the **org row** `FOR UPDATE` (L1, D-049) and counts owners inside that transaction,
  so concurrent mutual demotions (SPEC:150) serialise and the second gets `last_owner`.
- An owner removing or demoting themselves is allowed while another owner remains.
- Revised (2026-12-05, orgs slice review): the caller's role is read before the lock (for the 403 in SPEC order) and
  read again after it. Under the lock, PATCH/DELETE check in this order:
  1. caller still a member, else 404 (SPEC:67);
  2. target still a member, else 404;
  3. caller still an owner, else 403;
  4. last owner, else 409 `last_owner`.

  One exception at step 3: if the caller was demoted **by the target**, and the change would leave no owner, the
  answer is 409 `last_owner`. That is two owners demoting each other at once, where SPEC:150 wants the loser to get
  409. To tell this apart, `memberships.role_changed_by` (migration 007) records who last changed each role. A
  caller demoted by anyone else (themselves in a separate request, or a third owner) gets 403.
  Revised again (2026-12-05, redteam): "in flight" is decided by **when the request arrived**, not by when its role
  lookup ran. A free-running race showed the old rule (the role read by `loadOrgMember`) gave the loser 403 in about
  1 race in 30, when its lookup happened to run just after the winner's commit, against SPEC:150.
  - Arrival: the first hook of member PATCH/DELETE (`recordArrival`, before authentication, as soon as the headers
    are in) stores `pg_current_snapshot()`.
  - Each role change writes `role_changed_xact = pg_current_xact_id()` (migration 016) next to `role_changed_by`.
  - The caller **lost a mutual demotion** when they are no longer an owner, the target demoted them, and that
    transaction is not visible in the arrival snapshot (`pg_visible_in_snapshot`): it was still running, or had not
    started, when the request arrived. Postgres commit order decides, so there is no clock skew and no timing window.
  - Pre-lock (403 step): a non-owner passes only if they lost a mutual demotion **and** the request is a valid
    demotion or removal (DELETE, or a PATCH body that parses with `role: "staff"`). Anything else is 403, before
    400 as SPEC:69 orders. Under the org lock the same test plus "would leave no owner" gives 409 `last_owner`;
    otherwise 403.
  - A demotion that committed **before** the request arrived gives 403 `forbidden`, even against the sole owner who
    demoted the caller (SPEC:119). So does a demotion by anyone else. Rows whose role has not changed since migration
    016 (`role_changed_xact` NULL) count as changed before.
  - Two owners whose demotions of each other both arrived before either committed: exactly one 200 and one 409, and
    exactly one owner remains. The rejected request changes nothing. 401 (token) and 404 (caller or target not a
    member) still come first. A caller removed while waiting gets 404, so two owners removing each other at once give
    204 + 404.
  - Tests (`test/orgs.test.ts`) fix each timeline with a test-only `x-test-gate` hook that holds a request after
    arrival and before its role lookup, plus the held org lock. The red-team probe guarantees overlap over plain HTTP
    by sending both requests' headers, waiting 500 ms, then both bodies, and asserts 200 + 409 strictly.
  - Cost: one extra `SELECT pg_current_snapshot()` per member PATCH/DELETE.
- `POST .../members` looks the user up by email only if the body is a valid email (else 400, as on register), and
  creates the membership with `INSERT ... ON CONFLICT DO NOTHING`, so parallel adds of one user give one 201 and
  409 `already_member` for the rest.
- `GET /api/orgs` orders by the org's `created_at` (oldest first, as every list); members by membership `created_at`.

## D-020 Event `description` is optional
- Default `""`, max 10,000 characters. `title` is required, 1–200 characters.

## D-021 Local time format
- Accept `YYYY-MM-DDTHH:mm` or `YYYY-MM-DDTHH:mm:ss`. Anything with `Z`, an offset or fractions → 400. Echoed as
  `YYYY-MM-DDTHH:mm` when the seconds are 0 (as in SPEC:171), otherwise with seconds. Conversion uses
  `Intl.DateTimeFormat` (no tz library): a candidate instant is round-tripped to wall time. If no instant maps to
  the input, it falls in a DST gap → `invalid_local_time`. If two map, take the earlier (SPEC:174).

## D-022 Order of 400s on event bodies
- Shape and unknown timezone (`validation_error`) → DST gap (`invalid_local_time`) → `ends_at > starts_at`
  (`validation_error`).

## D-023 PATCH on events and ticket types
- Only sent fields change. `null` → 400. The merged event is re-validated. A timezone change re-derives the UTC
  times from the stored local times. Allowed on drafts and published events. Cancelled → 409 `event_cancelled`.
- Lowering `quantity` to exactly sold + held is allowed. Below that → 409 `quantity_below_sold`.

## D-024 Ticket type names are unique per event (case-insensitive)
- CSV import resolves `ticket_type` by name (SPEC:299), so names must be unambiguous. A duplicate is 400
  `validation_error` (the spec has no 409 code for it).

## D-025 Sales window validation
- `sales_start`/`sales_end` must be ISO 8601 with `Z` or an offset (stored UTC). If both are set, `sales_end` must be
  after `sales_start`, otherwise 400. A `sales_end` after the event start is accepted, and the event start still closes sales.

## D-026 Sales window edges
- Open when `sales_start ≤ now < min(sales_end, starts_at)`, with null bounds ignored. Start inclusive, end exclusive.

## D-027 `expires_at` on orders that skip pending
- Orders created directly as `paid` (total 0) have `expires_at: null`.

## D-028 Order body limits
- `items` has at least 1 line. No other limit on lines or on different ticket types: the 100 KB body limit bounds
  them (about 1,500 lines). Splitting valid quantities across lines never changes validity, first call or replay
  (SPEC:218). Revised twice on 2026-12-05: "1–50 lines", then "≤ 50 different types"; both rejected orders SPEC:199
  allows (D-071).
  `quantity` is an integer ≥ 1. A summed quantity over `max_per_order` is 400
  `max_per_order_exceeded` (checked before sales window and stock).

## D-029 Free orders fire `order.paid`
- A total-0 order (including a promoted free waitlist order) is paid, so `order.paid` fires. A promoted order also
  fires `waitlist.promoted`.

## D-030 Who sees ticket codes
- `code` appears only to the buyer (order views, pay response) and the holder (`/me/tickets`). Org views (attendees,
  CSV export, org order views by non-buyers, check-in response) and webhooks omit it. Least exposure; staff scan
  the code from the attendee.

## D-031 Idempotency: replays never re-check mutable business rules
- Scope: `(user_id, endpoint, key)`, so the same key for an order and a refund doesn't collide. Key: 1–255 chars of
  0x20–0x7E. Retention ≥ 24 h (purged after 48 h).
- Request hash: path ids + normalised body (lines summed per ticket type and sorted; refund ticket ids deduped and
  sorted). Computed from the request alone, never from DB state.
- Problem in the first plan: business checks (event status, ticket type existence, `max_per_order`, sales window,
  stock, order state) ran *before* the key lookup. A legitimate retry after an organiser lowered `max_per_order`, after
  sales closed, after the last unit sold (to that very request) or after the order was refunded would get 400/409
  instead of the original response, breaking SPEC:218 "returns the original response with the same status code".
- Decision: each keyed request starts with `pg_advisory_xact_lock(hash(user, endpoint, key))`, then looks the key up.
  - Found: only request-intrinsic checks run (header/body shape → 400, hash mismatch → 409 `idempotency_conflict`).
    Then the stored status and body are returned as stored. No business rule is re-evaluated.
  - Not found: full normal checks, and the key row (with the response) is inserted in the same transaction as the
    write. A failed request rolls back and stores nothing (SPEC:220).
  - Authentication (401) and, for refunds, org access and the owner role (404/403) **are** re-checked on replay.
    They are security boundaries, not business state.
- Concurrency: the advisory lock serialises same-key requests, so the second always sees the first's stored row.
  Without it, the second could fail `sold_out` because the first took the stock.
- Trade-off: a replay can return a response that describes an old state (e.g. `status: "pending"` for an order paid
  since). That is what "original response" means. Clients call `GET /api/orders/{id}` for the current state.

## D-032 Inventory accounting
- `ticket_types.sold_count` (non-void tickets, comps included) and `held_count` (units in `pending` orders) change
  only under `SELECT ... FOR UPDATE` on the ticket type rows, locked in id order. A DB `CHECK (sold + held ≤ quantity)`
  is the last line of defence against oversell. `remaining = quantity − sold_count − held_count`.
- A pending order past `expires_at` still counts as held until it is swept. The sweeper runs every 1 s, and order
  creation, waitlist join and CSV import first expire overdue orders touching their types (two-phase, D-053). So a waitlisted person is promoted before the
  unit can go back on public sale (SPEC:274).

## D-033 Webhook `data` payloads
- `order.paid` `{order}`, `order.refunded` `{order, refund}`, `ticket.checked_in` `{ticket}`, `waitlist.promoted`
  `{order}`, `event.cancelled` `{event}`. Ticket objects never include `code` (SPEC:331).

## D-034 Webhook storage and fan-out
- The secret is 32 random bytes as hex, stored as-is because it is needed to sign. It is never returned after create.
- The webhooks subscribed at the moment of the action receive the event (fan-out rows are written in the action's
  transaction). Deleting a webhook soft-deletes it and stops its pending deliveries. Its deliveries endpoint then 404s.
- Each attempt signs with that attempt's timestamp. The body is identical on every retry.

## D-035 Payment check order
- 404/403 → `invalid_card` (400) → `invalid_order_state` (409, includes past `expires_at`) → `payment_declined` (402).
  Any `card_number` other than the two test cards (wrong type and missing included) is `invalid_card`.

## D-036 Waitlist ordering and promotion
- Full contract in docs/API.md "Waitlist contract". Summary:
- Order: a strictly increasing `seq` identity column assigned under the ticket type's row lock, so FIFO equals commit
  order with no ties. Position = 1 + entries with a smaller `seq`, computed on read.
- Releases that promote: buyer cancel, expiry, refund (SPEC:272). Not releases: event cancel (lists cleared), raising
  `quantity`, failed order creation.
- **Promotion is unconditional** while the list is non-empty: one person per released unit, in `seq` order, in the
  releasing transaction. Neither the event start nor the sales window stops it.
  - Revised from the first plan, which also required "event not started" and otherwise returned the unit to stock.
    That condition isn't in the spec, and it broke SPEC:274 ("released inventory goes back on public sale only when
    the waitlist is empty"). It also stranded people on the list after the start.
  - The event can only be `published` here: drafts have no lists, and cancel clears them under an exclusive event lock.
  - The promoted order is quantity 1 at the current price, with no idempotency key, and is paid immediately when free.
    It is payable after the event start, because pay checks only status and `expires_at` (SPEC:226, 232). If ignored, it
    expires and the next person is promoted.
- Trade-off: someone may be offered a ticket after the event started. That is the literal spec behaviour; the offer
  costs them nothing and lapses after `ORDER_HOLD_SECONDS`.
- Joining needs the ticket type to belong to a published event (else 404). If the event has started → 409
  `sales_closed` (SPEC:270). If `remaining > 0` → 409 `not_sold_out`. A duplicate → 409 `already_on_waitlist`. Join, leave
  and promotion all hold the type's row lock, so a leave racing a promotion has one clear outcome.
- Cancel and refund promote synchronously. Expiry promotes within 2 s of `expires_at`.

## D-037 Event cancellation details
- One transaction, using the lock order in ARCHITECTURE (L2 update → L3 → L4 → L5).
- Every order in `paid` or `partially_refunded` gets one refund for its remaining non-void tickets (checked-in
  included), one `refund` ledger entry and one `order.refunded` event, and becomes `refunded`. **Free orders**
  (total 0) follow the same rule: a 0-cent refund, a 0-cent ledger entry and `order.refunded` (D-048). One code
  path for every paid order, and a free order's history shows why it changed state.
- Complimentary tickets (no order) are voided with no refund and no ledger entry. Pending orders → `cancelled`.
  Waitlist rows deleted, nobody promoted. `event.cancelled` fires last.
- Confirmed by the human (2026-12-05): free paid orders are refunded (0 cents), not only voided. The spec doesn't
  cover this case. SPEC:187 refunds what "was paid for", SPEC:213 makes total-0 orders `paid`, and SPEC:259 says every
  refund writes a ledger entry and fires `order.refunded`. `refunded_cents` is unaffected.
- When it happens: a free ticket type bought directly, or a free waitlist promotion (SPEC:272). A paid order holding
  some free tickets gets one refund in which the free tickets add 0.
- **Failed payments are not refunded.** A declined card (SPEC:225) leaves the order `pending`: no money taken, no
  tickets, no payment entry. Cancellation sets it to `cancelled` and releases the hold, with no refund, no ledger
  entry and no `order.refunded` (SPEC:187 "cancels pending orders"). Refunding it would add `refunded_cents` for money
  never collected and break SPEC:266.

## D-038 CSV export safety
- Every cell is double-quoted with `"` doubled. Cells starting with `=`, `+`, `-`, `@`, TAB or CR get a leading `'`.
  `checked_in_at` is ISO or empty.

## D-039 Imports and covers on cancelled events
- Both return 409 `event_cancelled`, consistent with SPEC:181 (no changes to a cancelled event). Import and cover
  upload are allowed on drafts.

## D-040 CSV import parsing
- UTF-8 with an optional BOM. RFC 4180 quoting, `\n` or `\r\n` line ends. The header must contain `email`, `name`,
  `ticket_type` (any order, case-insensitive), else 400. Fully blank lines are ignored and not counted as rows.
  Row errors: `invalid email`, `name is required`, `name too long`, `unknown ticket type`, `wrong number of columns`.
  Invalid UTF-8 → 400.

## D-041 Attendee list
- All tickets of the event in every status, oldest first, without `code`. `?q=` escapes `\`, `%` and `_`, then uses
  `ILIKE`.

## D-042 Refund input
- `ticket_ids`: at least 1, duplicates removed, no count cap (revised by D-075; the first plan said 1–1,000). Any id not belonging to this order (malformed included) → 400. That
  check comes before order state (SPEC:69 puts 400 before 409). Among ticket 409s: `already_refunded` then
  `ticket_checked_in`.

## D-043 Covers stored in Postgres
- `bytea` in `event_covers`, so they persist across restarts with no extra volume. Served with the sniffed content
  type and `nosniff`.

## D-044 Unknown routes
- 404 `not_found` in the standard error shape. Wrong method on a known path → also 404.

## D-045 Dependencies beyond the stack table
- `@fastify/multipart` for the CSV import and cover uploads, which need multipart parsing with size limits. No tz
  library (native `Intl`) and no CSV library (small RFC 4180 parser with unit tests).
- `fastify-plugin` (already a dependency of every `@fastify/*` plugin) so our own plugins (error handler, body
  parser, auth) apply to the whole app instead of an encapsulated child. Dev only: `tsx` for `npm run dev`.
- Revised (2026-12-05, D-082): `@fastify/busboy` (the parser `@fastify/multipart` is built on) replaces
  `@fastify/multipart`. The plugin treats a body that ends before its closing boundary as a normal end, so it can't
  tell a complete upload from a cut-off one; busboy reports it.

## D-046 Submission files
- The hackathon wants `DECISIONS.md`, `README.md` and `HARNESS.md` at the repo root (SPEC:24–26). `docs/DECISIONS.md`
  is the source of truth. `/docs` creates a root `DECISIONS.md` (copy) and `HARNESS.md`.

## D-047 Ledger totals include cancellation refunds
- `refunded_cents` sums every `refund` entry, including those from event cancellation (SPEC:266). Summary is
  computed with `SUM ... FILTER` over the org's entries (indexed by `org_id`).

## D-048 Zero-cent refunds are valid and always write a ledger entry
- Context: SPEC:259 says each refund writes one `refund` ledger entry. The first schema had `CHECK (amount_cents > 0)`,
  which would make refunding a free order (or only the free tickets of a mixed order) fail with a constraint error (500).
- Decision: `CHECK (amount_cents >= 0 AND (type = 'refund' OR amount_cents > 0))`, so payment entries are still > 0
  (free orders write no payment entry, SPEC:213) and refund entries may be 0. `refunds.amount_cents >= 0`.
  Free paid orders can be refunded by the owner and are refunded on event cancellation (D-037). Both produce a
  0-cent `refund` entry and an `order.refunded` webhook.
- Effect on the invariant (SPEC:266): 0-cent entries add nothing to `refunded_cents`, so the summary still equals
  the total price of tickets voided by refund or cancellation.

## D-049 Global lock order
- Context: the first plan defined locking per operation but not how operations interact (pay vs cancel, refund vs
  check-in, expiry vs pay, quantity edit vs purchase, promotion vs waitlist leave).
- Decision: one global order, L0 advisory key → L1 org → L2 event → L3 ticket types (sorted) → L4 orders (sorted) →
  L5 tickets (sorted) → L6 waitlist. Every operation follows it, and state is re-checked after locking. The table
  per operation and the resolved interactions are in docs/ARCHITECTURE.md "Lock order". Deadlock or serialisation
  failures are retried 3 times as a safety net. Tests assert no retries happen in the interaction suite.

## D-050 Unknown body fields are rejected with 400
- Context: SPEC:350 lists "unexpected fields" as malformed input that must get a 4xx. The first plan (following the
  harness default "strip unknown keys") would answer 2xx. The two disagree.
- Decision: SPEC wins. Every JSON body schema is `.strict()` at every level → 400 `validation_error` naming the
  field. Mass assignment is still impossible either way. Unknown query parameters are ignored. A body sent to a route
  that takes none (logout, publish, event cancel, order cancel) is ignored.
- Trade-off: deviates from the AGENTS.md "Unknown fields are stripped" non-negotiable. It is stricter, not weaker, so
  the security intent holds. **Flagged for the human to confirm.**
- Payment uses a fixed unknown-field message that names only `card_number`, so caller-controlled keys cannot be
  echoed as card numbers. An invalid or missing card still takes precedence over unknown fields (D-035).

## D-051 One clock: the database
- Expiry and sales-window comparisons use Postgres time. After acquiring locks, checks use `clock_timestamp()` rather
  than `now()`, because `now()` is the transaction start time and is stale after waiting on a lock. `expires_at` is
  written as `clock_timestamp() + ORDER_HOLD_SECONDS`. Tests for expiry set `ORDER_HOLD_SECONDS` to 1–2 s and poll,
  rather than mocking a JS clock the DB doesn't see.

## D-052 Release gates match the spec's startup and latency targets
- Context: SPEC:33 requires health within 60 s at `/api/health`, and SPEC:347 requires p95 < 500 ms per route at 50
  concurrent clients on a seeded org. The harness `scripts/fresh-clone-check.sh` probes `/health` on port 3000 with
  a 180 s timeout, and `load/smoke.js` checks one blended p95 on an empty DB. Both could pass while the spec fails.
- Decision: PLAN.md "Release gates" defines the gates: a 60 s boot probe of `GET /api/health` on 8080 measured from
  `docker compose up` (cold build included and reported separately), and a k6 run with per-route thresholds on the
  SPEC:347 dataset. `scripts/fresh-clone-check.sh` was updated for this with the human's approval. The k6 script and seed
  live in `load/` (project files).
- Revised (2026-12-05): the first script fix still counted loop iterations, not wall-clock time, had no curl timeout
  (a hung connection could stall the loop) and started the clock after `up -d --build` returned, so build and
  container start were free. A run could pass well after the spec's deadline. Now the clock starts just before
  `docker compose build` + `up -d` and the deadline is checked against wall-clock time. `curl --max-time 2`. A result
  after the deadline fails. Build and start→healthy times are printed separately. Images compose pulls by name are
  pre-pulled outside the clock; the Dockerfile base-image pull is counted. `EXCLUDE_BUILD=1` exists for diagnosis only.

## D-053 Inline expiry follows the lock order
- Context: the first lock table had order creation lock only the requested ticket types (L3), then expire overdue
  orders (L4). An overdue order spanning a type outside that set would then need a new L3 lock after L4. That goes
  back up the lock order and can deadlock with the sweeper or a payment on the same order.
- Decision: two-phase inline expiry (ARCHITECTURE "Inline expiry, two phases"). Discover overdue orders and **all**
  their types without locks, then lock L3 on the union in one sorted batch, then L4 on the orders, re-check, expire.
  Orders that turn overdue in between and fall outside the batch are left to the sweeper. The same rule applies to
  pay, cancel, refund and the sweeper: they lock *all* of the order's types, not just some.
- Trade-off: one extra unlocked read per order creation, and at most ~1 s of false `sold_out` in a rare race. Never
  an oversell.


## D-054 Local tests reach Postgres through a dev-only compose override
- Context: D-006 keeps the DB port unpublished, but `npm test` runs on the host and needs Postgres. Port 5432 is
  also often taken by a local Postgres.
- Decision: `docker-compose.dev.yml` publishes the DB on `127.0.0.1:${DB_HOST_PORT:-55432}` only. `make db` (and so
  `make test` / `make check`) loads it; plain `docker compose up` (graders, production) does not, so the DB stays
  internal there. Tests use `TEST_DATABASE_URL`, default `postgres://app:app@localhost:55432/app_test`.
- Trade-off: after a plain `docker compose up` the DB is recreated without the port; run `make db` again before
  tests.

## D-055 Router-level errors use the same envelope
- Context: review found that a path with invalid percent-encoding (`/api/%`) got Fastify's own body
  (`{"error":"Bad Request","code":"FST_ERR_BAD_URL",...}`). That reply comes from the router before any hook or the
  error handler runs. Path params over 100 characters got a 414 the same way, skipping the auth check.
- Decision: Fastify's `frameworkErrors` sends these errors through the same formatter as everything else. A
  malformed URL → 400 `validation_error` "Malformed URL"; it can't be routed, so it can't be checked for auth first.
  `maxParamLength` is raised to 2,048, so long ids route normally: 401 if unauthenticated, else `parseId` → 404.
- The fresh-clone probe (`scripts/fresh-clone-check.sh`, changed at the human's request) now requires the exact
  health contract (HTTP 200, JSON content type, body `{"status":"ok"}`) instead of any 2xx.

## D-056 NUL characters are rejected; login window is configurable for tests
- Context: Postgres `text` cannot store U+0000, so a string containing it fails inside SQL and would surface as a
  500 (SPEC:350 wants 4xx for malformed input). Separately, the lockout test "window passes → 200" would need a
  60 s sleep.
- Decision: every stored or queried string field uses `refine(noNul, NO_NUL)` from `src/lib/validate.ts` → 400
  `validation_error`. Emails are also capped at 254 characters *after* lowercasing (`'İ'` lowercases to two code
  points), and passwords must not contain unpaired surrogates (Node would hash them as U+FFFD). The failed-login window is `LOGIN_FAILURE_WINDOW_SECONDS` (default 60, the SPEC value; not set
  in `docker-compose.yml`). Tests lower it to 1 s; the 10-failure threshold is a constant.
- Trade-off: one more env var, documented as test-only.

## D-057 Password hashing runs through a bounded queue
- Context: scrypt takes ~20 ms on one of libuv's 4 threads. An unbounded flood of register/login requests queues
  password work without limit, so latency grows for everyone and a pending login attempt (D-015) could outlive its TTL.
- Decision: register and login hash through `WorkQueue` (`src/lib/work-queue.ts`): 4 running, at most
  `PASSWORD_WORK_QUEUE_MAX` (default 256, ~1.5 s of work) waiting. Beyond that the request gets
  429 `rate_limited` "Server is busy, try again shortly" at once, and a turned-away login is not counted as a failure.
- Trade-off: under extreme bursts some valid logins get 429 and must retry. The limit is per process, which is
  correct because it guards this process's CPU, not shared data.

## D-058 Event input details settled in the events slice
- Context: SPEC:168–186 leave open which zone names count as IANA, what years are valid, and how a few errors rank.
- Decision:
  - **Zones**: a name must look like an IANA name (`Area/Location`, `UTC`, `Etc/GMT+5`, ≤ 64 chars) **and** be
    accepted by `Intl.DateTimeFormat`. Offsets such as `+05:00`, which Intl also accepts, are rejected (400
    `validation_error`). Intl matches names case-insensitively, so `america/toronto` is accepted and stored in its
    canonical casing (`America/Toronto`). Aliases (`US/Eastern`) are kept as sent. If a stored zone stops being
    recognised after a tzdata update, a PATCH that changes the times gets 400 `validation_error`, never a 500.
  - **Years**: any local time is accepted as long as the resulting UTC instant falls in years 0001–9999, else 400
    `validation_error` naming the field (checked after `invalid_local_time`). Every timestamp the API returns must be a
    4-digit-year ISO string (SPEC:36); 9999-12-31 in UTC−12 is year 10000 in UTC. *Revised in review: an earlier draft
    limited years to 1970–9998, which rejected inputs the spec allows.* All timestamps go to Postgres as UTC ISO
    text, because the `pg` driver serialises a JS `Date` through the machine's local zone and shifts old dates by
    local-mean-time seconds.
  - **`sales_start`/`sales_end` format and precision**: `YYYY-MM-DDTHH:mm:ss[.f…]` followed by `Z` or `±HH:mm`
    (seconds required; `+0530` and `+05` are rejected), with **at most 6 fraction digits**. More digits → 400:
    Postgres stores microseconds, and silently rounding a sales boundary could move it or merge two distinct
    instants. Values are carried as integer epoch microseconds from parsing through storage and comparison
    (`src/lib/micros.ts`), so `.0001Z` is stored as `.000100`. Responses use `.sssZ` like every other timestamp, and
    `.ssssssZ` only when there are sub-millisecond digits, so a stored bound is never shown rounded. The UTC instant
    must fall in years 0001–9999.
  - **Ticket type names**: a duplicate (D-024) is a 400, so it ranks before 409 `event_cancelled`. The check runs
    under the event lock; a parallel duplicate that slips past it hits the unique index and also gets 400.
  - **PATCH on a cancelled event or its ticket types**: the merged body is validated first (400), then 409
    `event_cancelled`, even for an empty body. On a ticket type, `sales_start`/`sales_end` accept `null` to clear the
    bound; every other field rejects `null`.
  - **No cap on ticket types per event.** Both detail routes return every type unpaginated (docs/API.md). Only
    org members can create types, so the size of a public detail response is bounded by what an org chooses to
    create. Accepted risk; revisit if load tests show large detail payloads.
- Trade-off: past events before 1970 can't be entered, which no ticketing flow needs.

## D-059 Event writes re-check membership under lock
- Context: routes check membership in a preHandler, before the write transaction. A write queued behind another
  transaction's event lock could commit after the caller's removal had committed, editing an org they no longer
  belong to (SPEC:105, 119).
- Decision: every event and ticket-type write, right after its L2 event lock, re-reads the caller's membership row
  `FOR SHARE` (`lockMembershipShare`). Gone → 404, nothing written. While the write holds that row lock, a removal
  (DELETE) or role change of the caller waits for the write to commit. So a write either completes before the removal
  or sees it. Recorded in docs/ARCHITECTURE.md "Lock order".
- Lock order with member changes, which take L1 org `FOR UPDATE` → membership row:
  - Event edit, publish, ticket-type create/edit: L2 event → membership row. They never lock the org (updating
    `events` columns and inserting `ticket_types` check FKs on `events`, not `orgs`), so there is no cycle.
  - **Event create** inserts a row whose FK check takes `FOR KEY SHARE` on the org. *Revised in review:* the first
    version locked the membership first and let the FK check lock the org afterwards, the reverse of member removal,
    which deadlocks (and a removal that committed while creation waited still let the event be created). Now it takes
    the org `FOR KEY SHARE` explicitly first (`lockOrgKeyShare`), then the membership, then inserts. Controlled tests
    in `test/events.test.ts` cover both commit orders and assert zero deadlock retries.
- Trade-off: one extra indexed read per write; a member removal can wait behind an in-flight event write (milliseconds).
  Later org-scoped writes (orders by staff, check-in, refunds, webhooks) use the same helper.

## D-060 Webhook outbox, worker and SSRF guard details (webhooks slice)
- Context: SPEC:330–341 asks for exactly one logical delivery per action, even across restarts, signed retries with the
  same `id`, a 5 s timeout, no redirects, and SSRF protection at registration and delivery.
- Decision:
  - **Outbox.** `emit(client, orgId, type, data)` runs in the action's transaction. It writes one `webhook_events`
    row whose `body` column is the exact JSON to send (so every retry, and every retry after a restart, sends the same
    bytes and `id`) plus one `webhook_deliveries` row per live subscribed webhook (`UNIQUE (webhook_id, event_id)`).
    No subscribers → nothing written. Rolled-back action → nothing sent. `webhook_events.org_id` has **no FK** to
    `orgs`: the FK check would key-share the org row after the action's membership lock, the reverse of member
    removal (org → membership), and deadlock (found in review). Orgs are never deleted.
  - **Worker.** In the API process, polling every 250 ms. It claims up to 20 due rows with `FOR UPDATE SKIP LOCKED`,
    sets a 30 s lease (`locked_until` + a fresh `lease_token`), sends, and records the attempt only if it still holds
    that lease token (D-061 for the attempt lifecycle and crash recovery). Several app instances can run at once. A crash mid-attempt lets the lease expire and the attempt
    can be retried with the same `id` and body. If the subscriber accepted the earlier POST, the retry can reach it
    again for the same logical delivery. Subscribers can deduplicate on `id`. The outbox still has exactly one
    delivery record per triggering action per subscribed webhook.
  - **Attempt counting** was first moved to claim time to stop endless re-sends (a receiver answering
    `HTTP/1.1 999` made the attempt insert fail and the row was re-sent every 30 s). D-061 replaces that with a
    persisted "started" state. Statuses outside 100–599 are recorded as `status_code: null`.
  - **SSRF.** URL: `http`/`https`, no userinfo, ≤ 2,048 chars. Hosts are resolved and blocked if
    **any** address is in the ranges listed in docs/API.md; IPv4-mapped IPv6 is unwrapped and checked as IPv4; NAT64,
    6to4 and Teredo prefixes are blocked because they embed IPv4. Names `localhost`, `*.localhost`, `metadata`,
    `metadata.google.internal` are blocked before DNS. Every delivery re-runs the check and connects to the vetted
    address through a pinned `lookup` (no second DNS query); Host header, SNI and certificate checks still use the name.
    `WEBHOOK_ALLOWED_HOSTS` entries match the URL's hostname exactly (lowercased) and skip the address check; they are
    not resolved at registration.
  - **DNS.** Public names resolve through c-ares (`dns.Resolver`, A + AAAA, 1 s × 2 tries), which doesn't use the
    libuv threadpool that scrypt shares (D-057), so a slow DNS server can't stall login. Allowed hosts use the system
    resolver (3 s timeout) because they are often container names only Docker DNS or /etc/hosts knows.
  - **Cap.** At most 50 live webhooks per org; the 51st create is `400 validation_error` (the spec's error codes
    have nothing closer). Counted under the org row `FOR NO KEY UPDATE`, which serialises creates without blocking
    other writes' `FOR KEY SHARE`. Bounds the fan-out rows written inside each triggering transaction (SPEC:333).
  - **Delete.** Soft delete. Pending deliveries become `cancelled` in the same transaction; a delivery fanned out by
    an `emit` that raced the delete is cancelled by the worker instead of sent. Create/delete re-check the caller's
    membership under lock (D-059).
  - **Test knobs** (not env vars): `webhookWorkerEnabled`, `webhookPollIntervalMs`, `webhookTimeoutMs` (5,000 in
    production) and an injectable DNS resolver, so tests run fast and can simulate DNS rebinding.
- Revised (2026-12-05, redteam): the worker no longer awaits a whole batch before polling again. Each claimed
  attempt is dispatched without being awaited, bounded by `MAX_IN_FLIGHT = 100` per instance; a poll claims at most
  `min(20, room)`. Before, one receiver taking the full 5 s timeout held the batch, and another webhook's 1 s retry
  arrived after 5.2 s (`WEBHOOK_RETRY_BASE_SECONDS=1`). `stop()` still waits for every attempt in flight to be recorded.
  Test: `test/webhooks.test.ts` "a receiver that hangs does not delay other webhooks".
- Trade-off: a receiver may see the same `id` twice after a crash. An attempt already in flight when `DELETE`
  commits still goes out once (it is then not recorded). Worker polling adds two small indexed queries every 250 ms
  per instance.

## D-061 Webhook attempt history survives a worker crash
- Context: a worker that dies after sending but before saving the outcome lost that attempt from the history. The
  first fix (count attempts at claim time) also charged an attempt for claims that never sent anything.
- Decision: three lease-guarded steps on `webhook_deliveries`:
  1. **claim**: lease only. If the lease expires here, the claim was unused: no attempt is used, no history row is
     written, and the same attempt number is sent later.
  2. **markStarted**, just before the socket opens and after the URL/DNS check: `attempts = n`, `in_flight = true`,
     and only while the lease is unexpired. If it fails (lease lost), nothing is sent.
  3. **recordAttempt**: history row, `in_flight = false`, next state.
  Each worker round first runs **recovery**: every `pending` row with `in_flight` and an expired lease gets the
  history row for attempt *n* with `status_code: null` ("outcome unknown"), then the same next state as any failed
  attempt: retry after `base × 2^(n−1)` s, or `failed` if *n* = 5. The retry is the same event (same `id`, same
  bytes), so a receiver that did get the lost attempt sees a duplicate `id`. An attempt that fails before connecting
  (blocked address, DNS past the deadline) is recorded directly without step 2.
- Stale-lease protection: markStarted and recordAttempt both match the lease token, and recovery clears it, so a
  worker that comes back after recovery can neither send nor record. `UNIQUE (delivery_id, attempt)` makes recovery
  and a late record unable to both write attempt *n*.
- Trade-off: a claim that keeps dying before step 2 (a bug, not a receiver) is claimed again forever, but sends
  nothing. Recovery runs before every claim: one indexed query per round.

## D-062 CR-1 Teams: contract details the addendum leaves open
- Context: Addendum A (docs/CHANGE-REQUESTS.md, CR-1) defines teams, their endpoints and permissions, but not every
  shape, status order or edge.
- Decision:
  - **Shapes.** `{team}` is `{"team": {...}}` like `{org}` and `{event}`. A team object is `id`, `org_id`, `name`,
    `parent_team_id`, `created_at` (the addendum names the first three; the other two match every other object).
    Team names are 1–200 chars after trim, not unique. Lists are oldest first, cursor-paginated like the rest.
  - **Ids in bodies** (`parent_team_id`, `team_id`, `user_id`): any string is accepted by the schema; one that isn't
    the id of a resource in this org, a malformed UUID included, is **404** (the addendum says 404 for `team_id`;
    D-008 treats ids as opaque). A non-string is 400.
  - **Precedence** (*revised after review*: the first version validated the whole body before looking up body ids,
    so an unrelated bad field hid a 404/403). The order is 401 → 404 → 403 → 400 → 409 also for body references:
    when the JSON parses and the reference (`team_id`, `parent_team_id`, `user_id`) has the right type, the route
    checks its tenant-scoped existence (404) and the authorization that depends on it (403) **before** validating
    the other fields (`peekField` + `precheck*` in the services, read without locks). Malformed JSON and a
    wrong-typed reference stay 400; 401 is still first. For team create, an object body with `parent_team_id`
    absent or null is a root, so a lead gets 403 whatever the other fields are. `team_cycle`, `team_too_deep` and
    `invalid_local_time` are 400s and come after field validation. The write re-checks all of it under its locks,
    so a pre-check that raced a change can't let a write through. Team member DELETE: 404 team → 404 user not in it
    → 403 → 403 last team.
  - **Empty `PATCH /teams/{id}`** is a 200 no-op, as for every other PATCH here (D-023), though the addendum says
    "either, or both".
  - **Lead authority** over team T comes from the highest team on T's path to the root where the caller is `lead`.
    "Already in a team of that subtree" means a team in *that* team's subtree.
  - **`team_id` on events.** Create: `null`/absent = no team; staff in teams may pick no team or a team they cover;
    owners and staff in no team any team; otherwise 403. Change: sending the event's current `team_id` is not a
    change, so anyone who may edit the event can send it. A real change needs the owner role or leading both teams;
    anyone else who can see the event gets 403. Staff in no team may *set* any team on create but not change one
    (literal reading). Order in PATCH: 400 → 404 (team) → 403 → 409 `event_cancelled`.
  - **`team_id` is public**: it is on every event object, the public event routes included ("returned on every
    event object").
- Trade-off: a few precedence orders differ from the strict 401 → 404 → 403 → 400 chain, because those checks need
  the body; each is listed per endpoint in docs/API.md.

## D-063 Team tree changes are serialised per org
- Context: two concurrent moves (A under B, B under A) can each pass the cycle check and commit a loop; the same goes
  for depth checks, and for two leads removing one user from their last two teams.
- Decision: every team write (create, PATCH, DELETE, member add/remove) first takes the org row `FOR NO KEY UPDATE`.
  That serialises team writes in one org. It conflicts with member changes (`FOR UPDATE`) and webhook create
  (`FOR NO KEY UPDATE`), but not with the `FOR KEY SHARE` that event create and FK checks take. The org row stays
  first in the global lock order (L1). Depth uses no stored column: levels and subtree heights are computed with
  recursive CTEs (≤ 5 levels; a guard of 10 iterations stops the recursion even on bad data). Team delete relies on
  the `events_team_fkey` / `teams_parent_fkey` constraints (NO ACTION) as the backstop against an event created
  with that team while the delete waited: 23503 → 409 `team_not_empty`. On the event side, the same race gives 404.
- Trade-off: team admin in one org is single-file, which is fine for admin traffic. Tests: concurrent mutual moves
  (one 200, one `team_cycle`), concurrent last-team removals (one 204, one 403), delete vs event create, all with
  zero deadlock retries.

## D-064 Team access is re-checked under the caller's membership lock
- Context: event writes check access in a preHandler, before they queue for the event lock (D-059). A staff member
  added to their first team meanwhile would otherwise still edit an event they no longer cover.
- Decision: `lockEventAsMember` re-reads the caller's role and teams right after locking their membership row
  `FOR SHARE` (L2m), and checks the locked event's `team_id`. A changed team or a changed membership → 404. Team
  membership changes lock the *target's* membership row `FOR NO KEY UPDATE` (L2t, the user's "access lock"), so
  they wait for that user's in-flight writes. Writes that start later see the new teams. Reads (lists, details) use
  the access read at the start of the request.
- **Moves (L2c)**, *revised after review* (the first version left a window: a write past its access check could
  commit after a move removed its coverage). Whether a user covers or leads an event depends only on (a) their team
  memberships, held by L2m/L2t above, and (b) the *path* from the event's team to the root. So every staff event
  write locks that path `FOR SHARE` (`lockTeamPath`), and for a team change also the new team's path, **before**
  loading its access. A move updates the moved team's row and a delete removes it, so either one must wait for
  every in-flight write whose path contains that team. The path is re-read after locking until it is stable, so a
  move that committed first is seen: the write then checks the new tree, and gets 404 if it lost coverage.
  - Move first → overlapping write gets 404, nothing written. Write first → the move waits and then follows.
  - No deadlock: shares don't conflict with each other, and moves and deletes are serialised per org (D-063), so at
    most one transaction per org wants a team row exclusively. That transaction holds only the org row and memberships
    `FOR SHARE`/`NO KEY UPDATE`, which no event write waits on after taking L2c.
  - Owners skip L2c (their access doesn't depend on the tree). Other orgs never touch these rows.
  - Tests (`test/teams.test.ts` "team moves vs event writes…"): both orders controlled with held row locks, a
    responsiveness check in another org while a move waits, and a 10-round race, all with zero retries.
- Trade-off: two small queries and ≤ 5 share locks per staff event write; a move waits for in-flight writes under it.

## D-065 Lead webhooks
- Context: Addendum A "Leads": a lead creates, lists and deletes their own webhooks, which receive only events they
  lead when the event fires. Owners' webhooks receive everything.
- Decision:
  - `webhooks.lead_user_id`: NULL for webhooks created by an owner (and for every webhook from before CR-1), the
    creator's id for a lead's. The creator's role at creation fixes it. An owner later demoted keeps an org-wide
    webhook, and a lead later promoted keeps a lead-scoped one. It isn't in the API object.
  - Who manages: an owner manages every webhook; staff who are `lead` of at least one team manage their own
    (others' are 404). Anyone else gets 403, including a former lead: their webhooks stay and receive nothing
    until they lead an event again, and an owner can delete them. The deliveries list follows the same rule.
  - Fan-out: `emit(client, orgId, eventId, type, data)` now takes the org event the action concerns. In the
    triggering transaction it adds a lead's webhook only if that lead is `lead` of the event's team or one of its
    ancestors **at that moment**. A no-team event reaches owner webhooks only. Every future caller (slices 5–10)
    passes the event id.
  - The 50-webhook cap stays per org (leads' webhooks count).
- Trade-off: one recursive query per emit (≤ 5 levels).

## D-066 CR-1 access on orders and operations routes
- Context: Addendum A extended Rule 8 and the lead rules to orders, refunds, ledger, check-in, attendees, CSV and covers.
- Decision (implemented across the applicable slices using `src/modules/teams/access.ts`):
  - every org route taking an event or something inside it → `canSee` → 404; org-wide order lists filter by covered events, while the ledger filters by led events for staff.
    Attendee list and CSV export use event-scoped access checks;
  - `GET /orders/{id}` and pay/cancel: org staff who can't see the order's event are "anyone else" → 404, not the
    SPEC:121 403. Staff who can see it keep 403 for pay/cancel. A buyer always reaches their own order (rule 9);
  - refunds: owners, or a lead of the order's event. Staff who can see the event but don't lead it → 403; staff who
    can't see it → 404;
  - ledger: owners see everything; a lead sees entries whose order's event they lead, and `summary` sums those same
    entries; other staff → 403;
  - event cancel stays owner-only (owners see everything, so rule 8 doesn't apply to them; staff → 404 if they can't
    see the event, else 403).

## D-067 `tickets` table arrives with the orders slice
- Context: PLAN.md put `tickets` in slice 6 (payments), but SPEC:203 says a total-0 order is created paid with its
  tickets issued, and that is slice 5 behaviour.
- Decision: `migrations/011_orders.sql` creates `tickets` (shape as in ARCHITECTURE). Slice 6 adds only the ledger.
- Trade-off: none beyond the slice boundary moving.

## D-068 `orders.org_id` has no foreign key
- Context: `org_id` is copied from the event so the org order list is one index scan. An FK on it would take
  `FOR KEY SHARE` on the org row at order insert, which queues every purchase behind a member change holding the
  org `FOR UPDATE` (L1), and puts an L1 lock after L2/L3 in the lock order (D-049, same issue as D-060).
- Decision: no FK; the value always comes from the event row locked in the same transaction. Orgs are never deleted.
- Trade-off: integrity of that column rests on the code path, not the DB.

## D-069 Order request limits and the idempotency store
- An order line's `quantity` is an integer 1–1,000,000 (so the summed total can't overflow); anything above
  `max_per_order` is still `400 max_per_order_exceeded`. There is **no** order-wide unit cap: SPEC:199 limits each
  ticket type by its own `max_per_order`, so a valid multi-type order may total more than 1,000 units. (A 1,000-unit
  cap added after review was removed: it rejected orders the spec allows.) A `ticket_type_id` that isn't a UUID, or
  isn't a type of this event, is `400 validation_error` naming `items.N.ticket_type_id`.
- Work per request is bounded by the request: lines fit in 100 KB (D-028) and each type's total is ≤ its
  `max_per_order` (≤ 1,000).
  A free order inserts its tickets in chunks of 1,000 rows, so no single statement nears `statement_timeout`. Stock
  changes stay one atomic `UPDATE ... unnest` per counter under the L3 locks, all-or-nothing in one transaction.
- The stored replay body is the original 201 body, ticket codes included (only the same buyer can replay it, D-030).
- The expiry sweeper also deletes idempotency keys older than 48 h (at most once a minute), so keys live 48–49 h
  (SPEC: at least 24 h).
- The sales window is compared with `clock_timestamp()` read as epoch microseconds after the locks, matching the
  stored bounds (D-051, D-058).

## D-070 Expiry is decided after every lock is held; inline expiry is sized by need
- Context 1: the L4 lock query computed `expires_at <= clock_timestamp()` in its own `SELECT ... FOR UPDATE`.
  Postgres computes that output when it first reads the row; after waiting on the lock it recomputes only if the row
  was changed. A cancel that queued behind a transaction holding the order (which then committed without changing it)
  past `expires_at` saw "not overdue" and cancelled, releasing stock after the hold had run out (SPEC:224).
- Decision 1: the lock query reads no clock. Once L2 → L3 → L4 are all held, a separate statement compares
  `expires_at <= clock_timestamp()` in SQL (microsecond precision). Cancel, the sweeper and inline expiry use it
  through `lockOrderForStateChange` / `overdueAfterLocks`; **pay (slice 6) must too**.
  Test: "a cancel that waits on the order lock past expires_at → 409, and releases nothing".
- Context 2: inline expiry looked at only 50 overdue orders per request, so 51 expired one-unit holds could not fill
  a 51-unit request: a false `sold_out`.
- Decision 2: phase 1 finds, per requested type, up to *requested quantity* overdue orders holding it (each frees at
  least one unit of it). The only overall bound is the request's own size, Σ requested units; only requests that
  already pass `max_per_order` get here (D-071), so it is at most `max_per_order` (≤ 1,000) per type. So every valid order finds enough stale holds to fill it if they exist:
  no false `sold_out` from holds that were overdue when the request started. Then one sorted L3 batch on the union,
  one sorted L4 batch on those orders, the post-lock clock read, and the expiry itself in two statements
  (`UPDATE orders ... WHERE id = ANY`, then `held_count` summed per type), however many orders. Lock order is
  event → sorted ticket types → sorted orders; never an L3 lock after L4.
  - Revised 2026-12-05: a first version capped this at 50 orders, then 2,000; a valid 1,000 + 1,000 + 1 order behind
    2,001 stale holds still got a false `sold_out`. Tests: "51 overdue one-unit holds are all released for a
    51-unit order", "2,001 overdue one-unit holds across three types are all released for a 1,000 + 1,000 + 1
    order" (seeded with the sweeper off; asserts exact counters and zero retries).
  - Only holds that turn overdue after phase 1 and touch a type outside the locked batch are left for the sweeper.
- Trade-off: when that many stale holds exist, one order request does up to Σ requested units of expiry work (in
  constant statements) while holding its type locks. The load-test overdue-holds scenario measures it.

## D-071 Request rules are checked before any lock or inline expiry; no ticket-type count cap
- Context: (1) the line rules (`max_per_order`, sales window) ran only after the L3 locks and inline expiry, so a
  request with an invalid quantity (e.g. 1,000,000 units) sized the expiry work by that quantity, held ticket-type
  locks while doing it, and only then got 400. Repeated, that blocks legitimate buyers of those types: with the
  types locked by someone else it even waits out `statement_timeout` (500). (2) The "≤ 50 different ticket types" limit
  (D-028 first revision) rejected orders SPEC:199 allows.
- Decision:
  - After the L2 event lock and the type-membership check, the service reads the requested types **without locks**
    and runs `checkLineRules`: `max_per_order` → 400 `max_per_order_exceeded`, then the sales window → 409
    `sales_closed`, with the DB clock. Only a request that passes takes L3 locks and does inline expiry, sized
    `min(requested, max_per_order)` per type. The same rules run again under the L3 locks with a fresh clock read
    (authoritative: a concurrent PATCH may have lowered `max_per_order` or closed the window). Error precedence is
    unchanged. Test: "requests that break max_per_order or the sales window are rejected before any lock or inline
    expiry" (holds the type row; an invalid request answers instead of waiting, and stale holds stay untouched).
  - No limit on different ticket types; the 100 KB body limit bounds lines. Test: "an order spanning 51 different
    ticket types → 201".
- Trade-off and accepted risk: with no type cap, the largest possible order is about 1,500 types × `max_per_order`
  1,000. Only an event whose own organiser made that many free types with high `max_per_order` can produce a free
  order of that size, and then one request writes that many tickets (in 1,000-row chunks) and a large stored replay
  body. Paid orders write no tickets at creation. **Flagged for the human**: if that is not acceptable, the
  conventional fix is a limit on ticket types per event at creation time (organiser-side), not a purchase-side cap.

## D-072 A request rejected after inline expiry still commits the expiry (and its promotions)
- Context: order creation and waitlist join expire overdue holds inline (D-053) inside their own transaction. When the
  request then fails (`sold_out`, `sales_closed`, `max_per_order_exceeded` under the lock, `not_sold_out`,
  `already_on_waitlist`), the rollback also undid the expiry and the waitlist promotions it caused. With a waitlist
  this is the normal case: a released unit goes to the person waiting, so the buyer who triggered the expiry gets
  `sold_out` (SPEC:274). The promotion then waited for the sweeper instead of happening "immediately when an order or
  waitlist request touches that ticket type" (docs/API.md "Waitlist contract").
- Decision: `withTransaction` accepts a returned `CommitThenThrow(error)`. The transaction commits, then the error is
  thrown. `createOrder` and waitlist `join` return it only for rejections made after inline expiry and before their
  own writes, so the commit holds nothing but the expiry, the released holds and the promotions. The idempotency key
  is not stored (a failed request still doesn't use up its key, SPEC:220).
- Trade-off: a failed request can change state (expire someone else's overdue hold). That state change is the one the
  sweeper would make within 1 s anyway, under the same locks and checks.

## D-073 Refund details: ticket order, lead access under lock, ledger cursor
- `refund.ticket_ids` is the request's ids lower-cased, deduplicated and sorted ascending, as the request hash uses.
- Refund access (owner, or lead of the order's event, CR-1.25) is checked twice: without locks in the route (fast
  404/403), and again inside the transaction under the locks, for replays too (D-076).
- The ledger cursor is scoped to the org, not the caller: it carries only a position, and the filter (whole org or the
  lead's events) is recomputed from the caller on every page.
- Event cancellation reuses the same `applyRefund` (src/modules/refunds/core.ts), so cancellation refunds and owner
  refunds write identical refund, ledger and webhook records (D-037). Voiding a checked-in ticket clears
  `checked_in_at` (the `tickets_checked_in_at_matches` constraint).

## D-074 Check-in precedence for the code
- docs/API.md lists "unknown code" under 404 before 400. A code can't be looked up from an invalid body, so the order
  is: 401 → 404 (org, event, team visibility) → 400 (body) → 404 (unknown code or another event's code) → 409
  `ticket_void` → 409 `already_checked_in`. The event checks still come before the body (SPEC:69).

## D-075 No count cap on refund `ticket_ids`
- Context: the first plan capped `ticket_ids` at 1,000 (D-042). SPEC:253–259 sets no cap, so a valid refund of
  1,001 tickets of one order (possible with several ticket types) was rejected with 400.
- Decision: no count limit. The 100 KB JSON body limit (D-011) bounds the list at about 2,500 UUIDs. Each id is still
  a string of at most 100 characters without NUL, the body stays strict, and at least one id is required. The tickets
  are locked in one sorted `SELECT ... FOR UPDATE`, and voiding, `sold_count`, the refund row, its tickets and the one
  ledger entry are each a single batched statement in the same transaction.
- Test: test/refunds.test.ts "refunds 1,001 tickets of one order in one request: exact amount, stock released, one
  ledger entry, replay".

## D-076 Refund replays are re-authorised under the key lock
- Context: refund access was re-checked under locks only on the normal path. A replay checked access without locks in
  the route, then queued on its key lock (L0). If the caller lost lead access meanwhile, the replay still returned the
  stored 201. D-031 says access is a security boundary that applies to replays too.
- Decision: right after the L0 key lock and **before** the stored-key lookup, the refund takes the event lock (L2
  share), the caller's membership lock (L2m) and, for staff, the event team's path (L2c), re-reads the caller's team
  access, and applies Addendum A: 404 if they can't see the event (or left the org), 403 if they can see it but are
  neither owner nor a lead of its team. Only then is a stored response returned. Order state, ticket states and the
  rest of the request are still not re-checked on a replay (D-031). The lock order is unchanged: L0 → L2 → L2m → L2c,
  then L3 and below on the normal path only.
- Test: test/refunds.test.ts "a replay queued on its key while the lead loses access" (403 and 404 cases) holds the
  key lock in a test transaction, waits until the replay is queued on it, revokes access through the API, releases
  the lock, and checks there is no new refund, ledger entry, webhook event or key row and zero deadlock retries.

## D-077 Inline expiry is sized by the request plus the people already waiting
- Context: inline expiry (D-053) discovered up to the request's own need in overdue holds (join: 1). Released units
  go to the waitlist first (D-036). With two overdue one-unit holds and one waiter, a join expired one hold, the
  waiter took that unit, and the join succeeded although the second overdue unit was really free (should be 409
  `not_sold_out`). For the same reason a buyer got a false `sold_out`.
- Decision: phase 1 also reads, without locks, how many people wait on each requested type, and discovers up to
  `need + waiting` overdue holds for that type (at most that many overall). Locks, their order (L2 → L3 sorted → L4
  sorted → L6) and FIFO promotion are unchanged. Every expired unit goes to the head of the list first, and what is
  left serves the request. The count is only a sizing hint: everything that decides the answer is re-read under the
  L3 locks, and an undercount only leaves an overdue hold for the sweeper (≤ 1 s).
- Trade-off: one request may now expire more holds than it asked for (up to the list length). That is work the
  sweeper would do within a second anyway, and it is bounded by the overdue holds that actually exist.
- Tests: test/waitlist.test.ts "inline expiry counts the demand already waiting" (join → 409 `not_sold_out`; buyer
  → 201), with exact counters, one promotion and zero deadlock retries.

## D-078 CSV formula guard covers whitespace, control characters and Unicode forms
- Context: D-038 guarded only cells whose first character was `=` `+` `-` `@` TAB or CR. Spreadsheets also evaluate a
  formula after leading spaces, and may skip a leading control or invisible character. Excel with East Asian input
  methods and Google Sheets also accept full-width `＝` `＋` `－` `＠` as formula starts. OWASP's CSV injection guidance
  says to neutralise all of these.
- Decision: a cell gets a leading `'` when (1) its first character is a control or format character (`\p{Cc}`,
  `\p{Cf}`: TAB, CR, LF, other C0/C1 controls, zero-width space, BOM, bidi marks), or (2) its first character after
  the **whole** leading run of whitespace (ASCII or Unicode, e.g. NBSP, U+3000), controls and invisible format
  characters, in any mix and order, is `=` `+` `-` `@`, a full-width form (U+FF1D, U+FF0B,
  U+FF0D, U+FF20) or a small form (U+FE66, U+FE62, U+FE63, U+FE6B). It applies to every cell, so holder names and
  ticket-type names alike. Every cell is still double-quoted with `"` doubled, records end in CRLF, column order is
  unchanged, and nothing else in the cell changes.
- Verified: by automated tests that parse the exported CSV with a strict RFC 4180 parser
  (test/check-in.test.ts "guards formula prefixes behind whitespace or control characters and in full-width or small
  forms"). Covered: 22 guarded holder names, 6 guarded ticket-type names, and ordinary text that must stay unchanged
  (accents, CJK, `A = B`, `1+1`, `Ann-Marie`, `user@example`, a leading space, whitespace plus a zero-width space
  before ordinary text, a marker after text, embedded newlines, quotes and commas).
- Revised (2026-12-05): the first version skipped only whitespace before looking for a trigger, so a mixed run such as
  space + zero-width space + `=` was not guarded. The guard now skips the whole leading run of whitespace, controls and
  invisible format characters. Regression cases mix them before `=` `+` `@` and full-width forms, in holder names and
  ticket-type names.
- **Not verified**: opening the file in Microsoft Excel or Google Sheets. This environment has neither, so the
  behaviour of those apps comes from the OWASP guidance, not from a test run. Trade-off: text that really starts
  with `-` or `+` (e.g. `-5`) shows with a visible `'` in some viewers.

## D-079 Inline expiry re-discovers under the ticket-type locks
- Context: D-077 sizes inline expiry by the people already waiting, but read that count before taking the L3 locks.
  A join (or several) committing between that read and the lock made the count stale: the request expired too few
  holds, the new waiters took the released units (FIFO), and a buyer got a false `sold_out` or a joiner was admitted
  although an overdue unit was still free.
- Decision: after the L3 batch is locked, discovery runs again: the waiting counts on the requested types are exact
  under their L3 locks (joins and promotions take them), and overdue holds are re-read with the clock after the lock.
  If the new discovery finds a hold with a type outside the locked batch, `ROLLBACK TO SAVEPOINT` (taken just before
  the L3 statement) releases those L3 locks, the batch is widened and locked again in one sorted statement, and
  discovery repeats. Postgres releases locks taken after a savepoint when it is rolled back to, so no L3 lock is ever
  taken out of order or after an L4 lock. At most 4 rounds; after that, holds with outside types are left to the
  sweeper (≤ 1 s), as before. The L2 event lock, taken before the savepoint, stays held throughout.
- Trade-off: one more discovery query (indexed, small) per order creation and waitlist join. The widening round runs
  only when demand grew in the window and an overdue hold spans another type.
- Tests: test/waitlist.test.ts "waitlist demand that grows while inline expiry waits for the type lock": a test
  transaction holds the type's row lock while the request (buyer or joiner) queues on it, adds two waiters, then
  releases it. Buyer → 201, both waiters promoted in `seq` order; joiner → 409 `not_sold_out`. A third case forces the
  widening round with an overdue hold on two types. All check exact counters and zero deadlock retries.

## D-080 CSV import details (extends D-040)
- Context: SPEC:297–303 fixes the columns, comps, row errors, `sold_out` and the 413 limits, but not how names match,
  which rows count, the order of checks, or how comps meet held and waitlisted inventory.
- Decision:
  - `ticket_type` matches a type of this event by trimmed, case-insensitive name (names are unique that way, D-024).
    Email and name are trimmed; email case is kept (`/me/tickets` matches case-insensitively). Extra header columns are
    ignored; a duplicate required column is 400. Row error reasons, first failing wins: `wrong number of columns`,
    `invalid characters` (NUL, which Postgres text can't hold), `invalid email`, `name is required`, `name too long`,
    `unknown ticket type`.
  - Check order: 401 → 404 (org, event, CR-1 visibility, **before the upload is read**) → 413 (file > 1,048,576
    bytes, read with a hard cap) → 400 (not multipart, no `file`, invalid UTF-8, malformed CSV, header) → 413 (> 1,000
    non-blank data rows, valid or not) → under the locks: 404 re-check → 409 `event_cancelled` → 409 `sold_out`.
  - Comps ignore sales windows and the event start (staff issue them, D-039 allows drafts). They raise `sold_count`.
  - Locks: L2 event share (membership and teams re-checked, D-059) → inline expiry on the imported types sized by the
    import's need per type plus waiters (D-053, D-077, D-079), so released units reach waiters first → `remaining`
    check on the locked rows → insert tickets → `addSold`. A `sold_out` after inline expiry still commits that expiry
    and its promotions (D-072). No webhook (SPEC:326 lists none for imports).
  - Parsing: strict UTF-8, one leading BOM dropped. Records end at LF, CRLF or a lone CR. A line that is empty or only
    spaces/tabs (unquoted) is blank: skipped and not counted; `,,` is not blank (wrong number of columns). A `"` opens
    a quoted field only as a field's first character; a `"` inside an unquoted field is text. An unterminated quoted
    field, or text other than spaces/tabs after a closing quote, makes the whole file 400. The header is the first
    non-blank record; a row must have exactly as many fields as the header.
  - Recovery from a malformed record: text other than spaces/tabs after a closing quote breaks only that record when
    its end is still certain, i.e. the rest of that physical line contains no `"`. The record then ends at that line
    end, counts as a data row, and is reported as `malformed row` (checked before every other reason); the rows before
    and after it import as usual. When the rest of the line has a `"`, where the record ends depends on how that
    quote is read, so the whole file is 400, as are an unterminated quoted field, invalid UTF-8 and a bad or malformed
    header row. Reasons, first failing wins: `malformed row`, then the six above.
  - Type names are resolved with a plain read under the L2 share lock, before the L3 locks. A concurrent rename can
    still match the old name; the ticket goes to that same type, so inventory stays exact.
- Trade-off: a 1,000-row import holds its types' L3 locks for one transaction; inserts are chunked and small.

## D-081 Cover upload details (extends D-043)
- Type from the bytes only: PNG `89 50 4E 47 0D 0A 1A 0A`, JPEG `FF D8 FF`. Filename and part `Content-Type` are
  ignored (SPEC:312). The file must also be a complete, well-formed image of that type, checked in one forward pass
  over at most 5 MB with no pixel decoding and no allocation beyond the upload (bounded work):
  - PNG: chunk lengths ≤ 2^31−1 and inside the file, valid type letters, every CRC-32 correct; IHDR first (13 bytes,
    width/height ≥ 1, a legal bit depth for the colour type, methods 0, interlace 0/1); PLTE at most once, before
    IDAT, required for palette images, forbidden for greyscale; ≥ 1 consecutive IDAT starting with a valid zlib
    header; no unknown critical chunk; an empty IEND last.
  - JPEG: SOI, then marker segments with lengths inside the file; exactly one SOF (precision 8/12/16, height and
    width ≥ 1, 1–4 components, sampling 1–4, table ids 0–3) before the first SOS; each SOS well-formed and its
    entropy-coded data reaching a marker (stuffed `FF00` and restart markers allowed); reserved markers rejected; EOI.
  - Nothing may follow IEND / EOI. Anything else (empty, signature-only, truncated, trailing bytes, bad CRC) → 400
    `unsupported_media_type`, and the previous cover is untouched.
- Trade-off: pixel data isn't decoded, so a file with valid structure but corrupt compressed data is accepted (it
  can't harm the server: it's stored and served as bytes with `nosniff`). Files with data after IEND/EOI (some phone
  formats append a video) are rejected.
- Check order: 401 → 404 (before the upload is read, CR-1.23) → 413 (> 5,242,880 bytes, read with a hard cap) → 400
  → under the L2 event share lock: 404 re-check → 409 `event_cancelled` → upsert. The public GET serves only
  published events (draft, cancelled → 404), with the stored type and `nosniff`.
- The two upload routes live in their own scope where no content-type parser reads the body at all; every other route
  still treats a multipart body as a non-JSON body (D-010). So a caller who can't see the event gets 404 whatever
  the size or type of the body; the route's handler then reads it (D-082).

## D-082 Upload bodies: validated whole, bounded in time
- Context: an upload must not cause a write when the body turns out to be bad after the file, and a slow sender must
  not hold memory indefinitely.
- Decision:
  - `readUploadedFile` (src/lib/upload.ts) streams the request into `@fastify/busboy` (D-045) and returns the `file`
    part only after the closing boundary has been parsed, so CSV import and cover upload write nothing for a bad body.
    Limits: the file ≤ the route's maximum (exactly the maximum is fine), 1 file part, ≤ 10 text fields of ≤ 1,024
    bytes, ≤ 11 parts. A second file part, too many fields or parts, or an over-long field → 413
    `payload_too_large`; not multipart, no boundary, no `file` part, a malformed body, or one that ends before its
    closing boundary → 400 `validation_error`. Text fields are ignored. On any error the rest of the body is
    drained and discarded so a keep-alive connection stays usable.
  - The 401 → 404 checks still run before the body is read (CR-1.22, CR-1.23).
  - The body must arrive within `uploadTimeoutMs` (30 s; a test knob, not an env var). After that the connection is
    closed with no response: a sender trickling bytes can't keep up to 5 MB in memory. Fastify's `requestTimeout`
    (60 s, checked by Node every 30 s) is a backstop for every other route.
  - The public cover GET sends `Cross-Origin-Resource-Policy: cross-origin`, so other sites can show it in `<img>`
    (helmet's default is same-origin).
- Trade-off: a valid upload is held in memory until the closing boundary arrives (≤ 5 MB per request, bounded by
  the timeout). Tests over a real socket (test/uploads-http.test.ts) cover what `inject()` can't.

## D-083 Body references resolve before role checks (org invites, team create, team PATCH, team invites)
- Context: D-062 put body references before unrelated field validation, but three routes still ran a role-only
  check first: `POST /orgs/{id}/members` (owner check, then the whole body, then the email lookup),
  `POST /orgs/{id}/teams` (owner-or-lead check), `PATCH /orgs/{id}/teams/{teamId}` (owner check) and
  `POST /orgs/{id}/teams/{teamId}/members` (team-manager check).
  A staff caller with an unknown reference got 403, not 404; an owner with an unknown email and a bad `role` got 400.
- Decision: after 401 and org (and, for team PATCH and team invites, team) visibility, a **readable** reference is resolved first:
  `email` that passes the email schema, `parent_team_id` that is a string, null or absent (root), `user_id` that is a
  string. Unknown → 404. Then the permission that depends on it → 403, then field validation → 400, then 409. A
  reference that can't be read (malformed JSON, missing, wrong type, invalid email) falls back to the role check,
  so callers without the role get 403 and authorized callers get 400. Pre-checks read without locks; each write
  re-checks under its locks.
- Trade-off: a staff member can now learn whether an email is registered (404 vs 403). Any signed-in user could
  already learn this by creating their own org and inviting the address as its owner, so nothing new is revealed.

## D-084 Ledger amounts stay exact past 2^53
- Context: ledger amounts and summary totals are `bigint` sums in Postgres, but they were converted to JS numbers,
  and a total above `Number.MAX_SAFE_INTEGER` (9,007,199,254,740,991) made the ledger return a 500. SPEC gives these
  fields as integers, so changing them to strings would break the contract.
- Decision: `amount_cents`, `gross_cents`, `refunded_cents` and `net_cents` stay JSON numbers. Values within the
  safe range are plain numbers. Larger values are written as exact integer literals with `JSON.rawJSON`
  (`src/lib/json.ts`), and `net_cents` is computed with BigInt.
- Trade-off: a client that parses the ledger with plain `JSON.parse` rounds values above 2^53. The bytes on the
  wire are exact, so a client that needs those values can use a big-integer JSON parser.
