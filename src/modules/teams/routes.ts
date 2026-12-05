import type { FastifyInstance, FastifyRequest } from 'fastify';
import { pool } from '../../db/pool.js';
import { errors } from '../../lib/errors.js';
import { parseId } from '../../lib/ids.js';
import { decodeCursor, parseLimit, toPage } from '../../lib/pagination.js';
import { parseBody, peekBody, peekField } from '../../lib/validate.js';
import { requireAuth } from '../../plugins/auth.js';
import { callerAccess, loadOrgMember, orgMember, requireRole } from '../../plugins/org-access.js';
import { isLead } from './access.js';
import * as repo from './repo.js';
import { addTeamMemberBody, createTeamBody, idRef, patchTeamBody } from './schema.js';
import * as service from './service.js';

declare module 'fastify' {
  interface FastifyRequest {
    /** Set by loadTeam: the `:teamId`, known to be a team of the caller's org. */
    teamId?: string;
    /** Set by loadTeamTarget: the `:userId`, known to be in that team. */
    teamTargetId?: string;
  }
}

/** Unknown, malformed or another org's team → 404, before any role check (401 → 404 → 403 → 400 → 409). */
async function loadTeam(request: FastifyRequest): Promise<void> {
  const teamId = parseId((request.params as { teamId?: unknown }).teamId, 'Team');
  if (!(await repo.findTeam(pool, orgMember(request).orgId, teamId))) throw errors.notFound('Team not found');
  request.teamId = teamId;
}

async function loadTeamTarget(request: FastifyRequest): Promise<void> {
  const userId = parseId((request.params as { userId?: unknown }).userId, 'Team member');
  if (!(await repo.findTeamRole(pool, request.teamId!, userId))) throw errors.notFound('Team member not found');
  request.teamTargetId = userId;
}

/** Team create when `parent_team_id` can't be read: owners, and leads (child teams only). Anyone else → 403. */
async function requireOwnerOrLead(request: FastifyRequest): Promise<void> {
  const access = await callerAccess(request);
  if (access.role !== 'owner' && !isLead(access)) throw errors.forbidden();
}

/** Team member changes: owners, or a lead of this team or one of its ancestors. */
async function requireTeamManager(request: FastifyRequest): Promise<void> {
  if (!service.canManageTeam(await callerAccess(request), request.teamId!)) throw errors.forbidden();
}

function pageQuery(request: FastifyRequest, secret: string, scope: string) {
  const q = (request.query ?? {}) as Record<string, unknown>;
  return { limit: parseLimit(q.limit), after: decodeCursor(secret, scope, q.cursor) };
}

export async function teamRoutes(app: FastifyInstance) {
  const secret = app.secrets.cursorSecret;
  const member = { onRequest: requireAuth, preHandler: loadOrgMember };
  const onTeam = { onRequest: requireAuth, preHandler: [loadOrgMember, loadTeam] };
  const position = (r: { t: string; id: string }) => ({ t: r.t, id: r.id });

  app.post('/orgs/:orgId/teams', member, async (request, reply) => {
    // D-062: when the parent can be read (absent/null = root, or an id string), its 404 and the 403 that depends on
    // it come before any role-only 403 and before field 400s. Unreadable (bad JSON, wrong type): 403 → 400.
    const raw = peekBody(request);
    const parent = peekField(request, 'parent_team_id', idRef.nullable());
    if (raw && (parent || !Object.hasOwn(raw, 'parent_team_id'))) {
      await service.precheckCreateTeam(orgMember(request), await callerAccess(request), parent?.value ?? null);
    } else {
      await requireOwnerOrLead(request);
    }
    const body = parseBody(request, createTeamBody);
    const team = await service.createTeam(orgMember(request), body);
    return reply.code(201).send({ team });
  });

  app.get('/orgs/:orgId/teams', member, async (request) => {
    const { orgId } = orgMember(request);
    const scope = `org:${orgId}:teams`;
    const { limit, after } = pageQuery(request, secret, scope);
    const rows = await service.listTeams(orgId, limit, after);
    return toPage(rows, limit, secret, scope, position, repo.toTeam);
  });

  app.patch('/orgs/:orgId/teams/:teamId', onTeam, async (request) => {
    // D-083: a readable (string) `parent_team_id` is resolved (404) before the owner check (403) and the fields (400).
    const parent = peekField(request, 'parent_team_id', idRef);
    if (parent) await service.precheckParent(orgMember(request).orgId, parent.value);
    await requireRole('owner')(request);
    const body = parseBody(request, patchTeamBody);
    return { team: await service.patchTeam(orgMember(request), request.teamId!, body) };
  });

  // No body: anything sent is ignored (D-050).
  app.delete(
    '/orgs/:orgId/teams/:teamId',
    { onRequest: requireAuth, preHandler: [loadOrgMember, loadTeam, requireRole('owner')] },
    async (request, reply) => {
      await service.deleteTeam(orgMember(request), request.teamId!);
      return reply.code(204).send();
    },
  );

  app.get('/orgs/:orgId/teams/:teamId/members', onTeam, async (request) => {
    const teamId = request.teamId!;
    const scope = `team:${teamId}:members`;
    const { limit, after } = pageQuery(request, secret, scope);
    const rows = await service.listTeamMembers(teamId, limit, after);
    return toPage(rows, limit, secret, scope, position, repo.toTeamMember);
  });

  app.post('/orgs/:orgId/teams/:teamId/members', onTeam, async (request, reply) => {
    // D-062: a readable `user_id` is resolved (404) before the manager check (403); otherwise 403 → 400.
    const user = peekField(request, 'user_id', idRef);
    if (user) {
      await service.precheckAddMember(orgMember(request), await callerAccess(request), request.teamId!, user.value);
    } else {
      await requireTeamManager(request);
    }
    const body = parseBody(request, addTeamMemberBody);
    return reply.code(201).send(await service.addTeamMember(orgMember(request), request.teamId!, body));
  });

  // No body: anything sent is ignored (D-050).
  app.delete(
    '/orgs/:orgId/teams/:teamId/members/:userId',
    { onRequest: requireAuth, preHandler: [loadOrgMember, loadTeam, loadTeamTarget, requireTeamManager] },
    async (request, reply) => {
      await service.removeTeamMember(orgMember(request), request.teamId!, request.teamTargetId!);
      return reply.code(204).send();
    },
  );
}
