import type { FastifyInstance, FastifyRequest } from 'fastify';
import { errors } from '../../lib/errors.js';
import { parseId } from '../../lib/ids.js';
import { decodeCursor, parseLimit, toPage } from '../../lib/pagination.js';
import { parseBody, peekField } from '../../lib/validate.js';
import { pool } from '../../db/pool.js';
import { requireAuth } from '../../plugins/auth.js';
import { loadOrgMember, orgMember, requireRole } from '../../plugins/org-access.js';
import * as repo from './repo.js';
import { email } from '../auth/schema.js';
import { addMemberBody, createOrgBody, patchMemberBody } from './schema.js';
import * as service from './service.js';

declare module 'fastify' {
  interface FastifyRequest {
    /** Set by loadTargetMember: the user id in `:userId`, known to be a member of the org. */
    targetUserId?: string;
    /** Set by recordArrival: a database snapshot taken when a member PATCH/DELETE arrived (D-019). */
    arrival?: string;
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

/**
 * First hook of member PATCH/DELETE, before authentication: records when the request arrived as a database snapshot.
 * A demotion of the caller that is not visible in it committed after the request arrived, so the request was in
 * flight during the demotion (D-019, SPEC:150).
 */
async function recordArrival(request: FastifyRequest): Promise<void> {
  request.arrival = await repo.currentSnapshot(pool);
}

function arrivalOf(request: FastifyRequest): string {
  if (request.arrival === undefined) throw new Error('recordArrival must run first');
  return request.arrival;
}

function pageQuery(request: FastifyRequest, secret: string, scope: string) {
  const q = (request.query ?? {}) as Record<string, unknown>;
  return { limit: parseLimit(q.limit), after: decodeCursor(secret, scope, q.cursor) };
}

export async function orgRoutes(app: FastifyInstance) {
  const secret = app.secrets.cursorSecret;
  const member = { onRequest: requireAuth, preHandler: loadOrgMember };
  // Owner only. A caller demoted by the target after this request arrived lost a mutual demotion: a valid demotion
  // or removal goes on to the service, which answers 409 last_owner under the org lock (D-019).
  const allowTargetAction = async (request: FastifyRequest) => {
    const { orgId, userId, role } = orgMember(request);
    const demotesOrRemoves =
      request.method === 'DELETE' || patchMemberBody.safeParse(request.body).data?.role === 'staff';
    await service.allowTargetAction(orgId, userId, role, request.targetUserId!, arrivalOf(request), demotesOrRemoves);
  };
  const ownerOnTarget = {
    onRequest: [recordArrival, requireAuth],
    preHandler: [loadOrgMember, loadTargetMember, allowTargetAction],
  };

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

  app.post('/orgs/:orgId/members', member, async (request, reply) => {
    // D-083: a readable `email` is resolved (404) before the owner check (403) and before the other fields
    // (400). Unreadable (bad JSON, missing, malformed email): 403 → 400. The write re-checks both under the org lock.
    const ref = peekField(request, 'email', email);
    if (ref) await service.precheckAddMember(ref.value);
    await requireRole('owner')(request);
    const body = parseBody(request, addMemberBody);
    const { orgId, userId } = orgMember(request);
    return reply.code(201).send(await service.addMember(orgId, userId, body));
  });

  app.patch('/orgs/:orgId/members/:userId', ownerOnTarget, async (request) => {
    const body = parseBody(request, patchMemberBody);
    const { orgId, userId } = orgMember(request);
    return service.changeRole(orgId, userId, arrivalOf(request), request.targetUserId!, body.role);
  });

  // No body: anything sent is ignored (D-050).
  app.delete('/orgs/:orgId/members/:userId', ownerOnTarget, async (request, reply) => {
    const { orgId, userId } = orgMember(request);
    await service.removeMember(orgId, userId, arrivalOf(request), request.targetUserId!);
    return reply.code(204).send();
  });
}
