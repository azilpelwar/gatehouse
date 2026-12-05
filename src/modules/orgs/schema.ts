import { z } from 'zod';
import { NO_NUL, noNul } from '../../lib/validate.js';
import { email } from '../auth/schema.js';

export const ROLES = ['owner', 'staff'] as const;
export type Role = (typeof ROLES)[number];

const role = z.enum(ROLES, { error: 'must be "owner" or "staff"' });

// SPEC:148: lowercase letters, digits and hyphens, 3–40 characters. Uppercase is rejected, not lowercased (D-018).
const slug = z.string().regex(/^[a-z0-9-]{3,40}$/, 'must be 3–40 lowercase letters, digits or hyphens');

export const createOrgBody = z.strictObject({
  name: z.string().trim().min(1, 'must not be empty').max(200, 'must be at most 200 characters').refine(noNul, NO_NUL),
  slug,
});
export type CreateOrgBody = z.infer<typeof createOrgBody>;

export const addMemberBody = z.strictObject({ email, role });
export type AddMemberBody = z.infer<typeof addMemberBody>;

export const patchMemberBody = z.strictObject({ role });
export type PatchMemberBody = z.infer<typeof patchMemberBody>;
