import type { FastifyInstance, FastifyRequest } from 'fastify';
import { errors } from '../../lib/errors.js';
import { parseId } from '../../lib/ids.js';
import { CSV_IMPORT_MAX_BYTES, readUploadedFile } from '../../lib/upload.js';
import { requireAuth } from '../../plugins/auth.js';
import { callerAccess, loadOrgMember, orgMember } from '../../plugins/org-access.js';
import { findVisibleEvent } from '../events/service.js';
import * as service from './service.js';

/**
 * Event of the org that the caller covers (CR-1 rule 8), read without locks, or 404. Runs before the upload is read,
 * so 404 beats 413/400 (CR-1.22). Owners and staff alike: no role check.
 */
async function visibleEventId(request: FastifyRequest): Promise<string> {
  const { orgId } = orgMember(request);
  const eventId = parseId((request.params as { eventId?: unknown }).eventId, 'Event');
  const event = await findVisibleEvent(orgId, await callerAccess(request), eventId);
  if (!event) throw errors.notFound('Event not found');
  return event.id;
}

/**
 * Registered inside app.ts's upload scope (D-082). Order (D-080): 401 → 404 → 413 (file size) → 400 (multipart, UTF-8,
 * CSV, header) → 413 (rows) → 404 / 409 event_cancelled / 409 sold_out under the locks → 200.
 */
export async function csvImportRoutes(app: FastifyInstance) {
  const member = { onRequest: requireAuth, preHandler: loadOrgMember };

  app.post('/orgs/:orgId/events/:eventId/attendees/import', member, async (request) => {
    const eventId = await visibleEventId(request);
    const data = await readUploadedFile(request, CSV_IMPORT_MAX_BYTES);
    const parsed = service.parseImport(data);
    return service.importComps(orgMember(request), eventId, parsed, app.config.orderHoldSeconds);
  });
}
