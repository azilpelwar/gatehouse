import { randomBytes } from 'node:crypto';
import type { Db } from '../../db/pool.js';
import { errors } from '../../lib/errors.js';
import * as repo from './repo.js';

/**
 * Issues one ticket per unit of `items` for a paid order, held by the buyer (SPEC:238–239), and returns the order's
 * tickets with their codes (buyer view, D-030). Shared by payment, free orders and free waitlist promotions.
 * Codes are 32 random bytes as base64url (≥ 128 bits).
 */
export async function issueTickets(client: Db, order: repo.OrderRow, items: repo.ItemRow[]): Promise<repo.Ticket[]> {
  const buyer = await repo.findBuyer(client, order.user_id);
  if (!buyer) throw errors.unauthenticated();
  const tickets = items.flatMap((i) =>
    Array.from({ length: i.quantity }, () => ({
      ticket_type_id: i.ticket_type_id,
      price_cents: Number(i.unit_price_cents),
      code: randomBytes(32).toString('base64url'),
    })),
  );
  await repo.insertTickets(client, order.id, order.event_id, buyer, tickets);
  return (await repo.listOrderTickets(client, order.id)).map((t) => repo.toTicket(t, true));
}
