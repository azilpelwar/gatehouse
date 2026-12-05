import type { FastifyInstance, FastifyRequest } from 'fastify';
import { errors } from '../../lib/errors.js';
import { parseId } from '../../lib/ids.js';
import { decodeCursor, parseLimit, toPage } from '../../lib/pagination.js';
import { parseBody, parseQuery } from '../../lib/validate.js';
import { requireAuth } from '../../plugins/auth.js';
import { callerAccess, loadOrgMember, orgMember } from '../../plugins/org-access.js';
import { findVisibleEvent } from '../events/service.js';
import { toTicket } from '../orders/repo.js';
import { attendeesQuery, checkInBody } from './schema.js';
import * as service from './service.js';

/**
 * Event of the org that the caller covers (CR-1 rule 8), read without locks, or 404. Runs before any body or query
 * validation, so 404 beats 400 (D-009). Owners and staff alike: no role check.
 */
async function visibleEventId(request: FastifyRequest): Promise<string> {
  const { orgId } = orgMember(request);
  const eventId = parseId((request.params as { eventId?: unknown }).eventId, 'Event');
  const event = await findVisibleEvent(orgId, await callerAccess(request), eventId);
  if (!event) throw errors.notFound('Event not found');
  return event.id;
}

export async function checkInRoutes(app: FastifyInstance) {
  const secret = app.secrets.cursorSecret;
  const member = { onRequest: requireAuth, preHandler: loadOrgMember };

  app.post('/orgs/:orgId/events/:eventId/check-in', member, async (request) => {
    const eventId = await visibleEventId(request);
    const { code } = parseBody(request, checkInBody);
    return { ticket: await service.checkIn(orgMember(request), eventId, code) };
  });

  app.get('/orgs/:orgId/events/:eventId/attendees', member, async (request) => {
    const eventId = await visibleEventId(request);
    const { q } = parseQuery(request, attendeesQuery);
    const raw = (request.query ?? {}) as Record<string, unknown>;
    const limit = parseLimit(raw.limit);
    // The scope binds a cursor to this event and this filter: a cursor from another list or query is a 400.
    const scope = `org:${orgMember(request).orgId}:event:${eventId}:attendees:${JSON.stringify(q ?? '')}`;
    const after = decodeCursor(secret, scope, raw.cursor);
    const rows = await service.listAttendees(eventId, q, limit, after);
    return toPage(
      rows,
      limit,
      secret,
      scope,
      (r) => ({ t: r.t, id: r.id }),
      (r) => toTicket(r, false),
    );
  });

  app.get('/orgs/:orgId/events/:eventId/attendees.csv', member, async (request, reply) => {
    const eventId = await visibleEventId(request);
    const csv = await service.exportAttendeesCsv(eventId);
    return reply.type('text/csv; charset=utf-8').send(csv);
  });
}
