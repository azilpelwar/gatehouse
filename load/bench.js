// SPEC:347 benchmark: the seven routes, one after another, each at 50 concurrent clients, on the seed from
// load/seed.mjs. Run by load/bench.sh (`make load`); not meant to be run by hand against the dev stack.
//
// Fairness rules, so a fast failure can never help a threshold pass:
// - Each route's p95 threshold is measured on its successful responses only (expected_response:true, where
//   "expected" is exactly 200, or 201 for order creation).
// - Every other status is counted in `unexpected_responses`, tagged by route and status, and the threshold on that
//   counter is count==0. A single 4xx/5xx/429 fails the run.
// - Every success is shape-checked (`checks` must be 100%).
import http from 'k6/http';
import { check } from 'k6';
import { Counter } from 'k6/metrics';

const BASE = __ENV.BASE_URL || 'http://app:8080';
const VUS = Number(__ENV.VUS || 50);
const DURATION_S = Number(__ENV.DURATION_S || 30);
const GAP_S = 5;
const fixture = JSON.parse(open(__ENV.FIXTURE || '/bench/fixture.json'));

const ROUTES = [
  // [tag, scenario function, success status]
  ['events_list', 'eventsList', 200],
  ['event_detail', 'eventDetail', 200],
  ['order_detail', 'orderDetail', 200],
  ['org_orders', 'orgOrders', 200],
  ['attendees', 'attendees', 200],
  ['ledger', 'ledger', 200],
  ['order_create', 'orderCreate', 201], // last: the only route that writes
];

const unexpected = new Counter('unexpected_responses');
http.setResponseCallback(http.expectedStatuses(200, 201));

const scenarios = {};
const thresholds = {
  unexpected_responses: ['count==0'],
  checks: ['rate==1'],
};
ROUTES.forEach(([route, exec], i) => {
  scenarios[route] = {
    executor: 'constant-vus',
    vus: VUS,
    duration: `${DURATION_S}s`,
    startTime: `${i * (DURATION_S + GAP_S)}s`,
    exec,
    tags: { route },
  };
  thresholds[`http_req_duration{route:${route},expected_response:true}`] = ['p(95)<500'];
  // Present in the summary even when zero, so the report can show "0 unexpected" per route.
  thresholds[`unexpected_responses{route:${route}}`] = ['count==0'];
});

export const options = {
  scenarios,
  thresholds,
  summaryTrendStats: ['avg', 'med', 'p(95)', 'p(99)', 'max', 'count'],
  // No per-URL tag explosion: ids in paths are grouped by the `route` tag.
  systemTags: ['status', 'method', 'scenario', 'expected_response'],
};

const pick = (list) => list[Math.floor(Math.random() * list.length)];
const owner = { headers: { authorization: `Bearer ${fixture.ownerToken}` } };
const org = `/api/orgs/${fixture.orgId}`;
/** Each VU acts as one buyer (VU ids are 1-based and shared across scenarios). */
const buyer = () => fixture.buyers[(__VU - 1) % fixture.buyers.length];
const asBuyer = (b, extra = {}) => ({ headers: { authorization: `Bearer ${b.token}`, ...extra } });

function record(res, route, status, shape) {
  if (res.status !== status) {
    unexpected.add(1, { route, status: String(res.status) });
    return;
  }
  let body;
  try {
    body = res.json();
  } catch {
    body = undefined;
  }
  check(body, { [`${route} shape`]: (b) => b !== undefined && shape(b) });
}

const page = (n) => (b) =>
  Array.isArray(b.items) && b.items.length === n && (b.next_cursor === null || typeof b.next_cursor === 'string');

// Default `limit` everywhere (SPEC:86: 50). Every list below has more than 50 rows, so a full page is expected.
export function eventsList() {
  record(http.get(`${BASE}/api/events`), 'events_list', 200, page(50));
}

export function eventDetail() {
  const ev = pick(fixture.events);
  record(
    http.get(`${BASE}/api/events/${ev.id}`),
    'event_detail',
    200,
    (b) => b.event?.id === ev.id && b.ticket_types?.length === 2,
  );
}

export function orderDetail() {
  const b = buyer();
  const id = pick(b.orderIds);
  record(
    http.get(`${BASE}/api/orders/${id}`, asBuyer(b)),
    'order_detail',
    200,
    (x) => x.order?.id === id && Array.isArray(x.tickets) && x.tickets.length > 0,
  );
}

export function orgOrders() {
  record(http.get(`${BASE}${org}/orders`, owner), 'org_orders', 200, page(50));
}

export function attendees() {
  const ev = pick(fixture.events);
  record(http.get(`${BASE}${org}/events/${ev.id}/attendees`, owner), 'attendees', 200, page(50));
}

export function ledger() {
  record(
    http.get(`${BASE}${org}/ledger`, owner),
    'ledger',
    200,
    (b) => page(50)(b) && typeof b.summary?.gross_cents === 'number' && typeof b.summary?.net_cents === 'number',
  );
}

export function orderCreate() {
  const b = buyer();
  const ev = pick(fixture.events);
  const res = http.post(
    `${BASE}/api/events/${ev.id}/orders`,
    JSON.stringify({ items: [{ ticket_type_id: ev.general, quantity: 1 }] }),
    asBuyer(b, { 'content-type': 'application/json', 'idempotency-key': `bench-${__VU}-${__ITER}-${Date.now()}` }),
  );
  record(res, 'order_create', 201, (x) => x.order?.status === 'pending' && Array.isArray(x.tickets));
}

// ---- summary --------------------------------------------------------------------------------------------------

const ms = (v) => (v === undefined ? '-' : `${v.toFixed(1)}`);

export function handleSummary(data) {
  const rows = ROUTES.map(([route]) => {
    const d = data.metrics[`http_req_duration{route:${route},expected_response:true}`];
    const u = data.metrics[`unexpected_responses{route:${route}}`];
    const v = d?.values ?? {};
    const p95 = v['p(95)'];
    return {
      route,
      ok: v.count ?? 0,
      unexpected: u?.values?.count ?? 0,
      med_ms: v.med,
      p95_ms: p95,
      p99_ms: v['p(99)'],
      max_ms: v.max,
      pass: p95 !== undefined && p95 < 500 && (u?.values?.count ?? 0) === 0,
    };
  });
  const byStatus = {};
  for (const [name, m] of Object.entries(data.metrics)) {
    const match = /^unexpected_responses\{(.*)\}$/.exec(name);
    if (match && match[1].includes('status:')) byStatus[match[1]] = m.values.count;
  }
  const checks = data.metrics.checks?.values ?? {};
  const failedThresholds = Object.entries(data.metrics)
    .filter(([, m]) => m.thresholds && Object.values(m.thresholds).some((t) => !t.ok))
    .map(([name]) => name);
  const result = {
    finished_at: new Date().toISOString(),
    vus: VUS,
    duration_s_per_route: DURATION_S,
    routes: rows,
    unexpected_by_status: byStatus,
    checks: { passes: checks.passes ?? 0, fails: checks.fails ?? 0 },
    failed_thresholds: failedThresholds,
    pass: failedThresholds.length === 0,
  };

  const lines = [
    '',
    `SPEC:347 benchmark: ${VUS} concurrent clients, ${DURATION_S}s per route, default limit`,
    'route           ok      unexpected   med ms   p95 ms   p99 ms   max ms   p95<500',
    ...rows.map(
      (r) =>
        `${r.route.padEnd(15)} ${String(r.ok).padStart(6)}  ${String(r.unexpected).padStart(10)}  ${ms(r.med_ms).padStart(7)}  ${ms(r.p95_ms).padStart(7)}  ${ms(r.p99_ms).padStart(7)}  ${ms(r.max_ms).padStart(7)}   ${r.pass ? 'PASS' : 'FAIL'}`,
    ),
    `checks: ${result.checks.passes} passed, ${result.checks.fails} failed`,
    `unexpected responses by route/status: ${JSON.stringify(byStatus)}`,
    `result: ${result.pass ? 'PASS' : `FAIL (${failedThresholds.join(', ')})`}`,
    '',
  ];
  return {
    stdout: lines.join('\n'),
    [__ENV.SUMMARY || '/bench/summary.json']: JSON.stringify(result, null, 2),
  };
}
