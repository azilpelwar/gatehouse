import type { Db } from '../../db/pool.js';
import type { CursorPosition } from '../../lib/pagination.js';
import { toUser, type User } from '../auth/repo.js';
import type { Role } from './schema.js';

export type Org = { id: string; name: string; slug: string; created_at: string };
export type Member = { user: User; role: Role };

type OrgRow = { id: string; name: string; slug: string; created_at: Date };
/** `t` is created_at as Postgres text (microsecond precision), used as the cursor position. */
export type OrgListRow = OrgRow & { role: Role; t: string };
export type MemberRow = { id: string; email: string; name: string; created_at: Date; role: Role; t: string };

export function toOrg(row: OrgRow): Org {
  return { id: row.id, name: row.name, slug: row.slug, created_at: row.created_at.toISOString() };
}

export function toMember(row: Omit<MemberRow, 't'>): Member {
  return { user: toUser(row), role: row.role };
}

/** Throws pg 23505 on `orgs_slug_key` when the slug is taken. */
export async function insertOrg(db: Db, name: string, slug: string): Promise<Org> {
  const { rows } = await db.query<OrgRow>(
    'INSERT INTO orgs (name, slug) VALUES ($1, $2) RETURNING id, name, slug, created_at',
    [name, slug],
  );
  return toOrg(rows[0]!);
}

export async function findOrg(db: Db, orgId: string): Promise<Org | undefined> {
  const { rows } = await db.query<OrgRow>('SELECT id, name, slug, created_at FROM orgs WHERE id = $1', [orgId]);
  return rows[0] ? toOrg(rows[0]) : undefined;
}

/** L1 in the global lock order (D-049): every membership change takes this first. False if the org is gone. */
export async function lockOrg(db: Db, orgId: string): Promise<boolean> {
  const { rowCount } = await db.query('SELECT 1 FROM orgs WHERE id = $1 FOR UPDATE', [orgId]);
  return rowCount === 1;
}

export async function findRole(db: Db, orgId: string, userId: string): Promise<Role | undefined> {
  const { rows } = await db.query<{ role: Role }>('SELECT role FROM memberships WHERE org_id = $1 AND user_id = $2', [
    orgId,
    userId,
  ]);
  return rows[0]?.role;
}

/**
 * L1 in shared form, for writes that insert a row referencing the org (event create). It is the lock the foreign-key
 * check would take anyway (FOR KEY SHARE), taken up front so the order is org → membership, the same as member
 * removal and role changes (L1 FOR UPDATE → membership row). Taking the membership first and letting the FK check
 * lock the org later deadlocks with a concurrent removal (D-059). False if the org is gone.
 */
export async function lockOrgKeyShare(db: Db, orgId: string): Promise<boolean> {
  const { rowCount } = await db.query('SELECT 1 FROM orgs WHERE id = $1 FOR KEY SHARE', [orgId]);
  return rowCount === 1;
}

/**
 * Re-check, inside a write transaction, that the caller is still a member, and keep them one until commit: the row is
 * locked FOR SHARE, so a concurrent removal (DELETE) or role change waits for this transaction. Taken right after the
 * L2 event lock (D-059). Undefined if they were removed while this request waited.
 */
export async function lockMembershipShare(db: Db, orgId: string, userId: string): Promise<Role | undefined> {
  const { rows } = await db.query<{ role: Role }>(
    'SELECT role FROM memberships WHERE org_id = $1 AND user_id = $2 FOR SHARE',
    [orgId, userId],
  );
  return rows[0]?.role;
}

/** The caller's membership as the lock re-check needs it: role, and who last changed that role. */
/**
 * A database snapshot taken when a request arrives, as text (`xmin:xmax:xip,...`). Later compared with
 * `role_changed_xact` to tell whether a role change committed before or after the request arrived (D-019).
 */
export async function currentSnapshot(db: Db): Promise<string> {
  const { rows } = await db.query<{ s: string }>('SELECT pg_current_snapshot()::text AS s');
  return rows[0]!.s;
}

export type CallerMembership = { role: Role; role_changed_by: string | null; changed_after_arrival: boolean };

/**
 * The caller's role, who last changed it, and whether that change committed after `arrival` (a snapshot from
 * currentSnapshot): true when the changing transaction was still running or had not started when the request
 * arrived. A role never changed since migration 016 counts as changed before.
 */
export async function findMembershipAt(
  db: Db,
  orgId: string,
  userId: string,
  arrival: string,
): Promise<CallerMembership | undefined> {
  const { rows } = await db.query<CallerMembership>(
    `SELECT role, role_changed_by,
            (role_changed_xact IS NOT NULL
             AND NOT pg_visible_in_snapshot(role_changed_xact, $3::pg_snapshot)) AS changed_after_arrival
       FROM memberships WHERE org_id = $1 AND user_id = $2`,
    [orgId, userId, arrival],
  );
  return rows[0];
}

export async function findMember(db: Db, orgId: string, userId: string): Promise<Member | undefined> {
  const { rows } = await db.query<Omit<MemberRow, 't'>>(
    `SELECT u.id, u.email, u.name, u.created_at, m.role
       FROM memberships m JOIN users u ON u.id = m.user_id
      WHERE m.org_id = $1 AND m.user_id = $2`,
    [orgId, userId],
  );
  return rows[0] ? toMember(rows[0]) : undefined;
}

export async function countOwners(db: Db, orgId: string): Promise<number> {
  const { rows } = await db.query<{ n: number }>(
    "SELECT count(*)::int AS n FROM memberships WHERE org_id = $1 AND role = 'owner'",
    [orgId],
  );
  return rows[0]!.n;
}

/** Inserts the membership unless the user already has one in this org (whatever the role). False if they did. */
export async function insertMembership(db: Db, orgId: string, userId: string, role: Role): Promise<boolean> {
  const { rowCount } = await db.query(
    `INSERT INTO memberships (org_id, user_id, role) VALUES ($1, $2, $3)
     ON CONFLICT (org_id, user_id) DO NOTHING`,
    [orgId, userId, role],
  );
  return rowCount === 1;
}

/** `changedBy` is the caller making the change; recorded for the lock re-check in PATCH/DELETE (D-019). */
export async function updateRole(db: Db, orgId: string, userId: string, role: Role, changedBy: string): Promise<void> {
  await db.query(
    `UPDATE memberships SET role = $3, role_changed_by = $4, role_changed_xact = pg_current_xact_id()
      WHERE org_id = $1 AND user_id = $2`,
    [orgId, userId, role, changedBy],
  );
}

export async function deleteMembership(db: Db, orgId: string, userId: string): Promise<void> {
  await db.query('DELETE FROM memberships WHERE org_id = $1 AND user_id = $2', [orgId, userId]);
}

/** Orgs the user belongs to, with their role; oldest org first; `limit` rows after `after` (keyset). */
export async function listOrgsForUser(
  db: Db,
  userId: string,
  limit: number,
  after: CursorPosition | undefined,
): Promise<OrgListRow[]> {
  const select = `SELECT o.id, o.name, o.slug, o.created_at, o.created_at::text AS t, m.role
                    FROM memberships m JOIN orgs o ON o.id = m.org_id
                   WHERE m.user_id = $1`;
  const order = 'ORDER BY o.created_at, o.id LIMIT $2';
  const { rows } = after
    ? await db.query<OrgListRow>(`${select} AND (o.created_at, o.id) > ($3::timestamptz, $4::uuid) ${order}`, [
        userId,
        limit,
        after.t,
        after.id,
      ])
    : await db.query<OrgListRow>(`${select} ${order}`, [userId, limit]);
  return rows;
}

/** Members of the org in membership order; `limit` rows after `after` (keyset on (created_at, user_id)). */
export async function listMembers(
  db: Db,
  orgId: string,
  limit: number,
  after: CursorPosition | undefined,
): Promise<MemberRow[]> {
  const select = `SELECT u.id, u.email, u.name, u.created_at, m.role, m.created_at::text AS t
                    FROM memberships m JOIN users u ON u.id = m.user_id
                   WHERE m.org_id = $1`;
  const order = 'ORDER BY m.created_at, m.user_id LIMIT $2';
  const { rows } = after
    ? await db.query<MemberRow>(`${select} AND (m.created_at, m.user_id) > ($3::timestamptz, $4::uuid) ${order}`, [
        orgId,
        limit,
        after.t,
        after.id,
      ])
    : await db.query<MemberRow>(`${select} ${order}`, [orgId, limit]);
  return rows;
}
