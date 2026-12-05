import type { FastifyInstance, FastifyRequest } from 'fastify';
import { errors } from '../../lib/errors.js';
import { parseId } from '../../lib/ids.js';
import { decodeCursor, parseLimit, toPage } from '../../lib/pagination.js';
import { parseBody } from '../../lib/validate.js';
import { pool } from '../../db/pool.js';
import { requireAuth } from '../../plugins/auth.js';
import { loadOrgMember, orgMember, requireRole } from '../../plugins/org-access.js';
import * as repo from './repo.js';
import { addMemberBody, createOrgBody, patchMemberBody } from './schema.js';
import * as service from './service.js';

declare module 'fastify' {
  interface FastifyRequest {
    /** Set by loadTargetMember: the user id in `:userId`, known to be a member of the org. */
    targetUserId?: string;
  }
}

/**
 * PATCH/DELETE on a member: a target who isn't a member of this org is 404, and that comes before the caller's
 * role check (docs/API.md: 401 → 404 → 403 → 400 → 409). Re-checked under the org lock in the service.
 */
async function loadTargetMember(request: FastifyRequest): Promise<void> {
  const targetId = parseId((request.params as { userId?: unknown }).userId, 'Member');
  if (!(await repo.findRole(pool, orgMember(request).orgId, targetId))) throw errors.notFound('Member not found');
  request.targetUserId = targetId;
}

function pageQuery(request: FastifyRequest, secret: string, scope: string) {
  const q = (request.query ?? {}) as Record<string, unknown>;
  return { limit: parseLimit(q.limit), after: decodeCursor(secret, scope, q.cursor) };
}

export async function orgRoutes(app: FastifyInstance) {
  const secret = app.secrets.cursorSecret;
  const member = { onRequest: requireAuth, preHandler: loadOrgMember };
  const owner = { onRequest: requireAuth, preHandler: [loadOrgMember, requireRole('owner')] };
  const ownerOnTarget = { onRequest: requireAuth, preHandler: [loadOrgMember, loadTargetMember, requireRole('owner')] };

  app.post('/orgs', { onRequest: requireAuth }, async (request, reply) => {
    const body = parseBody(request, createOrgBody);
    const org = await service.createOrg(request.user.sub, body);
    return reply.code(201).send({ org });
  });

  app.get('/orgs', { onRequest: requireAuth }, async (request) => {
    const scope = `user:${request.user.sub}:orgs`;
    const { limit, after } = pageQuery(request, secret, scope);
    const rows = await service.listMyOrgs(request.user.sub, limit, after);
    return toPage(
      rows,
      limit,
      secret,
      scope,
      (r) => ({ t: r.t, id: r.id }),
      (r) => ({
        ...repo.toOrg(r),
        role: r.role,
      }),
    );
  });

  app.get('/orgs/:orgId', member, async (request) => {
    return { org: await service.getOrg(orgMember(request).orgId) };
  });

  app.get('/orgs/:orgId/members', member, async (request) => {
    const { orgId } = orgMember(request);
    const scope = `org:${orgId}:members`;
    const { limit, after } = pageQuery(request, secret, scope);
    const rows = await service.listMembers(orgId, limit, after);
    return toPage(rows, limit, secret, scope, (r) => ({ t: r.t, id: r.id }), repo.toMember);
  });

  app.post('/orgs/:orgId/members', owner, async (request, reply) => {
    const body = parseBody(request, addMemberBody);
    const { orgId, userId } = orgMember(request);
    return reply.code(201).send(await service.addMember(orgId, userId, body));
  });

  app.patch('/orgs/:orgId/members/:userId', ownerOnTarget, async (request) => {
    const body = parseBody(request, patchMemberBody);
    const { orgId, userId } = orgMember(request);
    return service.changeRole(orgId, userId, request.targetUserId!, body.role);
  });

  // No body: anything sent is ignored (D-050).
  app.delete('/orgs/:orgId/members/:userId', ownerOnTarget, async (request, reply) => {
    const { orgId, userId } = orgMember(request);
    await service.removeMember(orgId, userId, request.targetUserId!);
    return reply.code(204).send();
  });
}
