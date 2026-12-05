import type { FastifyInstance, FastifyRequest } from 'fastify';
import { errors } from '../../lib/errors.js';
import { parseId } from '../../lib/ids.js';
import { COVER_MAX_BYTES, readUploadedFile } from '../../lib/upload.js';
import { requireAuth } from '../../plugins/auth.js';
import { callerAccess, loadOrgMember, orgMember } from '../../plugins/org-access.js';
import { findVisibleEvent } from '../events/service.js';
import * as service from './service.js';

/**
 * Event of the org that the caller covers (CR-1 rule 8), read without locks, or 404. Runs before the body is read,
 * so 404 beats 413/400 (CR-1.22, CR-1.23). Owners and staff alike: no role check.
 */
async function visibleEventId(request: FastifyRequest): Promise<string> {
  const { orgId } = orgMember(request);
  const eventId = parseId((request.params as { eventId?: unknown }).eventId, 'Event');
  const event = await findVisibleEvent(orgId, await callerAccess(request), eventId);
  if (!event) throw errors.notFound('Event not found');
  return event.id;
}

/** Registered inside app.ts's upload scope (D-082) (D-081). Order: 401 → 404 → 413/400 → 400 type → 409 → 200. */
export async function coverRoutes(app: FastifyInstance) {
  const member = { onRequest: requireAuth, preHandler: loadOrgMember };

  app.put('/orgs/:orgId/events/:eventId/cover', member, async (request) => {
    const eventId = await visibleEventId(request);
    const data = await readUploadedFile(request, COVER_MAX_BYTES);
    const contentType = service.sniffCoverType(data);
    return service.putCover(orgMember(request), eventId, contentType, data);
  });

  // Public, no auth: malformed ids are just events that don't exist → 404 (D-008).
  app.get('/events/:eventId/cover', async (request, reply) => {
    const eventId = parseId((request.params as { eventId?: unknown }).eventId, 'Cover');
    const cover = await service.getPublicCover(eventId);
    return reply
      .header('x-content-type-options', 'nosniff')
      // A public image: other sites may show it in an <img> (helmet's default CORP is same-origin) (D-082).
      .header('cross-origin-resource-policy', 'cross-origin')
      .type(cover.content_type)
      .send(cover.data);
  });
}
