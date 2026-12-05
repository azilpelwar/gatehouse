import type { Db } from '../../db/pool.js';
import { epochMicrosSql } from '../../lib/micros.js';
import type { CursorPosition } from '../../lib/pagination.js';
import type { TicketTypeRow } from '../events/repo.js';
import type { EventStatus } from '../events/schema.js';
import type { OrderStatus, TicketStatus } from './schema.js';

// ---- API objects (docs/API.md "Shared objects") ----

export type OrderItem = { ticket_type_id: string; quantity: number; unit_price_cents: number };

export type Order = {
  id: string;
  user_id: string;
  event_id: string;
  items: OrderItem[];
  total_cents: number;
  status: OrderStatus;
  expires_at: string | null;
  card_last4: string | null;
  created_at: string;
  paid_at: string | null;
};

export type Ticket = {
  id: string;
  order_id: string | null;
  event_id: string;
  ticket_type_id: string;
  holder_email: string;
  holder_name: string;
  /** Only in buyer/holder views (D-030): the key is absent otherwise. */
  code?: string;
  status: TicketStatus;
  checked_in_at: string | null;
  created_at: string;
};

// ---- Rows ----

export type OrderRow = {
  id: string;
  user_id: string;
  event_id: string;
  org_id: string;
  /** bigint → text from pg. */
  total_cents: string;
  status: OrderStatus;
  expires_at: Date | null;
  card_last4: string | null;
  created_at: Date;
  paid_at: Date | null;
};
/** `t` is created_at as Postgres text (microsecond precision), the cursor position. */
export type OrderListRow = OrderRow & { t: string };
/** An order with its event's team (CR-1 visibility). */
export type OrderWithTeamRow = OrderRow & { event_team_id: string | null };
/** An order as locked at L4. Whether its hold has run out is a separate, later read: see `overdueAfterLocks`. */
export type LockedOrderRow = OrderRow;

export type ItemRow = {
  order_id: string;
  ticket_type_id: string;
  quantity: number;
  /** bigint → text from pg. */
  unit_price_cents: string;
};

export type TicketRow = {
  id: string;
  order_id: string | null;
  event_id: string;
  ticket_type_id: string;
  holder_email: string;
  holder_name: string;
  code: string;
  status: TicketStatus;
  checked_in_at: Date | null;
  created_at: Date;
};
export type TicketListRow = TicketRow & { t: string };

/** What order creation needs from the event, locked at L2. `starts_at_us`: epoch microseconds as text (D-058). */
export type OrderEventRow = { id: string; org_id: string; status: EventStatus; starts_at_us: string };

export type IdempotencyRow = { request_hash: string; response_status: number; response_body: unknown };

const ORDER_COLS = `o.id, o.user_id, o.event_id, o.org_id, o.total_cents::text AS total_cents, o.status, o.expires_at,
  o.card_last4, o.created_at, o.paid_at`;
const ITEM_COLS = 'order_id, ticket_type_id, quantity, unit_price_cents::text AS unit_price_cents';
const TICKET_COLS = `id, order_id, event_id, ticket_type_id, holder_email, holder_name, code, status, checked_in_at,
  created_at`;
const TT_COLS = `id, event_id, name, price_cents, quantity, max_per_order,
  ${epochMicrosSql('sales_start')} AS sales_start_us, ${epochMicrosSql('sales_end')} AS sales_end_us,
  sold_count, held_count, created_at`;

// ---- Mappers ----

const iso = (d: Date | null) => (d === null ? null : d.toISOString());

/** Items sorted by ticket_type_id (docs/API.md). */
export function toOrder(row: OrderRow, items: ItemRow[]): Order {
  return {
    id: row.id,
    user_id: row.user_id,
    event_id: row.event_id,
    items: items
      .map((i) => ({
        ticket_type_id: i.ticket_type_id,
        quantity: i.quantity,
        unit_price_cents: Number(i.unit_price_cents),
      }))
      .sort((a, b) => (a.ticket_type_id < b.ticket_type_id ? -1 : a.ticket_type_id > b.ticket_type_id ? 1 : 0)),
    total_cents: Number(row.total_cents),
    status: row.status,
    expires_at: iso(row.expires_at),
    card_last4: row.card_last4,
    created_at: row.created_at.toISOString(),
    paid_at: iso(row.paid_at),
  };
}

/** `withCode` only for the buyer or holder (D-030); otherwise the `code` key is left out entirely. */
export function toTicket(row: TicketRow, withCode: boolean): Ticket {
  const ticket: Ticket = {
    id: row.id,
    order_id: row.order_id,
    event_id: row.event_id,
    ticket_type_id: row.ticket_type_id,
    holder_email: row.holder_email,
    holder_name: row.holder_name,
    status: row.status,
    checked_in_at: iso(row.checked_in_at),
    created_at: row.created_at.toISOString(),
  };
  if (withCode) ticket.code = row.code;
  return ticket;
}

// ---- Idempotency (D-031) ----

/** L0: serialises requests with the same (user, scope, key) until commit. */
export async function lockIdempotencyKey(db: Db, userId: string, scope: string, key: string): Promise<void> {
  await db.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [`${userId}|${scope}|${key}`]);
}

export async function findIdempotencyKey(
  db: Db,
  userId: string,
  scope: string,
  key: string,
): Promise<IdempotencyRow | undefined> {
  const { rows } = await db.query<IdempotencyRow>(
    `SELECT request_hash, response_status, response_body FROM idempotency_keys
      WHERE user_id = $1 AND scope = $2 AND key = $3`,
    [userId, scope, key],
  );
  return rows[0];
}

/** Last statement of the write it records, so the key exists if and only if the write committed. */
export async function insertIdempotencyKey(
  db: Db,
  userId: string,
  scope: string,
  key: string,
  requestHash: string,
  status: number,
  body: unknown,
): Promise<void> {
  await db.query(
    `INSERT INTO idempotency_keys (user_id, scope, key, request_hash, response_status, response_body)
     VALUES ($1, $2, $3, $4, $5, $6::jsonb)`,
    [userId, scope, key, requestHash, status, JSON.stringify(body)],
  );
}

/** Retention: keys are kept ≥ 24 h and purged after 48 h (D-031). Returns how many were deleted. */
export async function purgeIdempotencyKeys(db: Db): Promise<number> {
  const { rowCount } = await db.query(
    "DELETE FROM idempotency_keys WHERE created_at < clock_timestamp() - interval '48 hours'",
  );
  return rowCount ?? 0;
}

/**
 * The database clock (D-051) as exact epoch microseconds (text), for comparing with sales bounds without the
 * millisecond rounding of a JS Date (D-058). Read after taking locks.
 */
export async function clockMicros(db: Db): Promise<string> {
  const { rows } = await db.query<{ us: string }>(`SELECT ${epochMicrosSql('clock_timestamp()')} AS us`);
  return rows[0]!.us;
}

// ---- Locks (docs/ARCHITECTURE.md "Lock order") ----

/** L2 FOR SHARE by event id alone (order routes are not org-scoped). Undefined if the event doesn't exist. */
export async function lockEventShare(db: Db, eventId: string): Promise<OrderEventRow | undefined> {
  const { rows } = await db.query<OrderEventRow>(
    `SELECT id, org_id, status, ${epochMicrosSql('starts_at')} AS starts_at_us FROM events WHERE id = $1 FOR SHARE`,
    [eventId],
  );
  return rows[0];
}

/** L3: every given ticket type in one statement, in id order (D-049). Pass ids already sorted (sortedIds). */
export async function lockTicketTypes(db: Db, ids: string[]): Promise<TicketTypeRow[]> {
  const { rows } = await db.query<TicketTypeRow>(
    `SELECT ${TT_COLS} FROM ticket_types WHERE id = ANY ($1::uuid[]) ORDER BY id FOR UPDATE`,
    [ids],
  );
  return rows;
}

/** Re-reads ticket types the transaction already holds at L3 (no new lock). */
export async function readTicketTypes(db: Db, ids: string[]): Promise<TicketTypeRow[]> {
  const { rows } = await db.query<TicketTypeRow>(
    `SELECT ${TT_COLS} FROM ticket_types WHERE id = ANY ($1::uuid[]) ORDER BY id`,
    [ids],
  );
  return rows;
}

/**
 * L4: the given orders in id order. Deliberately no clock comparison here: Postgres computes a locking SELECT's
 * output when it first reads the row, and after waiting on the lock it recomputes it only if the row changed. A
 * deadline compared in this statement can be from before the wait (D-051). Use `overdueAfterLocks` once every lock
 * is held.
 */
export async function lockOrders(db: Db, ids: string[]): Promise<LockedOrderRow[]> {
  const { rows } = await db.query<LockedOrderRow>(
    `SELECT ${ORDER_COLS} FROM orders o WHERE o.id = ANY ($1::uuid[]) ORDER BY o.id FOR UPDATE`,
    [ids],
  );
  return rows;
}

/**
 * Ids of these orders whose hold has run out, by the database clock read in this statement (D-051). Call it only
 * after every lock the operation needs (L2 → L3 → L4) is held, so `clock_timestamp()` is read after any wait. The
 * comparison runs in SQL at the column's precision (microseconds), not in JS milliseconds.
 */
export async function overdueAfterLocks(db: Db, ids: string[]): Promise<Set<string>> {
  if (ids.length === 0) return new Set();
  const { rows } = await db.query<{ id: string }>(
    `SELECT id FROM orders
      WHERE id = ANY ($1::uuid[]) AND expires_at IS NOT NULL AND expires_at <= clock_timestamp()`,
    [ids],
  );
  return new Set(rows.map((r) => r.id));
}

// ---- Ticket types ----

/** Which of these ids are ticket types of the event (unlocked; types never move between events). */
export async function ticketTypeIdsOfEvent(db: Db, eventId: string, ids: string[]): Promise<Set<string>> {
  const { rows } = await db.query<{ id: string }>(
    'SELECT id FROM ticket_types WHERE event_id = $1 AND id = ANY ($2::uuid[])',
    [eventId, ids],
  );
  return new Set(rows.map((r) => r.id));
}

export type Delta = { ticket_type_id: string; quantity: number };

function deltaArrays(items: Delta[]): [string[], number[]] {
  return [items.map((i) => i.ticket_type_id), items.map((i) => i.quantity)];
}

/** held_count += quantity per type. Caller holds the L3 locks. */
export async function addHeld(db: Db, items: Delta[]): Promise<void> {
  if (items.length === 0) return;
  await db.query(
    `UPDATE ticket_types t SET held_count = t.held_count + x.q
       FROM unnest($1::uuid[], $2::int[]) AS x(id, q) WHERE t.id = x.id`,
    deltaArrays(items),
  );
}

/** held_count −= quantity per type. Caller holds the L3 locks. */
export async function subtractHeld(db: Db, items: Delta[]): Promise<void> {
  if (items.length === 0) return;
  await db.query(
    `UPDATE ticket_types t SET held_count = t.held_count - x.q
       FROM unnest($1::uuid[], $2::int[]) AS x(id, q) WHERE t.id = x.id`,
    deltaArrays(items),
  );
}

/** sold_count += quantity per type. Caller holds the L3 locks. */
export async function addSold(db: Db, items: Delta[]): Promise<void> {
  if (items.length === 0) return;
  await db.query(
    `UPDATE ticket_types t SET sold_count = t.sold_count + x.q
       FROM unnest($1::uuid[], $2::int[]) AS x(id, q) WHERE t.id = x.id`,
    deltaArrays(items),
  );
}

/** Convert holds to sold inventory in one update. Caller holds the L3 locks. */
export async function sellHeld(db: Db, items: Delta[]): Promise<void> {
  await db.query(
    `UPDATE ticket_types t SET held_count = t.held_count - x.q, sold_count = t.sold_count + x.q
       FROM unnest($1::uuid[], $2::int[]) AS x(id, q) WHERE t.id = x.id`,
    deltaArrays(items),
  );
}

// ---- Orders ----

/**
 * Inline expiry phase 1 (D-053), no locks: for each requested type, up to `need` pending orders already past
 * `expires_at` that hold it (oldest deadline first), and at most `maxOrders` overall. Every such order frees at least
 * one unit of that type, so `need` = the requested quantity finds enough to fill the line if enough exist. Returns ALL
 * items of those orders (not only the matching ones), so the caller can lock every type they touch in one batch.
 */
export async function findOverdueItems(
  db: Db,
  wanted: { ticket_type_id: string; need: number }[],
  maxOrders: number,
): Promise<ItemRow[]> {
  // The clock is read once in a scalar subquery, a stable value for the plan, so each per-type scan is driven by the
  // small pending partial index. The L4 step re-checks status and deadline after locking.
  const { rows } = await db.query<ItemRow>(
    `WITH now AS (SELECT clock_timestamp() AS t),
          picked AS (
            SELECT DISTINCT x.id FROM unnest($1::uuid[], $2::int[]) AS r(tt, need)
             CROSS JOIN LATERAL (
               SELECT o.id FROM orders o
                WHERE o.status = 'pending' AND o.expires_at <= (SELECT t FROM now)
                  AND EXISTS (SELECT 1 FROM order_items i WHERE i.order_id = o.id AND i.ticket_type_id = r.tt)
                ORDER BY o.expires_at, o.id
                LIMIT r.need) x
             LIMIT $3)
     SELECT ${ITEM_COLS} FROM order_items WHERE order_id IN (SELECT id FROM picked)`,
    [wanted.map((w) => w.ticket_type_id), wanted.map((w) => w.need), maxOrders],
  );
  return rows;
}

/** Sweeper: ids of pending orders past `expires_at`, oldest deadline first (partial index). */
export async function findOverdueOrderIds(db: Db, limit: number): Promise<string[]> {
  const { rows } = await db.query<{ id: string }>(
    `SELECT id FROM orders WHERE status = 'pending' AND expires_at <= (SELECT clock_timestamp())
      ORDER BY expires_at LIMIT $1`,
    [limit],
  );
  return rows.map((r) => r.id);
}

export type NewOrder = {
  userId: string;
  eventId: string;
  orgId: string;
  totalCents: number;
  /** `paid` (total 0, D-027) or `pending` with a hold of `holdSeconds`. */
  paid: boolean;
  holdSeconds: number;
};

/** expires_at and paid_at come from clock_timestamp() (D-051). */
export async function insertOrder(db: Db, o: NewOrder): Promise<OrderRow> {
  const { rows } = await db.query<OrderRow>(
    `INSERT INTO orders AS o (user_id, event_id, org_id, total_cents, status, expires_at, paid_at)
     VALUES ($1, $2, $3, $4, CASE WHEN $5::boolean THEN 'paid' ELSE 'pending' END,
             CASE WHEN $5::boolean THEN NULL ELSE clock_timestamp() + $6::int * interval '1 second' END,
             CASE WHEN $5::boolean THEN clock_timestamp() ELSE NULL END)
     RETURNING ${ORDER_COLS}`,
    [o.userId, o.eventId, o.orgId, o.totalCents, o.paid, o.holdSeconds],
  );
  return rows[0]!;
}

export async function insertItems(
  db: Db,
  orderId: string,
  items: { ticket_type_id: string; quantity: number; unit_price_cents: number }[],
): Promise<ItemRow[]> {
  const { rows } = await db.query<ItemRow>(
    `INSERT INTO order_items (order_id, ticket_type_id, quantity, unit_price_cents)
     SELECT $1, x.tt, x.q, x.p FROM unnest($2::uuid[], $3::int[], $4::bigint[]) AS x(tt, q, p)
     RETURNING ${ITEM_COLS}`,
    [orderId, items.map((i) => i.ticket_type_id), items.map((i) => i.quantity), items.map((i) => i.unit_price_cents)],
  );
  return rows;
}

/** status = 'expired' for these orders, one statement. Caller holds them at L4 and checked they are overdue. */
export async function expireOrders(db: Db, ids: string[]): Promise<void> {
  await db.query("UPDATE orders SET status = 'expired' WHERE id = ANY ($1::uuid[]) AND status = 'pending'", [ids]);
}

export async function setOrderStatus(db: Db, orderId: string, status: OrderStatus): Promise<OrderRow> {
  const { rows } = await db.query<OrderRow>(`UPDATE orders o SET status = $2 WHERE o.id = $1 RETURNING ${ORDER_COLS}`, [
    orderId,
    status,
  ]);
  return rows[0]!;
}

/**
 * Buyer cancel (caller holds L4). Status and deadline are re-checked in the statement that writes, against
 * clock_timestamp() read by that statement, so a hold that runs out after the locked read is never cancelled.
 * undefined → no row changed → 409 invalid_order_state.
 */
export async function cancelPendingOrder(db: Db, orderId: string, buyerId: string): Promise<OrderRow | undefined> {
  const { rows } = await db.query<OrderRow>(
    `UPDATE orders o SET status = 'cancelled'
      WHERE o.id = $1 AND o.user_id = $2 AND o.status = 'pending'
        AND o.expires_at > clock_timestamp()
      RETURNING ${ORDER_COLS}`,
    [orderId, buyerId],
  );
  return rows[0];
}

/** Caller holds the L4 lock. Use the same clock reading to enforce expiry and record payment. */
export async function markOrderPaid(db: Db, orderId: string, buyerId: string): Promise<OrderRow | undefined> {
  const { rows } = await db.query<OrderRow>(
    `WITH payment_time AS MATERIALIZED (SELECT clock_timestamp() AS ts)
     UPDATE orders o SET status = 'paid', paid_at = payment_time.ts, card_last4 = '4242'
      FROM payment_time
      WHERE o.id = $1 AND o.user_id = $2 AND o.status = 'pending'
        AND o.expires_at > payment_time.ts
      RETURNING ${ORDER_COLS}`,
    [orderId, buyerId],
  );
  return rows[0];
}

export async function insertPayment(db: Db, order: OrderRow): Promise<void> {
  await db.query(`INSERT INTO ledger_entries (org_id, order_id, type, amount_cents) VALUES ($1, $2, 'payment', $3)`, [
    order.org_id,
    order.id,
    order.total_cents,
  ]);
}

export async function findOrder(db: Db, orderId: string): Promise<OrderRow | undefined> {
  const { rows } = await db.query<OrderRow>(`SELECT ${ORDER_COLS} FROM orders o WHERE o.id = $1`, [orderId]);
  return rows[0];
}

/** The order with its event's team (for CR-1 visibility, D-066). */
export async function findOrderWithTeam(db: Db, orderId: string): Promise<OrderWithTeamRow | undefined> {
  const { rows } = await db.query<OrderWithTeamRow>(
    `SELECT ${ORDER_COLS}, e.team_id AS event_team_id
       FROM orders o JOIN events e ON e.id = o.event_id WHERE o.id = $1`,
    [orderId],
  );
  return rows[0];
}

/** Items of these orders (immutable rows, so safe to read before locking). */
export async function listItems(db: Db, orderIds: string[]): Promise<ItemRow[]> {
  if (orderIds.length === 0) return [];
  const { rows } = await db.query<ItemRow>(
    `SELECT ${ITEM_COLS} FROM order_items WHERE order_id = ANY ($1::uuid[]) ORDER BY order_id, ticket_type_id`,
    [orderIds],
  );
  return rows;
}

/** The caller's orders, oldest first; `limit` rows after `after` (keyset). */
export async function listUserOrders(
  db: Db,
  userId: string,
  limit: number,
  after: CursorPosition | undefined,
): Promise<OrderListRow[]> {
  const select = `SELECT ${ORDER_COLS}, o.created_at::text AS t FROM orders o WHERE o.user_id = $1`;
  const order = 'ORDER BY o.created_at, o.id LIMIT $2';
  const { rows } = after
    ? await db.query<OrderListRow>(`${select} AND (o.created_at, o.id) > ($3::timestamptz, $4::uuid) ${order}`, [
        userId,
        limit,
        after.t,
        after.id,
      ])
    : await db.query<OrderListRow>(`${select} ${order}`, [userId, limit]);
  return rows;
}

/**
 * The org's orders, oldest first; `limit` rows after `after` (keyset). `teams` (CR-1 rule 8): null = all, otherwise
 * only orders of events with no team or one of these teams.
 */
export async function listOrgOrders(
  db: Db,
  orgId: string,
  teams: string[] | null,
  limit: number,
  after: CursorPosition | undefined,
): Promise<OrderListRow[]> {
  const select = `SELECT ${ORDER_COLS}, o.created_at::text AS t
                    FROM orders o JOIN events e ON e.id = o.event_id
                   WHERE o.org_id = $1 AND e.org_id = $1
                     AND ($3::uuid[] IS NULL OR e.team_id IS NULL OR e.team_id = ANY ($3::uuid[]))`;
  const order = 'ORDER BY o.created_at, o.id LIMIT $2';
  const { rows } = after
    ? await db.query<OrderListRow>(`${select} AND (o.created_at, o.id) > ($4::timestamptz, $5::uuid) ${order}`, [
        orgId,
        limit,
        teams,
        after.t,
        after.id,
      ])
    : await db.query<OrderListRow>(`${select} ${order}`, [orgId, limit, teams]);
  return rows;
}

// ---- Tickets ----

export async function findBuyer(db: Db, userId: string): Promise<{ email: string; name: string } | undefined> {
  const { rows } = await db.query<{ email: string; name: string }>('SELECT email, name FROM users WHERE id = $1', [
    userId,
  ]);
  return rows[0];
}

export type NewTicket = { ticket_type_id: string; price_cents: number; code: string };

/** One row per element, inserted in array order (created_at = clock_timestamp() per row, so issue order is kept). */
export async function insertTickets(
  db: Db,
  orderId: string,
  eventId: string,
  holder: { email: string; name: string },
  tickets: NewTicket[],
): Promise<void> {
  // Chunked so each statement stays small and well inside statement_timeout; an order issues at most
  // 50 types × 1,000 units (D-028, D-069).
  for (let start = 0; start < tickets.length; start += TICKET_INSERT_CHUNK) {
    const chunk = tickets.slice(start, start + TICKET_INSERT_CHUNK);
    await db.query(
      `INSERT INTO tickets (order_id, event_id, ticket_type_id, holder_email, holder_name, code, price_cents)
       SELECT $1, $2, x.tt, $3, $4, x.code, x.price
         FROM unnest($5::uuid[], $6::text[], $7::bigint[]) WITH ORDINALITY AS x(tt, code, price, n)
        ORDER BY x.n`,
      [
        orderId,
        eventId,
        holder.email,
        holder.name,
        chunk.map((t) => t.ticket_type_id),
        chunk.map((t) => t.code),
        chunk.map((t) => t.price_cents),
      ],
    );
  }
}

const TICKET_INSERT_CHUNK = 1000;

/** An order's tickets in issue order (created_at, id). */
export async function listOrderTickets(db: Db, orderId: string): Promise<TicketRow[]> {
  const { rows } = await db.query<TicketRow>(
    `SELECT ${TICKET_COLS} FROM tickets WHERE order_id = $1 ORDER BY created_at, id`,
    [orderId],
  );
  return rows;
}

/** Holder visibility follows the authenticated user's current email, independent of who bought the ticket. */
export async function listHolderTickets(
  db: Db,
  userId: string,
  limit: number,
  after: CursorPosition | undefined,
): Promise<TicketListRow[]> {
  const select = `SELECT ${TICKET_COLS}, created_at::text AS t FROM tickets
                   WHERE lower(holder_email) = (SELECT lower(email) FROM users WHERE id = $1)`;
  const order = 'ORDER BY created_at, id LIMIT $2';
  const { rows } = after
    ? await db.query<TicketListRow>(`${select} AND (created_at, id) > ($3::timestamptz, $4::uuid) ${order}`, [
        userId,
        limit,
        after.t,
        after.id,
      ])
    : await db.query<TicketListRow>(`${select} ${order}`, [userId, limit]);
  return rows;
}
