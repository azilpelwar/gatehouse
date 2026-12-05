import { z } from 'zod';
import { NO_NUL, noNul } from '../../lib/validate.js';

export const TEAM_ROLES = ['lead', 'member'] as const;
export type TeamRole = (typeof TEAM_ROLES)[number];

/** Teams nest up to 5 levels; a root team is level 1 (Addendum A "Constraints"). */
export const MAX_TEAM_LEVEL = 5;

const name = z
  .string()
  .trim()
  .min(1, 'must not be empty')
  .max(200, 'must be at most 200 characters')
  .refine(noNul, NO_NUL);

/**
 * A reference to another resource in a JSON body (team, user). Any string is accepted here; one that isn't the id
 * of a resource of this org, a malformed UUID included, is a 404 from the service (D-008, D-062). Not a string → 400.
 */
export const idRef = z.string().max(100, 'must be at most 100 characters');

export const createTeamBody = z.strictObject({
  name,
  parent_team_id: idRef.nullable().default(null),
});
export type CreateTeamBody = z.infer<typeof createTeamBody>;

// Either or both; an empty body is a 200 no-op like every other PATCH here (D-023, D-062). null makes it a root team.
export const patchTeamBody = z.strictObject({
  name: name.optional(),
  parent_team_id: idRef.nullable().optional(),
});
export type PatchTeamBody = z.infer<typeof patchTeamBody>;

export const addTeamMemberBody = z.strictObject({
  user_id: idRef,
  role: z.enum(TEAM_ROLES, { error: 'must be "lead" or "member"' }),
});
export type AddTeamMemberBody = z.infer<typeof addTeamMemberBody>;
