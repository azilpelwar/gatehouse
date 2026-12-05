// Slice 9 `event-cancel`. Contract: docs/API.md "POST /api/orgs/{orgId}/events/{eventId}/cancel", D-037, D-047,
// D-048, D-066 ([CR-1.24], [CR-1.28b]).
// Not covered here: complimentary tickets (order_id null). They are created only by CSV import (slice 11), which isn't
// built yet; extend "voids every non-void ticket" with a comp when it is.
import { randomUUID } from 'node:crypto';
import type { FastifyInstance, LightMyRequestResponse } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { pool } from '../src/db/pool.js';
import { authHeader, createTestApp } from './helpers/app.js';
import { createUser } from './helpers/auth.js';
import { resetDb } from './helpers/db.js';

const GOOD = '4242424242424242';
const DECLINED = '4000000000000002';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const UTC = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3,6}Z$/;
const HOOK_HOST = 'hooks.example.test';
const ALL_TYPES = ['order.paid', 'order.refunded', 'ticket.checked_in', 'waitlist.promoted', 'event.cancelled'];

type User = Awaited<ReturnType<typeof createUser>>;
type Method = 'GET' | 'POST' | 'PATCH' | 'DELETE';
type Order = { id: string; status: string; event_id: string; total_cents: number; [k: string]: unknown };
type Ticket = { id: string; code: string; status: string; price_cents?: number; [k: string]: unknown };
type LedgerEntry = {
  id: string;
  org_id: string;
  order_id: string;
  type: string;
  amount_cents: number;
  created_at: string;
};
type Ledger = {
  items: LedgerEntry[];
  next_cursor: string | null;
  summary: { gross_cents: number; refunded_cents: number; net_cents: number };
};
type HookBody = { id: string; type: string; created_at: string; data: Record<string, unknown> };

let app: FastifyInstance;
let owner: User;

beforeAll(async () => {
  await resetDb();
  app = await createTestApp({
    config: { orderSweeperEnabled: false, webhookWorkerEnabled: false, webhookAllowedHosts: [HOOK_HOST] },
  });
  owner = await createUser(app, { name: 'Cancel Owner' });
});

afterAll(async () => {
  await app?.close();
  await pool.end();
});

const request = (method: Method, url: string, token?: string, payload?: object) =>
  app.inject({ method, url, headers: token ? authHeader(token) : {}, payload });

function expectError(res: LightMyRequestResponse, status: number, code: string) {
  expect(res.statusCode, res.body).toBe(status);
  expect(res.json()).toEqual({ error: { code, message: expect.any(String) } });
}

async function create(url: string, token: string, payload: object, key: string): Promise<string> {
  const res = await request('POST', url, token, payload);
  expect(res.statusCode, res.body).toBe(201);
  return res.json()[key].id as string;
}

/** A fresh org owned by `by`, with one org-wide webhook subscribed to every type (worker disabled: rows stay queued). */
async function newOrg(by: User = owner) {
  const org = await create(
    '/api/orgs',
    by.token,
    { name: 'Cancel tests', slug: `cancel-${randomUUID().slice(0, 8)}` },
    'org',
  );
  const hook = await create(
    `/api/orgs/${org}/webhooks`,
    by.token,
    { url: `https://${HOOK_HOST}/cancel`, events: ALL_TYPES },
    'webhook',
  );
  return { org, hook };
}

async function addStaff(org: string) {
  const staff = await createUser(app);
  const res = await request('POST', `/api/orgs/${org}/members`, owner.token, {
    email: staff.user.email,
    role: 'staff',
  });
  expect(res.statusCode, res.body).toBe(201);
  return staff;
}

async function joinTeam(org: string, team: string, user: User, role: 'lead' | 'member') {
  const res = await request('POST', `/api/orgs/${org}/teams/${team}/members`, owner.token, {
    user_id: user.user.id,
    role,
  });
  expect(res.statusCode, res.body).toBe(201);
}

type TypeSpec = { price_cents: number; quantity: number };

async function newEvent(
  org: string,
  {
    team,
    publish = true,
    types = [{ price_cents: 2500, quantity: 50 }],
  }: { team?: string; publish?: boolean; types?: TypeSpec[] } = {},
) {
  const event = await create(
    `/api/orgs/${org}/events`,
    owner.token,
    {
      title: 'Cancel test event',
      timezone: 'UTC',
      starts_at_local: '2099-06-01T19:00',
      ends_at_local: '2099-06-01T22:00',
      ...(team ? { team_id: team } : {}),
    },
    'event',
  );
  const tts: string[] = [];
  for (const [i, t] of types.entries()) {
    tts.push(
      await create(
        `/api/orgs/${org}/events/${event}/ticket-types`,
        owner.token,
        { name: `Type ${i}`, ...t },
        'ticket_type',
      ),
    );
  }
  if (publish) {
    const res = await request('POST', `/api/orgs/${org}/events/${event}/publish`, owner.token);
    expect(res.statusCode, res.body).toBe(200);
  }
  return { event, tts };
}

async function placeOrder(event: string, token: string, items: [string, number][]) {
  const res = await app.inject({
    method: 'POST',
    url: `/api/events/${event}/orders`,
    headers: { ...authHeader(token), 'idempotency-key': randomUUID() },
    payload: { items: items.map(([ticket_type_id, quantity]) => ({ ticket_type_id, quantity })) },
  });
  expect(res.statusCode, res.body).toBe(201);
  return res.json() as { order: Order; tickets: Ticket[] };
}

/** Places an order and pays it (free orders are already paid on creation). */
async function buy(event: string, token: string, items: [string, number][]) {
  const placed = await placeOrder(event, token, items);
  if (placed.order.status === 'paid') return placed;
  const res = await request('POST', `/api/orders/${placed.order.id}/pay`, token, { card_number: GOOD });
  expect(res.statusCode, res.body).toBe(200);
  return res.json() as { order: Order; tickets: Ticket[] };
}

const cancel = (org: string, event: string, token?: string, payload?: object) =>
  request('POST', `/api/orgs/${org}/events/${event}/cancel`, token, payload);

async function cancelOk(org: string, event: string) {
  const res = await cancel(org, event, owner.token);
  expect(res.statusCode, res.body).toBe(200);
  return res.json().event as { id: string; status: string; [k: string]: unknown };
}

async function orderDetail(id: string, token: string) {
  const res = await request('GET', `/api/orders/${id}`, token);
  expect(res.statusCode, res.body).toBe(200);
  return res.json() as { order: Order; tickets: Ticket[] };
}

async function orgEvent(org: string, event: string) {
  const res = await request('GET', `/api/orgs/${org}/events/${event}`, owner.token);
  expect(res.statusCode, res.body).toBe(200);
  return res.json() as {
    event: { id: string; status: string; [k: string]: unknown };
    ticket_types: { id: string; quantity: number; remaining: number }[];
  };
}

async function ledger(org: string): Promise<Ledger> {
  const res = await request('GET', `/api/orgs/${org}/ledger?limit=100`, owner.token);
  expect(res.statusCode, res.body).toBe(200);
  const body = res.json() as Ledger;
  expect(body.next_cursor).toBeNull();
  return body;
}

const entriesFor = (l: Ledger, orderId: string) => l.items.filter((e) => e.order_id === orderId);

function expectInvariants(l: Ledger) {
  const sum = (type: string) => l.items.filter((e) => e.type === type).reduce((n, e) => n + e.amount_cents, 0);
  expect(l.summary).toEqual({
    gross_cents: sum('payment'),
    refunded_cents: sum('refund'),
    net_cents: sum('payment') - sum('refund'),
  });
  expect(l.summary.net_cents).toBe(l.summary.gross_cents - l.summary.refunded_cents);
}

async function refundRows(orderId: string) {
  const { rows } = await pool.query<{ amount_cents: string }>(
    'SELECT amount_cents FROM refunds WHERE order_id = $1 ORDER BY created_at, id',
    [orderId],
  );
  return rows.map((r) => Number(r.amount_cents));
}

/** Outbox rows of one type whose `data.<path>` equals `id`, oldest first. */
async function hookEvents(org: string, type: string, path: string[], id: string): Promise<HookBody[]> {
  const { rows } = await pool.query<{ body: string }>(
    `SELECT body FROM webhook_events WHERE org_id = $1 AND type = $2 AND (body::jsonb #>> $3::text[]) = $4
      ORDER BY created_at, id`,
    [org, type, ['data', ...path], id],
  );
  return rows.map((r) => JSON.parse(r.body) as HookBody);
}

async function deliveredTo(type: string, path: string[], id: string): Promise<string[]> {
  const { rows } = await pool.query<{ webhook_id: string }>(
    `SELECT d.webhook_id FROM webhook_deliveries d JOIN webhook_events e ON e.id = d.event_id
      WHERE e.type = $1 AND (e.body::jsonb #>> $2::text[]) = $3 ORDER BY d.webhook_id`,
    [type, ['data', ...path], id],
  );
  return rows.map((r) => r.webhook_id);
}

function expectRefundedHook(body: HookBody, order: Order, ticketIds: string[], amount: number) {
  expect(body).toEqual({
    id: expect.stringMatching(UUID),
    type: 'order.refunded',
    created_at: expect.stringMatching(UTC),
    data: {
      order,
      refund: {
        id: expect.stringMatching(UUID),
        order_id: order.id,
        ticket_ids: expect.any(Array),
        amount_cents: amount,
        created_at: expect.stringMatching(UTC),
      },
    },
  });
  const refund = body.data.refund as { ticket_ids: string[] };
  expect([...refund.ticket_ids].sort()).toEqual([...ticketIds].sort());
  expect(JSON.stringify(body)).not.toContain('"code"');
}

describe('POST /api/orgs/{orgId}/events/{eventId}/cancel — response and access', () => {
  let org: string;
  let hook: string;

  beforeAll(async () => {
    ({ org, hook } = await newOrg());
  });

  it('owner cancels a published event: 200 {event} with status "cancelled", nothing else changed but updated_at', async () => {
    const { event } = await newEvent(org);
    const before = await orgEvent(org, event);
    const res = await cancel(org, event, owner.token);
    expect(res.statusCode, res.body).toBe(200);
    expect(res.json()).toEqual({
      event: { ...before.event, status: 'cancelled', updated_at: expect.stringMatching(UTC) },
    });
    expect((await orgEvent(org, event)).event).toEqual(res.json().event);

    const fired = await hookEvents(org, 'event.cancelled', ['event', 'id'], event);
    expect(fired).toEqual([
      {
        id: expect.stringMatching(UUID),
        type: 'event.cancelled',
        created_at: expect.stringMatching(UTC),
        data: { event: res.json().event },
      },
    ]);
    expect(await deliveredTo('event.cancelled', ['event', 'id'], event)).toEqual([hook]);
  });

  it('cancels a draft event', async () => {
    const { event } = await newEvent(org, { publish: false });
    expect((await orgEvent(org, event)).event.status).toBe('draft');
    const cancelled = await cancelOk(org, event);
    expect(cancelled).toMatchObject({ id: event, status: 'cancelled' });
    expect(await hookEvents(org, 'event.cancelled', ['event', 'id'], event)).toHaveLength(1);
  });

  it('cancels an event that has already started and refunds its paid order', async () => {
    const { event, tts } = await newEvent(org);
    const buyer = await createUser(app);
    const paid = await buy(event, buyer.token, [[tts[0]!, 1]]);
    const moved = await request('PATCH', `/api/orgs/${org}/events/${event}`, owner.token, {
      starts_at_local: '2020-01-01T10:00',
      ends_at_local: '2020-01-01T12:00',
    });
    expect(moved.statusCode, moved.body).toBe(200);
    expect((await cancelOk(org, event)).status).toBe('cancelled');
    const detail = await orderDetail(paid.order.id, buyer.token);
    expect(detail.order).toEqual({ ...paid.order, status: 'refunded' });
    expect(detail.tickets.map((t) => t.status)).toEqual(['void']);
  });

  it('ignores a request body', async () => {
    const { event } = await newEvent(org);
    const before = await orgEvent(org, event);
    const res = await cancel(org, event, owner.token, { status: 'published', title: 'Changed', foo: 1 });
    expect(res.statusCode, res.body).toBe(200);
    expect(res.json().event).toMatchObject({ status: 'cancelled', title: before.event.title });
  });

  it('returns 401 without a token or with a bad token, before any 404', async () => {
    const { event } = await newEvent(org);
    expectError(await cancel(org, event), 401, 'unauthenticated');
    expectError(await cancel(org, event, 'not-a-jwt'), 401, 'unauthenticated');
    expectError(await cancel(org, randomUUID()), 401, 'unauthenticated');
    expectError(await cancel(randomUUID(), 'not-a-uuid'), 401, 'unauthenticated');
    expect((await orgEvent(org, event)).event.status).toBe('published');
  });

  it('returns 404 for a non-member, an unknown or malformed event id, and another org’s event', async () => {
    const { event } = await newEvent(org);
    const stranger = await createUser(app);
    expectError(await cancel(org, event, stranger.token), 404, 'not_found');
    expectError(await cancel(org, randomUUID(), owner.token), 404, 'not_found');
    expectError(await cancel(org, 'not-a-uuid', owner.token), 404, 'not_found');

    const otherOwner = await createUser(app);
    const other = await newOrg(otherOwner);
    const otherEvent = await create(
      `/api/orgs/${other.org}/events`,
      otherOwner.token,
      { title: 'Elsewhere', timezone: 'UTC', starts_at_local: '2099-06-01T19:00', ends_at_local: '2099-06-01T22:00' },
      'event',
    );
    expectError(await cancel(org, otherEvent, owner.token), 404, 'not_found');
    expectError(await cancel(other.org, otherEvent, owner.token), 404, 'not_found');
    expectError(await cancel(other.org, event, otherOwner.token), 404, 'not_found');

    expect((await orgEvent(org, event)).event.status).toBe('published');
    const mine = await request('GET', `/api/orgs/${other.org}/events/${otherEvent}`, otherOwner.token);
    expect(mine.json().event.status).toBe('draft');
    expect(await hookEvents(org, 'event.cancelled', ['event', 'id'], event)).toEqual([]);
  });

  it('returns 403 forbidden for staff in no team, and changes nothing', async () => {
    const { event, tts } = await newEvent(org);
    const buyer = await createUser(app);
    const paid = await buy(event, buyer.token, [[tts[0]!, 1]]);
    const staff = await addStaff(org);
    expectError(await cancel(org, event, staff.token), 403, 'forbidden');
    expect((await orgEvent(org, event)).event.status).toBe('published');
    expect((await orderDetail(paid.order.id, buyer.token)).order.status).toBe('paid');
    expect(await refundRows(paid.order.id)).toEqual([]);
  });

  it('[CR-1.24] staff in a team that does not cover the event → 404; staff who can see it → 403', async () => {
    const music = await create(`/api/orgs/${org}/teams`, owner.token, { name: 'Cancel Music' }, 'team');
    const sports = await create(`/api/orgs/${org}/teams`, owner.token, { name: 'Cancel Sports' }, 'team');
    const musicLead = await addStaff(org);
    const musicMember = await addStaff(org);
    const sportsMember = await addStaff(org);
    await joinTeam(org, music, musicLead, 'lead');
    await joinTeam(org, music, musicMember, 'member');
    await joinTeam(org, sports, sportsMember, 'member');

    const { event } = await newEvent(org, { team: music });
    expectError(await cancel(org, event, sportsMember.token), 404, 'not_found');
    expectError(await cancel(org, event, musicLead.token), 403, 'forbidden');
    expectError(await cancel(org, event, musicMember.token), 403, 'forbidden');

    const { event: noTeam } = await newEvent(org);
    expectError(await cancel(org, noTeam, sportsMember.token), 403, 'forbidden');

    expect((await orgEvent(org, event)).event.status).toBe('published');
    expect((await orgEvent(org, noTeam)).event.status).toBe('published');

    // 404 still wins on an event that is already cancelled, and 403 before 409.
    await cancelOk(org, event);
    expectError(await cancel(org, event, sportsMember.token), 404, 'not_found');
    expectError(await cancel(org, event, musicLead.token), 403, 'forbidden');
  });

  it('returns 409 event_cancelled on a second cancel, after 401, 404 and 403, and emits nothing new', async () => {
    const { event, tts } = await newEvent(org);
    const buyer = await createUser(app);
    const paid = await buy(event, buyer.token, [[tts[0]!, 2]]);
    await cancelOk(org, event);
    const staff = await addStaff(org);
    const stranger = await createUser(app);
    expectError(await cancel(org, event), 401, 'unauthenticated');
    expectError(await cancel(org, event, stranger.token), 404, 'not_found');
    expectError(await cancel(org, event, staff.token), 403, 'forbidden');
    expectError(await cancel(org, event, owner.token), 409, 'event_cancelled');

    expect(await refundRows(paid.order.id)).toEqual([5000]);
    expect(await hookEvents(org, 'event.cancelled', ['event', 'id'], event)).toHaveLength(1);
    expect(await hookEvents(org, 'order.refunded', ['order', 'id'], paid.order.id)).toHaveLength(1);
  });

  it('20 concurrent cancels: exactly one 200, the rest 409 event_cancelled, one refund per paid order', async () => {
    const { event, tts } = await newEvent(org);
    const buyer = await createUser(app);
    const paid = await buy(event, buyer.token, [[tts[0]!, 3]]);
    const results = await Promise.all(Array.from({ length: 20 }, () => cancel(org, event, owner.token)));
    expect(results.filter((r) => r.statusCode === 200)).toHaveLength(1);
    for (const r of results.filter((x) => x.statusCode !== 200)) expectError(r, 409, 'event_cancelled');

    expect(await refundRows(paid.order.id)).toEqual([7500]);
    expect(entriesFor(await ledger(org), paid.order.id).map((e) => [e.type, e.amount_cents])).toEqual([
      ['payment', 7500],
      ['refund', 7500],
    ]);
    expect(await hookEvents(org, 'event.cancelled', ['event', 'id'], event)).toHaveLength(1);
    expect(await hookEvents(org, 'order.refunded', ['order', 'id'], paid.order.id)).toHaveLength(1);
  });
});

describe('POST /api/orgs/{orgId}/events/{eventId}/cancel — orders, tickets, ledger and webhooks', () => {
  let org: string;

  beforeAll(async () => {
    ({ org } = await newOrg());
  });

  it('voids every non-void ticket incl. checked-in ones and refunds each paid order once (ledger + order.refunded)', async () => {
    const { event, tts } = await newEvent(org, {
      types: [
        { price_cents: 2500, quantity: 50 },
        { price_cents: 1300, quantity: 20 },
      ],
    });
    const [a, b] = [tts[0]!, tts[1]!];
    const alice = await createUser(app);
    const bob = await createUser(app);
    const first = await buy(event, alice.token, [
      [a, 2],
      [b, 1],
    ]);
    const second = await buy(event, bob.token, [[a, 1]]);
    expect(first.order.total_cents).toBe(6300);

    const scan = await request('POST', `/api/orgs/${org}/events/${event}/check-in`, owner.token, {
      code: first.tickets[0]!.code,
    });
    expect(scan.statusCode, scan.body).toBe(200);
    expect(scan.json().ticket.status).toBe('checked_in');

    const before = await ledger(org);
    const cancelled = await cancelOk(org, event);

    for (const [placed, buyer, amount] of [
      [first, alice, 6300],
      [second, bob, 2500],
    ] as const) {
      const detail = await orderDetail(placed.order.id, buyer.token);
      expect(detail.order).toEqual({ ...placed.order, status: 'refunded' });
      expect(detail.tickets.map((t) => t.id).sort()).toEqual(placed.tickets.map((t) => t.id).sort());
      expect(detail.tickets.every((t) => t.status === 'void')).toBe(true);

      expect(await refundRows(placed.order.id)).toEqual([amount]);
      const refunds = entriesFor(await ledger(org), placed.order.id).filter((e) => e.type === 'refund');
      expect(refunds).toEqual([
        {
          id: expect.stringMatching(UUID),
          org_id: org,
          order_id: placed.order.id,
          type: 'refund',
          amount_cents: amount,
          created_at: expect.stringMatching(UTC),
        },
      ]);

      const hooks = await hookEvents(org, 'order.refunded', ['order', 'id'], placed.order.id);
      expect(hooks).toHaveLength(1);
      expectRefundedHook(
        hooks[0]!,
        detail.order,
        placed.tickets.map((t) => t.id),
        amount,
      );
    }

    const after = await ledger(org);
    expect(after.summary).toEqual({
      gross_cents: before.summary.gross_cents,
      refunded_cents: before.summary.refunded_cents + 8800,
      net_cents: before.summary.net_cents - 8800,
    });
    expectInvariants(after);

    const types = (await orgEvent(org, event)).ticket_types;
    expect(types.map((t) => t.remaining)).toEqual(types.map((t) => t.quantity));

    const fired = await hookEvents(org, 'event.cancelled', ['event', 'id'], event);
    expect(fired).toHaveLength(1);
    expect(fired[0]!.data).toEqual({ event: cancelled });
  });

  it('refunds only the remaining tickets of a partially_refunded order', async () => {
    const { event, tts } = await newEvent(org);
    const buyer = await createUser(app);
    const paid = await buy(event, buyer.token, [[tts[0]!, 3]]);
    const [refundedFirst, ...rest] = paid.tickets;
    const partial = await app.inject({
      method: 'POST',
      url: `/api/orgs/${org}/orders/${paid.order.id}/refunds`,
      headers: { ...authHeader(owner.token), 'idempotency-key': randomUUID() },
      payload: { ticket_ids: [refundedFirst!.id] },
    });
    expect(partial.statusCode, partial.body).toBe(201);
    expect(partial.json().order.status).toBe('partially_refunded');

    await cancelOk(org, event);

    const detail = await orderDetail(paid.order.id, buyer.token);
    expect(detail.order).toEqual({ ...paid.order, status: 'refunded' });
    expect(detail.tickets.every((t) => t.status === 'void')).toBe(true);
    expect(await refundRows(paid.order.id)).toEqual([2500, 5000]);
    expect(
      entriesFor(await ledger(org), paid.order.id)
        .filter((e) => e.type === 'refund')
        .map((e) => e.amount_cents)
        .sort((x, y) => x - y),
    ).toEqual([2500, 5000]);

    const hooks = await hookEvents(org, 'order.refunded', ['order', 'id'], paid.order.id);
    expect(hooks).toHaveLength(2);
    const fromCancel = hooks.find((h) => (h.data.refund as { amount_cents: number }).amount_cents === 5000);
    expect(fromCancel).toBeDefined();
    expectRefundedHook(
      fromCancel!,
      detail.order,
      rest.map((t) => t.id),
      5000,
    );
    expectInvariants(await ledger(org));
  });

  it('free paid order (D-037, D-048) → refunded with a 0-cent refund, a 0-cent ledger entry and order.refunded; summary unchanged', async () => {
    const { event, tts } = await newEvent(org, { types: [{ price_cents: 0, quantity: 10 }] });
    const buyer = await createUser(app);
    const free = await placeOrder(event, buyer.token, [[tts[0]!, 2]]);
    expect(free.order).toMatchObject({ status: 'paid', total_cents: 0 });
    const before = await ledger(org);

    await cancelOk(org, event);

    const detail = await orderDetail(free.order.id, buyer.token);
    expect(detail.order).toEqual({ ...free.order, status: 'refunded' });
    expect(detail.tickets.map((t) => t.status)).toEqual(['void', 'void']);
    expect(await refundRows(free.order.id)).toEqual([0]);

    const after = await ledger(org);
    expect(entriesFor(after, free.order.id)).toEqual([
      {
        id: expect.stringMatching(UUID),
        org_id: org,
        order_id: free.order.id,
        type: 'refund',
        amount_cents: 0,
        created_at: expect.stringMatching(UTC),
      },
    ]);
    expect(after.summary).toEqual(before.summary);
    expectInvariants(after);

    const hooks = await hookEvents(org, 'order.refunded', ['order', 'id'], free.order.id);
    expect(hooks).toHaveLength(1);
    expectRefundedHook(
      hooks[0]!,
      detail.order,
      free.tickets.map((t) => t.id),
      0,
    );
  });

  it('pending orders, incl. one after a declined card (402) → cancelled, hold released, no refund, ledger entry or order.refunded', async () => {
    const { event, tts } = await newEvent(org, { types: [{ price_cents: 2500, quantity: 5 }] });
    const buyer = await createUser(app);
    const declinedBuyer = await createUser(app);
    const pending = await placeOrder(event, buyer.token, [[tts[0]!, 2]]);
    const declined = await placeOrder(event, declinedBuyer.token, [[tts[0]!, 1]]);
    expectError(
      await request('POST', `/api/orders/${declined.order.id}/pay`, declinedBuyer.token, { card_number: DECLINED }),
      402,
      'payment_declined',
    );
    expect((await orgEvent(org, event)).ticket_types[0]!.remaining).toBe(2);
    const before = await ledger(org);

    await cancelOk(org, event);

    for (const [placed, token] of [
      [pending, buyer.token],
      [declined, declinedBuyer.token],
    ] as const) {
      expect(await orderDetail(placed.order.id, token)).toEqual({
        order: { ...placed.order, status: 'cancelled' },
        tickets: [],
      });
      expect(await refundRows(placed.order.id)).toEqual([]);
      expect(await hookEvents(org, 'order.refunded', ['order', 'id'], placed.order.id)).toEqual([]);
      expectError(
        await request('POST', `/api/orders/${placed.order.id}/pay`, token, { card_number: GOOD }),
        409,
        'invalid_order_state',
      );
    }

    const after = await ledger(org);
    expect(entriesFor(after, pending.order.id)).toEqual([]);
    expect(entriesFor(after, declined.order.id)).toEqual([]);
    expect(after.summary).toEqual(before.summary);

    expect((await orgEvent(org, event)).ticket_types[0]!.remaining).toBe(5);
    const { rows } = await pool.query<{ held_count: number; sold_count: number }>(
      'SELECT held_count, sold_count FROM ticket_types WHERE id = $1',
      [tts[0]!],
    );
    expect(rows).toEqual([{ held_count: 0, sold_count: 0 }]);
  });

  it('mixed event (paid, free, mixed-price, pending, checked-in, partially refunded) → refunded_cents rises by exactly the paid non-void ticket prices', async () => {
    const { event, tts } = await newEvent(org, {
      types: [
        { price_cents: 2500, quantity: 50 },
        { price_cents: 0, quantity: 50 },
      ],
    });
    const [paidType, freeType] = [tts[0]!, tts[1]!];
    const buyer = await createUser(app);
    const plain = await buy(event, buyer.token, [[paidType, 2]]); // 5000
    const mixed = await buy(event, buyer.token, [
      [paidType, 1],
      [freeType, 1],
    ]); // 2500
    const free = await placeOrder(event, buyer.token, [[freeType, 2]]); // 0
    const pending = await placeOrder(event, buyer.token, [[paidType, 1]]); // never paid
    const scanned = await buy(event, buyer.token, [[paidType, 1]]); // 2500, checked in
    const scan = await request('POST', `/api/orgs/${org}/events/${event}/check-in`, owner.token, {
      code: scanned.tickets[0]!.code,
    });
    expect(scan.statusCode, scan.body).toBe(200);
    const partial = await buy(event, buyer.token, [[paidType, 2]]); // 5000, one ticket refunded before
    const refund = await app.inject({
      method: 'POST',
      url: `/api/orgs/${org}/orders/${partial.order.id}/refunds`,
      headers: { ...authHeader(owner.token), 'idempotency-key': randomUUID() },
      payload: { ticket_ids: [partial.tickets[0]!.id] },
    });
    expect(refund.statusCode, refund.body).toBe(201);

    const before = await ledger(org);
    expectInvariants(before);
    await cancelOk(org, event);
    const after = await ledger(org);

    const expected = 5000 + 2500 + 0 + 2500 + 2500;
    expect(after.summary).toEqual({
      gross_cents: before.summary.gross_cents,
      refunded_cents: before.summary.refunded_cents + expected,
      net_cents: before.summary.net_cents - expected,
    });
    expectInvariants(after);

    const statuses = await Promise.all(
      [plain, mixed, free, pending, scanned, partial].map(
        async (o) => (await orderDetail(o.order.id, buyer.token)).order.status,
      ),
    );
    expect(statuses).toEqual(['refunded', 'refunded', 'refunded', 'cancelled', 'refunded', 'refunded']);
    for (const o of [plain, mixed, free, scanned, partial]) {
      expect(await hookEvents(org, 'order.refunded', ['order', 'id'], o.order.id)).toHaveLength(o === partial ? 2 : 1);
    }
    expect(await hookEvents(org, 'order.refunded', ['order', 'id'], pending.order.id)).toEqual([]);

    const { rows } = await pool.query<{ status: string; n: string }>(
      'SELECT status, count(*) AS n FROM tickets WHERE event_id = $1 GROUP BY status',
      [event],
    );
    expect(rows).toEqual([{ status: 'void', n: '9' }]);
    const types = (await orgEvent(org, event)).ticket_types;
    expect(types.map((t) => t.remaining)).toEqual(types.map((t) => t.quantity));
  });

  it('clears the waitlist and promotes nobody', async () => {
    const { event, tts } = await newEvent(org, { types: [{ price_cents: 2500, quantity: 1 }] });
    const holder = await createUser(app);
    const waiter = await createUser(app);
    const held = await placeOrder(event, holder.token, [[tts[0]!, 1]]);
    const join = await request('POST', `/api/events/${event}/ticket-types/${tts[0]!}/waitlist`, waiter.token);
    expect(join.statusCode, join.body).toBe(201);
    expect(join.json()).toEqual({ position: 1 });

    await cancelOk(org, event);

    expect((await orderDetail(held.order.id, holder.token)).order.status).toBe('cancelled');
    const { rows } = await pool.query<{ n: string }>(
      'SELECT count(*) AS n FROM waitlist_entries WHERE ticket_type_id = $1',
      [tts[0]!],
    );
    expect(rows).toEqual([{ n: '0' }]);
    const mine = await request('GET', '/api/me/orders', waiter.token);
    expect(mine.statusCode, mine.body).toBe(200);
    expect(mine.json()).toEqual({ items: [], next_cursor: null });
    expect(await hookEvents(org, 'waitlist.promoted', ['order', 'event_id'], event)).toEqual([]);
    expect((await orgEvent(org, event)).ticket_types[0]!.remaining).toBe(1);
  });
});

describe('a cancelled event afterwards', () => {
  let org: string;
  let orgHook: string;

  beforeAll(async () => {
    ({ org, hook: orgHook } = await newOrg());
  });

  it('rejects PATCH, publish, new ticket types and ticket type PATCH with 409 event_cancelled', async () => {
    const { event, tts } = await newEvent(org);
    await cancelOk(org, event);
    const base = `/api/orgs/${org}/events/${event}`;
    expectError(await request('PATCH', base, owner.token, { title: 'Renamed' }), 409, 'event_cancelled');
    expectError(await request('POST', `${base}/publish`, owner.token), 409, 'event_cancelled');
    expectError(
      await request('POST', `${base}/ticket-types`, owner.token, { name: 'Late', price_cents: 100, quantity: 5 }),
      409,
      'event_cancelled',
    );
    expectError(
      await request('PATCH', `${base}/ticket-types/${tts[0]!}`, owner.token, { quantity: 10 }),
      409,
      'event_cancelled',
    );
    const detail = await orgEvent(org, event);
    expect(detail.event.status).toBe('cancelled');
    expect(detail.event.title).toBe('Cancel test event');
  });

  it('hides it publicly and refuses new orders with 404', async () => {
    const { event, tts } = await newEvent(org);
    await cancelOk(org, event);
    expectError(await request('GET', `/api/events/${event}`), 404, 'not_found');
    const buyer = await createUser(app);
    const res = await app.inject({
      method: 'POST',
      url: `/api/events/${event}/orders`,
      headers: { ...authHeader(buyer.token), 'idempotency-key': randomUUID() },
      payload: { items: [{ ticket_type_id: tts[0]!, quantity: 1 }] },
    });
    expectError(res, 404, 'not_found');
    const list = await request('GET', '/api/events?limit=100');
    expect(list.statusCode, list.body).toBe(200);
    expect((list.json().items as { id: string }[]).map((e) => e.id)).not.toContain(event);
  });

  it('[CR-1.28b] event.cancelled and order.refunded reach the owner and the event’s team lead, not another team’s lead', async () => {
    const music = await create(`/api/orgs/${org}/teams`, owner.token, { name: 'Fanout Music' }, 'team');
    const sports = await create(`/api/orgs/${org}/teams`, owner.token, { name: 'Fanout Sports' }, 'team');
    const musicLead = await addStaff(org);
    const sportsLead = await addStaff(org);
    await joinTeam(org, music, musicLead, 'lead');
    await joinTeam(org, sports, sportsLead, 'lead');
    const ownerHook = await create(
      `/api/orgs/${org}/webhooks`,
      owner.token,
      { url: `https://${HOOK_HOST}/owner`, events: ['order.refunded', 'event.cancelled'] },
      'webhook',
    );
    const [musicHook, sportsHook] = await Promise.all(
      [musicLead, sportsLead].map((lead) =>
        create(
          `/api/orgs/${org}/webhooks`,
          lead.token,
          { url: `https://${HOOK_HOST}/lead`, events: ['order.refunded', 'event.cancelled'] },
          'webhook',
        ),
      ),
    );

    const { event, tts } = await newEvent(org, { team: music });
    const buyer = await createUser(app);
    const paid = await buy(event, buyer.token, [[tts[0]!, 1]]);
    await cancelOk(org, event);

    const expected = [orgHook, ownerHook, musicHook].sort();
    expect(await deliveredTo('event.cancelled', ['event', 'id'], event)).toEqual(expected);
    expect(await deliveredTo('order.refunded', ['order', 'id'], paid.order.id)).toEqual(expected);
    expect(expected).not.toContain(sportsHook);
    expect((await hookEvents(org, 'order.refunded', ['order', 'id'], paid.order.id))[0]!.data.order).toMatchObject({
      id: paid.order.id,
      event_id: event,
      status: 'refunded',
    });
  });
});
