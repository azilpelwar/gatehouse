import type { FastifyInstance, FastifyRequest } from 'fastify';
import { pool } from '../../db/pool.js';
import { errors } from '../../lib/errors.js';
import { parseId } from '../../lib/ids.js';
import { decodeCursor, parseLimit, toPage } from '../../lib/pagination.js';
import { parseBody, peekField } from '../../lib/validate.js';
import { idRef } from '../teams/schema.js';
import { requireAuth } from '../../plugins/auth.js';
import { callerAccess, loadOrgMember, orgMember } from '../../plugins/org-access.js';
import * as repo from './repo.js';
import { createEventBody, createTicketTypeBody, patchEventBody, patchTicketTypeBody } from './schema.js';
import * as service from './service.js';

declare module 'fastify' {
  interface FastifyRequest {
    /** Set by loadEvent: the `:eventId`, known to be an event of the caller's org. */
    eventId?: string;
    /** Set by loadTicketType: the `:ttId`, known to be a ticket type of that event. */
    ticketTypeId?: string;
  }
}

/**
 * After loadOrgMember: an event of another org, an unknown one, a malformed id and (CR-1 rule 8) an event of a team
 * the caller doesn't cover are all 404, before the body is validated (401 → 404 → 403 → 400 → 409, D-009). The
 * service re-reads the event and the caller's access under its locks.
 */
async function loadEvent(request: FastifyRequest): Promise<void> {
  const eventId = parseId((request.params as { eventId?: unknown }).eventId, 'Event');
  const access = await callerAccess(request);
  if (!(await service.findVisibleEvent(orgMember(request).orgId, access, eventId))) {
    throw errors.notFound('Event not found');
  }
  request.eventId = eventId;
}

async function loadTicketType(request: FastifyRequest): Promise<void> {
  const ttId = parseId((request.params as { ttId?: unknown }).ttId, 'Ticket type');
  if (!(await repo.findTicketType(pool, request.eventId!, ttId))) throw errors.notFound('Ticket type not found');
  request.ticketTypeId = ttId;
}

function pageQuery(request: FastifyRequest, secret: string, scope: string) {
  const q = (request.query ?? {}) as Record<string, unknown>;
  return { limit: parseLimit(q.limit), after: decodeCursor(secret, scope, q.cursor) };
}

const SLUG_RE = /^[a-z0-9-]{3,40}$/;

export async function eventRoutes(app: FastifyInstance) {
  const secret = app.secrets.cursorSecret;
  // Owners and staff may do everything in this slice, so there is no role check (cancel, owner-only, comes later).
  const member = { onRequest: requireAuth, preHandler: loadOrgMember };
  const onEvent = { onRequest: requireAuth, preHandler: [loadOrgMember, loadEvent] };
  const onTicketType = { onRequest: requireAuth, preHandler: [loadOrgMember, loadEvent, loadTicketType] };
  const eventPosition = (r: repo.EventListRow) => ({ t: r.t, id: r.id });

  app.post('/orgs/:orgId/events', member, async (request, reply) => {
    // D-062: a readable team_id is checked (404 → 403) before the other fields (400).
    const ref = peekField(request, 'team_id', idRef);
    if (ref) await service.precheckCreateTeam(orgMember(request).orgId, await callerAccess(request), ref.value);
    const body = parseBody(request, createEventBody);
    const event = await service.createEvent(orgMember(request), body);
    return reply.code(201).send({ event });
  });

  app.get('/orgs/:orgId/events', member, async (request) => {
    const { orgId } = orgMember(request);
    const scope = `org:${orgId}:events`;
    const { limit, after } = pageQuery(request, secret, scope);
    const rows = await service.listOrgEvents(orgId, await callerAccess(request), limit, after);
    return toPage(rows, limit, secret, scope, eventPosition, repo.toEvent);
  });

  app.get('/orgs/:orgId/events/:eventId', onEvent, async (request) => {
    return service.getOrgEvent(orgMember(request).orgId, await callerAccess(request), request.eventId!);
  });

  app.patch('/orgs/:orgId/events/:eventId', onEvent, async (request) => {
    const ref = peekField(request, 'team_id', idRef.nullable());
    if (ref) {
      await service.precheckTeamChange(
        orgMember(request).orgId,
        await callerAccess(request),
        request.eventId!,
        ref.value,
      );
    }
    const body = parseBody(request, patchEventBody);
    return { event: await service.patchEvent(orgMember(request), request.eventId!, body) };
  });

  // No body: anything sent is ignored (D-050).
  app.post('/orgs/:orgId/events/:eventId/publish', onEvent, async (request) => {
    return { event: await service.publishEvent(orgMember(request), request.eventId!) };
  });

  app.post('/orgs/:orgId/events/:eventId/ticket-types', onEvent, async (request, reply) => {
    const body = parseBody(request, createTicketTypeBody);
    const ticketType = await service.createTicketType(orgMember(request), request.eventId!, body);
    return reply.code(201).send({ ticket_type: ticketType });
  });

  app.patch('/orgs/:orgId/events/:eventId/ticket-types/:ttId', onTicketType, async (request) => {
    const body = parseBody(request, patchTicketTypeBody);
    const ticketType = await service.patchTicketType(orgMember(request), request.eventId!, request.ticketTypeId!, body);
    return { ticket_type: ticketType };
  });

  // ---- Public, no auth ----

  // `?org=<slug>`: an unknown slug, or anything that can't be a slug, gives an empty list, not 404 (SPEC:166).
  app.get('/events', async (request) => {
    const org = (request.query as Record<string, unknown> | undefined)?.org;
    const slug = org === undefined ? undefined : typeof org === 'string' ? org : '';
    const scope = `events:published:${slug ?? '*'}`;
    const { limit, after } = pageQuery(request, secret, scope);
    if (slug !== undefined && !SLUG_RE.test(slug)) return { items: [], next_cursor: null };
    const rows = await service.listPublishedEvents(slug, limit, after);
    return toPage(rows, limit, secret, scope, eventPosition, repo.toEvent);
  });

  app.get('/events/:eventId', async (request) => {
    const eventId = parseId((request.params as { eventId?: unknown }).eventId, 'Event');
    return service.getPublicEvent(eventId);
  });
}
