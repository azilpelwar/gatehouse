import type { Db } from '../../db/pool.js';
import { epochMicrosSql, formatMicros } from '../../lib/micros.js';
import type { CursorPosition } from '../../lib/pagination.js';
import type { EventStatus } from './schema.js';

export type Event = {
  id: string;
  org_id: string;
  title: string;
  description: string;
  timezone: string;
  starts_at_local: string;
  ends_at_local: string;
  starts_at: string;
  ends_at: string;
  status: EventStatus;
  /** CR-1: the event's team, or null when it belongs to no team. */
  team_id: string | null;
  cover_url: string | null;
  created_at: string;
  updated_at: string;
};

export type TicketType = {
  id: string;
  event_id: string;
  name: string;
  price_cents: number;
  quantity: number;
  max_per_order: number;
  sales_start: string | null;
  sales_end: string | null;
  remaining: number;
  created_at: string;
};

export type EventRow = {
  id: string;
  org_id: string;
  title: string;
  description: string;
  timezone: string;
  starts_at_local: string;
  ends_at_local: string;
  starts_at: Date;
  ends_at: Date;
  status: EventStatus;
  team_id: string | null;
  /** Slice 12 (D-081): true when a row exists in event_covers. */
  has_cover: boolean;
  created_at: Date;
  updated_at: Date;
};
/** `t` is created_at as Postgres text (microsecond precision), used as the cursor position. */
export type EventListRow = EventRow & { t: string };

export type TicketTypeRow = {
  id: string;
  event_id: string;
  name: string;
  price_cents: number;
  quantity: number;
  max_per_order: number;
  /** Epoch microseconds as text (exact; a JS Date would round to milliseconds, D-058). */
  sales_start_us: string | null;
  sales_end_us: string | null;
  sold_count: number;
  held_count: number;
  created_at: Date;
};

const EVENT_COLS = `e.id, e.org_id, e.title, e.description, e.timezone, e.starts_at_local, e.ends_at_local,
  e.starts_at, e.ends_at, e.status, e.team_id, e.created_at, e.updated_at,
  EXISTS (SELECT 1 FROM event_covers c WHERE c.event_id = e.id) AS has_cover`;
const TT_COLS = `id, event_id, name, price_cents, quantity, max_per_order,
  ${epochMicrosSql('sales_start')} AS sales_start_us, ${epochMicrosSql('sales_end')} AS sales_end_us,
  sold_count, held_count, created_at`;

/** Sales bounds as exact epoch microseconds. */
export function salesBounds(row: TicketTypeRow): { sales_start: bigint | null; sales_end: bigint | null } {
  return {
    sales_start: row.sales_start_us === null ? null : BigInt(row.sales_start_us),
    sales_end: row.sales_end_us === null ? null : BigInt(row.sales_end_us),
  };
}

/** Timestamps go to Postgres as UTC ISO text: pg would serialise a Date through the machine's local zone. */
const utc = (d: Date) => d.toISOString();
const micros = (us: bigint | null) => (us === null ? null : formatMicros(us));

export function toEvent(row: EventRow): Event {
  return {
    id: row.id,
    org_id: row.org_id,
    title: row.title,
    description: row.description,
    timezone: row.timezone,
    starts_at_local: row.starts_at_local,
    ends_at_local: row.ends_at_local,
    starts_at: row.starts_at.toISOString(),
    ends_at: row.ends_at.toISOString(),
    status: row.status,
    team_id: row.team_id,
    cover_url: row.has_cover ? `/api/events/${row.id}/cover` : null, // D-081
    created_at: row.created_at.toISOString(),
    updated_at: row.updated_at.toISOString(),
  };
}

/** `remaining` = quantity − sold (non-void tickets incl. comps) − held (units in pending orders) (SPEC:185, D-032). */
export function toTicketType(row: TicketTypeRow): TicketType {
  return {
    id: row.id,
    event_id: row.event_id,
    name: row.name,
    price_cents: row.price_cents,
    quantity: row.quantity,
    max_per_order: row.max_per_order,
    sales_start: row.sales_start_us === null ? null : formatMicros(BigInt(row.sales_start_us)),
    sales_end: row.sales_end_us === null ? null : formatMicros(BigInt(row.sales_end_us)),
    remaining: row.quantity - row.sold_count - row.held_count,
    created_at: row.created_at.toISOString(),
  };
}

// ---- Events ----

export type EventTimes = {
  timezone: string;
  starts_at_local: string;
  ends_at_local: string;
  starts_at: Date;
  ends_at: Date;
};

/** Writable event fields. `team_id` must be a team of the event's org (FK `events_team_fkey`, pg 23503 otherwise). */
export type EventFields = { title: string; description: string; team_id: string | null } & EventTimes;

export async function insertEvent(db: Db, orgId: string, fields: EventFields): Promise<EventRow> {
  const { rows } = await db.query<EventRow>(
    `INSERT INTO events AS e
       (org_id, title, description, timezone, starts_at_local, ends_at_local, starts_at, ends_at, team_id)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
     RETURNING ${EVENT_COLS}`,
    [
      orgId,
      fields.title,
      fields.description,
      fields.timezone,
      fields.starts_at_local,
      fields.ends_at_local,
      utc(fields.starts_at),
      utc(fields.ends_at),
      fields.team_id,
    ],
  );
  return rows[0]!;
}

/** The event if it belongs to the org (any status). Ownership is in the WHERE, so another org's event is undefined. */
export async function findEventInOrg(db: Db, orgId: string, eventId: string): Promise<EventRow | undefined> {
  const { rows } = await db.query<EventRow>(`SELECT ${EVENT_COLS} FROM events e WHERE e.id = $1 AND e.org_id = $2`, [
    eventId,
    orgId,
  ]);
  return rows[0];
}

/**
 * L2 in the global lock order (D-049): `update` for edit and publish, `share` for anything that depends on the
 * event's status (ticket type changes, orders, ...). Undefined if the event doesn't exist in this org.
 */
export async function lockEvent(
  db: Db,
  orgId: string,
  eventId: string,
  mode: 'update' | 'share',
): Promise<EventRow | undefined> {
  const lock = mode === 'update' ? 'FOR UPDATE' : 'FOR SHARE';
  const { rows } = await db.query<EventRow>(
    `SELECT ${EVENT_COLS} FROM events e WHERE e.id = $1 AND e.org_id = $2 ${lock}`,
    [eventId, orgId],
  );
  return rows[0];
}

export async function updateEvent(db: Db, eventId: string, fields: EventFields): Promise<EventRow> {
  const { rows } = await db.query<EventRow>(
    `UPDATE events e
        SET title = $2, description = $3, timezone = $4, starts_at_local = $5, ends_at_local = $6,
            starts_at = $7, ends_at = $8, team_id = $9, updated_at = clock_timestamp()
      WHERE e.id = $1
      RETURNING ${EVENT_COLS}`,
    [
      eventId,
      fields.title,
      fields.description,
      fields.timezone,
      fields.starts_at_local,
      fields.ends_at_local,
      utc(fields.starts_at),
      utc(fields.ends_at),
      fields.team_id,
    ],
  );
  return rows[0]!;
}

export async function setEventStatus(db: Db, eventId: string, status: EventStatus): Promise<EventRow> {
  const { rows } = await db.query<EventRow>(
    `UPDATE events e SET status = $2, updated_at = clock_timestamp() WHERE e.id = $1 RETURNING ${EVENT_COLS}`,
    [eventId, status],
  );
  return rows[0]!;
}

/**
 * An org's events, any status, oldest first; `limit` rows after `after` (keyset). `teams` (CR-1 rule 8): null = all
 * events, otherwise only events with no team or with one of these teams.
 */
export async function listOrgEvents(
  db: Db,
  orgId: string,
  teams: string[] | null,
  limit: number,
  after: CursorPosition | undefined,
): Promise<EventListRow[]> {
  const select = `SELECT ${EVENT_COLS}, e.created_at::text AS t FROM events e
                   WHERE e.org_id = $1 AND ($3::uuid[] IS NULL OR e.team_id IS NULL OR e.team_id = ANY ($3::uuid[]))`;
  const order = 'ORDER BY e.created_at, e.id LIMIT $2';
  const { rows } = after
    ? await db.query<EventListRow>(`${select} AND (e.created_at, e.id) > ($4::timestamptz, $5::uuid) ${order}`, [
        orgId,
        limit,
        teams,
        after.t,
        after.id,
      ])
    : await db.query<EventListRow>(`${select} ${order}`, [orgId, limit, teams]);
  return rows;
}

/** Published events, optionally of one org (by slug), oldest first; `limit` rows after `after` (keyset). */
export async function listPublishedEvents(
  db: Db,
  orgSlug: string | undefined,
  limit: number,
  after: CursorPosition | undefined,
): Promise<EventListRow[]> {
  const params: unknown[] = [limit];
  let where = "e.status = 'published'";
  if (orgSlug !== undefined) {
    params.push(orgSlug);
    where += ` AND e.org_id = (SELECT id FROM orgs WHERE slug = $${params.length})`;
  }
  if (after) {
    params.push(after.t, after.id);
    where += ` AND (e.created_at, e.id) > ($${params.length - 1}::timestamptz, $${params.length}::uuid)`;
  }
  const { rows } = await db.query<EventListRow>(
    `SELECT ${EVENT_COLS}, e.created_at::text AS t FROM events e WHERE ${where} ORDER BY e.created_at, e.id LIMIT $1`,
    params,
  );
  return rows;
}

export async function findPublishedEvent(db: Db, eventId: string): Promise<EventRow | undefined> {
  const { rows } = await db.query<EventRow>(
    `SELECT ${EVENT_COLS} FROM events e WHERE e.id = $1 AND e.status = 'published'`,
    [eventId],
  );
  return rows[0];
}

// ---- Ticket types ----

export async function countTicketTypes(db: Db, eventId: string): Promise<number> {
  const { rows } = await db.query<{ n: number }>('SELECT count(*)::int AS n FROM ticket_types WHERE event_id = $1', [
    eventId,
  ]);
  return rows[0]!.n;
}

/** Every ticket type of the event, oldest first (not paginated: docs/API.md). */
export async function listTicketTypes(db: Db, eventId: string): Promise<TicketTypeRow[]> {
  const { rows } = await db.query<TicketTypeRow>(
    `SELECT ${TT_COLS} FROM ticket_types WHERE event_id = $1 ORDER BY created_at, id`,
    [eventId],
  );
  return rows;
}

export async function findTicketType(db: Db, eventId: string, ttId: string): Promise<TicketTypeRow | undefined> {
  const { rows } = await db.query<TicketTypeRow>(
    `SELECT ${TT_COLS} FROM ticket_types WHERE id = $1 AND event_id = $2`,
    [ttId, eventId],
  );
  return rows[0];
}

/** L3 for a single type (D-049). Callers holding several types must lock them in one sorted batch instead. */
export async function lockTicketType(db: Db, eventId: string, ttId: string): Promise<TicketTypeRow | undefined> {
  const { rows } = await db.query<TicketTypeRow>(
    `SELECT ${TT_COLS} FROM ticket_types WHERE id = $1 AND event_id = $2 FOR UPDATE`,
    [ttId, eventId],
  );
  return rows[0];
}

/** True if another type of this event already has the name, compared case-insensitively (D-024). */
export async function ticketTypeNameTaken(db: Db, eventId: string, name: string, exceptId?: string): Promise<boolean> {
  const { rowCount } = await db.query(
    `SELECT 1 FROM ticket_types
      WHERE event_id = $1 AND lower(name) = lower($2) AND ($3::uuid IS NULL OR id <> $3::uuid)`,
    [eventId, name, exceptId ?? null],
  );
  return (rowCount ?? 0) > 0;
}

export type TicketTypeFields = {
  name: string;
  price_cents: number;
  quantity: number;
  max_per_order: number;
  /** Epoch microseconds. */
  sales_start: bigint | null;
  sales_end: bigint | null;
};

/** Throws pg 23505 on `ticket_types_event_name_key` when the name is taken (a race the pre-check missed). */
export async function insertTicketType(db: Db, eventId: string, f: TicketTypeFields): Promise<TicketTypeRow> {
  const { rows } = await db.query<TicketTypeRow>(
    `INSERT INTO ticket_types (event_id, name, price_cents, quantity, max_per_order, sales_start, sales_end)
     VALUES ($1, $2, $3, $4, $5, $6, $7)
     RETURNING ${TT_COLS}`,
    [eventId, f.name, f.price_cents, f.quantity, f.max_per_order, micros(f.sales_start), micros(f.sales_end)],
  );
  return rows[0]!;
}

export async function updateTicketType(db: Db, ttId: string, f: TicketTypeFields): Promise<TicketTypeRow> {
  const { rows } = await db.query<TicketTypeRow>(
    `UPDATE ticket_types
        SET name = $2, price_cents = $3, quantity = $4, max_per_order = $5, sales_start = $6, sales_end = $7
      WHERE id = $1
      RETURNING ${TT_COLS}`,
    [ttId, f.name, f.price_cents, f.quantity, f.max_per_order, micros(f.sales_start), micros(f.sales_end)],
  );
  return rows[0]!;
}
