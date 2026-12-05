import type { FastifyInstance, FastifyRequest } from 'fastify';
import { parseId } from '../../lib/ids.js';
import { requireAuth } from '../../plugins/auth.js';
import * as service from './service.js';

/** Path ids: anything that isn't a UUID is a resource that doesn't exist → 404 (D-008). Checked after auth. */
function params(request: FastifyRequest): { eventId: string; ttId: string } {
  const p = request.params as { eventId?: unknown; ttId?: unknown };
  return { eventId: parseId(p.eventId, 'Event'), ttId: parseId(p.ttId, 'Ticket type') };
}

/** Waitlist routes (docs/API.md). Public: any authenticated user, no org or team checks (CR-1.30). No bodies read. */
export async function waitlistRoutes(app: FastifyInstance) {
  const authed = { onRequest: requireAuth };
  const path = '/events/:eventId/ticket-types/:ttId/waitlist';

  app.post(path, authed, async (request, reply) => {
    const { eventId, ttId } = params(request);
    const position = await service.join(request.user.sub, eventId, ttId, app.config.orderHoldSeconds);
    return reply.code(201).send({ position });
  });

  app.delete(path, authed, async (request, reply) => {
    const { eventId, ttId } = params(request);
    await service.leave(request.user.sub, eventId, ttId);
    return reply.code(204).send();
  });

  app.get(`${path}/me`, authed, async (request) => {
    const { eventId, ttId } = params(request);
    return { position: await service.position(request.user.sub, eventId, ttId) };
  });
}
