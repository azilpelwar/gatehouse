import { withTransaction } from '../../db/pool.js';
import { errors } from '../../lib/errors.js';
import { sortedIds } from '../../lib/ids.js';
import type { OrgMember } from '../../plugins/org-access.js';
import { setEventStatus, toEvent, type Event } from '../events/repo.js';
import { lockEventAsMember } from '../events/service.js';
import {
  listItems,
  lockOrders,
  lockTicketTypes,
  subtractHeld,
  type Delta,
  type ItemRow,
  type TicketRow,
} from '../orders/repo.js';
import { applyRefund } from '../refunds/core.js';
import { emit } from '../webhooks/service.js';
import * as repo from './repo.js';

/** One row per type, so an `UPDATE ... FROM unnest(...)` applies every unit (a target row joined twice updates once). */
function sumPerType(units: Iterable<{ ticket_type_id: string; quantity: number }>): Delta[] {
  const perType = new Map<string, number>();
  for (const u of units) perType.set(u.ticket_type_id, (perType.get(u.ticket_type_id) ?? 0) + u.quantity);
  return [...perType].map(([ticket_type_id, quantity]) => ({ ticket_type_id, quantity }));
}

function groupBy<T>(rows: T[], key: (row: T) => string): Map<string, T[]> {
  const out = new Map<string, T[]>();
  for (const row of rows) {
    const k = key(row);
    const list = out.get(k);
    if (list) list.push(row);
    else out.set(k, [row]);
  }
  return out;
}

/**
 * Cancels an event (docs/API.md, D-037), owner only, in one transaction with the lock order of docs/ARCHITECTURE.md:
 * L2 event FOR UPDATE (+ L2m membership) → L3 all its ticket types → L4 its pending / paid / partially_refunded orders
 * → L5 all its non-void tickets → delete its waitlist entries (L6).
 *
 * - paid / partially_refunded orders: one refund each for their non-void tickets (checked-in included), incl. 0-cent
 *   refunds of free orders (D-048); `order.refunded` per order;
 * - pending orders → cancelled, hold released, no refund, no ledger entry, and no waitlist promotion;
 * - comps (no order) → void, sold_count released, no refund;
 * - waitlists cleared; then status → cancelled and `event.cancelled` fires last.
 *
 * Errors after the route's 401 → 404 → 403: 404 if the caller lost access while waiting for the lock (D-059), 403 if
 * they are no longer an owner, then 409 event_cancelled. Concurrent cancels queue on L2; all but the first get 409.
 */
export async function cancelEvent(caller: OrgMember, eventId: string): Promise<Event> {
  return withTransaction(async (client) => {
    // L2 (+ L2m): the event and the caller's membership, re-checked under the lock.
    const { event, access } = await lockEventAsMember(client, caller, eventId, 'update');
    if (access.role !== 'owner') throw errors.forbidden('Only an org owner can cancel an event');
    if (event.status === 'cancelled') {
      throw errors.conflict('event_cancelled', 'This event is already cancelled');
    }

    // L3: every ticket type of the event, one sorted batch. No type can be added while we hold L2 FOR UPDATE.
    const typeIds = sortedIds(await repo.listTypeIds(client, eventId));
    if (typeIds.length > 0) await lockTicketTypes(client, typeIds);

    // L4: the orders cancellation changes, sorted; their status is re-read from the locked rows.
    const orderIds = sortedIds(await repo.listOpenOrderIds(client, eventId));
    const orders = orderIds.length > 0 ? await lockOrders(client, orderIds) : [];
    const itemsByOrder = groupBy<ItemRow>(
      await listItems(
        client,
        orders.map((o) => o.id),
      ),
      (i) => i.order_id,
    );

    // L5: every non-void ticket of the event, in id order.
    const tickets = await repo.lockLiveTickets(client, eventId);
    const ticketsByOrder = groupBy<TicketRow>(
      tickets.filter((t) => t.order_id !== null),
      (t) => t.order_id!,
    );

    // Paid orders: one refund each (applyRefund voids the tickets, releases sold_count, writes the refund, the ledger
    // entry and `order.refunded`). Its released units are not offered to the waitlist: the event is closing.
    const refunded = new Set<string>();
    for (const order of orders) {
      if (order.status !== 'paid' && order.status !== 'partially_refunded') continue;
      const live = ticketsByOrder.get(order.id) ?? [];
      if (live.length === 0) continue;
      await applyRefund(client, order, itemsByOrder.get(order.id) ?? [], live);
      refunded.add(order.id);
    }

    // Pending orders: cancelled and their holds released, with no promotion (so not releaseHeld).
    const pending = orders.filter((o) => o.status === 'pending');
    if (pending.length > 0) {
      await repo.cancelPendingOrders(
        client,
        pending.map((o) => o.id),
      );
      await subtractHeld(client, sumPerType(pending.flatMap((o) => itemsByOrder.get(o.id) ?? [])));
    }

    // Comps (no order) are voided without a refund. Any other non-void ticket not covered by a refund above would be
    // an inconsistency (pending, cancelled and expired orders have no tickets; refunded ones only void tickets); it is
    // voided the same way so that no live ticket survives the cancellation.
    const voidOnly = tickets.filter((t) => t.order_id === null || !refunded.has(t.order_id));
    if (voidOnly.length > 0) {
      await repo.voidTickets(
        client,
        voidOnly.map((t) => t.id),
      );
      await repo.subtractSold(
        client,
        sumPerType(voidOnly.map((t) => ({ ticket_type_id: t.ticket_type_id, quantity: 1 }))),
      );
    }

    // L6: clear the waitlists; nobody is promoted.
    await repo.deleteWaitlists(client, typeIds);

    const cancelled = toEvent(await setEventStatus(client, eventId, 'cancelled'));
    // Last (D-037), with the event id so leads of the event's team receive it ([CR-1.28b]).
    await emit(client, caller.orgId, eventId, 'event.cancelled', { event: cancelled });
    return cancelled;
  });
}
