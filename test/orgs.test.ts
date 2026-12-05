import type { FastifyInstance, LightMyRequestResponse } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { pool, transactionRetryCount } from '../src/db/pool.js';
import { authHeader, createTestApp } from './helpers/app.js';
import { createUser, type TestUser } from './helpers/auth.js';
import { resetDb } from './helpers/db.js';

let app: FastifyInstance;

/**
 * Test-only gates: a request sent with header `x-test-gate: <name>` stops after its onRequest hooks (arrival recorded,
 * token checked) and before its route preHandlers (the caller's role lookup), until the test releases it. Lets a test
 * fix the order in which the server receives requests, looks up roles and commits (D-019).
 */
type Gate = { arrived: Promise<void>; release: () => void };
const gateWaiters = new Map<string, { arrive: () => void; released: Promise<void> }>();
function gate(name: string): Gate {
  let arrive!: () => void;
  let release!: () => void;
  const arrived = new Promise<void>((r) => (arrive = r));
  const released = new Promise<void>((r) => (release = r));
  gateWaiters.set(name, { arrive, released });
  return { arrived, release };
}

beforeAll(async () => {
  await resetDb();
  app = await createTestApp();
  app.addHook('preHandler', async (request) => {
    const name = request.headers['x-test-gate'];
    const waiter = typeof name === 'string' ? gateWaiters.get(name) : undefined;
    if (!waiter) return;
    gateWaiters.delete(name as string);
    waiter.arrive();
    await waiter.released;
  });
  await app.ready();
});

afterAll(async () => {
  await app.close();
  await pool.end();
});

const ISO_Z = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const UNKNOWN_ID = '00000000-0000-4000-8000-000000000000';

function expectError(res: LightMyRequestResponse, status: number, code: string) {
  expect(res.statusCode, res.body).toBe(status);
  expect(res.headers['content-type']).toMatch(/^application\/json/);
  const body = res.json();
  expect(Object.keys(body)).toEqual(['error']);
  expect(Object.keys(body.error).sort()).toEqual(['code', 'message']);
  expect(body.error.code).toBe(code);
}

function expectOrgShape(org: unknown) {
  expect(Object.keys(org as object).sort()).toEqual(['created_at', 'id', 'name', 'slug']);
  const o = org as Record<string, string>;
  expect(o.id).toMatch(UUID);
  expect(o.created_at).toMatch(ISO_Z);
}

function expectMember(body: unknown, user: TestUser, role: string) {
  expect(Object.keys(body as object).sort()).toEqual(['role', 'user']);
  const b = body as { user: Record<string, unknown>; role: string };
  expect(Object.keys(b.user).sort()).toEqual(['created_at', 'email', 'id', 'name']);
  expect(b.user).toEqual(user);
  expect(b.role).toBe(role);
}

let slugN = 0;
function uniqueSlug(prefix = 'org'): string {
  slugN++;
  return `${prefix}-${process.pid}-${Date.now().toString(36)}-${slugN}`;
}

type Org = { id: string; name: string; slug: string; created_at: string };

const createOrg = (token: string | undefined, payload: unknown) =>
  app.inject({
    method: 'POST',
    url: '/api/orgs',
    headers: token ? authHeader(token) : {},
    payload: payload as object,
  });

async function newOrg(token: string, name = 'Acme Events'): Promise<Org> {
  const res = await createOrg(token, { name, slug: uniqueSlug() });
  if (res.statusCode !== 201) throw new Error(`createOrg failed: ${res.statusCode} ${res.body}`);
  return (res.json() as { org: Org }).org;
}

const get = (url: string, token?: string) =>
  app.inject({ method: 'GET', url, headers: token ? authHeader(token) : {} });
const addMember = (orgId: string, token: string | undefined, payload: unknown) =>
  app.inject({
    method: 'POST',
    url: `/api/orgs/${orgId}/members`,
    headers: token ? authHeader(token) : {},
    payload: payload as object,
  });
const patchMember = (orgId: string, userId: string, token: string | undefined, payload: unknown) =>
  app.inject({
    method: 'PATCH',
    url: `/api/orgs/${orgId}/members/${userId}`,
    headers: token ? authHeader(token) : {},
    payload: payload as object,
  });
const removeMember = (orgId: string, userId: string, token?: string) =>
  app.inject({
    method: 'DELETE',
    url: `/api/orgs/${orgId}/members/${userId}`,
    headers: token ? authHeader(token) : {},
  });
/** A member PATCH (demote to staff) or DELETE that stops at `gateName` until released (see gate). */
const gatedAction = (action: 'patch' | 'delete', orgId: string, userId: string, token: string, gateName: string) =>
  app.inject({
    method: action === 'patch' ? 'PATCH' : 'DELETE',
    url: `/api/orgs/${orgId}/members/${userId}`,
    headers: { ...authHeader(token), 'x-test-gate': gateName },
    ...(action === 'patch' ? { payload: { role: 'staff' } } : {}),
  });

/** An org with an owner, a staff member and an outsider (registered, not a member). */
async function orgWithStaff() {
  const owner = await createUser(app, { name: 'Owner' });
  const staff = await createUser(app, { name: 'Staff' });
  const outsider = await createUser(app, { name: 'Outsider' });
  const org = await newOrg(owner.token);
  const res = await addMember(org.id, owner.token, { email: staff.user.email, role: 'staff' });
  expect(res.statusCode).toBe(201);
  return { owner, staff, outsider, org };
}

async function ownerCount(orgId: string): Promise<number> {
  const { rows } = await pool.query<{ n: number }>(
    "SELECT count(*)::int AS n FROM memberships WHERE org_id = $1 AND role = 'owner'",
    [orgId],
  );
  return rows[0]!.n;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * Takes the org row lock (L1) in a test transaction, so requests that need it queue up behind us. Lets a test make
 * changes the queued requests can't see yet, then release them at a known moment: a race with a fixed outcome.
 */
async function holdOrgLock(orgId: string) {
  const client = await pool.connect();
  await client.query('BEGIN');
  await client.query('SELECT 1 FROM orgs WHERE id = $1 FOR UPDATE', [orgId]);
  return {
    client,
    async commit() {
      try {
        await client.query('COMMIT');
      } finally {
        client.release();
      }
    },
  };
}

/** Waits until `n` backends are blocked on a lock (test files run one at a time, so they are ours). */
async function waitForLockWaiters(n: number) {
  for (let i = 0; i < 300; i++) {
    const { rows } = await pool.query<{ n: number }>(
      "SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'",
    );
    if (rows[0]!.n >= n) return;
    await sleep(10);
  }
  throw new Error(`timed out waiting for ${n} lock waiter(s)`);
}

/** Every membership of the org: user, role and who last changed the role, ordered by user. */
async function memberships(orgId: string) {
  const { rows } = await pool.query<{ user_id: string; role: string; role_changed_by: string | null }>(
    'SELECT user_id, role, role_changed_by FROM memberships WHERE org_id = $1 ORDER BY user_id',
    [orgId],
  );
  return rows;
}

/** Two owners A and B of a fresh org. */
async function twoOwners() {
  const a = await createUser(app);
  const b = await createUser(app);
  const org = await newOrg(a.token);
  expect((await addMember(org.id, a.token, { email: b.user.email, role: 'owner' })).statusCode).toBe(201);
  return { a, b, org };
}

/** Walks a list with `limit`, returning every item. */
async function walk<T>(path: string, token: string, limit: number): Promise<T[]> {
  const items: T[] = [];
  let cursor: string | null = null;
  for (let pages = 0; pages < 50; pages++) {
    const sep = path.includes('?') ? '&' : '?';
    const res = await get(`${path}${sep}limit=${limit}${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`, token);
    expect(res.statusCode, res.body).toBe(200);
    const page = res.json() as { items: T[]; next_cursor: string | null };
    expect(page.items.length).toBeLessThanOrEqual(limit);
    items.push(...page.items);
    cursor = page.next_cursor;
    if (!cursor) return items;
  }
  throw new Error('too many pages');
}

/** Inserts `n` users straight into the DB (no password work), for list-size tests. */
async function bulkUsers(n: number): Promise<string[]> {
  const { rows } = await pool.query<{ id: string }>(
    `INSERT INTO users (email, name, password_hash)
     SELECT 'bulk-' || gen_random_uuid() || '@example.com', 'Bulk ' || g, 'x' FROM generate_series(1, $1) g
     RETURNING id`,
    [n],
  );
  return rows.map((r) => r.id);
}

describe('POST /api/orgs', () => {
  it('returns 201 {org} and makes the creator its owner', async () => {
    const alice = await createUser(app);
    const slug = uniqueSlug();
    const res = await createOrg(alice.token, { name: '  Acme Events  ', slug });
    expect(res.statusCode).toBe(201);
    const body = res.json();
    expect(Object.keys(body)).toEqual(['org']);
    expectOrgShape(body.org);
    expect(body.org.name).toBe('Acme Events');
    expect(body.org.slug).toBe(slug);

    const members = await get(`/api/orgs/${body.org.id}/members`, alice.token);
    expect(members.statusCode).toBe(200);
    expect(members.json().items).toHaveLength(1);
    expectMember(members.json().items[0], alice.user, 'owner');
  });

  it('accepts slugs of 3 and 40 characters, and digits and hyphens', async () => {
    const { token } = await createUser(app);
    // The DB is reset per test file and no other test uses 3-character slugs, so 'a-1' cannot collide.
    const s40 = uniqueSlug('x').padEnd(40, '9');
    expect(s40).toHaveLength(40);
    for (const slug of ['a-1', s40, `9-${uniqueSlug('1')}`]) {
      const res = await createOrg(token, { name: 'N', slug });
      expect(res.statusCode, slug).toBe(201);
      expect(res.json().org.slug).toBe(slug);
    }
  });

  it.each([
    ['2 characters', 'ab'],
    ['41 characters', 'a'.repeat(41)],
    ['uppercase (not lowercased for you, D-018)', 'Acme-events'],
    ['underscore', 'acme_events'],
    ['space', 'acme events'],
    ['non-ASCII', 'acmé-events'],
    ['empty', ''],
  ])('rejects a slug with %s → 400', async (_label, slug) => {
    const { token } = await createUser(app);
    expectError(await createOrg(token, { name: 'Acme', slug }), 400, 'validation_error');
  });

  it.each([
    ['missing name', { slug: 'acme-missing-name' }],
    ['missing slug', { name: 'Acme' }],
    ['blank name', { name: '   ', slug: 'acme-blank-name' }],
    ['name over 200 chars', { name: 'n'.repeat(201), slug: 'acme-long-name' }],
    ['name with NUL', { name: 'a\u0000b', slug: 'acme-nul-name' }],
    ['number slug', { name: 'Acme', slug: 12345 }],
    ['unknown field (D-050)', { name: 'Acme', slug: 'acme-extra-field', owner_id: UNKNOWN_ID }],
  ])('rejects %s → 400', async (_label, payload) => {
    const { token } = await createUser(app);
    expectError(await createOrg(token, payload), 400, 'validation_error');
  });

  it('accepts a 200-character name', async () => {
    const { token } = await createUser(app);
    const res = await createOrg(token, { name: 'n'.repeat(200), slug: uniqueSlug() });
    expect(res.statusCode).toBe(201);
  });

  it('returns 409 slug_taken for a duplicate slug, also from another user', async () => {
    const a = await createUser(app);
    const b = await createUser(app);
    const slug = uniqueSlug();
    expect((await createOrg(a.token, { name: 'One', slug })).statusCode).toBe(201);
    expectError(await createOrg(b.token, { name: 'Two', slug }), 409, 'slug_taken');
    expectError(await createOrg(a.token, { name: 'Three', slug }), 409, 'slug_taken');
  });

  it('gives exactly one 201 when 10 requests race for the same slug', async () => {
    const { token } = await createUser(app);
    const slug = uniqueSlug();
    const results = await Promise.all(Array.from({ length: 10 }, () => createOrg(token, { name: 'Race', slug })));
    expect(results.filter((r) => r.statusCode === 201)).toHaveLength(1);
    for (const r of results.filter((x) => x.statusCode !== 201)) expectError(r, 409, 'slug_taken');
  });

  it('returns 401 without a token, before validating the body', async () => {
    expectError(await createOrg(undefined, { name: 'Acme', slug: 'acme-no-token' }), 401, 'unauthenticated');
    expectError(await createOrg(undefined, { bad: true }), 401, 'unauthenticated');
  });
});

describe('GET /api/orgs', () => {
  it('lists only the orgs the caller belongs to, with the caller role, oldest first', async () => {
    const alice = await createUser(app);
    const bob = await createUser(app);
    const a1 = await newOrg(alice.token, 'Alice One');
    const b1 = await newOrg(bob.token, 'Bob One');
    const a2 = await newOrg(alice.token, 'Alice Two');
    await newOrg(bob.token, 'Bob Only');
    expect((await addMember(b1.id, bob.token, { email: alice.user.email, role: 'staff' })).statusCode).toBe(201);

    const res = await get('/api/orgs', alice.token);
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(Object.keys(body).sort()).toEqual(['items', 'next_cursor']);
    expect(body.next_cursor).toBeNull();
    expect(body.items.map((o: Org) => o.id)).toEqual([a1.id, b1.id, a2.id]);
    expect(body.items.map((o: { role: string }) => o.role)).toEqual(['owner', 'staff', 'owner']);
    for (const item of body.items) {
      expect(Object.keys(item).sort()).toEqual(['created_at', 'id', 'name', 'role', 'slug']);
    }
  });

  it('returns an empty page for a user with no orgs', async () => {
    const { token } = await createUser(app);
    const res = await get('/api/orgs', token);
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ items: [], next_cursor: null });
  });

  it('pages with limit and cursor without gaps or repeats', async () => {
    const { token } = await createUser(app);
    const ids: string[] = [];
    for (let i = 0; i < 5; i++) ids.push((await newOrg(token, `Org ${i}`)).id);

    const seen: string[] = [];
    let cursor: string | null = null;
    let pages = 0;
    do {
      const url = `/api/orgs?limit=2${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`;
      const res = await get(url, token);
      expect(res.statusCode).toBe(200);
      const page = res.json() as { items: Org[]; next_cursor: string | null };
      expect(page.items.length).toBeLessThanOrEqual(2);
      seen.push(...page.items.map((o) => o.id));
      cursor = page.next_cursor;
      pages++;
    } while (cursor && pages < 10);
    expect(seen).toEqual(ids);
    expect(pages).toBe(3);
  });

  it('rejects bad limit and forged or foreign cursors → 400', async () => {
    const alice = await createUser(app);
    const bob = await createUser(app);
    for (let i = 0; i < 2; i++) await newOrg(alice.token);
    await newOrg(bob.token);
    for (const q of ['limit=0', 'limit=abc', 'limit=-1', 'limit=1.5', 'cursor=garbage']) {
      expectError(await get(`/api/orgs?${q}`, alice.token), 400, 'validation_error');
    }
    // A cursor issued for Alice's list is not valid for Bob's.
    const page = (await get('/api/orgs?limit=1', alice.token)).json();
    expect(page.next_cursor).toEqual(expect.any(String));
    expectError(
      await get(`/api/orgs?cursor=${encodeURIComponent(page.next_cursor)}`, bob.token),
      400,
      'validation_error',
    );
  });

  it('pages orgs with equal created_at across page boundaries exactly once (tie broken by id)', async () => {
    const { token } = await createUser(app);
    const ids: string[] = [];
    for (let i = 0; i < 5; i++) ids.push((await newOrg(token, `Tie ${i}`)).id);
    await pool.query("UPDATE orgs SET created_at = '2026-01-01T00:00:00.123456Z' WHERE id = ANY($1::uuid[])", [ids]);
    const expected = [...ids].sort();
    for (const limit of [1, 2, 3]) {
      expect((await walk<Org>('/api/orgs', token, limit)).map((o) => o.id)).toEqual(expected);
    }
  });

  it('defaults to 50 items per page', async () => {
    const { token, user } = await createUser(app);
    await pool.query(
      `WITH o AS (INSERT INTO orgs (name, slug)
                  SELECT 'Bulk', 'def-' || $2::text || '-' || g FROM generate_series(1, 51) g RETURNING id)
       INSERT INTO memberships (org_id, user_id, role) SELECT id, $1, 'owner' FROM o`,
      [user.id, Date.now().toString(36)],
    );
    const first = (await get('/api/orgs', token)).json();
    expect(first.items).toHaveLength(50);
    expect(first.next_cursor).toEqual(expect.any(String));
    const second = (await get(`/api/orgs?cursor=${encodeURIComponent(first.next_cursor)}`, token)).json();
    expect(second.items).toHaveLength(1);
    expect(second.next_cursor).toBeNull();
  });

  it('rejects non-canonical encodings of a real cursor → 400', async () => {
    const { token } = await createUser(app);
    for (let i = 0; i < 2; i++) await newOrg(token);
    const cursor = (await get('/api/orgs?limit=1', token)).json().next_cursor as string;
    expect((await get(`/api/orgs?limit=1&cursor=${encodeURIComponent(cursor)}`, token)).statusCode).toBe(200);
    const [payload, mac] = cursor.split('.') as [string, string];
    const B64URL = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
    const flipLast = (s: string) => s.slice(0, -1) + B64URL[B64URL.indexOf(s.at(-1)!) ^ 1];
    const variants = [
      `${payload}.${mac}=`,
      `${payload}.${mac}!`,
      `${payload}.${flipLast(mac)}`, // same signature bytes, different text
      `${payload}=.${mac}`,
      `${payload.replace(/-/g, '+').replace(/_/g, '/')}.${mac}`,
      `${flipLast(payload)}.${mac}`,
    ].filter((v) => v !== cursor);
    expect(variants.length).toBeGreaterThanOrEqual(5);
    for (const v of variants) {
      expectError(await get(`/api/orgs?limit=1&cursor=${encodeURIComponent(v)}`, token), 400, 'validation_error');
    }
  });

  it('clamps limit above 100 to 100', async () => {
    const { token, user } = await createUser(app);
    // Seed 101 orgs for this user directly; going through the API 101 times would slow the suite.
    await pool.query(
      `WITH o AS (INSERT INTO orgs (name, slug)
                  SELECT 'Bulk', 'bulk-' || $2::text || '-' || g FROM generate_series(1, 101) g RETURNING id)
       INSERT INTO memberships (org_id, user_id, role) SELECT id, $1, 'owner' FROM o`,
      [user.id, Date.now().toString(36)],
    );
    const res = await get('/api/orgs?limit=101', token);
    expect(res.statusCode).toBe(200);
    expect(res.json().items).toHaveLength(100);
    expect(res.json().next_cursor).toEqual(expect.any(String));
  });

  it('returns 401 without a token', async () => {
    expectError(await get('/api/orgs'), 401, 'unauthenticated');
  });
});

describe('GET /api/orgs/{orgId}', () => {
  it('returns 200 {org} to a member (owner or staff), without role', async () => {
    const { owner, staff, org } = await orgWithStaff();
    for (const token of [owner.token, staff.token]) {
      const res = await get(`/api/orgs/${org.id}`, token);
      expect(res.statusCode).toBe(200);
      expect(res.json()).toEqual({ org });
    }
  });

  it('returns 404 to a non-member, for an unknown id and for a malformed id', async () => {
    const { outsider, owner, org } = await orgWithStaff();
    expectError(await get(`/api/orgs/${org.id}`, outsider.token), 404, 'not_found');
    expectError(await get(`/api/orgs/${UNKNOWN_ID}`, owner.token), 404, 'not_found');
    expectError(await get('/api/orgs/not-a-uuid', owner.token), 404, 'not_found');
  });

  it('returns 401 without a token, even for an unknown org', async () => {
    expectError(await get(`/api/orgs/${UNKNOWN_ID}`), 401, 'unauthenticated');
  });
});

describe('GET /api/orgs/{orgId}/members', () => {
  it('lists {user, role} in membership order to any member', async () => {
    const { owner, staff, org } = await orgWithStaff();
    const third = await createUser(app, { name: 'Third' });
    expect((await addMember(org.id, owner.token, { email: third.user.email, role: 'owner' })).statusCode).toBe(201);

    const res = await get(`/api/orgs/${org.id}/members`, staff.token);
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.next_cursor).toBeNull();
    expect(body.items).toHaveLength(3);
    expectMember(body.items[0], owner.user, 'owner');
    expectMember(body.items[1], staff.user, 'staff');
    expectMember(body.items[2], third.user, 'owner');
    expect(res.body).not.toMatch(/password|hash|token/i);
  });

  it('pages members with equal created_at across page boundaries exactly once; default page is 50', async () => {
    const owner = await createUser(app);
    const org = await newOrg(owner.token);
    const userIds = await bulkUsers(50);
    await pool.query(
      `INSERT INTO memberships (org_id, user_id, role, created_at)
       SELECT $1, u, 'staff', '2026-01-01T00:00:00.5Z' FROM unnest($2::uuid[]) u`,
      [org.id, userIds],
    );
    // Owner joined first (now); the 50 bulk members share one timestamp from earlier, ordered by user id.
    const expected = [...[...userIds].sort(), owner.user.id];
    for (const limit of [7, 50]) {
      const all = await walk<{ user: { id: string } }>(`/api/orgs/${org.id}/members`, owner.token, limit);
      expect(all.map((m) => m.user.id)).toEqual(expected);
    }
    const first = (await get(`/api/orgs/${org.id}/members`, owner.token)).json();
    expect(first.items).toHaveLength(50);
    const second = (
      await get(`/api/orgs/${org.id}/members?cursor=${encodeURIComponent(first.next_cursor)}`, owner.token)
    ).json();
    expect(second.items).toHaveLength(1);
    expect(second.next_cursor).toBeNull();
  });

  it('rejects a member-list cursor whose signature is re-encoded → 400', async () => {
    const { owner, org } = await orgWithStaff();
    const cursor = (await get(`/api/orgs/${org.id}/members?limit=1`, owner.token)).json().next_cursor as string;
    for (const v of [`${cursor}=`, `${cursor}!`]) {
      expectError(
        await get(`/api/orgs/${org.id}/members?cursor=${encodeURIComponent(v)}`, owner.token),
        400,
        'validation_error',
      );
    }
  });

  it('pages with limit and cursor; a cursor from another org list is rejected', async () => {
    const { owner, org } = await orgWithStaff();
    const other = await newOrg(owner.token);
    const first = (await get(`/api/orgs/${org.id}/members?limit=1`, owner.token)).json();
    expect(first.items).toHaveLength(1);
    expect(first.next_cursor).toEqual(expect.any(String));
    const second = (
      await get(`/api/orgs/${org.id}/members?limit=1&cursor=${encodeURIComponent(first.next_cursor)}`, owner.token)
    ).json();
    expect(second.items).toHaveLength(1);
    expect(second.items[0].user.id).not.toBe(first.items[0].user.id);
    expect(second.next_cursor).toBeNull();

    expectError(
      await get(`/api/orgs/${other.id}/members?cursor=${encodeURIComponent(first.next_cursor)}`, owner.token),
      400,
      'validation_error',
    );
    expectError(await get(`/api/orgs/${org.id}/members?limit=0`, owner.token), 400, 'validation_error');
  });

  it('returns 404 to a non-member and 401 without a token', async () => {
    const { outsider, org } = await orgWithStaff();
    expectError(await get(`/api/orgs/${org.id}/members`, outsider.token), 404, 'not_found');
    expectError(await get(`/api/orgs/${org.id}/members`), 401, 'unauthenticated');
  });
});

describe('POST /api/orgs/{orgId}/members', () => {
  it('adds an existing user by email (any casing) → 201 {user, role}', async () => {
    const owner = await createUser(app);
    const bob = await createUser(app, { name: 'Bob' });
    const org = await newOrg(owner.token);
    const res = await addMember(org.id, owner.token, { email: `  ${bob.user.email.toUpperCase()} `, role: 'staff' });
    expect(res.statusCode).toBe(201);
    expectMember(res.json(), bob.user, 'staff');

    const carol = await createUser(app);
    const res2 = await addMember(org.id, owner.token, { email: carol.user.email, role: 'owner' });
    expect(res2.statusCode).toBe(201);
    expectMember(res2.json(), carol.user, 'owner');

    // The new members can now see the org.
    expect((await get(`/api/orgs/${org.id}`, bob.token)).statusCode).toBe(200);
    expect((await get(`/api/orgs/${org.id}`, carol.token)).statusCode).toBe(200);
  });

  it('returns 404 when no user has that email', async () => {
    const { owner, org } = await orgWithStaff();
    expectError(
      await addMember(org.id, owner.token, { email: 'nobody-here@example.com', role: 'staff' }),
      404,
      'not_found',
    );
  });

  it('returns 409 already_member whatever the role', async () => {
    const { owner, staff, org } = await orgWithStaff();
    for (const role of ['staff', 'owner']) {
      expectError(await addMember(org.id, owner.token, { email: staff.user.email, role }), 409, 'already_member');
      expectError(await addMember(org.id, owner.token, { email: owner.user.email, role }), 409, 'already_member');
    }
  });

  it('gives exactly one 201 when the same user is added 10 times in parallel', async () => {
    const { owner, org } = await orgWithStaff();
    const dave = await createUser(app);
    const results = await Promise.all(
      Array.from({ length: 10 }, (_, i) =>
        addMember(org.id, owner.token, { email: dave.user.email, role: i % 2 ? 'owner' : 'staff' }),
      ),
    );
    expect(results.filter((r) => r.statusCode === 201)).toHaveLength(1);
    for (const r of results.filter((x) => x.statusCode !== 201)) expectError(r, 409, 'already_member');
  });

  it.each([
    ['missing role', (email: string) => ({ email })],
    ['missing email', () => ({ role: 'staff' })],
    ['unknown role', (email: string) => ({ email, role: 'admin' })],
    ['bad email', () => ({ email: 'not-an-email', role: 'staff' })],
    ['unknown field (D-050)', (email: string) => ({ email, role: 'staff', user_id: UNKNOWN_ID })],
  ])('rejects %s → 400', async (_label, build) => {
    const { owner, org } = await orgWithStaff();
    const eve = await createUser(app);
    expectError(await addMember(org.id, owner.token, build(eve.user.email)), 400, 'validation_error');
  });

  it('follows 401 → 404 (org) → 404 (readable email, no such user) → 403 → 400 → 409 (D-083)', async () => {
    const { owner, staff, outsider, org } = await orgWithStaff();
    const valid = { email: outsider.user.email, role: 'staff' };
    const unknown = 'nobody-at-all@example.com';
    // 401 first, whatever the body references.
    expectError(await addMember(org.id, undefined, { bad: 1 }), 401, 'unauthenticated');
    expectError(await addMember(org.id, undefined, { email: unknown, role: 'staff' }), 401, 'unauthenticated');
    // Non-member: 404 even with an invalid body.
    expectError(await addMember(org.id, outsider.token, { bad: 1 }), 404, 'not_found');
    expectError(await addMember(UNKNOWN_ID, owner.token, { bad: 1 }), 404, 'not_found');
    // Reported: staff inviting an unknown email → 404 (was 403): the reference is resolved before the role check.
    expectError(await addMember(org.id, staff.token, { email: unknown, role: 'staff' }), 404, 'not_found');
    // Reported: owner inviting an unknown email with an invalid role → 404 (was 400).
    expectError(await addMember(org.id, owner.token, { email: unknown }), 404, 'not_found');
    expectError(await addMember(org.id, owner.token, { email: unknown, role: 'boss' }), 404, 'not_found');
    // Known email, insufficient permissions → 403, also with an unrelated invalid field.
    expectError(await addMember(org.id, staff.token, valid), 403, 'forbidden');
    expectError(await addMember(org.id, staff.token, { email: outsider.user.email, role: 'boss' }), 403, 'forbidden');
    // No readable email: the role check comes before validation.
    expectError(await addMember(org.id, staff.token, { bad: 1 }), 403, 'forbidden');
    expectError(await addMember(org.id, staff.token, { email: 'not-an-email', role: 'staff' }), 403, 'forbidden');
    // Owner: a malformed or wrong-typed email is 400; a known email with a bad role is 400.
    for (const body of [{ email: 'not-an-email', role: 'staff' }, { email: 5, role: 'staff' }, { role: 'staff' }]) {
      expectError(await addMember(org.id, owner.token, body), 400, 'validation_error');
    }
    expectError(await addMember(org.id, owner.token, { email: outsider.user.email }), 400, 'validation_error');
    expectError(
      await addMember(org.id, owner.token, { email: staff.user.email, role: 'staff' }),
      409,
      'already_member',
    );
    // None of the rejected calls added anyone.
    const { rows } = await pool.query<{ n: number }>('SELECT count(*)::int AS n FROM memberships WHERE org_id = $1', [
      org.id,
    ]);
    expect(rows[0]!.n).toBe(2);
    expect((await addMember(org.id, owner.token, valid)).statusCode).toBe(201);
  });
});

describe('PATCH /api/orgs/{orgId}/members/{userId}', () => {
  it('promotes staff to owner and demotes an owner while another remains → 200 {user, role}', async () => {
    const { owner, staff, org } = await orgWithStaff();
    const res = await patchMember(org.id, staff.user.id, owner.token, { role: 'owner' });
    expect(res.statusCode).toBe(200);
    expectMember(res.json(), staff.user, 'owner');

    // The original owner can now demote themselves, since another owner remains.
    const res2 = await patchMember(org.id, owner.user.id, owner.token, { role: 'staff' });
    expect(res2.statusCode).toBe(200);
    expectMember(res2.json(), owner.user, 'staff');
    expect(await ownerCount(org.id)).toBe(1);
  });

  it('setting the same role is a no-op 200', async () => {
    const { owner, staff, org } = await orgWithStaff();
    const res = await patchMember(org.id, staff.user.id, owner.token, { role: 'staff' });
    expect(res.statusCode).toBe(200);
    expectMember(res.json(), staff.user, 'staff');
    // Also for the last owner keeping the owner role.
    const res2 = await patchMember(org.id, owner.user.id, owner.token, { role: 'owner' });
    expect(res2.statusCode).toBe(200);
  });

  it('returns 409 last_owner when demoting the last owner (self)', async () => {
    const { owner, org } = await orgWithStaff();
    expectError(await patchMember(org.id, owner.user.id, owner.token, { role: 'staff' }), 409, 'last_owner');
    expect(await ownerCount(org.id)).toBe(1);
  });

  it('returns 404 for a target who is not a member, unknown or malformed', async () => {
    const { owner, outsider, org } = await orgWithStaff();
    expectError(await patchMember(org.id, outsider.user.id, owner.token, { role: 'staff' }), 404, 'not_found');
    expectError(await patchMember(org.id, UNKNOWN_ID, owner.token, { role: 'staff' }), 404, 'not_found');
    expectError(await patchMember(org.id, 'nope', owner.token, { role: 'staff' }), 404, 'not_found');
  });

  it('a member of another org cannot be changed through this org', async () => {
    const { owner, org } = await orgWithStaff();
    const other = await orgWithStaff();
    expectError(await patchMember(org.id, other.staff.user.id, owner.token, { role: 'owner' }), 404, 'not_found');
    // and an owner of another org cannot touch this org's members.
    expectError(await patchMember(org.id, owner.user.id, other.owner.token, { role: 'staff' }), 404, 'not_found');
  });

  it.each([
    ['missing role', {}],
    ['unknown role', { role: 'admin' }],
    ['unknown field', { role: 'staff', name: 'x' }],
  ])('rejects %s → 400', async (_label, payload) => {
    const { owner, staff, org } = await orgWithStaff();
    expectError(await patchMember(org.id, staff.user.id, owner.token, payload), 400, 'validation_error');
  });

  it('follows 401 → 404 → 403 → 400 → 409', async () => {
    const { owner, staff, outsider, org } = await orgWithStaff();
    expectError(await patchMember(org.id, staff.user.id, undefined, { bad: 1 }), 401, 'unauthenticated');
    expectError(await patchMember('not-a-uuid', 'nope', undefined, { bad: 1 }), 401, 'unauthenticated');
    // A malformed target id is 404 before the staff caller's 403.
    expectError(await patchMember(org.id, 'nope', staff.token, { bad: 1 }), 404, 'not_found');
    expectError(await patchMember(org.id, staff.user.id, outsider.token, { bad: 1 }), 404, 'not_found');
    expectError(await patchMember(org.id, outsider.user.id, owner.token, { bad: 1 }), 404, 'not_found');
    expectError(await patchMember(org.id, owner.user.id, staff.token, { bad: 1 }), 403, 'forbidden');
    expectError(await patchMember(org.id, owner.user.id, staff.token, { role: 'staff' }), 403, 'forbidden');
    expectError(await patchMember(org.id, owner.user.id, owner.token, { bad: 1 }), 400, 'validation_error');
    expectError(await patchMember(org.id, owner.user.id, owner.token, { role: 'staff' }), 409, 'last_owner');
  });

  it('two owners demoting each other at once → exactly one 200, one 409 last_owner, one owner left', async () => {
    const retriesBefore = transactionRetryCount();
    for (let round = 0; round < 5; round++) {
      // Controlled: both requests pass their access checks, then queue on the org lock together.
      const { a, b, org } = await twoOwners();
      const lock = await holdOrgLock(org.id);
      const p1 = patchMember(org.id, b.user.id, a.token, { role: 'staff' });
      const p2 = patchMember(org.id, a.user.id, b.token, { role: 'staff' });
      await waitForLockWaiters(2);
      await lock.commit();
      const [r1, r2] = await Promise.all([p1, p2]);
      expect([r1.statusCode, r2.statusCode].sort(), `${r1.body} ${r2.body}`).toEqual([200, 409]);
      expectError(r1.statusCode === 409 ? r1 : r2, 409, 'last_owner');
      expect(await ownerCount(org.id)).toBe(1);
    }
    for (let round = 0; round < 5; round++) {
      // Free-running, as a client would fire them.
      const { a, b, org } = await twoOwners();
      const [r1, r2] = await Promise.all([
        patchMember(org.id, b.user.id, a.token, { role: 'staff' }),
        patchMember(org.id, a.user.id, b.token, { role: 'staff' }),
      ]);
      // The loser gets 409 if its request started before the winner's demotion committed, 403 if after (D-019).
      const sorted = [r1.statusCode, r2.statusCode].sort();
      expect(
        [
          [200, 403],
          [200, 409],
        ],
        `${r1.body} ${r2.body}`,
      ).toContainEqual(sorted);
      expect(await ownerCount(org.id)).toBe(1);
    }
    expect(transactionRetryCount()).toBe(retriesBefore);
  });

  it('a request started after the caller was demoted → 403, even against the sole owner who demoted them (D-019)', async () => {
    for (const action of ['patch', 'delete'] as const) {
      const { a, b, org } = await twoOwners();
      // Timeline: A demotes B and commits. Only then does B send a request against A, now the sole owner.
      expect((await patchMember(org.id, b.user.id, a.token, { role: 'staff' })).statusCode).toBe(200);
      const before = await memberships(org.id);
      const r =
        action === 'patch'
          ? await patchMember(org.id, a.user.id, b.token, { role: 'staff' })
          : await removeMember(org.id, a.user.id, b.token);
      expectError(r, 403, 'forbidden');
      expect(await memberships(org.id)).toEqual(before);
      expect(await ownerCount(org.id)).toBe(1);
    }
  });

  it('a request in flight when the target demoted the caller → 409 last_owner, membership unchanged (SPEC:150)', async () => {
    const retriesBefore = transactionRetryCount();
    for (const action of ['patch', 'delete'] as const) {
      const { a, b, org } = await twoOwners();
      // Timeline: B's request passes its access check while B is still an owner, then waits on the org lock. While it
      // waits, A's demotion of B commits (written here exactly as changeRole writes it, under the same lock).
      const lock = await holdOrgLock(org.id);
      await lock.client.query(
        `UPDATE memberships SET role = 'staff', role_changed_by = $3, role_changed_xact = pg_current_xact_id()
          WHERE org_id = $1 AND user_id = $2`,
        [org.id, b.user.id, a.user.id],
      );
      const pending =
        action === 'patch'
          ? patchMember(org.id, a.user.id, b.token, { role: 'staff' })
          : removeMember(org.id, a.user.id, b.token);
      await waitForLockWaiters(1);
      await lock.commit();
      const after = await memberships(org.id);
      expectError(await pending, 409, 'last_owner');
      expect(await memberships(org.id)).toEqual(after);
      expect(after).toContainEqual({ user_id: a.user.id, role: 'owner', role_changed_by: null });
      expect(after).toContainEqual({ user_id: b.user.id, role: 'staff', role_changed_by: a.user.id });
      expect(await ownerCount(org.id)).toBe(1);
    }
    expect(transactionRetryCount()).toBe(retriesBefore);
  });

  it("both demotions in flight, the loser's role lookup delayed until after the winner commits → 200 + 409 last_owner (SPEC:150)", async () => {
    let n = 0;
    for (const action of ['patch', 'delete'] as const) {
      const { a, b, org } = await twoOwners();
      // Timeline: the server receives B's request (B acts on A) and then A's (A demotes B); both are held before their
      // role lookups, so neither demotion has committed. A's is released and commits. Only then does B's request look
      // up B's role, and it finds B already demoted to staff.
      const gB = gate(`b-${++n}`);
      const gA = gate(`a-${n}`);
      const loser = gatedAction(action, org.id, a.user.id, b.token, `b-${n}`);
      await gB.arrived;
      const winner = gatedAction('patch', org.id, b.user.id, a.token, `a-${n}`);
      await gA.arrived;
      gA.release();
      const w = await winner;
      expect(w.statusCode, w.body).toBe(200);
      const afterWinner = await memberships(org.id);
      expect(afterWinner).toContainEqual({ user_id: b.user.id, role: 'staff', role_changed_by: a.user.id });
      gB.release();
      expectError(await loser, 409, 'last_owner');
      // The rejected request changed nothing: exactly one owner, A.
      expect(await memberships(org.id)).toEqual(afterWinner);
      expect(await ownerCount(org.id)).toBe(1);
    }
  });

  it('a request that arrives after the demotion committed → 403, even when its role lookup is delayed', async () => {
    let n = 0;
    for (const action of ['patch', 'delete'] as const) {
      const { a, b, org } = await twoOwners();
      // Timeline: A's demotion of B commits and A gets 200. Then the server receives B's request against A, now the
      // sole owner who demoted B. B's request is held before its role lookup, then released.
      expect((await patchMember(org.id, b.user.id, a.token, { role: 'staff' })).statusCode).toBe(200);
      const before = await memberships(org.id);
      const gB = gate(`late-${action}-${++n}`);
      const late = gatedAction(action, org.id, a.user.id, b.token, `late-${action}-${n}`);
      await gB.arrived;
      gB.release();
      expectError(await late, 403, 'forbidden');
      expect(await memberships(org.id)).toEqual(before);
      expect(await ownerCount(org.id)).toBe(1);
    }
  });

  it('during an overlapping demotion, 401 and 404 still come first and a request that demotes nobody gets 403', async () => {
    const { a, b, org } = await twoOwners();
    const c = await createUser(app); // not a member
    const send = (gateName: string, target: string, payload: unknown, token?: string) =>
      app.inject({
        method: 'PATCH',
        url: `/api/orgs/${org.id}/members/${target}`,
        headers: { ...(token ? authHeader(token) : {}), 'x-test-gate': gateName },
        payload: payload as object,
      });
    // B's three requests arrive and are held; then A's demotion of B commits; then they are released.
    const gates = [gate('p-owner'), gate('p-nonmember'), gate('p-bad')];
    const promoteBack = send('p-owner', a.user.id, { role: 'owner' }, b.token); // demotes nobody
    const nonMember = send('p-nonmember', c.user.id, { role: 'staff' }, b.token);
    const badBody = send('p-bad', a.user.id, { role: 'staff', extra: 1 }, b.token);
    await Promise.all(gates.map((g) => g.arrived));
    const gA = gate('p-winner');
    const winner = gatedAction('patch', org.id, b.user.id, a.token, 'p-winner');
    await gA.arrived;
    gA.release();
    expect((await winner).statusCode).toBe(200);
    const afterWinner = await memberships(org.id);
    gates.forEach((g) => g.release());
    expectError(await promoteBack, 403, 'forbidden');
    expectError(await nonMember, 404, 'not_found');
    expectError(await badBody, 403, 'forbidden'); // 403 before 400: not a valid demotion, so no 409 exception
    // No token: 401 before anything (rejected in onRequest, before any gate).
    expectError(await send('p-none', a.user.id, { role: 'staff' }), 401, 'unauthenticated');
    expect(await memberships(org.id)).toEqual(afterWinner);
    expect(await ownerCount(org.id)).toBe(1);
  });

  it('a demoted owner acting on anyone but the sole owner who demoted them → 403', async () => {
    const { a, b, org } = await twoOwners();
    expect((await patchMember(org.id, b.user.id, a.token, { role: 'staff' })).statusCode).toBe(200);
    const c = await createUser(app);
    expect((await addMember(org.id, a.token, { email: c.user.email, role: 'staff' })).statusCode).toBe(201);
    const before = await memberships(org.id);
    expectError(await patchMember(org.id, a.user.id, c.token, { role: 'staff' }), 403, 'forbidden');
    expectError(await patchMember(org.id, c.user.id, b.token, { role: 'owner' }), 403, 'forbidden');
    expectError(await removeMember(org.id, c.user.id, b.token), 403, 'forbidden');
    expect(await memberships(org.id)).toEqual(before);
  });

  it('a demote racing a remove of the other owner → one success; the loser gets 409 if demoted, 404 if removed', async () => {
    const retriesBefore = transactionRetryCount();
    for (let round = 0; round < 10; round++) {
      const { a, b, org } = await twoOwners();
      const lock = await holdOrgLock(org.id);
      const removeB = removeMember(org.id, b.user.id, a.token);
      const demoteA = patchMember(org.id, a.user.id, b.token, { role: 'staff' });
      await waitForLockWaiters(2);
      await lock.commit();
      const [r1, r2] = await Promise.all([removeB, demoteA]);
      if (r1.statusCode === 204) {
        // B was removed while waiting: B is no longer a member → 404 (SPEC:67).
        expectError(r2, 404, 'not_found');
      } else {
        // A was demoted while waiting and B is now the last owner → 409 last_owner (SPEC:150).
        expect(r2.statusCode, r2.body).toBe(200);
        expectError(r1, 409, 'last_owner');
      }
      expect(await ownerCount(org.id)).toBe(1);
    }
    expect(transactionRetryCount()).toBe(retriesBefore);
  });

  it('an owner removed while their request waits gets 404, not 409 last_owner (SPEC:67)', async () => {
    for (const action of ['patch', 'delete'] as const) {
      const { a, b, org } = await twoOwners();
      // Someone removes A, holding the org lock; A's request has already passed its access checks and now waits.
      const lock = await holdOrgLock(org.id);
      await lock.client.query('DELETE FROM memberships WHERE org_id = $1 AND user_id = $2', [org.id, a.user.id]);
      const pending =
        action === 'patch'
          ? patchMember(org.id, b.user.id, a.token, { role: 'staff' })
          : removeMember(org.id, b.user.id, a.token);
      await waitForLockWaiters(1);
      await lock.commit();
      // B is the last owner now, but A is no longer a member, and that comes first.
      expectError(await pending, 404, 'not_found');
      expect(await ownerCount(org.id)).toBe(1);
    }
  });

  it('an owner demoted while waiting gets 403, not 409, unless the target is who demoted them (D-019)', async () => {
    // [who demoted A while A's request waited, expected answer to A's queued demote/remove of B, now sole owner]
    const cases = [
      ['self', 403, 'forbidden'],
      ['third owner', 403, 'forbidden'],
      ['target', 409, 'last_owner'],
    ] as const;
    for (const [by, status, code] of cases) {
      for (const action of ['patch', 'delete'] as const) {
        const { a, b, org } = await twoOwners();
        let changer = by === 'self' ? a.user.id : b.user.id;
        if (by === 'third owner') {
          // C demotes A, then leaves the org's owners at B only: C is staff by the time A's request runs.
          const c = await createUser(app);
          expect((await addMember(org.id, a.token, { email: c.user.email, role: 'staff' })).statusCode).toBe(201);
          changer = c.user.id;
        }
        const lock = await holdOrgLock(org.id);
        await lock.client.query(
          `UPDATE memberships SET role = 'staff', role_changed_by = $3, role_changed_xact = pg_current_xact_id()
          WHERE org_id = $1 AND user_id = $2`,
          [org.id, a.user.id, changer],
        );
        const pending =
          action === 'patch'
            ? patchMember(org.id, b.user.id, a.token, { role: 'staff' })
            : removeMember(org.id, b.user.id, a.token);
        await waitForLockWaiters(1);
        await lock.commit();
        expectError(await pending, status, code);
        expect(await ownerCount(org.id), `${by} ${action}`).toBe(1);
      }
    }
  });

  it('a real self-demotion racing your own queued demote of the other owner never yields 409', async () => {
    const retriesBefore = transactionRetryCount();
    for (let round = 0; round < 10; round++) {
      const { a, b, org } = await twoOwners();
      const lock = await holdOrgLock(org.id);
      const demoteB = patchMember(org.id, b.user.id, a.token, { role: 'staff' });
      const demoteSelf = patchMember(org.id, a.user.id, a.token, { role: 'staff' });
      await waitForLockWaiters(2);
      await lock.commit();
      const [r1, r2] = await Promise.all([demoteB, demoteSelf]);
      if (r1.statusCode === 200) {
        // Demoting B ran first; A is then the last owner and can't step down.
        expectError(r2, 409, 'last_owner');
      } else {
        // A stepped down first; A's queued demote of B is an ordinary staff action → 403.
        expect(r2.statusCode, r2.body).toBe(200);
        expectError(r1, 403, 'forbidden');
      }
      expect(await ownerCount(org.id)).toBe(1);
    }
    expect(transactionRetryCount()).toBe(retriesBefore);
  });

  it('records who changed a role', async () => {
    const { a, b, org } = await twoOwners();
    expect((await patchMember(org.id, b.user.id, a.token, { role: 'staff' })).statusCode).toBe(200);
    const { rows } = await pool.query('SELECT role_changed_by FROM memberships WHERE org_id = $1 AND user_id = $2', [
      org.id,
      b.user.id,
    ]);
    expect(rows[0].role_changed_by).toBe(a.user.id);
  });

  it('an owner demoted while their request waits gets 403 when the target is not the last owner', async () => {
    const { a, b, org } = await twoOwners();
    const c = await createUser(app);
    expect((await addMember(org.id, a.token, { email: c.user.email, role: 'staff' })).statusCode).toBe(201);
    const lock = await holdOrgLock(org.id);
    await lock.client.query("UPDATE memberships SET role = 'staff' WHERE org_id = $1 AND user_id = $2", [
      org.id,
      a.user.id,
    ]);
    const pending = removeMember(org.id, c.user.id, a.token);
    await waitForLockWaiters(1);
    await lock.commit();
    expectError(await pending, 403, 'forbidden');
    expect((await get(`/api/orgs/${org.id}/members`, b.token)).json().items).toHaveLength(3);
  });

  it('a write waiting on one org leaves other orgs, and reads of the same org, responsive', async () => {
    const busy = await twoOwners();
    const other = await orgWithStaff();
    const lock = await holdOrgLock(busy.org.id);
    let settled = false;
    const pending = patchMember(busy.org.id, busy.b.user.id, busy.a.token, { role: 'staff' }).finally(() => {
      settled = true;
    });
    await waitForLockWaiters(1);

    // Org B: every write and read completes while org A's write is still queued.
    const newcomer = await createUser(app);
    expect(
      (await addMember(other.org.id, other.owner.token, { email: newcomer.user.email, role: 'staff' })).statusCode,
    ).toBe(201);
    expect((await patchMember(other.org.id, newcomer.user.id, other.owner.token, { role: 'owner' })).statusCode).toBe(
      200,
    );
    expect((await removeMember(other.org.id, other.staff.user.id, other.owner.token)).statusCode).toBe(204);
    expect((await get(`/api/orgs/${other.org.id}/members`, other.owner.token)).statusCode).toBe(200);
    expect((await createOrg(other.owner.token, { name: 'New', slug: uniqueSlug() })).statusCode).toBe(201);
    // Reads of the locked org don't take the lock either.
    expect((await get(`/api/orgs/${busy.org.id}`, busy.a.token)).statusCode).toBe(200);
    expect((await get(`/api/orgs/${busy.org.id}/members`, busy.a.token)).statusCode).toBe(200);
    expect((await get('/api/orgs', busy.a.token)).statusCode).toBe(200);
    expect(settled).toBe(false);

    await lock.commit();
    expect((await pending).statusCode).toBe(200);
  });

  it('4 owners all demoting and removing each other at once → at least one owner left, no 500s, no retries', async () => {
    const retriesBefore = transactionRetryCount();
    for (let round = 0; round < 5; round++) {
      const owners = [await createUser(app), await createUser(app), await createUser(app), await createUser(app)];
      const org = await newOrg(owners[0]!.token);
      for (const o of owners.slice(1)) {
        expect((await addMember(org.id, owners[0]!.token, { email: o.user.email, role: 'owner' })).statusCode).toBe(
          201,
        );
      }
      const calls = owners.flatMap((caller, i) =>
        owners
          .filter((_, j) => j !== i)
          .map((target, j) =>
            (i + j) % 2
              ? patchMember(org.id, target.user.id, caller.token, { role: 'staff' })
              : removeMember(org.id, target.user.id, caller.token),
          ),
      );
      const results = await Promise.all(calls);
      for (const r of results) {
        expect([200, 204, 403, 404, 409], r.body).toContain(r.statusCode);
        if (r.statusCode === 409) expectError(r, 409, 'last_owner');
      }
      expect(await ownerCount(org.id)).toBeGreaterThanOrEqual(1);
    }
    expect(transactionRetryCount()).toBe(retriesBefore);
  });
});

describe('DELETE /api/orgs/{orgId}/members/{userId}', () => {
  it('removes a member → 204, and they lose access (404)', async () => {
    const { owner, staff, org } = await orgWithStaff();
    expect((await get(`/api/orgs/${org.id}`, staff.token)).statusCode).toBe(200);
    const res = await removeMember(org.id, staff.user.id, owner.token);
    expect(res.statusCode).toBe(204);
    expect(res.body).toBe('');
    expectError(await get(`/api/orgs/${org.id}`, staff.token), 404, 'not_found');
    expectError(await get(`/api/orgs/${org.id}/members`, staff.token), 404, 'not_found');
    const list = (await get('/api/orgs', staff.token)).json();
    expect(list.items.map((o: Org) => o.id)).not.toContain(org.id);
    // Removing again → 404 (no longer a member).
    expectError(await removeMember(org.id, staff.user.id, owner.token), 404, 'not_found');
  });

  it('a removed member can be added again', async () => {
    const { owner, staff, org } = await orgWithStaff();
    expect((await removeMember(org.id, staff.user.id, owner.token)).statusCode).toBe(204);
    const res = await addMember(org.id, owner.token, { email: staff.user.email, role: 'owner' });
    expect(res.statusCode).toBe(201);
    expectMember(res.json(), staff.user, 'owner');
  });

  it('an owner may remove themselves while another owner remains', async () => {
    const { owner, staff, org } = await orgWithStaff();
    expect((await patchMember(org.id, staff.user.id, owner.token, { role: 'owner' })).statusCode).toBe(200);
    expect((await removeMember(org.id, owner.user.id, owner.token)).statusCode).toBe(204);
    expectError(await get(`/api/orgs/${org.id}`, owner.token), 404, 'not_found');
    expect(await ownerCount(org.id)).toBe(1);
  });

  it('ignores a request body (D-050)', async () => {
    const { owner, staff, org } = await orgWithStaff();
    const res = await app.inject({
      method: 'DELETE',
      url: `/api/orgs/${org.id}/members/${staff.user.id}`,
      headers: authHeader(owner.token),
      payload: { role: 'x', anything: true },
    });
    expect(res.statusCode).toBe(204);
  });

  it('returns 409 last_owner when removing the last owner', async () => {
    const { owner, org } = await orgWithStaff();
    expectError(await removeMember(org.id, owner.user.id, owner.token), 409, 'last_owner');
    expect(await ownerCount(org.id)).toBe(1);
  });

  it('follows 401 → 404 → 403 → 409', async () => {
    const { owner, staff, outsider, org } = await orgWithStaff();
    expectError(await removeMember(org.id, staff.user.id), 401, 'unauthenticated');
    expectError(await removeMember('not-a-uuid', 'nope'), 401, 'unauthenticated');
    expectError(await removeMember(org.id, 'nope', staff.token), 404, 'not_found');
    expectError(await removeMember(org.id, staff.user.id, outsider.token), 404, 'not_found');
    expectError(await removeMember(UNKNOWN_ID, staff.user.id, owner.token), 404, 'not_found');
    expectError(await removeMember(org.id, outsider.user.id, owner.token), 404, 'not_found');
    expectError(await removeMember(org.id, UNKNOWN_ID, owner.token), 404, 'not_found');
    expectError(await removeMember(org.id, owner.user.id, staff.token), 403, 'forbidden');
    expectError(await removeMember(org.id, staff.user.id, staff.token), 403, 'forbidden');
    expectError(await removeMember(org.id, owner.user.id, owner.token), 409, 'last_owner');
  });

  it('two owners removing each other at once → one 204, and the removed loser gets 404; one owner left', async () => {
    const retriesBefore = transactionRetryCount();
    for (let round = 0; round < 5; round++) {
      const { a, b, org } = await twoOwners();
      const lock = await holdOrgLock(org.id);
      const p1 = removeMember(org.id, b.user.id, a.token);
      const p2 = removeMember(org.id, a.user.id, b.token);
      await waitForLockWaiters(2);
      await lock.commit();
      const [r1, r2] = await Promise.all([p1, p2]);
      expect([r1.statusCode, r2.statusCode].sort(), `${r1.body} ${r2.body}`).toEqual([204, 404]);
      expectError(r1.statusCode === 404 ? r1 : r2, 404, 'not_found');
      expect(await ownerCount(org.id)).toBe(1);
    }
    expect(transactionRetryCount()).toBe(retriesBefore);
  });
});

describe('a demoted owner loses owner rights immediately', () => {
  it('returns 403 on owner actions after demotion', async () => {
    const { owner, staff, org } = await orgWithStaff();
    expect((await patchMember(org.id, staff.user.id, owner.token, { role: 'owner' })).statusCode).toBe(200);
    expect((await patchMember(org.id, owner.user.id, staff.token, { role: 'staff' })).statusCode).toBe(200);
    const newcomer = await createUser(app);
    expectError(await addMember(org.id, owner.token, { email: newcomer.user.email, role: 'staff' }), 403, 'forbidden');
    // Removing or demoting the one who demoted you is 403 too: these requests started after the demotion
    // (409 last_owner is only for requests in flight when it happened, D-019).
    expectError(await removeMember(org.id, staff.user.id, owner.token), 403, 'forbidden');
    expectError(await patchMember(org.id, staff.user.id, owner.token, { role: 'staff' }), 403, 'forbidden');
    // Any other owner action by the demoted owner is an ordinary staff action → 403.
    const third = await createUser(app);
    expect((await addMember(org.id, staff.token, { email: third.user.email, role: 'owner' })).statusCode).toBe(201);
    expectError(await removeMember(org.id, staff.user.id, owner.token), 403, 'forbidden');
    expectError(await removeMember(org.id, third.user.id, owner.token), 403, 'forbidden');
  });
});
