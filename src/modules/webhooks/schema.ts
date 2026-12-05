import { z } from 'zod';
import { NO_NUL, noNul } from '../../lib/validate.js';

// SPEC:328: the five event types a webhook can subscribe to.
export const EVENT_TYPES = [
  'order.paid',
  'order.refunded',
  'ticket.checked_in',
  'waitlist.promoted',
  'event.cancelled',
] as const;
export type WebhookEventType = (typeof EVENT_TYPES)[number];

export const createWebhookBody = z.strictObject({
  // Scheme, credentials and host are checked by the SSRF guard (ssrf.ts) after this.
  url: z.string().min(1, 'must not be empty').max(2048, 'must be at most 2048 characters').refine(noNul, NO_NUL),
  events: z
    .array(z.enum(EVENT_TYPES, { error: `must be one of ${EVENT_TYPES.join(', ')}` }))
    .min(1, 'must list at least one event type')
    .max(5, 'must list at most 5 event types')
    // Duplicates are removed, first occurrence kept (docs/API.md).
    .transform((types) => [...new Set(types)]),
});
export type CreateWebhookBody = z.infer<typeof createWebhookBody>;
