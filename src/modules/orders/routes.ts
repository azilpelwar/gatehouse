import type { FastifyInstance, FastifyRequest } from 'fastify';
import { AppError, errors } from '../../lib/errors.js';
import { parseId } from '../../lib/ids.js';
import { decodeCursor, parseLimit, toPage } from '../../lib/pagination.js';
import { parseBody } from '../../lib/validate.js';
import { requireAuth } from '../../plugins/auth.js';
import { callerAccess, loadOrgMember, orgMember } from '../../plugins/org-access.js';
import { eventTeamFilter } from '../teams/access.js';
import * as repo from './repo.js';
import { createOrderBody, payOrderBody, readIdempotencyKey } from './schema.js';
import * as service from './service.js';

function pageQuery(request: FastifyRequest, secret: string, scope: string) {
  const q = (request.query ?? {}) as Record<string, unknown>;
  return { limit: parseLimit(q.limit), after: decodeCursor(secret, scope, q.cursor) };
}

/**
 * Body validated up front but reported later: on the replay path a bad body is 400 without touching the event, and on
 * the normal path the event's 404 comes first (docs/API.md check order, D-009, D-031).
 */
function readBody(request: FastifyRequest): service.BodyResult {
  try {
    return { ok: true, data: parseBody(request, createOrderBody) };
  } catch (err) {
    if (err instanceof AppError) return { ok: false, error: err };
    throw err;
  }
}

export async function orderRoutes(app: FastifyInstance) {
  const secret = app.secrets.cursorSecret;
  const authed = { onRequest: requireAuth };
  const member = { onRequest: requireAuth, preHandler: loadOrgMember };
  const position = (r: { t: string; id: string }) => ({ t: r.t, id: r.id });

  app.post('/events/:eventId/orders', authed, async (request, reply) => {
    const eventId = parseId((request.params as { eventId?: unknown }).eventId, 'Event');
    const result = await service.createOrder({
      userId: request.user.sub,
      eventId,
      key: readIdempotencyKey(request.headers['idempotency-key']),
      body: readBody(request),
      holdSeconds: app.config.orderHoldSeconds,
    });
    return reply.code(result.status).send(result.body);
  });

  app.post('/orders/:orderId/pay', authed, async (request) => {
    const orderId = parseId((request.params as { orderId?: unknown }).orderId, 'Order');
    const order = await service.requireBuyer(request.user.sub, orderId);
    if (request.bodyParseError) throw request.bodyParseError;

    const body = payOrderBody.safeParse(request.body);
    if (!body.success) {
      if (body.error.issues.every((issue) => issue.code === 'unrecognized_keys')) {
        throw errors.validation('body: only card_number is accepted');
      }
      throw new AppError(400, 'invalid_card', 'Invalid mock card number');
    }
    return service.payOrder(order, body.data.card_number);
  });

  // No body: anything sent is ignored (D-050).
  app.post('/orders/:orderId/cancel', authed, async (request) => {
    const orderId = parseId((request.params as { orderId?: unknown }).orderId, 'Order');
    return { order: await service.cancelOrder(request.user.sub, orderId, app.config.orderHoldSeconds) };
  });

  app.get('/orders/:orderId', authed, async (request) => {
    const orderId = parseId((request.params as { orderId?: unknown }).orderId, 'Order');
    return service.getOrder(request.user.sub, orderId);
  });

  app.get('/me/orders', authed, async (request) => {
    const userId = request.user.sub;
    const scope = `me:${userId}:orders`;
    const { limit, after } = pageQuery(request, secret, scope);
    const page = await service.listMyOrders(userId, limit, after);
    return toPage(page.rows, limit, secret, scope, position, (r) => repo.toOrder(r, page.items.get(r.id) ?? []));
  });

  app.get('/me/tickets', authed, async (request) => {
    const userId = request.user.sub;
    const scope = `me:${userId}:tickets`;
    const { limit, after } = pageQuery(request, secret, scope);
    const tickets = await service.listMyTickets(userId, limit, after);
    return toPage(tickets, limit, secret, scope, position, (r) => repo.toTicket(r, true));
  });

  // Owners and staff both see the org's orders; CR-1: staff in teams only those of events they cover (rule 8).
  app.get('/orgs/:orgId/orders', member, async (request) => {
    const { orgId } = orgMember(request);
    const scope = `org:${orgId}:orders`;
    const { limit, after } = pageQuery(request, secret, scope);
    const teams = eventTeamFilter(await callerAccess(request));
    const page = await service.listOrgOrders(orgId, teams, limit, after);
    return toPage(page.rows, limit, secret, scope, position, (r) => repo.toOrder(r, page.items.get(r.id) ?? []));
  });
}
