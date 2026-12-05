// Slice 8 `waitlist`: join, leave, position, promotion. Contract: docs/API.md "Waitlist contract (D-036)", "Expiry",
// order cancel/pay and refunds (SPEC:241–274); decisions D-032, D-036, D-051, D-053. Plus [CR-1.28b] and [CR-1.30].
import { randomUUID } from 'node:crypto';
import type { FastifyInstance, LightMyRequestResponse } from 'fastify';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { pool, transactionRetryCount } from '../src/db/pool.js';
import * as orderRepo from '../src/modules/orders/repo.js';
import { authHeader, createTestApp } from './helpers/app.js';
import { createUser } from './helpers/auth.js';
import { resetDb } from './helpers/db.js';

const HOOK_HOST = 'hooks.example.test';
const GOOD_CARD = '4242424242424242';

/** Main app: default hold (600 s), sweeper off, webhook worker off (fan-out rows are still written). */
let app: FastifyInstance;
/** Hold 1 s, sweeper off: overdue orders stay `pending` until a request touches their type (inline expiry, D-053). */
let noSweepApp: FastifyInstance;
/** Hold 900 s, sweeper off: proves promotion uses the configured hold, not a hard-coded one. */
let holdApp: FastifyInstance;

const HOLD_APP_SECONDS = 900;

beforeAll(async () => {
  await resetDb();
  app = await createTestApp({
    config: { webhookAllowedHosts: [HOOK_HOST], webhookWorkerEnabled: false, orderSweeperEnabled: false },
  });
  noSweepApp = await createTestApp({
    config: { orderHoldSeconds: 1, orderSweeperEnabled: false, webhookWorkerEnabled: false },
  });
  holdApp = await createTestApp({
    config: { orderHoldSeconds: HOLD_APP_SECONDS, orderSweeperEnabled: false, webhookWorkerEnabled: false },
  });
  await Promise.all([app.ready(), noSweepApp.ready(), holdApp.ready()]);
  shop = await newOrg();
  shopHook = await hook(shop, ['waitlist.promoted', 'order.paid']);
});

afterAll(async () => {
  await holdApp.close();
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
  expect(res.json()).toEqual({ error: { code, message: expect.any(String) } });
}

function expectOrderShape(o: unknown): Order {
  expect(Object.keys(o as object).sort()).toEqual(ORDER_KEYS);
  const order = o as Order;
  expect(order.id).toMatch(UUID);
  expect(order.created_at).toMatch(ISO_Z);
  return order;
}

const req = (method: 'GET' | 'POST' | 'PATCH' | 'DELETE', url: string, token?: string, payload?: unknown, on = app) =>
  on.inject({
    method,
    url,
    headers: token ? authHeader(token) : {},
    ...(payload === undefined ? {} : { payload: payload as object }),
  });

// ---- waitlist routes ------------------------------------------------------------------------------------------------

const wlUrl = (eventId: string, ttId: string) => `/api/events/${eventId}/ticket-types/${ttId}/waitlist`;
const join = (token: string | undefined, eventId: string, ttId: string, on = app) =>
  req('POST', wlUrl(eventId, ttId), token, undefined, on);
const leave = (token: string | undefined, eventId: string, ttId: string, on = app) =>
  req('DELETE', wlUrl(eventId, ttId), token, undefined, on);
const me = (token: string | undefined, eventId: string, ttId: string, on = app) =>
  req('GET', `${wlUrl(eventId, ttId)}/me`, token, undefined, on);

/** Joins and asserts `201 {"position": n}` exactly. */
async function joined(p: Person, eventId: string, ttId: string, position: number, on = app) {
  const res = await join(p.token, eventId, ttId, on);
  expect(res.statusCode, res.body).toBe(201);
  expect(res.headers['content-type']).toMatch(/^application\/json/);
  expect(res.json()).toEqual({ position });
}

async function expectPosition(p: Person, eventId: string, ttId: string, position: number) {
  const res = await me(p.token, eventId, ttId);
  expect(res.statusCode, res.body).toBe(200);
  expect(res.json()).toEqual({ position });
}

async function expectNotOnList(p: Person, eventId: string, ttId: string) {
  expectError(await me(p.token, eventId, ttId), 404, 'not_found');
}

async function listSize(ttId: string): Promise<number> {
  const { rows } = await pool.query<{ n: number }>(
    'SELECT count(*)::int AS n FROM waitlist_entries WHERE ticket_type_id = $1',
    [ttId],
  );
  return rows[0]!.n;
}

// ---- orders ---------------------------------------------------------------------------------------------------------

const order = (token: string, eventId: string, items: Line[], on = app) =>
  on.inject({
    method: 'POST',
    url: `/api/events/${eventId}/orders`,
    headers: { ...authHeader(token), 'idempotency-key': randomUUID() },
    payload: { items },
  });

const line = (tt: { id: string }, quantity: number): Line => ({ ticket_type_id: tt.id, quantity });

async function placed(token: string, eventId: string, items: Line[], on = app) {
  const res = await order(token, eventId, items, on);
  expect(res.statusCode, res.body).toBe(201);
  return res.json() as { order: Order; tickets: Ticket[] };
}

const cancelOrder = (orderId: string, token?: string, on = app) =>
  req('POST', `/api/orders/${orderId}/cancel`, token, undefined, on);
const getOrder = (orderId: string, token?: string) => req('GET', `/api/orders/${orderId}`, token);
const payOrder = (orderId: string, token: string) =>
  req('POST', `/api/orders/${orderId}/pay`, token, { card_number: GOOD_CARD });

async function cancelled(orderId: string, token: string, on = app) {
  const res = await cancelOrder(orderId, token, on);
  expect(res.statusCode, res.body).toBe(200);
  expect(res.json().order.status).toBe('cancelled');
}

function refund(org: Org, orderId: string, ticketIds: string[], token = org.owner.token) {
  return app.inject({
    method: 'POST',
    url: `/api/orgs/${org.id}/orders/${orderId}/refunds`,
    headers: { ...authHeader(token), 'idempotency-key': randomUUID() },
    payload: { ticket_ids: ticketIds },
  });
}

/** Orders of `userId` on `eventId`, oldest first (DB read, any status). */
async function ordersOf(userId: string, eventId: string): Promise<{ id: string; status: string }[]> {
  const { rows } = await pool.query<{ id: string; status: string }>(
    'SELECT id, status FROM orders WHERE user_id = $1 AND event_id = $2 ORDER BY created_at, id',
    [userId, eventId],
  );
  return rows;
}

async function orderStatus(orderId: string): Promise<string | undefined> {
  const { rows } = await pool.query<{ status: string }>('SELECT status FROM orders WHERE id = $1', [orderId]);
  return rows[0]?.status;
}

async function walk<T>(path: string, token: string, limit: number): Promise<T[]> {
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
    items.push(...page.items);
    cursor = page.next_cursor;
    if (!cursor) return items;
  }
  throw new Error('too many pages');
}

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

// ---- people, orgs, events -------------------------------------------------------------------------------------------

async function person(name = 'Buyer'): Promise<Person> {
  const u = await createUser(app, { name });
  return { id: u.user.id, email: u.user.email, name: u.user.name, token: u.token };
}

const people = (n: number, name = 'Waiter') => Promise.all(Array.from({ length: n }, (_, i) => person(`${name} ${i}`)));

let slugN = 0;
const uniqueSlug = () => `wl-${process.pid}-${Date.now().toString(36)}-${++slugN}`;

async function newOrg() {
  const [owner, staff] = await Promise.all([person('Owner'), person('Staff')]);
  const res = await req('POST', '/api/orgs', owner.token, { name: 'Waitlist Org', slug: uniqueSlug() });
  expect(res.statusCode, res.body).toBe(201);
  const id = res.json().org.id as string;
  const add = await req('POST', `/api/orgs/${id}/members`, owner.token, { email: staff.email, role: 'staff' });
  expect(add.statusCode, add.body).toBe(201);
  return { id, owner, staff };
}
type Org = Awaited<ReturnType<typeof newOrg>>;

/** Shared org with an owner webhook subscribed to `waitlist.promoted` and `order.paid`. */
let shop: Org;
let shopHook: string;

async function hook(org: Org, events: string[], token = org.owner.token): Promise<string> {
  const res = await req('POST', `/api/orgs/${org.id}/webhooks`, token, { url: `https://${HOOK_HOST}/h`, events });
  expect(res.statusCode, res.body).toBe(201);
  return res.json().webhook.id as string;
}

const EVENT_BODY = {
  title: 'Waitlist Night',
  description: 'Sold out show',
  timezone: 'UTC',
  starts_at_local: '2099-03-14T10:00',
  ends_at_local: '2099-03-14T12:00',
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

async function pubEvent(org: Org, tts: Record<string, unknown>[] = [{}], eventOverrides: Record<string, unknown> = {}) {
  const event = await newEvent(org, eventOverrides);
  const types: TicketType[] = [];
  for (const spec of tts) types.push(await newTT(org, event.id, spec));
  await publish(org, event.id);
  return { event, tt: types[0]!, tts: types };
}

/** Moves the event's start into the past as its owner (the event has then started; ends stays in 2099). */
async function startEvent(org: Org, eventId: string) {
  const res = await req('PATCH', `/api/orgs/${org.id}/events/${eventId}`, org.owner.token, {
    starts_at_local: '2020-01-01T10:00',
  });
  expect(res.statusCode, res.body).toBe(200);
  expect(Date.parse(res.json().event.starts_at as string)).toBeLessThan(Date.now());
}

/**
 * A published event whose single type is sold out: `holder` has a pending order for every unit.
 * `on` is the app that places the hold (its `orderHoldSeconds` sets the hold's length).
 */
async function soldOut(
  opts: { org?: Org; quantity?: number; price?: number; event?: Record<string, unknown>; on?: FastifyInstance } = {},
) {
  const org = opts.org ?? shop;
  const quantity = opts.quantity ?? 1;
  const price = opts.price ?? 2500;
  const { event, tt } = await pubEvent(
    org,
    [{ quantity, price_cents: price, max_per_order: Math.max(10, quantity) }],
    opts.event ?? {},
  );
  const holder = await person('Holder');
  const { order: held } = await placed(holder.token, event.id, [line(tt, quantity)], opts.on ?? app);
  expect(held.status).toBe('pending');
  return { org, event, tt, holder, held };
}

/** `remaining` as the public event detail reports it. */
async function remaining(eventId: string, ttId: string): Promise<number> {
  const res = await req('GET', `/api/events/${eventId}`);
  expect(res.statusCode, res.body).toBe(200);
  const tt = (res.json().ticket_types as TicketType[]).find((t) => t.id === ttId);
  expect(tt).toBeDefined();
  return tt!.remaining;
}

async function counts(ttId: string): Promise<{ held_count: number; sold_count: number }> {
  const { rows } = await pool.query<{ held_count: number; sold_count: number }>(
    'SELECT held_count, sold_count FROM ticket_types WHERE id = $1',
    [ttId],
  );
  return rows[0]!;
}

/** `waitlist.promoted` events written for this order (one per webhook fan-out action), parsed. */
async function promotedEvents(orderId: string) {
  const { rows } = await pool.query<{ id: string; body: Record<string, unknown> }>(
    `SELECT id, body::jsonb AS body FROM webhook_events
      WHERE type = 'waitlist.promoted' AND (body::jsonb #>> '{data,order,id}') = $1`,
    [orderId],
  );
  return rows;
}

async function receiversOf(type: string, orderId: string): Promise<string[]> {
  const { rows } = await pool.query<{ webhook_id: string }>(
    `SELECT d.webhook_id FROM webhook_deliveries d JOIN webhook_events e ON e.id = d.event_id
      WHERE e.type = $1 AND (e.body::jsonb #>> '{data,order,id}') = $2`,
    [type, orderId],
  );
  return rows.map((r) => r.webhook_id).sort();
}

/**
 * Asserts `p` holds exactly one order on the event: a promoted pending order of quantity 1 at `price`, with a fresh
 * hold of `holdSeconds`, and is no longer on the list. Returns the order as GET /api/orders/{id} shows it.
 */
async function expectPromoted(
  p: Person,
  event: { id: string },
  tt: { id: string },
  price: number,
  holdSeconds = 600,
): Promise<Order> {
  const mine = await ordersOf(p.id, event.id);
  expect(mine, `${p.name} should have exactly one order`).toHaveLength(1);
  const res = await getOrder(mine[0]!.id, p.token);
  expect(res.statusCode, res.body).toBe(200);
  const o = expectOrderShape(res.json().order);
  expect(o).toMatchObject({
    user_id: p.id,
    event_id: event.id,
    status: 'pending',
    total_cents: price,
    paid_at: null,
    card_last4: null,
  });
  expect(o.items).toEqual([{ ticket_type_id: tt.id, quantity: 1, unit_price_cents: price }]);
  expect(o.expires_at).toMatch(ISO_Z);
  const hold = Date.parse(o.expires_at!) - Date.parse(o.created_at);
  expect(Math.abs(hold - holdSeconds * 1000)).toBeLessThan(2000);
  expect(res.json().tickets).toEqual([]);
  await expectNotOnList(p, event.id, tt.id);
  return o;
}

async function expectNoOrder(p: Person, eventId: string) {
  expect(await ordersOf(p.id, eventId)).toEqual([]);
}

// ---------------------------------------------------------------------------------------------------------------------

describe('POST /api/events/{eventId}/ticket-types/{ttId}/waitlist', () => {
  it('joins in order when sold out: 201 {"position": 1}, 2, 3, exact shape', async () => {
    const { event, tt } = await soldOut();
    const [a, b, c] = await people(3);
    await joined(a!, event.id, tt.id, 1);
    await joined(b!, event.id, tt.id, 2);
    await joined(c!, event.id, tt.id, 3);
    expect(await listSize(tt.id)).toBe(3);
    expect(await remaining(event.id, tt.id)).toBe(0);
  });

  it('401 without a token or with a bad token (before 404)', async () => {
    const { event, tt } = await soldOut();
    expectError(await join(undefined, event.id, tt.id), 401, 'unauthenticated');
    expectError(await join('not-a-token', event.id, tt.id), 401, 'unauthenticated');
    expectError(await join(undefined, UNKNOWN_ID, UNKNOWN_ID), 401, 'unauthenticated');
    expect(await listSize(tt.id)).toBe(0);
  });

  it('404 for unknown, draft and cancelled events, a type of another event, unknown and malformed ids', async () => {
    const p = await person();
    const draft = await newEvent(shop);
    const draftTT = await newTT(shop, draft.id, { quantity: 1 });
    const cancelledEv = await soldOut();
    await pool.query("UPDATE events SET status = 'cancelled' WHERE id = $1", [cancelledEv.event.id]);
    const other = await soldOut();
    const mine = await soldOut();

    expectError(await join(p.token, draft.id, draftTT.id), 404, 'not_found');
    expectError(await join(p.token, cancelledEv.event.id, cancelledEv.tt.id), 404, 'not_found');
    expectError(await join(p.token, UNKNOWN_ID, mine.tt.id), 404, 'not_found');
    expectError(await join(p.token, mine.event.id, UNKNOWN_ID), 404, 'not_found');
    expectError(await join(p.token, mine.event.id, other.tt.id), 404, 'not_found');
    expectError(await join(p.token, 'not-a-uuid', mine.tt.id), 404, 'not_found');
    expectError(await join(p.token, mine.event.id, 'not-a-uuid'), 404, 'not_found');
    for (const id of [draftTT.id, cancelledEv.tt.id, mine.tt.id, other.tt.id]) expect(await listSize(id)).toBe(0);
  });

  it('409 not_sold_out while remaining > 0', async () => {
    const p = await person();
    const { event, tt } = await pubEvent(shop, [{ quantity: 2 }]);
    expectError(await join(p.token, event.id, tt.id), 409, 'not_sold_out');
    await placed((await person()).token, event.id, [line(tt, 1)]);
    expectError(await join(p.token, event.id, tt.id), 409, 'not_sold_out');
    expect(await listSize(tt.id)).toBe(0);
  });

  it('409 already_on_waitlist on a second join; position unchanged', async () => {
    const { event, tt } = await soldOut();
    const [a, b] = await people(2);
    await joined(a!, event.id, tt.id, 1);
    await joined(b!, event.id, tt.id, 2);
    expectError(await join(b!.token, event.id, tt.id), 409, 'already_on_waitlist');
    await expectPosition(b!, event.id, tt.id, 2);
    expect(await listSize(tt.id)).toBe(2);
  });

  it('a user holding a pending order for the type may still join', async () => {
    const { event, tt, holder } = await soldOut();
    await joined(holder, event.id, tt.id, 1);
  });

  it('409 sales_closed after the event started, and it beats not_sold_out and already_on_waitlist', async () => {
    const { event, tt } = await soldOut();
    const [early, late] = await people(2);
    await joined(early!, event.id, tt.id, 1);
    await startEvent(shop, event.id);
    expectError(await join(late!.token, event.id, tt.id), 409, 'sales_closed');
    expectError(await join(early!.token, event.id, tt.id), 409, 'sales_closed');
    // Started with stock left: still sales_closed, not not_sold_out.
    const open = await pubEvent(shop, [{ quantity: 5 }]);
    await startEvent(shop, open.event.id);
    expectError(await join(late!.token, open.event.id, open.tt.id), 409, 'sales_closed');
    expect(await listSize(tt.id)).toBe(1);
    expect(await listSize(open.tt.id)).toBe(0);
  });

  it('404 beats 409: a cancelled sold-out event with the caller already on the list → 404', async () => {
    const { event, tt } = await soldOut();
    const p = await person();
    await joined(p, event.id, tt.id, 1);
    await pool.query("UPDATE events SET status = 'cancelled' WHERE id = $1", [event.id]);
    expectError(await join(p.token, event.id, tt.id), 404, 'not_found');
  });

  it('concurrency: 50 parallel joins by 50 users → positions exactly 1..50, each once, matching /me', async () => {
    const { event, tt } = await soldOut();
    const users = await people(50);
    const retriesBefore = transactionRetryCount();
    const results = await Promise.all(users.map((u) => join(u.token, event.id, tt.id)));
    for (const r of results) expect(r.statusCode, r.body).toBe(201);
    const positions = results.map((r) => (r.json() as { position: number }).position);
    expect([...positions].sort((x, y) => x - y)).toEqual(Array.from({ length: 50 }, (_, i) => i + 1));
    for (const [i, u] of users.entries()) await expectPosition(u, event.id, tt.id, positions[i]!);
    expect(await listSize(tt.id)).toBe(50);
    expect(transactionRetryCount()).toBe(retriesBefore);
  });
});

describe('DELETE /api/events/{eventId}/ticket-types/{ttId}/waitlist', () => {
  it('204 with no body; everyone behind moves up by one', async () => {
    const { event, tt } = await soldOut();
    const [a, b, c, d] = await people(4);
    for (const [i, p] of [a!, b!, c!, d!].entries()) await joined(p, event.id, tt.id, i + 1);
    const res = await leave(b!.token, event.id, tt.id);
    expect(res.statusCode, res.body).toBe(204);
    expect(res.body).toBe('');
    await expectPosition(a!, event.id, tt.id, 1);
    await expectNotOnList(b!, event.id, tt.id);
    await expectPosition(c!, event.id, tt.id, 2);
    await expectPosition(d!, event.id, tt.id, 3);
  });

  it('leave and re-join → back of the line', async () => {
    const { event, tt } = await soldOut();
    const [a, b, c] = await people(3);
    await joined(a!, event.id, tt.id, 1);
    await joined(b!, event.id, tt.id, 2);
    await joined(c!, event.id, tt.id, 3);
    expect((await leave(a!.token, event.id, tt.id)).statusCode).toBe(204);
    await joined(a!, event.id, tt.id, 3);
    await expectPosition(b!, event.id, tt.id, 1);
    await expectPosition(c!, event.id, tt.id, 2);
  });

  it('404 when not on the list (never joined, or already left)', async () => {
    const { event, tt } = await soldOut();
    const [a, b] = await people(2);
    await joined(a!, event.id, tt.id, 1);
    expectError(await leave(b!.token, event.id, tt.id), 404, 'not_found');
    expect((await leave(a!.token, event.id, tt.id)).statusCode).toBe(204);
    expectError(await leave(a!.token, event.id, tt.id), 404, 'not_found');
  });

  it('404 for unknown/malformed ids and a type of another event; 401 without a token', async () => {
    const { event, tt } = await soldOut();
    const other = await soldOut();
    const p = await person();
    await joined(p, event.id, tt.id, 1);
    expectError(await leave(undefined, event.id, tt.id), 401, 'unauthenticated');
    expectError(await leave('not-a-token', event.id, tt.id), 401, 'unauthenticated');
    expectError(await leave(p.token, UNKNOWN_ID, tt.id), 404, 'not_found');
    expectError(await leave(p.token, event.id, UNKNOWN_ID), 404, 'not_found');
    expectError(await leave(p.token, other.event.id, tt.id), 404, 'not_found');
    expectError(await leave(p.token, 'not-a-uuid', tt.id), 404, 'not_found');
    expectError(await leave(p.token, event.id, 'not-a-uuid'), 404, 'not_found');
    await expectPosition(p, event.id, tt.id, 1);
  });

  it('leaving does not release stock: remaining stays 0', async () => {
    const { event, tt } = await soldOut();
    const p = await person();
    await joined(p, event.id, tt.id, 1);
    expect((await leave(p.token, event.id, tt.id)).statusCode).toBe(204);
    expect(await remaining(event.id, tt.id)).toBe(0);
  });
});

describe('GET /api/events/{eventId}/ticket-types/{ttId}/waitlist/me', () => {
  it('200 {"position": n} exactly for someone on the list', async () => {
    const { event, tt } = await soldOut();
    const [a, b] = await people(2);
    await joined(a!, event.id, tt.id, 1);
    await joined(b!, event.id, tt.id, 2);
    const res = await me(b!.token, event.id, tt.id);
    expect(res.statusCode, res.body).toBe(200);
    expect(res.headers['content-type']).toMatch(/^application\/json/);
    expect(res.json()).toEqual({ position: 2 });
  });

  it('404 when not on the list; 404 for unknown/malformed ids; 401 without a token', async () => {
    const { event, tt } = await soldOut();
    const p = await person();
    expectError(await me(p.token, event.id, tt.id), 404, 'not_found');
    await joined(p, event.id, tt.id, 1);
    expectError(await me(undefined, event.id, tt.id), 401, 'unauthenticated');
    expectError(await me('not-a-token', event.id, tt.id), 401, 'unauthenticated');
    expectError(await me(p.token, UNKNOWN_ID, tt.id), 404, 'not_found');
    expectError(await me(p.token, event.id, UNKNOWN_ID), 404, 'not_found');
    expectError(await me(p.token, 'not-a-uuid', tt.id), 404, 'not_found');
    expectError(await me(p.token, event.id, 'not-a-uuid'), 404, 'not_found');
  });

  it('lists are per ticket type: being on one list says nothing about another', async () => {
    const { event, tts } = await pubEvent(shop, [{ quantity: 1 }, { quantity: 1 }]);
    const [a, b] = [tts[0]!, tts[1]!];
    await placed((await person()).token, event.id, [line(a, 1), line(b, 1)]);
    const [x, y] = await people(2);
    await joined(x!, event.id, a.id, 1);
    await joined(y!, event.id, b.id, 1);
    await joined(x!, event.id, b.id, 2);
    await expectPosition(x!, event.id, a.id, 1);
    await expectPosition(x!, event.id, b.id, 2);
    await expectNotOnList(y!, event.id, a.id);
  });
});

// ---------------------------------------------------------------------------------------------------------------------

describe('promotion on buyer cancel', () => {
  it('the first by seq gets a pending order of quantity 1 at the current price, fresh hold, removed from the list', async () => {
    const { event, tt, holder, held } = await soldOut();
    const [first, second] = await people(2);
    await joined(first!, event.id, tt.id, 1);
    await joined(second!, event.id, tt.id, 2);
    // Price changed after the hold: the promoted order uses the type's current price.
    const patched = await patchTT(shop, event.id, tt.id, { price_cents: 3100 });
    expect(patched.statusCode, patched.body).toBe(200);

    await cancelled(held.id, holder.token);
    // Synchronous: the promoted order exists when the cancel response returns.
    const promoted = await expectPromoted(first!, event, tt, 3100);
    expect(Date.parse(promoted.created_at)).toBeGreaterThanOrEqual(Date.parse(held.created_at));
    await expectPosition(second!, event.id, tt.id, 1);
    await expectNoOrder(second!, event.id);
    expect(await remaining(event.id, tt.id)).toBe(0);
    expect(await counts(tt.id)).toEqual({ held_count: 1, sold_count: 0 });
  });

  it('409 when the hold runs out between the locked read and the cancelling UPDATE: order stays pending, hold kept, nobody promoted', async () => {
    // Sweeper off on `app`, and only DB reads below (no request that would expire the order inline).
    const { event, tt, holder, held } = await soldOut({ quantity: 2 });
    const w = await person();
    await joined(w, event.id, tt.id, 1);

    const cancelPendingOrder = orderRepo.cancelPendingOrder;
    const transition = vi
      .spyOn(orderRepo, 'cancelPendingOrder')
      .mockImplementationOnce(async (client, id, buyerId) => {
        // The locked read saw pending and not overdue. Cross the deadline here, in the same transaction, then run the
        // real conditional UPDATE: deterministic, no sleeping.
        await client.query('UPDATE orders SET expires_at = clock_timestamp() WHERE id = $1', [id]);
        return cancelPendingOrder(client, id, buyerId);
      });
    try {
      const res = await cancelOrder(held.id, holder.token);
      expect(transition).toHaveBeenCalledOnce();
      expectError(res, 409, 'invalid_order_state');
    } finally {
      transition.mockRestore();
    }
    expect(await orderStatus(held.id)).toBe('pending');
    expect(await counts(tt.id)).toEqual({ held_count: 2, sold_count: 0 });
    expect(await listSize(tt.id)).toBe(1);
    await expectNoOrder(w, event.id);
    const { rows } = await pool.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM webhook_events
        WHERE type = 'waitlist.promoted' AND (body::jsonb #>> '{data,order,event_id}') = $1`,
      [event.id],
    );
    expect(rows[0]!.n).toBe(0);
  });

  it('the promoted order is in the user’s GET /api/me/orders', async () => {
    const { event, tt, holder, held } = await soldOut();
    const w = await person();
    await joined(w, event.id, tt.id, 1);
    await cancelled(held.id, holder.token);
    const promoted = await expectPromoted(w, event, tt, 2500);
    const mine = await walk<Order>('/api/me/orders', w.token, 10);
    expect(mine).toEqual([promoted]);
  });

  it('emits waitlist.promoted with data {order} to the subscribed webhook', async () => {
    const { event, tt, holder, held } = await soldOut();
    const w = await person();
    await joined(w, event.id, tt.id, 1);
    await cancelled(held.id, holder.token);
    const promoted = await expectPromoted(w, event, tt, 2500);
    const events = await promotedEvents(promoted.id);
    expect(events).toEqual([
      {
        id: expect.stringMatching(UUID),
        body: {
          id: events[0]?.id,
          type: 'waitlist.promoted',
          created_at: expect.stringMatching(ISO_Z),
          data: { order: promoted },
        },
      },
    ]);
    expect(await receiversOf('waitlist.promoted', promoted.id)).toEqual([shopHook]);
    // A pending promoted order is not paid: no order.paid.
    expect(await receiversOf('order.paid', promoted.id)).toEqual([]);
  });

  it('cancel of a 3-unit order with 2 waiting → both promoted in seq order, 1 unit back to remaining', async () => {
    const { event, tt, holder, held } = await soldOut({ quantity: 3 });
    const [first, second] = await people(2);
    await joined(first!, event.id, tt.id, 1);
    await joined(second!, event.id, tt.id, 2);
    await cancelled(held.id, holder.token);
    const o1 = await expectPromoted(first!, event, tt, 2500);
    const o2 = await expectPromoted(second!, event, tt, 2500);
    expect(Date.parse(o1.created_at)).toBeLessThanOrEqual(Date.parse(o2.created_at));
    const { rows } = await pool.query<{ user_id: string }>(
      `SELECT (e.body::jsonb #>> '{data,order,user_id}') AS user_id FROM webhook_events e
        WHERE e.type = 'waitlist.promoted' AND (e.body::jsonb #>> '{data,order,event_id}') = $1
        ORDER BY e.created_at, e.id`,
      [event.id],
    );
    expect(rows.map((r) => r.user_id)).toEqual([first!.id, second!.id]);
    expect(await listSize(tt.id)).toBe(0);
    expect(await remaining(event.id, tt.id)).toBe(1);
    expect(await counts(tt.id)).toEqual({ held_count: 2, sold_count: 0 });
  });

  it('a promoted order that is cancelled promotes the next person; with nobody left the unit goes back on sale', async () => {
    const { event, tt, holder, held } = await soldOut();
    const [first, second] = await people(2);
    await joined(first!, event.id, tt.id, 1);
    await joined(second!, event.id, tt.id, 2);
    await cancelled(held.id, holder.token);
    const o1 = await expectPromoted(first!, event, tt, 2500);
    await cancelled(o1.id, first!.token);
    const o2 = await expectPromoted(second!, event, tt, 2500);
    expect(await remaining(event.id, tt.id)).toBe(0);
    expect(await promotedEvents(o2.id)).toHaveLength(1);
    await cancelled(o2.id, second!.token);
    expect(await listSize(tt.id)).toBe(0);
    expect(await remaining(event.id, tt.id)).toBe(1);
    expect(await counts(tt.id)).toEqual({ held_count: 0, sold_count: 0 });
  });

  it('a free type → the promoted order is paid with one ticket, no ledger entry, plus order.paid', async () => {
    const { event, tt, holder, held } = await soldOut();
    const w = await person();
    await joined(w, event.id, tt.id, 1);
    const patched = await patchTT(shop, event.id, tt.id, { price_cents: 0 });
    expect(patched.statusCode, patched.body).toBe(200);
    await cancelled(held.id, holder.token);

    const mine = await ordersOf(w.id, event.id);
    expect(mine).toHaveLength(1);
    const res = await getOrder(mine[0]!.id, w.token);
    expect(res.statusCode, res.body).toBe(200);
    const o = expectOrderShape(res.json().order);
    expect(o).toMatchObject({
      user_id: w.id,
      event_id: event.id,
      status: 'paid',
      total_cents: 0,
      expires_at: null,
      card_last4: null,
    });
    expect(o.paid_at).toMatch(ISO_Z);
    expect(o.items).toEqual([{ ticket_type_id: tt.id, quantity: 1, unit_price_cents: 0 }]);
    const tickets = res.json().tickets as Ticket[];
    expect(tickets).toHaveLength(1);
    expect(tickets[0]).toMatchObject({
      ticket_type_id: tt.id,
      order_id: o.id,
      status: 'valid',
      holder_email: w.email,
      holder_name: w.name,
    });
    expect(tickets[0]!.code).toMatch(CODE);
    const ledger = await pool.query('SELECT 1 FROM ledger_entries WHERE order_id = $1', [o.id]);
    expect(ledger.rows).toEqual([]);
    expect(await receiversOf('waitlist.promoted', o.id)).toEqual([shopHook]);
    expect(await receiversOf('order.paid', o.id)).toEqual([shopHook]);
    const [promotedEvent] = await promotedEvents(o.id);
    expect(JSON.stringify(promotedEvent?.body)).not.toContain('"code"');
    await expectNotOnList(w, event.id, tt.id);
    expect(await counts(tt.id)).toEqual({ held_count: 0, sold_count: 1 });
    expect(await remaining(event.id, tt.id)).toBe(0);
  });

  it('sales_end passed → still promoted', async () => {
    const { event, tt, holder, held } = await soldOut();
    const w = await person();
    await joined(w, event.id, tt.id, 1);
    await pool.query("UPDATE ticket_types SET sales_end = clock_timestamp() - interval '1 minute' WHERE id = $1", [
      tt.id,
    ]);
    await cancelled(held.id, holder.token);
    await expectPromoted(w, event, tt, 2500);
    expect(await remaining(event.id, tt.id)).toBe(0);
  });

  it('event already started (start PATCHed into the past) → still promoted, remaining stays 0, the order can be paid', async () => {
    const { event, tt, holder, held } = await soldOut({ quantity: 2 });
    const [first, second] = await people(2);
    await joined(first!, event.id, tt.id, 1);
    await joined(second!, event.id, tt.id, 2);
    await startEvent(shop, event.id);
    await cancelled(held.id, holder.token);
    const o1 = await expectPromoted(first!, event, tt, 2500);
    const o2 = await expectPromoted(second!, event, tt, 2500);
    expect(await remaining(event.id, tt.id)).toBe(0);
    expect(await listSize(tt.id)).toBe(0);

    const paid = await payOrder(o1.id, first!.token);
    expect(paid.statusCode, paid.body).toBe(200);
    expect(paid.json().order).toMatchObject({ id: o1.id, status: 'paid', card_last4: '4242' });
    expect(paid.json().tickets).toHaveLength(1);
    expect(await counts(tt.id)).toEqual({ held_count: 1, sold_count: 1 });
    // Nobody can join after the start; the other promoted order is still payable too.
    expectError(await join((await person()).token, event.id, tt.id), 409, 'sales_closed');
    expect((await payOrder(o2.id, second!.token)).statusCode).toBe(200);
  });

  it('a started event with an empty list after the last promotion: a further release goes back to stock', async () => {
    const { event, tt, holder, held } = await soldOut({ quantity: 2 });
    const w = await person();
    await joined(w, event.id, tt.id, 1);
    await startEvent(shop, event.id);
    await cancelled(held.id, holder.token);
    await expectPromoted(w, event, tt, 2500);
    expect(await remaining(event.id, tt.id)).toBe(1);
  });

  it('raising quantity is not a release: no promotion, list unchanged, remaining goes up', async () => {
    const { event, tt, held } = await soldOut();
    const [first, second] = await people(2);
    await joined(first!, event.id, tt.id, 1);
    await joined(second!, event.id, tt.id, 2);
    const res = await patchTT(shop, event.id, tt.id, { quantity: 3 });
    expect(res.statusCode, res.body).toBe(200);
    expect(res.json().ticket_type.remaining).toBe(2);
    await expectNoOrder(first!, event.id);
    await expectNoOrder(second!, event.id);
    await expectPosition(first!, event.id, tt.id, 1);
    await expectPosition(second!, event.id, tt.id, 2);
    expect(await remaining(event.id, tt.id)).toBe(2);
    expect(await orderStatus(held.id)).toBe('pending');
  });

  it('a buyer racing a release gets sold_out while anyone waits (10 rounds)', async () => {
    const racer = await person('Racer');
    const retriesBefore = transactionRetryCount();
    for (let round = 0; round < 10; round++) {
      const { event, tt, holder, held } = await soldOut();
      const [first, second] = await people(2, `Round ${round}`);
      await joined(first!, event.id, tt.id, 1);
      await joined(second!, event.id, tt.id, 2);
      const [cancelRes, buyRes] = await Promise.all([
        cancelOrder(held.id, holder.token),
        order(racer.token, event.id, [line(tt, 1)]),
      ]);
      expect(cancelRes.statusCode, cancelRes.body).toBe(200);
      expectError(buyRes, 409, 'sold_out');
      await expectPromoted(first!, event, tt, 2500);
      await expectPosition(second!, event.id, tt.id, 1);
      expect(await remaining(event.id, tt.id)).toBe(0);
      // Still waiting → still sold out.
      expectError(await order(racer.token, event.id, [line(tt, 1)]), 409, 'sold_out');
    }
    expect(transactionRetryCount()).toBe(retriesBefore);
  });

  it('promotion uses orderHoldSeconds from the app config', async () => {
    const { event, tt, holder, held } = await soldOut({ on: holdApp });
    const w = await person();
    await joined(w, event.id, tt.id, 1, holdApp);
    await cancelled(held.id, holder.token, holdApp);
    await expectPromoted(w, event, tt, 2500, HOLD_APP_SECONDS);
  });

  it('concurrency: a leave racing a promotion → promoted or gone, never both; nobody skipped (10 rounds)', async () => {
    const [racer, next] = await people(2, 'Race');
    const retriesBefore = transactionRetryCount();
    let left = 0;
    let promotedFirst = 0;
    for (let round = 0; round < 10; round++) {
      const { event, tt, holder, held } = await soldOut();
      await joined(racer!, event.id, tt.id, 1);
      await joined(next!, event.id, tt.id, 2);
      const [leaveRes, cancelRes] = await Promise.all([
        leave(racer!.token, event.id, tt.id),
        cancelOrder(held.id, holder.token),
      ]);
      expect(cancelRes.statusCode, cancelRes.body).toBe(200);
      await expectNotOnList(racer!, event.id, tt.id);
      if (leaveRes.statusCode === 204) {
        // Left first: gone, and the next person was promoted.
        left++;
        await expectNoOrder(racer!, event.id);
        await expectPromoted(next!, event, tt, 2500);
        expect(await listSize(tt.id)).toBe(0);
      } else {
        // Promoted first: the leave found nothing; the next person keeps waiting at the head.
        promotedFirst++;
        expectError(leaveRes, 404, 'not_found');
        await expectPromoted(racer!, event, tt, 2500);
        await expectNoOrder(next!, event.id);
        await expectPosition(next!, event.id, tt.id, 1);
        expect(await listSize(tt.id)).toBe(1);
      }
      expect(await counts(tt.id)).toEqual({ held_count: 1, sold_count: 0 });
      expect(await remaining(event.id, tt.id)).toBe(0);
    }
    expect(left + promotedFirst).toBe(10);
    expect(transactionRetryCount()).toBe(retriesBefore);
  });
});

// ---------------------------------------------------------------------------------------------------------------------

describe('promotion on refund', () => {
  async function paidAndSoldOut(quantity: number) {
    const { event, tt } = await pubEvent(shop, [{ quantity }]);
    const buyer = await person('Paid buyer');
    const { order: o } = await placed(buyer.token, event.id, [line(tt, quantity)]);
    const paid = await payOrder(o.id, buyer.token);
    expect(paid.statusCode, paid.body).toBe(200);
    const ticketIds = (paid.json().tickets as Ticket[]).map((t) => t.id);
    expect(ticketIds).toHaveLength(quantity);
    return { event, tt, order: o, ticketIds };
  }

  it('each refunded ticket promotes the next person synchronously; remaining stays 0', async () => {
    const { event, tt, order: o, ticketIds } = await paidAndSoldOut(2);
    const [first, second, third] = await people(3);
    await joined(first!, event.id, tt.id, 1);
    await joined(second!, event.id, tt.id, 2);
    await joined(third!, event.id, tt.id, 3);

    const r1 = await refund(shop, o.id, [ticketIds[0]!]);
    expect(r1.statusCode, r1.body).toBe(201);
    const p1 = await expectPromoted(first!, event, tt, 2500);
    expect(await promotedEvents(p1.id)).toHaveLength(1);
    await expectPosition(second!, event.id, tt.id, 1);
    await expectPosition(third!, event.id, tt.id, 2);
    expect(await remaining(event.id, tt.id)).toBe(0);
    expect(await counts(tt.id)).toEqual({ held_count: 1, sold_count: 1 });

    const r2 = await refund(shop, o.id, [ticketIds[1]!]);
    expect(r2.statusCode, r2.body).toBe(201);
    await expectPromoted(second!, event, tt, 2500);
    await expectPosition(third!, event.id, tt.id, 1);
    await expectNoOrder(third!, event.id);
    expect(await remaining(event.id, tt.id)).toBe(0);
    expect(await counts(tt.id)).toEqual({ held_count: 2, sold_count: 0 });
  });

  it('a refund of 2 tickets with 1 waiting → 1 promoted, 1 unit back to remaining', async () => {
    const { event, tt, order: o, ticketIds } = await paidAndSoldOut(2);
    const w = await person();
    await joined(w, event.id, tt.id, 1);
    const r = await refund(shop, o.id, ticketIds);
    expect(r.statusCode, r.body).toBe(201);
    await expectPromoted(w, event, tt, 2500);
    expect(await listSize(tt.id)).toBe(0);
    expect(await remaining(event.id, tt.id)).toBe(1);
  });
});

// ---------------------------------------------------------------------------------------------------------------------

describe('inline expiry counts the demand already waiting (D-077; sweeper off, hold 1 s)', () => {
  /** Quantity 2, held by two overdue one-unit orders, with one person already waiting. */
  async function twoOverdueOneWaiting() {
    const { event, tt } = await pubEvent(shop, [{ quantity: 2, price_cents: 2500 }]);
    const [h1, h2, waiter, newcomer] = await people(4);
    const { order: o1 } = await placed(h1!.token, event.id, [line(tt, 1)], noSweepApp);
    const { order: o2 } = await placed(h2!.token, event.id, [line(tt, 1)], noSweepApp);
    await joined(waiter!, event.id, tt.id, 1, noSweepApp);
    await waitUntilOverdue(o1.id);
    await waitUntilOverdue(o2.id);
    expect(await counts(tt.id)).toEqual({ held_count: 2, sold_count: 0 });
    return { event, tt, held: [o1, o2], waiter: waiter!, newcomer: newcomer! };
  }

  async function promotionsOf(eventId: string, ttId: string): Promise<number> {
    const { rows } = await pool.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM webhook_events
        WHERE type = 'waitlist.promoted' AND (body::jsonb #>> '{data,order,event_id}') = $1
          AND (body::jsonb #>> '{data,order,items,0,ticket_type_id}') = $2`,
      [eventId, ttId],
    );
    return rows[0]!.n;
  }

  it('a new join expires both holds: the waiter gets the first unit, the second is free → 409 not_sold_out', async () => {
    const f = await twoOverdueOneWaiting();
    const retriesBefore = transactionRetryCount();
    expectError(await join(f.newcomer.token, f.event.id, f.tt.id, noSweepApp), 409, 'not_sold_out');
    expect(transactionRetryCount()).toBe(retriesBefore);

    for (const o of f.held) expect(await orderStatus(o.id)).toBe('expired');
    await expectPromoted(f.waiter, f.event, f.tt, 2500, 1);
    expect(await promotionsOf(f.event.id, f.tt.id)).toBe(1);
    // Waiter's promoted hold + one free unit: held 1, sold 0, remaining 1; the newcomer is neither listed nor holding.
    expect(await counts(f.tt.id)).toEqual({ held_count: 1, sold_count: 0 });
    expect(await remaining(f.event.id, f.tt.id)).toBe(1);
    await expectNotOnList(f.newcomer, f.event.id, f.tt.id);
    await expectNoOrder(f.newcomer, f.event.id);
  });

  it('a new buyer expires both holds: the waiter gets the first unit and the buyer the second', async () => {
    const f = await twoOverdueOneWaiting();
    const retriesBefore = transactionRetryCount();
    const { order } = await placed(f.newcomer.token, f.event.id, [line(f.tt, 1)], noSweepApp);
    expect(transactionRetryCount()).toBe(retriesBefore);
    expect(order).toMatchObject({ status: 'pending', total_cents: 2500 });

    for (const o of f.held) expect(await orderStatus(o.id)).toBe('expired');
    await expectPromoted(f.waiter, f.event, f.tt, 2500, 1);
    expect(await promotionsOf(f.event.id, f.tt.id)).toBe(1);
    // Two live holds (the waiter's and the buyer's): held 2, sold 0, remaining 0.
    expect(await counts(f.tt.id)).toEqual({ held_count: 2, sold_count: 0 });
    expect(await remaining(f.event.id, f.tt.id)).toBe(0);
  });
});

describe('waitlist demand that grows while inline expiry waits for the type lock (D-079; sweeper off, hold 1 s)', () => {
  /** Quantity 3, held by three overdue one-unit orders, nobody waiting yet. */
  async function threeOverdueNobodyWaiting() {
    const { event, tt } = await pubEvent(shop, [{ quantity: 3, price_cents: 2500 }]);
    const [h1, h2, h3, w1, w2, actor] = await people(6);
    const held: Order[] = [];
    for (const h of [h1!, h2!, h3!]) held.push((await placed(h.token, event.id, [line(tt, 1)], noSweepApp)).order);
    for (const o of held) await waitUntilOverdue(o.id);
    expect(await counts(tt.id)).toEqual({ held_count: 3, sold_count: 0 });
    return { event, tt, held, w1: w1!, w2: w2!, actor: actor! };
  }

  /** Waits until some backend is queued on a row lock. */
  async function waitForRowLockWaiter() {
    for (let i = 0; i < 300; i++) {
      const { rows } = await pool.query<{ n: number }>(
        "SELECT count(*)::int AS n FROM pg_locks WHERE NOT granted AND locktype IN ('transactionid', 'tuple')",
      );
      if (rows[0]!.n > 0) return;
      await sleep(10);
    }
    throw new Error('the request never queued on the ticket type lock');
  }

  /**
   * Holds the type's row lock (L3) in a test transaction, starts `act` (which discovers overdue holds without locks,
   * seeing nobody waiting, then queues on L3), adds the waiters while it waits (as joins committed in that window
   * would, under the same lock), then releases the lock.
   */
  async function demandArrivesDuringLockWait<T>(ttId: string, waiters: Person[], act: () => Promise<T>): Promise<T> {
    const holder = await pool.connect();
    let open = true;
    try {
      await holder.query('BEGIN');
      await holder.query('SELECT 1 FROM ticket_types WHERE id = $1 FOR UPDATE', [ttId]);
      const pending = act();
      await waitForRowLockWaiter();
      for (const w of waiters) {
        await holder.query('INSERT INTO waitlist_entries (ticket_type_id, user_id) VALUES ($1, $2)', [ttId, w.id]);
      }
      await holder.query('COMMIT');
      open = false;
      return await pending;
    } finally {
      if (open) await holder.query('ROLLBACK').catch(() => {});
      holder.release();
    }
  }

  /** Users promoted on this type, in the order the promotions were written. */
  async function promotedUsers(ttId: string): Promise<string[]> {
    const { rows } = await pool.query<{ user_id: string }>(
      `SELECT body::jsonb #>> '{data,order,user_id}' AS user_id FROM webhook_events
        WHERE type = 'waitlist.promoted' AND (body::jsonb #>> '{data,order,items,0,ticket_type_id}') = $1
        ORDER BY created_at, id`,
      [ttId],
    );
    return rows.map((r) => r.user_id);
  }

  it('a buyer is not falsely sold out: both new waiters are promoted in order and the buyer gets the third unit', async () => {
    const f = await threeOverdueNobodyWaiting();
    const retriesBefore = transactionRetryCount();
    const res = await demandArrivesDuringLockWait(f.tt.id, [f.w1, f.w2], () =>
      order(f.actor.token, f.event.id, [line(f.tt, 1)], noSweepApp),
    );
    expect(res.statusCode, res.body).toBe(201);
    expect(res.json().order).toMatchObject({ status: 'pending', total_cents: 2500 });
    expect(transactionRetryCount()).toBe(retriesBefore);

    for (const o of f.held) expect(await orderStatus(o.id)).toBe('expired');
    expect(await promotedUsers(f.tt.id)).toEqual([f.w1.id, f.w2.id]); // FIFO by seq
    await expectPromoted(f.w1, f.event, f.tt, 2500, 1);
    await expectPromoted(f.w2, f.event, f.tt, 2500, 1);
    // Three live holds (w1, w2, the buyer): held 3, sold 0, remaining 0.
    expect(await counts(f.tt.id)).toEqual({ held_count: 3, sold_count: 0 });
    expect(await remaining(f.event.id, f.tt.id)).toBe(0);
  });

  it('a new join is not admitted while an expired unit is free: 409 not_sold_out after both waiters are promoted', async () => {
    const f = await threeOverdueNobodyWaiting();
    const retriesBefore = transactionRetryCount();
    const res = await demandArrivesDuringLockWait(f.tt.id, [f.w1, f.w2], () =>
      join(f.actor.token, f.event.id, f.tt.id, noSweepApp),
    );
    expectError(res, 409, 'not_sold_out');
    expect(transactionRetryCount()).toBe(retriesBefore);

    for (const o of f.held) expect(await orderStatus(o.id)).toBe('expired');
    expect(await promotedUsers(f.tt.id)).toEqual([f.w1.id, f.w2.id]);
    await expectPromoted(f.w1, f.event, f.tt, 2500, 1);
    await expectPromoted(f.w2, f.event, f.tt, 2500, 1);
    // Two promoted holds and one free unit: held 2, sold 0, remaining 1; the joiner is neither listed nor holding.
    expect(await counts(f.tt.id)).toEqual({ held_count: 2, sold_count: 0 });
    expect(await remaining(f.event.id, f.tt.id)).toBe(1);
    await expectNotOnList(f.actor, f.event.id, f.tt.id);
    await expectNoOrder(f.actor, f.event.id);
  });
  it('demand found under the lock on a hold that also holds another type: the lock batch is widened, never L3 after L4', async () => {
    // Type A (quantity 2): O1 holds A (overdue first); O2 holds A and B (overdue second). Nobody waits at discovery,
    // so the buyer's unlocked discovery finds only O1 and locks only A. A waiter arrives; under A's lock the buyer
    // rediscovers O2, whose type B is outside the batch: it must release A (savepoint), lock A and B in id order, and
    // expire both holds.
    const { event, tts } = await pubEvent(shop, [
      { quantity: 2, price_cents: 2500 },
      { quantity: 1, price_cents: 1000 },
    ]);
    const [a, b] = tts as [TicketType, TicketType];
    const [h1, h2, w1, buyer] = await people(4);
    const { order: o1 } = await placed(h1!.token, event.id, [line(a, 1)], noSweepApp);
    await sleep(20); // O1's deadline strictly before O2's: discovery takes the oldest first
    const { order: o2 } = await placed(h2!.token, event.id, [line(a, 1), line(b, 1)], noSweepApp);
    await waitUntilOverdue(o1.id);
    await waitUntilOverdue(o2.id);
    const retriesBefore = transactionRetryCount();

    const res = await demandArrivesDuringLockWait(a.id, [w1!], () =>
      order(buyer!.token, event.id, [line(a, 1)], noSweepApp),
    );
    expect(res.statusCode, res.body).toBe(201);
    expect(transactionRetryCount()).toBe(retriesBefore);

    expect(await orderStatus(o1.id)).toBe('expired');
    expect(await orderStatus(o2.id)).toBe('expired');
    expect(await promotedUsers(a.id)).toEqual([w1!.id]);
    await expectPromoted(w1!, event, a, 2500, 1);
    // A: w1's and the buyer's holds (held 2, remaining 0). B: O2's unit released, nobody waiting (remaining 1).
    expect(await counts(a.id)).toEqual({ held_count: 2, sold_count: 0 });
    expect(await counts(b.id)).toEqual({ held_count: 0, sold_count: 0 });
    expect(await remaining(event.id, a.id)).toBe(0);
    expect(await remaining(event.id, b.id)).toBe(1);
  });
});

describe('promotion on inline expiry (sweeper off, hold 1 s)', () => {
  it('a waitlist join on the type first expires the overdue order and promotes the head of the list', async () => {
    const { event, tt, held } = await soldOut({ on: noSweepApp });
    const [first, late] = await people(2);
    await joined(first!, event.id, tt.id, 1, noSweepApp);
    await waitUntilOverdue(held.id);
    expect(await orderStatus(held.id)).toBe('pending');
    // The overdue hold is expired inline; its unit goes to `first`, so the type is still sold out and `late` joins.
    await joined(late!, event.id, tt.id, 1, noSweepApp);
    expect(await orderStatus(held.id)).toBe('expired');
    await expectPromoted(first!, event, tt, 2500, 1);
    await expectPosition(late!, event.id, tt.id, 1);
  });

  it('an order create on the type first expires the overdue order, promotes the head, and gets sold_out', async () => {
    const { event, tt, held } = await soldOut({ on: noSweepApp });
    const [first, buyer] = await people(2);
    await joined(first!, event.id, tt.id, 1, noSweepApp);
    await waitUntilOverdue(held.id);
    expectError(await order(buyer!.token, event.id, [line(tt, 1)], noSweepApp), 409, 'sold_out');
    expect(await orderStatus(held.id)).toBe('expired');
    await expectPromoted(first!, event, tt, 2500, 1);
    await expectNoOrder(buyer!, event.id);
    expect(await promotedEvents((await ordersOf(first!.id, event.id))[0]!.id)).toHaveLength(1);
  });

  it('with nobody waiting, inline expiry returns the unit to stock and the buyer gets it', async () => {
    const { event, tt, held } = await soldOut({ on: noSweepApp });
    const buyer = await person();
    await waitUntilOverdue(held.id);
    const { order: o } = await placed(buyer.token, event.id, [line(tt, 1)], noSweepApp);
    expect(o.status).toBe('pending');
    expect(await orderStatus(held.id)).toBe('expired');
  });
});

// ---------------------------------------------------------------------------------------------------------------------

describe('CR-1 teams and the waitlist', () => {
  let org: Org;
  let teams: { music: string; sports: string };

  async function team(name: string): Promise<string> {
    const res = await req('POST', `/api/orgs/${org.id}/teams`, org.owner.token, { name });
    expect(res.statusCode, res.body).toBe(201);
    return res.json().team.id as string;
  }

  async function staffIn(teamId: string, role: 'lead' | 'member', name = 'Team staff'): Promise<Person> {
    const p = await person(name);
    const add = await req('POST', `/api/orgs/${org.id}/members`, org.owner.token, { email: p.email, role: 'staff' });
    expect(add.statusCode, add.body).toBe(201);
    const joinTeam = await req('POST', `/api/orgs/${org.id}/teams/${teamId}/members`, org.owner.token, {
      user_id: p.id,
      role,
    });
    expect(joinTeam.statusCode, joinTeam.body).toBe(201);
    return p;
  }

  beforeAll(async () => {
    org = await newOrg();
    teams = { music: await team('Music'), sports: await team('Sports') };
  });

  it('[CR-1.30] a Music member joins, reads and leaves the waitlist of a Sports event (public routes)', async () => {
    const { event, tt } = await soldOut({ org, event: { team_id: teams.sports } });
    expect(event.team_id).toBe(teams.sports);
    const musicMember = await staffIn(teams.music, 'member');
    await joined(musicMember, event.id, tt.id, 1);
    await expectPosition(musicMember, event.id, tt.id, 1);
    const res = await leave(musicMember.token, event.id, tt.id);
    expect(res.statusCode, res.body).toBe(204);
    await expectNotOnList(musicMember, event.id, tt.id);
  });

  it('[CR-1.30] a Music member on a Sports waitlist is promoted like any buyer', async () => {
    const { event, tt, holder, held } = await soldOut({ org, event: { team_id: teams.sports } });
    const musicMember = await staffIn(teams.music, 'member');
    await joined(musicMember, event.id, tt.id, 1);
    await cancelled(held.id, holder.token);
    await expectPromoted(musicMember, event, tt, 2500);
  });

  it("[CR-1.28b] waitlist.promoted on a Music event reaches the owner's and the Music lead's webhooks, not the Sports lead's", async () => {
    const musicLead = await staffIn(teams.music, 'lead', 'Music lead');
    const sportsLead = await staffIn(teams.sports, 'lead', 'Sports lead');
    const ownerHook = await hook(org, ['waitlist.promoted']);
    const musicHook = await hook(org, ['waitlist.promoted'], musicLead.token);
    await hook(org, ['waitlist.promoted'], sportsLead.token);
    const { event, tt, holder, held } = await soldOut({ org, event: { team_id: teams.music } });
    const w = await person();
    await joined(w, event.id, tt.id, 1);
    await cancelled(held.id, holder.token);
    const promoted = await expectPromoted(w, event, tt, 2500);
    expect(await receiversOf('waitlist.promoted', promoted.id)).toEqual([ownerHook, musicHook].sort());
  });
});

// ---------------------------------------------------------------------------------------------------------------------

describe('promotion on expiry by the sweeper (hold 1 s, sweep every 100 ms)', () => {
  /** Only alive inside this describe, so it can't sweep other tests' orders. */
  let sweepApp: FastifyInstance;

  beforeAll(async () => {
    sweepApp = await createTestApp({
      config: { orderHoldSeconds: 1, orderSweepIntervalMs: 100, webhookWorkerEnabled: false },
    });
    await sweepApp.ready();
  });

  afterAll(async () => {
    await sweepApp.close();
  });

  const promotedOrderOf = async (p: Person, eventId: string) => (await ordersOf(p.id, eventId))[0];

  it('an expired order promotes the next person; that promoted order expires and promotes the next; then back to stock', async () => {
    const { event, tt, held } = await soldOut({ on: sweepApp });
    const [first, second] = await people(2);
    await joined(first!, event.id, tt.id, 1, sweepApp);
    await joined(second!, event.id, tt.id, 2, sweepApp);

    // No request touches the type: the sweeper alone expires the hold and promotes `first`.
    await until(async () => (await promotedOrderOf(first!, event.id)) !== undefined);
    expect(await orderStatus(held.id)).toBe('expired');
    const o1 = await expectPromoted(first!, event, tt, 2500, 1);
    expect(await promotedEvents(o1.id)).toHaveLength(1);
    await expectPosition(second!, event.id, tt.id, 1);
    expect(await remaining(event.id, tt.id)).toBe(0);

    // The promoted order is an ordinary order: it expires after the hold and promotes `second`.
    await until(async () => (await promotedOrderOf(second!, event.id)) !== undefined);
    expect(await orderStatus(o1.id)).toBe('expired');
    const o2 = await expectPromoted(second!, event, tt, 2500, 1);
    expect(await remaining(event.id, tt.id)).toBe(0);

    // Nobody left: the last expiry puts the unit back on sale.
    await until(async () => (await orderStatus(o2.id)) === 'expired');
    expect(await listSize(tt.id)).toBe(0);
    expect(await remaining(event.id, tt.id)).toBe(1);
    expect(await counts(tt.id)).toEqual({ held_count: 0, sold_count: 0 });
  });

  it('promotion happens within 2 s of expires_at', async () => {
    const { event, tt, held } = await soldOut({ on: sweepApp });
    const w = await person();
    await joined(w, event.id, tt.id, 1, sweepApp);
    await waitUntilOverdue(held.id);
    const elapsed = await until(async () => (await promotedOrderOf(w, event.id)) !== undefined);
    expect(elapsed).toBeLessThan(2000);
  });

  it('a promoted order that is cancelled promotes the next person', async () => {
    const { event, tt, held } = await soldOut({ on: sweepApp });
    const [first, second] = await people(2);
    await joined(first!, event.id, tt.id, 1, sweepApp);
    await joined(second!, event.id, tt.id, 2, sweepApp);
    await until(async () => (await promotedOrderOf(first!, event.id)) !== undefined);
    expect(await orderStatus(held.id)).toBe('expired');
    const o1 = (await promotedOrderOf(first!, event.id))!;
    // Cancel it before its 1 s hold runs out (if the sweeper wins, it expired and promoted `second` anyway).
    const res = await cancelOrder(o1.id, first!.token, sweepApp);
    if (res.statusCode === 200) {
      expect(res.json().order.status).toBe('cancelled');
    } else {
      expectError(res, 409, 'invalid_order_state');
    }
    await until(async () => (await promotedOrderOf(second!, event.id)) !== undefined);
    await expectNotOnList(second!, event.id, tt.id);
    expect(await ordersOf(second!.id, event.id)).toHaveLength(1);
    expect(await ordersOf(first!.id, event.id)).toHaveLength(1);
  });
});
