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

### Fixed before release

- Payment checks the database clock again when converting a pending hold to a paid order.
- Refund replays re-check authorization after taking the idempotency-key lock. Refund list size follows the JSON body limit.
- Inline expiry refreshes waitlist demand while holding the inventory locks. Expiry and promotions persist even when the initiating purchase or join is rejected.
- CSV export guards formulas behind whitespace, control and invisible characters, including full-width and small formula markers.
