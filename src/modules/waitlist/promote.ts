import type pg from 'pg';
import * as ordersRepo from '../orders/repo.js';
import type { Delta, Order } from '../orders/repo.js';
import { issueTickets } from '../orders/tickets.js';
import { emit } from '../webhooks/service.js';
import * as repo from './repo.js';

/**
 * Hands released units to the waitlist first (docs/API.md "Waitlist contract (D-036)"), inside the releasing
 * transaction. The caller holds L2 share on the event and L3 on every type in `released`, and has already subtracted
 * the released units from held_count/sold_count. Per type (sorted by id) with k units: L6 on the first k entries by
 * `seq`; in `seq` order each is deleted and its user gets an order of quantity 1 at the type's current price, held
 * for `holdSeconds` (or paid with a ticket when the price is 0), then `waitlist.promoted` (and `order.paid` when free)
 * is emitted with the order's event id (CR-1.28b). Units nobody waits for stay in stock. Promotion is unconditional:
 * no start or sales-window check. Returns the promoted orders.
 */
export async function promoteWaiting(client: pg.PoolClient, released: Delta[], holdSeconds: number): Promise<Order[]> {
  const perType = new Map<string, number>();
  for (const r of released) {
    if (r.quantity > 0) perType.set(r.ticket_type_id, (perType.get(r.ticket_type_id) ?? 0) + r.quantity);
  }
  if (perType.size === 0) return [];

  const types = await repo.readPromotionTypes(client, [...perType.keys()].sort());
  const promoted: Order[] = [];
  for (const tt of types) {
    const head = await repo.lockHead(client, tt.id, perType.get(tt.id)!);
    if (head.length === 0) continue;
    await repo.deleteEntries(
      client,
      head.map((e) => e.id),
    );

    const price = Number(tt.price_cents);
    const paid = price === 0;
    const created: { order: Order; row: ordersRepo.OrderRow; items: ordersRepo.ItemRow[] }[] = [];
    for (const entry of head) {
      const row = await ordersRepo.insertOrder(client, {
        userId: entry.user_id,
        eventId: tt.event_id,
        orgId: tt.org_id,
        totalCents: price,
        paid,
        holdSeconds,
      });
      const items = await ordersRepo.insertItems(client, row.id, [
        { ticket_type_id: tt.id, quantity: 1, unit_price_cents: price },
      ]);
      created.push({ order: ordersRepo.toOrder(row, items), row, items });
    }

    // One counter update per type for all its promotions.
    const delta = [{ ticket_type_id: tt.id, quantity: created.length }];
    if (paid) await ordersRepo.addSold(client, delta);
    else await ordersRepo.addHeld(client, delta);

    for (const { order, row, items } of created) {
      if (paid) await issueTickets(client, row, items);
      // Outbox inserts: last statements of this type's promotions, in seq order.
      await emit(client, tt.org_id, tt.event_id, 'waitlist.promoted', { order });
      if (paid) await emit(client, tt.org_id, tt.event_id, 'order.paid', { order });
      promoted.push(order);
    }
  }
  return promoted;
}
