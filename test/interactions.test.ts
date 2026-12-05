// Cross-operation interaction tests (docs/PLAN.md "Interaction tests", docs/ARCHITECTURE.md "Lock order and how
// operations interact", D-036, D-037, D-049). Each test races two operations that touch the same rows, repeats the
// race ROUNDS times, and checks the end state plus zero deadlock/serialisation retries (a retry means a lock-order bug).
// Contracts: docs/API.md orders/pay/cancel, refunds, ledger, waitlist, event cancel, check-in, ticket-type PATCH.
import { randomUUID } from 'node:crypto';
import type { FastifyInstance, LightMyRequestResponse } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { pool, transactionRetryCount } from '../src/db/pool.js';
import { authHeader, createTestApp } from './helpers/app.js';
import { createUser } from './helpers/auth.js';
import { resetDb } from './helpers/db.js';

const GOOD_CARD = '4242424242424242';
const ROUNDS = 20;

type User = Awaited<ReturnType<typeof createUser>>;
type Item = { ticket_type_id: string; quantity: number };
type Order = { id: string; status: string; total_cents: number; items: Array<Item & { unit_price_cents: number }> };
type Ticket = { id: string; code: string; ticket_type_id: string; status: string };

let app: FastifyInstance;
let owner: User;
let buyers: User[];

beforeAll(async () => {
  await resetDb();
  // Sweeper and webhook worker off: the only things that change state are the requests each test sends.
  app = await createTestApp({ config: { orderSweeperEnabled: false, webhookWorkerEnabled: false } });
  await app.ready();
  owner = await createUser(app, { name: 'Owner' });
  buyers = await Promise.all(Array.from({ length: 4 }, (_, i) => createUser(app, { name: `Buyer ${i}` })));
});

afterAll(async () => {
  await app?.close();
  await pool.end();
});

// ---------------------------------------------------------------------------------------------------------------
// Helpers

function send(
  method: 'GET' | 'POST' | 'PATCH' | 'DELETE',
  url: string,
  token?: string,
  payload?: object,
  headers: Record<string, string> = {},
) {
  return app.inject({ method, url, headers: { ...(token ? authHeader(token) : {}), ...headers }, payload });
}

/** "201", or "409 sold_out" for an error: compact enough to compare against an allow-list. */
function outcome(res: LightMyRequestResponse): string {
  if (res.statusCode < 300) return String(res.statusCode);
  let code: string;
  try {
    code = String((res.json() as { error?: { code?: unknown } }).error?.code);
  } catch {
    code = 'non-json';
  }
  return `${res.statusCode} ${code}`;
}

function expectOutcome(res: LightMyRequestResponse, allowed: string[]) {
  expect(allowed, `${outcome(res)}: ${res.body}`).toContain(outcome(res));
}

async function created<T>(res: Promise<LightMyRequestResponse>, key: string): Promise<T> {
  const r = await res;
  expect(r.statusCode, r.body).toBe(201);
  return (r.json() as Record<string, T>)[key]!;
}

async function newOrg(): Promise<string> {
  const org = await created<{ id: string }>(
    send('POST', '/api/orgs', owner.token, { name: 'Interactions', slug: `ix-${randomUUID().slice(0, 12)}` }),
    'org',
  );
  return org.id;
}

async function addType(
  org: string,
  event: string,
  name: string,
  spec: { price_cents: number; quantity: number; max_per_order?: number },
): Promise<string> {
  const type = await created<{ id: string }>(
    send('POST', `/api/orgs/${org}/events/${event}/ticket-types`, owner.token, { name, ...spec }),
    'ticket_type',
  );
  return type.id;
}

/** A published event (starts in 2099, so sales are open) with the given ticket types, in order. */
async function newEvent(
  org: string,
  specs: Array<{ price_cents: number; quantity: number; max_per_order?: number }>,
): Promise<{ event: string; types: string[] }> {
  const event = await created<{ id: string }>(
    send('POST', `/api/orgs/${org}/events`, owner.token, {
      title: 'Interaction event',
      timezone: 'UTC',
      starts_at_local: '2099-06-01T18:00',
      ends_at_local: '2099-06-01T22:00',
    }),
    'event',
  );
  const types: string[] = [];
  for (const [i, spec] of specs.entries()) types.push(await addType(org, event.id, `Type ${i}`, spec));
  const published = await send('POST', `/api/orgs/${org}/events/${event.id}/publish`, owner.token);
  expect(published.statusCode, published.body).toBe(200);
  return { event: event.id, types };
}

const createOrder = (token: string, event: string, items: Item[]) =>
  send('POST', `/api/events/${event}/orders`, token, { items }, { 'idempotency-key': randomUUID() });

async function placeOrder(token: string, event: string, items: Item[]): Promise<Order> {
  return created<Order>(createOrder(token, event, items), 'order');
}

const pay = (order: string, token: string) =>
  send('POST', `/api/orders/${order}/pay`, token, { card_number: GOOD_CARD });

const cancelOrder = (order: string, token: string) => send('POST', `/api/orders/${order}/cancel`, token);

const cancelEvent = (org: string, event: string) =>
  send('POST', `/api/orgs/${org}/events/${event}/cancel`, owner.token);

const refund = (org: string, order: string, ticketIds: string[]) =>
  send(
    'POST',
    `/api/orgs/${org}/orders/${order}/refunds`,
    owner.token,
    { ticket_ids: ticketIds },
    { 'idempotency-key': randomUUID() },
  );

const checkIn = (org: string, event: string, code: string) =>
  send('POST', `/api/orgs/${org}/events/${event}/check-in`, owner.token, { code });

async function paidOrder(token: string, event: string, items: Item[]): Promise<{ order: Order; tickets: Ticket[] }> {
  const order = await placeOrder(token, event, items);
  const paid = await pay(order.id, token);
  expect(paid.statusCode, paid.body).toBe(200);
  return { order, tickets: (paid.json() as { tickets: Ticket[] }).tickets };
}

async function typeCounts(type: string) {
  const { rows } = await pool.query<{ quantity: number; sold_count: number; held_count: number }>(
    'SELECT quantity, sold_count, held_count FROM ticket_types WHERE id = $1',
    [type],
  );
  return rows[0]!;
}

/** Everything the database holds about one order, in a comparable form. */
async function orderState(order: string) {
  const [o, ledger, tickets, refunded] = await Promise.all([
    pool.query<{ status: string }>('SELECT status FROM orders WHERE id = $1', [order]),
    pool.query<{ type: string; amount_cents: number }>(
      'SELECT type, amount_cents::int AS amount_cents FROM ledger_entries WHERE order_id = $1 ORDER BY type, created_at',
      [order],
    ),
    pool.query<{ id: string; status: string }>('SELECT id, status FROM tickets WHERE order_id = $1 ORDER BY id', [
      order,
    ]),
    pool.query<{ ticket_id: string }>(
      `SELECT rt.ticket_id FROM refund_tickets rt JOIN refunds r ON r.id = rt.refund_id
        WHERE r.order_id = $1 ORDER BY rt.ticket_id`,
      [order],
    ),
  ]);
  return {
    status: o.rows[0]?.status,
    ledger: ledger.rows,
    tickets: tickets.rows,
    refundedTicketIds: refunded.rows.map((r) => r.ticket_id),
  };
}

async function ledgerSummary(org: string) {
  const res = await send('GET', `/api/orgs/${org}/ledger?limit=1`, owner.token);
  expect(res.statusCode, res.body).toBe(200);
  return (res.json() as { summary: { gross_cents: number; refunded_cents: number; net_cents: number } }).summary;
}

/** What the ledger summary must be, recomputed from orders and tickets (SPEC:266). */
async function expectedLedger(org: string) {
  const { rows } = await pool.query<{ gross: number; refunded: number }>(
    `SELECT
       (SELECT coalesce(sum(o.total_cents), 0)::int FROM orders o
         WHERE o.org_id = $1
           AND EXISTS (SELECT 1 FROM ledger_entries l WHERE l.order_id = o.id AND l.type = 'payment')) AS gross,
       (SELECT coalesce(sum(t.price_cents), 0)::int FROM tickets t JOIN orders o ON o.id = t.order_id
         WHERE o.org_id = $1 AND t.status = 'void') AS refunded`,
    [org],
  );
  const { gross, refunded } = rows[0]!;
  return { gross_cents: gross, refunded_cents: refunded, net_cents: gross - refunded };
}

/** Deterministic PRNG so the storm makes the same choices every run (contention still varies). */
function mulberry32(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// ---------------------------------------------------------------------------------------------------------------

describe('pay vs event cancel', () => {
  it('ends either paid-then-refunded with payment and refund entries, or cancelled with 409 and no ledger', async () => {
    const retries = transactionRetryCount();
    const org = await newOrg();
    const buyer = buyers[0]!;
    for (let round = 0; round < ROUNDS; round++) {
      const { event, types } = await newEvent(org, [{ price_cents: 2500, quantity: 10 }]);
      const type = types[0]!;
      const order = await placeOrder(buyer.token, event, [{ ticket_type_id: type, quantity: 2 }]);

      const [paid, cancelled] = await Promise.all([pay(order.id, buyer.token), cancelEvent(org, event)]);

      expect(cancelled.statusCode, cancelled.body).toBe(200);
      expectOutcome(paid, ['200', '409 invalid_order_state']);
      const state = await orderState(order.id);
      if (paid.statusCode === 200) {
        expect(state.status).toBe('refunded');
        expect(state.ledger).toEqual([
          { type: 'payment', amount_cents: 5000 },
          { type: 'refund', amount_cents: 5000 },
        ]);
        expect(state.tickets.map((t) => t.status)).toEqual(['void', 'void']);
        expect(state.refundedTicketIds).toEqual(state.tickets.map((t) => t.id));
      } else {
        expect(state).toEqual({ status: 'cancelled', ledger: [], tickets: [], refundedTicketIds: [] });
      }
      expect(await typeCounts(type)).toMatchObject({ sold_count: 0, held_count: 0 });
    }
    expect(await ledgerSummary(org)).toEqual(await expectedLedger(org));
    expect(transactionRetryCount()).toBe(retries);
  });
});

describe('order create vs event cancel', () => {
  it('leaves no pending or paid order behind: each created order is cancelled or refunded, or the create got 404', async () => {
    const retries = transactionRetryCount();
    const org = await newOrg();
    const buyer = buyers[1]!;
    for (let round = 0; round < ROUNDS; round++) {
      // Type 0 is paid (order starts pending), type 1 is free (order is created directly as paid, D-027).
      const { event, types } = await newEvent(org, [
        { price_cents: 1500, quantity: 20 },
        { price_cents: 0, quantity: 20 },
      ]);
      const lines: Item[][] = [
        [{ ticket_type_id: types[0]!, quantity: 1 }],
        [{ ticket_type_id: types[1]!, quantity: 1 }],
        [{ ticket_type_id: types[0]!, quantity: 2 }],
      ];

      const [cancelled, ...creates] = await Promise.all([
        cancelEvent(org, event),
        ...lines.map((items) => createOrder(buyer.token, event, items)),
      ]);

      expect(cancelled!.statusCode, cancelled!.body).toBe(200);
      for (const res of creates) expectOutcome(res, ['201', '404 not_found']);
      const createdIds = creates
        .filter((r) => r.statusCode === 201)
        .map((r) => (r.json() as { order: Order }).order.id)
        .sort();

      const { rows } = await pool.query<{ id: string; status: string; total_cents: number }>(
        'SELECT id, status, total_cents::int AS total_cents FROM orders WHERE event_id = $1 ORDER BY id',
        [event],
      );
      expect(rows.map((r) => r.id)).toEqual(createdIds);
      for (const row of rows) {
        expect(['cancelled', 'refunded']).toContain(row.status);
        // A free order is `paid` at birth, so cancellation must refund it (0 cents, D-037); a pending one is cancelled.
        expect(row.status).toBe(row.total_cents === 0 ? 'refunded' : 'cancelled');
      }
      const live = await pool.query('SELECT id FROM tickets WHERE event_id = $1 AND status <> $2', [event, 'void']);
      expect(live.rows).toEqual([]);
      for (const type of types) expect(await typeCounts(type)).toMatchObject({ sold_count: 0, held_count: 0 });
    }
    expect(await ledgerSummary(org)).toEqual(await expectedLedger(org));
    expect(transactionRetryCount()).toBe(retries);
  });
});

describe('buyer cancel vs pay', () => {
  it('lets exactly one of them succeed and the order ends in the winner’s state', async () => {
    const retries = transactionRetryCount();
    const org = await newOrg();
    const buyer = buyers[2]!;
    const { event, types } = await newEvent(org, [{ price_cents: 2000, quantity: 1000 }]);
    const type = types[0]!;
    let paidUnits = 0;
    for (let round = 0; round < ROUNDS; round++) {
      const order = await placeOrder(buyer.token, event, [{ ticket_type_id: type, quantity: 2 }]);

      const [paid, cancelled] = await Promise.all([pay(order.id, buyer.token), cancelOrder(order.id, buyer.token)]);

      expectOutcome(paid, ['200', '409 invalid_order_state']);
      expectOutcome(cancelled, ['200', '409 invalid_order_state']);
      expect([paid.statusCode, cancelled.statusCode].filter((s) => s === 200)).toHaveLength(1);
      const state = await orderState(order.id);
      if (paid.statusCode === 200) {
        paidUnits += 2;
        expect(state.status).toBe('paid');
        expect(state.ledger).toEqual([{ type: 'payment', amount_cents: 4000 }]);
        expect(state.tickets.map((t) => t.status)).toEqual(['valid', 'valid']);
      } else {
        expect(state).toEqual({ status: 'cancelled', ledger: [], tickets: [], refundedTicketIds: [] });
      }
      expect(await typeCounts(type)).toMatchObject({ sold_count: paidUnits, held_count: 0 });
    }
    expect(transactionRetryCount()).toBe(retries);
  });
});

describe('refund vs check-in on the same ticket', () => {
  it('lets exactly one win; the loser gets 409 ticket_checked_in or 409 ticket_void', async () => {
    const retries = transactionRetryCount();
    const org = await newOrg();
    const buyer = buyers[3]!;
    const { event, types } = await newEvent(org, [{ price_cents: 3000, quantity: 1000 }]);
    const type = types[0]!;
    for (let round = 0; round < ROUNDS; round++) {
      const { order, tickets } = await paidOrder(buyer.token, event, [{ ticket_type_id: type, quantity: 1 }]);
      const ticket = tickets[0]!;

      const [refunded, scanned] = await Promise.all([
        refund(org, order.id, [ticket.id]),
        checkIn(org, event, ticket.code),
      ]);

      expectOutcome(refunded, ['201', '409 ticket_checked_in']);
      expectOutcome(scanned, ['200', '409 ticket_void']);
      const state = await orderState(order.id);
      if (refunded.statusCode === 201) {
        expect(outcome(scanned)).toBe('409 ticket_void');
        expect(state.status).toBe('refunded');
        expect(state.tickets).toEqual([{ id: ticket.id, status: 'void' }]);
        expect(state.refundedTicketIds).toEqual([ticket.id]);
        expect(state.ledger).toEqual([
          { type: 'payment', amount_cents: 3000 },
          { type: 'refund', amount_cents: 3000 },
        ]);
      } else {
        expect(outcome(scanned)).toBe('200');
        expect(outcome(refunded)).toBe('409 ticket_checked_in');
        expect(state.status).toBe('paid');
        expect(state.tickets).toEqual([{ id: ticket.id, status: 'checked_in' }]);
        expect(state.refundedTicketIds).toEqual([]);
        expect(state.ledger).toEqual([{ type: 'payment', amount_cents: 3000 }]);
      }
    }
    expect(await ledgerSummary(org)).toEqual(await expectedLedger(org));
    expect(transactionRetryCount()).toBe(retries);
  });
});

describe('refund vs refund with different keys and overlapping tickets', () => {
  it('refunds each ticket at most once and the ledger equals the prices of the void tickets', async () => {
    const retries = transactionRetryCount();
    const org = await newOrg();
    const buyer = buyers[0]!;
    const { event, types } = await newEvent(org, [{ price_cents: 1700, quantity: 1000 }]);
    const type = types[0]!;
    for (let round = 0; round < ROUNDS; round++) {
      const { order, tickets } = await paidOrder(buyer.token, event, [{ ticket_type_id: type, quantity: 3 }]);
      const [a, b, c] = tickets.map((t) => t.id) as [string, string, string];
      // Even rounds: partial overlap ({a,b} vs {b,c}). Odd rounds: one refund covers the whole order ({a,b,c} vs {c}).
      const sets =
        round % 2 === 0
          ? [
              [a, b],
              [b, c],
            ]
          : [[a, b, c], [c]];

      const results = await Promise.all(sets.map((ids) => refund(org, order.id, ids)));

      for (const res of results) expectOutcome(res, ['201', '409 already_refunded', '409 invalid_order_state']);
      const winners = results.flatMap((res, i) => (res.statusCode === 201 ? [i] : []));
      expect(winners, results.map((r) => r.body).join('\n')).toHaveLength(1);
      const winnerIds = [...sets[winners[0]!]!].sort();

      const state = await orderState(order.id);
      expect(state.refundedTicketIds).toEqual(winnerIds);
      expect(state.tickets.filter((t) => t.status === 'void').map((t) => t.id)).toEqual(winnerIds);
      expect(state.status).toBe(winnerIds.length === 3 ? 'refunded' : 'partially_refunded');
      expect(state.ledger).toEqual([
        { type: 'payment', amount_cents: 5100 },
        { type: 'refund', amount_cents: 1700 * winnerIds.length },
      ]);
      // Refunded units go back to stock (nobody is waiting).
      expect(await typeCounts(type)).toMatchObject({ held_count: 0 });
    }
    const dupes = await pool.query('SELECT ticket_id FROM refund_tickets GROUP BY ticket_id HAVING count(*) > 1');
    expect(dupes.rows).toEqual([]);
    const live = await pool.query<{ n: number }>(
      "SELECT count(*)::int AS n FROM tickets WHERE ticket_type_id = $1 AND status <> 'void'",
      [type],
    );
    expect((await typeCounts(type)).sold_count).toBe(live.rows[0]!.n);
    expect(await ledgerSummary(org)).toEqual(await expectedLedger(org));
    expect(transactionRetryCount()).toBe(retries);
  });
});

describe('ticket-type quantity PATCH (down to sold + held) vs order create', () => {
  it('never lets sold + held exceed quantity; PATCH wins only if every create got sold_out', async () => {
    const retries = transactionRetryCount();
    const org = await newOrg();
    const buyer = buyers[1]!;
    const { event } = await newEvent(org, [{ price_cents: 1000, quantity: 1 }]);
    for (let round = 0; round < ROUNDS; round++) {
      const type = await addType(org, event, `Patched ${round}`, { price_cents: 1000, quantity: 10 });
      await paidOrder(buyer.token, event, [{ ticket_type_id: type, quantity: 3 }]); // sold 3
      await placeOrder(buyer.token, event, [{ ticket_type_id: type, quantity: 2 }]); // held 2
      const target = 5;

      const [patched, ...creates] = await Promise.all([
        send('PATCH', `/api/orgs/${org}/events/${event}/ticket-types/${type}`, owner.token, { quantity: target }),
        createOrder(buyer.token, event, [{ ticket_type_id: type, quantity: 1 }]),
        createOrder(buyer.token, event, [{ ticket_type_id: type, quantity: 1 }]),
      ]);

      expectOutcome(patched!, ['200', '409 quantity_below_sold']);
      for (const res of creates) expectOutcome(res, ['201', '409 sold_out']);
      const wonCreates = creates.filter((r) => r.statusCode === 201).length;
      const counts = await typeCounts(type);
      expect(counts.sold_count + counts.held_count).toBeLessThanOrEqual(counts.quantity);
      expect(counts).toEqual({
        quantity: patched!.statusCode === 200 ? target : 10,
        sold_count: 3,
        held_count: 2 + wonCreates,
      });
      if (patched!.statusCode === 200) {
        expect(wonCreates).toBe(0);
        expect((patched!.json() as { ticket_type: { quantity: number; remaining: number } }).ticket_type).toMatchObject(
          { quantity: target, remaining: 0 },
        );
      } else {
        expect(wonCreates).toBeGreaterThan(0);
      }
      const recount = await pool.query<{ held: number }>(
        `SELECT coalesce(sum(i.quantity), 0)::int AS held FROM order_items i JOIN orders o ON o.id = i.order_id
          WHERE i.ticket_type_id = $1 AND o.status = 'pending'`,
        [type],
      );
      expect(counts.held_count).toBe(recount.rows[0]!.held);
    }
    expect(transactionRetryCount()).toBe(retries);
  });
});

describe('waitlist leave vs promotion', () => {
  it('either promotes the leaver (off the list, has an order) or lets them go and promotes the next person', async () => {
    const retries = transactionRetryCount();
    const org = await newOrg();
    const [holder, first, second] = [buyers[0]!, buyers[1]!, buyers[2]!];
    const { event } = await newEvent(org, [{ price_cents: 2500, quantity: 1 }]);
    for (let round = 0; round < ROUNDS; round++) {
      const type = await addType(org, event, `Waitlisted ${round}`, { price_cents: 2500, quantity: 1 });
      const held = await placeOrder(holder.token, event, [{ ticket_type_id: type, quantity: 1 }]); // sold out
      const waitlist = `/api/events/${event}/ticket-types/${type}/waitlist`;
      const j1 = await send('POST', waitlist, first.token);
      expect(j1.statusCode, j1.body).toBe(201);
      expect(j1.json()).toEqual({ position: 1 });
      const j2 = await send('POST', waitlist, second.token);
      expect(j2.statusCode, j2.body).toBe(201);
      expect(j2.json()).toEqual({ position: 2 });

      const [left, cancelled] = await Promise.all([
        send('DELETE', waitlist, first.token),
        cancelOrder(held.id, holder.token),
      ]);

      expect(cancelled.statusCode, cancelled.body).toBe(200);
      expectOutcome(left, ['204', '404 not_found']);
      const promoted = await pool.query<{ user_id: string; status: string }>(
        `SELECT o.user_id, o.status FROM orders o JOIN order_items i ON i.order_id = o.id
          WHERE i.ticket_type_id = $1 AND o.id <> $2`,
        [type, held.id],
      );
      const remaining = await pool.query<{ user_id: string }>(
        'SELECT user_id FROM waitlist_entries WHERE ticket_type_id = $1 ORDER BY seq',
        [type],
      );
      if (left.statusCode === 204) {
        // The leaver is gone before the release: the next person gets the unit.
        expect(promoted.rows).toEqual([{ user_id: second.user.id, status: 'pending' }]);
        expect(remaining.rows).toEqual([]);
      } else {
        // The release came first: the leaver was promoted (so no longer on the list) and the second still waits.
        expect(promoted.rows).toEqual([{ user_id: first.user.id, status: 'pending' }]);
        expect(remaining.rows).toEqual([{ user_id: second.user.id }]);
      }
      expect(await typeCounts(type)).toEqual({ quantity: 1, sold_count: 0, held_count: 1 });
    }
    expect(transactionRetryCount()).toBe(retries);
  });
});

describe('storm: many clients buying, paying, cancelling and refunding across 3 types', () => {
  it('keeps every stock, ledger and refund invariant exact', { timeout: 30_000 }, async () => {
    const retries = transactionRetryCount();
    const org = await newOrg();
    const prices = [1500, 2500, 4000];
    const { event, types } = await newEvent(
      org,
      prices.map((price_cents) => ({ price_cents, quantity: 30 })),
    );
    const clients = await Promise.all(Array.from({ length: 30 }, (_, i) => createUser(app, { name: `Storm ${i}` })));

    const unexpected: string[] = [];
    const tally: Record<string, number> = {};
    const record = (label: string, res: LightMyRequestResponse, allowed: string[]) => {
      const o = outcome(res);
      tally[`${label} ${o}`] = (tally[`${label} ${o}`] ?? 0) + 1;
      if (!allowed.includes(o)) unexpected.push(`${label}: ${o} ${res.body}`);
    };
    const REFUND_OK = ['201', '409 already_refunded', '409 invalid_order_state'];

    async function client(user: User, seed: number) {
      const rng = mulberry32(seed);
      const pick = <T>(xs: T[]): T => xs[Math.floor(rng() * xs.length)]!;
      for (let round = 0; round < 4; round++) {
        let chosen = types.filter(() => rng() < 0.5);
        if (chosen.length === 0) chosen = [pick(types)];
        const items = chosen.map((id) => ({ ticket_type_id: id, quantity: 1 + Math.floor(rng() * 2) }));
        const placed = await createOrder(user.token, event, items);
        record('create', placed, ['201', '409 sold_out']);
        if (placed.statusCode !== 201) continue;
        const order = (placed.json() as { order: Order }).order;

        const action = rng();
        let tickets: Ticket[];
        if (action < 0.15) {
          continue; // keep the hold
        } else if (action < 0.3) {
          record('cancel', await cancelOrder(order.id, user.token), ['200']);
          continue;
        } else if (action < 0.5) {
          const [p, c] = await Promise.all([pay(order.id, user.token), cancelOrder(order.id, user.token)]);
          record('pay~cancel', p, ['200', '409 invalid_order_state']);
          record('cancel~pay', c, ['200', '409 invalid_order_state']);
          if ([p.statusCode, c.statusCode].filter((s) => s === 200).length !== 1) {
            unexpected.push(`pay vs cancel on ${order.id}: ${p.statusCode} / ${c.statusCode}`);
          }
          if (p.statusCode !== 200) continue;
          tickets = (p.json() as { tickets: Ticket[] }).tickets;
        } else {
          const p = await pay(order.id, user.token);
          record('pay', p, ['200']);
          if (p.statusCode !== 200) continue;
          tickets = (p.json() as { tickets: Ticket[] }).tickets;
        }

        const ids = tickets.map((t) => t.id);
        const r = rng();
        if (r < 0.35) {
          const subset = ids.filter(() => rng() < 0.6);
          record('refund', await refund(org, order.id, subset.length ? subset : [pick(ids)]), ['201']);
        } else if (r < 0.6) {
          // Two overlapping refunds at once: they share ids[k - 1].
          const k = 1 + Math.floor(rng() * ids.length);
          const [r1, r2] = await Promise.all([
            refund(org, order.id, ids.slice(0, k)),
            refund(org, order.id, ids.slice(k - 1)),
          ]);
          record('refund~refund', r1, REFUND_OK);
          record('refund~refund', r2, REFUND_OK);
          if ([r1.statusCode, r2.statusCode].filter((s) => s === 201).length !== 1) {
            unexpected.push(`overlapping refunds on ${order.id}: ${r1.statusCode} / ${r2.statusCode}`);
          }
        }
      }
    }

    await Promise.all(clients.map((user, i) => client(user, 1000 + i)));

    expect(unexpected, JSON.stringify(tally)).toEqual([]);
    expect(tally['pay 200'] ?? 0, JSON.stringify(tally)).toBeGreaterThan(0);
    expect((tally['refund 201'] ?? 0) + (tally['refund~refund 201'] ?? 0), JSON.stringify(tally)).toBeGreaterThan(0);

    // Stock: counters equal a recount from tickets and pending orders, and never oversell.
    const stock = await pool.query<{
      id: string;
      quantity: number;
      sold_count: number;
      held_count: number;
      live_tickets: number;
      pending_units: number;
    }>(
      `SELECT tt.id, tt.quantity, tt.sold_count, tt.held_count,
              (SELECT count(*)::int FROM tickets t WHERE t.ticket_type_id = tt.id AND t.status <> 'void') AS live_tickets,
              (SELECT coalesce(sum(i.quantity), 0)::int FROM order_items i JOIN orders o ON o.id = i.order_id
                WHERE i.ticket_type_id = tt.id AND o.status = 'pending') AS pending_units
         FROM ticket_types tt WHERE tt.event_id = $1 ORDER BY tt.id`,
      [event],
    );
    expect(stock.rows).toHaveLength(3);
    for (const row of stock.rows) {
      expect({ type: row.id, sold: row.sold_count, held: row.held_count }).toEqual({
        type: row.id,
        sold: row.live_tickets,
        held: row.pending_units,
      });
      expect(row.sold_count + row.held_count).toBeLessThanOrEqual(row.quantity);
    }

    // Ledger: gross = Σ totals of orders with a payment entry; refunded = Σ prices of void tickets with an order.
    const expected = await expectedLedger(org);
    expect(await ledgerSummary(org)).toEqual(expected);
    const sums = await pool.query<{ gross: number; refunded: number; refund_rows: number }>(
      `SELECT
         (SELECT coalesce(sum(amount_cents), 0)::int FROM ledger_entries WHERE org_id = $1 AND type = 'payment') AS gross,
         (SELECT coalesce(sum(amount_cents), 0)::int FROM ledger_entries WHERE org_id = $1 AND type = 'refund') AS refunded,
         (SELECT coalesce(sum(amount_cents), 0)::int FROM refunds WHERE org_id = $1) AS refund_rows`,
      [org],
    );
    expect(sums.rows[0]).toEqual({
      gross: expected.gross_cents,
      refunded: expected.refunded_cents,
      refund_rows: expected.refunded_cents,
    });

    // Payment entries match their order totals exactly.
    const badPayments = await pool.query(
      `SELECT l.order_id FROM ledger_entries l JOIN orders o ON o.id = l.order_id
        WHERE l.org_id = $1 AND l.type = 'payment' AND l.amount_cents <> o.total_cents`,
      [org],
    );
    expect(badPayments.rows).toEqual([]);

    // Refunds: no ticket in two refunds; every void ticket of an order is in exactly one refund and vice versa;
    // each refund's amount is the sum of its tickets' prices.
    const dupes = await pool.query('SELECT ticket_id FROM refund_tickets GROUP BY ticket_id HAVING count(*) > 1');
    expect(dupes.rows).toEqual([]);
    const voidMismatch = await pool.query(
      `SELECT t.id, t.status FROM tickets t JOIN orders o ON o.id = t.order_id
        WHERE o.org_id = $1
          AND (t.status = 'void') <> EXISTS (SELECT 1 FROM refund_tickets rt WHERE rt.ticket_id = t.id)`,
      [org],
    );
    expect(voidMismatch.rows).toEqual([]);
    const badRefunds = await pool.query(
      `SELECT r.id FROM refunds r
        WHERE r.org_id = $1
          AND r.amount_cents <> (SELECT coalesce(sum(t.price_cents), 0) FROM refund_tickets rt
                                   JOIN tickets t ON t.id = rt.ticket_id WHERE rt.refund_id = r.id)`,
      [org],
    );
    expect(badRefunds.rows).toEqual([]);
    const refundEntries = await pool.query<{ refunds: number; entries: number }>(
      `SELECT (SELECT count(*)::int FROM refunds WHERE org_id = $1) AS refunds,
              (SELECT count(*)::int FROM ledger_entries WHERE org_id = $1 AND type = 'refund') AS entries`,
      [org],
    );
    expect(refundEntries.rows[0]!.entries).toBe(refundEntries.rows[0]!.refunds);

    // Order status agrees with its tickets and ledger.
    const badOrders = await pool.query(
      `SELECT o.id, o.status, t.total, t.void, i.units FROM orders o
         CROSS JOIN LATERAL (SELECT count(*)::int AS total, count(*) FILTER (WHERE status = 'void')::int AS void
                               FROM tickets WHERE order_id = o.id) t
         CROSS JOIN LATERAL (SELECT coalesce(sum(quantity), 0)::int AS units FROM order_items WHERE order_id = o.id) i
        WHERE o.org_id = $1 AND NOT (
          CASE
            WHEN o.status IN ('pending', 'cancelled', 'expired') THEN
              t.total = 0 AND NOT EXISTS (SELECT 1 FROM ledger_entries l WHERE l.order_id = o.id)
            WHEN o.status IN ('paid', 'partially_refunded', 'refunded') THEN
              t.total = i.units
              AND EXISTS (SELECT 1 FROM ledger_entries l WHERE l.order_id = o.id AND l.type = 'payment')
              AND CASE o.status
                    WHEN 'paid' THEN t.void = 0
                    WHEN 'partially_refunded' THEN t.void > 0 AND t.void < t.total
                    ELSE t.void = t.total
                  END
            ELSE false
          END)`,
      [org],
    );
    expect(badOrders.rows).toEqual([]);

    expect(transactionRetryCount()).toBe(retries);
  });
});
