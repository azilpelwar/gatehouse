// Slice 11 `csv-import`: POST /api/orgs/{orgId}/events/{eventId}/attendees/import. Contract: SPEC "CSV import",
// docs/API.md "POST /api/orgs/{orgId}/events/{eventId}/attendees/import", docs/PLAN.md slice 11 (+ CR-1.22);
// decisions D-024 (type names unique, case-insensitive), D-039 (drafts ok, cancelled → 409), D-040 (parsing),
// D-053 / D-077 (inline expiry sized by waiting demand), D-072 (expiry commits even when the request is rejected).
import { randomUUID } from 'node:crypto';
import type { FastifyInstance, LightMyRequestResponse } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { pool, transactionRetryCount } from '../src/db/pool.js';
import { authHeader, createTestApp } from './helpers/app.js';
import { createUser, uniqueEmail } from './helpers/auth.js';
import { resetDb } from './helpers/db.js';
import { fileUpload, multipart } from './helpers/multipart.js';

const HOOK_HOST = 'hooks.example.test';
const GOOD_CARD = '4242424242424242';
const UNKNOWN_ID = '00000000-0000-4000-8000-000000000000';
const CODE = /^[A-Za-z0-9_-]{43}$/;
const MAX_BYTES = 1_048_576;
const HEADER = 'email,name,ticket_type';
const ALL_HOOK_TYPES = ['order.paid', 'order.refunded', 'ticket.checked_in', 'waitlist.promoted', 'event.cancelled'];

/** Sweeper off (overdue holds stay pending until a request touches their type), webhook worker off (rows stay). */
let app: FastifyInstance;

beforeAll(async () => {
  await resetDb();
  app = await createTestApp({
    config: { webhookAllowedHosts: [HOOK_HOST], webhookWorkerEnabled: false, orderSweeperEnabled: false },
  });
  await app.ready();
});

afterAll(async () => {
  await app?.close();
  await pool.end();
});

// ---- helpers ------------------------------------------------------------------------------------------------------

type User = Awaited<ReturnType<typeof createUser>>;
type Org = { id: string; base: string; owner: User; staff: User };
type EventFixture = { id: string; tt: Record<string, string> };
type TypeSpec = { name: string; quantity?: number; price_cents?: number; sales_start?: string; sales_end?: string };
type ImportResult = { imported: number; errors: { row: number; reason: string }[] };

const req = (method: 'GET' | 'POST' | 'DELETE', url: string, token?: string, payload?: unknown) =>
  app.inject({
    method,
    url,
    headers: token ? authHeader(token) : {},
    ...(payload === undefined ? {} : { payload: payload as object }),
  });

function expectError(res: LightMyRequestResponse, status: number, code: string) {
  expect(res.statusCode, res.body).toBe(status);
  expect(res.headers['content-type']).toMatch(/^application\/json/);
  expect(res.json()).toEqual({ error: { code, message: expect.any(String) } });
}

async function create(url: string, token: string, payload: object, key: string): Promise<string> {
  const res = await req('POST', url, token, payload);
  expect(res.statusCode, res.body).toBe(201);
  return res.json()[key].id as string;
}

let slugN = 0;
const uniqueSlug = () => `imp-${process.pid}-${Date.now().toString(36)}-${++slugN}`;

async function newOrg(name = 'Import org'): Promise<Org> {
  const owner = await createUser(app, { name: 'Owner' });
  const id = await create('/api/orgs', owner.token, { name, slug: uniqueSlug() }, 'org');
  const staff = await createUser(app, { name: 'Staff' });
  const add = await req('POST', `/api/orgs/${id}/members`, owner.token, { email: staff.user.email, role: 'staff' });
  expect(add.statusCode, add.body).toBe(201);
  return { id, base: `/api/orgs/${id}`, owner, staff };
}

async function addStaff(org: Org): Promise<User> {
  const staff = await createUser(app, { name: 'Team Staff' });
  const add = await req('POST', `${org.base}/members`, org.owner.token, { email: staff.user.email, role: 'staff' });
  expect(add.statusCode, add.body).toBe(201);
  return staff;
}

async function staffIn(org: Org, team: string, role: 'lead' | 'member'): Promise<User> {
  const staff = await addStaff(org);
  const join = await req('POST', `${org.base}/teams/${team}/members`, org.owner.token, {
    user_id: staff.user.id,
    role,
  });
  expect(join.statusCode, join.body).toBe(201);
  return staff;
}

async function hook(org: Org): Promise<string> {
  return create(
    `${org.base}/webhooks`,
    org.owner.token,
    { url: `https://${HOOK_HOST}/import`, events: ALL_HOOK_TYPES },
    'webhook',
  );
}

/** An event in 2099 with the given ticket types (price 2500, quantity 100 unless set); published unless told not to. */
async function newEvent(
  org: Org,
  {
    types = [{ name: 'General' }],
    publish = true,
    team,
  }: { types?: TypeSpec[]; publish?: boolean; team?: string } = {},
): Promise<EventFixture> {
  const id = await create(
    `${org.base}/events`,
    org.owner.token,
    {
      title: 'Import test event',
      timezone: 'UTC',
      starts_at_local: '2099-06-01T18:00',
      ends_at_local: '2099-06-01T23:00',
      ...(team ? { team_id: team } : {}),
    },
    'event',
  );
  const tt: Record<string, string> = {};
  for (const spec of types) {
    tt[spec.name] = await create(
      `${org.base}/events/${id}/ticket-types`,
      org.owner.token,
      { price_cents: 2500, quantity: 100, ...spec },
      'ticket_type',
    );
  }
  if (publish) {
    const res = await req('POST', `${org.base}/events/${id}/publish`, org.owner.token);
    expect(res.statusCode, res.body).toBe(200);
  }
  return { id, tt };
}

const importUrl = (org: Org | string, eventId: string) =>
  `${typeof org === 'string' ? `/api/orgs/${org}` : org.base}/events/${eventId}/attendees/import`;

/** POSTs `content` as the `file` part of a multipart body. */
function importCsv(org: Org | string, eventId: string, token: string | undefined, content: string | Buffer) {
  const body = fileUpload(content, 'attendees.csv', 'text/csv');
  return app.inject({
    method: 'POST',
    url: importUrl(org, eventId),
    headers: { ...(token ? authHeader(token) : {}), ...body.headers },
    payload: body.payload,
  });
}

function expectImported(res: LightMyRequestResponse, imported: number, errors: ImportResult['errors'] = []) {
  expect(res.statusCode, res.body).toBe(200);
  expect(res.headers['content-type']).toMatch(/^application\/json/);
  const body = res.json() as ImportResult;
  expect(Object.keys(body).sort()).toEqual(['errors', 'imported']);
  for (const e of body.errors) expect(Object.keys(e).sort()).toEqual(['reason', 'row']);
  expect(body).toEqual({ imported, errors });
}

/** Lines joined with `eol`, ending with `eol`. */
const csv = (lines: string[], eol = '\n') => lines.join(eol) + eol;

/** `n` valid data rows for `type`, unique emails. */
function rows(n: number, type = 'General', prefix = 'row'): string[] {
  const tag = randomUUID().slice(0, 8);
  return Array.from({ length: n }, (_, i) => `${prefix}-${tag}-${i}@example.com,Guest ${i},${type}`);
}

type CompRow = {
  id: string;
  order_id: string | null;
  ticket_type_id: string;
  holder_email: string;
  holder_name: string;
  code: string;
  status: string;
  price_cents: number;
};

/** Every ticket of the event without an order (comps), by holder email then name. */
async function comps(eventId: string): Promise<CompRow[]> {
  const { rows: r } = await pool.query<CompRow>(
    `SELECT id, order_id, ticket_type_id, holder_email, holder_name, code, status, price_cents::int AS price_cents
       FROM tickets WHERE event_id = $1 AND order_id IS NULL ORDER BY holder_email, holder_name`,
    [eventId],
  );
  return r;
}

async function ticketCount(eventId: string): Promise<number> {
  const { rows: r } = await pool.query<{ n: number }>('SELECT count(*)::int AS n FROM tickets WHERE event_id = $1', [
    eventId,
  ]);
  return r[0]!.n;
}

async function counts(ttId: string): Promise<{ held_count: number; sold_count: number }> {
  const { rows: r } = await pool.query<{ held_count: number; sold_count: number }>(
    'SELECT held_count, sold_count FROM ticket_types WHERE id = $1',
    [ttId],
  );
  return r[0]!;
}

async function countWhere(sql: string, params: unknown[]): Promise<number> {
  const { rows: r } = await pool.query<{ n: number }>(sql, params);
  return r[0]!.n;
}

const orderCount = (eventId: string) =>
  countWhere('SELECT count(*)::int AS n FROM orders WHERE event_id = $1', [eventId]);
const ledgerCount = (orgId: string) =>
  countWhere('SELECT count(*)::int AS n FROM ledger_entries WHERE org_id = $1', [orgId]);
const outboxCount = (orgId: string) =>
  countWhere('SELECT count(*)::int AS n FROM webhook_events WHERE org_id = $1', [orgId]);

/** `remaining` per ticket type id as the org event detail reports it (works for drafts too). */
async function remaining(org: Org, eventId: string): Promise<Record<string, number>> {
  const res = await req('GET', `${org.base}/events/${eventId}`, org.owner.token);
  expect(res.statusCode, res.body).toBe(200);
  const types = res.json().ticket_types as { id: string; remaining: number }[];
  return Object.fromEntries(types.map((t) => [t.id, t.remaining]));
}

/** Places a pending order of `quantity` on one type as a fresh buyer. */
async function hold(event: EventFixture, type: string, quantity = 1) {
  const buyer = await createUser(app, { name: 'Holder' });
  const res = await app.inject({
    method: 'POST',
    url: `/api/events/${event.id}/orders`,
    headers: { ...authHeader(buyer.token), 'idempotency-key': randomUUID() },
    payload: { items: [{ ticket_type_id: event.tt[type]!, quantity }] },
  });
  expect(res.statusCode, res.body).toBe(201);
  const order = res.json().order as { id: string; status: string; total_cents: number };
  expect(order.status).toBe('pending');
  return { buyer, order };
}

async function buy(event: EventFixture, type: string, quantity = 1) {
  const { buyer, order } = await hold(event, type, quantity);
  const paid = await req('POST', `/api/orders/${order.id}/pay`, buyer.token, { card_number: GOOD_CARD });
  expect(paid.statusCode, paid.body).toBe(200);
  return { buyer, orderId: order.id, tickets: paid.json().tickets as { id: string }[] };
}

/** Makes pending orders overdue by moving their deadline into the past (DB clock, D-051). */
async function makeOverdue(orderIds: string[]) {
  const res = await pool.query(
    "UPDATE orders SET expires_at = clock_timestamp() - interval '5 seconds' WHERE id = ANY($1) AND status = 'pending'",
    [orderIds],
  );
  expect(res.rowCount).toBe(orderIds.length);
}

async function orderStatus(orderId: string): Promise<string | undefined> {
  const { rows: r } = await pool.query<{ status: string }>('SELECT status FROM orders WHERE id = $1', [orderId]);
  return r[0]?.status;
}

async function ordersOf(userId: string, eventId: string) {
  const { rows: r } = await pool.query<{ id: string; status: string }>(
    'SELECT id, status FROM orders WHERE user_id = $1 AND event_id = $2 ORDER BY created_at, id',
    [userId, eventId],
  );
  return r;
}

async function cancelEvent(org: Org, eventId: string) {
  const res = await req('POST', `${org.base}/events/${eventId}/cancel`, org.owner.token);
  expect(res.statusCode, res.body).toBe(200);
  expect(res.json().event.status).toBe('cancelled');
}

/** A CSV with header plus extra `notes` column whose single data row is padded to exactly `bytes` bytes. */
function paddedFile(bytes: number): string {
  const head = 'email,name,ticket_type,notes\n';
  const prefix = `pad-${randomUUID().slice(0, 8)}@example.com,Pad Row,General,`;
  const fixed = Buffer.byteLength(head + prefix + '\n', 'utf8');
  const content = head + prefix + 'x'.repeat(bytes - fixed) + '\n';
  expect(Buffer.byteLength(content, 'utf8')).toBe(bytes);
  return content;
}

// ---------------------------------------------------------------------------------------------------------------------

describe('POST /api/orgs/{orgId}/events/{eventId}/attendees/import — happy path', () => {
  it('imports 3 valid rows as comps: 200 {imported: 3, errors: []}, no order/ledger/webhook, remaining down by 3', async () => {
    const org = await newOrg();
    await hook(org);
    const event = await newEvent(org, { types: [{ name: 'General' }, { name: 'VIP', quantity: 10 }] });
    const before = await remaining(org, event.id);
    const [orders0, ledger0, outbox0] = [
      await orderCount(event.id),
      await ledgerCount(org.id),
      await outboxCount(org.id),
    ];

    const res = await importCsv(
      org,
      event.id,
      org.owner.token,
      csv([HEADER, 'ann@example.com,Ann Lee,General', 'bob@example.com,Bob Ray,VIP', 'cy@example.com,Cy Fox,General']),
    );
    expectImported(res, 3);

    const tickets = await comps(event.id);
    expect(tickets).toEqual([
      expect.objectContaining({
        holder_email: 'ann@example.com',
        holder_name: 'Ann Lee',
        ticket_type_id: event.tt.General,
      }),
      expect.objectContaining({
        holder_email: 'bob@example.com',
        holder_name: 'Bob Ray',
        ticket_type_id: event.tt.VIP,
      }),
      expect.objectContaining({
        holder_email: 'cy@example.com',
        holder_name: 'Cy Fox',
        ticket_type_id: event.tt.General,
      }),
    ]);
    for (const t of tickets) {
      expect(t).toMatchObject({ order_id: null, price_cents: 0, status: 'valid' });
      expect(t.code).toMatch(CODE);
    }
    expect(new Set(tickets.map((t) => t.code)).size).toBe(3);
    expect(await ticketCount(event.id)).toBe(3);

    expect(await orderCount(event.id)).toBe(orders0);
    expect(await ledgerCount(org.id)).toBe(ledger0);
    expect(await outboxCount(org.id)).toBe(outbox0);

    expect(await counts(event.tt.General!)).toEqual({ held_count: 0, sold_count: 2 });
    expect(await counts(event.tt.VIP!)).toEqual({ held_count: 0, sold_count: 1 });
    const after = await remaining(org, event.id);
    expect(after[event.tt.General!]).toBe(before[event.tt.General!]! - 2);
    expect(after[event.tt.VIP!]).toBe(before[event.tt.VIP!]! - 1);
    expect(after[event.tt.General!]! + after[event.tt.VIP!]!).toBe(
      before[event.tt.General!]! + before[event.tt.VIP!]! - 3,
    );
  });

  it('header only → 200 {"imported": 0, "errors": []}, with or without a trailing newline or blank lines', async () => {
    const org = await newOrg();
    const event = await newEvent(org);
    for (const content of [HEADER, `${HEADER}\n`, `${HEADER}\r\n`, `${HEADER}\n\n\n`]) {
      expectImported(await importCsv(org, event.id, org.owner.token, content), 0);
    }
    expect(await ticketCount(event.id)).toBe(0);
    expect(await counts(event.tt.General!)).toEqual({ held_count: 0, sold_count: 0 });
  });

  it('trims email and name, keeps the email’s case, and ignores sales windows', async () => {
    const org = await newOrg();
    const event = await newEvent(org, {
      types: [
        { name: 'Closed', sales_start: '2020-01-01T00:00:00Z', sales_end: '2020-06-01T00:00:00Z' },
        { name: 'Later', sales_start: '2098-01-01T00:00:00Z' },
      ],
    });
    expectImported(
      await importCsv(
        org,
        event.id,
        org.owner.token,
        csv([HEADER, '  Mixed.Case@Example.COM  ,   Padded Name   ,Closed', 'later@example.com,Later Guest,Later']),
      ),
      2,
    );
    const tickets = await comps(event.id);
    expect(tickets.map((t) => [t.holder_email, t.holder_name, t.ticket_type_id])).toEqual([
      ['Mixed.Case@Example.COM', 'Padded Name', event.tt.Closed],
      ['later@example.com', 'Later Guest', event.tt.Later],
    ]);
  });
});

describe('POST .../attendees/import — row validation', () => {
  it('reports invalid rows with 1-based data-row numbers (blank lines not counted), first failing reason wins, valid rows import', async () => {
    const org = await newOrg();
    const event = await newEvent(org, { types: [{ name: 'General' }] });
    const long = 'L'.repeat(201);
    const max = 'M'.repeat(200);
    const email254 = `${'a'.repeat(64)}@${'b'.repeat(63)}.${'c'.repeat(63)}.${'d'.repeat(57)}.com`;
    const email255 = `${'a'.repeat(64)}@${'b'.repeat(63)}.${'c'.repeat(63)}.${'d'.repeat(58)}.com`;
    expect(email254).toHaveLength(254);
    expect(email255).toHaveLength(255);
    const content = csv([
      HEADER,
      'ok1@example.com,Alice,General', // 1 valid
      '',
      'bad-email,Bob,General', // 2
      'ok2@example.com,,General', // 3
      'only,two', // 4
      'ok3@example.com,Carol,General,extra', // 5
      'ok4@example.com,Na\u0000me,General', // 6
      `ok5@example.com,${long},General`, // 7
      'ok6@example.com,Dave,Nope', // 8
      '',
      '',
      'bad,,Nope', // 9: email checked before name and type
      'ok7@example.com,   ,Nope', // 10: name before type
      `ok8@example.com,${long},Nope`, // 11: length before type
      'bad\u0000email,Eve,General', // 12: NUL before email
      `${email255},Frank,General`, // 13
      `${email254},Grace,General`, // 14 valid
      '  ok9@example.com  ,  Heidi  ,General', // 15 valid
      'x\u0000,y', // 16: column count before NUL
      `ok10@example.com,${max},General`, // 17 valid (200 chars)
      ',Ivan,General', // 18: empty email
      'missing-domain@,Judy,General', // 19
    ]);
    const res = await importCsv(org, event.id, org.owner.token, content);
    expectImported(res, 4, [
      { row: 2, reason: 'invalid email' },
      { row: 3, reason: 'name is required' },
      { row: 4, reason: 'wrong number of columns' },
      { row: 5, reason: 'wrong number of columns' },
      { row: 6, reason: 'invalid characters' },
      { row: 7, reason: 'name too long' },
      { row: 8, reason: 'unknown ticket type' },
      { row: 9, reason: 'invalid email' },
      { row: 10, reason: 'name is required' },
      { row: 11, reason: 'name too long' },
      { row: 12, reason: 'invalid characters' },
      { row: 13, reason: 'invalid email' },
      { row: 16, reason: 'wrong number of columns' },
      { row: 18, reason: 'invalid email' },
      { row: 19, reason: 'invalid email' },
    ]);
    const tickets = await comps(event.id);
    expect(tickets.map((t) => [t.holder_email, t.holder_name]).sort()).toEqual(
      [
        ['ok1@example.com', 'Alice'],
        [email254, 'Grace'],
        ['ok9@example.com', 'Heidi'],
        ['ok10@example.com', max],
      ].sort(),
    );
    expect(await counts(event.tt.General!)).toEqual({ held_count: 0, sold_count: 4 });
  });

  it('a file of only invalid rows → 200 {imported: 0} with every row reported, nothing created', async () => {
    const org = await newOrg();
    const event = await newEvent(org);
    expectImported(
      await importCsv(org, event.id, org.owner.token, csv([HEADER, 'nope,A,General', 'x@example.com,,General'])),
      0,
      [
        { row: 1, reason: 'invalid email' },
        { row: 2, reason: 'name is required' },
      ],
    );
    expect(await ticketCount(event.id)).toBe(0);
    expect(await counts(event.tt.General!)).toEqual({ held_count: 0, sold_count: 0 });
  });
});

describe('POST .../attendees/import — ticket type names', () => {
  it('matches the type name case-insensitively with surrounding spaces; a name from another event is unknown', async () => {
    const org = await newOrg();
    const event = await newEvent(org, { types: [{ name: 'General Admission' }] });
    await newEvent(org, { types: [{ name: 'VIP' }] }); // same org, other event
    const res = await importCsv(
      org,
      event.id,
      org.owner.token,
      csv([
        HEADER,
        'a@example.com,A,general admission',
        'b@example.com,B,  GENERAL ADMISSION  ',
        'c@example.com,C,VIP',
        'd@example.com,D,Backstage',
        'e@example.com,E,General',
        'f@example.com,F,',
      ]),
    );
    expectImported(res, 2, [
      { row: 3, reason: 'unknown ticket type' },
      { row: 4, reason: 'unknown ticket type' },
      { row: 5, reason: 'unknown ticket type' },
      { row: 6, reason: 'unknown ticket type' },
    ]);
    const tickets = await comps(event.id);
    expect(tickets.map((t) => [t.holder_email, t.ticket_type_id])).toEqual([
      ['a@example.com', event.tt['General Admission']],
      ['b@example.com', event.tt['General Admission']],
    ]);
  });
});

describe('POST .../attendees/import — header row', () => {
  it('returns 400 when the header misses a required column, and creates nothing', async () => {
    const org = await newOrg();
    const event = await newEvent(org);
    for (const header of ['email,name', 'name,ticket_type', 'email,ticket_type', 'mail,name,ticket_type', 'a,b,c']) {
      expectError(
        await importCsv(org, event.id, org.owner.token, csv([header, 'x@example.com,X,General'])),
        400,
        'validation_error',
      );
    }
    expect(await ticketCount(event.id)).toBe(0);
    expect(await counts(event.tt.General!)).toEqual({ held_count: 0, sold_count: 0 });
  });

  it('returns 400 when a required column appears twice', async () => {
    const org = await newOrg();
    const event = await newEvent(org);
    for (const header of ['email,name,ticket_type,Email', 'email,name,ticket_type, NAME ']) {
      expectError(
        await importCsv(org, event.id, org.owner.token, csv([header, 'x@example.com,X,General,y@example.com'])),
        400,
        'validation_error',
      );
    }
    expect(await ticketCount(event.id)).toBe(0);
  });

  it('accepts reordered, upper-case, space-padded header cells and ignores extra columns', async () => {
    const org = await newOrg();
    const event = await newEvent(org, { types: [{ name: 'General' }, { name: 'VIP' }] });
    const res = await importCsv(
      org,
      event.id,
      org.owner.token,
      csv([
        ' TICKET_TYPE , Notes ,Name,EMAIL',
        'VIP,allergic to nuts,Zed Q,zed@example.com',
        'General,,Amy B,amy@example.com',
      ]),
    );
    expectImported(res, 2);
    const tickets = await comps(event.id);
    expect(tickets.map((t) => [t.holder_email, t.holder_name, t.ticket_type_id])).toEqual([
      ['amy@example.com', 'Amy B', event.tt.General],
      ['zed@example.com', 'Zed Q', event.tt.VIP],
    ]);
  });
});

describe('POST .../attendees/import — request body', () => {
  let org: Org;
  let event: EventFixture;
  beforeAll(async () => {
    org = await newOrg();
    event = await newEvent(org);
  });

  it('returns 400 for a JSON body (not multipart)', async () => {
    const res = await req('POST', importUrl(org, event.id), org.owner.token, {
      file: `${HEADER}\nx@example.com,X,General\n`,
    });
    expectError(res, 400, 'validation_error');
  });

  it('returns 400 for multipart without a `file` part (other field, or a file under another name)', async () => {
    const content = csv([HEADER, 'x@example.com,X,General']);
    for (const parts of [
      [{ name: 'note', content: 'hello' }],
      [{ name: 'upload', filename: 'a.csv', contentType: 'text/csv', content }],
    ]) {
      const body = multipart(parts);
      const res = await app.inject({
        method: 'POST',
        url: importUrl(org, event.id),
        headers: { ...authHeader(org.owner.token), ...body.headers },
        payload: body.payload,
      });
      expectError(res, 400, 'validation_error');
    }
  });

  it('returns 400 for invalid UTF-8, an unterminated quoted field and an empty file', async () => {
    const badUtf8 = Buffer.concat([
      Buffer.from(`${HEADER}\nx@example.com,Ab`, 'utf8'),
      Buffer.from([0xc3, 0x28, 0xff]),
      Buffer.from(',General\n', 'utf8'),
    ]);
    expectError(await importCsv(org, event.id, org.owner.token, badUtf8), 400, 'validation_error');
    expectError(
      await importCsv(org, event.id, org.owner.token, `${HEADER}\nx@example.com,"Unclosed name,General\n`),
      400,
      'validation_error',
    );
    expectError(await importCsv(org, event.id, org.owner.token, Buffer.alloc(0)), 400, 'validation_error');
    expect(await ticketCount(event.id)).toBe(0);
  });
});

describe('POST .../attendees/import — size limits', () => {
  it('returns 413 payload_too_large for a 1,048,577-byte file; exactly 1,048,576 bytes is accepted', async () => {
    const org = await newOrg();
    const event = await newEvent(org);
    expectError(await importCsv(org, event.id, org.owner.token, paddedFile(MAX_BYTES + 1)), 413, 'payload_too_large');
    expect(await ticketCount(event.id)).toBe(0);
    expectImported(await importCsv(org, event.id, org.owner.token, paddedFile(MAX_BYTES)), 1);
    expect(await ticketCount(event.id)).toBe(1);
  });

  it('size beats format: an oversized file of invalid UTF-8 → 413', async () => {
    const org = await newOrg();
    const event = await newEvent(org);
    const content = Buffer.concat([Buffer.from(`${HEADER}\n`, 'utf8'), Buffer.alloc(MAX_BYTES, 0xff)]);
    expectError(await importCsv(org, event.id, org.owner.token, content), 413, 'payload_too_large');
  });

  it('returns 413 for 1,001 data rows (valid or not) and creates nothing; 1,000 rows (blank lines ignored) → 200', async () => {
    const org = await newOrg();
    const event = await newEvent(org, { types: [{ name: 'General', quantity: 5000 }] });
    expectError(
      await importCsv(org, event.id, org.owner.token, csv([HEADER, ...rows(1001)])),
      413,
      'payload_too_large',
    );
    const invalid = Array.from({ length: 1001 }, (_, i) => `not-an-email-${i},Name,General`);
    expectError(await importCsv(org, event.id, org.owner.token, csv([HEADER, ...invalid])), 413, 'payload_too_large');
    expect(await ticketCount(event.id)).toBe(0);
    expect(await counts(event.tt.General!)).toEqual({ held_count: 0, sold_count: 0 });

    const thousand = rows(1000);
    const withBlanks = [HEADER, ...thousand.slice(0, 500), '', '', ...thousand.slice(500), ''];
    expectImported(await importCsv(org, event.id, org.owner.token, csv(withBlanks)), 1000);
    expect(await ticketCount(event.id)).toBe(1000);
    expect(await counts(event.tt.General!)).toEqual({ held_count: 0, sold_count: 1000 });
  });

  it('precedence: 400 (bad header) before 413 (rows) before 409 event_cancelled; 413 (size) first of all', async () => {
    const org = await newOrg();
    const event = await newEvent(org, { types: [{ name: 'General', quantity: 1 }] });
    await cancelEvent(org, event.id);
    expectError(await importCsv(org, event.id, org.owner.token, paddedFile(MAX_BYTES + 1)), 413, 'payload_too_large');
    expectError(
      await importCsv(
        org,
        event.id,
        org.owner.token,
        csv(['email,name', ...rows(1001).map((r) => r.split(',').slice(0, 2).join(','))]),
      ),
      400,
      'validation_error',
    );
    expectError(
      await importCsv(org, event.id, org.owner.token, csv([HEADER, ...rows(1001)])),
      413,
      'payload_too_large',
    );
    expectError(await importCsv(org, event.id, org.owner.token, csv([HEADER, ...rows(5)])), 409, 'event_cancelled');
  });
});

describe('POST .../attendees/import — sold out', () => {
  it('returns 409 sold_out when valid rows exceed remaining, and creates nothing', async () => {
    const org = await newOrg();
    const event = await newEvent(org, { types: [{ name: 'General', quantity: 3 }] });
    await buy(event, 'General', 1); // remaining 2
    const ticketsBefore = await ticketCount(event.id);
    expectError(await importCsv(org, event.id, org.owner.token, csv([HEADER, ...rows(3)])), 409, 'sold_out');
    expect(await ticketCount(event.id)).toBe(ticketsBefore);
    expect(await comps(event.id)).toEqual([]);
    expect(await counts(event.tt.General!)).toEqual({ held_count: 0, sold_count: 1 });
    expect((await remaining(org, event.id))[event.tt.General!]).toBe(2);
    // Exactly the remaining 2 fit.
    expectImported(await importCsv(org, event.id, org.owner.token, csv([HEADER, ...rows(2)])), 2);
    expect(await counts(event.tt.General!)).toEqual({ held_count: 0, sold_count: 3 });
  });

  it('counts live holds: a pending order’s units are not available', async () => {
    const org = await newOrg();
    const event = await newEvent(org, { types: [{ name: 'General', quantity: 3 }] });
    await hold(event, 'General', 1);
    expectError(await importCsv(org, event.id, org.owner.token, csv([HEADER, ...rows(3)])), 409, 'sold_out');
    expect(await comps(event.id)).toEqual([]);
    expect(await counts(event.tt.General!)).toEqual({ held_count: 1, sold_count: 0 });
  });

  it('rejects the whole file when only one of two types overflows (nothing created on the other)', async () => {
    const org = await newOrg();
    const event = await newEvent(org, {
      types: [
        { name: 'General', quantity: 5 },
        { name: 'VIP', quantity: 1 },
      ],
    });
    expectError(
      await importCsv(org, event.id, org.owner.token, csv([HEADER, ...rows(2, 'General'), ...rows(2, 'VIP')])),
      409,
      'sold_out',
    );
    expect(await comps(event.id)).toEqual([]);
    expect(await counts(event.tt.General!)).toEqual({ held_count: 0, sold_count: 0 });
    expect(await counts(event.tt.VIP!)).toEqual({ held_count: 0, sold_count: 0 });
  });

  it('only valid rows count against remaining', async () => {
    const org = await newOrg();
    const event = await newEvent(org, { types: [{ name: 'VIP', quantity: 1 }] });
    expectImported(
      await importCsv(org, event.id, org.owner.token, csv([HEADER, 'v@example.com,Valid,VIP', 'broken,Invalid,VIP'])),
      1,
      [{ row: 2, reason: 'invalid email' }],
    );
    expect(await counts(event.tt.VIP!)).toEqual({ held_count: 0, sold_count: 1 });
  });
});

describe('POST .../attendees/import — CSV format', () => {
  it('handles a BOM, quoted fields (comma, escaped quote, embedded newline) and CRLF line ends', async () => {
    const org = await newOrg();
    const event = await newEvent(org, { types: [{ name: 'General' }, { name: 'Late, Night' }] });
    const content =
      '﻿' +
      'email,name,ticket_type\r\n' +
      '"quote@example.com","Smith, Jane ""JJ""",General\r\n' +
      '\r\n' +
      'newline@example.com,"Line one\nLine two","General"\r\n' +
      'comma@example.com,Plain,"Late, Night"\r\n' +
      'last@example.com,"No ""trailing"" newline",general';
    expectImported(await importCsv(org, event.id, org.owner.token, content), 4);
    const tickets = await comps(event.id);
    expect(tickets.map((t) => [t.holder_email, t.holder_name, t.ticket_type_id])).toEqual([
      ['comma@example.com', 'Plain', event.tt['Late, Night']],
      ['last@example.com', 'No "trailing" newline', event.tt.General],
      ['newline@example.com', 'Line one\nLine two', event.tt.General],
      ['quote@example.com', 'Smith, Jane "JJ"', event.tt.General],
    ]);
  });

  it('counts a quoted multi-line record as one row in error numbering', async () => {
    const org = await newOrg();
    const event = await newEvent(org);
    const content = csv([HEADER, 'a@example.com,"Two\r\nlines",General', 'bad,B,General'], '\r\n');
    expectImported(await importCsv(org, event.id, org.owner.token, content), 1, [{ row: 2, reason: 'invalid email' }]);
  });
});

describe('POST .../attendees/import — event state', () => {
  it('returns 409 event_cancelled on a cancelled event and creates nothing', async () => {
    const org = await newOrg();
    const event = await newEvent(org);
    await cancelEvent(org, event.id);
    expectError(await importCsv(org, event.id, org.owner.token, csv([HEADER, ...rows(2)])), 409, 'event_cancelled');
    expect(await ticketCount(event.id)).toBe(0);
  });

  it('imports into a draft event', async () => {
    const org = await newOrg();
    const event = await newEvent(org, { publish: false, types: [{ name: 'General', quantity: 10 }] });
    expectImported(await importCsv(org, event.id, org.owner.token, csv([HEADER, ...rows(2)])), 2);
    expect(await comps(event.id)).toHaveLength(2);
    expect((await remaining(org, event.id))[event.tt.General!]).toBe(8);
  });
});

describe('POST .../attendees/import — auth and access', () => {
  it('401 without or with a bad token; 404 for non-members, other orgs’ events, unknown ids; staff allowed', async () => {
    const org = await newOrg();
    const other = await newOrg('Other import org');
    const event = await newEvent(org);
    const foreign = await newEvent(other);
    const outsider = await createUser(app);
    const file = csv([HEADER, 'x@example.com,X,General']);

    expectError(await importCsv(org, event.id, undefined, file), 401, 'unauthenticated');
    expectError(await importCsv(org, event.id, 'not-a-token', file), 401, 'unauthenticated');
    expectError(await req('POST', importUrl(org, event.id), undefined, { a: 1 }), 401, 'unauthenticated');

    expectError(await importCsv(org, event.id, outsider.token, file), 404, 'not_found');
    expectError(await importCsv(org, event.id, other.owner.token, file), 404, 'not_found');
    expectError(await importCsv(org, foreign.id, org.owner.token, file), 404, 'not_found');
    expectError(await importCsv(org, UNKNOWN_ID, org.owner.token, file), 404, 'not_found');
    expectError(await importCsv(org, 'not-a-uuid', org.owner.token, file), 404, 'not_found');
    expectError(await importCsv(UNKNOWN_ID, event.id, org.owner.token, file), 404, 'not_found');
    // A non-member never learns about the upload: 404, not 413 / 400.
    expectError(await importCsv(org, event.id, outsider.token, paddedFile(MAX_BYTES + 1)), 404, 'not_found');
    expectError(await req('POST', importUrl(org, event.id), outsider.token, { a: 1 }), 404, 'not_found');
    expect(await ticketCount(event.id)).toBe(0);
    expect(await ticketCount(foreign.id)).toBe(0);

    expectImported(await importCsv(org, event.id, org.staff.token, file), 1);
    expect((await comps(event.id)).map((t) => t.holder_email)).toEqual(['x@example.com']);
  });
});

describe('CR-1 team visibility on import [CR-1.22]', () => {
  it('returns 404 to staff who do not cover the event before reading the body; covering staff import', async () => {
    const org = await newOrg('Import teams');
    const music = await create(`${org.base}/teams`, org.owner.token, { name: 'Music' }, 'team');
    const sports = await create(`${org.base}/teams`, org.owner.token, { name: 'Sports' }, 'team');
    const musicMember = await staffIn(org, music, 'member');
    const sportsMember = await staffIn(org, sports, 'member');
    const sportsLead = await staffIn(org, sports, 'lead');
    const event = await newEvent(org, { team: music });
    const file = csv([HEADER, 'fan@example.com,Music Fan,General']);
    const noFile = multipart([{ name: 'note', content: 'hello' }]);
    const badUtf8 = Buffer.concat([Buffer.from(`${HEADER}\n`, 'utf8'), Buffer.from([0xff, 0xfe, 0xfd])]);

    for (const blocked of [sportsMember, sportsLead]) {
      expectError(await importCsv(org, event.id, blocked.token, file), 404, 'not_found');
      expectError(await importCsv(org, event.id, blocked.token, paddedFile(MAX_BYTES + 1)), 404, 'not_found');
      expectError(await req('POST', importUrl(org, event.id), blocked.token, { file }), 404, 'not_found');
      expectError(
        await app.inject({
          method: 'POST',
          url: importUrl(org, event.id),
          headers: { ...authHeader(blocked.token), ...noFile.headers },
          payload: noFile.payload,
        }),
        404,
        'not_found',
      );
      expectError(await importCsv(org, event.id, blocked.token, badUtf8), 404, 'not_found');
      expectError(await importCsv(org, event.id, blocked.token, csv([HEADER, ...rows(1001)])), 404, 'not_found');
    }
    expect(await ticketCount(event.id)).toBe(0);

    expectImported(await importCsv(org, event.id, musicMember.token, file), 1);
    expect((await comps(event.id)).map((t) => t.holder_name)).toEqual(['Music Fan']);

    // A no-team event stays open to team-restricted staff.
    const open = await newEvent(org);
    expectImported(await importCsv(org, open.id, sportsMember.token, file), 1);
  });
});

describe('Imported comps in attendees, check-in and /me/tickets', () => {
  it('lists comps as attendees (no code), checks them in by code, and shows them in the holder’s /me/tickets', async () => {
    const org = await newOrg();
    const event = await newEvent(org);
    const holder = await createUser(app, { email: uniqueEmail('comp'), name: 'Comp Holder' });
    const importedEmail = holder.user.email.toUpperCase();
    expectImported(
      await importCsv(
        org,
        event.id,
        org.owner.token,
        csv([HEADER, `${importedEmail},Comp Holder,General`, 'z@example.com,Zoe,General']),
      ),
      2,
    );
    const [mine, zoe] = await comps(event.id);
    expect(mine!.holder_email).toBe(importedEmail);
    expect(zoe!.holder_email).toBe('z@example.com');

    const list = await req('GET', `${org.base}/events/${event.id}/attendees`, org.owner.token);
    expect(list.statusCode, list.body).toBe(200);
    const items = list.json().items as Record<string, unknown>[];
    expect(items).toHaveLength(2);
    for (const item of items) {
      expect(item).not.toHaveProperty('code');
      expect(item).toMatchObject({
        order_id: null,
        event_id: event.id,
        status: 'valid',
        ticket_type_id: event.tt.General,
      });
    }
    expect(items.map((i) => i.holder_name).sort()).toEqual(['Comp Holder', 'Zoe']);
    expect(list.body).not.toContain(mine!.code);

    const search = await req('GET', `${org.base}/events/${event.id}/attendees?q=zoe`, org.staff.token);
    expect(search.statusCode, search.body).toBe(200);
    expect((search.json().items as { id: string }[]).map((i) => i.id)).toEqual([zoe!.id]);

    const checked = await req('POST', `${org.base}/events/${event.id}/check-in`, org.staff.token, { code: zoe!.code });
    expect(checked.statusCode, checked.body).toBe(200);
    expect(checked.json().ticket).toMatchObject({ id: zoe!.id, order_id: null, status: 'checked_in' });
    expectError(
      await req('POST', `${org.base}/events/${event.id}/check-in`, org.staff.token, { code: zoe!.code }),
      409,
      'already_checked_in',
    );

    const me = await req('GET', '/api/me/tickets', holder.token);
    expect(me.statusCode, me.body).toBe(200);
    const myItems = me.json().items as Record<string, unknown>[];
    expect(myItems).toHaveLength(1);
    expect(myItems[0]).toMatchObject({
      id: mine!.id,
      order_id: null,
      event_id: event.id,
      holder_email: importedEmail,
      holder_name: 'Comp Holder',
      code: mine!.code,
      status: 'valid',
    });
    expect(me.json().next_cursor).toBeNull();
  });
});

describe('Event cancel with imported comps', () => {
  it('voids comps, restores sold_count, refunds the paid order as usual, and never refunds a comp', async () => {
    const org = await newOrg();
    const event = await newEvent(org, {
      types: [
        { name: 'General', quantity: 10 },
        { name: 'Guest', quantity: 10 },
      ],
    });
    const paid = await buy(event, 'General', 1);
    const guestBefore = await counts(event.tt.Guest!);
    expect(guestBefore).toEqual({ held_count: 0, sold_count: 0 });

    expectImported(await importCsv(org, event.id, org.owner.token, csv([HEADER, ...rows(2, 'Guest')])), 2);
    expect(await counts(event.tt.Guest!)).toEqual({ held_count: 0, sold_count: 2 });
    const imported = await comps(event.id);
    expect(imported).toHaveLength(2);
    const ledgerBefore = await ledgerCount(org.id);

    await cancelEvent(org, event.id);

    expect((await comps(event.id)).map((t) => t.status)).toEqual(['void', 'void']);
    expect(await counts(event.tt.Guest!)).toEqual(guestBefore);
    expect(await counts(event.tt.General!)).toEqual({ held_count: 0, sold_count: 0 });
    expect(await orderStatus(paid.orderId)).toBe('refunded');

    const compRefunds = await countWhere('SELECT count(*)::int AS n FROM refund_tickets WHERE ticket_id = ANY($1)', [
      imported.map((t) => t.id),
    ]);
    expect(compRefunds).toBe(0);
    const { rows: refunds } = await pool.query<{ order_id: string; amount_cents: number }>(
      `SELECT r.order_id, r.amount_cents::int AS amount_cents FROM refunds r JOIN orders o ON o.id = r.order_id
        WHERE o.event_id = $1`,
      [event.id],
    );
    expect(refunds).toEqual([{ order_id: paid.orderId, amount_cents: 2500 }]);
    const { rows: refundedTickets } = await pool.query<{ ticket_id: string }>(
      'SELECT rt.ticket_id FROM refund_tickets rt JOIN refunds r ON r.id = rt.refund_id WHERE r.order_id = $1',
      [paid.orderId],
    );
    expect(refundedTickets.map((r) => r.ticket_id)).toEqual(paid.tickets.map((t) => t.id));

    const { rows: entries } = await pool.query<{ order_id: string; type: string; amount_cents: number }>(
      `SELECT order_id, type, amount_cents::int AS amount_cents FROM ledger_entries WHERE org_id = $1
        ORDER BY created_at, id`,
      [org.id],
    );
    expect(entries).toEqual([
      { order_id: paid.orderId, type: 'payment', amount_cents: 2500 },
      { order_id: paid.orderId, type: 'refund', amount_cents: 2500 },
    ]);
    expect(await ledgerCount(org.id)).toBe(ledgerBefore + 1);
  });
});

describe('POST .../attendees/import — inline expiry of overdue holds (D-053, D-077, D-072; sweeper off)', () => {
  /** Quantity 2, both units held by overdue one-unit pending orders; optionally one person waiting (joined first). */
  async function twoOverdueHolds({ waiter = false } = {}) {
    const org = await newOrg('Expiry import org');
    const event = await newEvent(org, { types: [{ name: 'General', quantity: 2, price_cents: 2500 }] });
    const h1 = await hold(event, 'General', 1);
    const h2 = await hold(event, 'General', 1);
    let person: User | undefined;
    if (waiter) {
      person = await createUser(app, { name: 'Waiter' });
      const join = await req('POST', `/api/events/${event.id}/ticket-types/${event.tt.General}/waitlist`, person.token);
      expect(join.statusCode, join.body).toBe(201);
      expect(join.json()).toEqual({ position: 1 });
    }
    await makeOverdue([h1.order.id, h2.order.id]);
    expect(await counts(event.tt.General!)).toEqual({ held_count: 2, sold_count: 0 });
    return { org, event, held: [h1.order.id, h2.order.id], waiter: person };
  }

  async function expectWaiterPromoted(waiter: User, eventId: string) {
    const mine = await ordersOf(waiter.user.id, eventId);
    expect(mine).toHaveLength(1);
    expect(mine[0]!.status).toBe('pending');
    const listed = await countWhere('SELECT count(*)::int AS n FROM waitlist_entries WHERE user_id = $1', [
      waiter.user.id,
    ]);
    expect(listed).toBe(0);
  }

  it('expires overdue holds the import needs and succeeds', async () => {
    const f = await twoOverdueHolds();
    const retries = transactionRetryCount();
    expectImported(await importCsv(f.org, f.event.id, f.org.owner.token, csv([HEADER, ...rows(2)])), 2);
    expect(transactionRetryCount()).toBe(retries);
    for (const id of f.held) expect(await orderStatus(id)).toBe('expired');
    expect(await counts(f.event.tt.General!)).toEqual({ held_count: 0, sold_count: 2 });
    expect(await comps(f.event.id)).toHaveLength(2);
  });

  it('gives released units to the waiter first; the import gets what is left (1 row → 200)', async () => {
    const f = await twoOverdueHolds({ waiter: true });
    const retries = transactionRetryCount();
    expectImported(await importCsv(f.org, f.event.id, f.org.owner.token, csv([HEADER, ...rows(1)])), 1);
    expect(transactionRetryCount()).toBe(retries);
    for (const id of f.held) expect(await orderStatus(id)).toBe('expired');
    await expectWaiterPromoted(f.waiter!, f.event.id);
    expect(await counts(f.event.tt.General!)).toEqual({ held_count: 1, sold_count: 1 });
    expect(await comps(f.event.id)).toHaveLength(1);
  });

  it('2 rows → 409 sold_out, but the expiry and the waiter’s promotion still commit and no comp is created', async () => {
    const f = await twoOverdueHolds({ waiter: true });
    const retries = transactionRetryCount();
    expectError(await importCsv(f.org, f.event.id, f.org.owner.token, csv([HEADER, ...rows(2)])), 409, 'sold_out');
    expect(transactionRetryCount()).toBe(retries);
    for (const id of f.held) expect(await orderStatus(id)).toBe('expired');
    await expectWaiterPromoted(f.waiter!, f.event.id);
    expect(await counts(f.event.tt.General!)).toEqual({ held_count: 1, sold_count: 0 });
    expect(await comps(f.event.id)).toEqual([]);
  });
});

describe('POST .../attendees/import — concurrency', () => {
  it('2 parallel imports of 3 rows on remaining 5: exactly one 200 and one 409 sold_out', async () => {
    const org = await newOrg();
    const event = await newEvent(org, { types: [{ name: 'General', quantity: 5 }] });
    const results = await Promise.all([
      importCsv(org, event.id, org.owner.token, csv([HEADER, ...rows(3, 'General', 'a')])),
      importCsv(org, event.id, org.owner.token, csv([HEADER, ...rows(3, 'General', 'b')])),
    ]);
    const ok = results.filter((r) => r.statusCode === 200);
    const rejected = results.filter((r) => r.statusCode !== 200);
    expect(ok).toHaveLength(1);
    expectImported(ok[0]!, 3);
    expect(rejected).toHaveLength(1);
    expectError(rejected[0]!, 409, 'sold_out');
    expect(await counts(event.tt.General!)).toEqual({ held_count: 0, sold_count: 3 });
    expect(await comps(event.id)).toHaveLength(3);
  });

  it('20 parallel single-row imports on remaining 10: exactly 10 × 200 and 10 × 409, sold_count exactly 10', async () => {
    const org = await newOrg();
    const event = await newEvent(org, { types: [{ name: 'General', quantity: 10 }] });
    const results = await Promise.all(
      Array.from({ length: 20 }, () => importCsv(org, event.id, org.staff.token, csv([HEADER, ...rows(1)]))),
    );
    const ok = results.filter((r) => r.statusCode === 200);
    const rejected = results.filter((r) => r.statusCode !== 200);
    expect(ok).toHaveLength(10);
    for (const r of ok) expectImported(r, 1);
    expect(rejected).toHaveLength(10);
    for (const r of rejected) expectError(r, 409, 'sold_out');
    expect(await counts(event.tt.General!)).toEqual({ held_count: 0, sold_count: 10 });
    expect(await comps(event.id)).toHaveLength(10);
  });
});
