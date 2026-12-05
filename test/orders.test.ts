// Slice 5 `orders`: create, get, list, cancel, expiry. Contract: docs/API.md "Orders and payments" (SPEC:189–239),
// decisions D-026…D-032, D-049, D-051, D-053, D-066. Pay and /me/tickets are slice 6 and are not tested here.
import { randomUUID } from 'node:crypto';
import type { FastifyInstance, LightMyRequestResponse } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { pool, transactionRetryCount } from '../src/db/pool.js';
import { authHeader, createTestApp } from './helpers/app.js';
import { createUser } from './helpers/auth.js';
import { resetDb } from './helpers/db.js';

const HOOK_HOST = 'hooks.example.test';

/** Main app. Its sweeper is off so the only sweeper that ever runs is the one the sweeper test starts on purpose. */
let app: FastifyInstance;
/** Hold 1 s, sweeper off: overdue orders stay `pending` until something touches them (inline expiry, D-053). */
let noSweepApp: FastifyInstance;
/** Hold 1 s, sweeper every 100 ms. Only alive inside the sweeper test, so it can't sweep other tests' orders. */
let sweepApp: FastifyInstance | null = null;

beforeAll(async () => {
  await resetDb();
  app = await createTestApp({
    config: { webhookAllowedHosts: [HOOK_HOST], webhookWorkerEnabled: false, orderSweeperEnabled: false },
  });
  noSweepApp = await createTestApp({
    config: { orderHoldSeconds: 1, orderSweeperEnabled: false, webhookWorkerEnabled: false },
  });
  await Promise.all([app.ready(), noSweepApp.ready()]);
  shop = await newOrg();
});

afterAll(async () => {
  if (sweepApp) await sweepApp.close();
  await noSweepApp.close();
  await app.close();
  await pool.end();
});

const ISO_Z = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const CODE = /^[A-Za-z0-9_-]{43}$/;
const UNKNOWN_ID = '00000000-0000-4000-8000-000000000000';

const ORDER_KEYS = [
  'card_last4',
  'created_at',
  'event_id',
  'expires_at',
  'id',
  'items',
  'paid_at',
  'status',
  'total_cents',
  'user_id',
];
const TICKET_KEYS = [
  'checked_in_at',
  'code',
  'created_at',
  'event_id',
  'holder_email',
  'holder_name',
  'id',
  'order_id',
  'status',
  'ticket_type_id',
];
const TICKET_KEYS_NO_CODE = TICKET_KEYS.filter((k) => k !== 'code');

type Person = { id: string; email: string; name: string; token: string };
type Event = Record<string, unknown> & { id: string; status: string; team_id: string | null };
type TicketType = Record<string, unknown> & { id: string; quantity: number; remaining: number; price_cents: number };
type OrderItem = { ticket_type_id: string; quantity: number; unit_price_cents: number };
type Order = {
  id: string;
  user_id: string;
  event_id: string;
  items: OrderItem[];
  total_cents: number;
  status: string;
  expires_at: string | null;
  card_last4: string | null;
  created_at: string;
  paid_at: string | null;
};
type Ticket = Record<string, unknown> & { id: string; code?: string; ticket_type_id: string };
type Line = { ticket_type_id: string; quantity: number };

function expectError(res: LightMyRequestResponse, status: number, code: string) {
  expect(res.statusCode, res.body).toBe(status);
  expect(res.headers['content-type']).toMatch(/^application\/json/);
  const body = res.json();
  expect(Object.keys(body)).toEqual(['error']);
  expect(Object.keys(body.error).sort()).toEqual(['code', 'message']);
  expect(body.error.code).toBe(code);
}

function expectOrderShape(o: unknown): Order {
  expect(Object.keys(o as object).sort()).toEqual(ORDER_KEYS);
  const order = o as Order;
  expect(order.id).toMatch(UUID);
  expect(order.created_at).toMatch(ISO_Z);
  for (const item of order.items) {
    expect(Object.keys(item).sort()).toEqual(['quantity', 'ticket_type_id', 'unit_price_cents']);
  }
  return order;
}

function expectTicketShape(t: unknown, withCode: boolean): Ticket {
  expect(Object.keys(t as object).sort()).toEqual(withCode ? TICKET_KEYS : TICKET_KEYS_NO_CODE);
  const ticket = t as Ticket;
  expect(ticket.id).toMatch(UUID);
  expect(ticket.created_at).toMatch(ISO_Z);
  if (withCode) expect(ticket.code).toMatch(CODE);
  return ticket;
}

const req = (method: 'GET' | 'POST' | 'PATCH', url: string, token?: string, payload?: unknown, on = app) =>
  on.inject({
    method,
    url,
    headers: token ? authHeader(token) : {},
    ...(payload === undefined ? {} : { payload: payload as object }),
  });

/** Raw order request: any body, and the key header only when `key` is a string. */
function postOrder(token: string | undefined, eventId: string, body: unknown, key: string | null, on = app) {
  const headers: Record<string, string> = token ? authHeader(token) : {};
  if (key !== null) headers['idempotency-key'] = key;
  return on.inject({ method: 'POST', url: `/api/events/${eventId}/orders`, headers, payload: body as object });
}

const order = (token: string | undefined, eventId: string, items: unknown, key: string = randomUUID(), on = app) =>
  postOrder(token, eventId, { items }, key, on);

const line = (tt: { id: string }, quantity: number): Line => ({ ticket_type_id: tt.id, quantity });

async function placed(token: string, eventId: string, items: Line[], key = randomUUID(), on = app) {
  const res = await order(token, eventId, items, key, on);
  expect(res.statusCode, res.body).toBe(201);
  return res.json() as { order: Order; tickets: Ticket[] };
}

const cancelOrder = (orderId: string, token?: string) => req('POST', `/api/orders/${orderId}/cancel`, token);
const getOrder = (orderId: string, token?: string) => req('GET', `/api/orders/${orderId}`, token);

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Polls every 50 ms until `check` is true; returns the elapsed ms. */
async function until(check: () => Promise<boolean>, timeoutMs = 5000): Promise<number> {
  const start = Date.now();
  for (;;) {
    if (await check()) return Date.now() - start;
    if (Date.now() - start > timeoutMs) throw new Error(`condition not met within ${timeoutMs} ms`);
    await sleep(50);
  }
}

/** Waits until the database clock is past the order's expires_at (D-051: one clock, the DB's). */
async function waitUntilOverdue(orderId: string) {
  await until(async () => {
    const { rows } = await pool.query<{ due: boolean }>(
      'SELECT expires_at <= clock_timestamp() AS due FROM orders WHERE id = $1',
      [orderId],
    );
    return rows[0]?.due === true;
  });
}

async function person(name = 'Buyer'): Promise<Person> {
  const u = await createUser(app, { name });
  return { id: u.user.id, email: u.user.email, name: u.user.name, token: u.token };
}

let slugN = 0;
const uniqueSlug = () => `or-${process.pid}-${Date.now().toString(36)}-${++slugN}`;

/** An org with an owner, a staff member and an outsider (registered, not a member). */
async function newOrg() {
  const [owner, staff, outsider] = await Promise.all([person('Owner'), person('Staff'), person('Outsider')]);
  const res = await req('POST', '/api/orgs', owner.token, { name: 'Acme', slug: uniqueSlug() });
  expect(res.statusCode, res.body).toBe(201);
  const id = res.json().org.id as string;
  const add = await req('POST', `/api/orgs/${id}/members`, owner.token, { email: staff.email, role: 'staff' });
  expect(add.statusCode, add.body).toBe(201);
  return { id, owner, staff, outsider };
}
type Org = Awaited<ReturnType<typeof newOrg>>;

/** Shared org for tests that don't care which org they are in. Each test makes its own events. */
let shop: Org;

const EVENT_BODY = {
  title: 'Spring Gala',
  description: 'A night out',
  timezone: 'America/Toronto',
  starts_at_local: '2027-03-14T10:00',
  ends_at_local: '2027-03-14T12:00',
};

async function newEvent(org: Org, overrides: Record<string, unknown> = {}): Promise<Event> {
  const res = await req('POST', `/api/orgs/${org.id}/events`, org.owner.token, { ...EVENT_BODY, ...overrides });
  expect(res.statusCode, res.body).toBe(201);
  return res.json().event as Event;
}

async function newTT(org: Org, eventId: string, overrides: Record<string, unknown> = {}): Promise<TicketType> {
  const res = await req('POST', `/api/orgs/${org.id}/events/${eventId}/ticket-types`, org.owner.token, {
    name: `T-${randomUUID().slice(0, 8)}`,
    price_cents: 2500,
    quantity: 100,
    ...overrides,
  });
  expect(res.statusCode, res.body).toBe(201);
  return res.json().ticket_type as TicketType;
}

const patchTT = (org: Org, eventId: string, ttId: string, payload: unknown) =>
  req('PATCH', `/api/orgs/${org.id}/events/${eventId}/ticket-types/${ttId}`, org.owner.token, payload);

async function publish(org: Org, eventId: string) {
  const res = await req('POST', `/api/orgs/${org.id}/events/${eventId}/publish`, org.owner.token);
  expect(res.statusCode, res.body).toBe(200);
}

/** A published event with one ticket type per spec (default: one paid type, 100 units). */
async function pubEvent(org: Org, tts: Record<string, unknown>[] = [{}], eventOverrides: Record<string, unknown> = {}) {
  const event = await newEvent(org, eventOverrides);
  const types: TicketType[] = [];
  for (const spec of tts) types.push(await newTT(org, event.id, spec));
  await publish(org, event.id);
  return { event, tt: types[0]!, tts: types };
}

/** `remaining` as the public event detail reports it (published events only). */
async function remaining(eventId: string, ttId: string): Promise<number> {
  const res = await req('GET', `/api/events/${eventId}`);
  expect(res.statusCode, res.body).toBe(200);
  const tt = (res.json().ticket_types as TicketType[]).find((t) => t.id === ttId);
  expect(tt).toBeDefined();
  return tt!.remaining;
}

async function heldCount(ttId: string): Promise<number> {
  const { rows } = await pool.query<{ n: number }>('SELECT held_count AS n FROM ticket_types WHERE id = $1', [ttId]);
  return rows[0]!.n;
}

async function orderCount(userId: string): Promise<number> {
  const { rows } = await pool.query<{ n: number }>('SELECT count(*)::int AS n FROM orders WHERE user_id = $1', [
    userId,
  ]);
  return rows[0]!.n;
}

async function walk<T>(path: string, token: string | undefined, limit: number): Promise<T[]> {
  const items: T[] = [];
  let cursor: string | null = null;
  for (let pages = 0; pages < 50; pages++) {
    const sep = path.includes('?') ? '&' : '?';
    const res = await req(
      'GET',
      `${path}${sep}limit=${limit}${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`,
      token,
    );
    expect(res.statusCode, res.body).toBe(200);
    const page = res.json() as { items: T[]; next_cursor: string | null };
    expect(Object.keys(page).sort()).toEqual(['items', 'next_cursor']);
    expect(page.items.length).toBeLessThanOrEqual(limit);
    items.push(...page.items);
    cursor = page.next_cursor;
    if (!cursor) return items;
  }
  throw new Error('too many pages');
}

async function ownerHook(org: Org, token = org.owner.token): Promise<string> {
  const res = await req('POST', `/api/orgs/${org.id}/webhooks`, token, {
    url: `https://${HOOK_HOST}/h`,
    events: ['order.paid'],
  });
  expect(res.statusCode, res.body).toBe(201);
  return res.json().webhook.id as string;
}

/** Webhook ids that received an `order.paid` for this order (fan-out rows written by emit), and the bodies. */
async function orderPaidDeliveries(orderId: string) {
  const { rows } = await pool.query<{ webhook_id: string; body: string }>(
    `SELECT d.webhook_id, e.body
       FROM webhook_deliveries d JOIN webhook_events e ON e.id = d.event_id
      WHERE e.type = 'order.paid' AND (e.body::jsonb -> 'data' -> 'order' ->> 'id') = $1`,
    [orderId],
  );
  return rows;
}

// ---------------------------------------------------------------------------------------------------------------------

describe('POST /api/events/{eventId}/orders', () => {
  it('returns 201 {order, tickets} pending with exact shape, lines summed per type, and lowers remaining', async () => {
    const buyer = await person('Alice');
    const { event, tts } = await pubEvent(shop, [
      { price_cents: 2500, quantity: 20 },
      { price_cents: 1000, quantity: 20 },
    ]);
    const [a, b] = [tts[0]!, tts[1]!];
    const res = await order(buyer.token, event.id, [line(b, 1), line(a, 2), line(a, 1)]);
    expect(res.statusCode, res.body).toBe(201);
    expect(res.headers['content-type']).toMatch(/^application\/json/);
    expect(Object.keys(res.json()).sort()).toEqual(['order', 'tickets']);
    const o = expectOrderShape(res.json().order);
    const expectedItems = [
      { ticket_type_id: a.id, quantity: 3, unit_price_cents: 2500 },
      { ticket_type_id: b.id, quantity: 1, unit_price_cents: 1000 },
    ].sort((x, y) => (x.ticket_type_id < y.ticket_type_id ? -1 : 1));
    expect(o).toMatchObject({
      user_id: buyer.id,
      event_id: event.id,
      status: 'pending',
      total_cents: 3 * 2500 + 1000,
      paid_at: null,
      card_last4: null,
    });
    expect(o.items).toEqual(expectedItems);
    expect(o.expires_at).toMatch(ISO_Z);
    const hold = Date.parse(o.expires_at!) - Date.parse(o.created_at);
    expect(Math.abs(hold - 600_000)).toBeLessThan(2000);
    expect(res.json().tickets).toEqual([]);
    expect(await remaining(event.id, a.id)).toBe(17);
    expect(await remaining(event.id, b.id)).toBe(19);
  });

  it('returns 404 for a draft, cancelled, unknown or malformed event id; 404 wins over a bad body and missing key', async () => {
    const buyer = await person();
    const draft = await newEvent(shop);
    const draftTT = await newTT(shop, draft.id);
    const { event: cancelled, tt: cancelledTT } = await pubEvent(shop);
    await pool.query("UPDATE events SET status = 'cancelled' WHERE id = $1", [cancelled.id]);
    expectError(await order(buyer.token, draft.id, [line(draftTT, 1)]), 404, 'not_found');
    expectError(await order(buyer.token, cancelled.id, [line(cancelledTT, 1)]), 404, 'not_found');
    expectError(await order(buyer.token, UNKNOWN_ID, [line(draftTT, 1)]), 404, 'not_found');
    expectError(await order(buyer.token, 'not-a-uuid', [line(draftTT, 1)]), 404, 'not_found');
    for (const id of [draft.id, cancelled.id, UNKNOWN_ID, 'not-a-uuid']) {
      expectError(await postOrder(buyer.token, id, { items: 'nope', extra: 1 }, null), 404, 'not_found');
    }
    expect(await orderCount(buyer.id)).toBe(0);
  });

  it('returns 401 without a token or with a bad token', async () => {
    const { event, tt } = await pubEvent(shop);
    expectError(await order(undefined, event.id, [line(tt, 1)]), 401, 'unauthenticated');
    expectError(
      await app.inject({
        method: 'POST',
        url: `/api/events/${event.id}/orders`,
        headers: { authorization: 'Bearer not-a-token', 'idempotency-key': randomUUID() },
        payload: { items: [line(tt, 1)] },
      }),
      401,
      'unauthenticated',
    );
    expectError(await order(undefined, UNKNOWN_ID, [line(tt, 1)]), 401, 'unauthenticated');
  });

  it('returns 400 validation_error for bad bodies, a foreign ticket type and malformed JSON; nothing is held', async () => {
    const buyer = await person();
    const { event, tt } = await pubEvent(shop);
    const { event: foreignEvent, tt: foreign } = await pubEvent(shop);
    const bodies: [string, unknown][] = [
      ['missing items', {}],
      ['empty items', { items: [] }],
      ['quantity 0', { items: [line(tt, 0)] }],
      ['quantity 1.5', { items: [line(tt, 1.5)] }],
      ['quantity "2"', { items: [{ ticket_type_id: tt.id, quantity: '2' }] }],
      ['negative quantity', { items: [line(tt, -1)] }],
      ['missing quantity', { items: [{ ticket_type_id: tt.id }] }],
      ['items not an array', { items: { ticket_type_id: tt.id, quantity: 1 } }],
      ['unknown top-level field', { items: [line(tt, 1)], user_id: buyer.id }],
      ['unknown field in a line', { items: [{ ...line(tt, 1), unit_price_cents: 0 }] }],
      ['foreign ticket type', { items: [line(foreign, 1)] }],
      ['non-UUID ticket_type_id', { items: [{ ticket_type_id: 'abc', quantity: 1 }] }],
      ['unknown ticket_type_id', { items: [{ ticket_type_id: UNKNOWN_ID, quantity: 1 }] }],
    ];
    for (const [name, body] of bodies) {
      const res = await postOrder(buyer.token, event.id, body, randomUUID());
      expect(res.statusCode, `${name}: ${res.body}`).toBe(400);
      expectError(res, 400, 'validation_error');
    }
    const malformed = await app.inject({
      method: 'POST',
      url: `/api/events/${event.id}/orders`,
      headers: { ...authHeader(buyer.token), 'idempotency-key': randomUUID(), 'content-type': 'application/json' },
      payload: '{"items": [',
    });
    expectError(malformed, 400, 'validation_error');
    expect(await orderCount(buyer.id)).toBe(0);
    expect(await remaining(event.id, tt.id)).toBe(100);
    expect(await remaining(foreignEvent.id, foreign.id)).toBe(100);
  });

  it('lines for one type summed over max_per_order → 400 max_per_order_exceeded; exactly 10 split 6 + 4 → 201', async () => {
    const buyer = await person();
    const { event, tt } = await pubEvent(shop);
    expectError(await order(buyer.token, event.id, [line(tt, 6), line(tt, 5)]), 400, 'max_per_order_exceeded');
    expectError(await order(buyer.token, event.id, [line(tt, 11)]), 400, 'max_per_order_exceeded');
    expect(await remaining(event.id, tt.id)).toBe(100);
    const { order: o } = await placed(buyer.token, event.id, [line(tt, 6), line(tt, 4)]);
    expect(o.items).toEqual([{ ticket_type_id: tt.id, quantity: 10, unit_price_cents: 2500 }]);
    expect(await remaining(event.id, tt.id)).toBe(90);
  });

  it('outside the sales window → 409 sales_closed (before start, after end, at end), nothing held', async () => {
    const buyer = await person();
    const { event, tts } = await pubEvent(shop, [{}, {}, {}, {}]);
    const [future, ended, atEnd, open] = [tts[0]!, tts[1]!, tts[2]!, tts[3]!];
    await pool.query("UPDATE ticket_types SET sales_start = clock_timestamp() + interval '1 day' WHERE id = $1", [
      future.id,
    ]);
    await pool.query("UPDATE ticket_types SET sales_end = clock_timestamp() - interval '1 minute' WHERE id = $1", [
      ended.id,
    ]);
    expectError(await order(buyer.token, event.id, [line(future, 1)]), 409, 'sales_closed');
    expectError(await order(buyer.token, event.id, [line(ended, 1)]), 409, 'sales_closed');
    await pool.query('UPDATE ticket_types SET sales_end = clock_timestamp() WHERE id = $1', [atEnd.id]);
    expectError(await order(buyer.token, event.id, [line(atEnd, 1)]), 409, 'sales_closed');
    // One closed line closes the whole order.
    expectError(await order(buyer.token, event.id, [line(open, 1), line(future, 1)]), 409, 'sales_closed');
    expect(await remaining(event.id, open.id)).toBe(100);
    expect(await orderCount(buyer.id)).toBe(0);
    // An open window with a start in the past works.
    await pool.query("UPDATE ticket_types SET sales_start = clock_timestamp() - interval '1 minute' WHERE id = $1", [
      open.id,
    ]);
    await placed(buyer.token, event.id, [line(open, 1)]);
  });

  it('after the event has started → 409 sales_closed', async () => {
    const buyer = await person();
    const { event, tt } = await pubEvent(shop);
    await pool.query(
      `UPDATE events SET starts_at = clock_timestamp() - interval '1 minute', ends_at = clock_timestamp() + interval '1 hour'
        WHERE id = $1`,
      [event.id],
    );
    expectError(await order(buyer.token, event.id, [line(tt, 1)]), 409, 'sales_closed');
    expect(await orderCount(buyer.id)).toBe(0);
  });

  it('precedence: max_per_order_exceeded (400) beats sales_closed; sales_closed beats sold_out', async () => {
    const buyer = await person();
    const { event, tts } = await pubEvent(shop, [{}, { quantity: 3 }]);
    const [big, small] = [tts[0]!, tts[1]!];
    await pool.query(
      "UPDATE ticket_types SET sales_start = clock_timestamp() + interval '1 day' WHERE id = ANY($1::uuid[])",
      [[big.id, small.id]],
    );
    expectError(await order(buyer.token, event.id, [line(big, 11)]), 400, 'max_per_order_exceeded');
    expectError(await order(buyer.token, event.id, [line(small, 5)]), 409, 'sales_closed');
  });

  it('is all-or-nothing: one line short → 409 sold_out and nothing is held', async () => {
    const buyer = await person();
    const { event, tts } = await pubEvent(shop, [{ quantity: 5 }, { quantity: 1 }]);
    const [a, b] = [tts[0]!, tts[1]!];
    expectError(await order(buyer.token, event.id, [line(a, 2), line(b, 2)]), 409, 'sold_out');
    expect(await remaining(event.id, a.id)).toBe(5);
    expect(await remaining(event.id, b.id)).toBe(1);
    expect(await heldCount(a.id)).toBe(0);
    expect(await orderCount(buyer.id)).toBe(0);
  });

  it('a free order is created paid with tickets issued and fires order.paid (no codes in the webhook)', async () => {
    const org = await newOrg();
    const hook = await ownerHook(org);
    const buyer = await person('Free Buyer');
    const { event, tt } = await pubEvent(org, [{ price_cents: 0, quantity: 10 }]);
    const res = await order(buyer.token, event.id, [line(tt, 1), line(tt, 1)]);
    expect(res.statusCode, res.body).toBe(201);
    const o = expectOrderShape(res.json().order);
    expect(o).toMatchObject({ status: 'paid', total_cents: 0, expires_at: null, card_last4: null, user_id: buyer.id });
    expect(o.items).toEqual([{ ticket_type_id: tt.id, quantity: 2, unit_price_cents: 0 }]);
    expect(o.paid_at).toMatch(ISO_Z);
    const tickets = res.json().tickets as unknown[];
    expect(tickets).toHaveLength(2);
    for (const t of tickets) {
      expect(expectTicketShape(t, true)).toMatchObject({
        order_id: o.id,
        event_id: event.id,
        ticket_type_id: tt.id,
        holder_email: buyer.email,
        holder_name: buyer.name,
        status: 'valid',
        checked_in_at: null,
      });
    }
    const codes = (tickets as Ticket[]).map((t) => t.code);
    expect(new Set(codes).size).toBe(2);
    expect(await remaining(event.id, tt.id)).toBe(8);
    expect(await heldCount(tt.id)).toBe(0);
    const deliveries = await orderPaidDeliveries(o.id);
    expect(deliveries.map((d) => d.webhook_id)).toEqual([hook]);
    const body = JSON.parse(deliveries[0]!.body) as { type: string; data: { order: { id: string } } };
    expect(body.type).toBe('order.paid');
    expect(body.data.order.id).toBe(o.id);
    expect(deliveries[0]!.body).not.toContain('"code"');
    for (const c of codes) expect(deliveries[0]!.body).not.toContain(c!);
  });
});

// ---------------------------------------------------------------------------------------------------------------------

describe('POST /api/events/{eventId}/orders — Idempotency-Key', () => {
  it('missing, empty, 256 chars or non-printable key → 400; 255 printable chars → 201', async () => {
    const buyer = await person();
    const { event, tt } = await pubEvent(shop);
    const body = { items: [line(tt, 1)] };
    expectError(await postOrder(buyer.token, event.id, body, null), 400, 'validation_error');
    expectError(await postOrder(buyer.token, event.id, body, ''), 400, 'validation_error');
    expectError(await postOrder(buyer.token, event.id, body, 'k'.repeat(256)), 400, 'validation_error');
    expectError(await postOrder(buyer.token, event.id, body, 'ab\tcd'), 400, 'validation_error');
    expect(await orderCount(buyer.id)).toBe(0);
    const ok = await postOrder(buyer.token, event.id, body, `~ !${'k'.repeat(252)}`);
    expect(ok.statusCode, ok.body).toBe(201);
    expect(await orderCount(buyer.id)).toBe(1);
  });

  it('replaying the same key and body returns the same 201 and body, and creates nothing new', async () => {
    const buyer = await person();
    const { event, tt } = await pubEvent(shop);
    const key = randomUUID();
    const first = await order(buyer.token, event.id, [line(tt, 2)], key);
    expect(first.statusCode, first.body).toBe(201);
    const again = await order(buyer.token, event.id, [line(tt, 2)], key);
    expect(again.statusCode).toBe(201);
    expect(again.json()).toEqual(first.json());
    expect(await orderCount(buyer.id)).toBe(1);
    expect(await remaining(event.id, tt.id)).toBe(98);
  });

  it('reordered and split lines are the same body; a different body with the same key → 409 idempotency_conflict', async () => {
    const buyer = await person();
    const { event, tts } = await pubEvent(shop, [{}, {}]);
    const [a, b] = [tts[0]!, tts[1]!];
    const key = randomUUID();
    const first = await placed(buyer.token, event.id, [line(a, 2), line(b, 1)], key);
    const reordered = await order(buyer.token, event.id, [line(b, 1), line(a, 2)], key);
    expect(reordered.statusCode).toBe(201);
    expect(reordered.json()).toEqual(first);
    const split = await order(buyer.token, event.id, [line(b, 1), line(a, 1), line(a, 1)], key);
    expect(split.statusCode).toBe(201);
    expect(split.json()).toEqual(first);
    expectError(await order(buyer.token, event.id, [line(a, 3), line(b, 1)], key), 409, 'idempotency_conflict');
    expectError(await order(buyer.token, event.id, [line(a, 2)], key), 409, 'idempotency_conflict');
    // Same body on another event is a different request too.
    const { event: other, tt: otherTT } = await pubEvent(shop);
    expectError(await order(buyer.token, other.id, [line(otherTT, 1)], key), 409, 'idempotency_conflict');
    expect(await orderCount(buyer.id)).toBe(1);
  });

  it('a request that failed with sold_out does not use up its key', async () => {
    const buyer = await person();
    const { event, tt } = await pubEvent(shop, [{ quantity: 2 }]);
    const key = randomUUID();
    expectError(await order(buyer.token, event.id, [line(tt, 3)], key), 409, 'sold_out');
    const patched = await patchTT(shop, event.id, tt.id, { quantity: 5 });
    expect(patched.statusCode, patched.body).toBe(200);
    const ok = await order(buyer.token, event.id, [line(tt, 3)], key);
    expect(ok.statusCode, ok.body).toBe(201);
    expect(await orderCount(buyer.id)).toBe(1);
  });

  it('keys are per user: the same key for another user creates an independent order', async () => {
    const [alice, bob] = await Promise.all([person('Alice'), person('Bob')]);
    const { event, tt } = await pubEvent(shop);
    const key = randomUUID();
    const a = await placed(alice.token, event.id, [line(tt, 1)], key);
    const b = await placed(bob.token, event.id, [line(tt, 1)], key);
    expect(b.order.id).not.toBe(a.order.id);
    expect(b.order.user_id).toBe(bob.id);
    expect(await remaining(event.id, tt.id)).toBe(98);
  });

  it('a refund key with the same value for this user does not collide', async () => {
    const buyer = await person();
    const { event, tt } = await pubEvent(shop);
    const key = randomUUID();
    await pool.query(
      `INSERT INTO idempotency_keys (user_id, scope, key, request_hash, response_status, response_body)
       VALUES ($1, 'refund', $2, $3, 201, '{}')`,
      [buyer.id, key, 'a'.repeat(64)],
    );
    const { order: o } = await placed(buyer.token, event.id, [line(tt, 1)], key);
    expect(o.status).toBe('pending');
    expect(await orderCount(buyer.id)).toBe(1);
  });

  type ReplayCtx = { event: Event; tt: TicketType; orderId: string; buyer: Person };
  const replayCases: [string, (c: ReplayCtx) => Promise<void>][] = [
    [
      'max_per_order is lowered below the order',
      async (c) => {
        const res = await patchTT(shop, c.event.id, c.tt.id, { max_per_order: 2 });
        expect(res.statusCode, res.body).toBe(200);
        expectError(await order(c.buyer.token, c.event.id, [line(c.tt, 3)]), 400, 'max_per_order_exceeded');
      },
    ],
    [
      'sales_end passes',
      async (c) => {
        await pool.query('UPDATE ticket_types SET sales_end = clock_timestamp() WHERE id = $1', [c.tt.id]);
        expectError(await order(c.buyer.token, c.event.id, [line(c.tt, 1)]), 409, 'sales_closed');
      },
    ],
    [
      'the type sells out',
      async (c) => {
        const other = await person('Other');
        await placed(other.token, c.event.id, [line(c.tt, 3)]);
        expect(await remaining(c.event.id, c.tt.id)).toBe(0);
        expectError(await order(c.buyer.token, c.event.id, [line(c.tt, 3)]), 409, 'sold_out');
      },
    ],
    [
      'the order is paid',
      async (c) => {
        await pool.query(
          "UPDATE orders SET status = 'paid', paid_at = clock_timestamp(), card_last4 = '4242' WHERE id = $1",
          [c.orderId],
        );
      },
    ],
    [
      'the order is cancelled',
      async (c) => {
        expect((await cancelOrder(c.orderId, c.buyer.token)).statusCode).toBe(200);
      },
    ],
    [
      'the event is cancelled',
      async (c) => {
        await pool.query("UPDATE events SET status = 'cancelled' WHERE id = $1", [c.event.id]);
        expectError(await order(c.buyer.token, c.event.id, [line(c.tt, 1)]), 404, 'not_found');
      },
    ],
  ];

  it.each(replayCases)('a replay after %s returns the original 201 body', async (_name, change) => {
    const buyer = await person();
    const { event, tt } = await pubEvent(shop, [{ quantity: 6 }]);
    const key = randomUUID();
    const first = await order(buyer.token, event.id, [line(tt, 3)], key);
    expect(first.statusCode, first.body).toBe(201);
    await change({ event, tt, orderId: first.json().order.id as string, buyer });
    const replay = await order(buyer.token, event.id, [line(tt, 3)], key);
    expect(replay.statusCode, replay.body).toBe(201);
    expect(replay.json()).toEqual(first.json());
    expect(await orderCount(buyer.id)).toBe(1);
  });

  it('a replay is independent of how lines are split: 51 one-unit lines replay a single 51-unit line', async () => {
    const buyer = await person();
    const { event, tt } = await pubEvent(shop, [{ quantity: 100, max_per_order: 100 }]);
    const key = randomUUID();
    const first = await order(buyer.token, event.id, [line(tt, 51)], key);
    expect(first.statusCode, first.body).toBe(201);
    const replay = await order(
      buyer.token,
      event.id,
      Array.from({ length: 51 }, () => line(tt, 1)),
      key,
    );
    expect(replay.statusCode, replay.body).toBe(201);
    expect(replay.json()).toEqual(first.json());
    expect(await orderCount(buyer.id)).toBe(1);
    expect(await heldCount(tt.id)).toBe(51);
    expect(await remaining(event.id, tt.id)).toBe(49);
    // A different total for the type, however it is split, is a different request.
    expectError(
      await order(
        buyer.token,
        event.id,
        Array.from({ length: 52 }, () => line(tt, 1)),
        key,
      ),
      409,
      'idempotency_conflict',
    );
    expect(await orderCount(buyer.id)).toBe(1);
    expect(await heldCount(tt.id)).toBe(51);
  });

  it('a replay with a malformed body → 400, with a different body → 409', async () => {
    const buyer = await person();
    const { event, tt } = await pubEvent(shop);
    const key = randomUUID();
    await placed(buyer.token, event.id, [line(tt, 1)], key);
    expectError(await order(buyer.token, event.id, [], key), 400, 'validation_error');
    expectError(await postOrder(buyer.token, event.id, { items: [line(tt, 1)], x: 1 }, key), 400, 'validation_error');
    expectError(await order(buyer.token, event.id, [line(tt, 2)], key), 409, 'idempotency_conflict');
    expect(await orderCount(buyer.id)).toBe(1);
  });
});

// ---------------------------------------------------------------------------------------------------------------------

describe('POST /api/events/{eventId}/orders — concurrency', () => {
  it('50 parallel buyers on 10 units → exactly 10 × 201, the rest 409 sold_out, no retries', async () => {
    const buyers = await Promise.all(Array.from({ length: 10 }, () => person()));
    const { event, tt } = await pubEvent(shop, [{ quantity: 10 }]);
    const retriesBefore = transactionRetryCount();
    const results = await Promise.all(
      buyers.flatMap((b) => Array.from({ length: 5 }, () => order(b.token, event.id, [line(tt, 1)]))),
    );
    const created = results.filter((r) => r.statusCode === 201);
    expect(created).toHaveLength(10);
    for (const r of results.filter((x) => x.statusCode !== 201)) expectError(r, 409, 'sold_out');
    expect(await heldCount(tt.id)).toBe(10);
    expect(await remaining(event.id, tt.id)).toBe(0);
    expect(new Set(created.map((r) => r.json().order.id as string)).size).toBe(10);
    expect(transactionRetryCount()).toBe(retriesBefore);
  });

  it('20 parallel requests with the same key on the last 2 units → all 201 with identical bodies, one order', async () => {
    const [buyer, other] = await Promise.all([person(), person()]);
    const { event, tt } = await pubEvent(shop, [{ quantity: 3 }]);
    await placed(other.token, event.id, [line(tt, 1)]);
    const key = randomUUID();
    const results = await Promise.all(
      Array.from({ length: 20 }, () => order(buyer.token, event.id, [line(tt, 2)], key)),
    );
    for (const r of results) expect(r.statusCode, r.body).toBe(201);
    const first = results[0]!.json();
    for (const r of results) expect(r.json()).toEqual(first);
    expect(await orderCount(buyer.id)).toBe(1);
    expect(await remaining(event.id, tt.id)).toBe(0);
    expect(await heldCount(tt.id)).toBe(3);
  });

  it('20 parallel two-type orders in opposite line orders all succeed with exact holds and no retries', async () => {
    const [u1, u2] = await Promise.all([person(), person()]);
    const { event, tts } = await pubEvent(shop, [{ quantity: 100 }, { quantity: 100 }]);
    const [a, b] = [tts[0]!, tts[1]!];
    const retriesBefore = transactionRetryCount();
    const results = await Promise.all(
      Array.from({ length: 20 }, (_, i) =>
        order((i % 4 < 2 ? u1 : u2).token, event.id, i % 2 === 0 ? [line(a, 2), line(b, 2)] : [line(b, 2), line(a, 2)]),
      ),
    );
    for (const r of results) expect(r.statusCode, r.body).toBe(201);
    expect(await heldCount(a.id)).toBe(40);
    expect(await heldCount(b.id)).toBe(40);
    expect(transactionRetryCount()).toBe(retriesBefore);
  });

  it('an overdue pending order is expired inline so a new buyer gets its units (sweeper off)', async () => {
    const [first, second] = await Promise.all([person(), person()]);
    const { event, tt } = await pubEvent(shop, [{ quantity: 2 }]);
    const { order: held } = await placed(first.token, event.id, [line(tt, 2)], randomUUID(), noSweepApp);
    expect(held.status).toBe('pending');
    await waitUntilOverdue(held.id);
    const { order: next } = await placed(second.token, event.id, [line(tt, 2)], randomUUID(), noSweepApp);
    expect(next.status).toBe('pending');
    const after = await getOrder(held.id, first.token);
    expect(after.statusCode, after.body).toBe(200);
    expect(after.json().order.status).toBe('expired');
    expect(await heldCount(tt.id)).toBe(2);
  });

  it('inline expiry locks every type of an overdue multi-type order and releases them all (D-053)', async () => {
    const [first, second] = await Promise.all([person(), person()]);
    const { event, tts } = await pubEvent(shop, [{ quantity: 2 }, { quantity: 2 }]);
    const [a, c] = [tts[0]!, tts[1]!];
    const { order: held } = await placed(first.token, event.id, [line(a, 2), line(c, 2)], randomUUID(), noSweepApp);
    await waitUntilOverdue(held.id);
    // The new order names only A; the overdue order also holds C, which must be locked and released too.
    const { order: next } = await placed(second.token, event.id, [line(a, 2)], randomUUID(), noSweepApp);
    expect(next.status).toBe('pending');
    expect((await getOrder(held.id, first.token)).json().order.status).toBe('expired');
    expect(await heldCount(a.id)).toBe(2);
    expect(await heldCount(c.id)).toBe(0);
  });

  it('51 overdue one-unit holds are all released for a 51-unit order (more than one batch), no retries', async () => {
    const holder = await person();
    const buyer = await person();
    const { event, tt } = await pubEvent(shop, [{ quantity: 51, max_per_order: 100 }]);
    const holds: string[] = [];
    for (let i = 0; i < 51; i++) {
      holds.push((await placed(holder.token, event.id, [line(tt, 1)], randomUUID(), noSweepApp)).order.id);
    }
    expect(await heldCount(tt.id)).toBe(51);
    for (const id of holds) await waitUntilOverdue(id);

    const retriesBefore = transactionRetryCount();
    const { order: big } = await placed(buyer.token, event.id, [line(tt, 51)], randomUUID(), noSweepApp);
    expect(big.status).toBe('pending');
    expect(transactionRetryCount()).toBe(retriesBefore);
    const { rows } = await pool.query<{ quantity: number; sold_count: number; held_count: number }>(
      'SELECT quantity, sold_count, held_count FROM ticket_types WHERE id = $1',
      [tt.id],
    );
    expect(rows[0]).toEqual({ quantity: 51, sold_count: 0, held_count: 51 });
    const expired = await pool.query<{ n: number }>(
      "SELECT count(*)::int AS n FROM orders WHERE id = ANY ($1) AND status = 'expired'",
      [holds],
    );
    expect(expired.rows[0]!.n).toBe(51);

    // Genuinely sold out now: 409, no new stock held, and the key is not used up.
    const key = randomUUID();
    expectError(await order(holder.token, event.id, [line(tt, 1)], key, noSweepApp), 409, 'sold_out');
    expect(await heldCount(tt.id)).toBe(51);
    const stored = await pool.query('SELECT 1 FROM idempotency_keys WHERE user_id = $1 AND key = $2', [holder.id, key]);
    expect(stored.rowCount).toBe(0);
    expect((await cancelOrder(big.id, buyer.token)).statusCode).toBe(200);
    const retry = await order(holder.token, event.id, [line(tt, 1)], key, noSweepApp);
    expect(retry.statusCode, retry.body).toBe(201);
    expect(await heldCount(tt.id)).toBe(1);
  });

  it('2,001 overdue one-unit holds across three types are all released for a 1,000 + 1,000 + 1 order, no retries', async () => {
    const holder = await person();
    const buyer = await person();
    const { event, tts } = await pubEvent(shop, [
      { quantity: 1000, max_per_order: 1000 },
      { quantity: 1000, max_per_order: 1000 },
      { quantity: 1, max_per_order: 1000 },
    ]);
    const [a, b, c] = [tts[0]!, tts[1]!, tts[2]!];
    // Seed 2,001 pending one-unit holds that are already past expires_at (sweeper off), as order creation would have
    // left them: an order, its item, and the unit counted in held_count.
    const seeded = await pool.query<{ id: string }>(
      `WITH spec AS (
         SELECT tt, generate_series(1, n) FROM unnest($3::uuid[], $4::int[]) AS s(tt, n)
       ), o AS (
         INSERT INTO orders (user_id, event_id, org_id, total_cents, status, expires_at)
         SELECT $1, $2, e.org_id, 2500, 'pending', clock_timestamp() - interval '1 minute'
           FROM spec, events e WHERE e.id = $2
         RETURNING id
       ), numbered AS (
         SELECT o.id, row_number() OVER () AS n FROM o
       ), types AS (
         SELECT tt, row_number() OVER () AS n FROM spec
       ), items AS (
         INSERT INTO order_items (order_id, ticket_type_id, quantity, unit_price_cents)
         SELECT numbered.id, types.tt, 1, 2500 FROM numbered JOIN types USING (n)
         RETURNING order_id
       )
       SELECT order_id AS id FROM items`,
      [holder.id, event.id, [a.id, b.id, c.id], [1000, 1000, 1]],
    );
    const holds = seeded.rows.map((r) => r.id);
    expect(holds).toHaveLength(2001);
    await pool.query(
      `UPDATE ticket_types t SET held_count = x.n FROM unnest($1::uuid[], $2::int[]) AS x(id, n) WHERE t.id = x.id`,
      [
        [a.id, b.id, c.id],
        [1000, 1000, 1],
      ],
    );
    expect(await remaining(event.id, c.id)).toBe(0);

    const retriesBefore = transactionRetryCount();
    const { order: big } = await placed(
      buyer.token,
      event.id,
      [line(a, 1000), line(b, 1000), line(c, 1)],
      randomUUID(),
      noSweepApp,
    );
    expect(big.status).toBe('pending');
    expect(transactionRetryCount()).toBe(retriesBefore);
    const { rows } = await pool.query<{ id: string; quantity: number; sold_count: number; held_count: number }>(
      'SELECT id, quantity, sold_count, held_count FROM ticket_types WHERE id = ANY ($1) ORDER BY quantity DESC, id',
      [[a.id, b.id, c.id]],
    );
    const counters = Object.fromEntries(rows.map((r) => [r.id, { q: r.quantity, s: r.sold_count, h: r.held_count }]));
    expect(counters).toEqual({
      [a.id]: { q: 1000, s: 0, h: 1000 },
      [b.id]: { q: 1000, s: 0, h: 1000 },
      [c.id]: { q: 1, s: 0, h: 1 },
    });
    const expired = await pool.query<{ n: number }>(
      "SELECT count(*)::int AS n FROM orders WHERE id = ANY ($1) AND status = 'expired'",
      [holds],
    );
    expect(expired.rows[0]!.n).toBe(2001);

    // Genuinely sold out: 409, nothing new held, and the key stays reusable.
    const key = randomUUID();
    expectError(await order(holder.token, event.id, [line(c, 1)], key, noSweepApp), 409, 'sold_out');
    expect(await heldCount(c.id)).toBe(1);
    const stored = await pool.query('SELECT 1 FROM idempotency_keys WHERE user_id = $1 AND key = $2', [holder.id, key]);
    expect(stored.rowCount).toBe(0);
    expect((await cancelOrder(big.id, buyer.token)).statusCode).toBe(200);
    const retry = await order(holder.token, event.id, [line(c, 1)], key, noSweepApp);
    expect(retry.statusCode, retry.body).toBe(201);
    expect(await heldCount(c.id)).toBe(1);
    expect(await heldCount(a.id)).toBe(0);
  });

  it('parallel orders on each type of an overdue multi-type order expire it once, with no retries', async () => {
    const buyers = await Promise.all(Array.from({ length: 4 }, () => person()));
    const { event, tts } = await pubEvent(shop, [{ quantity: 40 }, { quantity: 40 }]);
    const [a, c] = [tts[0]!, tts[1]!];
    const { order: held } = await placed(
      buyers[0]!.token,
      event.id,
      [line(a, 10), line(c, 10)],
      randomUUID(),
      noSweepApp,
    );
    await waitUntilOverdue(held.id);
    const retriesBefore = transactionRetryCount();
    const results = await Promise.all(
      Array.from({ length: 20 }, (_, i) =>
        order(buyers[1 + (i % 3)]!.token, event.id, [line(i % 2 === 0 ? a : c, 1)], randomUUID(), noSweepApp),
      ),
    );
    for (const r of results) expect(r.statusCode, r.body).toBe(201);
    expect((await getOrder(held.id, buyers[0]!.token)).json().order.status).toBe('expired');
    expect(await heldCount(a.id)).toBe(10);
    expect(await heldCount(c.id)).toBe(10);
    expect(transactionRetryCount()).toBe(retriesBefore);
  });

  it('an order spanning 51 different ticket types → 201, one unit held on each (no type-count cap, SPEC:199)', async () => {
    const buyer = await person();
    const { event, tts } = await pubEvent(
      shop,
      Array.from({ length: 51 }, (_, i) => ({ name: `Type ${i}`, quantity: 1 })),
    );
    expect(tts).toHaveLength(51);
    const { order: o } = await placed(
      buyer.token,
      event.id,
      tts.map((tt) => line(tt, 1)),
    );
    expect(o.items).toHaveLength(51);
    const { rows } = await pool.query<{ held: number; n: number }>(
      'SELECT sum(held_count)::int AS held, count(*)::int AS n FROM ticket_types WHERE event_id = $1 AND held_count = 1',
      [event.id],
    );
    expect(rows[0]).toEqual({ held: 51, n: 51 });
  });

  it('requests that break max_per_order or the sales window are rejected before any lock or inline expiry (D-071)', async () => {
    const [holder, buyer] = await Promise.all([person(), person()]);
    const { event, tt } = await pubEvent(shop, [{ quantity: 3, max_per_order: 10 }]);
    const holds: string[] = [];
    for (let i = 0; i < 3; i++) {
      holds.push((await placed(holder.token, event.id, [line(tt, 1)], randomUUID(), noSweepApp)).order.id);
    }
    for (const id of holds) await waitUntilOverdue(id);

    /** Runs `fn` while a test transaction holds the ticket type row: a request that tried to lock it would hang. */
    async function withTypeLocked(fn: () => Promise<void>) {
      const blocker = await pool.connect();
      try {
        await blocker.query('BEGIN');
        await blocker.query('SELECT 1 FROM ticket_types WHERE id = $1 FOR UPDATE', [tt.id]);
        await fn();
      } finally {
        await blocker.query('ROLLBACK');
        blocker.release();
      }
    }

    await withTypeLocked(async () => {
      expectError(
        await order(buyer.token, event.id, [line(tt, 1_000_000)], randomUUID(), noSweepApp),
        400,
        'max_per_order_exceeded',
      );
      expectError(
        await order(
          buyer.token,
          event.id,
          Array.from({ length: 11 }, () => line(tt, 1)),
          randomUUID(),
          noSweepApp,
        ),
        400,
        'max_per_order_exceeded',
      );
    });
    await pool.query("UPDATE ticket_types SET sales_end = clock_timestamp() - interval '1 second' WHERE id = $1", [
      tt.id,
    ]);
    await withTypeLocked(async () => {
      expectError(await order(buyer.token, event.id, [line(tt, 1)], randomUUID(), noSweepApp), 409, 'sales_closed');
    });

    // No inline expiry happened: the stale holds are untouched.
    const pending = await pool.query<{ n: number }>(
      "SELECT count(*)::int AS n FROM orders WHERE id = ANY ($1) AND status = 'pending'",
      [holds],
    );
    expect(pending.rows[0]!.n).toBe(3);
    expect(await heldCount(tt.id)).toBe(3);
  });

  it('a valid two-type order of more than 1,000 units in total → 201, each type within its max_per_order (SPEC:199)', async () => {
    const buyer = await person();
    const { event, tts } = await pubEvent(shop, [
      { quantity: 2000, max_per_order: 1000 },
      { quantity: 2000, max_per_order: 1000 },
    ]);
    const [a, b] = [tts[0]!, tts[1]!];
    const { order: o } = await placed(buyer.token, event.id, [line(a, 600), line(b, 600)]);
    expect(o.status).toBe('pending');
    expect(o.total_cents).toBe(1200 * 2500);
    expect(await heldCount(a.id)).toBe(600);
    expect(await heldCount(b.id)).toBe(600);
    // The per-type limit still applies to each type on its own.
    expectError(await order(buyer.token, event.id, [line(a, 1001)]), 400, 'max_per_order_exceeded');
  });

  it('a free two-type order of 1,200 units issues all 1,200 tickets with unique codes', async () => {
    const buyer = await person();
    const { event, tts } = await pubEvent(shop, [
      { quantity: 2000, max_per_order: 1000, price_cents: 0 },
      { quantity: 2000, max_per_order: 1000, price_cents: 0 },
    ]);
    const [a, b] = [tts[0]!, tts[1]!];
    const res = await order(buyer.token, event.id, [line(a, 600), line(b, 600)]);
    expect(res.statusCode, res.body).toBe(201);
    const body = res.json() as { order: Order; tickets: { code: string }[] };
    expect(body.order.status).toBe('paid');
    expect(body.tickets).toHaveLength(1200);
    expect(new Set(body.tickets.map((t) => t.code)).size).toBe(1200);
    const { rows } = await pool.query<{ sold: number; held: number }>(
      'SELECT sum(sold_count)::int AS sold, sum(held_count)::int AS held FROM ticket_types WHERE id = ANY ($1)',
      [[a.id, b.id]],
    );
    expect(rows[0]).toEqual({ sold: 1200, held: 0 });
  });
});

// ---------------------------------------------------------------------------------------------------------------------

describe('POST /api/orders/{orderId}/cancel', () => {
  it('20 parallel cancels of one order → exactly one 200, the rest 409; units released once', async () => {
    const buyer = await person();
    const { event, tt } = await pubEvent(shop, [{ quantity: 10 }]);
    const { order: o } = await placed(buyer.token, event.id, [line(tt, 3)]);
    const results = await Promise.all(Array.from({ length: 20 }, () => cancelOrder(o.id, buyer.token)));
    expect(results.filter((r) => r.statusCode === 200)).toHaveLength(1);
    for (const r of results.filter((x) => x.statusCode !== 200)) expectError(r, 409, 'invalid_order_state');
    expect(await heldCount(tt.id)).toBe(0);
  });

  it('the buyer cancels a pending order → 200 {order} cancelled, units released', async () => {
    const buyer = await person();
    const { event, tt } = await pubEvent(shop, [{ quantity: 10 }]);
    const { order: o } = await placed(buyer.token, event.id, [line(tt, 4)]);
    expect(await remaining(event.id, tt.id)).toBe(6);
    const res = await cancelOrder(o.id, buyer.token);
    expect(res.statusCode, res.body).toBe(200);
    expect(Object.keys(res.json())).toEqual(['order']);
    const c = expectOrderShape(res.json().order);
    expect(c).toMatchObject({ id: o.id, status: 'cancelled', items: o.items, total_cents: o.total_cents });
    expect(await remaining(event.id, tt.id)).toBe(10);
    expect(await heldCount(tt.id)).toBe(0);
  });

  it('cancelling twice, or cancelling a paid (free) order → 409 invalid_order_state', async () => {
    const buyer = await person();
    const { event, tts } = await pubEvent(shop, [{ quantity: 10 }, { price_cents: 0, quantity: 10 }]);
    const [paidType, freeType] = [tts[0]!, tts[1]!];
    const { order: o } = await placed(buyer.token, event.id, [line(paidType, 1)]);
    expect((await cancelOrder(o.id, buyer.token)).statusCode).toBe(200);
    expectError(await cancelOrder(o.id, buyer.token), 409, 'invalid_order_state');
    expect(await remaining(event.id, paidType.id)).toBe(10);
    const { order: free } = await placed(buyer.token, event.id, [line(freeType, 1)]);
    expectError(await cancelOrder(free.id, buyer.token), 409, 'invalid_order_state');
    expect((await getOrder(free.id, buyer.token)).json().order.status).toBe('paid');
  });

  it('org owner/staff who are not the buyer → 403; a stranger → 404; unknown or malformed id → 404; no token → 401', async () => {
    const buyer = await person();
    const { event, tt } = await pubEvent(shop);
    const { order: o } = await placed(buyer.token, event.id, [line(tt, 1)]);
    expectError(await cancelOrder(o.id, shop.owner.token), 403, 'forbidden');
    expectError(await cancelOrder(o.id, shop.staff.token), 403, 'forbidden');
    expectError(await cancelOrder(o.id, shop.outsider.token), 404, 'not_found');
    expectError(await cancelOrder(UNKNOWN_ID, buyer.token), 404, 'not_found');
    expectError(await cancelOrder('not-a-uuid', buyer.token), 404, 'not_found');
    expectError(await cancelOrder(o.id), 401, 'unauthenticated');
    expect((await getOrder(o.id, buyer.token)).json().order.status).toBe('pending');
    expect(await remaining(event.id, tt.id)).toBe(99);
  });

  it('a cancel that waits on the order lock past expires_at → 409, and releases nothing (D-051)', async () => {
    const buyer = await person();
    const { event, tt } = await pubEvent(shop, [{ quantity: 10 }]);
    const { order: o } = await placed(buyer.token, event.id, [line(tt, 3)], randomUUID(), noSweepApp);
    // Hold the order row (L4) without changing it, so the cancel gets its L2 and L3 locks and then queues on L4.
    const holder = await pool.connect();
    try {
      await holder.query('BEGIN');
      await holder.query('SELECT 1 FROM orders WHERE id = $1 FOR UPDATE', [o.id]);
      const cancel = cancelOrder(o.id, buyer.token);
      await until(async () => {
        const { rows } = await pool.query<{ n: number }>(
          `SELECT count(*)::int AS n FROM pg_stat_activity
            WHERE datname = current_database() AND wait_event_type = 'Lock' AND query LIKE '%FROM orders o%'`,
        );
        return rows[0]!.n >= 1;
      });
      // The hold runs out while the cancel is still waiting (the order was still pending when it started).
      await waitUntilOverdue(o.id);
      await holder.query('COMMIT');
      expectError(await cancel, 409, 'invalid_order_state');
    } finally {
      holder.release();
    }
    const after = await getOrder(o.id, buyer.token);
    expect(after.json().order.status).toBe('pending');
    expect(await heldCount(tt.id)).toBe(3); // the cancel released nothing
  });

  it('after expires_at → 409 invalid_order_state even though the order still shows pending (sweeper off)', async () => {
    const buyer = await person();
    const { event, tt } = await pubEvent(shop, [{ quantity: 5 }]);
    const { order: o } = await placed(buyer.token, event.id, [line(tt, 1)], randomUUID(), noSweepApp);
    await waitUntilOverdue(o.id);
    expectError(await cancelOrder(o.id, buyer.token), 409, 'invalid_order_state');
    const after = await getOrder(o.id, buyer.token);
    expect(after.statusCode).toBe(200);
    expect(after.json().order.status).toBe('pending');
  });
});

// ---------------------------------------------------------------------------------------------------------------------

describe('GET /api/orders/{orderId}', () => {
  it('the buyer gets {order, tickets} with codes; owner and staff get tickets without codes', async () => {
    const buyer = await person('Reader');
    const { event, tt } = await pubEvent(shop, [{ price_cents: 0, quantity: 10 }]);
    const created = await placed(buyer.token, event.id, [line(tt, 2)]);
    const mine = await getOrder(created.order.id, buyer.token);
    expect(mine.statusCode, mine.body).toBe(200);
    expect(Object.keys(mine.json()).sort()).toEqual(['order', 'tickets']);
    expect(mine.json()).toEqual(created);
    for (const t of mine.json().tickets as unknown[]) expectTicketShape(t, true);
    for (const token of [shop.owner.token, shop.staff.token]) {
      const res = await getOrder(created.order.id, token);
      expect(res.statusCode, res.body).toBe(200);
      expect(res.json().order).toEqual(created.order);
      const tickets = res.json().tickets as unknown[];
      expect(tickets).toHaveLength(2);
      for (const t of tickets) {
        expectTicketShape(t, false);
        expect(t).toMatchObject({ holder_email: buyer.email, order_id: created.order.id });
      }
      expect(res.body).not.toContain(created.tickets[0]!.code!);
    }
  });

  it('a pending order has no tickets', async () => {
    const buyer = await person();
    const { event, tt } = await pubEvent(shop);
    const created = await placed(buyer.token, event.id, [line(tt, 1)]);
    const res = await getOrder(created.order.id, buyer.token);
    expect(res.json()).toEqual({ order: created.order, tickets: [] });
  });

  it('a stranger, an unknown id and a malformed id → 404; no token → 401', async () => {
    const buyer = await person();
    const { event, tt } = await pubEvent(shop);
    const { order: o } = await placed(buyer.token, event.id, [line(tt, 1)]);
    expectError(await getOrder(o.id, shop.outsider.token), 404, 'not_found');
    expectError(await getOrder(UNKNOWN_ID, buyer.token), 404, 'not_found');
    expectError(await getOrder('not-a-uuid', buyer.token), 404, 'not_found');
    expectError(await getOrder(o.id), 401, 'unauthenticated');
    // Owner of another org can't see it either.
    const other = await newOrg();
    expectError(await getOrder(o.id, other.owner.token), 404, 'not_found');
  });
});

// ---------------------------------------------------------------------------------------------------------------------

describe('GET /api/me/orders', () => {
  it("lists only the caller's orders, every status, oldest first, across pages", async () => {
    const [buyer, other] = await Promise.all([person(), person()]);
    const { event, tts } = await pubEvent(shop, [{}, { price_cents: 0 }]);
    const [paidType, freeType] = [tts[0]!, tts[1]!];
    const ids: string[] = [];
    const pending = (await placed(buyer.token, event.id, [line(paidType, 1)])).order;
    ids.push(pending.id);
    await placed(other.token, event.id, [line(paidType, 1)]);
    const toCancel = (await placed(buyer.token, event.id, [line(paidType, 2)])).order;
    ids.push(toCancel.id);
    expect((await cancelOrder(toCancel.id, buyer.token)).statusCode).toBe(200);
    ids.push((await placed(buyer.token, event.id, [line(freeType, 1)])).order.id);
    ids.push((await placed(buyer.token, event.id, [line(paidType, 1)])).order.id);
    ids.push((await placed(buyer.token, event.id, [line(paidType, 1)])).order.id);

    const all = await walk<Order>('/api/me/orders', buyer.token, 2);
    expect(all.map((o) => o.id)).toEqual(ids);
    for (const o of all) expectOrderShape(o);
    expect(all.map((o) => o.status)).toEqual(['pending', 'cancelled', 'paid', 'pending', 'pending']);
    expect(all.every((o) => o.user_id === buyer.id)).toBe(true);
    const single = await walk<Order>('/api/me/orders', buyer.token, 100);
    expect(single.map((o) => o.id)).toEqual(ids);
  });

  it('limit 0 → 400; a forged cursor → 400; no token → 401', async () => {
    const buyer = await person();
    expectError(await req('GET', '/api/me/orders?limit=0', buyer.token), 400, 'validation_error');
    expectError(await req('GET', '/api/me/orders?cursor=forged', buyer.token), 400, 'validation_error');
    expectError(await req('GET', '/api/me/orders'), 401, 'unauthenticated');
    const empty = await req('GET', '/api/me/orders', buyer.token);
    expect(empty.json()).toEqual({ items: [], next_cursor: null });
  });
});

// ---------------------------------------------------------------------------------------------------------------------

describe('GET /api/orgs/{orgId}/orders', () => {
  it("owner and staff see orders of all the org's events, paginated; other orgs' orders are not included", async () => {
    const org = await newOrg();
    const otherOrg = await newOrg();
    const [b1, b2] = await Promise.all([person(), person()]);
    const e1 = await pubEvent(org);
    const e2 = await pubEvent(org, [{ price_cents: 0 }]);
    const foreign = await pubEvent(otherOrg);
    const ids: string[] = [];
    ids.push((await placed(b1.token, e1.event.id, [line(e1.tt, 1)])).order.id);
    await placed(b1.token, foreign.event.id, [line(foreign.tt, 1)]);
    ids.push((await placed(b2.token, e2.event.id, [line(e2.tt, 1)])).order.id);
    const cancelled = (await placed(b2.token, e1.event.id, [line(e1.tt, 2)])).order;
    ids.push(cancelled.id);
    expect((await cancelOrder(cancelled.id, b2.token)).statusCode).toBe(200);

    for (const token of [org.owner.token, org.staff.token]) {
      const items = await walk<Order>(`/api/orgs/${org.id}/orders`, token, 2);
      expect(items.map((o) => o.id)).toEqual(ids);
      for (const o of items) expectOrderShape(o);
    }
    const theirs = await walk<Order>(`/api/orgs/${otherOrg.id}/orders`, otherOrg.owner.token, 2);
    expect(theirs).toHaveLength(1);
  });

  it('non-member → 404; unknown org → 404; no token → 401; bad limit → 400', async () => {
    const org = await newOrg();
    expectError(await req('GET', `/api/orgs/${org.id}/orders`, org.outsider.token), 404, 'not_found');
    expectError(await req('GET', `/api/orgs/${UNKNOWN_ID}/orders`, org.owner.token), 404, 'not_found');
    expectError(await req('GET', `/api/orgs/${org.id}/orders`), 401, 'unauthenticated');
    expectError(await req('GET', `/api/orgs/${org.id}/orders?limit=0`, org.owner.token), 400, 'validation_error');
  });
});

// ---------------------------------------------------------------------------------------------------------------------

describe('CR-1 teams on orders', () => {
  let org: Org;
  let teams: { music: string; sports: string };
  let ev: {
    none: Awaited<ReturnType<typeof pubEvent>>;
    music: Awaited<ReturnType<typeof pubEvent>>;
    sports: Awaited<ReturnType<typeof pubEvent>>;
  };

  async function team(name: string): Promise<string> {
    const res = await req('POST', `/api/orgs/${org.id}/teams`, org.owner.token, { name });
    expect(res.statusCode, res.body).toBe(201);
    return res.json().team.id as string;
  }

  async function staffIn(teamId: string, role: 'lead' | 'member', name = 'Team staff'): Promise<Person> {
    const p = await person(name);
    const add = await req('POST', `/api/orgs/${org.id}/members`, org.owner.token, { email: p.email, role: 'staff' });
    expect(add.statusCode, add.body).toBe(201);
    const join = await req('POST', `/api/orgs/${org.id}/teams/${teamId}/members`, org.owner.token, {
      user_id: p.id,
      role,
    });
    expect(join.statusCode, join.body).toBe(201);
    return p;
  }

  beforeAll(async () => {
    org = await newOrg();
    teams = { music: await team('Music'), sports: await team('Sports') };
    const paidAndFree = [{}, { price_cents: 0 }];
    ev = {
      none: await pubEvent(org, paidAndFree),
      music: await pubEvent(org, paidAndFree, { team_id: teams.music }),
      sports: await pubEvent(org, paidAndFree, { team_id: teams.sports }),
    };
    expect(ev.music.event.team_id).toBe(teams.music);
  });

  it('[CR-1.20] staff who do not cover the event get 404 on GET and cancel; staff who cover it get 200 and 403', async () => {
    const buyer = await person();
    const musicMember = await staffIn(teams.music, 'member');
    const sportsMember = await staffIn(teams.sports, 'member');
    const { order: o } = await placed(buyer.token, ev.sports.event.id, [line(ev.sports.tt, 1)]);
    expectError(await getOrder(o.id, musicMember.token), 404, 'not_found');
    expectError(await cancelOrder(o.id, musicMember.token), 404, 'not_found');
    expectError(await cancelOrder(o.id, sportsMember.token), 403, 'forbidden');
    const seen = await getOrder(o.id, sportsMember.token);
    expect(seen.statusCode, seen.body).toBe(200);
    expect(seen.json().order.id).toBe(o.id);
    // Staff in no team still cover everything.
    expectError(await cancelOrder(o.id, org.staff.token), 403, 'forbidden');
    expect((await getOrder(o.id, org.staff.token)).statusCode).toBe(200);
    expect((await getOrder(o.id, buyer.token)).json().order.status).toBe('pending');
  });

  it('[CR-1.20] the org orders list of a Music member only has no-team and Music events', async () => {
    const buyer = await person();
    const musicMember = await staffIn(teams.music, 'member');
    const before = (await walk<Order>(`/api/orgs/${org.id}/orders`, org.owner.token, 100)).map((o) => o.id);
    const none = (await placed(buyer.token, ev.none.event.id, [line(ev.none.tt, 1)])).order.id;
    const music = (await placed(buyer.token, ev.music.event.id, [line(ev.music.tt, 1)])).order.id;
    const sports = (await placed(buyer.token, ev.sports.event.id, [line(ev.sports.tt, 1)])).order.id;
    const visible = await walk<Order>(`/api/orgs/${org.id}/orders`, musicMember.token, 2);
    const visibleIds = visible.map((o) => o.id);
    expect(visibleIds).toEqual(expect.arrayContaining([none, music]));
    expect(visibleIds).not.toContain(sports);
    expect(visible.every((o) => o.event_id === ev.none.event.id || o.event_id === ev.music.event.id)).toBe(true);
    const ownerIds = (await walk<Order>(`/api/orgs/${org.id}/orders`, org.owner.token, 100)).map((o) => o.id);
    expect(ownerIds).toEqual([...before, none, music, sports]);
  });

  it('[CR-1.30] a Music member buys on a Sports event and reads their own order with codes', async () => {
    const musicMember = await staffIn(teams.music, 'member');
    const created = await placed(musicMember.token, ev.sports.event.id, [line(ev.sports.tts[1]!, 1)]);
    expect(created.order.status).toBe('paid');
    const res = await getOrder(created.order.id, musicMember.token);
    expect(res.statusCode, res.body).toBe(200);
    expect(res.json()).toEqual(created);
    expectTicketShape(res.json().tickets[0], true);
    const mine = await walk<Order>('/api/me/orders', musicMember.token, 10);
    expect(mine.map((o) => o.id)).toEqual([created.order.id]);
    // Their own org's list still hides it (the Sports event isn't covered).
    const orgList = await walk<Order>(`/api/orgs/${org.id}/orders`, musicMember.token, 100);
    expect(orgList.map((o) => o.id)).not.toContain(created.order.id);
  });

  it("[CR-1.28b] a free order on a Music event reaches the owner's and the Music lead's webhooks, not the Sports lead's", async () => {
    const musicLead = await staffIn(teams.music, 'lead', 'Music lead');
    const sportsLead = await staffIn(teams.sports, 'lead', 'Sports lead');
    const ownerHookId = await ownerHook(org);
    const musicHook = await ownerHook(org, musicLead.token);
    await ownerHook(org, sportsLead.token);
    const buyer = await person();
    const { order: o } = await placed(buyer.token, ev.music.event.id, [line(ev.music.tts[1]!, 1)]);
    expect(o.status).toBe('paid');
    const receivers = (await orderPaidDeliveries(o.id)).map((d) => d.webhook_id).sort();
    expect(receivers).toEqual([ownerHookId, musicHook].sort());
  });
});

// ---------------------------------------------------------------------------------------------------------------------

describe('expiry sweeper', () => {
  it('purges idempotency keys older than 48 h and keeps newer ones (D-069)', async () => {
    const buyer = await person();
    const insert = (key: string, age: string) =>
      pool.query(
        `INSERT INTO idempotency_keys (user_id, scope, key, request_hash, response_status, response_body, created_at)
         VALUES ($1, 'create_order', $2, $3, 201, '{}', clock_timestamp() - $4::interval)`,
        [buyer.id, key, 'a'.repeat(64), age],
      );
    await insert('old-key', '49 hours');
    await insert('recent-key', '47 hours');
    // A sweeper that was never started: its first round purges.
    await noSweepApp.orderSweeper.runOnce();
    const { rows } = await pool.query<{ key: string }>('SELECT key FROM idempotency_keys WHERE user_id = $1', [
      buyer.id,
    ]);
    expect(rows.map((r) => r.key)).toEqual(['recent-key']);
  });

  it('expires an overdue order without any request touching it and releases its units', async () => {
    const buyer = await person();
    const { event, tt } = await pubEvent(shop, [{ quantity: 5 }]);
    sweepApp = await createTestApp({
      config: { orderHoldSeconds: 1, orderSweepIntervalMs: 100, webhookWorkerEnabled: false },
    });
    await sweepApp.ready();
    try {
      const { order: o } = await placed(buyer.token, event.id, [line(tt, 3)], randomUUID(), sweepApp);
      expect(o.status).toBe('pending');
      expect(await remaining(event.id, tt.id)).toBe(2);
      const elapsed = await until(async () => {
        const { rows } = await pool.query<{ status: string }>('SELECT status FROM orders WHERE id = $1', [o.id]);
        return rows[0]?.status === 'expired';
      });
      expect(elapsed).toBeLessThan(3000);
      expect((await getOrder(o.id, buyer.token)).json().order.status).toBe('expired');
      expect(await remaining(event.id, tt.id)).toBe(5);
      expect(await heldCount(tt.id)).toBe(0);
    } finally {
      await sweepApp.close();
      sweepApp = null;
    }
  });
});
