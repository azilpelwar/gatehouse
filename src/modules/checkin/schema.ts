import { z } from 'zod';
import { NO_NUL, noNul } from '../../lib/validate.js';

// ---- Check-in, attendees, CSV export (docs/API.md "Check-in, attendees, CSV, covers") ----

/** POST .../check-in. Strict (D-050): any other field is a 400. Codes are opaque here: any 1–200 char string. */
export const checkInBody = z.strictObject({
  code: z.string().min(1, 'must not be empty').max(200, 'must be at most 200 characters').refine(noNul, NO_NUL),
});
export type CheckInBody = z.infer<typeof checkInBody>;

/** GET .../attendees query (pagination is parsed separately). Unknown params are ignored (D-050). */
export const attendeesQuery = z.object({
  q: z.string().max(200, 'must be at most 200 characters').refine(noNul, NO_NUL).optional(),
});
