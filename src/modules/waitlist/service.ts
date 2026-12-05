import type pg from 'pg';
import { CommitThenThrow, pool, withTransaction } from '../../db/pool.js';
import { errors } from '../../lib/errors.js';
import * as ordersRepo from '../orders/repo.js';
import { lockTypesExpiringOverdue } from '../orders/service.js';
import * as repo from './repo.js';

// Waitlist join / leave / position (docs/API.md "Waitlist contract (D-036)"). Public routes: any authenticated user,
// no org or team checks (CR-1.30). Promotion lives in promote.ts and runs inside the releasing transactions.

const eventNotFound = () => errors.notFound('Event not found');
const typeNotFound = () => errors.notFound('Ticket type not found');
const notOnList = () => errors.notFound('You are not on this waitlist');
const alreadyOnList = () => errors.conflict('already_on_waitlist', 'You are already on this waitlist');

function isUniqueViolation(err: unknown, constraint: string): boolean {
  const e = err as { code?: unknown; constraint?: unknown };
  return e.code === '23505' && e.constraint === constraint;
}

/**
 * L2 event share, then 404 unless the event is published and the type is one of its types (types never move between
 * events, so the membership read needs no lock). Returns the locked event row.
 */
async function lockPublishedEventWithType(
  client: pg.PoolClient,
  eventId: string,
  ttId: string,
): Promise<ordersRepo.OrderEventRow> {
  const event = await ordersRepo.lockEventShare(client, eventId);
  if (!event || event.status !== 'published') throw eventNotFound();
  const known = await ordersRepo.ticketTypeIdsOfEvent(client, eventId, [ttId]);
  if (!known.has(ttId)) throw typeNotFound();
  return event;
}

/**
 * POST .../waitlist. Locks: L2 event share → L3 the type ∪ types of its overdue orders → L4 those orders (inline
 * expiry, which may promote people already waiting, D-053) → L6 insert. Checks after the locks, in contract order:
 * 404 → 409 sales_closed (clock read after the locks, D-051) → 409 not_sold_out → 409 already_on_waitlist.
 * Returns the position at commit.
 */
export async function join(userId: string, eventId: string, ttId: string, holdSeconds: number): Promise<number> {
  try {
    return await withTransaction(async (client) => {
      const event = await lockPublishedEventWithType(client, eventId, ttId);
      const [tt] = await lockTypesExpiringOverdue(client, [{ ticket_type_id: ttId, need: 1 }], holdSeconds);
      if (!tt) throw typeNotFound();

      // A rejection here keeps the inline expiry above and the promotions it caused (D-053): commit, then throw.
      if (BigInt(await ordersRepo.clockMicros(client)) >= BigInt(event.starts_at_us)) {
        return new CommitThenThrow(errors.conflict('sales_closed', 'The event has started: its waitlists are closed'));
      }
      if (tt.quantity - tt.sold_count - tt.held_count > 0) {
        return new CommitThenThrow(errors.conflict('not_sold_out', 'This ticket type is not sold out'));
      }
      if (await repo.isOnList(client, ttId, userId)) return new CommitThenThrow(alreadyOnList());
      return repo.insertEntry(client, ttId, userId);
    });
  } catch (err) {
    // Backstop only: joins of one type are serialised by its L3 lock, so the check above sees any earlier join.
    if (isUniqueViolation(err, 'waitlist_entries_one_per_user')) throw alreadyOnList();
    throw err;
  }
}

/**
 * DELETE .../waitlist. Locks: L2 event share → L3 the type → L6 delete. Under the type's lock a racing promotion has
 * either already removed the entry (→ 404) or will not see it. Leaving releases no stock.
 */
export function leave(userId: string, eventId: string, ttId: string): Promise<void> {
  return withTransaction(async (client) => {
    await lockPublishedEventWithType(client, eventId, ttId);
    await ordersRepo.lockTicketTypes(client, [ttId]);
    if (!(await repo.deleteEntry(client, ttId, userId))) throw notOnList();
  });
}

/** GET .../waitlist/me: one unlocked read. 404 for an unknown/unpublished event, a foreign type, or not on the list. */
export async function position(userId: string, eventId: string, ttId: string): Promise<number> {
  const pos = await repo.findPosition(pool, eventId, ttId, userId);
  if (pos === undefined) throw notOnList();
  return pos;
}
