# Architecture

## Data model

All ids are `uuid DEFAULT gen_random_uuid()`. All timestamps are `timestamptz NOT NULL DEFAULT now()` unless shown
nullable. Every FK is indexed. Money is `bigint` cents.

```mermaid
erDiagram
    users ||--o{ sessions : has
    users ||--o{ memberships : has
    orgs ||--o{ memberships : has
    orgs ||--o{ events : owns
    orgs ||--o{ teams : has
    teams ||--o{ teams : parent_of
    teams ||--o{ team_memberships : has
    memberships ||--o{ team_memberships : "in (CR-1)"
    teams ||--o{ events : groups
    events ||--o{ ticket_types : has
    events ||--o| event_covers : has
    users ||--o{ orders : places
    events ||--o{ orders : for
    orders ||--|{ order_items : contains
    ticket_types ||--o{ order_items : of
    orders ||--o{ tickets : issues
    ticket_types ||--o{ tickets : of
    orders ||--o{ refunds : has
    refunds ||--|{ refund_tickets : covers
    tickets ||--o| refund_tickets : refunded_by
    orgs ||--o{ ledger_entries : has
    orders ||--o{ ledger_entries : for
    ticket_types ||--o{ waitlist_entries : has
    users ||--o{ waitlist_entries : joins
    users ||--o{ idempotency_keys : owns
    orgs ||--o{ webhooks : has
    orgs ||--o{ webhook_events : emits
    webhooks ||--o{ webhook_deliveries : receives
    webhook_events ||--o{ webhook_deliveries : fans_out
    webhook_deliveries ||--o{ webhook_attempts : logs

    users {
        uuid id PK
        text email "as registered; UNIQUE INDEX on lower(email)"
        text name
        text password_hash "scrypt$N$r$p$salt$hash"
        timestamptz created_at
    }
    sessions {
        uuid id PK "= JWT jti"
        uuid user_id FK
        timestamptz expires_at "created_at + 24h"
        timestamptz revoked_at "nullable; set by logout"
        timestamptz created_at
    }
    login_failures {
        bigint id PK
        text email_lower "INDEX (email_lower, created_at)"
        timestamptz created_at
    }
    app_secrets {
        text name PK "jwt_secret, cursor_secret"
        text value "generated on first boot if env var unset"
    }
    orgs {
        uuid id PK
        text name
        text slug "UNIQUE; CHECK slug ~ '^[a-z0-9-]{3,40}$'"
        timestamptz created_at
    }
    memberships {
        uuid org_id PK,FK "ON DELETE CASCADE"
        uuid user_id PK,FK
        text role "CHECK in (owner, staff)"
        uuid role_changed_by FK "nullable; who last changed role (D-019)"
        timestamptz created_at
    }
    teams {
        uuid id PK "UNIQUE (org_id, id): target of same-org FKs (CR-1)"
        uuid org_id FK "INDEX (org_id, created_at, id)"
        text name "1..200"
        uuid parent_team_id FK "nullable = root; FK (org_id, parent_team_id) NO ACTION; depth <= 5 and no cycles checked under the team tree lock (D-063)"
        timestamptz created_at
    }
    team_memberships {
        uuid team_id PK,FK "FK (org_id, team_id) ON DELETE CASCADE"
        uuid user_id PK,FK "FK (org_id, user_id) -> memberships ON DELETE CASCADE"
        uuid org_id "INDEX (org_id, user_id)"
        text role "CHECK in (lead, member)"
        timestamptz created_at "INDEX (team_id, created_at, user_id)"
    }
    events {
        uuid id PK
        uuid org_id FK "INDEX (org_id, created_at, id)"
        text title
        text description
        text timezone
        text starts_at_local
        text ends_at_local
        timestamptz starts_at
        timestamptz ends_at "CHECK ends_at > starts_at"
        text status "CHECK in (draft, published, cancelled); partial INDEX (created_at, id) WHERE published"
        uuid team_id FK "nullable = no team (CR-1); FK (org_id, team_id) NO ACTION; INDEX WHERE NOT NULL"
        timestamptz created_at
        timestamptz updated_at
    }
    event_covers {
        uuid event_id PK,FK
        text content_type "image/png | image/jpeg"
        bytea data "<= 5 MiB"
        timestamptz updated_at
    }
    ticket_types {
        uuid id PK
        uuid event_id FK
        text name "UNIQUE (event_id, lower(name))"
        int price_cents "CHECK 0..100000000 (fits int4)"
        int quantity "CHECK 1..1000000"
        int max_per_order "CHECK 1..1000, DEFAULT 10"
        timestamptz sales_start "nullable"
        timestamptz sales_end "nullable"
        int sold_count "non-void tickets incl. comps; CHECK >= 0"
        int held_count "units in pending orders; CHECK >= 0"
        timestamptz created_at "CHECK sold_count + held_count <= quantity"
    }
    orders {
        uuid id PK
        uuid user_id FK "INDEX (user_id, created_at, id)"
        uuid event_id FK
        uuid org_id FK "denormalised; INDEX (org_id, created_at, id)"
        bigint total_cents "CHECK >= 0"
        text status "CHECK in (pending, paid, cancelled, expired, partially_refunded, refunded)"
        timestamptz expires_at "nullable; partial INDEX WHERE status = pending"
        text card_last4 "nullable"
        timestamptz paid_at "nullable"
        timestamptz created_at
    }
    order_items {
        uuid order_id PK,FK
        uuid ticket_type_id PK,FK
        int quantity "CHECK > 0"
        bigint unit_price_cents "price at order time"
    }
    tickets {
        uuid id PK
        uuid order_id FK "nullable for comps"
        uuid event_id FK "INDEX (event_id, created_at, id)"
        uuid ticket_type_id FK
        text holder_email "INDEX lower(holder_email)"
        text holder_name
        text code "UNIQUE; 32 random bytes base64url"
        text status "CHECK in (valid, void, checked_in)"
        bigint price_cents "unit price paid; 0 for comps"
        timestamptz checked_in_at "nullable"
        timestamptz created_at
    }
    refunds {
        uuid id PK
        uuid order_id FK
        uuid org_id FK
        bigint amount_cents "CHECK >= 0"
        timestamptz created_at
    }
    refund_tickets {
        uuid refund_id FK
        uuid ticket_id PK,FK "PK => a ticket is refunded at most once"
    }
    ledger_entries {
        uuid id PK
        uuid org_id "INDEX (org_id, created_at, id)"
        uuid order_id FK
        uuid refund_id FK "nullable; UNIQUE; NOT NULL when type = refund"
        text type "CHECK in (payment, refund)"
        bigint amount_cents "CHECK >= 0 AND (type = 'refund' OR amount_cents > 0)"
        timestamptz created_at "UNIQUE (order_id) WHERE type = payment"
    }
    idempotency_keys {
        uuid user_id PK,FK
        text scope PK "create_order | refund"
        text key PK
        text request_hash "sha256 of normalised request"
        int response_status
        jsonb response_body
        timestamptz created_at "purged after 48h"
    }
    waitlist_entries {
        uuid id PK
        uuid ticket_type_id FK "UNIQUE (ticket_type_id, user_id)"
        uuid user_id FK
        bigint seq "GENERATED ALWAYS AS IDENTITY; INDEX (ticket_type_id, seq)"
        timestamptz created_at
    }
    webhooks {
        uuid id PK
        uuid org_id FK
        text url
        text_array events
        text secret "needed to sign; never returned after create"
        uuid lead_user_id FK "nullable = owner webhook (all events); set = that lead's webhook (CR-1, D-065)"
        timestamptz deleted_at "nullable"
        timestamptz created_at
    }
    webhook_events {
        uuid id PK "= payload id"
        uuid org_id FK
        text type
        text body "exact JSON sent on every attempt, fixed at emit time"
        timestamptz created_at
    }
    webhook_deliveries {
        uuid id PK
        uuid webhook_id FK "UNIQUE (webhook_id, event_id)"
        uuid event_id FK
        text status "CHECK in (pending, succeeded, failed, cancelled)"
        int attempts "0..5"
        timestamptz next_attempt_at "INDEX WHERE status = pending"
        timestamptz locked_until "nullable; worker lease"
        uuid lease_token "nullable; only the lease holder records the attempt"
        boolean in_flight "attempt started, outcome not yet saved (D-061)"
    }
    webhook_attempts {
        uuid id PK
        uuid delivery_id FK
        uuid webhook_id FK "INDEX (webhook_id, created_at, id)"
        int attempt "UNIQUE (delivery_id, attempt)"
        int status_code "nullable"
        text error "nullable, internal only"
        timestamptz created_at
    }
```

### Invariants the database enforces

| Invariant | Enforced by |
|---|---|
| No oversell | `CHECK (sold_count + held_count <= quantity)` on `ticket_types`, plus counter changes under `SELECT ... FOR UPDATE` |
| Pay once | Lock event → ticket types → order, then check status and expiry before deciding whether to decline. The buyer-scoped update requires `status='pending'` and `expires_at > paid_at` using one database clock reading for the predicate and the new `paid_at`. A partial unique index allows one payment per order. |
| Refund a ticket once | `refund_tickets.ticket_id` primary key; ticket `UPDATE ... WHERE status <> 'void'` |
| Check in once | `UPDATE tickets SET status='checked_in' WHERE code=$1 AND status='valid' RETURNING *` |
| One order per idempotency key | PK `(user_id, scope, key)` inserted in the order's transaction |
| One delivery per event per webhook | `UNIQUE (webhook_id, event_id)` on `webhook_deliveries` |
| At least one owner | org row locked `FOR UPDATE` by every membership change; owner count checked in the same transaction |
| One refund ledger entry per refund, 0 allowed | `refund_id UNIQUE`; `amount_cents >= 0`; payments `> 0` (free orders write no payment entry) |
| Ledger is append-only | a trigger rejects `UPDATE` and `DELETE` on `ledger_entries` |
| Email / slug unique | unique indexes → 409 `email_taken` / `slug_taken` |

## Lock order and how operations interact

All writes run at `READ COMMITTED` inside `withTransaction`. Each operation takes the locks it needs **in this global
order**, skipping levels it doesn't need, and never goes back up to an earlier level. After a lock is taken, the state
is re-read and re-checked: never trust a value read before the lock.

| Level | Lock | Mode |
|---|---|---|
| L0 | `pg_advisory_xact_lock(hash(user, scope, idempotency key))` or `hash('login', lower(email))` | exclusive |
| L1 | `orgs` row | `FOR UPDATE` (membership changes), `FOR NO KEY UPDATE` (team tree and team membership changes, webhook create), `FOR KEY SHARE` (event create, webhook delete) |
| L2 | `events` row | `FOR UPDATE` (edit, publish, cancel) or `FOR SHARE` (everything else that depends on the event's status) |
| L2m | the caller's `memberships` row, right after L2 (or first when there is no L2) | `FOR SHARE`: re-checks the caller is still a member and re-reads their team access; their removal or a change to their teams waits for this write (D-059, D-064) |
| L2c | staff event writes only: the event team's path to the root (and the new team's path on a team change), after L2m | `FOR SHARE`, re-read until stable: no team on the path can be moved or deleted until the write commits (D-064) |
| L2t | team ops only: the *target* user's `memberships` row, after the caller's L2m | `FOR NO KEY UPDATE`: the target's "access lock" — waits for that user's in-flight event writes (D-064) |
| L3 | `ticket_types` rows, **sorted by id** | `FOR UPDATE` |
| L4 | `orders` rows, sorted by id | `FOR UPDATE` |
| L5 | `tickets` rows, sorted by id | `FOR UPDATE` (or the conditional `UPDATE` itself) |
| L6 | `waitlist_entries` (only while holding the type's L3 lock) | `FOR UPDATE` |
| — | outbox inserts (`webhook_events`, `webhook_deliveries`), ledger inserts, `idempotency_keys` insert | no lock taken; last statements before commit (`webhook_events` has no FK to `orgs` so its insert locks nothing at L1, D-060; the delivery FK only key-shares `webhooks` rows, which webhook delete never key-locks) |

`order_items` is immutable after insert, so an operation can read an order's ticket types *before* locking (to
know which L3 rows to take), then lock L3 → L4 and re-check the order's status.

**Rule: no L3 lock after any L4 lock.** Every L3 row an operation could need is computed up front and locked in one
sorted batch. Releasing an order touches *all* of that order's ticket types, so an operation that may expire or release
an order must include all of that order's types in its L3 batch.

**Inline expiry, two phases** (create order, waitlist join, CSV import; D-053):
1. *Discover, no locks*: per requested type, up to the requested quantity **plus the number of people already waiting on
   that type** (released units go to them first; D-070, D-077), find `pending` orders with `expires_at <= clock_timestamp()` that have an item in the
   requested types, and read **all** ticket types of those orders from `order_items`.
2. *Lock*: `SAVEPOINT`, then L3 on `requested ∪ discovered` types, sorted by id, in one statement. *Re-discover under
   L3* (D-079): waiting counts are exact now and late demand is seen. If a hold found now has a type outside the batch,
   `ROLLBACK TO SAVEPOINT` releases those L3 locks, the batch is widened and locked again (at most 4 rounds). Then L4 on
   the discovered orders, sorted by id.
3. *Re-check and expire*: for each locked order still `pending` and overdue, expire it, release its units on every
   one of its types and promote (L6), all under locks already held.
4. An order that became overdue after phase 1 and has a type outside the locked batch is **left for the sweeper**
   (≤ 1 s). Its units still count as held, so the worst case is a brief false `sold_out`, never an oversell and
   never an out-of-order lock.
5. Overdue is always decided by a separate `clock_timestamp()` comparison made after the last lock (L4) is held, never
   inside the locking `SELECT` (D-070). Cancel, the sweeper and pay do the same.

| Operation | Locks, in order |
|---|---|
| Create order | L0 key → L2 event share → L3 requested ∪ types of overdue orders → L4 overdue orders (inline expiry) → insert order |
| Pay | L2 event share → L3 **all** the order's types → L4 order → insert tickets, ledger, outbox |
| Buyer cancel / expiry sweep (per order) | L2 share → L3 **all** the order's types → L4 order → release + promote (L6) |
| Refund | L0 key → L2 share → L2m → L2c (staff) → L3 **all** the order's types → L4 order → L5 tickets → release + promote (L6) |
| Event cancel | L2 event **update** → L2m → L3 all its types → L4 all its orders → L5 all its tickets → delete L6 |
| Event create | L1 org `FOR KEY SHARE` (the lock its FK check needs, taken first) → L2m → L2c (staff, with `team_id`) → insert |
| Ticket type create / PATCH | L2 share (status check) → L2m → L2c (staff) → L3 the type (PATCH) |
| Event PATCH / publish | L2 update → L2m → L2c (staff; plus the new team's path on a team change) |
| Check-in | L2 share → L2m → L2c (staff) → L5 `UPDATE tickets ... WHERE code=$1 AND event_id=$2 AND status='valid'` |
| CSV import | L2 share → L2m → L2c (staff) → L3 named types ∪ types of overdue orders → L4 overdue orders (inline expiry) → insert comp tickets → `sold_count` up |
| Cover upload | L2 share → L2m → L2c (staff) → upsert `event_covers` (one row per event) |
| Waitlist join | L2 share → L3 type ∪ types of overdue orders → L4 overdue orders (inline expiry) → L6 |
| Waitlist leave | L2 share → L3 type → L6 |
| Member add / PATCH / DELETE | L1 org update (DELETE cascades to the user's `team_memberships`) |
| Team create / PATCH / DELETE | L1 org `FOR NO KEY UPDATE` → L2m → team row `UPDATE`/`DELETE` (waits for writes holding it at L2c; DELETE: FK check against `events` and child teams) |
| Team member add / remove | L1 org `FOR NO KEY UPDATE` → L2m (caller) → L2t (target) → insert/delete `team_memberships` |
| Event create / PATCH with `team_id` | as above; the FK check key-shares the team row last, so a racing team DELETE either sees the event (409) or wins (404) |
| Login | L0 email lock → count, verify, insert failure |

Interactions this order settles (each has a test in PLAN.md "Interaction tests"):
- **Pay vs event cancel**: both take L2, and cancel's is exclusive. If pay commits first, cancel sees a paid order and
  refunds it. If cancel commits first, pay sees `cancelled` → 409 `invalid_order_state`. Never a paid order on a
  cancelled event without a refund.
- **Order create vs event cancel**: create holds L2 share, so no order is created after
  cancel commits.
- **Pay vs expiry**: both lock L3 → L4. The loser re-reads the status. Pay also compares `expires_at` with
  `clock_timestamp()` after the lock (D-051), so a pay that waited past expiry fails even if it won the lock.
- **Refund vs check-in**: refund holds L5 on the tickets. Check-in's conditional `UPDATE` waits, then matches
  0 rows → re-read → `ticket_void`. If check-in commits first, refund sees `checked_in` → 409 `ticket_checked_in`.
- **Ticket-type PATCH quantity vs create order**: both lock L3 on the type, so the `quantity_below_sold` check and
  the stock check each see the other's committed counts.
- **Release + promotion vs waitlist join/leave**: all under L3 for the type (see API.md "Waitlist contract").
- **Inline expiry vs the sweeper / pay on a multi-type order**: all three lock the order's full type set at L3 before
  L4, so they queue on the same first lock. The loser re-reads the status and skips.
- **Two owners demoting each other**: both take L1, and the second sees one owner left → 409 `last_owner`.
- **Two team moves forming a cycle** (A under B, B under A): both take L1 `FOR NO KEY UPDATE`; the second sees the
  first's parent and gets 400 `team_cycle`. Same for depth checks and two leads removing a user from their last two
  teams (one 204, one 403).
- **Team move vs an event write that depends on the tree**: the write holds its event team's path `FOR SHARE`
  (L2c) from its access check to commit, and a move updates a row on that path, so the move waits. A move that commits
  first is seen when the write locks the path, and the write gets 404 if it lost coverage. Writes in other orgs
  touch none of these rows.
- **Team change vs that user's event write**: the write holds the user's membership `FOR SHARE` (L2m) from its access
  check to commit; the team change needs it `FOR NO KEY UPDATE` (L2t). Whichever is first finishes; a write that
  queued behind the change re-reads the user's teams and gets 404 if it no longer covers the event.
- **Same idempotency key twice**: L0 serialises them, and the second replays.

Safety net: a transaction failing with `40P01` (deadlock) or `40001` is retried up to 3 times with jitter. A deadlock
is still treated as a bug: the lock-order test suite asserts zero retries happened.

## Components

```mermaid
flowchart LR
  C[HTTP client] --> F[Fastify :8080 /api]
  F --> R[routes + zod schemas]
  R --> S[services: rules + withTransaction]
  S --> P[repos: parameterised SQL]
  P --> DB[(PostgreSQL 16)]
  W1[expiry sweeper, 1 s] --> S
  W2[webhook worker] --> DB
  W2 -->|signed POST, pinned IP| H[subscriber URL]
```

Request lifecycle: `onRequest` (request id, authenticate → 401) → `preHandler` (load org/event/order and check
visibility → 404, then role → 403) → handler validates the body with zod (→ 400) → service runs the transaction
(→ 409/402) → error handler maps everything to `{"error": {"code", "message"}}`. Body validation is deliberately
after the access checks because SPEC.md orders errors 401 → 404 → 403 → 400 → 409.

Background work runs in the API process: an expiry sweeper (`FOR UPDATE SKIP LOCKED`, every 1 s) and a webhook
worker (claims due deliveries with `FOR UPDATE SKIP LOCKED` and a lease, so a restart resumes where it stopped).
The rest of this document is filled in by `/docs`.
