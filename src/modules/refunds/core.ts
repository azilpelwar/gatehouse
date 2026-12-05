import type pg from 'pg';
import * as orders from '../orders/repo.js';
import type { Delta, ItemRow, Order, OrderRow, TicketRow } from '../orders/repo.js';
import { emit } from '../webhooks/service.js';
import * as repo from './repo.js';

export type Refund = { id: string; order_id: string; ticket_ids: string[]; amount_cents: number; created_at: string };

/**
 * Caller holds L2, L3 on all the order's types, L4 on the order, L5 on `tickets` (non-void, of this order,
 * validated). Voids the tickets, sold_count −= per type, inserts refund + refund_tickets + one `refund` ledger entry
 * (amount Σ price_cents, may be 0, D-048), sets order status (refunded if all its tickets now void else
 * partially_refunded), emits `order.refunded` {order, refund} with the order's event id (CR-1.28b). Does NOT promote:
 * the caller passes `released` to promoteWaiting (refund endpoint) or clears the waitlist (event cancel).
 */
export async function applyRefund(
  client: pg.PoolClient,
  order: OrderRow,
  items: ItemRow[],
  tickets: TicketRow[],
): Promise<{ refund: Refund; order: Order; released: Delta[] }> {
  const ticketIds = [...new Set(tickets.map((t) => t.id.toLowerCase()))].sort();
  const voided = await repo.voidTickets(client, ticketIds);

  let amount = 0n;
  const perType = new Map<string, number>();
  for (const t of voided) {
    amount += BigInt(t.price_cents);
    perType.set(t.ticket_type_id, (perType.get(t.ticket_type_id) ?? 0) + 1);
  }
  const released: Delta[] = [...perType]
    .map(([ticket_type_id, quantity]) => ({ ticket_type_id, quantity }))
    .sort((a, b) => (a.ticket_type_id < b.ticket_type_id ? -1 : a.ticket_type_id > b.ticket_type_id ? 1 : 0));
  await repo.subtractSold(client, released);

  const status = (await repo.allTicketsVoid(client, order.id)) ? 'refunded' : 'partially_refunded';
  const orderRow = await orders.setOrderStatus(client, order.id, status);

  const refundRow = await repo.insertRefund(client, order.id, order.org_id, amount.toString(), ticketIds);
  await repo.insertRefundEntry(client, order.org_id, order.id, amount.toString());

  const refund: Refund = {
    id: refundRow.id,
    order_id: order.id,
    ticket_ids: ticketIds,
    amount_cents: repo.centsToNumber(amount.toString()),
    created_at: refundRow.created_at.toISOString(),
  };
  const apiOrder = orders.toOrder(orderRow, items);
  // Outbox last (docs/ARCHITECTURE.md lock order): no lock taken.
  await emit(client, order.org_id, order.event_id, 'order.refunded', { order: apiOrder, refund });
  return { refund, order: apiOrder, released };
}
