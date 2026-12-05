import type { FastifyInstance, LightMyRequestResponse } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { pool, transactionRetryCount } from '../src/db/pool.js';
import { authHeader, createTestApp } from './helpers/app.js';
import { createUser } from './helpers/auth.js';
import { resetDb } from './helpers/db.js';

let app: FastifyInstance;

beforeAll(async () => {
  await resetDb();
  app = await createTestApp();
  await app.ready();
});

afterAll(async () => {
  await app.close();
  await pool.end();
});

const ISO_Z = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const UNKNOWN_ID = '00000000-0000-4000-8000-000000000000';

const EVENT_KEYS = [
  'cover_url',
  'created_at',
  'description',
  'ends_at',
  'ends_at_local',
  'id',
  'org_id',
  'starts_at',
  'starts_at_local',
  'status',
  'team_id', // CR-1: every event object carries its team (null = no team)
  'timezone',
  'title',
  'updated_at',
];
const TT_KEYS = [
  'created_at',
  'event_id',
  'id',
  'max_per_order',
  'name',
  'price_cents',
  'quantity',
  'remaining',
  'sales_end',
  'sales_start',
];

type Event = Record<string, unknown> & { id: string; status: string; updated_at: string };
type TicketType = Record<string, unknown> & { id: string; remaining: number; quantity: number };

function expectError(res: LightMyRequestResponse, status: number, code: string) {
  expect(res.statusCode, res.body).toBe(status);
  expect(res.headers['content-type']).toMatch(/^application\/json/);
  const body = res.json();
  expect(Object.keys(body)).toEqual(['error']);
  expect(Object.keys(body.error).sort()).toEqual(['code', 'message']);
  expect(body.error.code).toBe(code);
}

function expectEventShape(event: unknown) {
  expect(Object.keys(event as object).sort()).toEqual(EVENT_KEYS);
  const e = event as Record<string, unknown>;
  expect(e.id).toMatch(UUID);
  for (const k of ['starts_at', 'ends_at', 'created_at', 'updated_at']) expect(e[k]).toMatch(ISO_Z);
}

function expectTicketTypeShape(tt: unknown) {
  expect(Object.keys(tt as object).sort()).toEqual(TT_KEYS);
  const t = tt as Record<string, unknown>;
  expect(t.id).toMatch(UUID);
  expect(t.created_at).toMatch(ISO_Z);
}

const req = (method: 'GET' | 'POST' | 'PATCH', url: string, token?: string, payload?: unknown) =>
  app.inject({
    method,
    url,
    headers: token ? authHeader(token) : {},
    ...(payload === undefined ? {} : { payload: payload as object }),
  });

let slugN = 0;
const uniqueSlug = () => `ev-${process.pid}-${Date.now().toString(36)}-${++slugN}`;

/** An org with an owner, a staff member and an outsider (registered, not a member). */
async function orgWithStaff() {
  const owner = await createUser(app, { name: 'Owner' });
  const staff = await createUser(app, { name: 'Staff' });
  const outsider = await createUser(app, { name: 'Outsider' });
  const slug = uniqueSlug();
  const res = await req('POST', '/api/orgs', owner.token, { name: 'Acme', slug });
  expect(res.statusCode, res.body).toBe(201);
  const org = res.json().org as { id: string; slug: string };
  const add = await req('POST', `/api/orgs/${org.id}/members`, owner.token, { email: staff.user.email, role: 'staff' });
  expect(add.statusCode).toBe(201);
  return { owner, staff, outsider, org };
}

const EVENT_BODY = {
  title: 'Spring Gala',
  description: 'A night out',
  timezone: 'America/Toronto',
  starts_at_local: '2027-03-14T10:00',
  ends_at_local: '2027-03-14T12:00',
};

const createEvent = (orgId: string, token: string | undefined, payload: unknown) =>
  req('POST', `/api/orgs/${orgId}/events`, token, payload);

async function newEvent(orgId: string, token: string, overrides: Record<string, unknown> = {}): Promise<Event> {
  const res = await createEvent(orgId, token, { ...EVENT_BODY, ...overrides });
  expect(res.statusCode, res.body).toBe(201);
  return res.json().event as Event;
}

const TT_BODY = { name: 'General', price_cents: 2500, quantity: 100 };

const createTT = (orgId: string, eventId: string, token: string | undefined, payload: unknown) =>
  req('POST', `/api/orgs/${orgId}/events/${eventId}/ticket-types`, token, payload);
const patchTT = (orgId: string, eventId: string, ttId: string, token: string | undefined, payload: unknown) =>
  req('PATCH', `/api/orgs/${orgId}/events/${eventId}/ticket-types/${ttId}`, token, payload);

async function newTT(orgId: string, eventId: string, token: string, overrides: Record<string, unknown> = {}) {
  const res = await createTT(orgId, eventId, token, { ...TT_BODY, ...overrides });
  expect(res.statusCode, res.body).toBe(201);
  return res.json().ticket_type as TicketType;
}

const patchEvent = (orgId: string, eventId: string, token: string | undefined, payload: unknown) =>
  req('PATCH', `/api/orgs/${orgId}/events/${eventId}`, token, payload);
const publish = (orgId: string, eventId: string, token?: string) =>
  req('POST', `/api/orgs/${orgId}/events/${eventId}/publish`, token);

/** A published event with one ticket type. */
async function publishedEvent(orgId: string, token: string, overrides: Record<string, unknown> = {}) {
  const event = await newEvent(orgId, token, overrides);
  const tt = await newTT(orgId, event.id, token);
  const res = await publish(orgId, event.id, token);
  expect(res.statusCode, res.body).toBe(200);
  return { event: res.json().event as Event, tt };
}

/** The cancel endpoint comes in a later slice; until then tests set the status directly. */
async function markCancelled(eventId: string) {
  await pool.query("UPDATE events SET status = 'cancelled' WHERE id = $1", [eventId]);
}

/** Sold and held units come from orders in later slices; set them directly to test the rules that use them. */
async function setCounts(ttId: string, sold: number, held: number) {
  await pool.query('UPDATE ticket_types SET sold_count = $2, held_count = $3 WHERE id = $1', [ttId, sold, held]);
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Holds a row lock on an event in a test transaction, so writes that need it queue up behind us. */
async function holdEventLock(eventId: string) {
  const client = await pool.connect();
  await client.query('BEGIN');
  await client.query('SELECT 1 FROM events WHERE id = $1 FOR UPDATE', [eventId]);
  return {
    async release() {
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
    expect(page.items.length).toBeLessThanOrEqual(limit);
    items.push(...page.items);
    cursor = page.next_cursor;
    if (!cursor) return items;
  }
  throw new Error('too many pages');
}

// ---------------------------------------------------------------------------------------------------------------------

describe('POST /api/orgs/{orgId}/events', () => {
  it('returns 201 {event} as a draft, with local and UTC times (Toronto, after DST starts)', async () => {
    const { owner, org } = await orgWithStaff();
    const res = await createEvent(org.id, owner.token, EVENT_BODY);
    expect(res.statusCode, res.body).toBe(201);
    expect(Object.keys(res.json())).toEqual(['event']);
    const e = res.json().event;
    expectEventShape(e);
    expect(e).toMatchObject({
      org_id: org.id,
      title: 'Spring Gala',
      description: 'A night out',
      timezone: 'America/Toronto',
      starts_at_local: '2027-03-14T10:00',
      ends_at_local: '2027-03-14T12:00',
      starts_at: '2027-03-14T14:00:00.000Z',
      ends_at: '2027-03-14T16:00:00.000Z',
      status: 'draft',
      cover_url: null,
    });
  });

  it('converts standard time and other zones', async () => {
    const { owner, org } = await orgWithStaff();
    const winter = await newEvent(org.id, owner.token, {
      starts_at_local: '2027-01-10T19:00',
      ends_at_local: '2027-01-10T23:00',
    });
    expect(winter.starts_at).toBe('2027-01-11T00:00:00.000Z');
    const kolkata = await newEvent(org.id, owner.token, { timezone: 'Asia/Kolkata' });
    expect(kolkata.starts_at).toBe('2027-03-14T04:30:00.000Z');
    const utc = await newEvent(org.id, owner.token, { timezone: 'UTC' });
    expect(utc.starts_at).toBe('2027-03-14T10:00:00.000Z');
  });

  it('a time in the DST gap → 400 invalid_local_time', async () => {
    const { owner, org } = await orgWithStaff();
    const res = await createEvent(org.id, owner.token, { ...EVENT_BODY, starts_at_local: '2027-03-14T02:30' });
    expectError(res, 400, 'invalid_local_time');
    expect(res.json().error.message).toContain('starts_at_local');
    expectError(
      await createEvent(org.id, owner.token, {
        ...EVENT_BODY,
        starts_at_local: '2027-03-14T01:00',
        ends_at_local: '2027-03-14T02:00',
      }),
      400,
      'invalid_local_time',
    );
  });

  it('a time in the DST overlap resolves to the earlier instant', async () => {
    const { owner, org } = await orgWithStaff();
    const e = await newEvent(org.id, owner.token, {
      starts_at_local: '2027-11-07T01:30',
      ends_at_local: '2027-11-07T03:00',
    });
    expect(e.starts_at).toBe('2027-11-07T05:30:00.000Z');
    expect(e.ends_at).toBe('2027-11-07T08:00:00.000Z');
  });

  it('echoes seconds only when they are not 0 (D-021)', async () => {
    const { owner, org } = await orgWithStaff();
    const e = await newEvent(org.id, owner.token, {
      starts_at_local: '2027-03-14T10:00:00',
      ends_at_local: '2027-03-14T12:00:30',
    });
    expect(e.starts_at_local).toBe('2027-03-14T10:00');
    expect(e.ends_at_local).toBe('2027-03-14T12:00:30');
    expect(e.ends_at).toBe('2027-03-14T16:00:30.000Z');
  });

  it('stores the canonical casing of a zone name; aliases are kept as sent (D-058)', async () => {
    const { owner, org } = await orgWithStaff();
    expect((await newEvent(org.id, owner.token, { timezone: 'america/toronto' })).timezone).toBe('America/Toronto');
    expect((await newEvent(org.id, owner.token, { timezone: 'utc' })).timezone).toBe('UTC');
    const alias = await newEvent(org.id, owner.token, { timezone: 'US/Eastern' });
    expect(alias).toMatchObject({ timezone: 'US/Eastern', starts_at: '2027-03-14T14:00:00.000Z' });
  });

  it('rejects unknown and non-IANA time zones → 400 validation_error', async () => {
    const { owner, org } = await orgWithStaff();
    for (const timezone of ['Mars/Olympus', '+05:00', 'UTC+5', '', 'x'.repeat(65), 42, null]) {
      expectError(await createEvent(org.id, owner.token, { ...EVENT_BODY, timezone }), 400, 'validation_error');
    }
  });

  it('rejects local times with an offset, Z, fractions, impossible dates or a bad shape → 400', async () => {
    const { owner, org } = await orgWithStaff();
    for (const starts_at_local of [
      '2027-03-14T10:00Z',
      '2027-03-14T10:00+01:00',
      '2027-03-14T10:00:00.000',
      '2027-03-14 10:00',
      '2027-02-30T10:00',
      '2027-03-14T24:00',
      '0000-01-01T10:00',
      '2027-03-14',
      '',
      1234,
    ]) {
      const res = await createEvent(org.id, owner.token, { ...EVENT_BODY, starts_at_local });
      expectError(res, 400, 'validation_error');
    }
  });

  it('accepts any year whose UTC instant is 0001–9999, exactly, and rejects the rest (D-058)', async () => {
    const { owner, org } = await orgWithStaff();
    const late = await newEvent(org.id, owner.token, {
      timezone: 'Etc/GMT+12',
      starts_at_local: '9998-12-31T20:00',
      ends_at_local: '9998-12-31T23:00',
    });
    expect(late.ends_at).toBe('9999-01-01T11:00:00.000Z');
    const ancient = await newEvent(org.id, owner.token, {
      timezone: 'UTC',
      starts_at_local: '0001-01-01T00:00',
      ends_at_local: '0050-06-01T10:00:30',
    });
    // Exact to the second: no drift through the driver's local-zone conversion of old dates.
    expect(ancient).toMatchObject({ starts_at: '0001-01-01T00:00:00.000Z', ends_at: '0050-06-01T10:00:30.000Z' });
    const stored = (await req('GET', `/api/orgs/${org.id}/events/${ancient.id}`, owner.token)).json().event;
    expect(stored.ends_at).toBe('0050-06-01T10:00:30.000Z');
    const pre1970 = await newEvent(org.id, owner.token, {
      starts_at_local: '1969-07-20T16:00',
      ends_at_local: '1969-07-20T23:00',
    });
    expect(pre1970.starts_at).toBe('1969-07-20T20:00:00.000Z');
    // Year 10000 in UTC.
    const res = await createEvent(org.id, owner.token, {
      ...EVENT_BODY,
      timezone: 'Etc/GMT+12',
      starts_at_local: '9999-12-31T10:00',
      ends_at_local: '9999-12-31T13:00',
    });
    expectError(res, 400, 'validation_error');
    expect(res.json().error.message).toContain('ends_at_local');
    // Year 0 in UTC.
    expectError(
      await createEvent(org.id, owner.token, {
        ...EVENT_BODY,
        timezone: 'Etc/GMT-14',
        starts_at_local: '0001-01-01T05:00',
        ends_at_local: '0001-01-01T20:00',
      }),
      400,
      'validation_error',
    );
  });

  it('handles a 30-minute DST shift (Lord Howe): gap → invalid_local_time, overlap → earlier', async () => {
    const { owner, org } = await orgWithStaff();
    const lh = { timezone: 'Australia/Lord_Howe' };
    // 3 Oct 2027: 02:00 (+10:30) jumps to 02:30 (+11:00).
    expectError(
      await createEvent(org.id, owner.token, {
        ...EVENT_BODY,
        ...lh,
        starts_at_local: '2027-10-03T02:15',
        ends_at_local: '2027-10-03T05:00',
      }),
      400,
      'invalid_local_time',
    );
    const afterGap = await newEvent(org.id, owner.token, {
      ...lh,
      starts_at_local: '2027-10-03T02:30',
      ends_at_local: '2027-10-03T05:00',
    });
    expect(afterGap.starts_at).toBe('2027-10-02T15:30:00.000Z');
    // 4 Apr 2027: 02:00 (+11:00) falls back to 01:30 (+10:30); 01:45 happens twice → the earlier, at +11:00.
    const overlap = await newEvent(org.id, owner.token, {
      ...lh,
      starts_at_local: '2027-04-04T01:45',
      ends_at_local: '2027-04-04T02:00',
    });
    expect(overlap.starts_at).toBe('2027-04-03T14:45:00.000Z');
    expect(overlap.ends_at).toBe('2027-04-03T15:30:00.000Z');
  });

  it('ends_at must be strictly after starts_at → 400 validation_error', async () => {
    const { owner, org } = await orgWithStaff();
    expectError(
      await createEvent(org.id, owner.token, { ...EVENT_BODY, ends_at_local: EVENT_BODY.starts_at_local }),
      400,
      'validation_error',
    );
    expectError(
      await createEvent(org.id, owner.token, { ...EVENT_BODY, ends_at_local: '2027-03-14T09:59' }),
      400,
      'validation_error',
    );
    // In the overlap, 01:30 → 05:30Z (earlier); 01:10 is 05:10Z: ends before starts in UTC too.
    expectError(
      await createEvent(org.id, owner.token, {
        ...EVENT_BODY,
        starts_at_local: '2027-11-07T01:30',
        ends_at_local: '2027-11-07T01:10',
      }),
      400,
      'validation_error',
    );
  });

  it('orders 400s: shape/zone errors → invalid_local_time → ends-after-starts (D-022)', async () => {
    const { owner, org } = await orgWithStaff();
    // A gap plus a bad title: validation_error.
    expectError(
      await createEvent(org.id, owner.token, { ...EVENT_BODY, title: '', starts_at_local: '2027-03-14T02:30' }),
      400,
      'validation_error',
    );
    // A gap plus ends before starts: invalid_local_time.
    expectError(
      await createEvent(org.id, owner.token, {
        ...EVENT_BODY,
        starts_at_local: '2027-03-14T02:30',
        ends_at_local: '2027-03-14T01:00',
      }),
      400,
      'invalid_local_time',
    );
  });

  it('validates title and description bounds; description defaults to ""', async () => {
    const { owner, org } = await orgWithStaff();
    const e = await newEvent(org.id, owner.token, { title: `  ${'t'.repeat(200)}  `, description: undefined });
    expect(e.title).toBe('t'.repeat(200));
    expect(e.description).toBe('');
    expect((await newEvent(org.id, owner.token, { description: 'd'.repeat(10_000) })).description).toHaveLength(10_000);
    for (const bad of [
      { title: '' },
      { title: '   ' },
      { title: 't'.repeat(201) },
      { title: 'a\u0000b' },
      { title: undefined },
      { description: 'd'.repeat(10_001) },
      { description: null },
      { status: 'published' },
      { org_id: UNKNOWN_ID },
    ]) {
      expectError(await createEvent(org.id, owner.token, { ...EVENT_BODY, ...bad }), 400, 'validation_error');
    }
  });

  it('staff can create; non-members and attendees get 404; no token → 401', async () => {
    const { staff, outsider, org } = await orgWithStaff();
    expect((await createEvent(org.id, staff.token, EVENT_BODY)).statusCode).toBe(201);
    expectError(await createEvent(org.id, outsider.token, EVENT_BODY), 404, 'not_found');
    expectError(await createEvent(UNKNOWN_ID, outsider.token, EVENT_BODY), 404, 'not_found');
    expectError(await createEvent('not-a-uuid', outsider.token, EVENT_BODY), 404, 'not_found');
    expectError(await createEvent(org.id, undefined, EVENT_BODY), 401, 'unauthenticated');
  });

  it('follows 401 → 404 → 400', async () => {
    const { owner, outsider, org } = await orgWithStaff();
    expectError(await createEvent(org.id, undefined, { bad: true }), 401, 'unauthenticated');
    expectError(await createEvent(org.id, outsider.token, { bad: true }), 404, 'not_found');
    expectError(await createEvent(org.id, owner.token, { bad: true }), 400, 'validation_error');
  });
});

describe('GET /api/orgs/{orgId}/events', () => {
  it('lists every status to any member, oldest first; pages without gaps or repeats', async () => {
    const { owner, staff, outsider, org } = await orgWithStaff();
    const a = await newEvent(org.id, owner.token, { title: 'A' });
    const { event: b } = await publishedEvent(org.id, owner.token, { title: 'B' });
    const c = await newEvent(org.id, owner.token, { title: 'C' });
    await markCancelled(c.id);
    const other = await orgWithStaff();
    await newEvent(other.org.id, other.owner.token);

    const res = await req('GET', `/api/orgs/${org.id}/events`, staff.token);
    expect(res.statusCode).toBe(200);
    const page = res.json();
    expect(Object.keys(page).sort()).toEqual(['items', 'next_cursor']);
    expect(page.next_cursor).toBeNull();
    expect(page.items.map((e: Event) => e.id)).toEqual([a.id, b.id, c.id]);
    expect(page.items.map((e: Event) => e.status)).toEqual(['draft', 'published', 'cancelled']);
    page.items.forEach(expectEventShape);

    const walked = await walk<Event>(`/api/orgs/${org.id}/events`, owner.token, 1);
    expect(walked.map((e) => e.id)).toEqual([a.id, b.id, c.id]);

    expectError(await req('GET', `/api/orgs/${org.id}/events`, outsider.token), 404, 'not_found');
    expectError(await req('GET', `/api/orgs/${org.id}/events`), 401, 'unauthenticated');
  });

  it('rejects bad limits and a cursor from another list → 400', async () => {
    const { owner, org } = await orgWithStaff();
    await newEvent(org.id, owner.token);
    await newEvent(org.id, owner.token);
    for (const q of ['limit=0', 'limit=abc', 'limit=-1', 'cursor=forged']) {
      expectError(await req('GET', `/api/orgs/${org.id}/events?${q}`, owner.token), 400, 'validation_error');
    }
    const other = await orgWithStaff();
    await newEvent(other.org.id, other.owner.token);
    await newEvent(other.org.id, other.owner.token);
    const foreign = (await req('GET', `/api/orgs/${other.org.id}/events?limit=1`, other.owner.token)).json()
      .next_cursor;
    expect(foreign).toBeTruthy();
    expectError(
      await req('GET', `/api/orgs/${org.id}/events?cursor=${encodeURIComponent(foreign)}`, owner.token),
      400,
      'validation_error',
    );
  });
});

describe('GET /api/orgs/{orgId}/events/{eventId}', () => {
  it('returns {event, ticket_types} for any status, types oldest first', async () => {
    const { owner, staff, org } = await orgWithStaff();
    const e = await newEvent(org.id, owner.token);
    const t1 = await newTT(org.id, e.id, owner.token, { name: 'Early' });
    const t2 = await newTT(org.id, e.id, owner.token, { name: 'Late' });
    const res = await req('GET', `/api/orgs/${org.id}/events/${e.id}`, staff.token);
    expect(res.statusCode).toBe(200);
    expect(Object.keys(res.json()).sort()).toEqual(['event', 'ticket_types']);
    expectEventShape(res.json().event);
    expect(res.json().ticket_types.map((t: TicketType) => t.id)).toEqual([t1.id, t2.id]);
    await markCancelled(e.id);
    expect((await req('GET', `/api/orgs/${org.id}/events/${e.id}`, staff.token)).json().event.status).toBe('cancelled');
  });

  it('404 for an unknown, malformed or other-org event and for non-members; 401 without token', async () => {
    const { owner, outsider, org } = await orgWithStaff();
    const e = await newEvent(org.id, owner.token);
    const other = await orgWithStaff();
    const foreign = await newEvent(other.org.id, other.owner.token);
    expectError(await req('GET', `/api/orgs/${org.id}/events/${UNKNOWN_ID}`, owner.token), 404, 'not_found');
    expectError(await req('GET', `/api/orgs/${org.id}/events/nope`, owner.token), 404, 'not_found');
    expectError(await req('GET', `/api/orgs/${org.id}/events/${foreign.id}`, owner.token), 404, 'not_found');
    expectError(await req('GET', `/api/orgs/${org.id}/events/${e.id}`, outsider.token), 404, 'not_found');
    expectError(await req('GET', `/api/orgs/${org.id}/events/${e.id}`), 401, 'unauthenticated');
  });
});

describe('PATCH /api/orgs/{orgId}/events/{eventId}', () => {
  it('changes only the fields sent and bumps updated_at', async () => {
    const { staff, org } = await orgWithStaff();
    const e = await newEvent(org.id, staff.token);
    const res = await patchEvent(org.id, e.id, staff.token, { title: 'Renamed' });
    expect(res.statusCode, res.body).toBe(200);
    expect(Object.keys(res.json())).toEqual(['event']);
    const p = res.json().event;
    expectEventShape(p);
    expect(p).toEqual({ ...e, title: 'Renamed', updated_at: p.updated_at });
    expect(Date.parse(p.updated_at)).toBeGreaterThanOrEqual(Date.parse(e.updated_at));
  });

  it('a timezone-only change recomputes the UTC times from the stored local times', async () => {
    const { owner, org } = await orgWithStaff();
    const e = await newEvent(org.id, owner.token);
    const p = (await patchEvent(org.id, e.id, owner.token, { timezone: 'Europe/London' })).json().event;
    expect(p).toMatchObject({
      timezone: 'Europe/London',
      starts_at_local: '2027-03-14T10:00',
      starts_at: '2027-03-14T10:00:00.000Z',
      ends_at: '2027-03-14T12:00:00.000Z',
    });
  });

  it('validates the merged event: gap → invalid_local_time, ends ≤ starts → 400, nothing changes', async () => {
    const { owner, org } = await orgWithStaff();
    const e = await newEvent(org.id, owner.token);
    expectError(
      await patchEvent(org.id, e.id, owner.token, { starts_at_local: '2027-03-14T02:30' }),
      400,
      'invalid_local_time',
    );
    expectError(
      await patchEvent(org.id, e.id, owner.token, { starts_at_local: '2027-03-14T13:00' }),
      400,
      'validation_error',
    );
    // Moving the local start into a gap only by changing the zone.
    const g = await newEvent(org.id, owner.token, {
      timezone: 'UTC',
      starts_at_local: '2027-03-14T02:30',
      ends_at_local: '2027-03-14T05:00',
    });
    expectError(
      await patchEvent(org.id, g.id, owner.token, { timezone: 'America/Toronto' }),
      400,
      'invalid_local_time',
    );
    const after = (await req('GET', `/api/orgs/${org.id}/events/${e.id}`, owner.token)).json().event;
    expect(after).toEqual(e);
  });

  it('moves both times together', async () => {
    const { owner, org } = await orgWithStaff();
    const e = await newEvent(org.id, owner.token);
    const p = (
      await patchEvent(org.id, e.id, owner.token, {
        starts_at_local: '2027-07-01T18:00',
        ends_at_local: '2027-07-01T22:00',
      })
    ).json().event;
    expect(p.starts_at).toBe('2027-07-01T22:00:00.000Z');
    expect(p.ends_at).toBe('2027-07-02T02:00:00.000Z');
  });

  it('an empty body → 200 unchanged', async () => {
    const { owner, org } = await orgWithStaff();
    const e = await newEvent(org.id, owner.token);
    const res = await patchEvent(org.id, e.id, owner.token, {});
    expect(res.statusCode).toBe(200);
    expect(res.json().event).toEqual(e);
  });

  it('null, unknown fields and bad values → 400', async () => {
    const { owner, org } = await orgWithStaff();
    const e = await newEvent(org.id, owner.token);
    for (const bad of [
      { title: null },
      { description: null },
      { timezone: null },
      { starts_at_local: null },
      { status: 'published' },
      { title: '' },
      { timezone: 'Nope/Zone' },
    ]) {
      expectError(await patchEvent(org.id, e.id, owner.token, bad), 400, 'validation_error');
    }
  });

  it('works on published events', async () => {
    const { owner, org } = await orgWithStaff();
    const { event } = await publishedEvent(org.id, owner.token);
    const p = (await patchEvent(org.id, event.id, owner.token, { title: 'Still live' })).json().event;
    expect(p).toMatchObject({ title: 'Still live', status: 'published' });
  });

  it('a stored zone that is no longer recognised → 400 on a time change, not 500', async () => {
    const { owner, org } = await orgWithStaff();
    const e = await newEvent(org.id, owner.token);
    await pool.query("UPDATE events SET timezone = 'Gone/Zone' WHERE id = $1", [e.id]);
    expectError(
      await patchEvent(org.id, e.id, owner.token, { starts_at_local: '2027-03-14T11:00' }),
      400,
      'validation_error',
    );
    expect((await patchEvent(org.id, e.id, owner.token, { title: 'Still editable' })).statusCode).toBe(200);
  });

  it('a cancelled event → 409 event_cancelled, even with an empty body; a bad body is 400 first', async () => {
    const { owner, org } = await orgWithStaff();
    const e = await newEvent(org.id, owner.token);
    await markCancelled(e.id);
    expectError(await patchEvent(org.id, e.id, owner.token, { title: 'x' }), 409, 'event_cancelled');
    expectError(await patchEvent(org.id, e.id, owner.token, {}), 409, 'event_cancelled');
    expectError(await patchEvent(org.id, e.id, owner.token, { title: '' }), 400, 'validation_error');
  });

  it('follows 401 → 404 → 400 → 409', async () => {
    const { owner, outsider, org } = await orgWithStaff();
    const e = await newEvent(org.id, owner.token);
    await markCancelled(e.id);
    expectError(await patchEvent(org.id, e.id, undefined, { bad: 1 }), 401, 'unauthenticated');
    expectError(await patchEvent(org.id, e.id, outsider.token, { bad: 1 }), 404, 'not_found');
    expectError(await patchEvent(org.id, UNKNOWN_ID, owner.token, { bad: 1 }), 404, 'not_found');
    expectError(await patchEvent(org.id, e.id, owner.token, { bad: 1 }), 400, 'validation_error');
    expectError(await patchEvent(org.id, e.id, owner.token, { title: 'ok' }), 409, 'event_cancelled');
  });
});

describe('POST /api/orgs/{orgId}/events/{eventId}/publish', () => {
  it('without ticket types → 409 no_ticket_types; with one → 200 published', async () => {
    const { staff, org } = await orgWithStaff();
    const e = await newEvent(org.id, staff.token);
    expectError(await publish(org.id, e.id, staff.token), 409, 'no_ticket_types');
    await newTT(org.id, e.id, staff.token);
    const res = await publish(org.id, e.id, staff.token);
    expect(res.statusCode).toBe(200);
    expect(Object.keys(res.json())).toEqual(['event']);
    expectEventShape(res.json().event);
    expect(res.json().event.status).toBe('published');
  });

  it('publishing twice → 200, nothing changes', async () => {
    const { owner, org } = await orgWithStaff();
    const { event } = await publishedEvent(org.id, owner.token);
    const again = await publish(org.id, event.id, owner.token);
    expect(again.statusCode).toBe(200);
    expect(again.json().event).toEqual(event);
  });

  it('ignores a request body', async () => {
    const { owner, org } = await orgWithStaff();
    const e = await newEvent(org.id, owner.token);
    await newTT(org.id, e.id, owner.token);
    const res = await req('POST', `/api/orgs/${org.id}/events/${e.id}/publish`, owner.token, { status: 'draft' });
    expect(res.statusCode).toBe(200);
    expect(res.json().event.status).toBe('published');
  });

  it('follows 401 → 404 → 409 event_cancelled → 409 no_ticket_types', async () => {
    const { owner, outsider, org } = await orgWithStaff();
    const e = await newEvent(org.id, owner.token);
    await markCancelled(e.id);
    expectError(await publish(org.id, e.id), 401, 'unauthenticated');
    expectError(await publish(org.id, e.id, outsider.token), 404, 'not_found');
    expectError(await publish(org.id, UNKNOWN_ID, owner.token), 404, 'not_found');
    expectError(await publish(org.id, e.id, owner.token), 409, 'event_cancelled');
  });
});

describe('POST /api/orgs/{orgId}/events/{eventId}/ticket-types', () => {
  it('returns 201 {ticket_type} with remaining = quantity and max_per_order default 10', async () => {
    const { staff, org } = await orgWithStaff();
    const e = await newEvent(org.id, staff.token);
    const res = await createTT(org.id, e.id, staff.token, TT_BODY);
    expect(res.statusCode, res.body).toBe(201);
    expect(Object.keys(res.json())).toEqual(['ticket_type']);
    const t = res.json().ticket_type;
    expectTicketTypeShape(t);
    expect(t).toMatchObject({
      event_id: e.id,
      name: 'General',
      price_cents: 2500,
      quantity: 100,
      max_per_order: 10,
      sales_start: null,
      sales_end: null,
      remaining: 100,
    });
  });

  it('accepts the inclusive bounds of price, quantity and max_per_order', async () => {
    const { owner, org } = await orgWithStaff();
    const e = await newEvent(org.id, owner.token);
    const a = await newTT(org.id, e.id, owner.token, { name: 'Free', price_cents: 0, quantity: 1, max_per_order: 1 });
    expect(a).toMatchObject({ price_cents: 0, quantity: 1, max_per_order: 1, remaining: 1 });
    const b = await newTT(org.id, e.id, owner.token, {
      name: 'Max',
      price_cents: 100_000_000,
      quantity: 1_000_000,
      max_per_order: 1000,
    });
    expect(b).toMatchObject({ price_cents: 100_000_000, quantity: 1_000_000, max_per_order: 1000 });
  });

  it('rejects out-of-range and wrong-typed numbers → 400', async () => {
    const { owner, org } = await orgWithStaff();
    const e = await newEvent(org.id, owner.token);
    for (const bad of [
      { price_cents: -1 },
      { price_cents: 100_000_001 },
      { price_cents: 1.5 },
      { price_cents: '100' },
      { price_cents: null },
      { quantity: 0 },
      { quantity: 1_000_001 },
      { quantity: undefined },
      { max_per_order: 0 },
      { max_per_order: 1001 },
      { max_per_order: null },
      { name: '' },
      { name: 'n'.repeat(201) },
      { remaining: 5 },
      { sold_count: 5 },
    ]) {
      expectError(await createTT(org.id, e.id, owner.token, { ...TT_BODY, ...bad }), 400, 'validation_error');
    }
  });

  it('stores sales_start/sales_end in UTC; null and absent mean no bound', async () => {
    const { owner, org } = await orgWithStaff();
    const e = await newEvent(org.id, owner.token);
    const t = await newTT(org.id, e.id, owner.token, {
      sales_start: '2027-01-01T00:00:00-05:00',
      sales_end: '2027-03-01T12:00:00.250Z',
    });
    expect(t.sales_start).toBe('2027-01-01T05:00:00.000Z');
    expect(t.sales_end).toBe('2027-03-01T12:00:00.250Z');
    const n = await newTT(org.id, e.id, owner.token, { name: 'Open', sales_start: null, sales_end: null });
    expect(n).toMatchObject({ sales_start: null, sales_end: null });
  });

  it('rejects timestamps without an offset and sales_end not after sales_start → 400', async () => {
    const { owner, org } = await orgWithStaff();
    const e = await newEvent(org.id, owner.token);
    for (const bad of [
      { sales_start: '2027-01-01T00:00:00' },
      { sales_end: '2027-01-01' },
      { sales_end: 'tomorrow' },
      { sales_start: 1700000000 },
      { sales_end: '9999-12-31T23:00:00-05:00' },
      { sales_start: '2027-01-01T00:00:00.1234567Z' },
      { sales_start: '2027-01-01T00:00Z' },
      { sales_start: '2027-01-01T00:00:00+0530' },
      // Epoch 0 is a real bound, not "no bound".
      { sales_start: '1970-01-01T00:00:00Z', sales_end: '1969-12-31T23:59:59Z' },
      { sales_start: '2027-02-01T00:00:00Z', sales_end: '2027-02-01T00:00:00Z' },
      { sales_start: '2027-02-01T00:00:00Z', sales_end: '2027-01-01T00:00:00Z' },
    ]) {
      expectError(await createTT(org.id, e.id, owner.token, { ...TT_BODY, ...bad }), 400, 'validation_error');
    }
  });

  it('keeps sales bounds to the microsecond: stored and returned exactly, compared exactly', async () => {
    const { owner, org } = await orgWithStaff();
    const e = await newEvent(org.id, owner.token);
    const t = await newTT(org.id, e.id, owner.token, {
      sales_start: '2027-01-01T00:00:00.0001Z',
      sales_end: '2027-01-01T05:30:00.123456+05:30',
    });
    expect(t.sales_start).toBe('2027-01-01T00:00:00.000100Z');
    expect(t.sales_end).toBe('2027-01-01T00:00:00.123456Z');
    const { rows } = await pool.query(
      `SELECT to_char(sales_start AT TIME ZONE 'UTC', 'HH24:MI:SS.US') AS s FROM ticket_types WHERE id = $1`,
      [t.id],
    );
    expect(rows[0].s).toBe('00:00:00.000100');
    // One microsecond apart is a valid window; the same instant is not.
    await newTT(org.id, e.id, owner.token, {
      name: 'Tight',
      sales_start: '2027-01-01T00:00:00.000001Z',
      sales_end: '2027-01-01T00:00:00.000002Z',
    });
    expectError(
      await createTT(org.id, e.id, owner.token, {
        ...TT_BODY,
        name: 'Empty',
        sales_start: '2027-01-01T00:00:00.000002Z',
        sales_end: '2027-01-01T00:00:00.000002Z',
      }),
      400,
      'validation_error',
    );
    // PATCH compares against the stored microseconds too, and an untouched bound keeps them.
    expectError(
      await patchTT(org.id, e.id, t.id, owner.token, { sales_end: '2027-01-01T00:00:00.0001Z' }),
      400,
      'validation_error',
    );
    const p = (await patchTT(org.id, e.id, t.id, owner.token, { sales_end: '2027-01-01T00:00:00.000101Z' })).json();
    expect(p.ticket_type).toMatchObject({
      sales_start: '2027-01-01T00:00:00.000100Z',
      sales_end: '2027-01-01T00:00:00.000101Z',
    });
  });

  it('a duplicate name in the same event, any casing → 400; other events may reuse it', async () => {
    const { owner, org } = await orgWithStaff();
    const e = await newEvent(org.id, owner.token);
    await newTT(org.id, e.id, owner.token, { name: 'VIP' });
    expectError(await createTT(org.id, e.id, owner.token, { ...TT_BODY, name: ' vip ' }), 400, 'validation_error');
    const e2 = await newEvent(org.id, owner.token);
    await newTT(org.id, e2.id, owner.token, { name: 'VIP' });
  });

  it('10 parallel creates with the same name → exactly one 201, the rest 400', async () => {
    const { owner, org } = await orgWithStaff();
    const e = await newEvent(org.id, owner.token);
    const results = await Promise.all(
      Array.from({ length: 10 }, () => createTT(org.id, e.id, owner.token, { ...TT_BODY, name: 'Race' })),
    );
    expect(results.filter((r) => r.statusCode === 201)).toHaveLength(1);
    for (const r of results.filter((x) => x.statusCode !== 201)) expectError(r, 400, 'validation_error');
  });

  it('allowed on published events; a cancelled event → 409 event_cancelled', async () => {
    const { owner, org } = await orgWithStaff();
    const { event } = await publishedEvent(org.id, owner.token);
    await newTT(org.id, event.id, owner.token, { name: 'Late add' });
    await markCancelled(event.id);
    expectError(await createTT(org.id, event.id, owner.token, { ...TT_BODY, name: 'Another' }), 409, 'event_cancelled');
  });

  it('follows 401 → 404 → 400 → 409', async () => {
    const { owner, outsider, org } = await orgWithStaff();
    const e = await newEvent(org.id, owner.token);
    await markCancelled(e.id);
    expectError(await createTT(org.id, e.id, undefined, {}), 401, 'unauthenticated');
    expectError(await createTT(org.id, e.id, outsider.token, {}), 404, 'not_found');
    expectError(await createTT(org.id, UNKNOWN_ID, owner.token, {}), 404, 'not_found');
    expectError(await createTT(org.id, e.id, owner.token, {}), 400, 'validation_error');
    expectError(await createTT(org.id, e.id, owner.token, TT_BODY), 409, 'event_cancelled');
  });
});

describe('PATCH /api/orgs/{orgId}/events/{eventId}/ticket-types/{ttId}', () => {
  it('changes only the fields sent', async () => {
    const { staff, org } = await orgWithStaff();
    const e = await newEvent(org.id, staff.token);
    const t = await newTT(org.id, e.id, staff.token, { sales_start: '2027-01-01T00:00:00Z' });
    const res = await patchTT(org.id, e.id, t.id, staff.token, { price_cents: 3000, name: 'Standard' });
    expect(res.statusCode, res.body).toBe(200);
    expect(Object.keys(res.json())).toEqual(['ticket_type']);
    expect(res.json().ticket_type).toEqual({ ...t, price_cents: 3000, name: 'Standard' });
  });

  it('null clears a sales bound; the merged window must still be ordered', async () => {
    const { owner, org } = await orgWithStaff();
    const e = await newEvent(org.id, owner.token);
    const t = await newTT(org.id, e.id, owner.token, {
      sales_start: '2027-02-01T00:00:00Z',
      sales_end: '2027-03-01T00:00:00Z',
    });
    expectError(
      await patchTT(org.id, e.id, t.id, owner.token, { sales_end: '2027-01-15T00:00:00Z' }),
      400,
      'validation_error',
    );
    const cleared = (await patchTT(org.id, e.id, t.id, owner.token, { sales_start: null })).json().ticket_type;
    expect(cleared).toMatchObject({ sales_start: null, sales_end: '2027-03-01T00:00:00.000Z' });
    const moved = (await patchTT(org.id, e.id, t.id, owner.token, { sales_end: '2027-01-15T00:00:00Z' })).json();
    expect(moved.ticket_type.sales_end).toBe('2027-01-15T00:00:00.000Z');
  });

  it('null for a non-nullable field and out-of-range values → 400', async () => {
    const { owner, org } = await orgWithStaff();
    const e = await newEvent(org.id, owner.token);
    const t = await newTT(org.id, e.id, owner.token);
    for (const bad of [
      { name: null },
      { price_cents: null },
      { quantity: null },
      { quantity: 0 },
      { max_per_order: 1001 },
      { price_cents: -1 },
      { event_id: UNKNOWN_ID },
    ]) {
      expectError(await patchTT(org.id, e.id, t.id, owner.token, bad), 400, 'validation_error');
    }
  });

  it('renaming to another type’s name (any casing) → 400; keeping its own name is fine', async () => {
    const { owner, org } = await orgWithStaff();
    const e = await newEvent(org.id, owner.token);
    await newTT(org.id, e.id, owner.token, { name: 'VIP' });
    const t = await newTT(org.id, e.id, owner.token, { name: 'General' });
    expectError(await patchTT(org.id, e.id, t.id, owner.token, { name: 'vip' }), 400, 'validation_error');
    expect((await patchTT(org.id, e.id, t.id, owner.token, { name: 'GENERAL' })).json().ticket_type.name).toBe(
      'GENERAL',
    );
  });

  it('remaining = quantity − sold − held; quantity below sold + held → 409, equal is OK', async () => {
    const { owner, org } = await orgWithStaff();
    const e = await newEvent(org.id, owner.token);
    const t = await newTT(org.id, e.id, owner.token, { quantity: 10 });
    await setCounts(t.id, 3, 2);
    const detail = (await req('GET', `/api/orgs/${org.id}/events/${e.id}`, owner.token)).json();
    expect(detail.ticket_types[0].remaining).toBe(5);
    expectError(await patchTT(org.id, e.id, t.id, owner.token, { quantity: 4 }), 409, 'quantity_below_sold');
    const ok = await patchTT(org.id, e.id, t.id, owner.token, { quantity: 5 });
    expect(ok.statusCode).toBe(200);
    expect(ok.json().ticket_type).toMatchObject({ quantity: 5, remaining: 0 });
    expect((await patchTT(org.id, e.id, t.id, owner.token, { quantity: 20 })).json().ticket_type.remaining).toBe(15);
  });

  it('the database refuses sold + held above quantity (no oversell, whatever the app does)', async () => {
    const { owner, org } = await orgWithStaff();
    const e = await newEvent(org.id, owner.token);
    const t = await newTT(org.id, e.id, owner.token, { quantity: 2 });
    await expect(setCounts(t.id, 2, 1)).rejects.toMatchObject({ code: '23514' });
  });

  it('an empty body → 200 unchanged', async () => {
    const { owner, org } = await orgWithStaff();
    const e = await newEvent(org.id, owner.token);
    const t = await newTT(org.id, e.id, owner.token);
    const res = await patchTT(org.id, e.id, t.id, owner.token, {});
    expect(res.statusCode).toBe(200);
    expect(res.json().ticket_type).toEqual(t);
  });

  it('404 for an unknown or malformed type, or one of another event', async () => {
    const { owner, org } = await orgWithStaff();
    const e = await newEvent(org.id, owner.token);
    const e2 = await newEvent(org.id, owner.token);
    const t2 = await newTT(org.id, e2.id, owner.token);
    expectError(await patchTT(org.id, e.id, UNKNOWN_ID, owner.token, {}), 404, 'not_found');
    expectError(await patchTT(org.id, e.id, 'zzz', owner.token, {}), 404, 'not_found');
    expectError(await patchTT(org.id, e.id, t2.id, owner.token, {}), 404, 'not_found');
  });

  it('follows 401 → 404 → 400 → 409 event_cancelled → 409 quantity_below_sold', async () => {
    const { owner, outsider, org } = await orgWithStaff();
    const e = await newEvent(org.id, owner.token);
    const t = await newTT(org.id, e.id, owner.token, { quantity: 10 });
    await setCounts(t.id, 5, 0);
    expectError(await patchTT(org.id, e.id, t.id, owner.token, { quantity: 4 }), 409, 'quantity_below_sold');
    await markCancelled(e.id);
    expectError(await patchTT(org.id, e.id, t.id, undefined, { bad: 1 }), 401, 'unauthenticated');
    expectError(await patchTT(org.id, e.id, t.id, outsider.token, { bad: 1 }), 404, 'not_found');
    expectError(await patchTT(org.id, e.id, t.id, owner.token, { bad: 1 }), 400, 'validation_error');
    expectError(await patchTT(org.id, e.id, t.id, owner.token, { quantity: 4 }), 409, 'event_cancelled');
  });
});

describe('cross-tenant writes', () => {
  it('a member of org B cannot write to org A’s event or ticket type through org B → 404, nothing changes', async () => {
    const a = await orgWithStaff();
    const e = await newEvent(a.org.id, a.owner.token);
    const t = await newTT(a.org.id, e.id, a.owner.token);
    const b = await orgWithStaff(); // b.owner is a member of org B only
    const bOrg = b.org.id;
    const tok = b.owner.token;
    expectError(await patchEvent(bOrg, e.id, tok, { title: 'Hijacked' }), 404, 'not_found');
    expectError(await publish(bOrg, e.id, tok), 404, 'not_found');
    expectError(await createTT(bOrg, e.id, tok, { ...TT_BODY, name: 'Injected' }), 404, 'not_found');
    expectError(await patchTT(bOrg, e.id, t.id, tok, { price_cents: 1 }), 404, 'not_found');
    // A's ticket type under one of B's own events is not found either.
    const bEvent = await newEvent(bOrg, tok);
    expectError(await patchTT(bOrg, bEvent.id, t.id, tok, { price_cents: 1 }), 404, 'not_found');
    const after = (await req('GET', `/api/orgs/${a.org.id}/events/${e.id}`, a.owner.token)).json();
    expect(after).toEqual({ event: e, ticket_types: [t] });
  });
});

describe('a member removed while their write waits for the event lock', () => {
  const removeStaff = async (orgId: string, ownerToken: string, staffId: string) => {
    const res = await app.inject({
      method: 'DELETE',
      url: `/api/orgs/${orgId}/members/${staffId}`,
      headers: authHeader(ownerToken),
    });
    expect(res.statusCode, res.body).toBe(204);
  };

  it('gets 404 and changes nothing, for every event write (D-059)', async () => {
    const { owner, staff, org } = await orgWithStaff();
    const e = await newEvent(org.id, owner.token);
    const t = await newTT(org.id, e.id, owner.token);
    const writes = [
      () => patchEvent(org.id, e.id, staff.token, { title: 'Written after removal' }),
      () => publish(org.id, e.id, staff.token),
      () => createTT(org.id, e.id, staff.token, { ...TT_BODY, name: 'Written after removal' }),
      () => patchTT(org.id, e.id, t.id, staff.token, { price_cents: 1 }),
    ];
    for (const write of writes) {
      const before = (await req('GET', `/api/orgs/${org.id}/events/${e.id}`, owner.token)).json();
      const lock = await holdEventLock(e.id);
      const pending = write(); // passes the route's membership check, then queues on the event lock
      await waitForLockWaiters(1);
      await removeStaff(org.id, owner.token, staff.user.id); // commits while the write waits
      await lock.release();
      expectError(await pending, 404, 'not_found');
      expect((await req('GET', `/api/orgs/${org.id}/events/${e.id}`, owner.token)).json()).toEqual(before);
      const add = await req('POST', `/api/orgs/${org.id}/members`, owner.token, {
        email: staff.user.email,
        role: 'staff',
      });
      expect(add.statusCode).toBe(201);
    }
  });

  /** Takes a table lock in a test transaction; released on commit. */
  async function holdTableLock(table: 'events' | 'memberships') {
    const client = await pool.connect();
    await client.query('BEGIN');
    await client.query(`LOCK TABLE ${table} IN EXCLUSIVE MODE`); // fixed names only
    return {
      async release() {
        try {
          await client.query('COMMIT');
        } finally {
          client.release();
        }
      },
    };
  }

  const removeRequest = (orgId: string, ownerToken: string, userId: string) =>
    app.inject({ method: 'DELETE', url: `/api/orgs/${orgId}/members/${userId}`, headers: authHeader(ownerToken) });

  async function eventCount(orgId: string): Promise<number> {
    const { rows } = await pool.query<{ n: number }>('SELECT count(*)::int AS n FROM events WHERE org_id = $1', [
      orgId,
    ]);
    return rows[0]!.n;
  }

  it('create vs removal, removal commits first → 404, no event, no deadlock retries', async () => {
    const { owner, staff, org } = await orgWithStaff();
    const retriesBefore = transactionRetryCount();
    const gate = await holdTableLock('memberships');
    // Removal locks the org row FOR UPDATE, then parks before its DELETE.
    const removal = removeRequest(org.id, owner.token, staff.user.id);
    await waitForLockWaiters(1);
    // Creation passes the route's membership check (a plain read), then queues on the org row behind the removal.
    const creation = createEvent(org.id, staff.token, EVENT_BODY);
    await waitForLockWaiters(2);
    await gate.release();
    expect((await removal).statusCode).toBe(204);
    expectError(await creation, 404, 'not_found');
    expect(await eventCount(org.id)).toBe(0);
    expect(transactionRetryCount()).toBe(retriesBefore);
  });

  it('create vs removal, creation commits first → 201, then removal 204, no deadlock retries', async () => {
    const { owner, staff, org } = await orgWithStaff();
    const retriesBefore = transactionRetryCount();
    const gate = await holdTableLock('events');
    // Creation takes the org (key share) and the caller's membership, then parks before its INSERT.
    const creation = createEvent(org.id, staff.token, EVENT_BODY);
    await waitForLockWaiters(1);
    // Removal queues on the org row behind the creation, instead of deleting the membership underneath it.
    const removal = removeRequest(org.id, owner.token, staff.user.id);
    await waitForLockWaiters(2);
    await gate.release();
    const created = await creation;
    expect(created.statusCode, created.body).toBe(201);
    expect((await removal).statusCode).toBe(204);
    expect(await eventCount(org.id)).toBe(1);
    expect((await req('GET', `/api/orgs/${org.id}/events/${created.json().event.id}`, owner.token)).statusCode).toBe(
      200,
    );
    expectError(await createEvent(org.id, staff.token, EVENT_BODY), 404, 'not_found');
    expect(transactionRetryCount()).toBe(retriesBefore);
  });

  it('a removal that arrives after the write holds the lock waits for the write to commit', async () => {
    const { owner, staff, org } = await orgWithStaff();
    const e = await newEvent(org.id, owner.token);
    // Hold the caller's membership row as a write would (FOR SHARE), then try to remove them.
    const client = await pool.connect();
    await client.query('BEGIN');
    await client.query('SELECT 1 FROM memberships WHERE org_id = $1 AND user_id = $2 FOR SHARE', [
      org.id,
      staff.user.id,
    ]);
    let removed = false;
    const removal = app
      .inject({
        method: 'DELETE',
        url: `/api/orgs/${org.id}/members/${staff.user.id}`,
        headers: authHeader(owner.token),
      })
      .then((r) => {
        removed = true;
        return r;
      });
    await waitForLockWaiters(1);
    expect(removed).toBe(false);
    await client.query('COMMIT');
    client.release();
    expect((await removal).statusCode).toBe(204);
    expectError(await patchEvent(org.id, e.id, staff.token, { title: 'x' }), 404, 'not_found');
  });
});

describe('concurrent edits to different fields', () => {
  it('both survive: each PATCH merges onto the row it locked', async () => {
    const { owner, staff, org } = await orgWithStaff();
    for (let i = 0; i < 10; i++) {
      const e = await newEvent(org.id, owner.token);
      const [a, b, c] = await Promise.all([
        patchEvent(org.id, e.id, owner.token, { title: `Title ${i}` }),
        patchEvent(org.id, e.id, staff.token, { description: `Description ${i}` }),
        patchEvent(org.id, e.id, owner.token, { timezone: 'Europe/London' }),
      ]);
      for (const r of [a, b, c]) expect(r.statusCode, r.body).toBe(200);
      const after = (await req('GET', `/api/orgs/${org.id}/events/${e.id}`, owner.token)).json().event;
      expect(after).toMatchObject({
        title: `Title ${i}`,
        description: `Description ${i}`,
        timezone: 'Europe/London',
        starts_at: '2027-03-14T10:00:00.000Z',
      });
    }
  });

  it('ticket-type edits to different fields both survive', async () => {
    const { owner, staff, org } = await orgWithStaff();
    const e = await newEvent(org.id, owner.token);
    for (let i = 0; i < 10; i++) {
      const t = await newTT(org.id, e.id, owner.token, { name: `Type ${i}` });
      const results = await Promise.all([
        patchTT(org.id, e.id, t.id, owner.token, { price_cents: 1000 + i }),
        patchTT(org.id, e.id, t.id, staff.token, { quantity: 50 + i }),
        patchTT(org.id, e.id, t.id, owner.token, { sales_end: '2027-03-01T00:00:00.000001Z' }),
      ]);
      for (const r of results) expect(r.statusCode, r.body).toBe(200);
      const detail = (await req('GET', `/api/orgs/${org.id}/events/${e.id}`, owner.token)).json();
      expect(detail.ticket_types.find((x: TicketType) => x.id === t.id)).toMatchObject({
        price_cents: 1000 + i,
        quantity: 50 + i,
        sales_end: '2027-03-01T00:00:00.000001Z',
      });
    }
  });
});

describe('GET /api/events (public)', () => {
  it('lists only published events, from every org, oldest first, without auth', async () => {
    const { owner, org } = await orgWithStaff();
    const draft = await newEvent(org.id, owner.token);
    const { event: live } = await publishedEvent(org.id, owner.token);
    const { event: gone } = await publishedEvent(org.id, owner.token);
    await markCancelled(gone.id);
    const other = await orgWithStaff();
    const { event: otherLive } = await publishedEvent(other.org.id, other.owner.token);

    const all = await walk<Event>('/api/events', undefined, 100);
    const ids = all.map((e) => e.id);
    expect(ids).toContain(live.id);
    expect(ids).toContain(otherLive.id);
    expect(ids).not.toContain(draft.id);
    expect(ids).not.toContain(gone.id);
    expect(all.every((e) => e.status === 'published')).toBe(true);
    expect(ids.indexOf(live.id)).toBeLessThan(ids.indexOf(otherLive.id));
    all.forEach(expectEventShape);
  });

  it('?org=<slug> filters to that org; unknown or invalid slug → empty list', async () => {
    const { owner, org } = await orgWithStaff();
    const { event: a } = await publishedEvent(org.id, owner.token);
    const { event: b } = await publishedEvent(org.id, owner.token);
    const other = await orgWithStaff();
    await publishedEvent(other.org.id, other.owner.token);

    const res = await req('GET', `/api/events?org=${org.slug}`);
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({
      items: [expect.objectContaining({ id: a.id }), expect.objectContaining({ id: b.id })],
      next_cursor: null,
    });
    expect((await walk<Event>(`/api/events?org=${org.slug}`, undefined, 1)).map((e) => e.id)).toEqual([a.id, b.id]);
    for (const slug of ['no-such-org-here', 'UPPER', 'x', '%27%20OR%201%3D1--', '']) {
      const r = await req('GET', `/api/events?org=${slug}`);
      expect(r.statusCode, slug).toBe(200);
      expect(r.json()).toEqual({ items: [], next_cursor: null });
    }
  });

  it('a repeated ?org= param → empty list', async () => {
    const { owner, org } = await orgWithStaff();
    await publishedEvent(org.id, owner.token);
    const res = await req('GET', `/api/events?org=${org.slug}&org=${org.slug}`);
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ items: [], next_cursor: null });
  });

  it('a cursor from the unfiltered list is rejected on a filtered one → 400', async () => {
    const { owner, org } = await orgWithStaff();
    await publishedEvent(org.id, owner.token);
    await publishedEvent(org.id, owner.token);
    const cursor = (await req('GET', '/api/events?limit=1')).json().next_cursor;
    expect(cursor).toBeTruthy();
    expectError(
      await req('GET', `/api/events?org=${org.slug}&cursor=${encodeURIComponent(cursor)}`),
      400,
      'validation_error',
    );
    expectError(await req('GET', '/api/events?limit=0'), 400, 'validation_error');
  });
});

describe('GET /api/events/{eventId} (public)', () => {
  it('returns {event, ticket_types} for a published event', async () => {
    const { owner, org } = await orgWithStaff();
    const { event, tt } = await publishedEvent(org.id, owner.token);
    const res = await req('GET', `/api/events/${event.id}`);
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ event, ticket_types: [tt] });
  });

  it('draft, cancelled, unknown and malformed → 404', async () => {
    const { owner, org } = await orgWithStaff();
    const draft = await newEvent(org.id, owner.token);
    const { event: gone } = await publishedEvent(org.id, owner.token);
    await markCancelled(gone.id);
    for (const id of [draft.id, gone.id, UNKNOWN_ID, 'not-an-id']) {
      expectError(await req('GET', `/api/events/${id}`), 404, 'not_found');
    }
  });
});

describe('concurrency', () => {
  it('parallel edits, ticket-type creates and publishes on one event: no errors, no retries', async () => {
    const { owner, staff, org } = await orgWithStaff();
    const e = await newEvent(org.id, owner.token);
    const retriesBefore = transactionRetryCount();
    const results = await Promise.all([
      ...Array.from({ length: 10 }, (_, i) =>
        createTT(org.id, e.id, i % 2 ? owner.token : staff.token, { ...TT_BODY, name: `T${i}` }),
      ),
      ...Array.from({ length: 5 }, (_, i) => patchEvent(org.id, e.id, owner.token, { title: `Title ${i}` })),
      ...Array.from({ length: 5 }, () => publish(org.id, e.id, staff.token)),
    ]);
    for (const r of results.slice(0, 15)) expect(r.statusCode, r.body).toBeLessThan(300);
    for (const r of results.slice(15)) expect([200, 409]).toContain(r.statusCode);
    expect(transactionRetryCount()).toBe(retriesBefore);
    const detail = (await req('GET', `/api/orgs/${org.id}/events/${e.id}`, owner.token)).json();
    expect(detail.ticket_types).toHaveLength(10);
  });

  it('parallel quantity cuts never take quantity below sold + held', async () => {
    const { owner, org } = await orgWithStaff();
    const e = await newEvent(org.id, owner.token);
    const t = await newTT(org.id, e.id, owner.token, { quantity: 100 });
    await setCounts(t.id, 30, 20);
    const results = await Promise.all(
      Array.from({ length: 20 }, (_, i) => patchTT(org.id, e.id, t.id, owner.token, { quantity: 40 + i })),
    );
    for (const r of results) {
      if (40 + results.indexOf(r) < 50) expectError(r, 409, 'quantity_below_sold');
      else expect(r.statusCode).toBe(200);
    }
    const { rows } = await pool.query('SELECT quantity, sold_count, held_count FROM ticket_types WHERE id = $1', [
      t.id,
    ]);
    expect(rows[0].quantity).toBeGreaterThanOrEqual(rows[0].sold_count + rows[0].held_count);
  });
});
