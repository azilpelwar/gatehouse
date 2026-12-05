import type { Db } from '../../db/pool.js';
import type { CursorPosition } from '../../lib/pagination.js';
import { toUser, type User } from '../auth/repo.js';
import type { TeamRole } from './schema.js';

export type Team = { id: string; org_id: string; name: string; parent_team_id: string | null; created_at: string };
export type TeamMember = { user: User; role: TeamRole };

type TeamRow = { id: string; org_id: string; name: string; parent_team_id: string | null; created_at: Date };
/** `t` is created_at as Postgres text (microsecond precision), used as the cursor position. */
export type TeamListRow = TeamRow & { t: string };
export type TeamMemberRow = { id: string; email: string; name: string; created_at: Date; role: TeamRole; t: string };

const TEAM_COLS = 'id, org_id, name, parent_team_id, created_at';

export function toTeam(row: TeamRow): Team {
  return {
    id: row.id,
    org_id: row.org_id,
    name: row.name,
    parent_team_id: row.parent_team_id,
    created_at: row.created_at.toISOString(),
  };
}

export function toTeamMember(row: Omit<TeamMemberRow, 't'>): TeamMember {
  return { user: toUser(row), role: row.role };
}

// ---- Teams ----

export async function findTeam(db: Db, orgId: string, teamId: string): Promise<Team | undefined> {
  const { rows } = await db.query<TeamRow>(`SELECT ${TEAM_COLS} FROM teams WHERE id = $1 AND org_id = $2`, [
    teamId,
    orgId,
  ]);
  return rows[0] ? toTeam(rows[0]) : undefined;
}

/**
 * The team tree lock: every change to an org's teams or team memberships takes the org row FOR NO KEY UPDATE first, so
 * they run one at a time per org (cycle, depth and first/last-team checks stay true until commit). It conflicts with
 * member changes (FOR UPDATE, same L1 position) and webhook create, but not with the FOR KEY SHARE that event create
 * and foreign-key checks take (D-063). False if the org is gone.
 */
export async function lockOrgForTeams(db: Db, orgId: string): Promise<boolean> {
  const { rowCount } = await db.query('SELECT 1 FROM orgs WHERE id = $1 FOR NO KEY UPDATE', [orgId]);
  return rowCount === 1;
}

export async function insertTeam(db: Db, orgId: string, name: string, parentId: string | null): Promise<Team> {
  const { rows } = await db.query<TeamRow>(
    `INSERT INTO teams (org_id, name, parent_team_id) VALUES ($1, $2, $3) RETURNING ${TEAM_COLS}`,
    [orgId, name, parentId],
  );
  return toTeam(rows[0]!);
}

export async function updateTeam(db: Db, teamId: string, name: string, parentId: string | null): Promise<Team> {
  const { rows } = await db.query<TeamRow>(
    `UPDATE teams SET name = $2, parent_team_id = $3 WHERE id = $1 RETURNING ${TEAM_COLS}`,
    [teamId, name, parentId],
  );
  return toTeam(rows[0]!);
}

/** Throws pg 23503 (teams_parent_fkey / events_team_fkey) if a child team or an event appeared meanwhile. */
export async function deleteTeam(db: Db, teamId: string): Promise<void> {
  await db.query('DELETE FROM teams WHERE id = $1', [teamId]);
}

export async function hasChildrenOrEvents(db: Db, teamId: string): Promise<boolean> {
  const { rows } = await db.query<{ busy: boolean }>(
    `SELECT EXISTS (SELECT 1 FROM teams WHERE parent_team_id = $1)
         OR EXISTS (SELECT 1 FROM events WHERE team_id = $1) AS busy`,
    [teamId],
  );
  return rows[0]!.busy;
}

/** Level of a team: 1 for a root, parent's level + 1 otherwise. */
export async function teamLevel(db: Db, teamId: string): Promise<number> {
  const { rows } = await db.query<{ n: number }>(
    `WITH RECURSIVE up(id, parent) AS (
       SELECT id, parent_team_id FROM teams WHERE id = $1
       UNION
       SELECT t.id, t.parent_team_id FROM teams t JOIN up ON t.id = up.parent
     )
     SELECT count(*)::int AS n FROM up`,
    [teamId],
  );
  return rows[0]!.n;
}

/** Ids of the team and all its descendants, each with its distance below the team (the team itself is 1). */
export async function subtree(db: Db, teamId: string): Promise<{ id: string; depth: number }[]> {
  const { rows } = await db.query<{ id: string; depth: number }>(
    `WITH RECURSIVE down(id, depth) AS (
       SELECT id, 1 FROM teams WHERE id = $1
       UNION
       SELECT t.id, down.depth + 1 FROM teams t JOIN down ON t.parent_team_id = down.id WHERE down.depth < 10
     )
     SELECT id, depth FROM down`,
    [teamId],
  );
  return rows;
}

export async function listTeams(
  db: Db,
  orgId: string,
  limit: number,
  after: CursorPosition | undefined,
): Promise<TeamListRow[]> {
  const select = `SELECT ${TEAM_COLS}, created_at::text AS t FROM teams WHERE org_id = $1`;
  const order = 'ORDER BY created_at, id LIMIT $2';
  const { rows } = after
    ? await db.query<TeamListRow>(`${select} AND (created_at, id) > ($3::timestamptz, $4::uuid) ${order}`, [
        orgId,
        limit,
        after.t,
        after.id,
      ])
    : await db.query<TeamListRow>(`${select} ${order}`, [orgId, limit]);
  return rows;
}

// ---- Team memberships ----

export async function findTeamRole(db: Db, teamId: string, userId: string): Promise<TeamRole | undefined> {
  const { rows } = await db.query<{ role: TeamRole }>(
    'SELECT role FROM team_memberships WHERE team_id = $1 AND user_id = $2',
    [teamId, userId],
  );
  return rows[0]?.role;
}

/** Number of teams of this org the user belongs to. */
export async function countUserTeams(db: Db, orgId: string, userId: string): Promise<number> {
  const { rows } = await db.query<{ n: number }>(
    'SELECT count(*)::int AS n FROM team_memberships WHERE org_id = $1 AND user_id = $2',
    [orgId, userId],
  );
  return rows[0]!.n;
}

/** True if the user belongs to at least one of these teams. */
export async function inAnyTeam(db: Db, userId: string, teamIds: string[]): Promise<boolean> {
  const { rowCount } = await db.query(
    'SELECT 1 FROM team_memberships WHERE user_id = $1 AND team_id = ANY ($2::uuid[]) LIMIT 1',
    [userId, teamIds],
  );
  return (rowCount ?? 0) > 0;
}

/** Inserts unless the user is already in the team (whatever the role). False if they were. */
export async function insertTeamMembership(
  db: Db,
  orgId: string,
  teamId: string,
  userId: string,
  role: TeamRole,
): Promise<boolean> {
  const { rowCount } = await db.query(
    `INSERT INTO team_memberships (org_id, team_id, user_id, role) VALUES ($1, $2, $3, $4)
     ON CONFLICT (team_id, user_id) DO NOTHING`,
    [orgId, teamId, userId, role],
  );
  return rowCount === 1;
}

export async function deleteTeamMembership(db: Db, teamId: string, userId: string): Promise<boolean> {
  const { rowCount } = await db.query('DELETE FROM team_memberships WHERE team_id = $1 AND user_id = $2', [
    teamId,
    userId,
  ]);
  return rowCount === 1;
}

export async function listTeamMembers(
  db: Db,
  teamId: string,
  limit: number,
  after: CursorPosition | undefined,
): Promise<TeamMemberRow[]> {
  const select = `SELECT u.id, u.email, u.name, u.created_at, tm.role, tm.created_at::text AS t
                    FROM team_memberships tm JOIN users u ON u.id = tm.user_id
                   WHERE tm.team_id = $1`;
  const order = 'ORDER BY tm.created_at, tm.user_id LIMIT $2';
  const { rows } = after
    ? await db.query<TeamMemberRow>(
        `${select} AND (tm.created_at, tm.user_id) > ($3::timestamptz, $4::uuid) ${order}`,
        [teamId, limit, after.t, after.id],
      )
    : await db.query<TeamMemberRow>(`${select} ${order}`, [teamId, limit]);
  return rows;
}

/**
 * Locks a member's org membership row FOR NO KEY UPDATE: their "access lock". Event writes hold it FOR SHARE while
 * they check and use the caller's team access (D-059, D-064), so a change to someone's teams waits for their in-flight
 * writes, and writes that start later see the new teams. False if they aren't an org member.
 */
export async function lockMemberAccess(db: Db, orgId: string, userId: string): Promise<boolean> {
  const { rowCount } = await db.query(
    'SELECT 1 FROM memberships WHERE org_id = $1 AND user_id = $2 FOR NO KEY UPDATE',
    [orgId, userId],
  );
  return rowCount === 1;
}

// ---- Access ----

/**
 * Every team the user covers (the subtree of each team they belong to) and, among those, the ones they lead (the
 * subtree of each team where they are `lead`). Empty when they belong to no team of the org.
 */
export async function coveredTeams(db: Db, orgId: string, userId: string): Promise<{ id: string; lead: boolean }[]> {
  const { rows } = await db.query<{ id: string; lead: boolean }>(
    `WITH RECURSIVE sub(id, lead, depth) AS (
       SELECT team_id, role = 'lead', 1 FROM team_memberships WHERE org_id = $1 AND user_id = $2
       UNION
       SELECT t.id, sub.lead, sub.depth + 1 FROM teams t JOIN sub ON t.parent_team_id = sub.id WHERE sub.depth < 10
     )
     SELECT id, bool_or(lead) AS lead FROM sub GROUP BY id`,
    [orgId, userId],
  );
  return rows;
}

/** The teams where the user is `lead` that are the team itself or one of its ancestors, highest first. */
export async function leadAncestors(db: Db, teamId: string, userId: string): Promise<string[]> {
  const { rows } = await db.query<{ id: string }>(
    `WITH RECURSIVE up(id, parent, dist) AS (
       SELECT id, parent_team_id, 0 FROM teams WHERE id = $1
       UNION
       SELECT t.id, t.parent_team_id, up.dist + 1 FROM teams t JOIN up ON t.id = up.parent WHERE up.dist < 10
     )
     SELECT up.id FROM up JOIN team_memberships tm ON tm.team_id = up.id AND tm.user_id = $2 AND tm.role = 'lead'
      ORDER BY up.dist DESC`,
    [teamId, userId],
  );
  return rows.map((r) => r.id);
}

/** True if the user is `lead` of at least one team of the org. */
export async function leadsAnyTeam(db: Db, orgId: string, userId: string): Promise<boolean> {
  const { rowCount } = await db.query(
    "SELECT 1 FROM team_memberships WHERE org_id = $1 AND user_id = $2 AND role = 'lead' LIMIT 1",
    [orgId, userId],
  );
  return (rowCount ?? 0) > 0;
}

/** The team and all its ancestors (its path to the root). */
async function teamPath(db: Db, teamId: string): Promise<string[]> {
  const { rows } = await db.query<{ id: string }>(
    `WITH RECURSIVE up(id, parent, dist) AS (
       SELECT id, parent_team_id, 0 FROM teams WHERE id = $1
       UNION
       SELECT t.id, t.parent_team_id, up.dist + 1 FROM teams t JOIN up ON t.id = up.parent WHERE up.dist < 10
     )
     SELECT id FROM up ORDER BY id`,
    [teamId],
  );
  return rows.map((r) => r.id);
}

/**
 * L2c (D-064): locks the team's path to the root FOR SHARE, so no team on it can be moved (PATCH parent_team_id
 * updates that row) or deleted until this write commits. Whether a user covers or leads an event depends only on
 * the event team's path plus the user's team memberships (held by L2m/L2t), so with this lock the access a write
 * checks stays true until it commits. A move that committed before the lock may have changed the path; it is re-read
 * and the new rows locked until it is stable. Shares don't conflict with each other, and team rows are only taken
 * exclusively one at a time per org (moves are serialised by the org lock, D-063), so this can't deadlock.
 * Call it before loading the caller's access. No-op for an unknown team.
 */
export async function lockTeamPath(db: Db, teamId: string): Promise<void> {
  const locked = new Set<string>();
  for (let round = 0; round < 10; round++) {
    const path = await teamPath(db, teamId);
    const missing = path.filter((id) => !locked.has(id));
    if (missing.length === 0) return;
    await db.query('SELECT 1 FROM teams WHERE id = ANY ($1::uuid[]) ORDER BY id FOR SHARE', [missing]);
    for (const id of missing) locked.add(id);
  }
  throw new Error('team path did not settle');
}
