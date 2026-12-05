import type { FastifyRequest } from 'fastify';
import { pool } from '../db/pool.js';
import { errors } from '../lib/errors.js';
import { parseId } from '../lib/ids.js';
import { findRole } from '../modules/orgs/repo.js';
import type { Role } from '../modules/orgs/schema.js';

export type OrgMember = { orgId: string; userId: string; role: Role };

declare module 'fastify' {
  interface FastifyRequest {
    /** Set by loadOrgMember: the caller's membership in the org named by `:orgId`. */
    orgMember?: OrgMember;
  }
}

/**
 * preHandler for every route under `/api/orgs/:orgId` (after requireAuth). A caller who isn't a member, an unknown
 * org and a malformed id all get the same 404 (SPEC:67, D-008), before any role or body check (D-009).
 */
export async function loadOrgMember(request: FastifyRequest): Promise<void> {
  const orgId = parseId((request.params as { orgId?: unknown }).orgId, 'Org');
  const userId = request.user.sub;
  const role = await findRole(pool, orgId, userId);
  if (!role) throw errors.notFound('Org not found');
  request.orgMember = { orgId, userId, role };
}

/** preHandler after loadOrgMember: a member without one of these roles gets 403 forbidden. */
export function requireRole(...roles: Role[]) {
  return async (request: FastifyRequest): Promise<void> => {
    if (!roles.includes(orgMember(request).role)) throw errors.forbidden();
  };
}

export function orgMember(request: FastifyRequest): OrgMember {
  if (!request.orgMember) throw new Error('loadOrgMember must run before this handler');
  return request.orgMember;
}
