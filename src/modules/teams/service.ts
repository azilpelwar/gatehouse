import type pg from 'pg';
import { pool, withTransaction, type Db } from '../../db/pool.js';
import { AppError, errors } from '../../lib/errors.js';
import { isUuid } from '../../lib/ids.js';
import type { CursorPosition } from '../../lib/pagination.js';
import type { OrgMember } from '../../plugins/org-access.js';
import { findMember, findRole, lockMembershipShare } from '../orgs/repo.js';
import { loadAccess, type Access } from './access.js';
import * as repo from './repo.js';
import { MAX_TEAM_LEVEL, type AddTeamMemberBody, type CreateTeamBody, type PatchTeamBody } from './schema.js';

const tooDeep = () =>
  new AppError(400, 'team_too_deep', `Teams nest at most ${MAX_TEAM_LEVEL} levels deep (a root team is level 1)`);
const cycle = () =>
  new AppError(400, 'team_cycle', 'parent_team_id: cannot be the team itself or one of its descendants');
const notEmpty = () =>
  errors.conflict('team_not_empty', 'Move or delete its child teams and events before deleting this team');
const parentNotFound = () => errors.notFound('Parent team not found');

function isFkViolation(err: unknown, ...constraints: string[]): boolean {
  const e = err as { code?: unknown; constraint?: unknown };
  return e.code === '23503' && typeof e.constraint === 'string' && constraints.includes(e.constraint);
}

/** A body reference to a team: unknown, another org's, or not even a UUID → undefined (404, D-062). */
async function findTeamRef(db: Db, orgId: string, ref: string): Promise<repo.Team | undefined> {
  return isUuid(ref) ? repo.findTeam(db, orgId, ref.toLowerCase()) : undefined;
}

/**
 * Start of every team write (D-063): the org row FOR NO KEY UPDATE (one team change at a time per org), then the
 * caller's membership FOR SHARE, re-checked because the route read it before the lock. Removed meanwhile → 404.
 * Returns the caller's access as of now.
 */
async function lockTeamsAsCaller(client: pg.PoolClient, caller: OrgMember): Promise<Access> {
  if (!(await repo.lockOrgForTeams(client, caller.orgId))) throw errors.notFound('Org not found');
  const role = await lockMembershipShare(client, caller.orgId, caller.userId);
  if (!role) throw errors.notFound('Org not found');
  return loadAccess(client, caller.orgId, caller.userId, role);
}

/** Owners anywhere; a lead in any team of their subtree (Addendum A "Managing teams"). */
export function canManageTeam(access: Access, teamId: string): boolean {
  return access.role === 'owner' || access.led.has(teamId);
}

async function requireTeam(client: pg.PoolClient, orgId: string, teamId: string): Promise<repo.Team> {
  const team = await repo.findTeam(client, orgId, teamId);
  if (!team) throw errors.notFound('Team not found');
  return team;
}

// ---- Teams ----

/**
 * Root teams: owners only. Child teams: owners, or a lead of the parent or of any of its ancestors.
 * Errors after the route's checks: 404 (parent) → 403 → 400 team_too_deep.
 */
export async function createTeam(caller: OrgMember, body: CreateTeamBody): Promise<repo.Team> {
  return withTransaction(async (client) => {
    const access = await lockTeamsAsCaller(client, caller);
    if (body.parent_team_id === null) {
      if (access.role !== 'owner') throw errors.forbidden('Only an org owner can create a root team');
      return repo.insertTeam(client, caller.orgId, body.name, null);
    }
    const parent = await findTeamRef(client, caller.orgId, body.parent_team_id);
    if (!parent) throw parentNotFound();
    if (!canManageTeam(access, parent.id)) throw errors.forbidden();
    if ((await repo.teamLevel(client, parent.id)) + 1 > MAX_TEAM_LEVEL) throw tooDeep();
    return repo.insertTeam(client, caller.orgId, body.name, parent.id);
  });
}

export function listTeams(orgId: string, limit: number, after: CursorPosition | undefined) {
  return repo.listTeams(pool, orgId, limit + 1, after);
}

/** Owner only. After the route's checks: 404 (parent) → 400 team_cycle → 400 team_too_deep. */
export async function patchTeam(caller: OrgMember, teamId: string, body: PatchTeamBody): Promise<repo.Team> {
  return withTransaction(async (client) => {
    const access = await lockTeamsAsCaller(client, caller);
    const team = await requireTeam(client, caller.orgId, teamId);
    if (access.role !== 'owner') throw errors.forbidden();
    let parentId = team.parent_team_id;
    if (body.parent_team_id !== undefined && body.parent_team_id !== null) {
      const parent = await findTeamRef(client, caller.orgId, body.parent_team_id);
      if (!parent) throw parentNotFound();
      const below = await repo.subtree(client, team.id);
      if (below.some((t) => t.id === parent.id)) throw cycle();
      const height = Math.max(...below.map((t) => t.depth));
      if ((await repo.teamLevel(client, parent.id)) + height > MAX_TEAM_LEVEL) throw tooDeep();
      parentId = parent.id;
    } else if (body.parent_team_id === null) {
      parentId = null; // a root: its subtree was at most 5 deep already, so it still fits
    }
    if (body.name === undefined && body.parent_team_id === undefined) return team;
    return repo.updateTeam(client, team.id, body.name ?? team.name, parentId);
  });
}

/** Owner only. 409 team_not_empty while it has child teams or events (any status); memberships go with it. */
export async function deleteTeam(caller: OrgMember, teamId: string): Promise<void> {
  try {
    await withTransaction(async (client) => {
      const access = await lockTeamsAsCaller(client, caller);
      const team = await requireTeam(client, caller.orgId, teamId);
      if (access.role !== 'owner') throw errors.forbidden();
      if (await repo.hasChildrenOrEvents(client, team.id)) throw notEmpty();
      await repo.deleteTeam(client, team.id);
    });
  } catch (err) {
    // An event created with this team_id committed while we waited for its foreign-key lock.
    if (isFkViolation(err, 'events_team_fkey', 'teams_parent_fkey')) throw notEmpty();
    throw err;
  }
}

// ---- Team members ----

export function listTeamMembers(teamId: string, limit: number, after: CursorPosition | undefined) {
  return repo.listTeamMembers(pool, teamId, limit + 1, after);
}

/** Leads only: never a user's first team, and only a user already in a team of the lead's subtree. */
async function checkLeadMayAdd(db: Db, caller: OrgMember, access: Access, teamId: string, userId: string) {
  if (access.role === 'owner') return;
  if ((await repo.countUserTeams(db, caller.orgId, userId)) === 0) {
    throw errors.forbidden('Only an org owner can add a user to their first team');
  }
  // The lead's authority over this team comes from the highest team they lead on its path to the root.
  const [top] = await repo.leadAncestors(db, teamId, caller.userId);
  const scope = top ? (await repo.subtree(db, top)).map((t) => t.id) : [];
  if (!(await repo.inAnyTeam(db, userId, scope))) {
    throw errors.forbidden('A lead can only add users who are already in a team of their subtree');
  }
}

// ---- Pre-checks (D-062) ----
// Routes run these on the raw body, before field validation, when the reference can be read: tenant-scoped existence
// (404) and authorization (403) come before unrelated 400s. They read without locks; the write re-checks everything
// under the team tree lock.

/** POST /teams: `parent` undefined or null = a root (owners only); a string = 404 unless a team of this org, 403
 * unless the caller may create under it. */
export async function precheckCreateTeam(caller: OrgMember, access: Access, parent: string | null): Promise<void> {
  if (parent === null) {
    if (access.role !== 'owner') throw errors.forbidden('Only an org owner can create a root team');
    return;
  }
  const team = await findTeamRef(pool, caller.orgId, parent);
  if (!team) throw parentNotFound();
  if (!canManageTeam(access, team.id)) throw errors.forbidden();
}

/** PATCH /teams/{id} with a string `parent_team_id`: 404 unless a team of this org. */
export async function precheckParent(orgId: string, parent: string): Promise<void> {
  if (!(await findTeamRef(pool, orgId, parent))) throw parentNotFound();
}

/**
 * POST /teams/{id}/members with a string `user_id`: 404 unless an org member, then 403 unless the caller manages the
 * team, then the lead limits (403).
 */
export async function precheckAddMember(
  caller: OrgMember,
  access: Access,
  teamId: string,
  userRef: string,
): Promise<void> {
  const userId = isUuid(userRef) ? userRef.toLowerCase() : undefined;
  if (!userId || !(await findRole(pool, caller.orgId, userId)))
    throw errors.notFound('No org member with this user_id');
  if (!canManageTeam(access, teamId)) throw errors.forbidden();
  await checkLeadMayAdd(pool, caller, access, teamId, userId);
}

/**
 * Owners: anyone who is an org member, into any team. Leads: only into a team of their subtree, and only a user who
 * is already in a team of that subtree (so never their first team). After the route's checks (404 team → 403 → 400):
 * 404 (not an org member, rule 1) → 403 (lead limits) → 409 already_member (whatever the role).
 */
export async function addTeamMember(
  caller: OrgMember,
  teamId: string,
  body: AddTeamMemberBody,
): Promise<{ team_id: string; user: repo.TeamMember['user']; role: repo.TeamMember['role'] }> {
  return withTransaction(async (client) => {
    const access = await lockTeamsAsCaller(client, caller);
    const team = await requireTeam(client, caller.orgId, teamId);
    if (!canManageTeam(access, team.id)) throw errors.forbidden();
    const userId = isUuid(body.user_id) ? body.user_id.toLowerCase() : undefined;
    if (!userId || !(await repo.lockMemberAccess(client, caller.orgId, userId))) {
      throw errors.notFound('No org member with this user_id');
    }
    await checkLeadMayAdd(client, caller, access, team.id, userId);
    if (!(await repo.insertTeamMembership(client, caller.orgId, team.id, userId, body.role))) {
      throw errors.conflict('already_member', 'This user is already a member of the team');
    }
    const member = await findMember(client, caller.orgId, userId);
    return { team_id: team.id, user: member!.user, role: body.role };
  });
}

/**
 * Owners anywhere; leads in their subtree, but never a user's last team (that would widen the user's access to every
 * event, rule 3). After the route's 404s: 403 → 403 (last team).
 */
export async function removeTeamMember(caller: OrgMember, teamId: string, userId: string): Promise<void> {
  await withTransaction(async (client) => {
    const access = await lockTeamsAsCaller(client, caller);
    const team = await requireTeam(client, caller.orgId, teamId);
    if (!(await repo.findTeamRole(client, team.id, userId))) throw errors.notFound('Team member not found');
    if (!canManageTeam(access, team.id)) throw errors.forbidden();
    await repo.lockMemberAccess(client, caller.orgId, userId);
    if (access.role !== 'owner' && (await repo.countUserTeams(client, caller.orgId, userId)) <= 1) {
      throw errors.forbidden('Only an org owner can remove a user from their last team');
    }
    await repo.deleteTeamMembership(client, team.id, userId);
  });
}
