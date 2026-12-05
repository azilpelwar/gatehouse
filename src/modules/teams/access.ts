import type { Db } from '../../db/pool.js';
import type { Role } from '../orgs/schema.js';
import { coveredTeams } from './repo.js';

/**
 * What a member may see and do with the org's events under CR-1 (Addendum A "Permission rules"):
 * - owners: everything (rule 2), whatever teams they are in;
 * - staff in no team: every event (rule 3);
 * - staff in at least one team: only events they *cover* — no team, or a team in the subtree of one of theirs (rule 4);
 * - a *lead* additionally refunds, reads the ledger and manages webhooks for events they *lead* — a team in the subtree
 *   of a team where they are `lead` (rule 5). Nobody leads an event with no team.
 *
 * Every org-scoped route that takes an event (or something inside one) uses `canSee` → 404, and every org-wide list
 * of events, orders, attendees or ledger entries filters with `eventTeamFilter` (rule 8).
 */
export type Access = {
  role: Role;
  /** Teams whose events the caller covers; null = every event of the org. */
  covered: ReadonlySet<string> | null;
  /** Teams whose events the caller leads (empty for owners: they need no lead rights). */
  led: ReadonlySet<string>;
};

export const OWNER_ACCESS = (role: Role): Access => ({ role, covered: null, led: new Set() });

/** One query for staff, none for owners. Inside a write, call it after locking the caller's membership (L2m). */
export async function loadAccess(db: Db, orgId: string, userId: string, role: Role): Promise<Access> {
  if (role === 'owner') return OWNER_ACCESS(role);
  const rows = await coveredTeams(db, orgId, userId);
  if (rows.length === 0) return { role, covered: null, led: new Set() };
  return {
    role,
    covered: new Set(rows.map((r) => r.id)),
    led: new Set(rows.filter((r) => r.lead).map((r) => r.id)),
  };
}

/** The caller may see and manage an event with this team (rule 4); otherwise it is 404 for them (rule 8). */
export function canSee(access: Access, eventTeamId: string | null): boolean {
  return access.covered === null || eventTeamId === null || access.covered.has(eventTeamId);
}

/** The caller leads an event with this team. Owners are not "leads"; check the role separately. */
export function leads(access: Access, eventTeamId: string | null): boolean {
  return eventTeamId !== null && access.led.has(eventTeamId);
}

/** True if the caller is `lead` of at least one team (its subtree is non-empty). */
export function isLead(access: Access): boolean {
  return access.led.size > 0;
}

/**
 * SQL filter for lists of the org's events (and of things inside them): null = no filter, otherwise the caller sees
 * rows whose event has `team_id IS NULL OR team_id = ANY(<this array>)`.
 */
export function eventTeamFilter(access: Access): string[] | null {
  return access.covered === null ? null : [...access.covered];
}

/** Lead-only lists (ledger, later): rows whose event team is one of these. Null = owner, no filter. */
export function ledTeamFilter(access: Access): string[] | null {
  return access.role === 'owner' ? null : [...access.led];
}
