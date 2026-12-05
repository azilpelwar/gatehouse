// Slice 10 `check-in`: check-in, attendee list and CSV export. Contract: docs/API.md "Check-in, attendees, CSV,
// covers"; D-030 (no codes in org views), D-038 (CSV safety), D-041 (attendee list), D-066 / CR-1.21 (team visibility),
// CR-1.28b (`ticket.checked_in` emitted with the event id).
import { randomUUID } from 'node:crypto';
import type { FastifyInstance, LightMyRequestResponse } from 'fastify';
import { afterAll, beforeAll, describe, expect, it, onTestFinished } from 'vitest';
import { pool } from '../src/db/pool.js';
import { authHeader, createTestApp } from './helpers/app.js';
import { createUser, uniqueEmail } from './helpers/auth.js';
import { resetDb } from './helpers/db.js';

const GOOD_CARD = '4242424242424242';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const UTC = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
const HOOK_HOST = 'hooks.example.test';
const UNKNOWN_ID = '00000000-0000-4000-8000-000000000000';
/** Every key of a ticket in an org (staff) view: the shared ticket object minus `code` (D-030). */
const STAFF_TICKET_KEYS = [
  'checked_in_at',
  'created_at',
  'event_id',
  'holder_email',
  'holder_name',
  'id',
  'order_id',
  'status',
  'ticket_type_id',
].sort();
const CSV_HEADER = '"ticket_id","email","name","ticket_type","status","checked_in_at"';

type Ticket = {
  id: string;
  order_id: string | null;
  event_id: string;
  ticket_type_id: string;
  holder_email: string;
  holder_name: string;
  code?: string;
  status: 'valid' | 'void' | 'checked_in';
  checked_in_at: string | null;
  created_at: string;
};
type Org = { id: string; base: string; owner: Awaited<ReturnType<typeof createUser>> };
type EventFixture = { id: string; types: { id: string; name: string }[] };

let app: FastifyInstance;

beforeAll(async () => {
  await resetDb();
  // Worker and sweeper off: webhook tests read the outbox rows emit() writes; holds never expire mid-test.
  app = await createTestApp({
    config: { webhookAllowedHosts: [HOOK_HOST], webhookWorkerEnabled: false, orderSweeperEnabled: false },
  });
  await app.ready();
});

afterAll(async () => {
  await app?.close();
  await pool.end();
});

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
const uniqueSlug = () => `ci-${process.pid}-${Date.now().toString(36)}-${++slugN}`;

async function newOrg(name = 'Check-in org'): Promise<Org> {
  const owner = await createUser(app, { name: 'Owner' });
  const id = await create('/api/orgs', owner.token, { name, slug: uniqueSlug() }, 'org');
  return { id, base: `/api/orgs/${id}`, owner };
}

async function addStaff(org: Org) {
  const staff = await createUser(app, { name: 'Staff' });
  const add = await req('POST', `${org.base}/members`, org.owner.token, { email: staff.user.email, role: 'staff' });
  expect(add.statusCode, add.body).toBe(201);
  return staff;
}

async function staffIn(org: Org, team: string, role: 'lead' | 'member') {
  const staff = await addStaff(org);
  const join = await req('POST', `${org.base}/teams/${team}/members`, org.owner.token, {
    user_id: staff.user.id,
    role,
  });
  expect(join.statusCode, join.body).toBe(201);
  return staff;
}

/** A published event (2099) with one ticket type per name. */
async function newEvent(org: Org, { team, typeNames = ['General'] }: { team?: string; typeNames?: string[] } = {}) {
  const id = await create(
    `${org.base}/events`,
    org.owner.token,
    {
      title: 'Check-in test event',
      timezone: 'UTC',
      starts_at_local: '2099-06-01T18:00',
      ends_at_local: '2099-06-01T23:00',
      ...(team ? { team_id: team } : {}),
    },
    'event',
  );
  const types: EventFixture['types'] = [];
  for (const name of typeNames) {
    types.push({
      id: await create(
        `${org.base}/events/${id}/ticket-types`,
        org.owner.token,
        { name, price_cents: 2500, quantity: 100 },
        'ticket_type',
      ),
      name,
    });
  }
  const publish = await req('POST', `${org.base}/events/${id}/publish`, org.owner.token);
  expect(publish.statusCode, publish.body).toBe(200);
  return { id, types } satisfies EventFixture;
}

/**
 * Registers a buyer (holder name and email come from the registration), places and pays an order on one ticket
 * type, and returns the issued tickets (buyer view, with codes).
 */
async function buy(
  event: EventFixture,
  { name = 'Test Buyer', email = uniqueEmail('att'), quantity = 1, type = event.types[0]!.id } = {},
) {
  const buyer = await createUser(app, { name, email });
  const placed = await app.inject({
    method: 'POST',
    url: `/api/events/${event.id}/orders`,
    headers: { ...authHeader(buyer.token), 'idempotency-key': randomUUID() },
    payload: { items: [{ ticket_type_id: type, quantity }] },
  });
  expect(placed.statusCode, placed.body).toBe(201);
  const orderId = placed.json().order.id as string;
  const paid = await req('POST', `/api/orders/${orderId}/pay`, buyer.token, { card_number: GOOD_CARD });
  expect(paid.statusCode, paid.body).toBe(200);
  const tickets = paid.json().tickets as Ticket[];
  expect(tickets).toHaveLength(quantity);
  for (const t of tickets) expect(t.code).toEqual(expect.any(String));
  return { buyer, orderId, tickets };
}

async function refund(org: Org, orderId: string, ticketIds: string[]) {
  const res = await app.inject({
    method: 'POST',
    url: `${org.base}/orders/${orderId}/refunds`,
    headers: { ...authHeader(org.owner.token), 'idempotency-key': randomUUID() },
    payload: { ticket_ids: ticketIds },
  });
  expect(res.statusCode, res.body).toBe(201);
}

const checkIn = (org: Org, eventId: string, token: string | undefined, payload?: unknown) =>
  req('POST', `${org.base}/events/${eventId}/check-in`, token, payload);

function staffView(t: Ticket): Omit<Ticket, 'code'> {
  return Object.fromEntries(Object.entries(t).filter(([key]) => key !== 'code')) as Omit<Ticket, 'code'>;
}

async function expectCheckedIn(res: LightMyRequestResponse, issued: Ticket): Promise<Omit<Ticket, 'code'>> {
  expect(res.statusCode, res.body).toBe(200);
  const body = res.json();
  expect(Object.keys(body)).toEqual(['ticket']);
  expect(Object.keys(body.ticket).sort()).toEqual(STAFF_TICKET_KEYS);
  expect(body.ticket).toEqual({
    ...staffView(issued),
    status: 'checked_in',
    checked_in_at: expect.stringMatching(UTC),
  });
  expect(res.body).not.toContain(issued.code!);
  return body.ticket;
}

async function ticketRow(id: string) {
  const { rows } = await pool.query<{ status: string; checked_in_at: Date | null }>(
    'SELECT status, checked_in_at FROM tickets WHERE id = $1',
    [id],
  );
  return rows[0];
}

/** Outbox rows for `ticket.checked_in` about one ticket, with the webhooks they fan out to. */
async function checkInEvents(ticketId: string) {
  const { rows } = await pool.query<{ id: string; body: string; webhooks: string[] }>(
    `SELECT e.id, e.body,
            COALESCE((SELECT array_agg(d.webhook_id::text ORDER BY d.webhook_id::text COLLATE "C")
                        FROM webhook_deliveries d WHERE d.event_id = e.id), '{}') AS webhooks
       FROM webhook_events e
      WHERE e.type = 'ticket.checked_in' AND (e.body::jsonb #>> '{data,ticket,id}') = $1`,
    [ticketId],
  );
  return rows;
}

async function hook(org: Org, token: string) {
  return create(
    `${org.base}/webhooks`,
    token,
    { url: `https://${HOOK_HOST}/check-in`, events: ['ticket.checked_in'] },
    'webhook',
  );
}

/** Tickets in the list order the API promises: oldest first (`created_at ASC, id ASC`). */
function oldestFirst<T extends { created_at: string; id: string }>(tickets: T[]): T[] {
  return [...tickets].sort((a, b) =>
    a.created_at === b.created_at ? (a.id < b.id ? -1 : 1) : a.created_at < b.created_at ? -1 : 1,
  );
}

const attendees = (org: Org, eventId: string, token: string | undefined, query = '') =>
  req('GET', `${org.base}/events/${eventId}/attendees${query}`, token);

const exportCsv = (org: Org, eventId: string, token: string | undefined) =>
  req('GET', `${org.base}/events/${eventId}/attendees.csv`, token);

async function allAttendees(org: Org, eventId: string, token: string, q?: string) {
  const query = `?limit=100${q === undefined ? '' : `&q=${encodeURIComponent(q)}`}`;
  const res = await attendees(org, eventId, token, query);
  expect(res.statusCode, res.body).toBe(200);
  expect(res.json().next_cursor).toBeNull();
  return res.json().items as Ticket[];
}

/**
 * Strict RFC 4180 parser for the export: every cell must be double-quoted (D-038), `""` is an escaped quote,
 * records end with CRLF or LF, and a final line break is optional. Throws on anything else.
 */
function parseQuotedCsv(text: string): string[][] {
  const records: string[][] = [];
  let i = 0;
  while (i < text.length) {
    const record: string[] = [];
    for (;;) {
      if (text[i] !== '"') throw new Error(`Unquoted cell at offset ${i}: ${JSON.stringify(text.slice(i, i + 20))}`);
      i++;
      let cell = '';
      for (;;) {
        if (i >= text.length) throw new Error('Unterminated quoted cell');
        const ch = text[i]!;
        if (ch === '"') {
          if (text[i + 1] === '"') {
            cell += '"';
            i += 2;
            continue;
          }
          i++;
          break;
        }
        cell += ch;
        i++;
      }
      record.push(cell);
      if (text[i] === ',') {
        i++;
        continue;
      }
      if (text[i] === '\r' && text[i + 1] === '\n') i += 2;
      else if (text[i] === '\n') i += 1;
      else if (i < text.length) throw new Error(`Unexpected ${JSON.stringify(text[i])} after cell at offset ${i}`);
      break;
    }
    records.push(record);
  }
  return records;
}

/** D-038: a cell starting with `=`, `+`, `-`, `@`, TAB or CR gets a leading `'`. */
const neutralised = (value: string) => (/^[=+\-@\t\r]/.test(value) ? `'${value}` : value);

// ---------------------------------------------------------------------------------------------------------------

describe('POST /api/orgs/{orgId}/events/{eventId}/check-in', () => {
  let org: Org;
  beforeAll(async () => {
    org = await newOrg('Check-in desk');
  });

  it('checks a valid ticket in, returns it without its code and emits ticket.checked_in without the code', async () => {
    const event = await newEvent(org);
    const webhook = await hook(org, org.owner.token);
    const { buyer, tickets } = await buy(event, { name: 'Valid Holder', quantity: 2 });
    const [first, second] = tickets as [Ticket, Ticket];

    const res = await checkIn(org, event.id, org.owner.token, { code: first.code });
    const ticket = await expectCheckedIn(res, first);
    const row = await ticketRow(first.id);
    expect(row).toEqual({ status: 'checked_in', checked_in_at: expect.any(Date) });
    expect(row!.checked_in_at!.toISOString()).toBe(ticket.checked_in_at);
    // Only the scanned ticket changed.
    expect(await ticketRow(second.id)).toEqual({ status: 'valid', checked_in_at: null });

    const events = await checkInEvents(first.id);
    expect(events).toHaveLength(1);
    expect(events[0]!.webhooks).toEqual([webhook]);
    expect(JSON.parse(events[0]!.body)).toEqual({
      id: events[0]!.id,
      type: 'ticket.checked_in',
      created_at: expect.stringMatching(UTC),
      data: { ticket },
    });
    expect(events[0]!.body).not.toContain('"code"');
    expect(events[0]!.body).not.toContain(first.code!);

    // The holder still sees the code; the status change shows in their view too.
    const mine = await req('GET', '/api/me/tickets', buyer.token);
    expect(mine.statusCode, mine.body).toBe(200);
    expect(mine.json().items).toEqual(
      expect.arrayContaining([{ ...first, status: 'checked_in', checked_in_at: ticket.checked_in_at }]),
    );

    const deleted = await req('DELETE', `${org.base}/webhooks/${webhook}`, org.owner.token);
    expect(deleted.statusCode, deleted.body).toBe(204);
  });

  it('lets org staff (in no team) check tickets in', async () => {
    const staff = await addStaff(org);
    const event = await newEvent(org);
    const { tickets } = await buy(event);
    await expectCheckedIn(await checkIn(org, event.id, staff.token, { code: tickets[0]!.code }), tickets[0]!);
  });

  it('returns 409 already_checked_in on a second scan and keeps the first check-in time and event', async () => {
    // Subscribe so the outbox row can be counted (the first test removes its webhook when it finishes).
    const webhook = await hook(org, org.owner.token);
    onTestFinished(async () => {
      await req('DELETE', `${org.base}/webhooks/${webhook}`, org.owner.token);
    });
    const event = await newEvent(org);
    const { tickets } = await buy(event);
    const first = await expectCheckedIn(
      await checkIn(org, event.id, org.owner.token, { code: tickets[0]!.code }),
      tickets[0]!,
    );
    expectError(await checkIn(org, event.id, org.owner.token, { code: tickets[0]!.code }), 409, 'already_checked_in');
    const row = await ticketRow(tickets[0]!.id);
    expect(row!.status).toBe('checked_in');
    expect(row!.checked_in_at!.toISOString()).toBe(first.checked_in_at);
    expect(await checkInEvents(tickets[0]!.id)).toHaveLength(1);
  });

  it('returns 409 ticket_void for a refunded ticket and changes nothing', async () => {
    const event = await newEvent(org);
    const { orderId, tickets } = await buy(event);
    await refund(org, orderId, [tickets[0]!.id]);
    expectError(await checkIn(org, event.id, org.owner.token, { code: tickets[0]!.code }), 409, 'ticket_void');
    expect(await ticketRow(tickets[0]!.id)).toEqual({ status: 'void', checked_in_at: null });
    expect(await checkInEvents(tickets[0]!.id)).toEqual([]);
  });

  it('returns 404 for an unknown code, a code of another event and a code of another org’s event', async () => {
    const event = await newEvent(org);
    const sibling = await newEvent(org);
    const otherOrg = await newOrg('Other check-in org');
    const foreign = await newEvent(otherOrg);
    const { tickets: own } = await buy(event);
    const { tickets: siblings } = await buy(sibling);
    const { tickets: foreigners } = await buy(foreign);
    for (const code of ['a'.repeat(43), 'x', 'a'.repeat(200), siblings[0]!.code, foreigners[0]!.code]) {
      expectError(await checkIn(org, event.id, org.owner.token, { code }), 404, 'not_found');
    }
    for (const t of [own[0]!, siblings[0]!, foreigners[0]!]) {
      expect(await ticketRow(t.id)).toEqual({ status: 'valid', checked_in_at: null });
      expect(await checkInEvents(t.id)).toEqual([]);
    }
  });

  it('rejects invalid bodies with 400 validation_error before looking the code up', async () => {
    const event = await newEvent(org);
    const { tickets } = await buy(event);
    const code = tickets[0]!.code!;
    for (const payload of [
      undefined,
      {},
      { code: null },
      { code: 12345 },
      { code: [code] },
      { code: '' },
      { code: 'a'.repeat(201) },
      { code, extra: true },
      { code, ticket_id: tickets[0]!.id },
      [],
      'not-an-object',
    ]) {
      expectError(await checkIn(org, event.id, org.owner.token, payload), 400, 'validation_error');
    }
    const malformed = await app.inject({
      method: 'POST',
      url: `${org.base}/events/${event.id}/check-in`,
      headers: { ...authHeader(org.owner.token), 'content-type': 'application/json' },
      payload: '{"code":',
    });
    expectError(malformed, 400, 'validation_error');
    expect(await ticketRow(tickets[0]!.id)).toEqual({ status: 'valid', checked_in_at: null });
  });

  it('applies 401 → 404 (org/event) → 400 precedence, and a valid code never leaks across orgs', async () => {
    const event = await newEvent(org);
    const { tickets } = await buy(event);
    const code = tickets[0]!.code!;
    const outsider = await createUser(app);
    const otherOrg = await newOrg('Foreign desk');
    const foreignEvent = await newEvent(otherOrg);

    expectError(await checkIn(org, event.id, undefined, { code }), 401, 'unauthenticated');
    expectError(await checkIn(org, event.id, 'not-a-token', { code }), 401, 'unauthenticated');
    expectError(await checkIn(org, event.id, undefined, { code: '' }), 401, 'unauthenticated');
    // Non-member of the org: 404 even with this event's valid code, and before body validation.
    expectError(await checkIn(org, event.id, outsider.token, { code }), 404, 'not_found');
    expectError(await checkIn(org, event.id, outsider.token, { code: '' }), 404, 'not_found');
    expectError(await checkIn(org, event.id, otherOrg.owner.token, { code }), 404, 'not_found');
    // Unknown, malformed (D-008) and other org's events.
    for (const eventId of [UNKNOWN_ID, 'not-a-uuid', foreignEvent.id]) {
      expectError(await checkIn(org, eventId, org.owner.token, { code }), 404, 'not_found');
      expectError(await checkIn(org, eventId, org.owner.token, { code: '' }), 404, 'not_found');
    }
    // Unknown org.
    expectError(
      await req('POST', `/api/orgs/${UNKNOWN_ID}/events/${event.id}/check-in`, org.owner.token, { code }),
      404,
      'not_found',
    );
    expect(await ticketRow(tickets[0]!.id)).toEqual({ status: 'valid', checked_in_at: null });
  });

  it('admits exactly one of 20 concurrent scans of one code; the others get 409 already_checked_in', async () => {
    const webhook = await hook(org, org.owner.token);
    onTestFinished(async () => {
      await req('DELETE', `${org.base}/webhooks/${webhook}`, org.owner.token);
    });
    const event = await newEvent(org);
    const { tickets } = await buy(event);
    const results = await Promise.all(
      Array.from({ length: 20 }, () => checkIn(org, event.id, org.owner.token, { code: tickets[0]!.code })),
    );
    const ok = results.filter((r) => r.statusCode === 200);
    expect(ok).toHaveLength(1);
    const ticket = await expectCheckedIn(ok[0]!, tickets[0]!);
    const failures = results.filter((r) => r.statusCode !== 200);
    expect(failures).toHaveLength(19);
    for (const failure of failures) expectError(failure, 409, 'already_checked_in');
    const row = await ticketRow(tickets[0]!.id);
    expect(row!.status).toBe('checked_in');
    expect(row!.checked_in_at!.toISOString()).toBe(ticket.checked_in_at);
    const events = await checkInEvents(tickets[0]!.id);
    expect(events).toHaveLength(1);
    expect(JSON.parse(events[0]!.body).data).toEqual({ ticket });
  });
});

// ---------------------------------------------------------------------------------------------------------------

describe('GET /api/orgs/{orgId}/events/{eventId}/attendees', () => {
  let org: Org;
  beforeAll(async () => {
    org = await newOrg('Attendee list');
  });

  it('lists every ticket of the event in every status, oldest first, without codes, across pages', async () => {
    const event = await newEvent(org);
    const other = await newEvent(org);
    const a = await buy(event, { name: 'Ann Valid' });
    const b = await buy(event, { name: 'Ben Checked' });
    const c = await buy(event, { name: 'Cal Refunded' });
    await buy(other, { name: 'Other Event' });
    const checked = await expectCheckedIn(
      await checkIn(org, event.id, org.owner.token, { code: b.tickets[0]!.code }),
      b.tickets[0]!,
    );
    await refund(org, c.orderId, [c.tickets[0]!.id]);

    const expected = oldestFirst([
      staffView(a.tickets[0]!),
      checked,
      { ...staffView(c.tickets[0]!), status: 'void' as const },
    ]);
    const full = await attendees(org, event.id, org.owner.token);
    expect(full.statusCode, full.body).toBe(200);
    expect(full.json()).toEqual({ items: expected, next_cursor: null });
    for (const item of full.json().items) expect(Object.keys(item).sort()).toEqual(STAFF_TICKET_KEYS);
    for (const t of [a, b, c]) expect(full.body).not.toContain(t.tickets[0]!.code!);

    const page1 = await attendees(org, event.id, org.owner.token, '?limit=2');
    expect(page1.statusCode, page1.body).toBe(200);
    expect(page1.json()).toEqual({ items: expected.slice(0, 2), next_cursor: expect.any(String) });
    const page2 = await attendees(
      org,
      event.id,
      org.owner.token,
      `?limit=2&cursor=${encodeURIComponent(page1.json().next_cursor)}`,
    );
    expect(page2.statusCode, page2.body).toBe(200);
    expect(page2.json()).toEqual({ items: expected.slice(2), next_cursor: null });
  });

  it('returns an empty page for an event without tickets', async () => {
    const event = await newEvent(org);
    const res = await attendees(org, event.id, org.owner.token);
    expect(res.statusCode, res.body).toBe(200);
    expect(res.json()).toEqual({ items: [], next_cursor: null });
  });

  it('filters with ?q= case-insensitively on holder name or email, with %, _ and \\ matched literally', async () => {
    const event = await newEvent(org);
    const other = await newEvent(org);
    // "quill" can't occur in a UUID or in example.com, so only names match it.
    const percent = await buy(event, { name: 'Quill 100% Ink' });
    const under = await buy(event, { name: 'Quill_Pen' });
    const slash = await buy(event, { name: 'Quill\\Nib' });
    const plain = await buy(event, { name: 'Quill Plain' });
    const loud = await buy(event, { name: 'QUILL LOUD' });
    const mixedEmail = `Mixed.Case-${randomUUID()}@Example.com`;
    const byEmail = await buy(event, { name: 'Emailed Holder', email: mixedEmail });
    await buy(other, { name: 'Quill Elsewhere' });
    const view = (x: Awaited<ReturnType<typeof buy>>) => staffView(x.tickets[0]!);
    const quills = oldestFirst([percent, under, slash, plain, loud].map(view));

    const cases: [string, Omit<Ticket, 'code'>[]][] = [
      ['quill', quills],
      ['QuIlL', quills],
      ['%', [view(percent)]],
      ['100%', [view(percent)]],
      ['_', [view(under)]],
      ['\\', [view(slash)]],
      ['\\n', [view(slash)]],
      ['loud', [view(loud)]],
      // As wildcards these would match ("l%i" → "Quill 100% Ink", "i_l" → "Quill"); literally they match nothing.
      ['l%i', []],
      ['i_l', []],
      ['nobody-matches-this', []],
      [byEmail.buyer.user.email.toUpperCase(), [view(byEmail)]],
      ['mixed.case-', [view(byEmail)]],
      ['x'.repeat(200), []],
    ];
    for (const [q, items] of cases) {
      expect(await allAttendees(org, event.id, org.owner.token, q), `q=${JSON.stringify(q)}`).toEqual(items);
    }
  });

  it('rejects q over 200 characters and invalid pagination with 400', async () => {
    const event = await newEvent(org);
    for (const query of [`?q=${'x'.repeat(201)}`, '?limit=0', '?limit=abc', '?cursor=bogus']) {
      expectError(await attendees(org, event.id, org.owner.token, query), 400, 'validation_error');
    }
  });

  it('applies 401 → 404 for strangers, unknown and foreign events; org staff may read', async () => {
    const event = await newEvent(org);
    const { tickets } = await buy(event);
    const outsider = await createUser(app);
    const staff = await addStaff(org);
    const otherOrg = await newOrg('Foreign attendees');
    const foreign = await newEvent(otherOrg);
    expectError(await attendees(org, event.id, undefined), 401, 'unauthenticated');
    expectError(await attendees(org, event.id, 'not-a-token'), 401, 'unauthenticated');
    expectError(await attendees(org, event.id, outsider.token), 404, 'not_found');
    expectError(await attendees(org, event.id, outsider.token, `?q=${'x'.repeat(201)}`), 404, 'not_found');
    expectError(await attendees(org, event.id, otherOrg.owner.token), 404, 'not_found');
    for (const eventId of [UNKNOWN_ID, 'not-a-uuid', foreign.id]) {
      expectError(await attendees(org, eventId, org.owner.token), 404, 'not_found');
    }
    const res = await attendees(org, event.id, staff.token);
    expect(res.statusCode, res.body).toBe(200);
    expect(res.json()).toEqual({ items: [staffView(tickets[0]!)], next_cursor: null });
  });
});

// ---------------------------------------------------------------------------------------------------------------

describe('GET /api/orgs/{orgId}/events/{eventId}/attendees.csv', () => {
  let org: Org;
  beforeAll(async () => {
    org = await newOrg('CSV export');
  });

  it('exports every ticket oldest first, every cell quoted, formulas neutralised, quotes and newlines intact', async () => {
    const event = await newEvent(org, { typeNames: ['General', 'Balcony, "Upper"'] });
    const other = await newEvent(org);
    const balcony = event.types[1]!.id;
    const buyers = [
      await buy(event, { name: '=1+1' }),
      await buy(event, { name: '+SUM(A1:A2)' }),
      await buy(event, { name: '-2+3' }),
      await buy(event, { name: '@cmd' }),
      await buy(event, { name: 'Say "hi", friend', type: balcony }),
      await buy(event, { name: 'Line one\nLine two' }),
      await buy(event, { name: 'Grace Hopper', type: balcony }),
      await buy(event, { name: 'Tab Holder' }),
      await buy(event, { name: 'Return Holder' }),
    ];
    await buy(other, { name: 'Other Event Holder' });
    // Registration trims names, so leading TAB / CR can only reach a ticket through other paths (e.g. CSV import).
    await pool.query('UPDATE tickets SET holder_name = $1 WHERE id = $2', ['\tTabbed', buyers[7]!.tickets[0]!.id]);
    await pool.query('UPDATE tickets SET holder_name = $1 WHERE id = $2', ['\rReturned', buyers[8]!.tickets[0]!.id]);
    await expectCheckedIn(
      await checkIn(org, event.id, org.owner.token, { code: buyers[3]!.tickets[0]!.code }),
      buyers[3]!.tickets[0]!,
    );
    await refund(org, buyers[0]!.orderId, [buyers[0]!.tickets[0]!.id]);

    const list = await allAttendees(org, event.id, org.owner.token);
    expect(list.map((t) => t.id)).toEqual(oldestFirst(buyers.map((b) => b.tickets[0]!)).map((t) => t.id));
    expect(list.map((t) => t.holder_name)).toEqual(
      expect.arrayContaining(['\tTabbed', '\rReturned', 'Line one\nLine two', 'Say "hi", friend']),
    );
    const typeName = new Map(event.types.map((t) => [t.id, t.name]));

    const res = await exportCsv(org, event.id, org.owner.token);
    expect(res.statusCode, res.body).toBe(200);
    expect(res.headers['content-type']).toBe('text/csv; charset=utf-8');
    expect(res.body.split(/\r?\n/)[0]).toBe(CSV_HEADER);
    for (const b of buyers) expect(res.body).not.toContain(b.tickets[0]!.code!);
    // Raw encoding: formula prefix inside the quotes, embedded quotes doubled.
    expect(res.body).toContain(`"'=1+1"`);
    expect(res.body).toContain(`"'@cmd"`);
    expect(res.body).toContain(`"Say ""hi"", friend"`);
    expect(res.body).toContain(`"Balcony, ""Upper"""`);

    const [header, ...rows] = parseQuotedCsv(res.body);
    expect(header).toEqual(['ticket_id', 'email', 'name', 'ticket_type', 'status', 'checked_in_at']);
    expect(rows).toEqual(
      list.map((t) =>
        [t.id, t.holder_email, t.holder_name, typeName.get(t.ticket_type_id)!, t.status, t.checked_in_at ?? ''].map(
          neutralised,
        ),
      ),
    );
    const byId = new Map(rows.map((r) => [r[0], r]));
    expect(byId.get(buyers[0]!.tickets[0]!.id)!.slice(2)).toEqual(["'=1+1", 'General', 'void', '']);
    expect(byId.get(buyers[1]!.tickets[0]!.id)![2]).toBe("'+SUM(A1:A2)");
    expect(byId.get(buyers[2]!.tickets[0]!.id)![2]).toBe("'-2+3");
    expect(byId.get(buyers[3]!.tickets[0]!.id)!.slice(2)).toEqual([
      "'@cmd",
      'General',
      'checked_in',
      expect.stringMatching(UTC),
    ]);
    expect(byId.get(buyers[4]!.tickets[0]!.id)!.slice(2)).toEqual([
      'Say "hi", friend',
      'Balcony, "Upper"',
      'valid',
      '',
    ]);
    expect(byId.get(buyers[5]!.tickets[0]!.id)![2]).toBe('Line one\nLine two');
    expect(byId.get(buyers[6]!.tickets[0]!.id)![2]).toBe('Grace Hopper');
    expect(byId.get(buyers[7]!.tickets[0]!.id)![2]).toBe("'\tTabbed");
    expect(byId.get(buyers[8]!.tickets[0]!.id)![2]).toBe("'\rReturned");
    expect(byId.get(buyers[6]!.tickets[0]!.id)![1]).toBe(buyers[6]!.buyer.user.email);
  });

  it('guards formula prefixes behind whitespace or control characters and in full-width or small forms (D-078)', async () => {
    // Ticket-type names: one per type, set in SQL so leading whitespace/controls survive (the API trims names).
    const typeNames = [
      '＝HYPERLINK("http://x","y")', // full-width =
      ' -1', // ASCII trigger after a space
      ' =1', // line separator, then =
      '​@x', // zero-width space, then @
      'Balcony, "Upper"', // ordinary: quotes and comma round-trip
      ' \u200b=1', // space, zero-width space, then =
      '\u00a0\u2060\t＠x', // NBSP, word joiner, TAB, then full-width @
      ' \u200bLobby', // whitespace + invisible before ordinary text: unchanged
    ];
    const event = await newEvent(org, { typeNames: typeNames.map((_, i) => `Type ${i}`) });
    for (const [i, t] of event.types.entries()) {
      await pool.query('UPDATE ticket_types SET name = $1, max_per_order = 100 WHERE id = $2', [typeNames[i], t.id]);
    }
    const typeBuys = [];
    for (const t of event.types) typeBuys.push(await buy(event, { name: 'Type Holder', type: t.id }));

    // Holder names: [stored name, expected CSV cell]. One order, one ticket per name, names set in SQL.
    const cases: [string, string][] = [
      [' =1+1', "' =1+1"],
      ['　=1+1', "'　=1+1"],
      [' \t+1', "' \t+1"],
      ['\n=1+1', "'\n=1+1"],
      ['​=1+1', "'​=1+1"],
      ['﻿@cmd', "'﻿@cmd"],
      ['\u0007bell', "'\u0007bell"],
      ['‮=1', "'‮=1"],
      ['＝1+1', "'＝1+1"],
      ['＋SUM(A1)', "'＋SUM(A1)"],
      ['－2', "'－2"],
      ['＠cmd', "'＠cmd"],
      ['﹦1', "'﹦1"],
      ['﹢1', "'﹢1"],
      ['﹣1', "'﹣1"],
      ['﹫x', "'﹫x"],
      // Whole leading runs of whitespace, controls and invisible format characters, mixed, before a trigger.
      [' \u200b=1+1', "' \u200b=1+1"],
      ['\u00a0\u2060+1', "'\u00a0\u2060+1"],
      ['\u3000\ufeff\u200b@x', "'\u3000\ufeff\u200b@x"],
      [' \u202e－1', "' \u202e－1"],
      [' \u00a0\t\u200b＝1', "' \u00a0\t\u200b＝1"],
      ['\u2003\n\u200d=SUM(1)', "'\u2003\n\u200d=SUM(1)"],
      // Ordinary text is untouched.
      [' \u200bhello', ' \u200bhello'],
      ['Hello\u200b=1', 'Hello\u200b=1'],
      ['Ann-Marie', 'Ann-Marie'],
      ['user@example', 'user@example'],
      ['Zoë 日本語', 'Zoë 日本語'],
      ['A = B', 'A = B'],
      ['1+1', '1+1'],
      [' Leading space', ' Leading space'],
      ['Line one\nLine two', 'Line one\nLine two'],
      ['Say "hi", friend', 'Say "hi", friend'],
    ];
    const bulk = await buy(event, { name: 'Bulk Holder', quantity: cases.length });
    for (const [i, t] of bulk.tickets.entries()) {
      await pool.query('UPDATE tickets SET holder_name = $1 WHERE id = $2', [cases[i]![0], t.id]);
    }

    const res = await exportCsv(org, event.id, org.owner.token);
    expect(res.statusCode, res.body).toBe(200);
    expect(res.headers['content-type']).toBe('text/csv; charset=utf-8');
    expect(res.body.split('\r\n')[0]).toBe(CSV_HEADER);
    // Raw encoding of an embedded quote inside a guarded cell.
    expect(res.body).toContain(`"'＝HYPERLINK(""http://x"",""y"")"`);

    const [header, ...rows] = parseQuotedCsv(res.body);
    expect(header).toEqual(['ticket_id', 'email', 'name', 'ticket_type', 'status', 'checked_in_at']);
    expect(rows).toHaveLength(typeBuys.length + cases.length);
    const byId = new Map(rows.map((r) => [r[0], r]));
    for (const [i, t] of bulk.tickets.entries()) {
      expect(byId.get(t.id)).toEqual([
        t.id,
        bulk.buyer.user.email,
        cases[i]![1],
        `'＝HYPERLINK("http://x","y")`,
        'valid',
        '',
      ]);
    }
    const expectedTypeCells = [
      `'＝HYPERLINK("http://x","y")`,
      "' -1",
      "'\u2028=1",
      "'\u200b@x",
      'Balcony, "Upper"',
      "' \u200b=1",
      "'\u00a0\u2060\t＠x",
      ' \u200bLobby',
    ];
    for (const [i, b] of typeBuys.entries()) {
      expect(byId.get(b.tickets[0]!.id)!.slice(2, 4)).toEqual(['Type Holder', expectedTypeCells[i]]);
    }
  });

  it('exports only the header for an event without tickets', async () => {
    const event = await newEvent(org);
    const res = await exportCsv(org, event.id, org.owner.token);
    expect(res.statusCode, res.body).toBe(200);
    expect(res.headers['content-type']).toBe('text/csv; charset=utf-8');
    expect(parseQuotedCsv(res.body)).toEqual([
      ['ticket_id', 'email', 'name', 'ticket_type', 'status', 'checked_in_at'],
    ]);
  });

  it('applies 401 → 404 with JSON errors; org staff may export', async () => {
    const event = await newEvent(org);
    const { tickets } = await buy(event, { name: 'Staff Visible' });
    const outsider = await createUser(app);
    const staff = await addStaff(org);
    const otherOrg = await newOrg('Foreign export');
    const foreign = await newEvent(otherOrg);
    expectError(await exportCsv(org, event.id, undefined), 401, 'unauthenticated');
    expectError(await exportCsv(org, event.id, 'not-a-token'), 401, 'unauthenticated');
    expectError(await exportCsv(org, event.id, outsider.token), 404, 'not_found');
    expectError(await exportCsv(org, event.id, otherOrg.owner.token), 404, 'not_found');
    for (const eventId of [UNKNOWN_ID, 'not-a-uuid', foreign.id]) {
      expectError(await exportCsv(org, eventId, org.owner.token), 404, 'not_found');
    }
    const res = await exportCsv(org, event.id, staff.token);
    expect(res.statusCode, res.body).toBe(200);
    expect(res.headers['content-type']).toBe('text/csv; charset=utf-8');
    const [, ...rows] = parseQuotedCsv(res.body);
    expect(rows.map((r) => r[0])).toEqual([tickets[0]!.id]);
  });
});

// ---------------------------------------------------------------------------------------------------------------

describe('CR-1 team visibility on check-in, attendees and CSV [CR-1.21, CR-1.28b]', () => {
  let org: Org;
  beforeAll(async () => {
    org = await newOrg('Check-in teams');
  });

  it('returns 404 to staff who do not cover the event (check-in before the code lookup); covering staff work as before', async () => {
    const music = await create(`${org.base}/teams`, org.owner.token, { name: 'Music' }, 'team');
    const sports = await create(`${org.base}/teams`, org.owner.token, { name: 'Sports' }, 'team');
    const musicMember = await staffIn(org, music, 'member');
    const sportsMember = await staffIn(org, sports, 'member');
    const sportsLead = await staffIn(org, sports, 'lead');
    const event = await newEvent(org, { team: music });
    const { tickets } = await buy(event, { name: 'Music Fan' });
    const code = tickets[0]!.code!;

    for (const blocked of [sportsMember, sportsLead]) {
      expectError(await checkIn(org, event.id, blocked.token, { code }), 404, 'not_found');
      expectError(await checkIn(org, event.id, blocked.token, { code: '' }), 404, 'not_found');
      expectError(await checkIn(org, event.id, blocked.token, { code: 'a'.repeat(43) }), 404, 'not_found');
      expectError(await attendees(org, event.id, blocked.token), 404, 'not_found');
      expectError(await attendees(org, event.id, blocked.token, `?q=${'x'.repeat(201)}`), 404, 'not_found');
      expectError(await exportCsv(org, event.id, blocked.token), 404, 'not_found');
    }
    expect(await ticketRow(tickets[0]!.id)).toEqual({ status: 'valid', checked_in_at: null });
    expect(await checkInEvents(tickets[0]!.id)).toEqual([]);

    const list = await attendees(org, event.id, musicMember.token);
    expect(list.statusCode, list.body).toBe(200);
    expect(list.json()).toEqual({ items: [staffView(tickets[0]!)], next_cursor: null });
    const csv = await exportCsv(org, event.id, musicMember.token);
    expect(csv.statusCode, csv.body).toBe(200);
    expect(parseQuotedCsv(csv.body).map((r) => r[0])).toEqual(['ticket_id', tickets[0]!.id]);
    await expectCheckedIn(await checkIn(org, event.id, musicMember.token, { code }), tickets[0]!);

    // A no-team event stays visible to team-restricted staff (rule: covers events with no team).
    const open = await newEvent(org);
    const { tickets: openTickets } = await buy(open);
    await expectCheckedIn(
      await checkIn(org, open.id, sportsMember.token, { code: openTickets[0]!.code }),
      openTickets[0]!,
    );
  });

  it('emits ticket.checked_in for the event: the owner and the event’s lead receive it, another team’s lead does not', async () => {
    const parent = await create(`${org.base}/teams`, org.owner.token, { name: 'Venue' }, 'team');
    const child = await create(
      `${org.base}/teams`,
      org.owner.token,
      { name: 'Venue Stage', parent_team_id: parent },
      'team',
    );
    const other = await create(`${org.base}/teams`, org.owner.token, { name: 'Elsewhere' }, 'team');
    const parentLead = await staffIn(org, parent, 'lead');
    const otherLead = await staffIn(org, other, 'lead');
    const [ownerHook, parentHook, otherHook] = [
      await hook(org, org.owner.token),
      await hook(org, parentLead.token),
      await hook(org, otherLead.token),
    ];
    const event = await newEvent(org, { team: child });
    const { tickets } = await buy(event, { name: 'Stage Fan' });

    const ticket = await expectCheckedIn(
      await checkIn(org, event.id, org.owner.token, { code: tickets[0]!.code }),
      tickets[0]!,
    );
    const events = await checkInEvents(tickets[0]!.id);
    expect(events).toHaveLength(1);
    expect(events[0]!.webhooks).toEqual([ownerHook, parentHook].sort());
    expect(events[0]!.webhooks).not.toContain(otherHook);
    expect(JSON.parse(events[0]!.body)).toEqual({
      id: events[0]!.id,
      type: 'ticket.checked_in',
      created_at: expect.stringMatching(UTC),
      data: { ticket },
    });
    expect(events[0]!.body).not.toContain('"code"');
    for (const id of [ownerHook, parentHook, otherHook]) expect(id).toMatch(UUID);
  });
});
