import { z } from 'zod';

// ---- Orders (SPEC:189–239, docs/API.md "Orders and payments") ----

export const ORDER_STATUSES = ['pending', 'paid', 'cancelled', 'expired', 'partially_refunded', 'refunded'] as const;
export type OrderStatus = (typeof ORDER_STATUSES)[number];

export const TICKET_STATUSES = ['valid', 'void', 'checked_in'] as const;
export type TicketStatus = (typeof TICKET_STATUSES)[number];

/** Same upper bound as ticket_types.quantity and order_items.quantity. */
export const MAX_LINE_QUANTITY = 1_000_000;
/**
 * D-028 (revised again, D-071): no limit on lines or on different ticket types beyond the 100 KB body limit. SPEC:199
 * limits each type only by its own max_per_order, and how valid quantities are split never changes validity.
 */

/**
 * `ticket_type_id` is only length-checked here: whether it is a type of this event (a UUID that exists there) is
 * checked by the service after the event check, so 404 comes before that 400 (D-009). Strict at every level (D-050).
 */
export const createOrderBody = z.strictObject({
  items: z
    .array(
      z.strictObject({
        ticket_type_id: z.string().max(100, 'must be at most 100 characters'),
        quantity: z
          .number()
          .int('must be an integer')
          .min(1, 'must be at least 1')
          .max(MAX_LINE_QUANTITY, `must be at most ${MAX_LINE_QUANTITY}`),
      }),
    )
    .min(1, 'must have at least 1 line'),
});
export type CreateOrderBody = z.infer<typeof createOrderBody>;

export const payOrderBody = z.strictObject({
  card_number: z
    .enum(['4242424242424242', '4000000000000002'])
    .transform((card) => (card === '4242424242424242' ? 'approved' : 'declined')),
});
export type PaymentOutcome = z.infer<typeof payOrderBody>['card_number'];

/** SPEC:217: 1 to 255 printable ASCII characters (0x20–0x7E). Same rule as the idempotency_keys.key CHECK. */
export const IDEMPOTENCY_KEY_RE = /^[\x20-\x7E]{1,255}$/;

/** The header value if it is one well-formed key, else undefined (missing, repeated as an array, or malformed). */
export function readIdempotencyKey(raw: unknown): string | undefined {
  return typeof raw === 'string' && IDEMPOTENCY_KEY_RE.test(raw) ? raw : undefined;
}
