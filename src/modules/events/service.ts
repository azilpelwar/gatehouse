import { pool, withTransaction } from '../../db/pool.js';
import { AppError, errors } from '../../lib/errors.js';
import type pg from 'pg';
import {
  YEAR_RANGE_MSG,
  formatLocal,
  isRepresentable,
  localToUtc,
  normalizeTimeZone,
  parseLocal,
} from '../../lib/local-time.js';
import type { CursorPosition } from '../../lib/pagination.js';
import type { OrgMember } from '../../plugins/org-access.js';
import { lockMembershipShare, lockOrgKeyShare } from '../orgs/repo.js';
import { canSee, eventTeamFilter, leads, loadAccess, type Access } from '../teams/access.js';
import { findTeam, lockTeamPath } from '../teams/repo.js';
import { isUuid } from '../../lib/ids.js';
import type { Db } from '../../db/pool.js';
import * as repo from './repo.js';
import {
  SALES_END_AFTER_START,
  type CreateEventBody,
  type CreateTicketTypeBody,
  type PatchEventBody,
  type PatchTicketTypeBody,
} from './schema.js';

type EventWithTypes = { event: repo.Event; ticket_types: repo.TicketType[] };

const cancelled = () => errors.conflict('event_cancelled', 'This event is cancelled and can no longer be changed');
const duplicateName = () => errors.validation('name: a ticket type with this name already exists for this event');

function isUniqueViolation(err: unknown, constraint: string): boolean {
  const e = err as { code?: unknown; constraint?: unknown };
  return e.code === '23505' && e.constraint === constraint;
}

const teamNotFound = () => errors.notFound('Team not found');

/** The team was deleted between our check and the insert/update (its FK lock decided the race): same 404. */
function isTeamFkViolation(err: unknown): boolean {
  const e = err as { code?: unknown; constraint?: unknown };
  return e.code === '23503' && e.constraint === 'events_team_fkey';
}

/** A `team_id` from a body: a team of this org, else 404 (unknown, another org's, or not a UUID; D-062). */
async function resolveTeamRef(db: Db, orgId: string, ref: string): Promise<string> {
  const team = isUuid(ref) ? await findTeam(db, orgId, ref.toLowerCase()) : undefined;
  if (!team) throw teamNotFound();
  return team.id;
}

const notYourTeam = () => errors.forbidden('You can only create events for teams you belong to');
const cannotMove = () => errors.forbidden("Only an org owner, or a lead of both teams, can change an event's team");

/**
 * Staff access to events depends on the team tree, so a staff write locks the path of every team its check reads
 * (L2c, D-064) and only then loads its access: no move or delete of a team on those paths can commit until the write
 * does, and a move that committed first is seen. Owners' access doesn't depend on the tree: no lock, no query.
 */
async function lockedAccess(
  client: pg.PoolClient,
  caller: OrgMember,
  role: Access['role'],
  teamIds: (string | null)[],
): Promise<Access> {
  if (role !== 'owner') {
    for (const id of teamIds) if (id !== null) await lockTeamPath(client, id);
  }
  return loadAccess(client, caller.orgId, caller.userId, role);
}

/**
 * Converts the wall-clock times to UTC (SPEC:168–175). Shape and zone were validated by zod, so what is left, in
 * order (D-022): a time that doesn't exist (DST gap) → 400 invalid_local_time; ends ≤ starts → 400 validation_error.
 */
export function resolveTimes(zoneInput: string, startsLocal: string, endsLocal: string): repo.EventTimes {
  // Normally validated by zod already. A stored zone that a later tzdata update no longer knows is a 400, not a 500.
  const timezone = normalizeTimeZone(zoneInput);
  if (!timezone) throw errors.validation('timezone: must be a valid IANA time zone, e.g. "America/Toronto"');
  const convert = (field: string, value: string) => {
    const parts = parseLocal(value);
    if (!parts) throw errors.validation(`${field}: must be a local time like 2027-03-14T10:00 (no offset)`);
    const instant = localToUtc(parts, timezone);
    if (instant === 'gap') {
      throw new AppError(
        400,
        'invalid_local_time',
        `${field}: ${value} does not exist in ${timezone} (skipped by a daylight saving change)`,
      );
    }
    if (!isRepresentable(instant.getTime())) throw errors.validation(`${field}: ${YEAR_RANGE_MSG}`);
    return { parts, instant };
  };
  const starts = convert('starts_at_local', startsLocal);
  const ends = convert('ends_at_local', endsLocal);
  if (ends.instant.getTime() <= starts.instant.getTime()) {
    throw errors.validation('ends_at_local: must be after starts_at_local');
  }
  return {
    timezone,
    starts_at_local: formatLocal(starts.parts),
    ends_at_local: formatLocal(ends.parts),
    starts_at: starts.instant,
    ends_at: ends.instant,
  };
}

/**
 * Start of every write to an event: L2 event lock, then re-check that the caller is still a member and hold that
 * membership until commit (D-059). The route checked membership before the request queued for the lock; a caller
 * removed meanwhile gets 404, like any non-member (SPEC:119), and nothing changes.
 *
 * CR-1: the caller's team access is re-read under that membership lock (team membership changes take it FOR NO KEY
 * UPDATE, D-064) and checked against the event's team as locked: an event they don't cover is 404 (rule 8).
 */
export async function lockEventAsMember(
  client: pg.PoolClient,
  caller: OrgMember,
  eventId: string,
  mode: 'update' | 'share',
): Promise<{ event: repo.EventRow; access: Access }> {
  const event = await repo.lockEvent(client, caller.orgId, eventId, mode);
  if (!event) throw errors.notFound('Event not found');
  const role = await lockMembershipShare(client, caller.orgId, caller.userId);
  if (!role) throw errors.notFound('Org not found');
  const access = await lockedAccess(client, caller, role, [event.team_id]);
  if (!canSee(access, event.team_id)) throw errors.notFound('Event not found');
  return { event, access };
}

// ---- Events ----

/**
 * Locks in the same order as member removal (D-059): L1 org (FOR KEY SHARE, the lock the events → orgs FK check needs)
 * → the caller's membership (FOR SHARE) → insert. A removal that committed first → 404, nothing created; a removal
 * that arrives later waits for this insert to commit.
 *
 * CR-1 `team_id`: 404 unless a team of this org; then 403 unless the caller may put events there: owners and staff in
 * no team may pick any team, staff in teams only a team whose events they would cover. The insert's FK check
 * key-shares the team row, so a concurrent team delete either sees this event (409 team_not_empty) or wins (404 here).
 */
export async function createEvent(caller: OrgMember, body: CreateEventBody): Promise<repo.Event> {
  const times = resolveTimes(body.timezone, body.starts_at_local, body.ends_at_local);
  try {
    return await withTransaction(async (client) => {
      if (!(await lockOrgKeyShare(client, caller.orgId))) throw errors.notFound('Org not found');
      const role = await lockMembershipShare(client, caller.orgId, caller.userId);
      if (!role) throw errors.notFound('Org not found');
      let teamId: string | null = null;
      if (body.team_id !== null) {
        teamId = await resolveTeamRef(client, caller.orgId, body.team_id);
        const access = await lockedAccess(client, caller, role, [teamId]);
        if (!canSee(access, teamId)) throw notYourTeam();
      }
      const row = await repo.insertEvent(client, caller.orgId, {
        title: body.title,
        description: body.description,
        team_id: teamId,
        ...times,
      });
      return repo.toEvent(row);
    });
  } catch (err) {
    if (isTeamFkViolation(err)) throw teamNotFound();
    throw err;
  }
}

export function listOrgEvents(orgId: string, access: Access, limit: number, after: CursorPosition | undefined) {
  return repo.listOrgEvents(pool, orgId, eventTeamFilter(access), limit + 1, after);
}

/** An event of the org that the caller covers (CR-1 rule 8); anything else is undefined (→ 404). */
export async function findVisibleEvent(
  orgId: string,
  access: Access,
  eventId: string,
): Promise<repo.EventRow | undefined> {
  const event = await repo.findEventInOrg(pool, orgId, eventId);
  return event && canSee(access, event.team_id) ? event : undefined;
}

export async function getOrgEvent(orgId: string, access: Access, eventId: string): Promise<EventWithTypes> {
  const event = await findVisibleEvent(orgId, access, eventId);
  if (!event) throw errors.notFound('Event not found');
  const types = await repo.listTicketTypes(pool, eventId);
  return { event: repo.toEvent(event), ticket_types: types.map(repo.toTicketType) };
}

/**
 * CR-1 "Events and teams": changing an event's team needs the owner role, or leading both the current and the new
 * team (so never to or from no team). Anyone else who can see the event → 403. Sending the current value is no change.
 * `next` is already resolved to a team of the org (or null).
 */
function checkTeamChange(access: Access, current: string | null, next: string | null): void {
  if (next === current) return;
  if (access.role === 'owner' || (leads(access, current) && leads(access, next))) return;
  throw cannotMove();
}

// ---- Pre-checks (D-062) ----
// Routes run these on the raw body, before field validation, when the reference can be read: tenant-scoped existence
// (404) and authorization (403) come before unrelated 400s. They read without locks; the write re-checks everything
// under its locks.

/** POST /events with a string `team_id`: 404 unless a team of this org, 403 unless the caller may use it. */
export async function precheckCreateTeam(orgId: string, access: Access, ref: string): Promise<void> {
  const teamId = await resolveTeamRef(pool, orgId, ref);
  if (!canSee(access, teamId)) throw notYourTeam();
}

/** PATCH /events/{id} with `team_id` (string or null): 404 for an unknown team, 403 for a change not allowed. */
export async function precheckTeamChange(
  orgId: string,
  access: Access,
  eventId: string,
  ref: string | null,
): Promise<void> {
  const event = await findVisibleEvent(orgId, access, eventId);
  if (!event) throw errors.notFound('Event not found');
  const next = ref === null ? null : await resolveTeamRef(pool, orgId, ref);
  checkTeamChange(access, event.team_id, next);
}

/**
 * Only sent fields change (D-023). The merged event is validated as on create, so a timezone-only change re-derives
 * the UTC times from the stored local times. Errors follow 404 (team_id) → 403 (team change) → 400 →
 * 409 event_cancelled (docs/API.md, D-062). L2 update lock.
 */
export async function patchEvent(caller: OrgMember, eventId: string, body: PatchEventBody): Promise<repo.Event> {
  try {
    return await patchEventTx(caller, eventId, body);
  } catch (err) {
    if (isTeamFkViolation(err)) throw teamNotFound();
    throw err;
  }
}

function patchEventTx(caller: OrgMember, eventId: string, body: PatchEventBody): Promise<repo.Event> {
  return withTransaction(async (client) => {
    const locked = await lockEventAsMember(client, caller, eventId, 'update');
    const current = locked.event;
    let access = locked.access;
    // Team change first: 404 / 403 come before the remaining 400s (invalid_local_time, ends ≤ starts), D-062.
    let teamId = current.team_id;
    if (body.team_id !== undefined) {
      const next = body.team_id === null ? null : await resolveTeamRef(client, caller.orgId, body.team_id);
      if (next !== current.team_id && next !== null && access.role !== 'owner') {
        access = await lockedAccess(client, caller, access.role, [current.team_id, next]);
      }
      checkTeamChange(access, current.team_id, next);
      teamId = next;
    }
    const timesChanged =
      body.timezone !== undefined || body.starts_at_local !== undefined || body.ends_at_local !== undefined;
    const times = timesChanged
      ? resolveTimes(
          body.timezone ?? current.timezone,
          body.starts_at_local ?? current.starts_at_local,
          body.ends_at_local ?? current.ends_at_local,
        )
      : undefined;
    if (current.status === 'cancelled') throw cancelled();
    if (Object.keys(body).length === 0) return repo.toEvent(current);
    const row = await repo.updateEvent(client, eventId, {
      title: body.title ?? current.title,
      description: body.description ?? current.description,
      team_id: teamId,
      timezone: times?.timezone ?? current.timezone,
      starts_at_local: times?.starts_at_local ?? current.starts_at_local,
      ends_at_local: times?.ends_at_local ?? current.ends_at_local,
      starts_at: times?.starts_at ?? current.starts_at,
      ends_at: times?.ends_at ?? current.ends_at,
    });
    return repo.toEvent(row);
  });
}

/** 409 event_cancelled → 409 no_ticket_types (SPEC:180–181). Already published → 200, unchanged. L2 update lock. */
export async function publishEvent(caller: OrgMember, eventId: string): Promise<repo.Event> {
  return withTransaction(async (client) => {
    const { event } = await lockEventAsMember(client, caller, eventId, 'update');
    if (event.status === 'cancelled') throw cancelled();
    if (event.status === 'published') return repo.toEvent(event);
    if ((await repo.countTicketTypes(client, eventId)) === 0) {
      throw errors.conflict('no_ticket_types', 'Add at least one ticket type before publishing');
    }
    return repo.toEvent(await repo.setEventStatus(client, eventId, 'published'));
  });
}

// ---- Public ----

export function listPublishedEvents(orgSlug: string | undefined, limit: number, after: CursorPosition | undefined) {
  return repo.listPublishedEvents(pool, orgSlug, limit + 1, after);
}

/** Published only: draft, cancelled and unknown are all 404 (SPEC:182). */
export async function getPublicEvent(eventId: string): Promise<EventWithTypes> {
  const event = await repo.findPublishedEvent(pool, eventId);
  if (!event) throw errors.notFound('Event not found');
  const types = await repo.listTicketTypes(pool, eventId);
  return { event: repo.toEvent(event), ticket_types: types.map(repo.toTicketType) };
}

// ---- Ticket types ----

/** L2 share → insert. Errors: 400 (incl. duplicate name, D-024) → 409 event_cancelled. */
export async function createTicketType(
  caller: OrgMember,
  eventId: string,
  body: CreateTicketTypeBody,
): Promise<repo.TicketType> {
  try {
    return await withTransaction(async (client) => {
      const { event } = await lockEventAsMember(client, caller, eventId, 'share');
      if (await repo.ticketTypeNameTaken(client, eventId, body.name)) throw duplicateName();
      if (event.status === 'cancelled') throw cancelled();
      return repo.toTicketType(await repo.insertTicketType(client, eventId, body));
    });
  } catch (err) {
    if (isUniqueViolation(err, 'ticket_types_event_name_key')) throw duplicateName();
    throw err;
  }
}

/**
 * L2 share → L3 the type (D-049). The merged type is validated (sales window, unique name) → 400, then
 * 409 event_cancelled, then 409 quantity_below_sold when the new quantity is below sold + held (equal is fine, D-023).
 */
export async function patchTicketType(
  caller: OrgMember,
  eventId: string,
  ttId: string,
  body: PatchTicketTypeBody,
): Promise<repo.TicketType> {
  try {
    return await withTransaction(async (client) => {
      const { event } = await lockEventAsMember(client, caller, eventId, 'share');
      const current = await repo.lockTicketType(client, eventId, ttId);
      if (!current) throw errors.notFound('Ticket type not found');
      const stored = repo.salesBounds(current);
      const merged: repo.TicketTypeFields = {
        name: body.name ?? current.name,
        price_cents: body.price_cents ?? current.price_cents,
        quantity: body.quantity ?? current.quantity,
        max_per_order: body.max_per_order ?? current.max_per_order,
        sales_start: body.sales_start !== undefined ? body.sales_start : stored.sales_start,
        sales_end: body.sales_end !== undefined ? body.sales_end : stored.sales_end,
      };
      if (merged.sales_start !== null && merged.sales_end !== null && merged.sales_end <= merged.sales_start) {
        throw errors.validation(SALES_END_AFTER_START);
      }
      if (body.name !== undefined && (await repo.ticketTypeNameTaken(client, eventId, body.name, ttId))) {
        throw duplicateName();
      }
      if (event.status === 'cancelled') throw cancelled();
      if (merged.quantity < current.sold_count + current.held_count) {
        throw errors.conflict(
          'quantity_below_sold',
          `quantity: cannot be below the ${current.sold_count + current.held_count} tickets already sold or held`,
        );
      }
      if (Object.keys(body).length === 0) return repo.toTicketType(current);
      return repo.toTicketType(await repo.updateTicketType(client, ttId, merged));
    });
  } catch (err) {
    if (isUniqueViolation(err, 'ticket_types_event_name_key')) throw duplicateName();
    throw err;
  }
}
