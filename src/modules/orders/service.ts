import { createHash } from 'node:crypto';
import type pg from 'pg';
import { CommitThenThrow, pool, withTransaction, type Db } from '../../db/pool.js';
import { AppError, errors } from '../../lib/errors.js';
import { isUuid, sortedIds } from '../../lib/ids.js';
import type { CursorPosition } from '../../lib/pagination.js';
import { salesBounds, type TicketTypeRow } from '../events/repo.js';
import { findRole } from '../orgs/repo.js';
import { canSee, loadAccess } from '../teams/access.js';
import { emit } from '../webhooks/service.js';
import { promoteWaiting } from '../waitlist/promote.js';
import { countWaiting } from '../waitlist/repo.js';
import * as repo from './repo.js';
import type { CreateOrderBody, PaymentOutcome } from './schema.js';
import { issueTickets } from './tickets.js';

export { toOrder, toTicket } from './repo.js';

/** Idempotency scope of order creation (idempotency_keys.scope, D-031). */
const SCOPE = 'create_order';

const orderNotFound = () => errors.notFound('Order not found');
const invalidState = () =>
  errors.conflict('invalid_order_state', 'Only a pending order that has not expired can be changed');

// ---- Inventory ----

/**
 * Gives units held by a pending order back: held_count −= quantity per type, then the waitlist gets them first
 * (promoteWaiting, L6 under the same L3 locks, D-036); what nobody waits for stays on public sale. The caller holds
 * the L3 locks of every type in `items` (and L2 share on the event) and has already moved the order out of `pending`.
 * `holdSeconds` is the hold of any order created by a promotion.
 */
export async function releaseHeld(
  client: pg.PoolClient,
  items: { ticket_type_id: string; quantity: number }[],
  holdSeconds: number,
): Promise<void> {
  // Summed per type first: an UPDATE ... FROM with two rows for one target row applies only one of them.
  const perType = new Map<string, number>();
  for (const i of items) perType.set(i.ticket_type_id, (perType.get(i.ticket_type_id) ?? 0) + i.quantity);
  const released = [...perType].map(([ticket_type_id, quantity]) => ({ ticket_type_id, quantity }));
  await repo.subtractHeld(client, released);
  await promoteWaiting(client, released, holdSeconds);
}

/** Expires pending orders the caller holds at L4 (with all their types at L3): two statements however many. */
async function expireLocked(
  client: pg.PoolClient,
  orderIds: string[],
  items: repo.ItemRow[],
  holdSeconds: number,
): Promise<void> {
  if (orderIds.length === 0) return;
  await repo.expireOrders(client, orderIds);
  await releaseHeld(client, items, holdSeconds);
}

// ---- Access (SPEC:117–121, D-066) ----

/**
 * Who the caller is to this order: its buyer, or an owner/staff of the order's org who covers its event (CR-1 rule 8).
 * Anyone else, including staff who don't cover the event and an unknown order, → 404. Unlocked read: for routes and
 * reads; writes re-check the order's state under their locks.
 */
export async function resolveOrderAccess(
  db: Db,
  callerId: string,
  order: repo.OrderWithTeamRow | undefined,
): Promise<'buyer' | 'member'> {
  if (!order) throw orderNotFound();
  if (order.user_id === callerId) return 'buyer';
  const role = await findRole(db, order.org_id, callerId);
  if (role) {
    const access = await loadAccess(db, order.org_id, callerId, role);
    if (canSee(access, order.event_team_id)) return 'member';
  }
  throw orderNotFound();
}

/** Pay and cancel are the buyer's only: an org member who can see the order gets 403 (SPEC:121), anyone else 404. */
export async function requireBuyer(callerId: string, orderId: string): Promise<repo.OrderWithTeamRow> {
  const order = await repo.findOrderWithTeam(pool, orderId);
  if ((await resolveOrderAccess(pool, callerId, order)) !== 'buyer') throw errors.forbidden();
  return order!;
}

// ---- Create (D-026–D-032, D-053) ----

export type BodyResult = { ok: true; data: CreateOrderBody } | { ok: false; error: AppError };

export type CreateOrderInput = {
  userId: string;
  eventId: string;
  /** The Idempotency-Key header if well-formed; undefined if missing or malformed (→ 400 on the normal path). */
  key: string | undefined;
  /** The body as validated by the route; the error is thrown only where the check order puts it (D-031). */
  body: BodyResult;
  holdSeconds: number;
};

export type StoredResponse = { status: number; body: unknown };

/** Lines summed per ticket type, keyed by the lower-cased id. */
function sumLines(body: CreateOrderBody): Map<string, number> {
  const sums = new Map<string, number>();
  for (const l of body.items) {
    const id = l.ticket_type_id.toLowerCase();
    sums.set(id, (sums.get(id) ?? 0) + l.quantity);
  }
  return sums;
}

/** D-031: sha256 of the event id and the lines summed per type and sorted, from the request alone. */
function requestHash(eventId: string, body: CreateOrderBody): string {
  const lines = [...sumLines(body).entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return createHash('sha256')
    .update(JSON.stringify([eventId, lines]))
    .digest('hex');
}

function requireBody(body: BodyResult): CreateOrderBody {
  if (!body.ok) throw body.error;
  return body.data;
}

/** 400 naming the first line whose ticket type isn't a type of this event (a non-UUID can't be one). */
async function checkTypesBelong(client: pg.PoolClient, eventId: string, body: CreateOrderBody): Promise<void> {
  const candidates = sortedIds(
    body.items.filter((l) => isUuid(l.ticket_type_id)).map((l) => l.ticket_type_id.toLowerCase()),
  );
  const known =
    candidates.length > 0 ? await repo.ticketTypeIdsOfEvent(client, eventId, candidates) : new Set<string>();
  const bad = body.items.findIndex((l) => !known.has(l.ticket_type_id.toLowerCase()));
  if (bad >= 0) throw errors.validation(`items.${bad}.ticket_type_id: must be a ticket type of this event`);
}

/** Rounds of "lock, rediscover, widen the lock set" before inline expiry settles for what it holds (D-079). */
const MAX_EXPIRY_LOCK_ROUNDS = 4;

/**
 * Overdue pending orders holding any requested type, with all their items, sized by the request's need plus the
 * people already waiting on each type (released units go to them first, FIFO promotion, D-036, D-077). Without the
 * waiting count, one expired unit would go to the head of the list and a second overdue unit would stay hidden,
 * giving a buyer a false sold_out or letting a join in although a unit is free. Bounded by the request plus the
 * demand already queued on its types (D-070, D-077).
 */
async function discoverOverdue(
  client: pg.PoolClient,
  wanted: { ticket_type_id: string; need: number }[],
): Promise<repo.ItemRow[]> {
  const waiting = await countWaiting(
    client,
    wanted.map((w) => w.ticket_type_id),
  );
  const sized = wanted.map((w) => ({
    ticket_type_id: w.ticket_type_id,
    need: w.need + (waiting.get(w.ticket_type_id) ?? 0),
  }));
  const maxOrders = sized.reduce((n, w) => n + w.need, 0);
  return repo.findOverdueItems(client, sized, maxOrders);
}

/**
 * Inline expiry (D-053, D-077, D-079, docs/ARCHITECTURE.md). Returns the requested types' rows as they stand after
 * expiry, all held at L3.
 * 1. Discover without locks: which overdue orders, and so which extra types, the L3 batch must include.
 * 2. SAVEPOINT, then L3 on requested ∪ those types, one sorted statement.
 * 3. Discover AGAIN under L3. Joins and promotions on the requested types hold their L3 lock, so the waiting counts
 *    are now exact, and the overdue holds are re-read with the clock after the lock: demand that grew (or holds that
 *    became overdue) since step 1 is seen here. If an order found now has a type outside the batch, ROLLBACK TO
 *    SAVEPOINT releases the L3 locks taken in step 2 (Postgres releases locks taken after a savepoint), the batch is
 *    widened and step 2 runs again: a new L3 lock is never taken while holding L3 rows out of order, nor after L4.
 *    After MAX_EXPIRY_LOCK_ROUNDS, orders with outside types are left to the sweeper (≤ 1 s), as before.
 * 4. L4 on those orders, sorted; each still pending and overdue after every lock (clock_timestamp(), D-051, D-070) is
 *    expired, releasing its units to the waitlist first.
 */
export async function lockTypesExpiringOverdue(
  client: pg.PoolClient,
  wanted: { ticket_type_id: string; need: number }[],
  holdSeconds: number,
): Promise<TicketTypeRow[]> {
  const requested = wanted.map((w) => w.ticket_type_id);
  const lockSet = new Set(requested);
  for (const item of await discoverOverdue(client, wanted)) lockSet.add(item.ticket_type_id);

  let overdueItems: repo.ItemRow[];
  let lockIds: string[];
  let types: TicketTypeRow[];
  for (let round = 1; ; round++) {
    lockIds = sortedIds(lockSet);
    await client.query('SAVEPOINT inline_expiry_locks');
    types = await repo.lockTicketTypes(client, lockIds);
    overdueItems = await discoverOverdue(client, wanted);
    const outside = overdueItems.filter((i) => !lockSet.has(i.ticket_type_id));
    if (outside.length === 0 || round >= MAX_EXPIRY_LOCK_ROUNDS) break;
    await client.query('ROLLBACK TO SAVEPOINT inline_expiry_locks');
    for (const item of outside) lockSet.add(item.ticket_type_id);
  }
  await client.query('RELEASE SAVEPOINT inline_expiry_locks'); // keeps the locks; only ends the savepoint

  const byOrder = new Map<string, repo.ItemRow[]>();
  for (const item of overdueItems) {
    const list = byOrder.get(item.order_id);
    if (list) list.push(item);
    else byOrder.set(item.order_id, [item]);
  }
  // Only orders whose every type is in the batch: never L3 after L4.
  const eligible = sortedIds(
    [...byOrder].filter(([, items]) => items.every((i) => lockSet.has(i.ticket_type_id))).map(([id]) => id),
  );
  if (eligible.length > 0) {
    const lockedOrders = await repo.lockOrders(client, eligible);
    // Every lock is held now: read the clock (D-051).
    const overdue = await repo.overdueAfterLocks(
      client,
      lockedOrders.map((o) => o.id),
    );
    const expiring = lockedOrders.filter((o) => o.status === 'pending' && overdue.has(o.id));
    if (expiring.length > 0) {
      await expireLocked(
        client,
        expiring.map((o) => o.id),
        expiring.flatMap((o) => byOrder.get(o.id)!),
        holdSeconds,
      );
      types = await repo.readTicketTypes(client, lockIds);
    }
  }
  const requestedSet = new Set(requested);
  return types.filter((t) => requestedSet.has(t.id));
}

/**
 * The per-line request rules, each over every line before the next: max_per_order (400 max_per_order_exceeded), then
 * the sales window (409 sales_closed, D-026). `nowUs` is the database clock in epoch microseconds.
 */
function checkLineRules(lines: { tt: TicketTypeRow; quantity: number }[], nowUs: bigint, eventStartUs: bigint): void {
  for (const { tt, quantity } of lines) {
    if (quantity > tt.max_per_order) {
      throw new AppError(
        400,
        'max_per_order_exceeded',
        `items: ${quantity} units of ticket type ${tt.id} exceed its max_per_order of ${tt.max_per_order}`,
      );
    }
  }
  for (const { tt } of lines) {
    if (!salesOpen(tt, nowUs, eventStartUs)) {
      throw errors.conflict('sales_closed', `Sales for ticket type ${tt.id} are closed`);
    }
  }
}

/** D-026: open iff sales_start ≤ now < min(sales_end, event start); null bounds are ignored. Epoch microseconds. */
function salesOpen(tt: TicketTypeRow, nowUs: bigint, eventStartUs: bigint): boolean {
  const { sales_start, sales_end } = salesBounds(tt);
  if (sales_start !== null && nowUs < sales_start) return false;
  if (sales_end !== null && nowUs >= sales_end) return false;
  return nowUs < eventStartUs;
}

/**
 * POST /events/{eventId}/orders, check order per docs/API.md. Locks: L0 key → L2 event share → L3 requested ∪ types of
 * overdue orders (one sorted batch) → L4 overdue orders (sorted) → writes; outbox and key row last.
 */
export function createOrder(input: CreateOrderInput): Promise<StoredResponse> {
  const { userId, eventId, key } = input;
  return withTransaction(async (client) => {
    // L0 and replay (D-031): a stored key answers from the request alone, never from current business state.
    if (key !== undefined) {
      await repo.lockIdempotencyKey(client, userId, SCOPE, key);
      const stored = await repo.findIdempotencyKey(client, userId, SCOPE, key);
      if (stored) {
        const body = requireBody(input.body);
        if (stored.request_hash !== requestHash(eventId, body)) {
          throw errors.conflict(
            'idempotency_conflict',
            'This Idempotency-Key was already used with a different request',
          );
        }
        return { status: stored.response_status, body: stored.response_body };
      }
    }

    // 404 before 400 (D-009): the event, locked L2 FOR SHARE so a concurrent cancel can't slip in.
    const event = await repo.lockEventShare(client, eventId);
    if (!event || event.status !== 'published') throw errors.notFound('Event not found');

    const body = requireBody(input.body);
    if (key === undefined) {
      throw errors.validation('Idempotency-Key: header is required, 1 to 255 printable ASCII characters');
    }
    await checkTypesBelong(client, eventId, body);

    const sums = sumLines(body);
    const requested = sortedIds(sums.keys());
    const eventStartUs = BigInt(event.starts_at_us);

    // Pre-check, unlocked (D-071): a request that breaks max_per_order or the sales window is rejected before it
    // takes any ticket-type lock or does any inline-expiry work. Only valid requests reach the expiry below, so each
    // type's expiry need is at most its max_per_order (≤ 1,000). Ticket types never move between events.
    const unlocked = await repo.readTicketTypes(client, requested);
    checkLineRules(
      unlocked.map((tt) => ({ tt, quantity: sums.get(tt.id)! })),
      BigInt(await repo.clockMicros(client)),
      eventStartUs,
    );

    const types = await lockTypesExpiringOverdue(
      client,
      unlocked.map((tt) => ({ ticket_type_id: tt.id, need: Math.min(sums.get(tt.id)!, tt.max_per_order) })),
      input.holdSeconds,
    );
    const byId = new Map(types.map((t) => [t.id, t]));
    const lines = requested.map((id) => ({ tt: byId.get(id)!, quantity: sums.get(id)! }));

    // Authoritative re-check under the L3 locks, with the clock read after them (D-051): a concurrent PATCH may have
    // lowered max_per_order or moved the window since the pre-check. Nothing is written before these checks except
    // the inline expiry above, which is kept when they reject the request (D-053: the expired holds are released and
    // anyone waiting is promoted now, not at the next sweep; the buyer then sees sold_out while anyone waits).
    try {
      checkLineRules(lines, BigInt(await repo.clockMicros(client)), eventStartUs);
      for (const { tt, quantity } of lines) {
        if (tt.quantity - tt.sold_count - tt.held_count < quantity) {
          throw errors.conflict('sold_out', `Not enough tickets left for ticket type ${tt.id}`);
        }
      }
    } catch (err) {
      if (err instanceof AppError) return new CommitThenThrow(err);
      throw err;
    }

    const items = lines.map(({ tt, quantity }) => ({
      ticket_type_id: tt.id,
      quantity,
      unit_price_cents: tt.price_cents,
    }));
    const totalCents = items.reduce((sum, i) => sum + i.quantity * i.unit_price_cents, 0);
    const paid = totalCents === 0; // D-027: free orders skip pending
    const orderRow = await repo.insertOrder(client, {
      userId,
      eventId,
      orgId: event.org_id,
      totalCents,
      paid,
      holdSeconds: input.holdSeconds,
    });
    const itemRows = await repo.insertItems(client, orderRow.id, items);
    const order = repo.toOrder(orderRow, itemRows);
    let tickets: repo.Ticket[] = [];
    if (paid) {
      await repo.addSold(client, items);
      tickets = await issueTickets(client, orderRow, itemRows);
      // D-029: a free order is paid, so order.paid fires (outbox, last statements; CR-1.28b: the order's event).
      await emit(client, event.org_id, eventId, 'order.paid', { order });
    } else {
      await repo.addHeld(client, items);
    }

    const response: StoredResponse = { status: 201, body: { order, tickets } };
    if (key !== undefined) {
      await repo.insertIdempotencyKey(
        client,
        userId,
        SCOPE,
        key,
        requestHash(eventId, body),
        response.status,
        response.body,
      );
    }
    return response;
  });
}

// ---- Payment, cancellation and expiry ----

/**
 * L4 on one order, then its deadline compared with the database clock read AFTER the lock (D-051). The caller already
 * holds L2 and L3 (every type of the order), so this is the last lock: a request that queued behind another
 * transaction past `expires_at` sees `overdue: true`.
 */
export async function lockOrderForStateChange(
  client: pg.PoolClient,
  orderId: string,
): Promise<(repo.LockedOrderRow & { overdue: boolean }) | undefined> {
  const [locked] = await repo.lockOrders(client, [orderId]);
  if (!locked) return undefined;
  const overdue = await repo.overdueAfterLocks(client, [orderId]);
  return { ...locked, overdue: overdue.has(orderId) };
}

/** Pay an order returned by requireBuyer. Only the validated mock outcome reaches this transaction. */
export async function payOrder(
  found: repo.OrderWithTeamRow,
  outcome: PaymentOutcome,
): Promise<{ order: repo.Order; tickets: repo.Ticket[] }> {
  const items = await repo.listItems(pool, [found.id]);
  return withTransaction(async (client) => {
    await repo.lockEventShare(client, found.event_id);
    await repo.lockTicketTypes(client, sortedIds(items.map((i) => i.ticket_type_id)));
    const locked = await lockOrderForStateChange(client, found.id);
    if (!locked || locked.status !== 'pending' || locked.overdue) throw invalidState();
    if (outcome === 'declined') throw new AppError(402, 'payment_declined', 'Payment declined');

    // The locked read gives expiry precedence over decline. An approval must still be payable at the UPDATE.
    const row = await repo.markOrderPaid(client, found.id, found.user_id);
    if (!row) throw invalidState();
    await repo.sellHeld(client, items);
    const order = repo.toOrder(row, items);
    const tickets = await issueTickets(client, row, items);
    await repo.insertPayment(client, row);
    await emit(client, row.org_id, row.event_id, 'order.paid', { order });
    return { order, tickets };
  });
}

/**
 * POST /orders/{orderId}/cancel. Access first (404/403, unlocked), then L2 event share → L3 all the order's types
 * (sorted, one statement) → L4 order, and the state re-checked with clock_timestamp() (D-051), then again by the
 * cancelling UPDATE itself. An overdue order is not expired here: it is 409 and stays as it is until expiry runs.
 */
export async function cancelOrder(callerId: string, orderId: string, holdSeconds: number): Promise<repo.Order> {
  const found = await requireBuyer(callerId, orderId);
  const items = await repo.listItems(pool, [orderId]);
  return withTransaction(async (client) => {
    await repo.lockEventShare(client, found.event_id);
    await repo.lockTicketTypes(client, sortedIds(items.map((i) => i.ticket_type_id)));
    const locked = await lockOrderForStateChange(client, orderId);
    if (!locked || locked.status !== 'pending' || locked.overdue) throw invalidState();
    // The deadline may pass between the locked read and here: the UPDATE re-checks it, and 0 rows → 409 with
    // nothing released (the hold stays until expiry runs; no promotion).
    const row = await repo.cancelPendingOrder(client, orderId, found.user_id);
    if (!row) throw invalidState();
    await releaseHeld(client, items, holdSeconds);
    return repo.toOrder(row, items);
  });
}

/**
 * Sweeper: expires one order if it is still pending and overdue once locked, with the full lock order (L2 share →
 * L3 all its types → L4). True if it was expired by this call.
 */
export async function expireOverdueOrder(orderId: string, holdSeconds: number): Promise<boolean> {
  const order = await repo.findOrder(pool, orderId);
  if (!order || order.status !== 'pending') return false;
  const items = await repo.listItems(pool, [orderId]);
  return withTransaction(async (client) => {
    await repo.lockEventShare(client, order.event_id);
    await repo.lockTicketTypes(client, sortedIds(items.map((i) => i.ticket_type_id)));
    const locked = await lockOrderForStateChange(client, orderId);
    if (!locked || locked.status !== 'pending' || !locked.overdue) return false;
    await expireLocked(client, [orderId], items, holdSeconds);
    return true;
  });
}

// ---- Reads ----

/** GET /orders/{orderId}: codes only for the buyer (D-030). */
export async function getOrder(
  callerId: string,
  orderId: string,
): Promise<{ order: repo.Order; tickets: repo.Ticket[] }> {
  const row = await repo.findOrderWithTeam(pool, orderId);
  const viewer = await resolveOrderAccess(pool, callerId, row);
  // A payment may commit after the order read. Keep tickets consistent with a pending snapshot.
  const [items, tickets] = await Promise.all([
    repo.listItems(pool, [orderId]),
    row!.status === 'pending' ? [] : repo.listOrderTickets(pool, orderId),
  ]);
  return {
    order: repo.toOrder(row!, items),
    tickets: tickets.map((t) => repo.toTicket(t, viewer === 'buyer')),
  };
}

export type OrderPage = { rows: repo.OrderListRow[]; items: Map<string, repo.ItemRow[]> };

/** Items for a page of orders, loaded in one query. */
async function withItems(rows: repo.OrderListRow[]): Promise<OrderPage> {
  const items = new Map<string, repo.ItemRow[]>();
  for (const item of await repo.listItems(
    pool,
    rows.map((r) => r.id),
  )) {
    const list = items.get(item.order_id);
    if (list) list.push(item);
    else items.set(item.order_id, [item]);
  }
  return { rows, items };
}

/** `limit + 1` rows for toPage. */
export async function listMyOrders(userId: string, limit: number, after: CursorPosition | undefined) {
  return withItems(await repo.listUserOrders(pool, userId, limit + 1, after));
}

/** `limit + 1` rows for toPage. */
export function listMyTickets(userId: string, limit: number, after: CursorPosition | undefined) {
  return repo.listHolderTickets(pool, userId, limit + 1, after);
}

/** `limit + 1` rows for toPage. `teams` from eventTeamFilter (CR-1 rule 8). */
export async function listOrgOrders(
  orgId: string,
  teams: string[] | null,
  limit: number,
  after: CursorPosition | undefined,
) {
  return withItems(await repo.listOrgOrders(pool, orgId, teams, limit + 1, after));
}
