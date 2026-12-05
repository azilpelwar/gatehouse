import { z } from 'zod';
import { NO_NUL, noNul } from '../../lib/validate.js';

// ---- Refunds (SPEC:253–259, docs/API.md "Refunds, ledger and waitlist", D-042) ----

/**
 * No count cap (SPEC:253–259 sets none, D-075): the 100 KB JSON body limit bounds the list (about 2,500 UUIDs).
 * `ticket_ids` are only shape-checked here: whether each is a ticket of this order (a UUID that exists there) is
 * checked by the service under the order's locks, so 404/403 come first and a non-UUID is the same 400 as an unknown
 * id. Strict at every level (D-050).
 */
export const refundBody = z.strictObject({
  ticket_ids: z
    .array(z.string().max(100, 'must be at most 100 characters').refine(noNul, NO_NUL))
    .min(1, 'must have at least 1 ticket id'),
});
export type RefundBody = z.infer<typeof refundBody>;

/** Ticket ids lower-cased, duplicates removed (any case), sorted ascending. */
export function normalizeTicketIds(ids: string[]): string[] {
  return [...new Set(ids.map((id) => id.toLowerCase()))].sort();
}
