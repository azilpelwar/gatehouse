import { z } from 'zod';
import { MAX_TZ_LENGTH, isValidTimeZone, parseLocal } from '../../lib/local-time.js';
import { parseIsoMicros } from '../../lib/micros.js';
import { NO_NUL, noNul } from '../../lib/validate.js';
import { idRef } from '../teams/schema.js';

export const EVENT_STATUSES = ['draft', 'published', 'cancelled'] as const;
export type EventStatus = (typeof EVENT_STATUSES)[number];

// ---- Events (SPEC:153–175, D-020–D-023) ----

const title = z
  .string()
  .trim()
  .min(1, 'must not be empty')
  .max(200, 'must be at most 200 characters')
  .refine(noNul, NO_NUL);
const description = z.string().max(10_000, 'must be at most 10000 characters').refine(noNul, NO_NUL);
const timezone = z
  .string()
  .max(MAX_TZ_LENGTH, `must be at most ${MAX_TZ_LENGTH} characters`)
  .refine(isValidTimeZone, 'must be a valid IANA time zone, e.g. "America/Toronto"');
// Shape and calendar validity only. Whether the time exists in the zone (DST gap) is checked later, so that
// invalid_local_time comes after every validation_error (D-022).
const LOCAL_TIME_MSG = 'must be a local time like 2027-03-14T10:00 (no offset)';
const localTime = z
  .string()
  .max(19, LOCAL_TIME_MSG)
  .refine((s) => parseLocal(s) !== undefined, LOCAL_TIME_MSG);

export const createEventBody = z.strictObject({
  title,
  description: description.default(''),
  timezone,
  starts_at_local: localTime,
  ends_at_local: localTime,
  // CR-1: optional team; null or absent = no team. Must be a team of this org → else 404 (D-062).
  team_id: idRef.nullable().default(null),
});
export type CreateEventBody = z.infer<typeof createEventBody>;

// Any subset; null is not a value for any of these except team_id (D-023), and zod rejects it as a wrong type.
export const patchEventBody = z.strictObject({
  title: title.optional(),
  description: description.optional(),
  timezone: timezone.optional(),
  starts_at_local: localTime.optional(),
  ends_at_local: localTime.optional(),
  // CR-1: null moves the event to no team (owners only).
  team_id: idRef.nullable().optional(),
});
export type PatchEventBody = z.infer<typeof patchEventBody>;

// ---- Ticket types (SPEC:183–186, D-024–D-026) ----

const ttName = z
  .string()
  .trim()
  .min(1, 'must not be empty')
  .max(200, 'must be at most 200 characters')
  .refine(noNul, NO_NUL);
const intIn = (min: number, max: number) =>
  z
    .number({ error: 'must be an integer' })
    .int('must be an integer')
    .min(min, `must be between ${min} and ${max}`)
    .max(max, `must be between ${min} and ${max}`);
const priceCents = intIn(0, 100_000_000);
const quantity = intIn(1, 1_000_000);
const maxPerOrder = intIn(1, 1000);
// ISO 8601 with seconds and Z or ±HH:mm, up to microseconds; stored exactly, as UTC (D-025, D-058). Parsed to epoch
// microseconds (bigint) so no precision is lost on the way to Postgres. null clears the bound.
const salesTime = z.iso
  .datetime({ offset: true, error: 'must be an ISO 8601 timestamp with Z or an offset, or null' })
  .transform((text, ctx) => {
    const parsed = parseIsoMicros(text);
    if (parsed.ok) return parsed.us;
    ctx.addIssue({ code: 'custom', message: parsed.message });
    return z.NEVER;
  })
  .nullable();

const SALES_ORDER = 'must be after sales_start';

export const createTicketTypeBody = z
  .strictObject({
    name: ttName,
    price_cents: priceCents,
    quantity,
    max_per_order: maxPerOrder.default(10),
    sales_start: salesTime.default(null),
    sales_end: salesTime.default(null),
  })
  .refine((b) => b.sales_start === null || b.sales_end === null || b.sales_end > b.sales_start, {
    path: ['sales_end'],
    message: SALES_ORDER,
  });
export type CreateTicketTypeBody = z.infer<typeof createTicketTypeBody>;

export const patchTicketTypeBody = z.strictObject({
  name: ttName.optional(),
  price_cents: priceCents.optional(),
  quantity: quantity.optional(),
  max_per_order: maxPerOrder.optional(),
  sales_start: salesTime.optional(),
  sales_end: salesTime.optional(),
});
export type PatchTicketTypeBody = z.infer<typeof patchTicketTypeBody>;

export const SALES_END_AFTER_START = `sales_end: ${SALES_ORDER}`;
