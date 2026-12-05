import { z } from 'zod';
import { NO_NUL, noNul } from '../../lib/validate.js';

// Lowercasing can lengthen a string ('İ' → 'i̇'); the lowercased form is what we store and key on, so cap that too.
const lowerFits = (s: string) => s.toLowerCase().length <= 254;
const LOWER_TOO_LONG = 'must be at most 254 characters';
// Lone UTF-16 surrogates are encoded as U+FFFD before hashing, so distinct inputs would hash alike: reject them.
const wellFormed = (s: string) => !/\p{Cs}/u.test(s);
const NOT_WELL_FORMED = 'must be valid Unicode text';

// Field limits: SPEC:143 (password 10–1,024 chars), D-011 (email 254), D-013 (email stored trimmed), name 1–200.
/** A well-formed email, trimmed (D-013). Also used where a user is looked up by email (add member). */
export const email = z
  .string()
  .trim()
  .max(254, 'must be at most 254 characters')
  .refine(noNul, NO_NUL)
  .refine(lowerFits, LOWER_TOO_LONG)
  .pipe(z.email('must be a valid email address'));

export const registerBody = z.strictObject({
  email,
  password: z
    .string()
    .min(10, 'must be at least 10 characters')
    .max(1024, 'must be at most 1024 characters')
    .refine(wellFormed, NOT_WELL_FORMED),
  name: z.string().trim().min(1, 'must not be empty').max(200, 'must be at most 200 characters').refine(noNul, NO_NUL),
});
export type RegisterBody = z.infer<typeof registerBody>;

// Login only checks types and size: any other email or password is an ordinary failed login (401), D-016.
export const loginBody = z.strictObject({
  email: z
    .string()
    .trim()
    .min(1, 'is required')
    .max(254, 'must be at most 254 characters')
    .refine(noNul, NO_NUL)
    .refine(lowerFits, LOWER_TOO_LONG),
  password: z.string().max(1024, 'must be at most 1024 characters'),
});
export type LoginBody = z.infer<typeof loginBody>;
