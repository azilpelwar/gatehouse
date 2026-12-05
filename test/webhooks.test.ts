import { createHmac } from 'node:crypto';
import http from 'node:http';
import net from 'node:net';
import type { AddressInfo } from 'node:net';
import type { FastifyInstance, LightMyRequestResponse } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { loadConfig } from '../src/config.js';
import { pool, withTransaction } from '../src/db/pool.js';
import { claimDue, markStarted, recordAttempt, type ClaimedDelivery } from '../src/modules/webhooks/repo.js';
import { sendOnce } from '../src/modules/webhooks/sender.js';
import { emit } from '../src/modules/webhooks/service.js';
import { isBlockedAddress, type ResolvedAddress, type Resolver } from '../src/modules/webhooks/ssrf.js';
import { authHeader, createTestApp } from './helpers/app.js';
import { createUser } from './helpers/auth.js';
import { resetDb } from './helpers/db.js';

const ISO_Z = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const UNKNOWN_ID = '00000000-0000-4000-8000-000000000000';
const RETRY_BASE = 0.1; // seconds: waits 0.1, 0.2, 0.4, 0.8

// --- Fake DNS: tests never touch real DNS. Names not listed fail to resolve. -------------------------------------
const dns = new Map<string, ResolvedAddress[]>([
  ['public.example.test', [{ address: '93.184.216.34', family: 4 }]],
  ['public6.example.test', [{ address: '2606:2800:220:1:248:1893:25c8:1946', family: 6 }]],
  ['private.example.test', [{ address: '10.0.0.5', family: 4 }]],
  ['mapped.example.test', [{ address: '::ffff:169.254.169.254', family: 6 }]],
  [
    'multi.example.test',
    [
      { address: '93.184.216.34', family: 4 },
      { address: '127.0.0.1', family: 4 },
    ],
  ],
]);
const resolverCalls: string[] = [];
/** Optional per-host DNS delay (ms), evaluated on each lookup. */
const dnsDelay = new Map<string, () => number>();
const resolver: Resolver = async (host) => {
  resolverCalls.push(host);
  const delay = dnsDelay.get(host)?.() ?? 0;
  if (delay > 0) await new Promise((r) => setTimeout(r, delay));
  const a = dns.get(host);
  if (!a) throw Object.assign(new Error(`ENOTFOUND ${host}`), { code: 'ENOTFOUND' });
  return a;
};

// --- Local receiver: each test uses its own path and decides how to answer each hit. ------------------------------
type Hit = { path: string; headers: http.IncomingHttpHeaders; body: string; at: number };
type Answer = { status: number; delayMs?: number; headers?: Record<string, string> };
const hits: Hit[] = [];
const behaviours = new Map<string, (n: number) => Answer>();
let receiver: http.Server;
let receiverBase: string;

function hitsFor(path: string): Hit[] {
  return hits.filter((h) => h.path === path);
}

async function waitFor<T>(fn: () => Promise<T | undefined> | T | undefined, timeoutMs = 5_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const v = await fn();
    if (v !== undefined && v !== false) return v;
    if (Date.now() > deadline) throw new Error('waitFor timed out');
    await new Promise((r) => setTimeout(r, 25));
  }
}
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

let app: FastifyInstance; // allowed hosts include the receiver; worker on, fast
let strictApp: FastifyInstance; // no allowed hosts, worker off: for the SSRF registration checks

beforeAll(async () => {
  await resetDb();
  receiver = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      const path = req.url ?? '';
      hits.push({ path, headers: req.headers, body: Buffer.concat(chunks).toString('utf8'), at: Date.now() });
      const answer: Answer = (behaviours.get(path) ?? (() => ({ status: 200 })))(hitsFor(path).length);
      const send = () => {
        if (!res.destroyed) res.writeHead(answer.status, answer.headers ?? {}).end('ok');
      };
      if (answer.delayMs) setTimeout(send, answer.delayMs);
      else send();
    });
  });
  await new Promise<void>((r) => receiver.listen(0, '127.0.0.1', r));
  receiverBase = `http://127.0.0.1:${(receiver.address() as AddressInfo).port}`;

  app = await createTestApp({
    config: {
      webhookAllowedHosts: ['127.0.0.1', 'hooks.allowed.test', 'pin.example.test', 'slowdns.example.test'],
      webhookRetryBaseSeconds: RETRY_BASE,
      webhookPollIntervalMs: 25,
      webhookTimeoutMs: 400,
    },
    webhookResolver: resolver,
  });
  await app.ready();
  strictApp = await createTestApp({
    config: { webhookAllowedHosts: [], webhookWorkerEnabled: false },
    webhookResolver: resolver,
  });
  await strictApp.ready();
});

afterAll(async () => {
  await app.close();
  await strictApp.close();
  receiver.closeAllConnections();
  await new Promise((r) => receiver.close(r));
  await pool.end();
});

function expectError(res: LightMyRequestResponse, status: number, code: string) {
  expect(res.statusCode, res.body).toBe(status);
  const body = res.json();
  expect(Object.keys(body)).toEqual(['error']);
  expect(Object.keys(body.error).sort()).toEqual(['code', 'message']);
  expect(body.error.code).toBe(code);
}

let slugN = 0;
async function setupOrg() {
  const owner = await createUser(app);
  const staff = await createUser(app);
  const outsider = await createUser(app);
  slugN++;
  const res = await app.inject({
    method: 'POST',
    url: '/api/orgs',
    headers: authHeader(owner.token),
    payload: { name: 'Hooks Inc', slug: `hooks-${process.pid}-${Date.now().toString(36)}-${slugN}` },
  });
  const orgId = (res.json() as { org: { id: string } }).org.id;
  await app.inject({
    method: 'POST',
    url: `/api/orgs/${orgId}/members`,
    headers: authHeader(owner.token),
    payload: { email: staff.user.email, role: 'staff' },
  });
  return { orgId, owner: owner.token, staff: staff.token, outsider: outsider.token };
}

type Org = Awaited<ReturnType<typeof setupOrg>>;
type Webhook = { id: string; org_id: string; url: string; events: string[]; created_at: string };

const create = (a: FastifyInstance, orgId: string, token: string | undefined, payload: unknown) =>
  a.inject({
    method: 'POST',
    url: `/api/orgs/${orgId}/webhooks`,
    headers: token ? authHeader(token) : {},
    payload: payload as object,
  });
const get = (url: string, token?: string) =>
  app.inject({ method: 'GET', url, headers: token ? authHeader(token) : {} });
const del = (orgId: string, webhookId: string, token?: string) =>
  app.inject({
    method: 'DELETE',
    url: `/api/orgs/${orgId}/webhooks/${webhookId}`,
    headers: token ? authHeader(token) : {},
  });

let pathN = 0;
async function hookOn(org: Org, events: string[] = ['order.paid']) {
  pathN++;
  const path = `/hook/${pathN}`;
  const res = await create(app, org.orgId, org.owner, { url: `${receiverBase}${path}`, events });
  expect(res.statusCode, res.body).toBe(201);
  const { webhook, secret } = res.json() as { webhook: Webhook; secret: string };
  return { path, webhook, secret };
}

// Events with no team: every owner webhook receives them (lead webhooks are covered in test/teams.test.ts).
const emitIn = (orgId: string, type: Parameters<typeof emit>[3], data: Record<string, unknown>) =>
  withTransaction((c) => emit(c, orgId, UNKNOWN_ID, type, data));

type Attempt = {
  id: string;
  webhook_id: string;
  event_id: string;
  event_type: string;
  attempt: number;
  status_code: number | null;
  created_at: string;
};
async function attempts(org: Org, webhookId: string): Promise<Attempt[]> {
  const res = await get(`/api/orgs/${org.orgId}/webhooks/${webhookId}/deliveries?limit=100`, org.owner);
  expect(res.statusCode, res.body).toBe(200);
  return (res.json() as { items: Attempt[] }).items;
}
async function deliveryStatus(webhookId: string): Promise<string[]> {
  const { rows } = await pool.query<{ status: string }>(
    'SELECT status FROM webhook_deliveries WHERE webhook_id = $1 ORDER BY created_at',
    [webhookId],
  );
  return rows.map((r) => r.status);
}

describe('POST /orgs/:orgId/webhooks', () => {
  let org: Org;
  beforeAll(async () => {
    org = await setupOrg();
  });

  it('creates a webhook and returns the secret once, with duplicate events removed', async () => {
    const res = await create(app, org.orgId, org.owner, {
      url: 'https://public.example.test/hooks?x=1',
      events: ['order.paid', 'event.cancelled', 'order.paid'],
    });
    expect(res.statusCode, res.body).toBe(201);
    const body = res.json();
    expect(Object.keys(body).sort()).toEqual(['secret', 'webhook']);
    expect(body.secret).toMatch(/^[0-9a-f]{64}$/);
    expect(Object.keys(body.webhook).sort()).toEqual(['created_at', 'events', 'id', 'org_id', 'url']);
    expect(body.webhook).toMatchObject({
      org_id: org.orgId,
      url: 'https://public.example.test/hooks?x=1',
      events: ['order.paid', 'event.cancelled'],
    });
    expect(body.webhook.id).toMatch(UUID);
    expect(body.webhook.created_at).toMatch(ISO_Z);
  });

  it('accepts every event type and an IPv6 public host', async () => {
    const res = await create(app, org.orgId, org.owner, {
      url: 'http://public6.example.test:8443/',
      events: ['order.paid', 'order.refunded', 'ticket.checked_in', 'waitlist.promoted', 'event.cancelled'],
    });
    expect(res.statusCode, res.body).toBe(201);
  });

  it('returns 401 without a token', async () => {
    expectError(
      await create(app, org.orgId, undefined, { url: 'https://public.example.test', events: ['order.paid'] }),
      401,
      'unauthenticated',
    );
  });

  it('returns 404 for a non-member, an unknown org and a malformed org id', async () => {
    const payload = { url: 'https://public.example.test', events: ['order.paid'] };
    expectError(await create(app, org.orgId, org.outsider, payload), 404, 'not_found');
    expectError(await create(app, UNKNOWN_ID, org.owner, payload), 404, 'not_found');
    expectError(await create(app, 'not-a-uuid', org.owner, payload), 404, 'not_found');
  });

  it('returns 403 for staff, even with an invalid body (403 before 400)', async () => {
    expectError(
      await create(app, org.orgId, org.staff, { url: 'https://public.example.test', events: ['order.paid'] }),
      403,
      'forbidden',
    );
    expectError(await create(app, org.orgId, org.staff, { url: 'ftp://x' }), 403, 'forbidden');
  });

  it.each([
    ['ftp scheme', { url: 'ftp://public.example.test/x', events: ['order.paid'] }],
    ['javascript scheme', { url: 'javascript:alert(1)', events: ['order.paid'] }],
    ['file scheme', { url: 'file:///etc/passwd', events: ['order.paid'] }],
    ['not a URL', { url: 'hooks.example.com/x', events: ['order.paid'] }],
    ['credentials in URL', { url: 'https://user:pw@public.example.test/', events: ['order.paid'] }],
    ['URL over 2,048 chars', { url: `https://public.example.test/${'a'.repeat(2030)}`, events: ['order.paid'] }],
    ['URL not a string', { url: 42, events: ['order.paid'] }],
    ['missing url', { events: ['order.paid'] }],
    ['missing events', { url: 'https://public.example.test' }],
    ['empty events', { url: 'https://public.example.test', events: [] }],
    ['unknown event type', { url: 'https://public.example.test', events: ['order.created'] }],
    ['events not an array', { url: 'https://public.example.test', events: 'order.paid' }],
    ['unexpected field', { url: 'https://public.example.test', events: ['order.paid'], secret: 'mine' }],
    ['unresolvable host', { url: 'https://nope.example.test', events: ['order.paid'] }],
  ])('returns 400 for %s', async (_name, payload) => {
    expectError(await create(app, org.orgId, org.owner, payload), 400, 'validation_error');
  });

  it.each([
    'http://127.0.0.1/x',
    'http://127.1.2.3:8080/x',
    'http://localhost/x',
    'http://LOCALHOST:3000/x',
    'http://api.localhost/x',
    'http://10.0.0.1/x',
    'http://172.16.0.1/x',
    'http://192.168.1.1/x',
    'http://100.64.0.1/x',
    'http://169.254.169.254/latest/meta-data',
    'http://metadata.google.internal/computeMetadata/v1',
    'http://0.0.0.0/x',
    'http://0/x',
    'http://2130706433/x', // 127.0.0.1 as a decimal integer
    'http://0x7f.1/x', // 127.0.0.1 in hex shorthand
    'http://[::1]/x',
    'http://[::]/x',
    'http://[::ffff:127.0.0.1]/x',
    'http://[::ffff:a9fe:a9fe]/x', // 169.254.169.254 mapped, hex form
    'http://[fd00:ec2::254]/x', // AWS IPv6 metadata
    'http://[fe80::1]/x',
    'http://224.0.0.1/x',
    'http://255.255.255.255/x',
    'https://private.example.test/x', // name → 10.0.0.5
    'https://mapped.example.test/x', // name → ::ffff:169.254.169.254
    'https://multi.example.test/x', // one public and one loopback address: blocked
  ])('rejects %s with 400', async (url) => {
    expectError(
      await create(strictApp, org.orgId, org.owner, { url, events: ['order.paid'] }),
      400,
      'validation_error',
    );
  });

  it('exempts WEBHOOK_ALLOWED_HOSTS hosts, matched case-insensitively and without resolving them', async () => {
    // hooks.allowed.test is not in the fake DNS: registration must not need it to resolve.
    const res = await create(app, org.orgId, org.owner, {
      url: 'http://HOOKS.Allowed.TEST:9000/in',
      events: ['order.paid'],
    });
    expect(res.statusCode, res.body).toBe(201);
    // Exact match only: a subdomain of an allowed host is not allowed.
    const sub = await create(app, org.orgId, org.owner, {
      url: 'http://x.hooks.allowed.test/in',
      events: ['order.paid'],
    });
    expectError(sub, 400, 'validation_error');
    // The env list is trimmed and lowercased.
    const cfg = loadConfig({ DATABASE_URL: 'postgres://x', WEBHOOK_ALLOWED_HOSTS: ' Hooks.Allowed.Test , receiver ' });
    expect(cfg.webhookAllowedHosts).toEqual(['hooks.allowed.test', 'receiver']);
    expect(cfg.webhookTimeoutMs).toBe(5_000);
  });
});

describe('isBlockedAddress', () => {
  it.each([
    ['8.8.8.8', false],
    ['93.184.216.34', false],
    ['2606:4700:4700::1111', false],
    ['::ffff:8.8.8.8', false],
    ['::7f00:1', true], // IPv4-compatible loopback
    ['2002:7f00:1::', true], // 6to4 wrapping 127.0.0.1
    ['2001::1', true], // Teredo
    ['fd00:ec2::254', true],
    ['127.0.0.1', true],
    ['::ffff:7f00:1', true],
    ['0:0:0:0:0:ffff:10.1.2.3', true],
    ['::ffff:192.168.0.1', true],
    ['64:ff9b::a9fe:a9fe', true],
    ['fe80::1%en0', true],
    ['not-an-ip', true],
  ])('%s → %s', (addr, expected) => {
    expect(isBlockedAddress(addr)).toBe(expected);
  });
});

describe('GET /orgs/:orgId/webhooks', () => {
  it('lists live webhooks oldest first without secrets, paginated', async () => {
    const org = await setupOrg();
    const a = await hookOn(org);
    const b = await hookOn(org, ['event.cancelled']);
    const p1 = await get(`/api/orgs/${org.orgId}/webhooks?limit=1`, org.owner);
    expect(p1.statusCode).toBe(200);
    const page1 = p1.json();
    expect(page1.items).toEqual([a.webhook]);
    expect(page1.next_cursor).toEqual(expect.any(String));
    expect(p1.body).not.toContain(a.secret);
    const p2 = await get(`/api/orgs/${org.orgId}/webhooks?limit=1&cursor=${page1.next_cursor}`, org.owner);
    expect(p2.json()).toEqual({ items: [b.webhook], next_cursor: null });
  });

  it('returns 401 / 404 / 403 in that order', async () => {
    const org = await setupOrg();
    expectError(await get(`/api/orgs/${org.orgId}/webhooks`), 401, 'unauthenticated');
    expectError(await get(`/api/orgs/${org.orgId}/webhooks`, org.outsider), 404, 'not_found');
    expectError(await get(`/api/orgs/${org.orgId}/webhooks`, org.staff), 403, 'forbidden');
  });

  it('rejects a bad limit and a cursor from another list', async () => {
    const org = await setupOrg();
    expectError(await get(`/api/orgs/${org.orgId}/webhooks?limit=0`, org.owner), 400, 'validation_error');
    const other = await setupOrg();
    await hookOn(other);
    await hookOn(other);
    const cursor = (await get(`/api/orgs/${other.orgId}/webhooks?limit=1`, other.owner)).json().next_cursor;
    expectError(await get(`/api/orgs/${org.orgId}/webhooks?cursor=${cursor}`, org.owner), 400, 'validation_error');
  });
});

describe('DELETE /orgs/:orgId/webhooks/:webhookId', () => {
  it('deletes: 204, then gone from the list, deliveries 404, a second delete 404', async () => {
    const org = await setupOrg();
    const { webhook } = await hookOn(org);
    const res = await del(org.orgId, webhook.id, org.owner);
    expect(res.statusCode).toBe(204);
    expect(res.body).toBe('');
    expect((await get(`/api/orgs/${org.orgId}/webhooks`, org.owner)).json().items).toEqual([]);
    expectError(await get(`/api/orgs/${org.orgId}/webhooks/${webhook.id}/deliveries`, org.owner), 404, 'not_found');
    expectError(await del(org.orgId, webhook.id, org.owner), 404, 'not_found');
  });

  it('returns 401, 404 (non-member, unknown, malformed, other org) and 403 (staff)', async () => {
    const org = await setupOrg();
    const other = await setupOrg();
    const { webhook } = await hookOn(org);
    const { webhook: foreign } = await hookOn(other);
    expectError(await del(org.orgId, webhook.id), 401, 'unauthenticated');
    expectError(await del(org.orgId, webhook.id, org.outsider), 404, 'not_found');
    expectError(await del(org.orgId, UNKNOWN_ID, org.owner), 404, 'not_found');
    expectError(await del(org.orgId, 'nope', org.owner), 404, 'not_found');
    expectError(await del(org.orgId, foreign.id, org.owner), 404, 'not_found');
    expectError(await del(org.orgId, webhook.id, org.staff), 403, 'forbidden');
    // Still there.
    expect((await get(`/api/orgs/${org.orgId}/webhooks`, org.owner)).json().items).toHaveLength(1);
  });
});

describe('GET /orgs/:orgId/webhooks/:webhookId/deliveries', () => {
  it('returns 401 / 404 / 403, and 404 for another org’s webhook', async () => {
    const org = await setupOrg();
    const other = await setupOrg();
    const { webhook } = await hookOn(org);
    const { webhook: foreign } = await hookOn(other);
    const url = `/api/orgs/${org.orgId}/webhooks/${webhook.id}/deliveries`;
    expectError(await get(url), 401, 'unauthenticated');
    expectError(await get(url, org.outsider), 404, 'not_found');
    expectError(await get(url, org.staff), 403, 'forbidden');
    expectError(await get(`/api/orgs/${org.orgId}/webhooks/${foreign.id}/deliveries`, org.owner), 404, 'not_found');
    expect((await get(url, org.owner)).json()).toEqual({ items: [], next_cursor: null });
    expectError(await get(`/api/orgs/${org.orgId}/webhooks/${UNKNOWN_ID}/deliveries`, org.owner), 404, 'not_found');
    expectError(await get(`/api/orgs/${org.orgId}/webhooks/nope/deliveries`, org.owner), 404, 'not_found');
  });

  it('paginates attempts oldest first; a cursor from another webhook is rejected', async () => {
    const org = await setupOrg();
    const { path, webhook } = await hookOn(org);
    const other = await hookOn(org);
    behaviours.set(path, (n) => ({ status: n < 3 ? 500 : 200 }));
    await emitIn(org.orgId, 'order.paid', { order: {} });
    await waitFor(async () => ((await attempts(org, webhook.id)).length === 3 ? true : undefined));
    const base = `/api/orgs/${org.orgId}/webhooks/${webhook.id}/deliveries`;
    const p1 = (await get(`${base}?limit=2`, org.owner)).json();
    expect(p1.items.map((a: Attempt) => a.attempt)).toEqual([1, 2]);
    const p2 = (await get(`${base}?limit=2&cursor=${p1.next_cursor}`, org.owner)).json();
    expect(p2.items.map((a: Attempt) => [a.attempt, a.status_code])).toEqual([[3, 200]]);
    expect(p2.next_cursor).toBeNull();
    const foreign = `/api/orgs/${org.orgId}/webhooks/${other.webhook.id}/deliveries?cursor=${p1.next_cursor}`;
    expectError(await get(foreign, org.owner), 400, 'validation_error');
  });
});

describe('webhook cap', () => {
  it('allows 50 live webhooks per org, rejects the 51st with 400, and counts only live ones', async () => {
    const org = await setupOrg();
    const ids: string[] = [];
    for (let i = 0; i < 50; i++) {
      const res = await create(app, org.orgId, org.owner, {
        url: `https://public.example.test/${i}`,
        events: ['order.paid'],
      });
      expect(res.statusCode, res.body).toBe(201);
      ids.push(res.json().webhook.id);
    }
    const over = await create(app, org.orgId, org.owner, {
      url: 'https://public.example.test/x',
      events: ['order.paid'],
    });
    expectError(over, 400, 'validation_error');
    expect((await del(org.orgId, ids[0]!, org.owner)).statusCode).toBe(204);
    const again = await create(app, org.orgId, org.owner, {
      url: 'https://public.example.test/y',
      events: ['order.paid'],
    });
    expect(again.statusCode).toBe(201);
    // Parallel creates past the cap: the org lock counts them one at a time.
    const burst = await Promise.all(
      Array.from({ length: 5 }, (_, i) =>
        create(app, org.orgId, org.owner, { url: `https://public.example.test/b${i}`, events: ['order.paid'] }),
      ),
    );
    expect(burst.every((r) => r.statusCode === 400)).toBe(true);
    const { rows } = await pool.query<{ n: number }>(
      'SELECT count(*)::int AS n FROM webhooks WHERE org_id = $1 AND deleted_at IS NULL',
      [org.orgId],
    );
    expect(rows[0]!.n).toBe(50);
  });
});

describe('delivery', () => {
  it('POSTs the signed body {id, type, created_at, data} without ticket codes', async () => {
    const org = await setupOrg();
    const { path, webhook, secret } = await hookOn(org, ['ticket.checked_in']);
    const ticket = { id: UNKNOWN_ID, code: 'SECRET-CODE', status: 'checked_in', nested: [{ code: 'x', keep: 1 }] };
    const eventId = await emitIn(org.orgId, 'ticket.checked_in', { ticket });
    const [hit] = await waitFor(() => (hitsFor(path).length ? hitsFor(path) : undefined));
    const body = JSON.parse(hit!.body);
    expect(Object.keys(body)).toEqual(['id', 'type', 'created_at', 'data']);
    expect(body).toEqual({
      id: eventId,
      type: 'ticket.checked_in',
      created_at: expect.stringMatching(ISO_Z),
      data: { ticket: { id: UNKNOWN_ID, status: 'checked_in', nested: [{ keep: 1 }] } },
    });
    expect(hit!.body).not.toContain('SECRET-CODE');
    expect(hit!.headers['content-type']).toBe('application/json');
    const ts = hit!.headers['x-gatehouse-timestamp'] as string;
    expect(ts).toMatch(/^\d{10}$/); // seconds, not ms
    expect(Math.abs(Number(ts) - Date.now() / 1000)).toBeLessThan(10);
    const expected = createHmac('sha256', secret).update(`${ts}.${hit!.body}`).digest('hex');
    expect(hit!.headers['x-gatehouse-signature']).toBe(`sha256=${expected}`);

    const list = await waitFor(async () => {
      const items = await attempts(org, webhook.id);
      return items.length ? items : undefined;
    });
    expect(list).toEqual([
      {
        id: expect.stringMatching(UUID),
        webhook_id: webhook.id,
        event_id: eventId,
        event_type: 'ticket.checked_in',
        attempt: 1,
        status_code: 200,
        created_at: expect.stringMatching(ISO_Z),
      },
    ]);
  });

  it('only delivers to webhooks of that org subscribed to that type', async () => {
    const org = await setupOrg();
    const other = await setupOrg();
    const paid = await hookOn(org, ['order.paid']);
    const cancelled = await hookOn(org, ['event.cancelled']);
    const foreign = await hookOn(other, ['order.paid']);
    await emitIn(org.orgId, 'order.paid', { order: { id: UNKNOWN_ID } });
    await waitFor(() => hitsFor(paid.path).length === 1);
    await sleep(150);
    expect(hitsFor(cancelled.path)).toHaveLength(0);
    expect(hitsFor(foreign.path)).toHaveLength(0);
  });

  it('writes nothing when the org has no subscriber, and nothing is sent if the action rolls back', async () => {
    const org = await setupOrg();
    expect(await emitIn(org.orgId, 'order.paid', { order: {} })).toBeNull();
    const { path } = await hookOn(org);
    await expect(
      withTransaction(async (c) => {
        await emit(c, org.orgId, UNKNOWN_ID, 'order.paid', { order: {} });
        throw new Error('action failed');
      }),
    ).rejects.toThrow('action failed');
    await sleep(200);
    expect(hitsFor(path)).toHaveLength(0);
  });

  it('retries after a 500 with backoff and the same id and body, then stops on 200', async () => {
    const org = await setupOrg();
    const { path, webhook, secret } = await hookOn(org);
    behaviours.set(path, (n) => ({ status: n === 1 ? 500 : 200 }));
    const eventId = await emitIn(org.orgId, 'order.paid', { order: { id: UNKNOWN_ID } });
    const [first, second] = await waitFor(() => (hitsFor(path).length >= 2 ? hitsFor(path) : undefined));
    expect(second!.at - first!.at).toBeGreaterThanOrEqual(RETRY_BASE * 1000 - 20);
    expect(second!.body).toBe(first!.body);
    expect(JSON.parse(second!.body).id).toBe(eventId);
    // Each attempt signs with its own timestamp.
    const ts = second!.headers['x-gatehouse-timestamp'] as string;
    expect(second!.headers['x-gatehouse-signature']).toBe(
      `sha256=${createHmac('sha256', secret).update(`${ts}.${second!.body}`).digest('hex')}`,
    );
    const list = await waitFor(async () => {
      const items = await attempts(org, webhook.id);
      return items.length === 2 ? items : undefined;
    });
    expect(list.map((a) => [a.attempt, a.status_code])).toEqual([
      [1, 500],
      [2, 200],
    ]);
    await sleep(300);
    expect(hitsFor(path)).toHaveLength(2);
    expect(await deliveryStatus(webhook.id)).toEqual(['succeeded']);
  });

  it('makes at most 5 attempts with doubling waits, then gives up', async () => {
    const org = await setupOrg();
    const { path, webhook } = await hookOn(org);
    behaviours.set(path, () => ({ status: 503 }));
    await emitIn(org.orgId, 'order.paid', { order: {} });
    const got = await waitFor(() => (hitsFor(path).length >= 5 ? hitsFor(path) : undefined), 8_000);
    const gaps = got.slice(1).map((h, i) => h.at - got[i]!.at);
    gaps.forEach((gap, i) => expect(gap).toBeGreaterThanOrEqual(RETRY_BASE * 1000 * 2 ** i - 20));
    expect(gaps[3]!).toBeGreaterThan(gaps[0]!); // grows
    await waitFor(async () => (await deliveryStatus(webhook.id))[0] === 'failed');
    await sleep(RETRY_BASE * 1000 * 2 ** 5);
    expect(hitsFor(path)).toHaveLength(5);
    expect((await attempts(org, webhook.id)).map((a) => a.attempt)).toEqual([1, 2, 3, 4, 5]);
  });

  it('treats a redirect as a failure and does not follow it', async () => {
    const org = await setupOrg();
    const { path, webhook } = await hookOn(org);
    const target = `${path}-target`;
    behaviours.set(path, (n) =>
      n === 1 ? { status: 302, headers: { location: `${receiverBase}${target}` } } : { status: 200 },
    );
    await emitIn(org.orgId, 'order.paid', { order: {} });
    const list = await waitFor(async () => {
      const items = await attempts(org, webhook.id);
      return items.length === 2 ? items : undefined;
    });
    expect(list.map((a) => a.status_code)).toEqual([302, 200]);
    expect(hitsFor(target)).toHaveLength(0);
  });

  it('treats no response within the timeout as a failure with status_code null', async () => {
    const org = await setupOrg();
    const { path, webhook } = await hookOn(org);
    behaviours.set(path, (n) => (n === 1 ? { status: 200, delayMs: 1_500 } : { status: 200 }));
    await emitIn(org.orgId, 'order.paid', { order: {} });
    const list = await waitFor(async () => {
      const items = await attempts(org, webhook.id);
      return items.length === 2 ? items : undefined;
    });
    expect(list.map((a) => a.status_code)).toEqual([null, 200]);
  });

  it('a receiver that hangs does not delay other webhooks: attempts run concurrently across polls (redteam)', async () => {
    // Before the fix the worker awaited a whole batch before polling again, so one receiver taking the full
    // timeout pushed every other webhook's due retry back by that timeout (observed: a 1 s retry arriving after 5 s).
    const org = await setupOrg();
    const slow = await hookOn(org);
    const fast = await hookOn(org);
    behaviours.set(slow.path, () => ({ status: 200, delayMs: 1_500 })); // always beyond the 400 ms timeout
    behaviours.set(fast.path, (n) => ({ status: n === 1 ? 500 : 200 }));
    const t0 = Date.now();
    await emitIn(org.orgId, 'order.paid', { order: {} });
    const [first] = await waitFor(() => (hitsFor(fast.path).length >= 1 ? hitsFor(fast.path) : undefined));
    expect(first!.at - t0).toBeLessThan(300);
    const [, second] = await waitFor(() => (hitsFor(fast.path).length >= 2 ? hitsFor(fast.path) : undefined));
    const gap = second!.at - first!.at;
    expect(gap).toBeGreaterThanOrEqual(RETRY_BASE * 1000 - 20);
    expect(gap).toBeLessThan(RETRY_BASE * 1000 + 250); // not held back by the slow receiver's 400 ms timeout
    expect(hitsFor(slow.path).length).toBeGreaterThanOrEqual(1);
    behaviours.set(slow.path, () => ({ status: 200 })); // let its remaining retries succeed in the background
  });

  it('records status_code null when the receiver is unreachable', async () => {
    const org = await setupOrg();
    const closed = http.createServer();
    await new Promise<void>((r) => closed.listen(0, '127.0.0.1', r));
    const port = (closed.address() as AddressInfo).port;
    await new Promise((r) => closed.close(r));
    const res = await create(app, org.orgId, org.owner, { url: `http://127.0.0.1:${port}/x`, events: ['order.paid'] });
    const webhook = res.json().webhook as Webhook;
    await emitIn(org.orgId, 'order.paid', { order: {} });
    const list = await waitFor(async () => {
      const items = await attempts(org, webhook.id);
      return items.length ? items : undefined;
    });
    expect(list[0]!.status_code).toBeNull();
    await del(org.orgId, webhook.id, org.owner);
  });

  it('stops pending deliveries when the webhook is deleted', async () => {
    const org = await setupOrg();
    const { path, webhook } = await hookOn(org);
    behaviours.set(path, () => ({ status: 500 }));
    await emitIn(org.orgId, 'order.paid', { order: {} });
    await waitFor(
      async () =>
        (await pool.query('SELECT 1 FROM webhook_attempts WHERE webhook_id = $1', [webhook.id])).rowCount === 1,
    );
    // Pause the worker so the retry (due 100 ms later) can't be claimed before the DELETE lands.
    await app.webhookWorker.stop();
    try {
      expect((await del(org.orgId, webhook.id, org.owner)).statusCode).toBe(204);
    } finally {
      app.webhookWorker.start();
    }
    await sleep(RETRY_BASE * 1000 * 4);
    expect(hitsFor(path)).toHaveLength(1);
    expect(await deliveryStatus(webhook.id)).toEqual(['cancelled']);
  });

  it('cancels, without sending, a delivery fanned out to a webhook deleted at the same moment', async () => {
    const org = await setupOrg();
    const { path, webhook } = await hookOn(org);
    await app.webhookWorker.stop();
    try {
      await emitIn(org.orgId, 'order.paid', { order: {} });
      // The race: the delete committed after emit read the subscribers, so its cancel missed this delivery.
      await pool.query('UPDATE webhooks SET deleted_at = clock_timestamp() WHERE id = $1', [webhook.id]);
    } finally {
      app.webhookWorker.start();
    }
    await waitFor(async () => ((await deliveryStatus(webhook.id))[0] === 'cancelled' ? true : undefined));
    expect(hitsFor(path)).toHaveLength(0);
  });

  it('stops after 5 attempts even when the receiver answers with an impossible status (999)', async () => {
    const org = await setupOrg();
    let hitsRaw = 0;
    const raw = net.createServer((sock) => {
      sock.once('data', () => {
        hitsRaw++;
        sock.end('HTTP/1.1 999 Weird\r\nContent-Length: 0\r\nConnection: close\r\n\r\n');
      });
    });
    await new Promise<void>((r) => raw.listen(0, '127.0.0.1', r));
    try {
      const port = (raw.address() as AddressInfo).port;
      const res = await create(app, org.orgId, org.owner, {
        url: `http://127.0.0.1:${port}/x`,
        events: ['order.paid'],
      });
      const webhook = res.json().webhook as Webhook;
      await emitIn(org.orgId, 'order.paid', { order: {} });
      await waitFor(async () => ((await deliveryStatus(webhook.id))[0] === 'failed' ? true : undefined), 8_000);
      await sleep(RETRY_BASE * 1000 * 4);
      expect(hitsRaw).toBe(5);
      expect((await attempts(org, webhook.id)).map((a) => [a.attempt, a.status_code])).toEqual([
        [1, null],
        [2, null],
        [3, null],
        [4, null],
        [5, null],
      ]);
    } finally {
      await new Promise((r) => raw.close(r));
    }
  });

  it('connects to the vetted address with one DNS lookup per attempt (pinned, no second resolution)', async () => {
    const org = await setupOrg();
    const port = (receiver.address() as AddressInfo).port;
    // System DNS can't resolve .test: a hit proves the socket used the address our resolver returned.
    dns.set('pin.example.test', [{ address: '127.0.0.1', family: 4 }]);
    const res = await create(app, org.orgId, org.owner, {
      url: `http://pin.example.test:${port}/pinned`,
      events: ['order.paid'],
    });
    expect(res.statusCode, res.body).toBe(201);
    const before = resolverCalls.filter((h) => h === 'pin.example.test').length;
    expect(before).toBe(0); // allowed host: not resolved at registration
    await emitIn(org.orgId, 'order.paid', { order: {} });
    const [hit] = await waitFor(() => (hitsFor('/pinned').length ? hitsFor('/pinned') : undefined));
    expect(hit!.headers.host).toBe(`pin.example.test:${port}`);
    expect(resolverCalls.filter((h) => h === 'pin.example.test')).toHaveLength(1);
  });

  it('re-checks the host at delivery time: a name that now resolves to loopback is not called', async () => {
    const org = await setupOrg();
    const port = (receiver.address() as AddressInfo).port;
    dns.set('rebind.example.test', [{ address: '93.184.216.34', family: 4 }]);
    const res = await create(app, org.orgId, org.owner, {
      url: `http://rebind.example.test:${port}/rebind`,
      events: ['order.paid'],
    });
    expect(res.statusCode, res.body).toBe(201);
    const webhook = res.json().webhook as Webhook;
    dns.set('rebind.example.test', [{ address: '127.0.0.1', family: 4 }]);
    await emitIn(org.orgId, 'order.paid', { order: {} });
    const list = await waitFor(async () => {
      const items = await attempts(org, webhook.id);
      return items.length ? items : undefined;
    });
    expect(list[0]!.status_code).toBeNull();
    expect(hitsFor('/rebind')).toHaveLength(0);
    await del(org.orgId, webhook.id, org.owner);
  });
});

describe('exactly-once delivery', () => {
  it('delivers each of 30 concurrent actions exactly once with two workers running', async () => {
    const org = await setupOrg();
    const { path } = await hookOn(org);
    const second = await createTestApp({
      config: { webhookAllowedHosts: ['127.0.0.1'], webhookPollIntervalMs: 10, webhookRetryBaseSeconds: RETRY_BASE },
      webhookResolver: resolver,
    });
    await second.ready();
    try {
      const ids = await Promise.all(
        Array.from({ length: 30 }, (_, i) => emitIn(org.orgId, 'order.paid', { order: { n: i } })),
      );
      await waitFor(() => hitsFor(path).length >= 30);
      await sleep(200);
      const received = hitsFor(path).map((h) => JSON.parse(h.body).id as string);
      expect(received).toHaveLength(30);
      expect(new Set(received)).toEqual(new Set(ids));
    } finally {
      await second.close();
    }
  });

  it('crash before sending: the unused claim costs no attempt and leaves no history', async () => {
    const org = await setupOrg();
    const { path, webhook } = await hookOn(org);
    // Stop the running worker: the "app is down".
    await app.webhookWorker.stop();
    try {
      // A worker claims `crashed` and dies before connecting: its lease (0 s here) runs out.
      const crashed = await emitIn(org.orgId, 'order.paid', { order: { n: 2 } });
      const claimed = await claimDue(pool, 1, 0);
      expect(claimed.map((c) => JSON.parse(c.body).id)).toEqual([crashed]);
      expect(claimed[0]!.attempt).toBe(1);
      // `queued` was written while the app was down and never claimed.
      const queued = await emitIn(org.orgId, 'order.paid', { order: { n: 1 } });
      await sleep(150);
      expect(hitsFor(path)).toHaveLength(0);
      expect(await attempts(org, webhook.id)).toEqual([]);

      // "Restart": a fresh app with its own worker.
      const restarted = await createTestApp({
        config: { webhookAllowedHosts: ['127.0.0.1'], webhookPollIntervalMs: 10 },
        webhookResolver: resolver,
      });
      await restarted.ready();
      try {
        await waitFor(() => hitsFor(path).length >= 2);
        await sleep(150);
        expect(
          hitsFor(path)
            .map((h) => JSON.parse(h.body).id)
            .sort(),
        ).toEqual([queued, crashed].sort());
        const history = await attempts(org, webhook.id);
        expect(history.map((a) => [a.event_id, a.attempt, a.status_code]).sort()).toEqual(
          [
            [queued, 1, 200],
            [crashed, 1, 200],
          ].sort(),
        );
      } finally {
        await restarted.close();
      }
    } finally {
      app.webhookWorker.start();
    }
  });

  /**
   * Plays a worker that claims the delivery, persists "started", sends, and dies before saving the outcome. The lease
   * is short so recovery can run soon. Returns the dead worker's claim. The app's worker must be stopped.
   */
  async function crashAfterSending(eventId: string): Promise<ClaimedDelivery> {
    await pool.query(
      `UPDATE webhook_deliveries SET next_attempt_at = clock_timestamp() WHERE event_id = $1 AND status = 'pending'`,
      [eventId],
    );
    const [claim] = await claimDue(pool, 1, 0.3);
    expect(claim && JSON.parse(claim.body).id).toBe(eventId);
    const result = await sendOnce(
      claim!.url,
      claim!.secret,
      claim!.body,
      { allowedHosts: ['127.0.0.1'], resolve: resolver, timeoutMs: 2_000 },
      () => markStarted(pool, claim!),
    );
    expect(result).toMatchObject({ kind: 'done', started: true }); // receiver answered; nobody records it
    return claim!;
  }

  it('crash after the receiver got the request: recovery keeps attempt 1 with status null, retries with the same id', async () => {
    const org = await setupOrg();
    const { path, webhook } = await hookOn(org);
    await app.webhookWorker.stop();
    let dead: ClaimedDelivery;
    let eventId: string;
    try {
      eventId = (await emitIn(org.orgId, 'order.paid', { order: { n: 1 } }))!;
      dead = await crashAfterSending(eventId);
      expect(hitsFor(path)).toHaveLength(1);
      // Lease still live: nothing recovered or re-sent yet, and no history row.
      expect(await attempts(org, webhook.id)).toEqual([]);
    } finally {
      app.webhookWorker.start();
    }
    const history = await waitFor(async () => {
      const items = await attempts(org, webhook.id);
      return items.length === 2 ? items : undefined;
    });
    expect(history.map((a) => [a.event_id, a.attempt, a.status_code])).toEqual([
      [eventId, 1, null],
      [eventId, 2, 200],
    ]);
    // Same logical event on both sends.
    expect(hitsFor(path).map((h) => JSON.parse(h.body).id)).toEqual([eventId, eventId]);
    // Normal retry schedule after the recovered attempt: base × 2^0.
    const gap = Date.parse(history[1]!.created_at) - Date.parse(history[0]!.created_at);
    expect(gap).toBeGreaterThanOrEqual(RETRY_BASE * 1000 - 20);
    expect(await deliveryStatus(webhook.id)).toEqual(['succeeded']);

    // Stale-lease protection: the dead worker coming back can neither start nor record anything.
    expect(await markStarted(pool, dead)).toBe(false);
    expect(await recordAttempt(pool, dead, { succeeded: true, statusCode: 200, error: null }, true, RETRY_BASE)).toBe(
      false,
    );
    expect((await attempts(org, webhook.id)).map((a) => a.status_code)).toEqual([null, 200]);
  });

  it('crash on attempt 5: recovery records it with status null and the delivery fails with no 6th send', async () => {
    const org = await setupOrg();
    const { path, webhook } = await hookOn(org);
    behaviours.set(path, () => ({ status: 500 }));
    const eventId = (await emitIn(org.orgId, 'order.paid', { order: {} }))!;
    await waitFor(async () => ((await attempts(org, webhook.id)).length === 4 ? true : undefined), 8_000);
    await app.webhookWorker.stop(); // the 5th is due 0.8 s after the 4th: stop before it is claimed
    try {
      expect(hitsFor(path)).toHaveLength(4);
      const dead = await crashAfterSending(eventId);
      expect(dead.attempt).toBe(5);
      expect(hitsFor(path)).toHaveLength(5);
    } finally {
      app.webhookWorker.start();
    }
    await waitFor(async () => ((await deliveryStatus(webhook.id))[0] === 'failed' ? true : undefined));
    await sleep(RETRY_BASE * 1000 * 2 ** 4 + 200);
    expect(hitsFor(path)).toHaveLength(5);
    expect((await attempts(org, webhook.id)).map((a) => [a.attempt, a.status_code])).toEqual([
      [1, 500],
      [2, 500],
      [3, 500],
      [4, 500],
      [5, null],
    ]);
    const { rows } = await pool.query('SELECT attempts, in_flight FROM webhook_deliveries WHERE webhook_id = $1', [
      webhook.id,
    ]);
    expect(rows).toEqual([{ attempts: 5, in_flight: false }]);
  });
});

describe('attempt deadline', () => {
  // One budget from the start of DNS to the response headers. Each step alone fits; both together do not.
  const BUDGET = 600;
  const STEP = 350;
  let srv: http.Server;
  let port: number;
  let connections = 0;
  let respondAfter = 0;
  beforeAll(async () => {
    srv = http.createServer((_req, res) => {
      _req.resume();
      setTimeout(() => {
        if (!res.destroyed) res.writeHead(200).end('ok');
      }, respondAfter);
    });
    srv.on('connection', () => connections++);
    await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
    port = (srv.address() as AddressInfo).port;
  });
  afterAll(async () => {
    srv.closeAllConnections();
    await new Promise((r) => srv.close(r));
  });

  const opts = (dnsMs: number) => ({
    allowedHosts: ['deadline.example.test'],
    timeoutMs: BUDGET,
    resolve: async () => {
      await sleep(dnsMs);
      return [{ address: '127.0.0.1', family: 4 as const }];
    },
  });
  const url = () => `http://deadline.example.test:${port}/d`;

  it('succeeds when only DNS is slow', async () => {
    respondAfter = 0;
    const r = await sendOnce(url(), 's', '{}', opts(STEP));
    expect(r).toMatchObject({ kind: 'done', outcome: { succeeded: true, statusCode: 200 } });
  });

  it('succeeds when only the receiver is slow', async () => {
    respondAfter = STEP;
    const r = await sendOnce(url(), 's', '{}', opts(0));
    expect(r).toMatchObject({ kind: 'done', outcome: { succeeded: true, statusCode: 200 } });
  });

  it('fails with status null when slow DNS and a slow receiver together exceed the one budget', async () => {
    respondAfter = STEP;
    const t0 = Date.now();
    const r = await sendOnce(url(), 's', '{}', opts(STEP));
    const elapsed = Date.now() - t0;
    expect(r).toEqual({
      kind: 'done',
      started: false,
      outcome: { succeeded: false, statusCode: null, error: 'timeout (http)' },
    });
    // One shared deadline, not 5 s for DNS plus 5 s for HTTP.
    expect(elapsed).toBeGreaterThanOrEqual(BUDGET - 5);
    expect(elapsed).toBeLessThan(BUDGET + 150);
  });

  it('never connects when DNS answers after the deadline', async () => {
    respondAfter = 0;
    const before = connections;
    let startedCalled = false;
    const t0 = Date.now();
    const r = await sendOnce(url(), 's', '{}', opts(BUDGET + 300), async () => {
      startedCalled = true;
      return true;
    });
    expect(Date.now() - t0).toBeLessThan(BUDGET + 150);
    expect(r).toEqual({
      kind: 'done',
      started: false,
      outcome: { succeeded: false, statusCode: null, error: 'timeout (dns)' },
    });
    await sleep(600); // the late DNS answer has arrived by now
    expect(startedCalled).toBe(false);
    expect(connections).toBe(before);
  });

  it('records a DNS-expired attempt as status null and keeps the retry schedule', async () => {
    const org = await setupOrg();
    const recv = (receiver.address() as AddressInfo).port;
    dns.set('slowdns.example.test', [{ address: '127.0.0.1', family: 4 }]);
    let lookups = 0;
    dnsDelay.set('slowdns.example.test', () => (++lookups === 1 ? 700 : 0)); // app budget is 400 ms
    const res = await create(app, org.orgId, org.owner, {
      url: `http://slowdns.example.test:${recv}/slowdns`,
      events: ['order.paid'],
    });
    const webhook = res.json().webhook as Webhook;
    await emitIn(org.orgId, 'order.paid', { order: {} });
    const history = await waitFor(async () => {
      const items = await attempts(org, webhook.id);
      return items.length === 2 ? items : undefined;
    });
    expect(history.map((a) => [a.attempt, a.status_code])).toEqual([
      [1, null],
      [2, 200],
    ]);
    const gap = Date.parse(history[1]!.created_at) - Date.parse(history[0]!.created_at);
    expect(gap).toBeGreaterThanOrEqual(RETRY_BASE * 1000 - 20);
    await sleep(400); // past the moment the late first answer arrived
    expect(hitsFor('/slowdns')).toHaveLength(1); // only attempt 2 reached the receiver
  });
});
