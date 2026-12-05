import type pg from 'pg';
import { pool, withTransaction } from '../../db/pool.js';
import { errors } from '../../lib/errors.js';
import type { CursorPosition } from '../../lib/pagination.js';
import { findUserByEmail, toUser } from '../auth/repo.js';
import * as repo from './repo.js';
import type { AddMemberBody, CreateOrgBody, Role } from './schema.js';

function isUniqueViolation(err: unknown, constraint: string): boolean {
  const e = err as { code?: unknown; constraint?: unknown };
  return e.code === '23505' && e.constraint === constraint;
}

const lastOwner = () => errors.conflict('last_owner', 'An org must keep at least one owner');

/** Creates the org and makes the caller its owner, in one transaction. */
export async function createOrg(userId: string, body: CreateOrgBody): Promise<repo.Org> {
  try {
    return await withTransaction(async (client) => {
      const org = await repo.insertOrg(client, body.name, body.slug);
      await repo.insertMembership(client, org.id, userId, 'owner');
      return org;
    });
  } catch (err) {
    if (isUniqueViolation(err, 'orgs_slug_key')) throw errors.conflict('slug_taken', 'This slug is already taken');
    throw err;
  }
}

export async function getOrg(orgId: string): Promise<repo.Org> {
  const org = await repo.findOrg(pool, orgId);
  if (!org) throw errors.notFound('Org not found');
  return org;
}

/** Repos return `limit` rows; toPage needs one extra to know whether a next page exists. */
export function listMyOrgs(userId: string, limit: number, after: CursorPosition | undefined) {
  return repo.listOrgsForUser(pool, userId, limit + 1, after);
}

export function listMembers(orgId: string, limit: number, after: CursorPosition | undefined) {
  return repo.listMembers(pool, orgId, limit + 1, after);
}

/**
 * Start of every membership change: lock the org row (L1, D-049), then re-check the caller, whose role was read
 * before the lock and may have changed meanwhile. Not a member any more → 404; no longer owner → 403.
 */
async function lockOrgAsOwner(client: pg.PoolClient, orgId: string, callerId: string): Promise<void> {
  if (!(await repo.lockOrg(client, orgId))) throw errors.notFound('Org not found');
  const role = await repo.findRole(client, orgId, callerId);
  if (!role) throw errors.notFound('Org not found');
  if (role !== 'owner') throw errors.forbidden();
}

/** 404 for an unknown email, 409 already_member whatever the role (SPEC:149). */
/** POST /orgs/{id}/members with a readable `email`: 404 unless a user has it (read without locks; addMember re-checks). */
export async function precheckAddMember(email: string): Promise<void> {
  if (!(await findUserByEmail(pool, email))) throw errors.notFound('No user with this email');
}

export async function addMember(orgId: string, callerId: string, body: AddMemberBody): Promise<repo.Member> {
  return withTransaction(async (client) => {
    await lockOrgAsOwner(client, orgId, callerId);
    const user = await findUserByEmail(client, body.email);
    if (!user) throw errors.notFound('No user with this email');
    if (!(await repo.insertMembership(client, orgId, user.id, body.role))) {
      throw errors.conflict('already_member', 'This user is already a member of the org');
    }
    return { user: toUser(user), role: body.role };
  });
}

/**
 * The loser of a mutual demotion (SPEC:150): the caller is no longer an owner because the target demoted them, and
 * that demotion committed after this request arrived (`arrival`, D-019). The caller and the target were both owners
 * with both requests in flight, so the caller's request is the one that lost the race, not a request from a former
 * owner. A demotion that committed before the request arrived, or one made by anyone else, does not count.
 */
function lostMutualDemotion(caller: repo.CallerMembership, callerId: string, targetId: string): boolean {
  return (
    caller.role !== 'owner' &&
    caller.role_changed_by === targetId &&
    callerId !== targetId &&
    caller.changed_after_arrival
  );
}

/**
 * Pre-lock role check for PATCH/DELETE on a member (D-019), after the caller's membership (404) and the target
 * (404) were found. `role` is the caller's role as loadOrgMember read it. Owners pass. A non-owner gets 403 unless
 * they lost a mutual demotion and the request is itself a valid demotion or removal (`demotesOrRemoves`): that one
 * goes on to the lock, where it gets 409 last_owner if it would leave no owner, else 403.
 */
export async function allowTargetAction(
  orgId: string,
  callerId: string,
  role: Role,
  targetId: string,
  arrival: string,
  demotesOrRemoves: boolean,
): Promise<void> {
  if (role === 'owner') return;
  if (demotesOrRemoves) {
    const caller = await repo.findMembershipAt(pool, orgId, callerId, arrival);
    if (caller && lostMutualDemotion(caller, callerId, targetId)) return;
  }
  throw errors.forbidden();
}

/**
 * Under the org lock, re-checks in this order (D-019):
 * 1. caller still a member, else 404: someone removed them while they waited (SPEC:67);
 * 2. target still a member, else 404;
 * 3. caller still an owner, else 403, with one exception: the caller lost a mutual demotion (lostMutualDemotion:
 *    demoted by the target in a transaction that committed after this request arrived) and the change would leave
 *    the org without an owner → 409 last_owner (SPEC:150);
 * 4. last owner → 409 last_owner.
 */
async function lockTarget(
  client: pg.PoolClient,
  orgId: string,
  callerId: string,
  arrival: string,
  targetId: string,
  leavesOwnership: boolean,
): Promise<repo.Member> {
  if (!(await repo.lockOrg(client, orgId))) throw errors.notFound('Org not found');
  const caller = await repo.findMembershipAt(client, orgId, callerId, arrival);
  if (!caller) throw errors.notFound('Org not found');
  const target = await repo.findMember(client, orgId, targetId);
  if (!target) throw errors.notFound('Member not found');
  const wouldLeaveNoOwner = async () =>
    target.role === 'owner' && leavesOwnership && (await repo.countOwners(client, orgId)) <= 1;
  if (caller.role !== 'owner') {
    if (lostMutualDemotion(caller, callerId, targetId) && (await wouldLeaveNoOwner())) throw lastOwner();
    throw errors.forbidden();
  }
  if (await wouldLeaveNoOwner()) throw lastOwner();
  return target;
}

/** `arrival`: the snapshot taken when the request arrived (repo.currentSnapshot), before any other check. */
export async function changeRole(
  orgId: string,
  callerId: string,
  arrival: string,
  targetId: string,
  role: Role,
): Promise<repo.Member> {
  return withTransaction(async (client) => {
    const target = await lockTarget(client, orgId, callerId, arrival, targetId, role !== 'owner');
    if (target.role !== role) await repo.updateRole(client, orgId, targetId, role, callerId);
    return { user: target.user, role };
  });
}

export async function removeMember(orgId: string, callerId: string, arrival: string, targetId: string): Promise<void> {
  await withTransaction(async (client) => {
    await lockTarget(client, orgId, callerId, arrival, targetId, true);
    await repo.deleteMembership(client, orgId, targetId);
  });
}
