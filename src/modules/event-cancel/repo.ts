import type { Db } from '../../db/pool.js';
import type { Delta, TicketRow } from '../orders/repo.js';

// SQL for event cancellation (docs/API.md "POST /api/orgs/{orgId}/events/{eventId}/cancel", D-037). Every function
// here runs inside the cancel transaction, after the L2 event lock (FOR UPDATE), which every operation that creates or
// changes the event's ticket types, orders, tickets or waitlist entries conflicts with (docs/ARCHITECTURE.md
// "Lock order"). So the id sets read here unlocked are stable until commit.

/** Ids of every ticket type of the event (to lock them at L3 in one sorted batch). */
export async function listTypeIds(db: Db, eventId: string): Promise<string[]> {
  const { rows } = await db.query<{ id: string }>('SELECT id FROM ticket_types WHERE event_id = $1', [eventId]);
  return rows.map((r) => r.id);
}

/** Ids of the event's orders that cancellation changes: pending (→ cancelled) and paid / partially_refunded (→ refund). */
export async function listOpenOrderIds(db: Db, eventId: string): Promise<string[]> {
  const { rows } = await db.query<{ id: string }>(
    `SELECT id FROM orders WHERE event_id = $1 AND status IN ('pending', 'paid', 'partially_refunded')`,
    [eventId],
  );
  return rows.map((r) => r.id);
}

/**
 * L5: every non-void ticket of the event (valid or checked_in, comps included), locked in id order (D-049).
 * `price_cents` (bigint → text) is selected too, for the refund amount.
 */
export async function lockLiveTickets(db: Db, eventId: string): Promise<TicketRow[]> {
  const { rows } = await db.query<TicketRow>(
    `SELECT id, order_id, event_id, ticket_type_id, holder_email, holder_name, code, status, checked_in_at, created_at,
            price_cents::text AS price_cents
       FROM tickets WHERE event_id = $1 AND status <> 'void' ORDER BY id FOR UPDATE`,
    [eventId],
  );
  return rows;
}

/** Pending orders (held at L4) → cancelled, one statement. Their holds are released separately (subtractHeld). */
export async function cancelPendingOrders(db: Db, orderIds: string[]): Promise<void> {
  if (orderIds.length === 0) return;
  await db.query(`UPDATE orders SET status = 'cancelled' WHERE id = ANY ($1::uuid[]) AND status = 'pending'`, [
    orderIds,
  ]);
}

/**
 * Voids tickets held at L5 without a refund (comps). A checked-in ticket loses its check-in time: the table requires
 * `checked_in_at` exactly when the status is `checked_in`.
 */
export async function voidTickets(db: Db, ticketIds: string[]): Promise<void> {
  if (ticketIds.length === 0) return;
  await db.query(
    `UPDATE tickets SET status = 'void', checked_in_at = NULL WHERE id = ANY ($1::uuid[]) AND status <> 'void'`,
    [ticketIds],
  );
}

/** sold_count −= quantity per type. One row per type (summed by the caller). Caller holds the L3 locks. */
export async function subtractSold(db: Db, deltas: Delta[]): Promise<void> {
  if (deltas.length === 0) return;
  await db.query(
    `UPDATE ticket_types t SET sold_count = t.sold_count - x.q
       FROM unnest($1::uuid[], $2::int[]) AS x(id, q) WHERE t.id = x.id`,
    [deltas.map((d) => d.ticket_type_id), deltas.map((d) => d.quantity)],
  );
}

/** Clears the waitlists of these types (L6, under their L3 locks). Nobody is promoted. */
export async function deleteWaitlists(db: Db, typeIds: string[]): Promise<void> {
  if (typeIds.length === 0) return;
  await db.query('DELETE FROM waitlist_entries WHERE ticket_type_id = ANY ($1::uuid[])', [typeIds]);
}
