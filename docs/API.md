# Gatehouse API

Contract derived from `SPEC.md`. Where SPEC.md is silent, the choice is logged in `docs/DECISIONS.md` (D-nnn).
If code and this file disagree, the code is wrong unless SPEC.md says otherwise.

## Conventions

| Topic | Rule | Source |
|---|---|---|
| Base URL | `http://localhost:8080`, every route under `/api` | SPEC:32 |
| Format | JSON in and out (`application/json`), except CSV export, cover upload/download and CSV import | SPEC:35 |
| Auth | `Authorization: Bearer <token>`; token valid 24 h; rejected after logout | SPEC:38, 146 |
| Money | integer cents | SPEC:36 |
| Timestamps | UTC ISO 8601 with `Z`, e.g. `2027-03-14T14:00:00.000Z` | SPEC:36 |
| IDs | random UUIDv4 strings, opaque. An ID that is not a well-formed UUID is treated as "does not exist" → 404 (D-008) | SPEC:37 |
| Unknown body fields | **rejected** on every JSON body, nested objects included. The 400 `validation_error` names the field except on pay, which names only the accepted field (D-050). | SPEC:350 |
| Unknown query params | ignored | D-050 |
| Body on a route that takes none | ignored (logout, publish, cancel, pay is not one of these) | D-050 |
| JSON body limit | 102,400 bytes → 413 `payload_too_large` (D-011) | SPEC:65 |
| Malformed URL | invalid percent-encoding in the path (e.g. `/api/%`) → 400 `validation_error` `"Malformed URL"`, in the standard envelope (D-055). Path parameters up to 2,048 characters reach the route guards, so authentication precedes ID validation on protected routes (D-008, D-055) | SPEC:350 |

### Error shape

Every non-2xx response, from every source (our handlers, zod, body parser, body limit, multipart limits, JWT
plugin, rate limiter, not-found handler, and 500s), has **exactly** this body, with no other keys (D-002):

```json
{"error": {"code": "sold_out", "message": "Human-readable detail"}}
```

Validation messages name the field in the text (e.g. `"items.0.quantity: must be at least 1"`). Error responses are
always `application/json`, also on CSV and image routes.

| Status | Codes |
|---|---|
| 400 | `validation_error`, `invalid_local_time`, `invalid_card`, `max_per_order_exceeded`, `unsupported_media_type`, `team_too_deep`, `team_cycle` (CR-1) |
| 401 | `unauthenticated` |
| 402 | `payment_declined` |
| 403 | `forbidden` |
| 404 | `not_found` |
| 409 | `email_taken`, `slug_taken`, `already_member`, `last_owner`, `no_ticket_types`, `event_cancelled`, `quantity_below_sold`, `sold_out`, `sales_closed`, `idempotency_conflict`, `invalid_order_state`, `already_refunded`, `ticket_checked_in`, `not_sold_out`, `already_on_waitlist`, `already_checked_in`, `ticket_void`, `team_not_empty` (CR-1; `already_member` is also used for teams) |
| 413 | `payload_too_large` |
| 429 | `rate_limited` |
| 500 | `internal_error` (generic message, never details) (D-002) |

Any 400 without a more specific code is `validation_error`. Malformed JSON, wrong `Content-Type` on a JSON route,
wrong types and missing fields are all `400 validation_error` (never 415, never 500) (D-010).

**Precedence** (SPEC:69): when several problems apply, return the first of **401 → 404 → 403 → 400 → 409**.
So auth, then resource existence/visibility, then role, then body validation, then state. Body validation runs
*after* the access checks (D-009). Among 409s, the order listed per endpoint below applies.

**Visibility** (SPEC:62, 67, 119): a non-member gets 404 for everything inside an org; cross-tenant is always 404.
A member lacking the role gets 403 `forbidden`.

**Team visibility** (CR-1 rule 8, see "Teams"): staff who belong to at least one team get 404 for any event they
don't *cover*, and for everything inside it, on every org route. Org-wide lists only contain what they cover.

**References in the body** (CR-1, D-062): when the JSON parses and a reference field (`team_id`,
`parent_team_id`, `user_id`) has the right type, its tenant-scoped existence (404) and the authorization that
depends on it (403) are checked **before** the other fields are validated (400). Malformed JSON, or a reference of
the wrong type (number, array, …), stays `400 validation_error`. 401 always comes first. The write re-checks all of
it under its locks.

### Pagination (SPEC:86)

Every paginated list: `?limit=` (default 50, max 100; above 100 is clamped to 100; below 1 or not an integer → 400) and
`?cursor=` (opaque, server-signed; anything the server didn't issue for this list, including a re-encoded copy
of a real cursor → 400, D-003).
Response: `{"items": [...], "next_cursor": "<string>" | null}`. Items are ordered **oldest first**
(`created_at ASC, id ASC`). `next_cursor` is null on the last page.

### Shared objects

Event objects always include nullable `team_id` and `cover_url`. Ticket type `remaining` subtracts sold tickets
and pending holds from `quantity`. Free orders start paid with `expires_at: null`. Complimentary tickets have
`order_id: null`. Ticket objects include `code` in buyer and holder views only (D-030).

#### User

```json
{
  "id": "00000000-0000-4000-8000-000000000001",
  "email": "Alice@example.com",
  "name": "Alice",
  "created_at": "2026-12-05T15:00:00.000Z"
}
```

#### Organization

```json
{
  "id": "00000000-0000-4000-8000-000000000002",
  "name": "Acme Events",
  "slug": "acme-events",
  "created_at": "2026-12-05T15:00:00.000Z"
}
```

#### Member

```json
{
  "user": {
    "id": "00000000-0000-4000-8000-000000000001",
    "email": "Alice@example.com",
    "name": "Alice",
    "created_at": "2026-12-05T15:00:00.000Z"
  },
  "role": "owner"
}
```

#### Event

```json
{
  "id": "00000000-0000-4000-8000-000000000003",
  "org_id": "00000000-0000-4000-8000-000000000002",
  "title": "Spring Gala",
  "description": "An evening of live music",
  "timezone": "America/Toronto",
  "starts_at_local": "2027-03-14T10:00",
  "ends_at_local": "2027-03-14T12:00",
  "starts_at": "2027-03-14T14:00:00.000Z",
  "ends_at": "2027-03-14T16:00:00.000Z",
  "status": "published",
  "team_id": null,
  "cover_url": null,
  "created_at": "2026-12-05T15:00:00.000Z",
  "updated_at": "2026-12-05T15:00:00.000Z"
}
```

#### Ticket type

```json
{
  "id": "00000000-0000-4000-8000-000000000004",
  "event_id": "00000000-0000-4000-8000-000000000003",
  "name": "General",
  "price_cents": 2500,
  "quantity": 100,
  "max_per_order": 10,
  "sales_start": null,
  "sales_end": null,
  "remaining": 98,
  "created_at": "2026-12-05T15:00:00.000Z"
}
```

#### Order

```json
{
  "id": "00000000-0000-4000-8000-000000000005",
  "user_id": "00000000-0000-4000-8000-000000000001",
  "event_id": "00000000-0000-4000-8000-000000000003",
  "items": [
    {
      "ticket_type_id": "00000000-0000-4000-8000-000000000004",
      "quantity": 2,
      "unit_price_cents": 2500
    }
  ],
  "total_cents": 5000,
  "status": "paid",
  "expires_at": "2026-12-05T15:10:00.000Z",
  "card_last4": "4242",
  "created_at": "2026-12-05T15:00:00.000Z",
  "paid_at": "2026-12-05T15:01:00.000Z"
}
```

#### Ticket with a buyer-visible code

```json
{
  "id": "00000000-0000-4000-8000-000000000006",
  "order_id": "00000000-0000-4000-8000-000000000005",
  "event_id": "00000000-0000-4000-8000-000000000003",
  "ticket_type_id": "00000000-0000-4000-8000-000000000004",
  "holder_email": "Alice@example.com",
  "holder_name": "Alice",
  "code": "Hy34S2ZZWcbU_gjwYaPlqmrZEaXICUJQTu9myNGECdA",
  "status": "valid",
  "checked_in_at": null,
  "created_at": "2026-12-05T15:01:00.000Z"
}
```

#### Refund

```json
{
  "id": "00000000-0000-4000-8000-000000000007",
  "order_id": "00000000-0000-4000-8000-000000000005",
  "ticket_ids": [
    "00000000-0000-4000-8000-000000000006"
  ],
  "amount_cents": 2500,
  "created_at": "2026-12-05T15:02:00.000Z"
}
```

#### Ledger entry

```json
{
  "id": "00000000-0000-4000-8000-000000000008",
  "org_id": "00000000-0000-4000-8000-000000000002",
  "order_id": "00000000-0000-4000-8000-000000000005",
  "type": "payment",
  "amount_cents": 5000,
  "created_at": "2026-12-05T15:01:00.000Z"
}
```

#### Team

```json
{
  "id": "00000000-0000-4000-8000-000000000009",
  "org_id": "00000000-0000-4000-8000-000000000002",
  "name": "Music",
  "parent_team_id": null,
  "created_at": "2026-12-05T15:00:00.000Z"
}
```

#### Team member

```json
{
  "user": {
    "id": "00000000-0000-4000-8000-000000000001",
    "email": "Alice@example.com",
    "name": "Alice",
    "created_at": "2026-12-05T15:00:00.000Z"
  },
  "role": "lead"
}
```

#### Webhook

```json
{
  "id": "00000000-0000-4000-8000-000000000010",
  "org_id": "00000000-0000-4000-8000-000000000002",
  "url": "https://hooks.example.com/x",
  "events": [
    "order.paid"
  ],
  "created_at": "2026-12-05T15:00:00.000Z"
}
```

#### Webhook delivery attempt

```json
{
  "id": "00000000-0000-4000-8000-000000000011",
  "webhook_id": "00000000-0000-4000-8000-000000000010",
  "event_id": "00000000-0000-4000-8000-000000000012",
  "event_type": "order.paid",
  "attempt": 1,
  "status_code": 200,
  "created_at": "2026-12-05T15:01:00.000Z"
}
```

---

## Health

### `GET /api/health` — no auth
`200 {"status":"ok"}` once migrations have run and the DB answers. Must be up within 60 s of `docker compose up` (SPEC:33).

---

## Auth and users (SPEC:125–151)

### `POST /api/auth/register` — no auth
| Field | Type | Rules |
|---|---|---|
| `email` | string | valid email, ≤ 254 chars; unique case-insensitively |
| `password` | string | 10–1,024 characters (inclusive) |
| `name` | string | 1–200 chars after trim |

Email and name are trimmed and stored with their original case (D-013). Both reject U+0000. Email must also fit
within 254 characters after lowercasing. Passwords reject unpaired UTF-16 surrogates (D-056).

- `201 {"user": {user}, "token": "<jwt>"}`
- `400 validation_error` · `409 email_taken` (any casing of an existing email)

### `POST /api/auth/login` — no auth
Body `email` (string, 1–254 chars after trim and lowercasing, without U+0000) and `password` (string, ≤ 1,024 chars).
An email that passes these checks can still fail authentication with 401.
- `200 {"user": {user}, "token": "<jwt>"}`
- `400 validation_error` (missing/wrong type)
- `401 unauthenticated` — same message (`"Invalid email or password"`) for unknown email and wrong password
- `429 rate_limited` — once **10** failed logins for that email (case-insensitive) occurred in the last 60 s, every
  further attempt for that email returns 429, even with the right password, until the oldest of those failures is
  60 s old. 429 responses are not themselves counted as failures (D-015). The 429 carries `Retry-After` (seconds
  until the lock lifts). Unknown emails are counted and locked the same way.
- Concurrency: only completed, failed password checks count. An attempt is admitted while failures + attempts still
  in flight for that email < 10; otherwise it waits for those to finish, then decides. With N parallel
  wrong-password attempts on a fresh email, exactly `min(N, 10)` get 401 and the rest 429. Overlapping correct
  logins all succeed and record nothing. A flood on one email doesn't slow other emails or routes (D-015).
- `429 rate_limited` "Server is busy, try again shortly" when the password-work queue is full (D-057), or when an
  attempt could not be decided within 5 s because attempts for the same email were still in flight (D-015). Such an
  attempt is not counted as a failure. Register can return the busy 429 too.

### `POST /api/auth/logout` — auth
`204`, no body. That token is rejected with 401 from now on. Other tokens of the same user stay valid (D-014).
- `401 unauthenticated`

### `GET /api/me` — auth
`200 {"user": {user}}` · `401 unauthenticated`

Every authenticated route returns 401 unless the token is an HS256 JWT signed by this server **and** its session
(`jti`) exists for that user, is not logged out and is less than 24 h old in database time (D-005).

---

## Orgs and members (SPEC:133–151)

### `POST /api/orgs` — auth
| Field | Type | Rules |
|---|---|---|
| `name` | string | 1–200 chars after trim |
| `slug` | string | `^[a-z0-9-]{3,40}$` (uppercase rejected, not lowercased — D-018); unique |

- `201 {"org": {org}}`; caller becomes `owner`
- `400 validation_error` · `401` · `409 slug_taken`

### `GET /api/orgs` — auth
`200` paginated; items are `{org}` fields plus `"role": "owner" | "staff"` of the caller. Only orgs the caller belongs to,
ordered by the org's `created_at` (oldest first).

```json
{
  "items": [{
    "id": "00000000-0000-4000-8000-000000000002",
    "name": "Acme Events",
    "slug": "acme-events",
    "created_at": "2026-12-05T15:00:00.000Z",
    "role": "owner"
  }],
  "next_cursor": null
}
```

### `GET /api/orgs/{orgId}` — member
`200 {"org": {org}}` · `401` · `404` (non-member or unknown)

### `GET /api/orgs/{orgId}/members` — member
`200` paginated list of `{user, role}`, ordered by membership creation. · `401` · `404`

### `POST /api/orgs/{orgId}/members` — owner
Body `email` (string, valid email, ≤ 254 chars, matched case-insensitively), `role` (`"owner"` | `"staff"`), both required.
- `201 {"user": {user}, "role": "staff"}` (the role that was sent)
- Order: `401` → `404` (non-member caller) → `404 not_found` (`email` is a valid email but no user has it,
  case-insensitive) → `403 forbidden` (staff caller) → `400 validation_error` → `409 already_member` (whatever the
  role). If `email` is missing, malformed or not a string it can't be looked up, so staff get `403` and owners `400`
  (D-083).

### `PATCH /api/orgs/{orgId}/members/{userId}` — owner
Body `role` (`"owner"` | `"staff"`).
- `200 {"user": {user}, "role": "owner"}`; setting the same role is a no-op 200
- `401` → `404` (caller not member, or target not a member) → `403` → `400` → `409 last_owner` (demoting the last
  owner, including two owners demoting each other concurrently — serialised by locking the org row `FOR UPDATE`, D-049)

### `DELETE /api/orgs/{orgId}/members/{userId}` — owner
- `204`; owners may remove themselves if another owner remains
- `401` → `404` (caller not member, or target not a member) → `403` → `409 last_owner`

When two owners demote each other at the same moment, one succeeds and the other gets `409 last_owner` (SPEC:150),
not 403, even though it has just been demoted by that other owner. A caller demoted in any other way while their
request waited (by themselves or a third owner) gets `403`; one *removed* while waiting gets `404` (SPEC:67), so two
owners removing each other at once give one `204` and one `404` (D-019).
The `409` applies when the server received the loser's request before the winner's demotion committed. That holds
even if the loser's own role check runs after the commit. A request received after the demotion committed gets
`403 forbidden`, even against the sole owner who demoted the caller. So does a request from the demoted owner that is
not a demotion or removal, such as `{"role":"owner"}`. A rejected request changes no membership (D-019).

---

## Teams (CR-1, Addendum A)

Teams split an org into a tree (a root team is level 1, at most **5** levels). Permissions inherit down the tree.
Decisions: D-062 (contract details), D-063 (concurrency), D-064 (re-checks under lock), D-065 (lead webhooks),
D-066 (access on orders and operations routes).

**Words.** A team's *subtree* is the team plus all its descendants. A user *covers* an event if the event has no
team, or its team is in the subtree of any team the user belongs to. A user *leads* an event if its team is in the
subtree of a team where they are `lead`. Nobody leads an event with no team.

**Access rules**
| Caller | Events they see and manage (event routes, orders, tickets, check-in, attendees, CSV, covers) | Extra |
|---|---|---|
| Owner | all, whatever teams they are in | everything, as before |
| Staff in **no** team | all, as before | none |
| Staff in ≥ 1 team (`member` or `lead`) | only events they cover; others are **404** on every route, and filtered out of every list | none |
| `lead` | as the row above | refunds, ledger and webhooks, **only for events they lead** |

Access never flows up or sideways: a member of `Toronto > Music` can't see `Toronto` or `Toronto > Sports` events.
Public routes, and buyers' access to their own orders and tickets, are not affected.

### `POST /api/orgs/{orgId}/teams` — owner, or lead (child teams only)
| Field | Type | Rules |
|---|---|---|
| `name` | string | required, 1–200 chars after trim |
| `parent_team_id` | string \| null | optional, default `null` (root). A team of this org → else 404 |

Root teams: owners only. Child teams: owners, or a `lead` of the parent or of any of its ancestors.
- `201 {"team": {team}}`
- `401` → `404` (org) → `404` (`parent_team_id` is a string but not a team of this org, a non-UUID included) →
  `403` (not an owner and doesn't lead the parent or an ancestor; or not an owner and `parent_team_id` is absent or
  null, i.e. a root team) → `400 validation_error`. A wrong-typed `parent_team_id` can't be looked up: `403` for
  staff who lead no team, `400` otherwise (D-083). → `400 team_too_deep` (would be level 6)

### `GET /api/orgs/{orgId}/teams` — member
`200` paginated list of `{team}` (all teams of the org, oldest first). · `401` · `404`

### `PATCH /api/orgs/{orgId}/teams/{teamId}` — owner
Body: `name` and/or `parent_team_id` (`null` makes it a root). Empty body → 200, unchanged (D-062).
- `200 {"team": {team}}`
- `401` → `404` (team unknown or other org) → `404` (`parent_team_id` is a string but not a team of this org, a
  non-UUID included) → `403` (not an owner) → `400 validation_error` →
  `400 team_cycle` (parent is the team itself or one of its descendants) → `400 team_too_deep` (any team of the
  moved subtree would end up below level 5)
- A `parent_team_id` that is absent, `null` or not a string can't be looked up: non-owners get `403`, owners `400`
  for a wrong type (D-083).

### `DELETE /api/orgs/{orgId}/teams/{teamId}` — owner
- `204`; the team's memberships are removed with it
- `401` → `404` → `403` → `409 team_not_empty` (it has child teams, or events in any status)

### `GET /api/orgs/{orgId}/teams/{teamId}/members` — member
`200` paginated list of `{"user": {user}, "role": "lead" | "member"}`, in the order they joined. · `401` · `404`

### `POST /api/orgs/{orgId}/teams/{teamId}/members` — owner, or lead of this team or an ancestor
Body `user_id` (string), `role` (`"lead"` | `"member"`), both required.
- `201 {"team_id": "uuid", "user": {user}, "role": "lead"}`
- `401` → `404` (team) → `404` (`user_id` is a string but isn't a member of the org: rule 1) → `403` (not owner,
  and doesn't lead this team or an ancestor) → `403` (lead only: the user is in **no** team yet, since only an owner adds a user to
  their first team; or the user is in no team of the lead's subtree) → `400 validation_error` (e.g. `role`) →
  `409 already_member` (already in this team, whatever the role). A missing or wrong-typed `user_id` can't be looked
  up: `403` for a caller who can't manage the team, `400` for one who can (D-083).
- A user can be in several teams, with one role in each. Owners can be in teams too.

### `DELETE /api/orgs/{orgId}/teams/{teamId}/members/{userId}` — owner, or lead of this team or an ancestor
- `204`
- `401` → `404` (team) → `404` (user not in this team) → `403` (not owner, and doesn't lead it) → `403` (lead only:
  this is the user's **last** team, including a lead removing themselves)
- A staff member who leaves their last team sees every event again (rule 3), which is why only an owner can remove
  someone from their last team. Removing a user from the org removes them from all its teams.

---

## Events and ticket types (SPEC:153–187)

### Time zone rules (SPEC:168–175)
- `timezone`: IANA name, validated with `Intl.DateTimeFormat` (unknown → `400 validation_error`). ≤ 64 chars.
  Offsets like `+05:00` are not zone names → 400. A name in other casing is stored canonically (`america/toronto` →
  `America/Toronto`); aliases are stored as sent (D-058).
- Any year is accepted as long as the UTC instant falls in years 0001–9999 (so every returned timestamp has a 4-digit
  year); otherwise 400 `validation_error` naming the field (D-058).
- `starts_at_local` / `ends_at_local`: `YYYY-MM-DDTHH:mm` or `YYYY-MM-DDTHH:mm:ss`, no offset/`Z` (offset → 400
  `validation_error`). Echoed back as `YYYY-MM-DDTHH:mm` when seconds are 0, else with seconds (D-021).
- Non-existent local time (DST gap) → `400 invalid_local_time`. Ambiguous (DST overlap) → earlier instant.
- `ends_at` must be strictly after `starts_at` → else `400 validation_error`.
- Precedence inside 400s: `validation_error` for shape/zone problems first, then `invalid_local_time`, then the
  ends-after-starts check (D-022).

### `POST /api/orgs/{orgId}/events` — owner, staff
| Field | Type | Rules |
|---|---|---|
| `title` | string | required, 1–200 chars after trim |
| `description` | string | optional, default `""`, ≤ 10,000 chars (D-020) |
| `timezone` | string | required, IANA |
| `starts_at_local` | string | required, local wall-clock |
| `ends_at_local` | string | required, local wall-clock |
| `team_id` | string \| null | optional (CR-1), default `null` = no team. A team of this org → else 404 |

- `201 {"event": {event}}` with `status: "draft"`, `cover_url: null`
- `401` → `404` → `404` (`team_id` unknown, other org, or not a UUID) → `403` (CR-1: staff in a team setting a team
  they wouldn't cover) → `400 validation_error | invalid_local_time`. Owners and staff in no team may set any
  team; staff in teams may set no team or a team they cover.

### `GET /api/orgs/{orgId}/events` — member
`200` paginated, all statuses. Staff in a team only get events they cover (CR-1). · `401` · `404`

### `GET /api/orgs/{orgId}/events/{eventId}` — member
`200 {"event": {event}, "ticket_types": [{ticket_type}, ...]}` any status; ticket types oldest first, not paginated.
· `401` · `404` (unknown, other org, caller not member, or (CR-1) an event the caller doesn't cover)

Every route below that takes `{eventId}` returns that same 404 for an event the caller doesn't cover, before any
other check (CR-1 rule 8).

### `PATCH /api/orgs/{orgId}/events/{eventId}` — owner, staff
Any subset of the create fields; only sent fields change. `null` is accepted for `team_id` only. Changing `timezone` alone
recomputes `starts_at`/`ends_at` from the stored local times; the merged result is validated as on create.
Empty body → 200, unchanged. Allowed on draft and published events.

`team_id` (CR-1): `null` = no team. Changing it needs the **owner** role, or **leading both** the current and the
new team (so a lead can't move an event to or from no team). Anyone else who can see the event → 403. Sending the
event's current `team_id` is not a change.
- `200 {"event": {event}}`
- `401` → `404` → `404` (`team_id` not a team of this org) → `403` (team change not allowed) →
  `400 validation_error | invalid_local_time` → `409 event_cancelled`

### `POST /api/orgs/{orgId}/events/{eventId}/publish` — owner, staff
- `200 {"event": {event}}`; already published → 200, nothing changes
- `401` → `404` → `409 event_cancelled` → `409 no_ticket_types`

### `POST /api/orgs/{orgId}/events/{eventId}/cancel` — owner
CR-1: still owner-only. Staff who can't see the event get 404, the rest 403.
- `200 {"event": {event}}` with `status: "cancelled"`. Works on drafts and on events that already started.
- In one transaction (D-037):
  - every non-void ticket (valid or checked_in, comps included) → `void`;
  - every order in `paid` or `partially_refunded` gets **one** refund covering its remaining non-void tickets, with one
    `refund` ledger entry and one `order.refunded` webhook, and becomes `refunded`. This includes free orders
    (total 0): their refund and ledger entry are **0 cents** (D-048);
  - `pending` orders (never paid, including ones whose card was declined) → `cancelled`, hold released, with no
    refund, no ledger entry and no `order.refunded`;
  - comps (no order) are only voided: no refund, no ledger entry;
  - the event's waitlists are cleared, and nobody is promoted.
  
  Then `event.cancelled` fires.
- `401` → `404` → `403 forbidden` (staff) → `409 event_cancelled` (already cancelled)

### `POST /api/orgs/{orgId}/events/{eventId}/ticket-types` — owner, staff
| Field | Type | Rules |
|---|---|---|
| `name` | string | required, 1–200 chars after trim; unique per event, case-insensitive (D-024) |
| `price_cents` | integer | required, 0–100,000,000 inclusive |
| `quantity` | integer | required, 1–1,000,000 inclusive |
| `max_per_order` | integer | optional, 1–1,000 inclusive, default **10** |
| `sales_start` | string \| null | optional, `YYYY-MM-DDTHH:mm:ss[.ffffff]` + `Z` or `±HH:mm`, at most 6 fraction digits (more → 400); stored UTC to the microsecond; returned as `.sssZ`, or `.ssssssZ` when sub-millisecond digits are set (D-058) |
| `sales_end` | string \| null | optional, as above; if both set, `sales_end` > `sales_start` (D-025) |

Sales are open when `(sales_start is null or now ≥ sales_start) and (sales_end is null or now < sales_end) and
now < event.starts_at` (D-026). This gates new orders (`POST .../orders`) only. It doesn't gate paying an existing
pending order or waitlist promotion (D-036). Creating ticket types is allowed on draft and published events.
- `201 {"ticket_type": {ticket_type}}`
- `401` → `404` → `400` → `409 event_cancelled`

### `PATCH /api/orgs/{orgId}/events/{eventId}/ticket-types/{ttId}` — owner, staff
A caller removed from the org while their write waits for the event lock gets 404 and nothing changes (D-059).
Any subset of create fields; only sent fields change. `sales_start`/`sales_end` accept `null` to clear the bound;
`null` for any other field → 400. The merged window must still have `sales_end` > `sales_start`. Renaming to another
type's name (any casing) → 400 (D-024). Empty body → 200, unchanged. Price changes affect new orders only.
- `200 {"ticket_type": {ticket_type}}`
- `401` → `404` → `400` → `409 event_cancelled` → `409 quantity_below_sold` (new quantity < sold + held; equal is OK)

### `GET /api/events` — no auth
`200` paginated list of **published** events (`{event}` objects). `?org=<slug>` filters to one org; unknown slug →
empty list (`{"items": [], "next_cursor": null}`), not 404.

### `GET /api/events/{eventId}` — no auth
`200 {"event": {event}, "ticket_types": [...]}` for published events. Draft, cancelled or unknown → `404`.

---

## Webhooks (SPEC:317–341)

Event types: `order.paid`, `order.refunded`, `ticket.checked_in`, `waitlist.promoted`, `event.cancelled`.

**Who (CR-1, D-065).** Owners manage every webhook of the org. A team `lead` (staff who is `lead` of at least one
team) manages only **their own**: they create, list, delete and read deliveries of webhooks they created, and get 404
for anyone else's. Other members get 403, including a lead who no longer leads any team. Their webhooks are kept
and receive nothing until they lead events again.
**What it receives.** An owner's webhook (and every webhook from before CR-1) receives every subscribed event of the
org. A lead's webhook receives a subscribed event only if, when it fires, the lead leads the event it concerns.
Events with no team never reach a lead's webhook.

### `POST /api/orgs/{orgId}/webhooks` — owner, lead
| Field | Type | Rules |
|---|---|---|
| `url` | string | ≤ 2,048 chars, scheme `http` or `https`, no userinfo; host must not resolve to a blocked address unless listed in `WEBHOOK_ALLOWED_HOSTS` |
| `events` | string[] | 1–5 items, each one of the five types; duplicates removed |

- `201 {"webhook": {webhook}, "secret": "<64 hex chars>"}` — the only time the secret is returned
- `401` → `404` → `403` → `400 validation_error` (bad scheme, blocked/unresolvable host, unknown event type, or
  the org already has 50 live webhooks)

Blocked addresses (registration **and** each delivery): loopback (`127.0.0.0/8`, `::1`), unspecified (`0.0.0.0/8`,
`::`), private (`10/8`, `172.16/12`, `192.168/16`, `fc00::/7`), link-local (`169.254/16`, `fe80::/10`, which
covers `169.254.169.254`), CGNAT `100.64/10`, multicast/reserved, IPv4-mapped IPv6 forms of all of these, and the
name `metadata.google.internal`. A host resolving to several addresses is blocked if **any** is blocked. Delivery
connects to the vetted IP (no second DNS lookup) to stop DNS rebinding. `WEBHOOK_ALLOWED_HOSTS` hostnames
(exact, case-insensitive) skip the check, and are accepted at registration without being resolved (the
receiver may not be up yet). A host that doesn't resolve otherwise is `400`. The stored `url` is returned as sent.

### `GET /api/orgs/{orgId}/webhooks` — owner, lead
`200` paginated list of `{webhook}` (no secrets): all of the org's for an owner, only their own for a lead.
· `401` → `404` → `403`

### `DELETE /api/orgs/{orgId}/webhooks/{webhookId}` — owner, lead (own only)
`204`; pending deliveries for it stop. · `401` → `404` (incl. another lead's or an owner's webhook, for a lead) → `403`

### `GET /api/orgs/{orgId}/webhooks/{webhookId}/deliveries` — owner, lead (own only)
`200` paginated list of attempts, oldest first (`status_code` null when there was no response). · `401` → `404` → `403`.
A deleted webhook, an unknown id and another org's webhook are all `404`.

### Delivery
- `POST <url>`, body `{"id": "<uuid, same on every retry>", "type": "order.paid", "created_at": "...", "data": {...}}`.
- Headers: `Content-Type: application/json`, `X-Gatehouse-Timestamp: <unix seconds of this attempt>`,
  `X-Gatehouse-Signature: sha256=<hex HMAC-SHA256(secret, timestamp + "." + raw_body)>`.
- `data` per type (D-033): `order.paid` → `{order}`; `order.refunded` → `{order, refund}`;
  `ticket.checked_in` → `{ticket}`; `waitlist.promoted` → `{order}`; `event.cancelled` → `{event}`.
  Ticket objects in webhooks never contain `code` (`emit` also drops any `code` key from `data` as a backstop).
- Success = 2xx within 5 s of the attempt starting (DNS included). Non-2xx, any 3xx (never followed), timeout or connection error = failure.
  Max 5 attempts; after failed attempt *n* wait `WEBHOOK_RETRY_BASE_SECONDS × 2^(n−1)` s (2, 4, 8, 16 s by default).
- Exactly one logical delivery per triggering action per webhook subscribed at that moment: events are written
  to an outbox in the same transaction as the action, and delivered by a background worker (survives restarts).
  If the app dies after the receiver answered but before the attempt was recorded, that attempt is sent again with
  the same `id`: receivers should de-duplicate on `id` (D-060).
- An attempt blocked by the delivery-time address check is a failed attempt with `status_code: null` and is retried
  on the normal schedule (the host may resolve publicly again). After `DELETE`, no further attempts are made
  (an attempt already in flight at that moment still completes once and is not listed).
- A receiver status outside 100–599 counts as no response (`status_code: null`).
- One 5 s deadline covers the whole attempt: the delivery-time DNS check, connecting and the response headers.
- If the app dies after sending but before saving the outcome, that attempt still appears in the deliveries list
  with `status_code: null`, and the retry follows the normal schedule with the same `id` (D-061). A worker that dies
  before sending uses up no attempt.

---

## Orders and payments (SPEC:189–239)

### `POST /api/events/{eventId}/orders` — auth
Header `Idempotency-Key`: required, 1–255 chars, printable ASCII (0x20–0x7E) → else `400 validation_error`.

| Field | Type | Rules |
|---|---|---|
| `items` | array | ≥ 1 line; any number of lines and ticket types within the 100 KB body limit (D-028, D-071) |
| `items[].ticket_type_id` | string | ≤ 100 chars. Must identify a ticket type of this event, otherwise `400 validation_error` |
| `items[].quantity` | integer | 1–1,000,000 per line (D-069); the summed total per type is checked against `max_per_order` |

Lines for the same ticket type are summed. Everything below runs in one transaction that first takes a
transaction advisory lock on `(user, "create_order", key)` when the key is well-formed, so requests with the same key
are handled one at a time (D-031).

Check order:
1. `401 unauthenticated`
2. **Stored key found** for (user, key) → replay path, which checks only request-intrinsic things:
   `400 validation_error` (key or body shape) → hash differs → `409 idempotency_conflict` → otherwise return the
   **stored** status and body unchanged. Nothing else is evaluated: event status, ticket-type existence,
   `max_per_order`, sales window and stock may all have changed since, and the replay still succeeds.
3. No stored key → normal path:
   1. `404 not_found` — event unknown, draft or cancelled
   2. `400 validation_error` — body shape, Idempotency-Key, ticket type not in event
   3. `400 max_per_order_exceeded` — summed quantity for a type > its `max_per_order`. Steps 3–4 are checked first
      without locks, so an invalid request takes no ticket-type lock and expires nothing, then again under the
      locks (D-071)
   4. `409 sales_closed` — any line outside its sales window, or event already started
   5. `409 sold_out` — any line can't be filled; nothing is held
   6. success: order and key row (with the response) are committed together

"Same body" here means the same event id and the same `{ticket_type_id → total quantity}` map, so one 51-unit line
and 51 one-unit lines for that type are the same request, and 52 one-unit lines are a different one (409). A
replayed request whose hash matches is never re-validated against current rules (D-031).

Success `201 {"order": {order}, "tickets": []}` with `status: "pending"` and `expires_at = now + ORDER_HOLD_SECONDS`.
If `total_cents` is 0: `201` with `status: "paid"`, tickets issued (`tickets` filled, with codes), no ledger
entry, `order.paid` fires (D-029).

Idempotency details: keys are scoped per user and per endpoint and kept 48 h (purged by the sweeper, D-069). Line order and splitting are
ignored. Only 2xx responses are stored, so a failed request doesn't use up its key. Concurrent requests with the same
key produce exactly one order: the advisory lock serialises them, so the second one sees the stored key and replays.
Without the lock it could hit `sold_out` because the first took the stock.

### `POST /api/orders/{orderId}/pay` — order's buyer
Body `{"card_number": "4242424242424242"}`. The API stores and returns only the last four digits on successful
payment. It never stores or logs the full card number.

1. `401 unauthenticated`
2. `404 not_found` — unknown order, or caller is neither buyer nor owner/staff who can see the order's event (CR-1)
3. `403 forbidden` — caller is owner/staff of the org but not the buyer
4. `400 invalid_card` — anything other than `"4242424242424242"` or `"4000000000000002"` (missing, non-string included)
   · `400 validation_error` for unknown fields when the card is valid, or for malformed JSON or an unsupported content
   type. For unknown fields the message names only the accepted field (D-050).
5. `409 invalid_order_state` — not `pending`, or the hold is overdue. The database clock is checked after
   locking the order (D-070). The approved payment update checks expiry again using the timestamp it writes to
   `paid_at`. Either check can reject a hold whose order still shows `pending`.
6. `402 payment_declined` — card `4000000000000002`; order stays `pending`, nothing written

Success `200 {"order": {order}, "tickets": [...]}` sets `status: "paid"`, `paid_at` and `card_last4: "4242"`.
In the same transaction, held inventory becomes sold inventory, one ticket with a code is issued per unit
using the buyer's email and name, one `payment` ledger entry records `total_cents`, and `order.paid` is
recorded for the order's event when there are subscribers. For concurrent payments using the approval card on a
payable order, one succeeds and the others get `409 invalid_order_state`.

### `POST /api/orders/{orderId}/cancel` — order's buyer
- `200 {"order": {order}}` status `cancelled`; inventory released immediately (waitlist first)
- `401` → `404` → `403` (org member, not buyer) → `409 invalid_order_state` (not pending, or past `expires_at`)
- The `UPDATE` that sets `cancelled` also checks `status = 'pending' AND expires_at > clock_timestamp()`. If the hold
  runs out after the locked read, that statement changes no row and the request gets `409 invalid_order_state`. The order
  stays `pending` with its hold, and nobody on the waitlist is promoted; expiry releases the hold later.

### `GET /api/orders/{orderId}` — buyer, or owner/staff of the event's org
`200 {"order": {order}, "tickets": [...]}` · `401` · `404`. Codes included only if the caller is the buyer.
CR-1: staff in a team who don't cover the order's event get 404 unless they are the buyer. The same holds for pay
and cancel: such staff are "anyone else" (404), not org staff (403) (D-066).

### `GET /api/me/orders` — auth
`200` paginated list of the caller's orders (`{order}` objects), all statuses.

### `GET /api/me/tickets` — auth
`200 {"items": [{ticket}, ...], "next_cursor": "<string>" | null}`. Each item is a ticket object with `code`.
Matches the caller's email to `holder_email` case-insensitively. Includes all ticket statuses and is unaffected
by team memberships (CR-1 rule 9). Uses the standard `limit` and `cursor` query parameters and
`created_at ASC, id ASC` order. An empty result has `items: []` and `next_cursor: null`.
Errors are `401 unauthenticated` and `400 validation_error` for invalid pagination.

### `GET /api/orgs/{orgId}/orders` — owner, staff
`200` paginated list of `{order}` for all of the org's events, all statuses. · `401` · `404`
CR-1: staff in a team only get orders of events they cover.

### Expiry
A background sweeper (every 1 s) marks `pending` orders with `expires_at ≤ now` as `expired` and releases their
inventory (waitlist first). Order creation, waitlist join and CSV import also expire overdue orders touching their ticket types first, in two
phases that keep the lock order (D-053), so a stale hold almost never causes a false `sold_out`. Pay and cancel compare `expires_at` with `clock_timestamp()` **after** taking
the order lock, not with the transaction-start `now()`, so a request that waited on a lock past `expires_at` gets 409
(D-051). An order is never both paid and expired: pay and the sweeper lock the same rows in the same order (see
ARCHITECTURE "Lock order").

---

## Refunds, ledger and waitlist (SPEC:241–274)

### `POST /api/orgs/{orgId}/orders/{orderId}/refunds` — owner, or lead of the order's event (CR-1)
CR-1: staff in a team who don't cover the order's event → 404. Staff who can see it but don't lead it → 403.
Header `Idempotency-Key` (same rules as orders). Body `ticket_ids`: at least 1 string (each ≤ 100 chars, without U+0000), duplicates
removed, no count cap: the 100 KB body limit allows about 2,500 ids (D-075).
Same per-key advisory lock as orders, with scope `refund` (D-031).
1. `401` → `404` (non-member, or order not for this org's events) → `403` (staff without lead access to the event). Access checks always apply,
   on replays too (authorisation can change; a demoted owner can't replay a refund). They run once without locks and
   again after the key lock, before any stored response is returned, under the event and membership locks (D-076):
   a request that queued on its key while the caller lost access gets 404 (event no longer visible) or 403.
2. **Stored key found** → `400` (key or body shape) → `409 idempotency_conflict` if the hash differs → otherwise
   the stored `201` body. Order state and ticket states are **not** re-checked: a replay after the order became
   `refunded` still returns the original 201.
3. No stored key → `400 validation_error` (any ticket id not a ticket of this order) → `409 invalid_order_state`
   (order not `paid` / `partially_refunded`) → `409 already_refunded` (a ticket already void) →
   `409 ticket_checked_in` (a ticket checked in). Nothing is refunded if any check fails.
- Success `201 {"refund": {refund}, "order": {order}}` (`refund.ticket_ids` lower-cased, deduplicated, sorted, D-073): amount = sum of those tickets' prices (can be **0** for
  free tickets, D-048); tickets → `void`; inventory released (waitlist first, D-036); order → `refunded` if all its
  tickets are void else `partially_refunded`; exactly one `refund` ledger entry (0-cent entries included);
  `order.refunded` fires.
- Free orders (total 0, status `paid`) can be refunded like any paid order: refund and ledger entry of 0 cents.

### `GET /api/orgs/{orgId}/ledger` — owner, or lead (CR-1)
CR-1: for a lead, `items` hold only entries whose order's event they lead, and `summary` sums exactly those entries.
Other staff → 403.
`200 {"items": [{ledger entry}], "next_cursor": ..., "summary": {"gross_cents": n, "refunded_cents": n, "net_cents": n}}`.
`summary` covers the caller’s full visible scope on every page. Items and summary are read in one `REPEATABLE READ`
snapshot so they agree with each other. 0-cent refund entries appear in `items` and add 0 to the summary.
· `401` → `404` → `403` → `400 validation_error` (invalid pagination)

### `POST /api/events/{eventId}/ticket-types/{ttId}/waitlist` — auth
1. `401` → `404` (event not published/unknown, or ticket type not in event)
2. `409 sales_closed` (event started) → `409 not_sold_out` (`remaining > 0`) → `409 already_on_waitlist`
- `201 {"position": 1}`

### `DELETE /api/events/{eventId}/ticket-types/{ttId}/waitlist` — auth
`204` · `401` · `404` (event/type not found, or caller not on the list)

### `GET /api/events/{eventId}/ticket-types/{ttId}/waitlist/me` — auth
`200 {"position": n}` · `401` · `404` (not on the list)

### Waitlist contract (D-036)

**Ordering**
- One list per ticket type. Each entry gets a strictly increasing `seq` (identity column) when it is inserted. The
  insert happens while the ticket type row is locked, so `seq` order = the order joins were committed. Ties are impossible.
- `position` = 1 + number of entries on the same ticket type with a smaller `seq`. It is computed when read, never
  stored, so leaving or promotion moves everyone behind up by one with no renumbering writes.
- The `position` returned by join is the position at commit. 50 parallel joins on one ticket type return exactly
  the positions 1..50, each once.
- A user is on a given list at most once (`UNIQUE (ticket_type_id, user_id)`). Holding tickets or pending orders
  for that type doesn't stop them joining. Leaving and re-joining puts them at the back.

**What counts as a release** (each released unit is handled once, inside the transaction that releases it)
| Trigger | Released units | Promotes? |
|---|---|---|
| Buyer cancels a pending order (incl. a promoted one) | its quantity per ticket type | yes |
| Pending order expires (sweeper or inline sweep) | its quantity per ticket type | yes |
| Refund voids tickets | 1 per voided ticket | yes |
| Event cancelled | everything | **no**: lists are cleared |
| Ticket type `quantity` raised, comp import, order creation failure | n/a | no (not a release) |

**Promotion algorithm.** For ticket type T with *k* released units, in the releasing transaction, which already holds
T's row lock:
1. Promotion is **unconditional** while anyone is waiting (SPEC:272–274). It doesn't depend on the event start,
   `sales_start` or `sales_end`. The event is always `published` here: drafts can't have a waitlist (join needs
   published) and event cancel clears the lists in a transaction that excludes every release (L2). Joining after the
   start is refused (409 `sales_closed`, SPEC:270), so after the start a list can only shrink.
2. Take the first `min(k, list length)` entries by `seq` (`ORDER BY seq LIMIT k FOR UPDATE`). For each, in `seq` order:
   delete the entry; create an order for that user with one line `{T, quantity 1, unit_price_cents = T's current
   price}`, no idempotency key; `held_count += 1` (or `sold_count += 1` and a ticket issued when the price is 0, with
   status `paid`, `expires_at: null`, no ledger entry); emit `waitlist.promoted` `{order}` (plus `order.paid` when free).
3. Units left over (k − promoted) go back to stock, so `remaining` only rises once the list is empty.
- A promoted order is an ordinary order: the user pays or cancels it with the normal endpoints, and it expires after
  `ORDER_HOLD_SECONDS`, which releases the unit again and promotes the next person. Paying it is allowed after the
  event start: pay checks only status and `expires_at` (SPEC:226, 232), not the sales window.
- Timing: cancel and refund promote synchronously, so the promoted order exists when the response returns. Expiry
  promotes within 2 s of `expires_at` (sweeper interval 1 s), and also immediately when an order or waitlist request
  touches that ticket type, even if that request is then rejected (e.g. `sold_out`): the expiry and promotion are
  committed on their own (D-072).

**Join / leave / me vs. promotion:** join, leave and promotion all take T's row lock, so a user who leaves at the same
moment as a promotion is either promoted (and not on the list) or gone (and the next person is promoted). Never both.

---

## Check-in, attendees, CSV, covers (SPEC:276–315)

Org routes in this section return 404 to team staff who do not cover the event (CR-1 rule 8).
Both multipart routes allow at most one file and 10 ignored text fields of up to 1,024 bytes each.
More than 11 parts or an oversized field returns `413 payload_too_large`. A missing boundary returns
`400 validation_error`. An upload still in progress after 30 seconds has its connection closed (D-082).

### `POST /api/orgs/{orgId}/events/{eventId}/check-in` — owner, staff
Body `code` (string, 1–200 chars, without U+0000).
- `200 {"ticket": {ticket}}` with `status: "checked_in"`, `checked_in_at` set; `ticket.checked_in` fires
- `401` → `404` (org/event, team visibility) → `400` (body) → `404` (unknown code, or code for another event) →
  `409 ticket_void` → `409 already_checked_in` (D-074). Response tickets and the webhook carry no `code`. Concurrent scans of one code: exactly one 200.

### `GET /api/orgs/{orgId}/events/{eventId}/attendees` — owner, staff
`200` paginated list of tickets (all statuses, no `code`). `?q=` (≤ 200 chars): case-insensitive substring of
`holder_name` or `holder_email`. The query rejects U+0000 and treats `%`, `_` and `\` literally.
· `401` · `404` · `400 validation_error` (invalid search or pagination).

### `POST /api/orgs/{orgId}/events/{eventId}/attendees/import` — owner, staff
`multipart/form-data`, field `file`: UTF-8 CSV (BOM allowed), header row `email,name,ticket_type` (any column
order, case-insensitive headers), RFC 4180 quoting.
Header cells are trimmed and case-insensitive; extra columns are ignored; `email`, `name` or `ticket_type` missing or
present twice → 400. Blank lines are skipped and not counted. A quoted field may span lines; that record is one row.
A record with text after a closing quote is reported as `malformed row` when its end is still certain (no `"` in
the rest of that line) and the rows around it import; when it isn't, the whole file is 400 (D-080).
- `200 {"imported": 3, "errors": [{"row": 2, "reason": "invalid email"}]}`; `row` counts non-blank data rows from 1;
  `errors` is sorted by row. A file with only a header → `200 {"imported": 0, "errors": []}`.
- Each valid row → one complimentary ticket (price 0, `order_id: null`, no ledger entry, no webhook) for that holder,
  in status `valid` with its own `code`. Email and name are trimmed; the email's case is kept. Ticket type names
  match trimmed and case-insensitively. Comps ignore sales windows; draft events accept imports.
- Row `reason`s, first failing wins: `malformed row` · `wrong number of columns` · `invalid characters` (NUL in a field) ·
  `invalid email` · `name is required` · `name too long` (> 200) · `unknown ticket type`. Invalid rows are skipped.
- `401` → `404` (checked before the body is read) → `413 payload_too_large` (file > 1,048,576 bytes) →
  `413` (a second file part, > 10 text fields, > 11 parts) / `400 validation_error` (not multipart, no `file` part,
  a body that ends before its closing boundary, invalid UTF-8, empty file, unterminated quote or a record whose end
  is ambiguous, header) → `413 payload_too_large` (> 1,000 data rows) → `409 event_cancelled` → `409 sold_out` (valid rows need more than
  `remaining` of any type: nothing created; overdue holds freed by inline expiry still go to waiters first) (D-080)

### `GET /api/orgs/{orgId}/events/{eventId}/attendees.csv` — owner, staff
`200`, `Content-Type: text/csv; charset=utf-8`, header `ticket_id,email,name,ticket_type,status,checked_in_at`,
every ticket of the event in every status, oldest first. Every cell is double-quoted (`"` doubled), records end in
CRLF. A cell is prefixed with `'` when it starts with a control or invisible format character (TAB, CR, LF, zero-width,
BOM, bidi marks), or when its first character after the whole leading run of whitespace, controls and invisible
characters is `=` `+` `-` `@` or a full-width/small form of
them (`＝` `＋` `－` `＠` `﹦` `﹢` `﹣` `﹫`) (D-038, D-078). · `401` · `404`

### `PUT /api/orgs/{orgId}/events/{eventId}/cover` — owner, staff
`multipart/form-data`, field `file`. Type taken from the bytes only (PNG `89 50 4E 47 0D 0A 1A 0A`, JPEG `FF D8 FF`),
and the file must be a complete, well-formed PNG or JPEG: chunk/segment structure, PNG CRCs, IHDR/SOF fields, and
IEND/EOI at the very end are checked (pixels aren't decoded) (D-081).
Filename and the part's Content-Type are ignored. Draft events accept a cover.
- `200 {"cover_url": "/api/events/<eventId>/cover"}`; replaces any previous cover. Every event object then has this
  `cover_url` (null until a cover is uploaded).
- `401` → `404` (checked before the body is read) → `413 payload_too_large` (> 5,242,880 bytes) →
  `413` (a second file part, > 10 text fields, > 11 parts) / `400 validation_error` (not multipart, no `file` part,
  a body that ends before its closing boundary) → `400 unsupported_media_type` (not a complete PNG/JPEG: empty,
  signature-only, truncated, trailing bytes; the previous cover is kept) →
  `409 event_cancelled` (D-039, D-081)

### `GET /api/events/{eventId}/cover` — no auth
`200` image bytes with `Content-Type: image/png` or `image/jpeg`, `X-Content-Type-Options: nosniff`,
`Cross-Origin-Resource-Policy: cross-origin` (D-082).
`404 not_found` if the event isn't published (draft or cancelled), has no cover, or the id is unknown or malformed.
