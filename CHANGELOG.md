# Changelog

All notable changes are recorded here. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/).

## [Unreleased]

### Initial release

- Docker Compose starts the HTTP API and PostgreSQL. The API runs migrations before listening and exposes `GET /api/health`.
- Authentication includes registration, login, revocable sessions, and per-email failed-login limits. Organizations support owner and staff roles.
- Organizers can create, publish, and cancel events, manage ticket types, and serve covers on published events. Event authoring uses local wall-clock times and IANA time zones.
- Buyers can reserve tickets, pay with mock cards, cancel pending orders, and retrieve their tickets. Hold expiry, cancellation and refunds release stock to waitlisted buyers first.
- Staff can check in tickets, search attendees, export formula-safe CSV, and import complimentary tickets. CSV imports and PNG/JPEG cover uploads validate the complete multipart body before writing.
- Refunds void tickets and create ledger entries, including zero-cent refunds. The ledger shows gross, refunded and net totals. Event cancellation clears waitlists and refunds remaining paid tickets in one transaction.
- Webhooks use a transactional outbox with signed payloads, retries, and attempt history.

### CR-1 Teams (Addendum A)

- Added team and team-membership routes under `/api/orgs/{orgId}/teams` for trees up to five levels deep, with `lead` and `member` roles. Added `team_too_deep`, `team_cycle`, and `team_not_empty` errors.
- Added nullable `team_id` to events. Staff assigned to teams see covered events and their associated orders, check-in, attendee, CSV, and cover operations. Team leads can refund orders and view ledger entries for events they lead, and manage their own event-scoped webhooks.
- Migration `010_teams.sql` adds the team tables, `events.team_id`, and `webhooks.lead_user_id`. Existing events remain unassigned, existing webhooks keep organization-wide delivery, and requests that omit `team_id` continue to work.

### Benchmark

- `make load` now runs the reproducible SPEC:347 benchmark on an isolated stack seeded with 100 events, 10,000 tickets and 5,000 ledger entries. It measures the seven listed routes at 50 concurrent clients, applies a p95 threshold below 500 ms to each route, and then checks the inventory and ledger invariants. The generic `load/smoke.js` template has been removed.

### Fixed before release

- Webhook worker: delivery attempts are dispatched concurrently (up to 100 in flight per instance) instead of one batch at a time, so a receiver that hangs for the 5 s timeout no longer delays other webhooks' deliveries and retries. Found by `make redteam`: a 1 s retry arrived after 5.2 s (D-060).

- Payment checks the database clock again when converting a pending hold to a paid order.
- Org member PATCH and DELETE: when two owners demote each other and both requests arrive before either commits, the loser always gets 409 `last_owner`, even if its role check runs after the winner's commit; before, about 1 race in 30 returned 403. A request that arrives after the caller's demotion committed returns 403 `forbidden`, even against the sole owner who demoted them. Migration `016_membership_role_changed_xact.sql` adds `memberships.role_changed_xact` (D-019).
- Ledger amounts and summary totals stay exact JSON integers above `Number.MAX_SAFE_INTEGER`; such totals used to return 500 (D-084).
- Org invitations, team creation, team PATCH and team invitations look up a readable `email`, `parent_team_id` or `user_id` before checking the caller's role: an unknown reference is 404, ahead of 403 and of unrelated 400s (D-083).
- Buyer cancellation checks the pending status and hold deadline in the same statement that cancels the order. A hold that runs out during the request now returns 409 `invalid_order_state` and keeps the order pending, without releasing stock or promoting anyone from the waitlist.
- Refund replays re-check authorization after taking the idempotency-key lock. Refund list size follows the JSON body limit.
- Inline expiry refreshes waitlist demand while holding the inventory locks. Expiry and promotions persist even when the initiating purchase or join is rejected.
- CSV export guards formulas behind whitespace, control and invisible characters, including full-width and small formula markers.
