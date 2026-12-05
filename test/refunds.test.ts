// Refunds and ledger (docs/PLAN.md slice 7, CR-1.25, CR-1.26, CR-1.28b).
// Contract: docs/API.md "Refunds, ledger and waitlist"; D-031, D-042, D-047, D-048, D-066.
import { randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import type { FastifyInstance, LightMyRequestResponse } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { pool, transactionRetryCount } from '../src/db/pool.js';
import { authHeader, createTestApp } from './helpers/app.js';
import { createUser } from './helpers/auth.js';
import { resetDb } from './helpers/db.js';

const GOOD = '4242424242424242';
const HOOK_HOST = 'hooks.example.test';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const ISO_Z = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
const UNKNOWN_ID = '00000000-0000-4000-8000-000000000000';

let app: FastifyInstance;

beforeAll(async () => {
  await resetDb();
  // Sweeper off: tests set order states by hand. Worker off: webhook tests read the outbox rows emit() writes.
  app = await createTestApp({
    config: { orderSweeperEnabled: false, webhookWorkerEnabled: false, webhookAllowedHosts: [HOOK_HOST] },
  });
  await app.ready();
});

afterAll(async () => {
  await app?.close();
  await pool.end();
});

type Method = 'GET' | 'POST' | 'PATCH' | 'DELETE';
type Token = string;

const req = (method: Method, url: string, token?: Token, payload?: unknown, headers: Record<string, string> = {}) =>
  app.inject({
    method,
    url,
    headers: { ...(token ? authHeader(token) : {}), ...headers },
    ...(payload === undefined ? {} : { payload: payload as object }),
  });

function expectError(res: LightMyRequestResponse, status: number, code: string) {
  expect(res.statusCode, res.body).toBe(status);
  const body = res.json();
  expect(Object.keys(body)).toEqual(['error']);
  expect(Object.keys(body.error).sort()).toEqual(['code', 'message']);
  expect(body.error.code).toBe(code);
  expect(typeof body.error.message).toBe('string');
}

const sorted = (...ids: string[]) => [...ids].sort();

let slugN = 0;
const uniqueSlug = () => `rf-${process.pid}-${Date.now().toString(36)}-${++slugN}`;

type Person = { id: string; email: string; name: string; token: Token };

async function person(name = 'User'): Promise<Person> {
  const u = await createUser(app, { name });
  return { id: u.user.id, email: u.user.email, name: u.user.name, token: u.token };
}

/** A fresh org with its owner. Every describe/test uses its own org, so ledger summaries are isolated. */
async function newOrg() {
  const owner = await person('Owner');
  const res = await req('POST', '/api/orgs', owner.token, { name: 'Refund tests', slug: uniqueSlug() });
  expect(res.statusCode, res.body).toBe(201);
  const orgId = res.json().org.id as string;
  const base = `/api/orgs/${orgId}`;
  async function member(role: 'staff' | 'owner', name: string): Promise<Person> {
    const p = await person(name);
    const add = await req('POST', `${base}/members`, owner.token, { email: p.email, role });
    expect(add.statusCode, add.body).toBe(201);
    return p;
  }
  return {
    orgId,
    base,
    owner,
    staff: (name = 'Staff') => member('staff', name),
    coOwner: (name = 'Co-owner') => member('owner', name),
  };
}
type Org = Awaited<ReturnType<typeof newOrg>>;

async function team(org: Org, name: string, parent: string | null = null): Promise<string> {
  const res = await req('POST', `${org.base}/teams`, org.owner.token, { name, parent_team_id: parent });
  expect(res.statusCode, res.body).toBe(201);
  return res.json().team.id as string;
}

async function join(org: Org, teamId: string, p: Person, role: 'lead' | 'member') {
  const res = await req('POST', `${org.base}/teams/${teamId}/members`, org.owner.token, { user_id: p.id, role });
  expect(res.statusCode, res.body).toBe(201);
}

async function lead(org: Org, teamId: string, name = 'Lead'): Promise<Person> {
  const p = await org.staff(name);
  await join(org, teamId, p, 'lead');
  return p;
}

type TypeSpec = { price_cents: number; quantity?: number; max_per_order?: number };
type Shop = { org: Org; eventId: string; types: string[] };

/** A published 2099 event (optionally in a team) with the given ticket types. */
async function shop(org: Org, opts: { team?: string | null; types?: TypeSpec[]; title?: string } = {}): Promise<Shop> {
  const { team: teamId = null, types = [{ price_cents: 2500 }], title = 'Refund test event' } = opts;
  const ev = await req('POST', `${org.base}/events`, org.owner.token, {
    title,
    timezone: 'UTC',
    starts_at_local: '2099-03-14T10:00',
    ends_at_local: '2099-03-14T12:00',
    team_id: teamId,
  });
  expect(ev.statusCode, ev.body).toBe(201);
  const eventId = ev.json().event.id as string;
  const ids: string[] = [];
  for (const [i, spec] of types.entries()) {
    const tt = await req('POST', `${org.base}/events/${eventId}/ticket-types`, org.owner.token, {
      name: `Type ${i}`,
      quantity: 50,
      ...spec,
    });
    expect(tt.statusCode, tt.body).toBe(201);
    ids.push(tt.json().ticket_type.id as string);
  }
  const publish = await req('POST', `${org.base}/events/${eventId}/publish`, org.owner.token);
  expect(publish.statusCode, publish.body).toBe(200);
  return { org, eventId, types: ids };
}

type Ticket = Record<string, unknown> & { id: string; ticket_type_id: string; code: string; status: string };
type Order = Record<string, unknown> & { id: string; status: string; total_cents: number };
type Bought = Shop & { buyer: Person; order: Order; tickets: Ticket[] };

/** Buys `[typeIndex, quantity]` lines and pays (free orders are created paid). Returns the paid order and its tickets. */
async function buy(s: Shop, lines: [number, number][], buyer?: Person, key: string = randomUUID()): Promise<Bought> {
  const who = buyer ?? (await person('Buyer'));
  const placed = await req(
    'POST',
    `/api/events/${s.eventId}/orders`,
    who.token,
    { items: lines.map(([i, quantity]) => ({ ticket_type_id: s.types[i], quantity })) },
    { 'idempotency-key': key },
  );
  expect(placed.statusCode, placed.body).toBe(201);
  let { order, tickets } = placed.json() as { order: Order; tickets: Ticket[] };
  if (order.status === 'pending') {
    const paid = await req('POST', `/api/orders/${order.id}/pay`, who.token, { card_number: GOOD });
    expect(paid.statusCode, paid.body).toBe(200);
    ({ order, tickets } = paid.json() as { order: Order; tickets: Ticket[] });
  }
  expect(order.status).toBe('paid');
  return { ...s, buyer: who, order, tickets };
}

const ofType = (b: Bought, i: number) => b.tickets.filter((t) => t.ticket_type_id === b.types[i]);

/** Raw refund request: any body; the key header only when `key` is a string. */
function refund(base: string, orderId: string, token: Token | undefined, payload: unknown, key: string | null) {
  const headers: Record<string, string> = token ? authHeader(token) : {};
  if (key !== null) headers['idempotency-key'] = key;
  return app.inject({ method: 'POST', url: `${base}/orders/${orderId}/refunds`, headers, payload: payload as object });
}

const refundTickets = (b: Bought, token: Token, ids: string[], key: string = randomUUID()) =>
  refund(b.org.base, b.order.id, token, { ticket_ids: ids }, key);

type RefundBody = {
  refund: { id: string; order_id: string; ticket_ids: string[]; amount_cents: number; created_at: string };
  order: Order;
};

/** Asserts a 201 with exactly `{refund, order}`; ticket_ids deduped, lowercase, sorted. */
function expectRefunded(
  res: LightMyRequestResponse,
  b: Bought,
  ids: string[],
  amount: number,
  status: 'partially_refunded' | 'refunded',
): RefundBody {
  expect(res.statusCode, res.body).toBe(201);
  const body = res.json() as RefundBody;
  expect(Object.keys(body).sort()).toEqual(['order', 'refund']);
  expect(body.refund).toEqual({
    id: expect.stringMatching(UUID),
    order_id: b.order.id,
    ticket_ids: [...new Set(ids.map((id) => id.toLowerCase()))].sort(),
    amount_cents: amount,
    created_at: expect.stringMatching(ISO_Z),
  });
  expect(body.order).toEqual({ ...b.order, status });
  return body;
}

async function remaining(s: Shop): Promise<number[]> {
  const res = await req('GET', `${s.org.base}/events/${s.eventId}`, s.org.owner.token);
  expect(res.statusCode, res.body).toBe(200);
  const types = res.json().ticket_types as { id: string; remaining: number }[];
  return s.types.map((id) => types.find((t) => t.id === id)!.remaining);
}

async function ticketStatuses(orderId: string): Promise<Record<string, string>> {
  const { rows } = await pool.query<{ id: string; status: string }>(
    'SELECT id, status FROM tickets WHERE order_id = $1',
    [orderId],
  );
  return Object.fromEntries(rows.map((r) => [r.id, r.status]));
}

async function orderLedger(orderId: string) {
  const { rows } = await pool.query(
    'SELECT type, amount_cents FROM ledger_entries WHERE order_id = $1 ORDER BY created_at, id',
    [orderId],
  );
  return rows as { type: string; amount_cents: string }[];
}

async function refundedEvents(orderId: string) {
  const { rows } = await pool.query<{ id: string; body: string }>(
    "SELECT id, body FROM webhook_events WHERE type = 'order.refunded' AND (body::jsonb #>> '{data,order,id}') = $1",
    [orderId],
  );
  return rows;
}

/** Everything a refund may change, for "nothing changed" checks. */
async function snapshot(b: Bought) {
  const [tickets, order, ledger, refunds, events, left, keys] = await Promise.all([
    ticketStatuses(b.order.id),
    pool.query('SELECT status FROM orders WHERE id = $1', [b.order.id]),
    orderLedger(b.order.id),
    pool.query('SELECT id, amount_cents FROM refunds WHERE order_id = $1 ORDER BY created_at, id', [b.order.id]),
    refundedEvents(b.order.id),
    remaining(b),
    pool.query("SELECT count(*)::int AS n FROM idempotency_keys WHERE scope = 'refund'"),
  ]);
  return {
    tickets,
    order: order.rows[0],
    ledger,
    refunds: refunds.rows,
    events: events.length,
    remaining: left,
    keys: keys.rows[0],
  };
}

async function hook(org: Org, token: Token, events: string[] = ['order.refunded']): Promise<string> {
  const res = await req('POST', `${org.base}/webhooks`, token, { url: `https://${HOOK_HOST}/refunds`, events });
  expect(res.statusCode, res.body).toBe(201);
  return res.json().webhook.id as string;
}

async function receivers(webhookEventId: string): Promise<string[]> {
  const { rows } = await pool.query<{ webhook_id: string }>(
    'SELECT webhook_id FROM webhook_deliveries WHERE event_id = $1',
    [webhookEventId],
  );
  return rows.map((r) => r.webhook_id).sort();
}

type LedgerEntry = {
  id: string;
  org_id: string;
  order_id: string;
  type: 'payment' | 'refund';
  amount_cents: number;
  created_at: string;
};
type Summary = { gross_cents: number; refunded_cents: number; net_cents: number };
type LedgerPage = { items: LedgerEntry[]; next_cursor: string | null; summary: Summary };

const getLedger = (org: Org, token: Token | undefined, query = '') => req('GET', `${org.base}/ledger${query}`, token);

/** Walks every page with `limit`, checking each page's shape. */
async function walkLedger(org: Org, token: Token, limit = 100) {
  const items: LedgerEntry[] = [];
  const summaries: Summary[] = [];
  let cursor: string | null = null;
  for (let i = 0; i < 100; i++) {
    const q: string = `?limit=${limit}${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`;
    const res = await getLedger(org, token, q);
    expect(res.statusCode, res.body).toBe(200);
    const page = res.json() as LedgerPage;
    expect(Object.keys(page).sort()).toEqual(['items', 'next_cursor', 'summary']);
    expect(page.items.length).toBeLessThanOrEqual(limit);
    items.push(...page.items);
    summaries.push(page.summary);
    cursor = page.next_cursor;
    if (!cursor) return { items, summaries, pages: i + 1 };
  }
  throw new Error('too many ledger pages');
}

const summaryOf = (gross: number, refunded: number): Summary => ({
  gross_cents: gross,
  refunded_cents: refunded,
  net_cents: gross - refunded,
});

describe('POST /api/orgs/{orgId}/orders/{orderId}/refunds', () => {
  it('partially refunds, then refunds the rest: tickets void, remaining back up, one refund entry each', async () => {
    const org = await newOrg();
    const s = await shop(org, { types: [{ price_cents: 2500, quantity: 50 }] });
    const b = await buy(s, [[0, 3]]);
    expect(await remaining(s)).toEqual([47]);
    const [t1, t2, t3] = b.tickets as [Ticket, Ticket, Ticket];

    const first = expectRefunded(
      await refundTickets(b, org.owner.token, [t1.id]),
      b,
      [t1.id],
      2500,
      'partially_refunded',
    );
    expect(await ticketStatuses(b.order.id)).toEqual({ [t1.id]: 'void', [t2.id]: 'valid', [t3.id]: 'valid' });
    expect(await remaining(s)).toEqual([48]);
    expect(await orderLedger(b.order.id)).toEqual([
      { type: 'payment', amount_cents: '7500' },
      { type: 'refund', amount_cents: '2500' },
    ]);

    const second = expectRefunded(
      await refundTickets(b, org.owner.token, [t3.id, t2.id]),
      b,
      [t2.id, t3.id],
      5000,
      'refunded',
    );
    expect(second.refund.id).not.toBe(first.refund.id);
    expect(await ticketStatuses(b.order.id)).toEqual({ [t1.id]: 'void', [t2.id]: 'void', [t3.id]: 'void' });
    expect(await remaining(s)).toEqual([50]);
    expect(await orderLedger(b.order.id)).toEqual([
      { type: 'payment', amount_cents: '7500' },
      { type: 'refund', amount_cents: '2500' },
      { type: 'refund', amount_cents: '5000' },
    ]);
    const { rows } = await pool.query('SELECT id, amount_cents FROM refunds WHERE order_id = $1 ORDER BY created_at', [
      b.order.id,
    ]);
    expect(rows).toEqual([
      { id: first.refund.id, amount_cents: '2500' },
      { id: second.refund.id, amount_cents: '5000' },
    ]);

    // The buyer sees the refunded order and void tickets.
    const detail = await req('GET', `/api/orders/${b.order.id}`, b.buyer.token);
    expect(detail.statusCode, detail.body).toBe(200);
    expect(detail.json().order).toEqual({ ...b.order, status: 'refunded' });
    expect((detail.json().tickets as Ticket[]).map((t) => t.status)).toEqual(['void', 'void', 'void']);
  });

  it('charges back the sum of the refunded tickets’ prices across ticket types', async () => {
    const org = await newOrg();
    const s = await shop(org, { types: [{ price_cents: 2500 }, { price_cents: 1300 }] });
    const b = await buy(s, [
      [0, 2],
      [1, 3],
    ]);
    expect(await remaining(s)).toEqual([48, 47]);
    const ids = [ofType(b, 0)[0]!.id, ofType(b, 1)[0]!.id];
    expectRefunded(await refundTickets(b, org.owner.token, ids), b, ids, 3800, 'partially_refunded');
    expect(await remaining(s)).toEqual([49, 48]);
    expect(await orderLedger(b.order.id)).toEqual([
      { type: 'payment', amount_cents: '8900' },
      { type: 'refund', amount_cents: '3800' },
    ]);
  });

  it('removes duplicate ticket ids (any case) and returns them lowercase and sorted', async () => {
    const org = await newOrg();
    const s = await shop(org);
    const b = await buy(s, [[0, 3]]);
    const [a, c] = b.tickets as [Ticket, Ticket];
    const res = await refundTickets(b, org.owner.token, [c.id, a.id, c.id, a.id.toUpperCase()]);
    expectRefunded(res, b, [a.id, c.id], 5000, 'partially_refunded');
    expect(await orderLedger(b.order.id)).toEqual([
      { type: 'payment', amount_cents: '7500' },
      { type: 'refund', amount_cents: '5000' },
    ]);
    // No count cap (D-075): 1,000 copies of one id are accepted and deduplicated to that one ticket.
    const [, , last] = b.tickets as [Ticket, Ticket, Ticket];
    const many = Array.from({ length: 1000 }, () => last.id);
    expectRefunded(await refundTickets(b, org.owner.token, many), b, [last.id], 2500, 'refunded');
  });

  it('refunds a free paid order with a 0-cent refund, ledger entry and webhook; summary unchanged (D-048)', async () => {
    const org = await newOrg();
    const ownerHook = await hook(org, org.owner.token);
    const s = await shop(org, { types: [{ price_cents: 0, quantity: 10 }] });
    const b = await buy(s, [[0, 2]]);
    expect(b.order.total_cents).toBe(0);
    expect(await orderLedger(b.order.id)).toEqual([]);
    const before = (await getLedger(org, org.owner.token)).json().summary as Summary;
    expect(before).toEqual(summaryOf(0, 0));

    const ids = b.tickets.map((t) => t.id);
    const body = expectRefunded(await refundTickets(b, org.owner.token, ids), b, ids, 0, 'refunded');
    expect(await remaining(s)).toEqual([10]);
    expect(await orderLedger(b.order.id)).toEqual([{ type: 'refund', amount_cents: '0' }]);

    const ledger = await getLedger(org, org.owner.token);
    expect(ledger.statusCode, ledger.body).toBe(200);
    expect(ledger.json()).toEqual({
      items: [
        {
          id: expect.stringMatching(UUID),
          org_id: org.orgId,
          order_id: b.order.id,
          type: 'refund',
          amount_cents: 0,
          created_at: expect.stringMatching(ISO_Z),
        },
      ],
      next_cursor: null,
      summary: before,
    });

    const events = await refundedEvents(b.order.id);
    expect(events).toHaveLength(1);
    expect(JSON.parse(events[0]!.body)).toEqual({
      id: events[0]!.id,
      type: 'order.refunded',
      created_at: expect.stringMatching(ISO_Z),
      data: { order: body.order, refund: body.refund },
    });
    expect(await receivers(events[0]!.id)).toEqual([ownerHook]);
  });

  it('refunds only the free tickets of a mixed order as a 0-cent refund; the order is partially refunded', async () => {
    const org = await newOrg();
    const s = await shop(org, { types: [{ price_cents: 2500 }, { price_cents: 0 }] });
    const b = await buy(s, [
      [0, 1],
      [1, 1],
    ]);
    const free = ofType(b, 1)[0]!.id;
    expectRefunded(await refundTickets(b, org.owner.token, [free]), b, [free], 0, 'partially_refunded');
    expect(await orderLedger(b.order.id)).toEqual([
      { type: 'payment', amount_cents: '2500' },
      { type: 'refund', amount_cents: '0' },
    ]);
    expect((await getLedger(org, org.owner.token)).json().summary).toEqual(summaryOf(2500, 0));
  });

  it('emits order.refunded with {order, refund} for the order’s event, without ticket codes', async () => {
    const org = await newOrg();
    const refundHook = await hook(org, org.owner.token);
    const paidOnly = await hook(org, org.owner.token, ['order.paid']);
    const s = await shop(org);
    const b = await buy(s, [[0, 2]]);
    const body = expectRefunded(
      await refundTickets(b, org.owner.token, [b.tickets[0]!.id]),
      b,
      [b.tickets[0]!.id],
      2500,
      'partially_refunded',
    );
    const events = await refundedEvents(b.order.id);
    expect(events).toHaveLength(1);
    const sent = JSON.parse(events[0]!.body);
    expect(sent).toEqual({
      id: events[0]!.id,
      type: 'order.refunded',
      created_at: expect.stringMatching(ISO_Z),
      data: { order: body.order, refund: body.refund },
    });
    expect(sent.data.order.event_id).toBe(s.eventId);
    expect(events[0]!.body).not.toContain('"code"');
    expect(await receivers(events[0]!.id)).toEqual([refundHook]);
    expect(await receivers(events[0]!.id)).not.toContain(paidOnly);
  });

  it('checks 401, then 404, then 403 before the key or the body, and changes nothing', async () => {
    const org = await newOrg();
    const other = await newOrg();
    const s = await shop(org);
    const b = await buy(s, [[0, 2]]);
    const otherOrder = await buy(await shop(other), [[0, 1]]);
    const staff = await org.staff();
    const outsider = await person('Outsider');
    const ok = { ticket_ids: [b.tickets[0]!.id] };
    const bad = { ticket_ids: 'nope', extra: 1 };
    const before = await snapshot(b);

    expectError(await refund(org.base, b.order.id, undefined, ok, randomUUID()), 401, 'unauthenticated');
    expectError(await refund(org.base, b.order.id, 'not-a-token', ok, randomUUID()), 401, 'unauthenticated');
    expectError(await refund(org.base, b.order.id, undefined, bad, null), 401, 'unauthenticated');

    // Non-member (also with a bad body and no key), the other org's owner, unknown / malformed / foreign order.
    expectError(await refund(org.base, b.order.id, outsider.token, ok, randomUUID()), 404, 'not_found');
    expectError(await refund(org.base, b.order.id, outsider.token, bad, null), 404, 'not_found');
    expectError(await refund(org.base, b.order.id, other.owner.token, ok, randomUUID()), 404, 'not_found');
    expectError(await refund(org.base, UNKNOWN_ID, org.owner.token, ok, randomUUID()), 404, 'not_found');
    expectError(await refund(org.base, 'not-a-uuid', org.owner.token, ok, randomUUID()), 404, 'not_found');
    expectError(await refund(org.base, otherOrder.order.id, org.owner.token, ok, randomUUID()), 404, 'not_found');
    expectError(await refund(org.base, otherOrder.order.id, org.owner.token, bad, null), 404, 'not_found');
    expectError(
      await refund(`/api/orgs/${UNKNOWN_ID}`, b.order.id, org.owner.token, ok, randomUUID()),
      404,
      'not_found',
    );
    expectError(await refund(other.base, b.order.id, other.owner.token, ok, randomUUID()), 404, 'not_found');

    // Staff (in no team) can see the order but may not refund: 403 before any body or key validation.
    expectError(await refund(org.base, b.order.id, staff.token, ok, randomUUID()), 403, 'forbidden');
    expectError(await refund(org.base, b.order.id, staff.token, bad, null), 403, 'forbidden');
    // The buyer is not an org member.
    expectError(await refund(org.base, b.order.id, b.buyer.token, ok, randomUUID()), 404, 'not_found');

    expect(await snapshot(b)).toEqual(before);
  });

  it('rejects a bad key or body with 400 validation_error and changes nothing', async () => {
    const org = await newOrg();
    const s = await shop(org);
    const b = await buy(s, [[0, 2]]);
    const sibling = await buy(s, [[0, 1]]); // another order of the same event
    const foreign = await buy(await shop(await newOrg()), [[0, 1]]); // a ticket of another org
    const t = b.tickets[0]!.id;
    const before = await snapshot(b);
    const cases: [unknown, string | null][] = [
      [{ ticket_ids: [t] }, null],
      [{ ticket_ids: [t] }, ''],
      [{ ticket_ids: [t] }, 'k'.repeat(256)],
      [{ ticket_ids: [t] }, 'ab\tcd'],
      [{}, randomUUID()],
      [{ ticket_ids: [] }, randomUUID()],
      [{ ticket_ids: t }, randomUUID()],
      [{ ticket_ids: null }, randomUUID()],
      [{ ticket_ids: [123] }, randomUUID()],
      [{ ticket_ids: [t], reason: 'duplicate' }, randomUUID()],
      [{ ticket_ids: ['not-a-uuid'] }, randomUUID()],
      [{ ticket_ids: [t, 'not-a-uuid'] }, randomUUID()],
      [{ ticket_ids: [UNKNOWN_ID] }, randomUUID()],
      [{ ticket_ids: [sibling.tickets[0]!.id] }, randomUUID()],
      [{ ticket_ids: [foreign.tickets[0]!.id] }, randomUUID()],
      // Mixed list: one good ticket and one of another order → nothing is refunded.
      [{ ticket_ids: [t, sibling.tickets[0]!.id] }, randomUUID()],
      // 1,001 ids are within limits (D-075); these are 400 because none is a ticket of this order.
      [{ ticket_ids: Array.from({ length: 1001 }, () => randomUUID()) }, randomUUID()],
      [[t], randomUUID()],
    ];
    for (const [payload, key] of cases) {
      expectError(await refund(org.base, b.order.id, org.owner.token, payload, key), 400, 'validation_error');
    }
    const malformed = await app.inject({
      method: 'POST',
      url: `${org.base}/orders/${b.order.id}/refunds`,
      headers: { ...authHeader(org.owner.token), 'idempotency-key': randomUUID(), 'content-type': 'application/json' },
      payload: '{"ticket_ids": [',
    });
    expectError(malformed, 400, 'validation_error');
    expect(await snapshot(b)).toEqual(before);
    expect(await ticketStatuses(sibling.order.id)).toEqual({ [sibling.tickets[0]!.id]: 'valid' });
  });

  it('does not use up a key on a failed request', async () => {
    const org = await newOrg();
    const s = await shop(org);
    const b = await buy(s, [[0, 2]]);
    const sibling = await buy(s, [[0, 1]]);
    const key = randomUUID();
    expectError(await refundTickets(b, org.owner.token, [sibling.tickets[0]!.id], key), 400, 'validation_error');
    const t = b.tickets[0]!.id;
    expectRefunded(await refundTickets(b, org.owner.token, [t], key), b, [t], 2500, 'partially_refunded');
  });

  it.each(['pending', 'cancelled', 'expired'] as const)(
    'a %s order → 409 invalid_order_state, after ticket validation (400 first), nothing changed',
    async (status) => {
      const org = await newOrg();
      const s = await shop(org);
      const b = await buy(s, [[0, 2]]);
      const sibling = await buy(s, [[0, 1]]);
      // Put the order in a state that holds tickets but can't be refunded, to test the check order directly.
      await pool.query(
        `UPDATE orders SET status = $2, expires_at = COALESCE(expires_at, clock_timestamp() + interval '1 hour')
          WHERE id = $1`,
        [b.order.id, status],
      );
      const before = await snapshot(b);
      expectError(await refundTickets(b, org.owner.token, [b.tickets[0]!.id]), 409, 'invalid_order_state');
      expectError(
        await refundTickets(b, org.owner.token, [b.tickets[0]!.id, sibling.tickets[0]!.id]),
        400,
        'validation_error',
      );
      expect(await snapshot(b)).toEqual(before);
    },
  );

  it('a fully refunded order → 409 invalid_order_state (before already_refunded); foreign ticket still 400', async () => {
    const org = await newOrg();
    const s = await shop(org);
    const b = await buy(s, [[0, 2]]);
    const sibling = await buy(s, [[0, 1]]);
    const ids = b.tickets.map((t) => t.id);
    expectRefunded(await refundTickets(b, org.owner.token, ids), b, ids, 5000, 'refunded');
    const before = await snapshot(b);
    expectError(await refundTickets(b, org.owner.token, [ids[0]!]), 409, 'invalid_order_state');
    expectError(await refundTickets(b, org.owner.token, [ids[0]!, sibling.tickets[0]!.id]), 400, 'validation_error');
    expect(await snapshot(b)).toEqual(before);
  });

  it('a ticket already refunded → 409 already_refunded; the other tickets of the request stay valid', async () => {
    const org = await newOrg();
    const s = await shop(org);
    const b = await buy(s, [[0, 3]]);
    const [t1, t2] = b.tickets as [Ticket, Ticket];
    expectRefunded(await refundTickets(b, org.owner.token, [t1.id]), b, [t1.id], 2500, 'partially_refunded');
    const before = await snapshot(b);
    expectError(await refundTickets(b, org.owner.token, [t1.id]), 409, 'already_refunded');
    expectError(await refundTickets(b, org.owner.token, [t2.id, t1.id]), 409, 'already_refunded');
    expect(await snapshot(b)).toEqual(before);
    expect((await ticketStatuses(b.order.id))[t2.id]).toBe('valid');
  });

  it('a checked-in ticket → 409 ticket_checked_in, after already_refunded; nothing refunded', async () => {
    const org = await newOrg();
    const s = await shop(org);
    const b = await buy(s, [[0, 3]]);
    const [t1, t2, t3] = b.tickets as [Ticket, Ticket, Ticket];
    const scan = await req('POST', `${org.base}/events/${s.eventId}/check-in`, org.owner.token, { code: t1.code });
    expect(scan.statusCode, scan.body).toBe(200);
    expect(scan.json().ticket.status).toBe('checked_in');

    let before = await snapshot(b);
    expectError(await refundTickets(b, org.owner.token, [t1.id]), 409, 'ticket_checked_in');
    expectError(await refundTickets(b, org.owner.token, [t2.id, t1.id]), 409, 'ticket_checked_in');
    expect(await snapshot(b)).toEqual(before);

    expectRefunded(await refundTickets(b, org.owner.token, [t2.id]), b, [t2.id], 2500, 'partially_refunded');
    before = await snapshot(b);
    expectError(await refundTickets(b, org.owner.token, [t1.id, t2.id]), 409, 'already_refunded');
    expect(await snapshot(b)).toEqual(before);

    // With one ticket checked in, refunding all the others leaves the order partially refunded.
    expectRefunded(await refundTickets(b, org.owner.token, [t3.id]), b, [t3.id], 2500, 'partially_refunded');
    expect(await ticketStatuses(b.order.id)).toEqual({ [t1.id]: 'checked_in', [t2.id]: 'void', [t3.id]: 'void' });
  });
});

describe('refund idempotency (D-031)', () => {
  it('replays the stored 201 for the same key and ticket set, in any order and with duplicates', async () => {
    const org = await newOrg();
    const s = await shop(org);
    const b = await buy(s, [[0, 3]]);
    const [t1, t2] = b.tickets as [Ticket, Ticket];
    const key = randomUUID();
    const first = await refundTickets(b, org.owner.token, [t2.id, t1.id], key);
    expectRefunded(first, b, [t1.id, t2.id], 5000, 'partially_refunded');
    const after = await snapshot(b);
    const replay = await refundTickets(b, org.owner.token, [t1.id, t2.id, t1.id], key);
    expect(replay.statusCode, replay.body).toBe(201);
    expect(replay.json()).toEqual(first.json());
    expect(await snapshot(b)).toEqual(after);
    expect(after.refunds).toHaveLength(1);
    expect(after.events).toBe(0); // no subscribers in this org
  });

  it('the same key with other tickets or on another order → 409 idempotency_conflict, nothing changed', async () => {
    const org = await newOrg();
    const s = await shop(org);
    const b = await buy(s, [[0, 3]]);
    const b2 = await buy(s, [[0, 1]]);
    const [t1, t2] = b.tickets as [Ticket, Ticket];
    const key = randomUUID();
    expectRefunded(await refundTickets(b, org.owner.token, [t1.id], key), b, [t1.id], 2500, 'partially_refunded');
    const before = [await snapshot(b), await snapshot(b2)];
    expectError(await refundTickets(b, org.owner.token, [t2.id], key), 409, 'idempotency_conflict');
    expectError(await refundTickets(b, org.owner.token, [t1.id, t2.id], key), 409, 'idempotency_conflict');
    expectError(await refundTickets(b2, org.owner.token, [b2.tickets[0]!.id], key), 409, 'idempotency_conflict');
    expect([await snapshot(b), await snapshot(b2)]).toEqual(before);
  });

  it('a replay with a malformed body or key → 400, not the stored response', async () => {
    const org = await newOrg();
    const s = await shop(org);
    const b = await buy(s, [[0, 2]]);
    const t = b.tickets[0]!.id;
    const key = randomUUID();
    expectRefunded(await refundTickets(b, org.owner.token, [t], key), b, [t], 2500, 'partially_refunded');
    const before = await snapshot(b);
    expectError(
      await refund(org.base, b.order.id, org.owner.token, { ticket_ids: [t], x: 1 }, key),
      400,
      'validation_error',
    );
    expectError(await refund(org.base, b.order.id, org.owner.token, { ticket_ids: [] }, key), 400, 'validation_error');
    expectError(
      await refund(org.base, b.order.id, org.owner.token, { ticket_ids: [t] }, null),
      400,
      'validation_error',
    );
    expect(await snapshot(b)).toEqual(before);
  });

  it('a replay after the order became refunded returns the original 201 (state is not re-checked)', async () => {
    const org = await newOrg();
    const s = await shop(org);
    const b = await buy(s, [[0, 2]]);
    const [t1, t2] = b.tickets as [Ticket, Ticket];
    const key = randomUUID();
    const first = await refundTickets(b, org.owner.token, [t1.id], key);
    expectRefunded(first, b, [t1.id], 2500, 'partially_refunded');
    expectRefunded(await refundTickets(b, org.owner.token, [t2.id]), b, [t2.id], 2500, 'refunded');
    const replay = await refundTickets(b, org.owner.token, [t1.id], key);
    expect(replay.statusCode, replay.body).toBe(201);
    expect(replay.json()).toEqual(first.json());
    expect(replay.json().order.status).toBe('partially_refunded');
    expect(await orderLedger(b.order.id)).toEqual([
      { type: 'payment', amount_cents: '5000' },
      { type: 'refund', amount_cents: '2500' },
      { type: 'refund', amount_cents: '2500' },
    ]);
  });

  it('keys are per user and per endpoint: another owner and an order create with the same key do not collide', async () => {
    const org = await newOrg();
    const coOwner = await org.coOwner();
    const s = await shop(org);
    const key = randomUUID();
    // The owner buys with `key`, then refunds with the same key.
    const own = await buy(s, [[0, 3]], org.owner, key);
    const [t1, t2] = own.tickets as [Ticket, Ticket];
    expectRefunded(await refundTickets(own, org.owner.token, [t1.id], key), own, [t1.id], 2500, 'partially_refunded');
    // Another owner with the same key and other tickets of the same order: a new refund, not a conflict.
    expectRefunded(await refundTickets(own, coOwner.token, [t2.id], key), own, [t2.id], 2500, 'partially_refunded');
    const { rows } = await pool.query('SELECT count(*)::int AS n FROM refunds WHERE order_id = $1', [own.order.id]);
    expect(rows[0]).toEqual({ n: 2 });
  });

  it('access is checked before replaying: an owner demoted to staff gets 403', async () => {
    const org = await newOrg();
    const coOwner = await org.coOwner();
    const s = await shop(org);
    const b = await buy(s, [[0, 2]]);
    const t = b.tickets[0]!.id;
    const key = randomUUID();
    expectRefunded(await refundTickets(b, coOwner.token, [t], key), b, [t], 2500, 'partially_refunded');
    const demote = await req('PATCH', `${org.base}/members/${coOwner.id}`, org.owner.token, { role: 'staff' });
    expect(demote.statusCode, demote.body).toBe(200);
    const before = await snapshot(b);
    expectError(await refundTickets(b, coOwner.token, [t], key), 403, 'forbidden');
    expect(await snapshot(b)).toEqual(before);
  });
});

/** Toronto > (Music, Sports); events with no team, in Toronto, Music and Sports. */
async function toronto(prices = { none: 2500, tor: 2500, music: 2500, sports: 2500 }) {
  const org = await newOrg();
  const tor = await team(org, 'Toronto');
  const music = await team(org, 'Music', tor);
  const sports = await team(org, 'Sports', tor);
  const ev = {
    none: await shop(org, { title: 'No team', types: [{ price_cents: prices.none }] }),
    tor: await shop(org, { team: tor, title: 'Toronto', types: [{ price_cents: prices.tor }] }),
    music: await shop(org, { team: music, title: 'Music', types: [{ price_cents: prices.music }] }),
    sports: await shop(org, { team: sports, title: 'Sports', types: [{ price_cents: prices.sports }] }),
  };
  return { org, tor, music, sports, ev };
}

describe('CR-1 refunds by team (CR-1.25, CR-1.28b)', () => {
  it('owner and leads of the event’s team or an ancestor refund; others get 403, or 404 if they can’t see it', async () => {
    const { org, tor, music, sports, ev } = await toronto();
    const musicLead = await lead(org, music, 'Music lead');
    const torLead = await lead(org, tor, 'Toronto lead');
    const sportsLead = await lead(org, sports, 'Sports lead');
    const sportsLeadInMusic = await lead(org, sports, 'Sports lead, Music member');
    await join(org, music, sportsLeadInMusic, 'member');
    const musicMember = await org.staff('Music member');
    await join(org, music, musicMember, 'member');
    const noTeam = await org.staff('No team');

    const b = await buy(ev.music, [[0, 5]]);
    const noTeamOrder = await buy(ev.none, [[0, 2]]);
    const [m1, m2, m3] = b.tickets as [Ticket, Ticket, Ticket];

    expectRefunded(await refundTickets(b, musicLead.token, [m1.id]), b, [m1.id], 2500, 'partially_refunded');
    expectRefunded(await refundTickets(b, torLead.token, [m2.id]), b, [m2.id], 2500, 'partially_refunded');

    const before = await snapshot(b);
    expectError(await refundTickets(b, sportsLead.token, [m3.id]), 404, 'not_found'); // can't see Music
    expectError(await refundTickets(b, sportsLeadInMusic.token, [m3.id]), 403, 'forbidden'); // sees, doesn't lead
    expectError(await refundTickets(b, musicMember.token, [m3.id]), 403, 'forbidden');
    expectError(await refundTickets(b, noTeam.token, [m3.id]), 403, 'forbidden');
    expect(await snapshot(b)).toEqual(before);

    // Everyone sees a no-team event, but nobody leads it.
    const noTeamBefore = await snapshot(noTeamOrder);
    for (const p of [musicLead, torLead, sportsLead]) {
      expectError(await refundTickets(noTeamOrder, p.token, [noTeamOrder.tickets[0]!.id]), 403, 'forbidden');
    }
    expect(await snapshot(noTeamOrder)).toEqual(noTeamBefore);

    expectRefunded(await refundTickets(b, org.owner.token, [m3.id]), b, [m3.id], 2500, 'partially_refunded');
    expectRefunded(
      await refundTickets(noTeamOrder, org.owner.token, [noTeamOrder.tickets[0]!.id]),
      noTeamOrder,
      [noTeamOrder.tickets[0]!.id],
      2500,
      'partially_refunded',
    );
  });

  it('a lead removed from their team gets 403, also when replaying their own refund', async () => {
    const { org, music, ev } = await toronto();
    const musicLead = await lead(org, music);
    const b = await buy(ev.music, [[0, 3]]);
    const [t1, t2] = b.tickets as [Ticket, Ticket];
    const key = randomUUID();
    expectRefunded(await refundTickets(b, musicLead.token, [t1.id], key), b, [t1.id], 2500, 'partially_refunded');
    const removed = await req('DELETE', `${org.base}/teams/${music}/members/${musicLead.id}`, org.owner.token);
    expect(removed.statusCode, removed.body).toBe(204);
    const before = await snapshot(b);
    expectError(await refundTickets(b, musicLead.token, [t1.id], key), 403, 'forbidden');
    expectError(await refundTickets(b, musicLead.token, [t2.id]), 403, 'forbidden');
    expect(await snapshot(b)).toEqual(before);
  });

  it('order.refunded reaches the owner’s webhook and leads of the order’s event only [CR-1.28b]', async () => {
    const { org, tor, music, sports, ev } = await toronto();
    const musicLead = await lead(org, music);
    const torLead = await lead(org, tor);
    const sportsLead = await lead(org, sports);
    const ownerHook = await hook(org, org.owner.token);
    const musicHook = await hook(org, musicLead.token);
    const torHook = await hook(org, torLead.token);
    await hook(org, sportsLead.token);

    const b = await buy(ev.music, [[0, 2]]);
    const body = expectRefunded(
      await refundTickets(b, org.owner.token, [b.tickets[0]!.id]),
      b,
      [b.tickets[0]!.id],
      2500,
      'partially_refunded',
    );
    const events = await refundedEvents(b.order.id);
    expect(events).toHaveLength(1);
    expect(JSON.parse(events[0]!.body).data).toEqual({ order: body.order, refund: body.refund });
    expect(await receivers(events[0]!.id)).toEqual(sorted(ownerHook, musicHook, torHook));

    // A no-team event: only the owner's webhook.
    const none = await buy(ev.none, [[0, 1]]);
    expectRefunded(
      await refundTickets(none, org.owner.token, [none.tickets[0]!.id]),
      none,
      [none.tickets[0]!.id],
      2500,
      'refunded',
    );
    const noneEvents = await refundedEvents(none.order.id);
    expect(noneEvents).toHaveLength(1);
    expect(await receivers(noneEvents[0]!.id)).toEqual([ownerHook]);
  });
});

describe('refund replays re-check access under the key lock (D-076)', () => {
  /** Waits until some backend is queued on an advisory lock (the replay's L0 key lock). */
  async function waitForKeyWaiter() {
    for (let i = 0; i < 300; i++) {
      const { rows } = await pool.query<{ n: number }>(
        "SELECT count(*)::int AS n FROM pg_locks WHERE locktype = 'advisory' AND NOT granted",
      );
      if (rows[0]!.n > 0) return;
      await sleep(10);
    }
    throw new Error('the replay never queued on its key lock');
  }

  it.each([
    ['lead role removed, event still visible → 403 forbidden', 403, 'forbidden', false],
    ['moved to a team that does not cover the event → 404 not_found', 404, 'not_found', true],
  ] as const)('a replay queued on its key while the lead loses access: %s', async (_case, status, code, moveAway) => {
    const { org, music, sports, ev } = await toronto();
    await hook(org, org.owner.token);
    const musicLead = await lead(org, music, 'Music lead');
    const b = await buy(ev.music, [[0, 3]]);
    const t1 = b.tickets[0]!;
    const key = randomUUID();
    expectRefunded(await refundTickets(b, musicLead.token, [t1.id], key), b, [t1.id], 2500, 'partially_refunded');
    const before = await snapshot(b);
    expect(before.events).toBe(1);
    const retries = transactionRetryCount();

    // Hold the replay's key lock (same key as orders/repo lockIdempotencyKey), so the replay passes the unlocked
    // route check with the caller still a lead, then queues on L0.
    const holder = await pool.connect();
    let open = true;
    try {
      await holder.query('BEGIN');
      await holder.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [`${musicLead.id}|refund|${key}`]);
      const replay = refundTickets(b, musicLead.token, [t1.id], key);
      await waitForKeyWaiter();
      if (moveAway) await join(org, sports, musicLead, 'member');
      const removed = await req('DELETE', `${org.base}/teams/${music}/members/${musicLead.id}`, org.owner.token);
      expect(removed.statusCode, removed.body).toBe(204);
      await holder.query('COMMIT');
      open = false;
      expectError(await replay, status, code);
    } finally {
      if (open) await holder.query('ROLLBACK').catch(() => {});
      holder.release();
    }
    // No new refund, ledger entry, webhook, key row, ticket or stock change.
    expect(await snapshot(b)).toEqual(before);
    expect(transactionRetryCount()).toBe(retries);
  });

  it('an authorised replay still returns the stored 201 whatever the order and tickets became', async () => {
    const { org, music, ev } = await toronto();
    const musicLead = await lead(org, music, 'Music lead');
    const b = await buy(ev.music, [[0, 2]]);
    const key = randomUUID();
    const first = await refundTickets(b, musicLead.token, [b.tickets[0]!.id], key);
    expectRefunded(first, b, [b.tickets[0]!.id], 2500, 'partially_refunded');
    expectRefunded(
      await refundTickets(b, org.owner.token, [b.tickets[1]!.id]),
      b,
      [b.tickets[1]!.id],
      2500,
      'refunded',
    );
    const replay = await refundTickets(b, musicLead.token, [b.tickets[0]!.id], key);
    expect(replay.statusCode, replay.body).toBe(201);
    expect(replay.json()).toEqual(first.json());
  });
});

describe('refunds of large orders (D-075)', () => {
  it('refunds 1,001 tickets of one order in one request: exact amount, stock released, one ledger entry, replay', async () => {
    const org = await newOrg();
    const s = await shop(org, {
      types: [
        { price_cents: 2500, quantity: 600, max_per_order: 600 },
        { price_cents: 1300, quantity: 600, max_per_order: 600 },
      ],
    });
    const b = await buy(s, [
      [0, 501],
      [1, 500],
    ]);
    expect(b.tickets).toHaveLength(1001);
    expect(await remaining(s)).toEqual([99, 100]);
    const total = 501 * 2500 + 500 * 1300; // 1,902,500
    const ids = b.tickets.map((t) => t.id);
    expect(Buffer.byteLength(JSON.stringify({ ticket_ids: ids }))).toBeLessThan(100 * 1024);

    const key = randomUUID();
    const first = await refundTickets(b, org.owner.token, ids, key);
    expectRefunded(first, b, ids, total, 'refunded');
    expect(Object.values(await ticketStatuses(b.order.id))).toEqual(Array.from({ length: 1001 }, () => 'void'));
    expect(await remaining(s)).toEqual([600, 600]);
    const { rows: counts } = await pool.query<{ sold_count: number; held_count: number }>(
      'SELECT sold_count, held_count FROM ticket_types WHERE id = ANY ($1::uuid[]) ORDER BY id',
      [s.types],
    );
    expect(counts).toEqual([
      { sold_count: 0, held_count: 0 },
      { sold_count: 0, held_count: 0 },
    ]);
    expect(await orderLedger(b.order.id)).toEqual([
      { type: 'payment', amount_cents: String(total) },
      { type: 'refund', amount_cents: String(total) },
    ]);
    const after = await snapshot(b);

    // Same key, same set in another order with duplicates → the stored 201; nothing new written.
    const replay = await refundTickets(b, org.owner.token, [...ids].reverse().concat(ids.slice(0, 10)), key);
    expect(replay.statusCode, replay.body).toBe(201);
    expect(replay.json()).toEqual(first.json());
    expect(await snapshot(b)).toEqual(after);
    const { rows: refunds } = await pool.query('SELECT count(*)::int AS n FROM refunds WHERE order_id = $1', [
      b.order.id,
    ]);
    expect(refunds[0]).toEqual({ n: 1 });
  });
});

describe('GET /api/orgs/{orgId}/ledger', () => {
  it('returns every entry of the org oldest first, with exact shape and an org-wide summary', async () => {
    const org = await newOrg();
    const s = await shop(org, { types: [{ price_cents: 2500 }, { price_cents: 1000 }] });
    const b1 = await buy(s, [[0, 2]]);
    const b2 = await buy(s, [[1, 1]]);
    expectRefunded(
      await refundTickets(b1, org.owner.token, [b1.tickets[0]!.id]),
      b1,
      [b1.tickets[0]!.id],
      2500,
      'partially_refunded',
    );
    // Another org's entries never show up.
    const other = await newOrg();
    await buy(await shop(other), [[0, 1]]);

    const res = await getLedger(org, org.owner.token);
    expect(res.statusCode, res.body).toBe(200);
    const page = res.json() as LedgerPage;
    const entry = (orderId: string, type: string, amount: number) => ({
      id: expect.stringMatching(UUID),
      org_id: org.orgId,
      order_id: orderId,
      type,
      amount_cents: amount,
      created_at: expect.stringMatching(ISO_Z),
    });
    expect(page).toEqual({
      items: [
        entry(b1.order.id, 'payment', 5000),
        entry(b2.order.id, 'payment', 1000),
        entry(b1.order.id, 'refund', 2500),
      ],
      next_cursor: null,
      summary: summaryOf(6000, 2500),
    });
    const { rows } = await pool.query<{ id: string }>(
      'SELECT id FROM ledger_entries WHERE org_id = $1 ORDER BY created_at, id',
      [org.orgId],
    );
    expect(page.items.map((i) => i.id)).toEqual(rows.map((r) => r.id));
  });

  it('paginates with limit and repeats the same whole-org summary on every page', async () => {
    const org = await newOrg();
    const s = await shop(org, { types: [{ price_cents: 1500 }] });
    const orders: Bought[] = [];
    for (let i = 0; i < 3; i++) orders.push(await buy(s, [[0, 2]]));
    for (const b of orders.slice(0, 2)) {
      expectRefunded(
        await refundTickets(b, org.owner.token, [b.tickets[0]!.id]),
        b,
        [b.tickets[0]!.id],
        1500,
        'partially_refunded',
      );
    }
    const all = await walkLedger(org, org.owner.token, 100);
    expect(all.pages).toBe(1);
    expect(all.items).toHaveLength(5);
    expect(all.summaries).toEqual([summaryOf(9000, 3000)]);

    const paged = await walkLedger(org, org.owner.token, 2);
    expect(paged.pages).toBe(3);
    expect(paged.items).toEqual(all.items);
    expect(paged.summaries).toEqual([summaryOf(9000, 3000), summaryOf(9000, 3000), summaryOf(9000, 3000)]);

    const sortedByTime = [...all.items].sort(
      (a, b) => a.created_at.localeCompare(b.created_at) || a.id.localeCompare(b.id),
    );
    expect(all.items).toEqual(sortedByTime);

    // limit above 100 is clamped; invalid limit or cursor → 400.
    const clamped = await getLedger(org, org.owner.token, '?limit=1000');
    expect(clamped.statusCode, clamped.body).toBe(200);
    expect(clamped.json().items).toEqual(all.items);
    expectError(await getLedger(org, org.owner.token, '?limit=0'), 400, 'validation_error');
    expectError(await getLedger(org, org.owner.token, '?limit=abc'), 400, 'validation_error');
    expectError(await getLedger(org, org.owner.token, '?cursor=bogus'), 400, 'validation_error');
  });

  it('an org with no entries → empty page and a zero summary', async () => {
    const org = await newOrg();
    const res = await getLedger(org, org.owner.token);
    expect(res.statusCode, res.body).toBe(200);
    expect(res.json()).toEqual({ items: [], next_cursor: null, summary: summaryOf(0, 0) });
  });

  it('401 without a token, 404 for non-members and unknown orgs, 403 for staff who lead nothing', async () => {
    const org = await newOrg();
    const t = await team(org, 'Crew');
    const noTeam = await org.staff();
    const member = await org.staff();
    await join(org, t, member, 'member');
    const outsider = await person();
    expectError(await getLedger(org, undefined), 401, 'unauthenticated');
    expectError(await getLedger(org, 'not-a-token'), 401, 'unauthenticated');
    expectError(await getLedger(org, outsider.token), 404, 'not_found');
    expectError(await req('GET', `/api/orgs/${UNKNOWN_ID}/ledger`, org.owner.token), 404, 'not_found');
    expectError(await req('GET', '/api/orgs/not-a-uuid/ledger', org.owner.token), 404, 'not_found');
    expectError(await getLedger(org, noTeam.token), 403, 'forbidden');
    expectError(await getLedger(org, member.token), 403, 'forbidden');
    // 403 comes before query validation.
    expectError(await getLedger(org, member.token, '?limit=0'), 403, 'forbidden');
  });

  it('a lead sees only entries of events they lead, with the summary over exactly those; moving an event moves them [CR-1.26]', async () => {
    const { org, tor, music, sports, ev } = await toronto({ none: 1000, tor: 2000, music: 3000, sports: 4000 });
    const musicLead = await lead(org, music);
    const sportsLead = await lead(org, sports);
    const torLead = await lead(org, tor);
    const bought = {
      none: await buy(ev.none, [[0, 1]]),
      tor: await buy(ev.tor, [[0, 1]]),
      music: await buy(ev.music, [[0, 2]]),
      sports: await buy(ev.sports, [[0, 1]]),
    };
    const m = bought.music;
    expectRefunded(
      await refundTickets(m, org.owner.token, [m.tickets[0]!.id]),
      m,
      [m.tickets[0]!.id],
      3000,
      'partially_refunded',
    );

    const orderIds = async (token: Token, limit = 1) => {
      const { items, summaries } = await walkLedger(org, token, limit);
      // Same summary on every page.
      expect(new Set(summaries.map((x) => JSON.stringify(x))).size).toBe(1);
      return { orders: items.map((i) => `${i.type}:${i.order_id}`).sort(), summary: summaries[0]! };
    };
    const entries = (...keys: (keyof typeof bought)[]) =>
      keys.flatMap((k) => [`payment:${bought[k].order.id}`, ...(k === 'music' ? [`refund:${m.order.id}`] : [])]).sort();

    expect(await orderIds(org.owner.token)).toEqual({
      orders: entries('none', 'tor', 'music', 'sports'),
      summary: summaryOf(1000 + 2000 + 6000 + 4000, 3000),
    });
    expect(await orderIds(musicLead.token)).toEqual({ orders: entries('music'), summary: summaryOf(6000, 3000) });
    expect(await orderIds(sportsLead.token)).toEqual({ orders: entries('sports'), summary: summaryOf(4000, 0) });
    expect(await orderIds(torLead.token)).toEqual({
      orders: entries('tor', 'music', 'sports'),
      summary: summaryOf(2000 + 6000 + 4000, 3000),
    });

    // Moving the Music event to Sports moves its entries with it.
    const moved = await req('PATCH', `${org.base}/events/${ev.music.eventId}`, org.owner.token, { team_id: sports });
    expect(moved.statusCode, moved.body).toBe(200);
    expect(await orderIds(musicLead.token)).toEqual({ orders: [], summary: summaryOf(0, 0) });
    expect(await orderIds(sportsLead.token)).toEqual({
      orders: entries('music', 'sports'),
      summary: summaryOf(6000 + 4000, 3000),
    });
    expect((await orderIds(torLead.token)).summary).toEqual(summaryOf(2000 + 6000 + 4000, 3000));
  });
});

describe('GET /api/orgs/{orgId}/ledger: exact totals past Number.MAX_SAFE_INTEGER (D-084)', () => {
  it('writes amounts and summary as exact JSON integers in the raw response', async () => {
    const org = await newOrg();
    const s = await shop(org, { types: [{ price_cents: 2500 }] });
    const b = await buy(s, [[0, 1]]);
    const { rows } = await pool.query<{ user_id: string; event_id: string }>(
      'SELECT user_id, event_id FROM orders WHERE id = $1',
      [b.order.id],
    );
    const { user_id: userId, event_id: eventId } = rows[0]!;
    // Two more paid orders written directly, with ledger amounts no API order could reach.
    const big = ['9007199254740991', '9007199254740993']; // MAX_SAFE_INTEGER and MAX_SAFE_INTEGER + 2
    for (const amount of big) {
      const { rows: o } = await pool.query<{ id: string }>(
        `INSERT INTO orders (user_id, event_id, org_id, total_cents, status, paid_at)
         VALUES ($1, $2, $3, $4::bigint, 'paid', clock_timestamp()) RETURNING id`,
        [userId, eventId, org.orgId, amount],
      );
      await pool.query(
        `INSERT INTO ledger_entries (org_id, order_id, type, amount_cents) VALUES ($1, $2, 'payment', $3::bigint)`,
        [org.orgId, o[0]!.id, amount],
      );
    }
    await pool.query(`INSERT INTO ledger_entries (org_id, order_id, type, amount_cents) VALUES ($1, $2, 'refund', 1)`, [
      org.orgId,
      b.order.id,
    ]);
    // 2500 + 9007199254740991 + 9007199254740993 = 18014398509484484; refunded 1; net 18014398509484483.
    // None of these is representable as a double, so the assertions are on the raw bytes.
    const res = await getLedger(org, org.owner.token);
    expect(res.statusCode, res.body).toBe(200);
    expect(res.body).toContain(
      '"summary":{"gross_cents":18014398509484484,"refunded_cents":1,"net_cents":18014398509484483}',
    );
    expect(res.body).toContain('"amount_cents":9007199254740993,');
    expect(res.body).toContain('"amount_cents":9007199254740991,');
    expect(res.body).toContain('"amount_cents":2500,');
    // Still JSON numbers, not strings.
    expect(res.body).not.toMatch(/"(gross|refunded|net|amount)_cents":"/);
  });
});

describe('refunds under concurrency', () => {
  it('20 parallel refunds of the same ticket with different keys → one 201, the rest 409 already_refunded', async () => {
    const org = await newOrg();
    const s = await shop(org);
    const b = await buy(s, [[0, 2]]);
    const t = b.tickets[0]!.id;
    const retries = transactionRetryCount();
    const results = await Promise.all(Array.from({ length: 20 }, () => refundTickets(b, org.owner.token, [t])));
    const won = results.filter((r) => r.statusCode === 201);
    expect(won).toHaveLength(1);
    expectRefunded(won[0]!, b, [t], 2500, 'partially_refunded');
    for (const r of results.filter((x) => x.statusCode !== 201)) expectError(r, 409, 'already_refunded');
    expect(await orderLedger(b.order.id)).toEqual([
      { type: 'payment', amount_cents: '5000' },
      { type: 'refund', amount_cents: '2500' },
    ]);
    expect(await remaining(s)).toEqual([49]);
    expect(transactionRetryCount()).toBe(retries);
  });

  it('20 parallel refunds with the same key → all 201 with identical bodies, one refund', async () => {
    const org = await newOrg();
    const s = await shop(org);
    const b = await buy(s, [[0, 2]]);
    const t = b.tickets[0]!.id;
    const key = randomUUID();
    const retries = transactionRetryCount();
    const results = await Promise.all(Array.from({ length: 20 }, () => refundTickets(b, org.owner.token, [t], key)));
    const first = expectRefunded(results[0]!, b, [t], 2500, 'partially_refunded');
    for (const r of results) {
      expect(r.statusCode, r.body).toBe(201);
      expect(r.json()).toEqual(first);
    }
    const snap = await snapshot(b);
    expect(snap.refunds).toEqual([{ id: first.refund.id, amount_cents: '2500' }]);
    expect(snap.ledger).toEqual([
      { type: 'payment', amount_cents: '5000' },
      { type: 'refund', amount_cents: '2500' },
    ]);
    expect(snap.remaining).toEqual([49]);
    expect(transactionRetryCount()).toBe(retries);
  });

  it('20 parallel refunds of distinct tickets of one order all succeed; exactly one leaves it refunded', async () => {
    const org = await newOrg();
    const s = await shop(org, { types: [{ price_cents: 700, quantity: 50, max_per_order: 20 }] });
    const b = await buy(s, [[0, 20]]);
    const retries = transactionRetryCount();
    const results = await Promise.all(b.tickets.map((t) => refundTickets(b, org.owner.token, [t.id])));
    for (const r of results) expect(r.statusCode, r.body).toBe(201);
    const statuses = results.map((r) => r.json().order.status as string);
    expect(statuses.filter((x) => x === 'refunded')).toHaveLength(1);
    expect(statuses.filter((x) => x === 'partially_refunded')).toHaveLength(19);
    const ledger = await orderLedger(b.order.id);
    expect(ledger).toHaveLength(21);
    expect(ledger.filter((l) => l.type === 'refund').every((l) => l.amount_cents === '700')).toBe(true);
    expect(Object.values(await ticketStatuses(b.order.id)).every((x) => x === 'void')).toBe(true);
    expect(await remaining(s)).toEqual([50]);
    const { rows } = await pool.query('SELECT status FROM orders WHERE id = $1', [b.order.id]);
    expect(rows[0]).toEqual({ status: 'refunded' });
    expect(transactionRetryCount()).toBe(retries);
  });

  it('a parallel buy + pay + refund storm keeps the ledger exact with zero deadlock retries', async () => {
    const org = await newOrg();
    const s = await shop(org, { types: [{ price_cents: 1500, quantity: 100 }] });
    const buyers = await Promise.all(Array.from({ length: 20 }, (_, i) => person(`Storm buyer ${i}`)));
    const retries = transactionRetryCount();
    const outcomes = await Promise.all(
      buyers.map(async (buyer, i) => {
        const b = await buy(s, [[0, 2]], buyer);
        const ids = i % 2 === 0 ? [b.tickets[0]!.id] : b.tickets.map((t) => t.id);
        const res = await refundTickets(b, org.owner.token, ids);
        expectRefunded(res, b, ids, 1500 * ids.length, ids.length === 2 ? 'refunded' : 'partially_refunded');
        return { paid: b.order.total_cents, refunded: 1500 * ids.length };
      }),
    );
    expect(transactionRetryCount()).toBe(retries);
    const gross = outcomes.reduce((n, o) => n + o.paid, 0);
    const refunded = outcomes.reduce((n, o) => n + o.refunded, 0);
    expect(gross).toBe(60000);
    expect(refunded).toBe(45000);
    const { items, summaries } = await walkLedger(org, org.owner.token, 7);
    expect(items).toHaveLength(40);
    for (const summary of summaries) expect(summary).toEqual(summaryOf(gross, refunded));
    expect(items.filter((i) => i.type === 'payment').reduce((n, i) => n + i.amount_cents, 0)).toBe(gross);
    expect(items.filter((i) => i.type === 'refund').reduce((n, i) => n + i.amount_cents, 0)).toBe(refunded);
    // 40 sold, 30 voided by refund → 90 left.
    expect(await remaining(s)).toEqual([90]);
    const { rows } = await pool.query(
      `SELECT count(*)::int AS n FROM refund_tickets rt JOIN tickets t ON t.id = rt.ticket_id
        WHERE t.event_id = $1 AND t.status = 'void'`,
      [s.eventId],
    );
    expect(rows[0]).toEqual({ n: 30 });
  });
});
