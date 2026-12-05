# Changelog

All notable changes to this project. Format: [Keep a Changelog](https://keepachangelog.com/en/1.1.0/).
Change requests are numbered as in `docs/CHANGE-REQUESTS.md`.

## [Unreleased]

### Added
- Refunds: `POST /api/orgs/{orgId}/orders/{orderId}/refunds` (owner, or lead of the order's event; `Idempotency-Key`
  required) voids the chosen tickets, writes one `refund` ledger entry (0 cents for free tickets), sets the order
  `partially_refunded` or `refunded`, offers the released units to the waitlist first and fires `order.refunded`.
- Ledger: `GET /api/orgs/{orgId}/ledger` (owner; leads see only their events) with an org-wide `summary`
  (`gross_cents`, `refunded_cents`, `net_cents`) on every page.
- Waitlist: `POST`/`DELETE /api/events/{eventId}/ticket-types/{ttId}/waitlist` and `GET .../waitlist/me`. Units
  released by buyer cancel, expiry or refund go to the first person waiting as a pending 1-ticket order (paid at once
  when free); `waitlist.promoted` fires.
- Event cancel: `POST /api/orgs/{orgId}/events/{eventId}/cancel` (owner) voids every ticket, refunds paid orders,
  cancels pending ones, clears waitlists and fires `event.cancelled`.
- Check-in and attendees: `POST /api/orgs/{orgId}/events/{eventId}/check-in` (fires `ticket.checked_in`),
  `GET .../attendees` (paginated, `?q=` search) and `GET .../attendees.csv` (formula-safe CSV).
- CSV import: `POST /api/orgs/{orgId}/events/{eventId}/attendees/import` (owner, staff; `multipart/form-data`)
  creates complimentary tickets (no order, no ledger entry) from an `email,name,ticket_type` CSV and reports invalid
  rows; all-or-nothing `409 sold_out` when the valid rows don't fit (D-080).
- Covers: `PUT /api/orgs/{orgId}/events/{eventId}/cover` (PNG/JPEG sniffed from bytes, ≤ 5 MB) and public
  `GET /api/events/{eventId}/cover` for published events; event objects now carry `cover_url` (D-081).
- Additive migration `015_covers.sql` (event_covers). New dependency `@fastify/busboy` (multipart parsing for the two
  upload routes only). Uploads are validated whole before anything is written and must arrive within 30 s (D-082);
  covers must be complete PNG/JPEG files (D-081); CSV records with bad quoting but a certain end are reported as
  `malformed row` instead of failing the file (D-080).
- Additive migrations `013_refunds.sql` (refunds, refund_tickets) and `014_waitlist.sql` (waitlist_entries).

### Changed
- Refund `ticket_ids` has no 1,000-item cap any more; the 100 KB body limit bounds it (D-075).
- Refund replays are re-authorised after the idempotency-key lock, before the stored response is returned (D-076).
- Inline expiry also covers the people already waiting, so a join gets `not_sold_out` and a buyer gets the unit when
  overdue holds free more units than the waitlist needs (D-077).
- Attendee CSV export also guards formulas behind any leading run of whitespace, control and invisible characters,
  and in full-width or small Unicode forms (D-078).
- Inline expiry re-checks waitlist demand after taking the ticket-type locks, so joins that land while a request
  waits for the lock can't cause a false `sold_out` or let a join in while an expired unit is free (D-079).
- An order or waitlist request that is rejected after expiring overdue holds on its ticket types now keeps that
  expiry and the waitlist promotions it caused (D-072). Previously they were rolled back until the next sweep.
- Buyers can pay held orders with the supported mock cards. Successful payments convert the hold to sold inventory,
  issue tickets, record one ledger entry, and enqueue `order.paid` in a single transaction. Orders store only the last
  four digits. `GET /api/me/tickets` lists tickets held by the caller, with codes.
- Additive migration `012_ledger_entries.sql` creates the append-only ledger and enforces one payment per order.

### Fixed
- Payment rejects a hold that expires between the locked-state check and the paid update. The update uses one
  database timestamp for the expiry predicate and `paid_at`.

### Added: CR-1 Teams (Addendum A)
- Nested teams per org (up to 5 levels): `POST/GET /api/orgs/{orgId}/teams`, `PATCH/DELETE
  /api/orgs/{orgId}/teams/{teamId}`, `GET/POST /api/orgs/{orgId}/teams/{teamId}/members`, `DELETE
  /api/orgs/{orgId}/teams/{teamId}/members/{userId}`. Team roles `lead` and `member`.
- New error codes: `400 team_too_deep`, `400 team_cycle`, `409 team_not_empty`. `409 already_member` is also used
  for teams.
- Events have an optional `team_id`, settable on create and PATCH, and returned on every event object (public
  routes too).
- Team leads can create, list and delete their own webhooks. A lead's webhook receives only events the lead leads
  when the event fires.

### Changed: CR-1
- Staff who belong to at least one team only see and manage events they cover: other events are 404 on the event
  routes (detail, PATCH, publish, ticket types) and are left out of `GET /api/orgs/{orgId}/events`. Owners, and
  staff in no team, are unaffected.
- Webhook routes accept team leads as well as owners (each lead sees only their own webhooks).
- Internal: `emit()` takes the id of the event the action concerns.

### Migration
- `010_teams.sql` (additive): tables `teams` and `team_memberships`; nullable columns `events.team_id` and
  `webhooks.lead_user_id`, with foreign keys and indexes. No backfill: existing events have no team (visible as
  before), and existing webhooks are org-wide (they receive everything as before).

### Backward compatibility
- Requests without `team_id` behave as before. Event JSON gains one key (`team_id`). Nothing changes for orgs
  without teams.
- Scheduled, not built yet: the same team rules on orders, refunds, ledger, check-in, attendees, CSV and covers.
  They land with those slices (docs/PLAN.md "CR integration").
