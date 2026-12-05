import type { FastifyInstance, FastifyRequest } from 'fastify';
import { AppError, errors } from '../../lib/errors.js';
import { parseId } from '../../lib/ids.js';
import { decodeCursor, parseLimit, toPage } from '../../lib/pagination.js';
import { parseBody } from '../../lib/validate.js';
import { requireAuth } from '../../plugins/auth.js';
import { callerAccess, loadOrgMember, orgMember } from '../../plugins/org-access.js';
import { readIdempotencyKey } from '../orders/schema.js';
import { isLead, ledTeamFilter } from '../teams/access.js';
import * as repo from './repo.js';
import { refundBody } from './schema.js';
import * as service from './service.js';

/**
 * Body validated up front but reported later: on the replay path a bad body is 400 after the key lookup, and on the
 * normal path after the key check (docs/API.md check order, D-031).
 */
function readBody(request: FastifyRequest): service.BodyResult {
  try {
    return { ok: true, data: parseBody(request, refundBody) };
  } catch (err) {
    if (err instanceof AppError) return { ok: false, error: err };
    throw err;
  }
}

export async function refundRoutes(app: FastifyInstance) {
  const secret = app.secrets.cursorSecret;
  const member = { onRequest: requireAuth, preHandler: loadOrgMember };

  // Owner, or a lead of the order's event (CR-1.25). 401 → 404 → 403 before the key or the body, replays included.
  app.post('/orgs/:orgId/orders/:orderId/refunds', member, async (request, reply) => {
    const caller = orgMember(request);
    const orderId = parseId((request.params as { orderId?: unknown }).orderId, 'Order');
    const order = await service.authorizeRefund(caller, await callerAccess(request), orderId);
    const result = await service.createRefund({
      caller,
      order,
      key: readIdempotencyKey(request.headers['idempotency-key']),
      body: readBody(request),
      holdSeconds: app.config.orderHoldSeconds,
    });
    return reply.code(result.status).send(result.body);
  });

  // Owner: every entry. Lead: entries of events they lead, summary over the same (CR-1.26). Other staff → 403,
  // before the query is validated.
  app.get('/orgs/:orgId/ledger', member, async (request) => {
    const caller = orgMember(request);
    let teams: string[] | null = null;
    if (caller.role !== 'owner') {
      const access = await callerAccess(request);
      if (!isLead(access)) throw errors.forbidden();
      teams = ledTeamFilter(access);
    }
    const scope = `org:${caller.orgId}:ledger`;
    const q = (request.query ?? {}) as Record<string, unknown>;
    const limit = parseLimit(q.limit);
    const after = decodeCursor(secret, scope, q.cursor);
    const { rows, summary } = await service.listLedger(caller.orgId, teams, limit, after);
    const page = toPage(rows, limit, secret, scope, (r) => ({ t: r.t, id: r.id }), repo.toLedgerEntry);
    return { ...page, summary };
  });
}
