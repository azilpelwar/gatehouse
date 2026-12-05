import { randomUUID } from 'node:crypto';
import { Writable } from 'node:stream';
import { setTimeout as sleep } from 'node:timers/promises';
import type { FastifyInstance, LightMyRequestResponse } from 'fastify';
import { afterAll, beforeAll, describe, expect, it, onTestFinished, vi } from 'vitest';
import { pool, transactionRetryCount, type Db } from '../src/db/pool.js';
import * as orderRepo from '../src/modules/orders/repo.js';
import * as webhookRepo from '../src/modules/webhooks/repo.js';
import { authHeader, createTestApp } from './helpers/app.js';
import { createUser } from './helpers/auth.js';
import { resetDb } from './helpers/db.js';

const GOOD = '4242424242424242';
const DECLINED = '4000000000000002';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const UTC = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
const CODE = /^[a-zA-Z0-9_-]{43}$/;
const HOOK_HOST = 'hooks.example.test';

let app: FastifyInstance;
let owner: Awaited<ReturnType<typeof createUser>>;
let org: string;
const logs: string[] = [];

beforeAll(async () => {
  await resetDb();
  app = await createTestApp({
    config: {
      logLevel: 'info',
      orderSweeperEnabled: false,
      webhookWorkerEnabled: false,
      webhookAllowedHosts: [HOOK_HOST],
    },
    logStream: new Writable({
      write(chunk, _encoding, done) {
        logs.push(String(chunk));
        done();
      },
    }),
  });
  owner = await createUser(app, { name: 'Owner' });
  org = await create('/api/orgs', owner.token, { name: 'Payment tests', slug: 'payment-tests' }, 'org');
});

afterAll(async () => {
  await app?.close();
  await pool.end();
});

const request = (method: 'GET' | 'POST' | 'DELETE', url: string, token?: string, payload?: object) =>
  app.inject({ method, url, headers: token ? authHeader(token) : {}, payload });

async function create(url: string, token: string, payload: object, key: string): Promise<string> {
  const res = await request('POST', url, token, payload);
  expect(res.statusCode, res.body).toBe(201);
  return res.json()[key].id as string;
}

function expectError(res: LightMyRequestResponse, status: number, code: string) {
  expect(res.statusCode, res.body).toBe(status);
  expect(res.json()).toEqual({ error: { code, message: expect.any(String) } });
}

async function setupOrder({
  token,
  team,
  quantity = 2,
  multiType = false,
}: {
  token?: string;
  team?: string;
  quantity?: number;
  multiType?: boolean;
} = {}) {
  const buyer = token ?? (await createUser(app)).token;
  const event = await create(
    `/api/orgs/${org}/events`,
    owner.token,
    {
      title: 'Payment test event',
      timezone: 'UTC',
      starts_at_local: '2099-03-14T10:00',
      ends_at_local: '2099-03-14T12:00',
      ...(team ? { team_id: team } : {}),
    },
    'event',
  );
  const type = await create(
    `/api/orgs/${org}/events/${event}/ticket-types`,
    owner.token,
    { name: 'General', price_cents: 2500, quantity: 50 },
    'ticket_type',
  );
  const lines = [{ ticket_type_id: type, quantity, unit_price_cents: 2500 }];
  if (multiType) {
    const second = await create(
      `/api/orgs/${org}/events/${event}/ticket-types`,
      owner.token,
      { name: 'Balcony', price_cents: 1300, quantity: 50 },
      'ticket_type',
    );
    lines.push({ ticket_type_id: second, quantity: 3, unit_price_cents: 1300 });
  }
  const publish = await request('POST', `/api/orgs/${org}/events/${event}/publish`, owner.token);
  expect(publish.statusCode, publish.body).toBe(200);
  const placed = await app.inject({
    method: 'POST',
    url: `/api/events/${event}/orders`,
    headers: { ...authHeader(buyer), 'idempotency-key': randomUUID() },
    payload: { items: lines.map(({ ticket_type_id, quantity }) => ({ ticket_type_id, quantity })) },
  });
  expect(placed.statusCode, placed.body).toBe(201);
  const pending = placed.json().order;
  return { buyer, event, type, lines, id: pending.id as string, pending };
}

const pay = (id: string, token?: string, body?: object) => request('POST', `/api/orders/${id}/pay`, token, body);

async function effects(id: string, type: string) {
  const [ledger, tickets, stock, events] = await Promise.all([
    pool.query('SELECT org_id, order_id, type, amount_cents FROM ledger_entries WHERE order_id = $1', [id]),
    pool.query('SELECT price_cents FROM tickets WHERE order_id = $1', [id]),
    pool.query('SELECT held_count, sold_count FROM ticket_types WHERE id = $1', [type]),
    pool.query(
      "SELECT body FROM webhook_events WHERE type = 'order.paid' AND (body::jsonb #>> '{data,order,id}') = $1",
      [id],
    ),
  ]);
  return { ledger: ledger.rows, tickets: tickets.rows, stock: stock.rows[0], events: events.rows };
}

async function expectHeld(order: Awaited<ReturnType<typeof setupOrder>>, quantity: number) {
  const detail = await request('GET', `/api/orders/${order.id}`, order.buyer);
  expect(detail.statusCode, detail.body).toBe(200);
  expect(detail.json()).toEqual({ order: order.pending, tickets: [] });
  expect(await effects(order.id, order.type)).toEqual({
    ledger: [],
    tickets: [],
    stock: { held_count: quantity, sold_count: 0 },
    events: [],
  });
}

async function until(check: () => Promise<boolean>) {
  const end = Date.now() + 5000;
  do {
    if (await check()) return;
    await sleep(20);
  } while (Date.now() < end);
  throw new Error('Timed out waiting for database condition');
}

function transactionGate() {
  let acquired!: (pid: number) => void;
  let release!: () => void;
  const locked = new Promise<number>((resolve) => {
    acquired = resolve;
  });
  const released = new Promise<void>((resolve) => {
    release = resolve;
  });
  return {
    locked,
    release,
    async pause(client: Db) {
      const { rows } = await client.query<{ pid: number }>('SELECT pg_backend_pid() AS pid');
      acquired(rows[0]!.pid);
      await released;
    },
  };
}

async function runContended<A, B>(
  gate: ReturnType<typeof transactionGate>,
  first: Promise<A>,
  startSecond: () => Promise<B>,
  beforeSecond?: () => Promise<void>,
): Promise<[A, B]> {
  let second: Promise<B> | undefined;
  try {
    const pid = await Promise.race([
      gate.locked,
      first.then(() => {
        throw new Error('First operation completed before reaching the transaction gate');
      }),
    ]);
    await beforeSecond?.();
    second = startSecond();
    await Promise.race([
      until(async () => {
        const { rows } = await pool.query<{ blocked: boolean }>(
          'SELECT EXISTS (SELECT 1 FROM pg_stat_activity WHERE $1 = ANY(pg_blocking_pids(pid))) AS blocked',
          [pid],
        );
        return rows[0]!.blocked;
      }),
      second.then(() => {
        throw new Error('Second operation completed without waiting for the first transaction');
      }),
    ]);
  } finally {
    gate.release();
    await Promise.allSettled(second ? [first, second] : [first]);
  }
  return Promise.all([first, second]);
}

function pauseAfterTypeLocks(gate: ReturnType<typeof transactionGate>) {
  const lockTicketTypes = orderRepo.lockTicketTypes;
  const hook = vi.spyOn(orderRepo, 'lockTicketTypes').mockImplementationOnce(async (client, ids) => {
    const types = await lockTicketTypes(client, ids);
    await gate.pause(client);
    return types;
  });
  onTestFinished(() => {
    hook.mockRestore();
  });
}

async function setupMultiTypePayment() {
  const order = await setupOrder({ multiType: true });
  const webhook = await create(
    `/api/orgs/${org}/webhooks`,
    owner.token,
    { url: `https://${HOOK_HOST}/payment-transaction`, events: ['order.paid'] },
    'webhook',
  );
  onTestFinished(async () => {
    const response = await request('DELETE', `/api/orgs/${org}/webhooks/${webhook}`, owner.token);
    expect(response.statusCode, response.body).toBe(204);
  });
  return { ...order, webhook };
}

async function expectTransactionState(
  o: Awaited<ReturnType<typeof setupMultiTypePayment>>,
  status: 'paid' | 'cancelled' | 'expired' | 'pending',
) {
  const paid = status === 'paid';
  const detail = await request('GET', `/api/orders/${o.id}`, o.buyer);
  expect(detail.statusCode, detail.body).toBe(200);
  const order = {
    ...o.pending,
    status,
    paid_at: paid ? expect.stringMatching(UTC) : null,
    card_last4: paid ? '4242' : null,
  };
  const [tickets, stock, ledger, events, deliveries] = await Promise.all([
    pool.query('SELECT ticket_type_id, price_cents FROM tickets WHERE order_id = $1 ORDER BY ticket_type_id', [o.id]),
    pool.query('SELECT id, held_count, sold_count FROM ticket_types WHERE event_id = $1 ORDER BY id', [o.event]),
    pool.query('SELECT org_id, order_id, type, amount_cents FROM ledger_entries WHERE order_id = $1', [o.id]),
    pool.query(
      "SELECT id, type, body::jsonb AS body FROM webhook_events WHERE (body::jsonb #>> '{data,order,id}') = $1",
      [o.id],
    ),
    pool.query('SELECT event_id, status FROM webhook_deliveries WHERE webhook_id = $1', [o.webhook]),
  ]);
  const lines = [...o.lines].sort((a, b) => a.ticket_type_id.localeCompare(b.ticket_type_id));
  expect(stock.rows).toEqual(
    lines.map(({ ticket_type_id, quantity }) => ({
      id: ticket_type_id,
      held_count: status === 'pending' ? quantity : 0,
      sold_count: paid ? quantity : 0,
    })),
  );
  expect(tickets.rows).toEqual(
    paid
      ? lines.flatMap(({ ticket_type_id, quantity, unit_price_cents }) =>
          Array.from({ length: quantity }, () => ({ ticket_type_id, price_cents: String(unit_price_cents) })),
        )
      : [],
  );
  expect(ledger.rows).toEqual(paid ? [{ org_id: org, order_id: o.id, type: 'payment', amount_cents: '8900' }] : []);
  expect(detail.json()).toEqual({
    order,
    tickets: paid ? expect.any(Array) : [],
  });
  const issued = detail.json().tickets as { code: string }[];
  expect(issued).toHaveLength(paid ? 5 : 0);
  expect(new Set(issued.map(({ code }) => code)).size).toBe(issued.length);
  for (const { code } of issued) expect(code).toMatch(CODE);
  if (paid) {
    expect(events.rows).toEqual([
      {
        id: expect.stringMatching(UUID),
        type: 'order.paid',
        body: {
          id: expect.stringMatching(UUID),
          type: 'order.paid',
          created_at: expect.stringMatching(UTC),
          data: { order },
        },
      },
    ]);
    expect(events.rows[0].body.id).toBe(events.rows[0].id);
    expect(deliveries.rows).toEqual([{ event_id: events.rows[0].id, status: 'pending' }]);
  } else {
    expect(events.rows).toEqual([]);
    expect(deliveries.rows).toEqual([]);
  }
}

// Run sweeper races before cases that intentionally leave overdue pending orders behind.
describe('payment transaction races and rollback', () => {
  it.each(['paid', 'cancelled'] as const)('payment races buyer cancellation with %s winning', async (winner) => {
    const o = await setupMultiTypePayment();
    const before = transactionRetryCount();
    const gate = transactionGate();
    pauseAfterTypeLocks(gate);
    const approve = async () => pay(o.id, o.buyer, { card_number: GOOD });
    const cancel = async () => request('POST', `/api/orders/${o.id}/cancel`, o.buyer);
    const [win, lose] = await runContended(
      gate,
      winner === 'paid' ? approve() : cancel(),
      winner === 'paid' ? cancel : approve,
    );
    expect(win.statusCode, win.body).toBe(200);
    expect(win.json().order.status).toBe(winner);
    expectError(lose, 409, 'invalid_order_state');
    expect(transactionRetryCount()).toBe(before);
    await expectTransactionState(o, winner);
  });

  it('rejects payment when the expiry sweeper holds the inventory locks first', async () => {
    const o = await setupMultiTypePayment();
    const { rows } = await pool.query<{ expires_at: Date }>(
      "UPDATE orders SET expires_at = clock_timestamp() - interval '1 second' WHERE id = $1 RETURNING expires_at",
      [o.id],
    );
    o.pending.expires_at = rows[0]!.expires_at.toISOString();
    const before = transactionRetryCount();
    const gate = transactionGate();
    pauseAfterTypeLocks(gate);
    const [expired, response] = await runContended(gate, app.orderSweeper.runOnce(), async () =>
      pay(o.id, o.buyer, { card_number: GOOD }),
    );
    expect(expired).toBe(1);
    expectError(response, 409, 'invalid_order_state');
    expect(transactionRetryCount()).toBe(before);
    await expectTransactionState(o, 'expired');
  });

  it('the expiry sweeper leaves payment intact when the order was paid before the deadline', async () => {
    const o = await setupMultiTypePayment();
    const { rows } = await pool.query<{ expires_at: Date }>(
      "UPDATE orders SET expires_at = clock_timestamp() + interval '3 seconds' WHERE id = $1 RETURNING expires_at",
      [o.id],
    );
    o.pending.expires_at = rows[0]!.expires_at.toISOString();
    const before = transactionRetryCount();
    const gate = transactionGate();
    const insertPayment = orderRepo.insertPayment;
    const hook = vi.spyOn(orderRepo, 'insertPayment').mockImplementationOnce(async (client, order) => {
      await insertPayment(client, order);
      await gate.pause(client);
    });
    onTestFinished(() => {
      hook.mockRestore();
    });
    const [response, expired] = await runContended(
      gate,
      pay(o.id, o.buyer, { card_number: GOOD }).then((result) => result),
      () => app.orderSweeper.runOnce(),
      () =>
        until(async () => {
          const { rows } = await pool.query<{ due: boolean }>(
            'SELECT expires_at <= clock_timestamp() AS due FROM orders WHERE id = $1',
            [o.id],
          );
          return rows[0]!.due;
        }),
    );
    expect(response.statusCode, response.body).toBe(200);
    expect(response.json().order.status).toBe('paid');
    expect(expired).toBe(0);
    expect(transactionRetryCount()).toBe(before);
    await expectTransactionState(o, 'paid');
  });

  it('rolls back payment and every dependent row when PostgreSQL rejects a late outbox insert', async () => {
    const o = await setupMultiTypePayment();
    const insertDeliveries = webhookRepo.insertDeliveries;
    const write = vi
      .spyOn(webhookRepo, 'insertDeliveries')
      .mockImplementationOnce(async (client, eventId, webhookIds) => {
        expect(webhookIds).toEqual([o.webhook]);
        await insertDeliveries(client, eventId, webhookIds);
        // A real unique violation after payment, inventory, tickets, ledger, event and delivery were written.
        await client.query('INSERT INTO webhook_deliveries (webhook_id, event_id) VALUES ($1, $2)', [
          o.webhook,
          eventId,
        ]);
      });
    onTestFinished(() => {
      write.mockRestore();
    });
    const firstLog = logs.length;
    const response = await pay(o.id, o.buyer, { card_number: GOOD });
    expect(write).toHaveBeenCalledOnce();
    expectError(response, 500, 'internal_error');
    expect(logs.slice(firstLog).join('')).toContain('webhook_deliveries_once');
    await expectTransactionState(o, 'pending');
  });
});

describe('POST /api/orders/{orderId}/pay', () => {
  it('pays once, moves held stock to sold stock, issues unique tickets and writes one payment entry', async () => {
    const buyer = await createUser(app, { name: 'Paying buyer' });
    const o = await setupOrder({ token: buyer.token });
    const response = await pay(o.id, buyer.token, { card_number: GOOD });
    expect(response.statusCode, response.body).toBe(200);
    const { order, tickets } = response.json();
    expect(response.json()).toEqual({
      order: { ...o.pending, status: 'paid', card_last4: '4242', paid_at: expect.stringMatching(UTC) },
      tickets: expect.any(Array),
    });
    expect(tickets).toHaveLength(2);
    for (const ticket of tickets) {
      expect(ticket).toEqual({
        id: expect.stringMatching(UUID),
        order_id: o.id,
        event_id: o.event,
        ticket_type_id: o.type,
        holder_email: buyer.user.email,
        holder_name: buyer.user.name,
        code: expect.stringMatching(CODE),
        status: 'valid',
        checked_in_at: null,
        created_at: expect.stringMatching(UTC),
      });
    }
    expect(new Set(tickets.map((t: { code: string }) => t.code)).size).toBe(2);
    const effectsAfterPay = await effects(o.id, o.type);
    expect(effectsAfterPay.stock).toEqual({ held_count: 0, sold_count: 2 });
    expect(effectsAfterPay.tickets).toEqual([{ price_cents: '2500' }, { price_cents: '2500' }]);
    expect(effectsAfterPay.ledger).toEqual([{ org_id: org, order_id: o.id, type: 'payment', amount_cents: '5000' }]);
    expectError(await pay(o.id, buyer.token, { card_number: GOOD }), 409, 'invalid_order_state');
    expect(await effects(o.id, o.type)).toEqual(effectsAfterPay);
    const detail = await request('GET', `/api/orders/${o.id}`, buyer.token);
    expect(detail.statusCode, detail.body).toBe(200);
    expect(detail.json()).toEqual({ order, tickets });
  });

  it('declines the decline card without changing the order, inventory, tickets or ledger', async () => {
    const o = await setupOrder();
    expectError(await pay(o.id, o.buyer, { card_number: DECLINED }), 402, 'payment_declined');
    await expectHeld(o, 2);
  });

  it('rejects missing, numeric, unsupported or malformed card values', async () => {
    const o = await setupOrder();
    for (const payload of [
      undefined,
      {},
      { card_number: Number(GOOD) },
      { card_number: '4111111111111111' },
      { card_number: `${GOOD} ` },
      { card_number: null },
      [],
    ]) {
      expectError(await pay(o.id, o.buyer, payload), 400, 'invalid_card');
    }
    expectError(await pay(o.id, o.buyer, { card_number: GOOD, card_last4: '1111' }), 400, 'validation_error');
    await expectHeld(o, 2);
  });

  it('checks authentication, resource visibility and buyer access before validating the card', async () => {
    const o = await setupOrder();
    const outsider = await createUser(app);
    const staff = await createUser(app);
    const add = await request('POST', `/api/orgs/${org}/members`, owner.token, {
      email: staff.user.email,
      role: 'staff',
    });
    expect(add.statusCode, add.body).toBe(201);
    expectError(await pay(o.id), 401, 'unauthenticated');
    expectError(await pay(o.id, 'invalid-token'), 401, 'unauthenticated');
    expectError(await pay(randomUUID(), o.buyer), 404, 'not_found');
    expectError(await pay('not-a-uuid', o.buyer), 404, 'not_found');
    expectError(await pay(o.id, outsider.token), 404, 'not_found');
    expectError(await pay(o.id, owner.token), 403, 'forbidden');
    expectError(await pay(o.id, staff.token), 403, 'forbidden');
    await expectHeld(o, 2);
  });

  it('rejects an overdue pending order, with card validity before state and state before decline', async () => {
    const o = await setupOrder();
    const { rows } = await pool.query<{ expires_at: Date }>(
      "UPDATE orders SET expires_at = clock_timestamp() - interval '1 second' WHERE id = $1 RETURNING expires_at",
      [o.id],
    );
    o.pending.expires_at = rows[0]!.expires_at.toISOString();
    expectError(await pay(o.id, o.buyer, {}), 400, 'invalid_card');
    expectError(await pay(o.id, o.buyer, { card_number: GOOD }), 409, 'invalid_order_state');
    expectError(await pay(o.id, o.buyer, { card_number: DECLINED }), 409, 'invalid_order_state');
    await expectHeld(o, 2);
  });

  it('rechecks expiry after waiting for the order lock and leaves the hold and counts untouched (D-070)', async () => {
    const o = await setupOrder({ quantity: 3 });
    const { rows } = await pool.query<{ expires_at: Date }>(
      "UPDATE orders SET expires_at = clock_timestamp() + interval '2 seconds' WHERE id = $1 RETURNING expires_at",
      [o.id],
    );
    o.pending.expires_at = rows[0]!.expires_at.toISOString();
    const holder = await pool.connect();
    let waiting: PromiseLike<LightMyRequestResponse> | undefined;
    try {
      await holder.query('BEGIN');
      const blocker = await holder.query<{ pid: number }>(
        'SELECT pg_backend_pid() AS pid FROM orders WHERE id = $1 FOR UPDATE',
        [o.id],
      );
      // Calling then starts app.inject's request before polling for the lock.
      waiting = pay(o.id, o.buyer, { card_number: GOOD }).then((response) => response);
      await until(async () => {
        const { rows: state } = await pool.query<{ waiting: boolean; overdue: boolean }>(
          `SELECT EXISTS (SELECT 1 FROM pg_stat_activity WHERE $2 = ANY(pg_blocking_pids(pid))) AS waiting,
                  expires_at <= clock_timestamp() AS overdue FROM orders WHERE id = $1`,
          [o.id, blocker.rows[0]!.pid],
        );
        if (state[0]!.waiting) expect(state[0]!.overdue).toBe(false);
        return state[0]!.waiting;
      });
      await until(async () => {
        const { rows: state } = await pool.query<{ overdue: boolean }>(
          'SELECT expires_at <= clock_timestamp() AS overdue FROM orders WHERE id = $1',
          [o.id],
        );
        return state[0]!.overdue;
      });
    } finally {
      await holder.query('ROLLBACK');
      holder.release();
      if (waiting) await waiting;
    }
    expectError(await waiting!, 409, 'invalid_order_state');
    await expectHeld(o, 3);
  });

  it('rejects a hold that expires between the locked-state read and paid update', async () => {
    const o = await setupOrder();
    const webhook = await create(
      `/api/orgs/${org}/webhooks`,
      owner.token,
      { url: `https://${HOOK_HOST}/pay-deadline`, events: ['order.paid'] },
      'webhook',
    );

    const markOrderPaid = orderRepo.markOrderPaid;
    const transition = vi.spyOn(orderRepo, 'markOrderPaid').mockImplementationOnce(async (client, id, buyerId) => {
      // The initial locked-state check passed. Expire the hold at this boundary in the
      // same transaction, then execute the real conditional UPDATE without a timing race.
      await client.query('UPDATE orders SET expires_at = clock_timestamp() WHERE id = $1', [id]);
      return markOrderPaid(client, id, buyerId);
    });
    try {
      const response = await pay(o.id, o.buyer, { card_number: GOOD });
      expect(transition).toHaveBeenCalledOnce();
      expectError(response, 409, 'invalid_order_state');
      await expectHeld(o, 2);
    } finally {
      transition.mockRestore();
      const deleted = await request('DELETE', `/api/orgs/${org}/webhooks/${webhook}`, owner.token);
      expect(deleted.statusCode, deleted.body).toBe(204);
    }
  });

  it('allows exactly one of 20 concurrent pays and writes exactly one ledger entry and one ticket per unit', async () => {
    const o = await setupOrder({ quantity: 3 });
    const paid = await Promise.all(Array.from({ length: 20 }, () => pay(o.id, o.buyer, { card_number: GOOD })));
    expect(paid.filter((r) => r.statusCode === 200)).toHaveLength(1);
    for (const failure of paid.filter((r) => r.statusCode !== 200)) {
      expectError(failure, 409, 'invalid_order_state');
    }
    const result = await effects(o.id, o.type);
    expect(result.ledger).toEqual([{ org_id: org, order_id: o.id, type: 'payment', amount_cents: '7500' }]);
    expect(result.tickets).toEqual(Array.from({ length: 3 }, () => ({ price_cents: '2500' })));
    expect(result.stock).toEqual({ held_count: 0, sold_count: 3 });
    const detail = await request('GET', `/api/orders/${o.id}`, o.buyer);
    expect(detail.statusCode, detail.body).toBe(200);
    expect(detail.json()).toEqual(paid.find((r) => r.statusCode === 200)!.json());
  });

  it('keeps full card values out of responses, logs and persisted payment data', async () => {
    const o = await setupOrder();
    const firstLog = logs.length;
    const invalid = '4111111111111111';
    const bad = await pay(o.id, o.buyer, { card_number: invalid });
    const declined = await pay(o.id, o.buyer, { card_number: DECLINED });
    const paid = await pay(o.id, o.buyer, { card_number: GOOD });
    expectError(bad, 400, 'invalid_card');
    expectError(declined, 402, 'payment_declined');
    expect(paid.statusCode, paid.body).toBe(200);
    const { rows } = await pool.query(
      `SELECT to_jsonb(o) AS order_data,
              (SELECT jsonb_agg(to_jsonb(l)) FROM ledger_entries l WHERE l.order_id = o.id) AS ledger_data,
              (SELECT jsonb_agg(to_jsonb(t)) FROM tickets t WHERE t.order_id = o.id) AS ticket_data,
              (SELECT jsonb_agg(to_jsonb(e)) FROM webhook_events e WHERE e.body::jsonb #>> '{data,order,id}' = o.id::text)
                AS webhook_data
         FROM orders o WHERE o.id = $1`,
      [o.id],
    );
    expect(logs.slice(firstLog).join('')).toContain('request completed');
    for (const card of [GOOD, DECLINED, invalid]) {
      expect(
        [bad.body, declined.body, paid.body, ...logs.slice(firstLog), JSON.stringify(rows)].join(''),
      ).not.toContain(card);
    }
  });
});

async function staffIn(team: string, role: 'lead' | 'member') {
  const staff = await createUser(app);
  const add = await request('POST', `/api/orgs/${org}/members`, owner.token, {
    email: staff.user.email,
    role: 'staff',
  });
  expect(add.statusCode, add.body).toBe(201);
  const join = await request('POST', `/api/orgs/${org}/teams/${team}/members`, owner.token, {
    user_id: staff.user.id,
    role,
  });
  expect(join.statusCode, join.body).toBe(201);
  return staff;
}

describe('CR-1 payments and team visibility', () => {
  it('applies 404/403 by team to non-buyers and emits to the lead of the paid event [CR-1.20, CR-1.28b, CR-1.30]', async () => {
    const music = await create(`/api/orgs/${org}/teams`, owner.token, { name: 'Paid Music' }, 'team');
    const sports = await create(`/api/orgs/${org}/teams`, owner.token, { name: 'Paid Sports' }, 'team');
    const musicLead = await staffIn(music, 'lead');
    const sportsLead = await staffIn(sports, 'lead');
    const sportsBuyer = await staffIn(sports, 'member');
    const hooks = await Promise.all(
      [owner, musicLead, sportsLead].map(({ token }) =>
        create(
          `/api/orgs/${org}/webhooks`,
          token,
          { url: `https://${HOOK_HOST}/paid`, events: ['order.paid'] },
          'webhook',
        ),
      ),
    );
    const o = await setupOrder({ team: music, token: sportsBuyer.token });
    expectError(await pay(o.id, sportsLead.token), 404, 'not_found');
    expectError(await pay(o.id, musicLead.token), 403, 'forbidden');
    const paid = await pay(o.id, sportsBuyer.token, { card_number: GOOD });
    expect(paid.statusCode, paid.body).toBe(200);
    const detail = await request('GET', `/api/orders/${o.id}`, sportsBuyer.token);
    expect(detail.statusCode, detail.body).toBe(200);
    expect(detail.json()).toEqual(paid.json());
    const myTickets = await request('GET', '/api/me/tickets', sportsBuyer.token);
    expect(myTickets.statusCode, myTickets.body).toBe(200);
    expect(myTickets.json()).toEqual({ items: paid.json().tickets, next_cursor: null });

    const { rows } = await pool.query<{ id: string; body: string }>(
      `SELECT d.webhook_id AS id, e.body FROM webhook_deliveries d JOIN webhook_events e ON e.id = d.event_id
        WHERE e.type = 'order.paid' AND (e.body::jsonb #>> '{data,order,id}') = $1 ORDER BY d.webhook_id`,
      [o.id],
    );
    expect(rows.map((r) => r.id)).toEqual(hooks.slice(0, 2).sort());
    for (const { body } of rows) {
      expect(JSON.parse(body)).toEqual({
        id: expect.stringMatching(UUID),
        type: 'order.paid',
        created_at: expect.stringMatching(UTC),
        data: { order: paid.json().order },
      });
      expect(body).not.toContain('"code"');
    }
  });
});

describe('GET /api/me/tickets', () => {
  it('returns the case-insensitive holder’s tickets with codes and all statuses across pages', async () => {
    const holder = await createUser(app);
    const other = await createUser(app);
    const o = await setupOrder({ token: other.token, quantity: 3 });
    const paid = await pay(o.id, other.token, { card_number: GOOD });
    expect(paid.statusCode, paid.body).toBe(200);
    const [first, second, third] = paid.json().tickets;
    const upper = holder.user.email.toUpperCase();
    await pool.query("UPDATE tickets SET holder_email = $1, status = 'void' WHERE id = $2", [upper, first.id]);
    const { rows } = await pool.query<{ checked_in_at: Date }>(
      `UPDATE tickets SET holder_email = $1, status = 'checked_in', checked_in_at = clock_timestamp()
         WHERE id = $2 RETURNING checked_in_at`,
      [upper, second.id],
    );
    const page = await request('GET', '/api/me/tickets?limit=1', holder.token);
    expect(page.statusCode, page.body).toBe(200);
    expect(page.json()).toEqual({
      items: [{ ...first, status: 'void', holder_email: upper }],
      next_cursor: expect.any(String),
    });
    const next = `/api/me/tickets?limit=1&cursor=${encodeURIComponent(page.json().next_cursor)}`;
    const lastPage = await request('GET', next, holder.token);
    expect(lastPage.statusCode, lastPage.body).toBe(200);
    expect(lastPage.json()).toEqual({
      items: [
        { ...second, status: 'checked_in', holder_email: upper, checked_in_at: rows[0]!.checked_in_at.toISOString() },
      ],
      next_cursor: null,
    });
    expectError(await request('GET', next, other.token), 400, 'validation_error');
    const otherPage = await request('GET', '/api/me/tickets', other.token);
    expect(otherPage.statusCode, otherPage.body).toBe(200);
    expect(otherPage.json()).toEqual({ items: [third], next_cursor: null });
  });

  it('returns an empty page for holders without tickets and validates access and pagination', async () => {
    const holder = await createUser(app);
    expectError(await request('GET', '/api/me/tickets?limit=0'), 401, 'unauthenticated');
    expectError(await request('GET', '/api/me/tickets?limit=0', holder.token), 400, 'validation_error');
    expectError(await request('GET', '/api/me/tickets?cursor=bogus', holder.token), 400, 'validation_error');
    const page = await request('GET', '/api/me/tickets', holder.token);
    expect(page.statusCode, page.body).toBe(200);
    expect(page.json()).toEqual({ items: [], next_cursor: null });
  });
});
