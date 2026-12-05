// Short k6 load run used by /redteam step 8: 50 constant VUs for 30 s over the routes SPEC:347 names, with a
// per-route p95 < 500 ms threshold. Seeds one org, one published event and buyers in setup() through the API.
// Run: docker run --rm -i -e BASE_URL=http://host.docker.internal:8080 grafana/k6 run - < redteam/load.js
// (/load-test owns the full 100-event / 10,000-ticket benchmark in load/.)
/* global __ENV, __VU, __ITER */
import http from 'k6/http';
import { check } from 'k6';

const BASE = __ENV.BASE_URL || 'http://localhost:8080';
const JSON_HEADERS = { 'Content-Type': 'application/json' };
const ROUTES = ['public_list', 'public_detail', 'order_detail', 'org_orders', 'attendees', 'ledger', 'order_create'];

export const options = {
  scenarios: { reads_and_orders: { executor: 'constant-vus', vus: 50, duration: '30s' } },
  thresholds: Object.fromEntries([
    ['http_req_failed', ['rate<0.01']],
    ...ROUTES.map((r) => [`http_req_duration{route:${r}}`, ['p(95)<500']]),
  ]),
};

function auth(token) {
  return { headers: { ...JSON_HEADERS, Authorization: `Bearer ${token}` } };
}

export function setup() {
  const suffix = `${Date.now()}${Math.floor(Math.random() * 1e6)}`;
  const reg = (prefix) =>
    http
      .post(
        `${BASE}/api/auth/register`,
        JSON.stringify({ email: `${prefix}-${suffix}@load.example`, password: 'LoadTest123!xyz', name: prefix }),
        { headers: JSON_HEADERS },
      )
      .json('token');
  const owner = reg('owner');
  const org = http
    .post(`${BASE}/api/orgs`, JSON.stringify({ name: 'Load', slug: `load-${suffix}`.slice(0, 40) }), auth(owner))
    .json('org');
  const event = http
    .post(
      `${BASE}/api/orgs/${org.id}/events`,
      JSON.stringify({
        title: 'Load',
        timezone: 'UTC',
        starts_at_local: '2027-06-01T10:00',
        ends_at_local: '2027-06-01T12:00',
      }),
      auth(owner),
    )
    .json('event');
  const tt = http
    .post(
      `${BASE}/api/orgs/${org.id}/events/${event.id}/ticket-types`,
      JSON.stringify({ name: 'GA', price_cents: 1000, quantity: 1000000, max_per_order: 1000 }),
      auth(owner),
    )
    .json('ticket_type');
  http.post(`${BASE}/api/orgs/${org.id}/events/${event.id}/publish`, null, auth(owner));
  const buyers = [];
  for (let i = 0; i < 50; i++) buyers.push(reg(`buyer${i}`));
  // Some paid orders so reads have data.
  const orderIds = [];
  for (let i = 0; i < 50; i++) {
    const o = http.post(
      `${BASE}/api/events/${event.id}/orders`,
      JSON.stringify({ items: [{ ticket_type_id: tt.id, quantity: 2 }] }),
      {
        headers: { ...JSON_HEADERS, Authorization: `Bearer ${buyers[i]}`, 'Idempotency-Key': `seed-${suffix}-${i}` },
      },
    );
    const id = o.json('order.id');
    if (id) {
      http.post(`${BASE}/api/orders/${id}/pay`, JSON.stringify({ card_number: '4242424242424242' }), auth(buyers[i]));
      orderIds.push(id);
    }
  }
  return { owner, org, event, tt, buyers, orderIds, suffix };
}

export default function (data) {
  const vu = __VU - 1;
  const token = data.buyers[vu % data.buyers.length];
  const pick = __ITER % 7;
  let r;
  if (pick === 0) r = http.get(`${BASE}/api/events`, { tags: { route: 'public_list' } });
  else if (pick === 1) r = http.get(`${BASE}/api/events/${data.event.id}`, { tags: { route: 'public_detail' } });
  else if (pick === 2)
    r = http.get(`${BASE}/api/orders/${data.orderIds[__ITER % data.orderIds.length]}`, {
      ...auth(data.owner),
      tags: { route: 'order_detail' },
    });
  else if (pick === 3)
    r = http.get(`${BASE}/api/orgs/${data.org.id}/orders`, { ...auth(data.owner), tags: { route: 'org_orders' } });
  else if (pick === 4)
    r = http.get(`${BASE}/api/orgs/${data.org.id}/events/${data.event.id}/attendees`, {
      ...auth(data.owner),
      tags: { route: 'attendees' },
    });
  else if (pick === 5)
    r = http.get(`${BASE}/api/orgs/${data.org.id}/ledger`, { ...auth(data.owner), tags: { route: 'ledger' } });
  else {
    r = http.post(
      `${BASE}/api/events/${data.event.id}/orders`,
      JSON.stringify({ items: [{ ticket_type_id: data.tt.id, quantity: 1 }] }),
      {
        headers: {
          ...JSON_HEADERS,
          Authorization: `Bearer ${token}`,
          'Idempotency-Key': `load-${data.suffix}-${__VU}-${__ITER}`,
        },
        tags: { route: 'order_create' },
      },
    );
  }
  check(r, { 'status < 500': (x) => x.status < 500, 'status 2xx': (x) => x.status >= 200 && x.status < 300 });
}
