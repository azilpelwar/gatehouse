import type { FastifyInstance, FastifyRequest } from 'fastify';
import { errors } from '../../lib/errors.js';
import { parseId } from '../../lib/ids.js';
import { requireAuth } from '../../plugins/auth.js';
import { callerAccess, loadOrgMember, orgMember } from '../../plugins/org-access.js';
import { findVisibleEvent } from '../events/service.js';
import * as service from './service.js';

/**
 * After loadOrgMember: 404 for an unknown, malformed or other org's event and (CR-1.24) for staff who can't see it;
 * then 403 for anyone but an owner (D-066). Read without locks; the service re-checks both under the L2 lock.
 */
async function loadCancellableEvent(request: FastifyRequest): Promise<void> {
  const eventId = parseId((request.params as { eventId?: unknown }).eventId, 'Event');
  const member = orgMember(request);
  if (!(await findVisibleEvent(member.orgId, await callerAccess(request), eventId))) {
    throw errors.notFound('Event not found');
  }
  if (member.role !== 'owner') throw errors.forbidden('Only an org owner can cancel an event');
  request.eventId = eventId;
}

export async function eventCancelRoutes(app: FastifyInstance) {
  // No body: anything sent is ignored (D-050). 401 → 404 → 403 → 409 event_cancelled.
  app.post(
    '/orgs/:orgId/events/:eventId/cancel',
    { onRequest: requireAuth, preHandler: [loadOrgMember, loadCancellableEvent] },
    async (request) => ({ event: await service.cancelEvent(orgMember(request), request.eventId!) }),
  );
}
