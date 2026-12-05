// Seeds the SPEC:347 benchmark data set through the public HTTP API, so every row is written by the same code paths
// (locks, counters, ledger, ticket codes) as real traffic. Run by load/bench.sh against the isolated bench stack;
// writes the ids and tokens k6 needs to the fixture file given as argv[2].
//
// Deterministic shape (the same on every run):
//   1 org · 1 owner · 50 buyers · 100 published events, each with 2 ticket types
//   per event: 40 orders × 2 General tickets + 5 orders × 4 VIP tickets, all paid  → 100 tickets per event
//              then 1 VIP ticket refunded from each 4-ticket order               → 5 refunds per event
//   totals: 10,000 tickets (500 void) · 4,500 payment + 500 refund = 5,000 ledger entries
import { writeFileSync } from 'node:fs';

const BASE = (process.env.SEED_URL || 'http://127.0.0.1:18080').replace(/\/$/, '');
const OUT = process.argv[2];
if (!OUT) throw new Error('usage: node load/seed.mjs <fixture.json>');

const EVENTS = 100;
const BUYERS = 50;
const GENERAL_ORDERS = 40; // × 2 tickets
const VIP_ORDERS = 5; // × 4 tickets, 1 refunded each
const CONCURRENCY = 50;
const PASSWORD = 'bench-password-1234';
const CARD = '4242424242424242';

const log = (line) => process.stdout.write(`${line}\n`);

async function call(method, path, { token, body, key, expect } = {}) {
  const headers = {};
  if (token) headers.authorization = `Bearer ${token}`;
  if (key) headers['idempotency-key'] = key;
  if (body !== undefined) headers['content-type'] = 'application/json';
  const res = await fetch(BASE + path, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(30_000),
  });
  const text = await res.text();
  if (res.status !== expect) throw new Error(`${method} ${path}: expected ${expect}, got ${res.status} ${text}`);
  return JSON.parse(text);
}

/** Runs `fn` over `items` with at most `limit` in flight; results in input order. */
async function pool(items, limit, fn) {
  const out = new Array(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i], i);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return out;
}

const range = (n) => Array.from({ length: n }, (_, i) => i);
const pad = (n) => String(n).padStart(3, '0');

const t0 = Date.now();
const register = (email, name) =>
  call('POST', '/api/auth/register', { body: { email, password: PASSWORD, name }, expect: 201 });

const owner = await register('bench-owner@example.test', 'Bench Owner');
const buyers = await pool(range(BUYERS), CONCURRENCY, (i) =>
  register(`bench-buyer-${pad(i)}@example.test`, `Bench Buyer ${pad(i)}`),
);
const { org } = await call('POST', '/api/orgs', {
  token: owner.token,
  body: { name: 'Bench Org', slug: 'bench-org' },
  expect: 201,
});
log(`users and org: ${Date.now() - t0} ms`);

const base = `/api/orgs/${org.id}`;
const events = await pool(range(EVENTS), CONCURRENCY, async (i) => {
  const { event } = await call('POST', `${base}/events`, {
    token: owner.token,
    body: {
      title: `Bench Event ${pad(i)}`,
      description: 'SPEC:347 benchmark seed',
      timezone: 'America/Toronto',
      starts_at_local: '2027-06-01T19:00',
      ends_at_local: '2027-06-01T22:00',
    },
    expect: 201,
  });
  const types = `${base}/events/${event.id}/ticket-types`;
  // General is large enough that the order-creation scenario never sells out (a fast 409 would flatter p95).
  const general = await call('POST', types, {
    token: owner.token,
    body: { name: 'General', price_cents: 2500, quantity: 500_000, max_per_order: 10 },
    expect: 201,
  });
  const vip = await call('POST', types, {
    token: owner.token,
    body: { name: 'VIP', price_cents: 10_000, quantity: 1_000, max_per_order: 10 },
    expect: 201,
  });
  await call('POST', `${base}/events/${event.id}/publish`, { token: owner.token, expect: 200 });
  return { id: event.id, general: general.ticket_type.id, vip: vip.ticket_type.id };
});
log(`events: ${Date.now() - t0} ms`);

// One job per order; the buyer rotates so every buyer owns orders on many events.
const jobs = [];
for (const [e, ev] of events.entries()) {
  for (let k = 0; k < GENERAL_ORDERS + VIP_ORDERS; k++) {
    const vip = k >= GENERAL_ORDERS;
    jobs.push({
      buyer: (e * (GENERAL_ORDERS + VIP_ORDERS) + k) % BUYERS,
      event: ev.id,
      line: { ticket_type_id: vip ? ev.vip : ev.general, quantity: vip ? 4 : 2 },
      refund: vip,
      key: `seed-${e}-${k}`,
    });
  }
}

const orderIds = range(BUYERS).map(() => []);
let refunds = 0;
await pool(jobs, CONCURRENCY, async (job) => {
  const token = buyers[job.buyer].token;
  const created = await call('POST', `/api/events/${job.event}/orders`, {
    token,
    key: job.key,
    body: { items: [job.line] },
    expect: 201,
  });
  const paid = await call('POST', `/api/orders/${created.order.id}/pay`, {
    token,
    body: { card_number: CARD },
    expect: 200,
  });
  orderIds[job.buyer].push(paid.order.id);
  if (job.refund) {
    await call('POST', `${base}/orders/${paid.order.id}/refunds`, {
      token: owner.token,
      key: `${job.key}-refund`,
      body: { ticket_ids: [paid.tickets[0].id] },
      expect: 201,
    });
    refunds++;
  }
});
log(`orders: ${jobs.length} paid, ${refunds} refunds, ${Date.now() - t0} ms total`);

writeFileSync(
  OUT,
  JSON.stringify(
    {
      orgId: org.id,
      ownerToken: owner.token,
      events,
      buyers: buyers.map((b, i) => ({ token: b.token, orderIds: orderIds[i] })),
    },
    null,
    2,
  ),
);
log(`fixture: ${OUT}`);
