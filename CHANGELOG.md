# Changelog

All notable changes to this project. Format: [Keep a Changelog](https://keepachangelog.com/en/1.1.0/).
Change requests are numbered as in `docs/CHANGE-REQUESTS.md`.

## [Unreleased]

### Added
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
