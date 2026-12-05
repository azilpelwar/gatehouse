// Events and ticket types (SPEC:153–187), orders and payments (SPEC:189–239), cross-tenant matrix (SPEC:67).
import {
  HOLD_SECONDS,
  createEvent,
  createOrder,
  createTicketType,
  del,
  expectEq,
  expectStatus,
  expectTrue,
  get,
  info,
  patch,
  payOrder,
  post,
  publish,
  publishedEvent,
  sameJson,
  rand,
  register,
  skip,
  uuid,
  key,
} from '../lib.mjs';

export async function eventProbes(fx) {
  const { ownerA, staffA, ownerB, attendee, orgA, orgB } = fx;
  const base = `/api/orgs/${orgA.id}/events`;

  const c = await post(
    base,
    {
      title: 'Gala',
      description: 'd',
      timezone: 'America/Toronto',
      starts_at_local: '2027-03-14T10:00',
      ends_at_local: '2027-03-14T12:00',
    },
    { token: ownerA.token },
  );
  expectStatus(c, 201, undefined, 'create event', 'SPEC.md:157');
  expectEq(Object.keys(c.json || {}), ['event'], 'create event body {event}', 'SPEC.md:157');
  const ev = c.json?.event || {};
  expectEq(ev.status, 'draft', 'new event is draft', 'SPEC.md:157');
  expectEq(
    { s: ev.starts_at, e: ev.ends_at },
    { s: '2027-03-14T14:00:00.000Z', e: '2027-03-14T16:00:00.000Z' },
    'Toronto 10:00 after DST start → 14:00Z',
    'SPEC.md:172',
  );
  expectEq(
    { s: ev.starts_at_local, e: ev.ends_at_local },
    { s: '2027-03-14T10:00', e: '2027-03-14T12:00' },
    'response echoes local times',
    'SPEC.md:172',
  );
  expectEq(ev.cover_url, null, 'cover_url null without cover', 'SPEC.md:315');
  expectTrue(
    'team_id' in ev && ev.team_id === null,
    'event has team_id null by default',
    'team_id: null',
    'Addendum_A_Teams.md:19',
    ev.team_id,
  );

  expectStatus(
    await post(
      base,
      { title: 'x', timezone: 'Mars/Olympus', starts_at_local: '2027-03-14T10:00', ends_at_local: '2027-03-14T12:00' },
      { token: ownerA.token },
    ),
    400,
    'validation_error',
    'unknown timezone',
    'SPEC.md:170',
  );
  expectStatus(
    await post(
      base,
      { title: 'x', timezone: '+05:00', starts_at_local: '2027-03-14T10:00', ends_at_local: '2027-03-14T12:00' },
      { token: ownerA.token },
    ),
    400,
    'validation_error',
    'offset as timezone',
    'SPEC.md:170',
  );
  expectStatus(
    await post(
      base,
      {
        title: 'x',
        timezone: 'America/Toronto',
        starts_at_local: '2027-03-14T02:30',
        ends_at_local: '2027-03-14T12:00',
      },
      { token: ownerA.token },
    ),
    400,
    'invalid_local_time',
    'DST gap 2027-03-14T02:30 Toronto',
    'SPEC.md:173',
  );
  const fb = await post(
    base,
    { title: 'x', timezone: 'America/Toronto', starts_at_local: '2027-11-07T01:30', ends_at_local: '2027-11-07T03:00' },
    { token: ownerA.token },
  );
  expectEq(
    fb.json?.event?.starts_at,
    '2027-11-07T05:30:00.000Z',
    'DST overlap resolves to the earlier instant',
    'SPEC.md:174',
  );
  expectStatus(
    await post(
      base,
      {
        title: 'x',
        timezone: 'America/Toronto',
        starts_at_local: '2027-03-14T12:00',
        ends_at_local: '2027-03-14T12:00',
      },
      { token: ownerA.token },
    ),
    400,
    undefined,
    'ends_at equal to starts_at',
    'SPEC.md:175',
  );
  expectStatus(
    await post(
      base,
      {
        title: 'x',
        timezone: 'America/Toronto',
        starts_at_local: '2027-03-14T12:00',
        ends_at_local: '2027-03-14T11:00',
      },
      { token: ownerA.token },
    ),
    400,
    undefined,
    'ends_at before starts_at',
    'SPEC.md:175',
  );
  expectStatus(
    await post(
      base,
      {
        title: 'x',
        timezone: 'America/Toronto',
        starts_at_local: '2027-03-14T12:00+02:00',
        ends_at_local: '2027-03-14T13:00',
      },
      { token: ownerA.token },
    ),
    400,
    'validation_error',
    'local time with offset',
    'SPEC.md:171',
  );
  expectStatus(
    await post(
      base,
      {
        title: 'x',
        timezone: 'America/Toronto',
        starts_at_local: '2027-03-14T12:00Z',
        ends_at_local: '2027-03-14T13:00',
      },
      { token: ownerA.token },
    ),
    400,
    'validation_error',
    'local time with Z',
    'SPEC.md:171',
  );
  expectStatus(
    await post(
      base,
      {
        title: 'x',
        timezone: 'America/Toronto',
        starts_at_local: '2027-13-40T12:00',
        ends_at_local: '2027-03-14T13:00',
      },
      { token: ownerA.token },
    ),
    400,
    'validation_error',
    'impossible calendar date',
    'SPEC.md:58',
  );
  expectStatus(
    await post(
      base,
      {
        title: 'x',
        timezone: 'America/Toronto',
        starts_at_local: '2027-03-14T10:00',
        ends_at_local: '2027-03-14T12:00',
        status: 'published',
      },
      { token: ownerA.token },
    ),
    400,
    undefined,
    'mass assignment: status on create',
    'SPEC.md:350',
  );
  expectStatus(
    await post(
      base,
      {
        title: 'x',
        timezone: 'America/Toronto',
        starts_at_local: '2027-03-14T10:00',
        ends_at_local: '2027-03-14T12:00',
        org_id: orgB.id,
      },
      { token: ownerA.token },
    ),
    400,
    undefined,
    'mass assignment: org_id on create',
    'SPEC.md:350',
  );
  expectStatus(
    await post(
      base,
      {
        title: 'x',
        timezone: 'America/Toronto',
        starts_at_local: '2027-03-14T10:00',
        ends_at_local: '2027-03-14T12:00',
      },
      { token: attendee.token },
    ),
    404,
    'not_found',
    'non-member creates event',
    'SPEC.md:119',
  );
  expectStatus(
    await post(
      base,
      {
        title: 'x',
        timezone: 'America/Toronto',
        starts_at_local: '2027-03-14T10:00',
        ends_at_local: '2027-03-14T12:00',
      },
      { token: staffA.token },
    ),
    201,
    undefined,
    'staff creates event',
    'SPEC.md:110,157',
  );
  expectStatus(
    await post(base, { title: '' }),
    401,
    'unauthenticated',
    'precedence: no token + bad body → 401',
    'SPEC.md:69',
  );
  expectStatus(
    await post(base, { title: '' }, { token: attendee.token }),
    404,
    'not_found',
    'precedence: non-member + bad body → 404',
    'SPEC.md:69',
  );

  // Injection strings are stored and echoed verbatim.
  for (const title of [
    `Robert'); DROP TABLE events;--`,
    '<script>alert(1)</script>',
    '{{7*7}}',
    "' OR 1=1 --",
    '$(id)',
    '../../etc/passwd',
  ]) {
    const r = await post(
      base,
      { title, timezone: 'UTC', starts_at_local: '2027-03-14T10:00', ends_at_local: '2027-03-14T12:00' },
      { token: ownerA.token },
    );
    expectTrue(
      r.status === 201 && r.json.event.title === title,
      `injection string in title: ${title.slice(0, 20)}`,
      '201, echoed verbatim',
      'SPEC.md:350',
      `${r.status} ${r.json?.event?.title}`,
    );
  }
  const nulTitle = await post(
    base,
    { title: 'a\u0000b', timezone: 'UTC', starts_at_local: '2027-03-14T10:00', ends_at_local: '2027-03-14T12:00' },
    { token: ownerA.token },
  );
  expectTrue(nulTitle.status < 500, 'NUL byte in title', '4xx or 201, never 500', 'SPEC.md:350', nulTitle.status);

  // PATCH changes only sent fields.
  const p = await patch(`${base}/${ev.id}`, { title: 'Renamed' }, { token: staffA.token });
  expectEq(
    { s: p.status, t: p.json?.event?.title, d: p.json?.event?.description, tz: p.json?.event?.timezone },
    { s: 200, t: 'Renamed', d: 'd', tz: 'America/Toronto' },
    'PATCH changes only sent fields',
    'SPEC.md:160,179',
  );
  const ptz = await patch(`${base}/${ev.id}`, { timezone: 'Europe/London' }, { token: ownerA.token });
  expectEq(
    ptz.json?.event?.starts_at,
    '2027-03-14T10:00:00.000Z',
    'PATCH timezone recomputes UTC from local',
    'SPEC.md:172,179',
  );
  expectStatus(
    await patch(`${base}/${ev.id}`, { starts_at_local: '2027-03-14T13:00' }, { token: ownerA.token }),
    400,
    undefined,
    'PATCH making starts_at after ends_at',
    'SPEC.md:175',
  );
  expectStatus(
    await patch(`${base}/${ev.id}`, { status: 'published' }, { token: ownerA.token }),
    400,
    undefined,
    'mass assignment: status via PATCH',
    'SPEC.md:350',
  );
  const evAfter = await get(`${base}/${ev.id}`, { token: ownerA.token });
  expectEq(evAfter.json?.event?.status, 'draft', 'status unchanged after mass-assignment attempt', 'SPEC.md:350');
  expectEq(
    Object.keys(evAfter.json || {}).sort(),
    ['event', 'ticket_types'],
    'org event detail {event, ticket_types}',
    'SPEC.md:159',
  );

  // Publish.
  expectStatus(
    await post(`${base}/${ev.id}/publish`, undefined, { token: ownerA.token }),
    409,
    'no_ticket_types',
    'publish without ticket types',
    'SPEC.md:180',
  );
  const ttBase = `${base}/${ev.id}/ticket-types`;
  const ttOk = await post(ttBase, { name: 'General', price_cents: 1000, quantity: 10 }, { token: staffA.token });
  expectStatus(ttOk, 201, undefined, 'staff creates ticket type', 'SPEC.md:163');
  expectEq(Object.keys(ttOk.json || {}), ['ticket_type'], 'ticket type body {ticket_type}', 'SPEC.md:163');
  expectEq(
    { m: ttOk.json?.ticket_type?.max_per_order, r: ttOk.json?.ticket_type?.remaining },
    { m: 10, r: 10 },
    'max_per_order defaults to 10; remaining = quantity',
    'SPEC.md:183,185',
  );
  const tt = ttOk.json.ticket_type;
  const bounds = [
    ['price_cents', -1, 400],
    ['price_cents', 0, 201],
    ['price_cents', 100_000_000, 201],
    ['price_cents', 100_000_001, 400],
    ['price_cents', 10.5, 400],
    ['price_cents', '100', 400],
    ['quantity', 0, 400],
    ['quantity', 1, 201],
    ['quantity', 1_000_000, 201],
    ['quantity', 1_000_001, 400],
    ['max_per_order', 0, 400],
    ['max_per_order', 1, 201],
    ['max_per_order', 1000, 201],
    ['max_per_order', 1001, 400],
  ];
  for (const [field, value, status] of bounds) {
    const r = await post(
      ttBase,
      { name: `b-${rand(3)}`, price_cents: 100, quantity: 5, [field]: value },
      { token: ownerA.token },
    );
    expectStatus(
      r,
      status,
      status === 400 ? 'validation_error' : undefined,
      `ticket type ${field}=${JSON.stringify(value)}`,
      'SPEC.md:183',
    );
  }
  expectStatus(
    await post(ttBase, { name: 'x', price_cents: 100, quantity: 5, remaining: 1000 }, { token: ownerA.token }),
    400,
    undefined,
    'mass assignment: remaining',
    'SPEC.md:350',
  );
  expectStatus(
    await post(ttBase, { name: 'x', price_cents: 100, quantity: 5, sales_start: 'yesterday' }, { token: ownerA.token }),
    400,
    'validation_error',
    'sales_start not a timestamp',
    'SPEC.md:184',
  );
  const offs = await post(
    ttBase,
    { name: `off-${rand(3)}`, price_cents: 100, quantity: 5, sales_start: '2027-01-01T10:00:00+02:00' },
    { token: ownerA.token },
  );
  expectEq(
    { s: offs.status, v: offs.json?.ticket_type?.sales_start },
    { s: 201, v: '2027-01-01T08:00:00.000Z' },
    'sales_start with offset is normalised to UTC Z',
    'SPEC.md:36,184',
  );
  expectStatus(
    await post(ttBase, { name: 'x', price_cents: 100, quantity: 5 }, { token: attendee.token }),
    404,
    'not_found',
    'non-member creates ticket type',
    'SPEC.md:119',
  );
  expectStatus(
    await post(ttBase, { name: 'x', price_cents: 100, quantity: 5 }, { token: ownerB.token }),
    404,
    'not_found',
    'cross-tenant ticket type create',
    'SPEC.md:67',
  );
  expectStatus(
    await post(
      `/api/orgs/${orgB.id}/events/${ev.id}/ticket-types`,
      { name: 'x', price_cents: 100, quantity: 5 },
      { token: ownerB.token },
    ),
    404,
    'not_found',
    "own org id with another org's event id",
    'SPEC.md:67',
  );

  const pub = await post(`${base}/${ev.id}/publish`, undefined, { token: staffA.token });
  expectEq(
    { s: pub.status, st: pub.json?.event?.status },
    { s: 200, st: 'published' },
    'staff publishes',
    'SPEC.md:161',
  );
  const pub2 = await post(`${base}/${ev.id}/publish`, undefined, { token: ownerA.token });
  expectEq(
    { s: pub2.status, st: pub2.json?.event?.status },
    { s: 200, st: 'published' },
    'publish twice is 200 and changes nothing',
    'SPEC.md:180',
  );
  expectStatus(
    await post(`${base}/${ev.id}/publish`, undefined, { token: attendee.token }),
    404,
    'not_found',
    'non-member publishes',
    'SPEC.md:119',
  );

  // Public routes.
  const pubDetail = await get(`/api/events/${ev.id}`);
  expectEq(
    { s: pubDetail.status, keys: Object.keys(pubDetail.json || {}).sort() },
    { s: 200, keys: ['event', 'ticket_types'] },
    'public event detail',
    'SPEC.md:166',
  );
  expectTrue(
    'team_id' in (pubDetail.json?.event || {}),
    'public event object has team_id',
    'team_id present',
    'Addendum_A_Teams.md:19',
    Object.keys(pubDetail.json?.event || {}),
  );
  const draft = await createEvent(ownerA.token, orgA.id);
  expectStatus(await get(`/api/events/${draft.id}`), 404, 'not_found', 'public detail of draft', 'SPEC.md:182');
  const list = await get(`/api/events?org=${orgA.slug}`);
  expectTrue(
    list.json?.items?.some((e) => e.id === ev.id) && !list.json?.items?.some((e) => e.id === draft.id),
    'public list has published, not draft',
    'published only',
    'SPEC.md:165,182',
    list.json?.items?.map((e) => e.status),
  );
  expectEq(
    await get(`/api/events?org=no-such-slug-${rand(3)}`).then((r) => r.json),
    { items: [], next_cursor: null },
    'public list with unknown org slug',
    'SPEC.md:165',
  );
  expectStatus(
    await get(`/api/events?org=${encodeURIComponent("' OR 1=1 --")}`),
    200,
    undefined,
    'injection in ?org=',
    'SPEC.md:350',
  );
  expectStatus(await get('/api/events?org[]=x&org[]=y'), 200, undefined, 'array-style ?org= param', 'SPEC.md:350');

  // remaining and quantity_below_sold.
  const buyer = await register('buyer');
  const o = await createOrder(buyer.token, ev.id, [{ ticket_type_id: tt.id, quantity: 3 }]);
  const detail = await get(`${base}/${ev.id}`, { token: ownerA.token });
  expectEq(
    detail.json?.ticket_types?.find((t) => t.id === tt.id)?.remaining,
    7,
    'remaining counts held (pending) units',
    'SPEC.md:185',
  );
  expectStatus(
    await patch(`${ttBase}/${tt.id}`, { quantity: 2 }, { token: ownerA.token }),
    409,
    'quantity_below_sold',
    'lower quantity below held',
    'SPEC.md:186',
  );
  expectStatus(
    await patch(`${ttBase}/${tt.id}`, { quantity: 3 }, { token: ownerA.token }),
    200,
    undefined,
    'lower quantity to exactly sold+held',
    'SPEC.md:186',
  );
  await payOrder(buyer.token, o.json.order.id);
  expectStatus(
    await patch(`${ttBase}/${tt.id}`, { quantity: 2 }, { token: ownerA.token }),
    409,
    'quantity_below_sold',
    'lower quantity below sold',
    'SPEC.md:186',
  );
  const pt = await patch(`${ttBase}/${tt.id}`, { price_cents: 1500 }, { token: staffA.token });
  expectEq(
    { s: pt.status, p: pt.json?.ticket_type?.price_cents, q: pt.json?.ticket_type?.quantity },
    { s: 200, p: 1500, q: 3 },
    'PATCH ticket type changes only sent fields',
    'SPEC.md:164,179',
  );
  expectStatus(
    await patch(`${ttBase}/${uuid()}`, { price_cents: 1 }, { token: ownerA.token }),
    404,
    'not_found',
    'PATCH unknown ticket type',
    'SPEC.md:62',
  );
  expectStatus(
    await patch(`${ttBase}/${tt.id}`, { price_cents: 1 }, { token: ownerB.token }),
    404,
    'not_found',
    'cross-tenant PATCH ticket type',
    'SPEC.md:67',
  );

  // Cancel: owner only, then everything is 409 event_cancelled.
  expectStatus(
    await post(`${base}/${ev.id}/cancel`, undefined, { token: staffA.token }),
    403,
    'forbidden',
    'staff cancels event',
    'SPEC.md:111,119',
  );
  expectStatus(
    await post(`${base}/${ev.id}/cancel`, undefined, { token: attendee.token }),
    404,
    'not_found',
    'non-member cancels event',
    'SPEC.md:119',
  );
  expectStatus(
    await post(`${base}/${ev.id}/cancel`, undefined, { token: ownerB.token }),
    404,
    'not_found',
    'cross-tenant cancel',
    'SPEC.md:67',
  );
  const cancel = await post(`${base}/${ev.id}/cancel`, undefined, { token: ownerA.token });
  expectEq(
    { s: cancel.status, st: cancel.json?.event?.status },
    { s: 200, st: 'cancelled' },
    'owner cancels',
    'SPEC.md:162',
  );
  expectStatus(
    await post(`${base}/${ev.id}/cancel`, undefined, { token: ownerA.token }),
    409,
    'event_cancelled',
    'cancel twice',
    'SPEC.md:181',
  );
  expectStatus(
    await patch(`${base}/${ev.id}`, { title: 'x' }, { token: ownerA.token }),
    409,
    'event_cancelled',
    'edit cancelled event',
    'SPEC.md:181',
  );
  expectStatus(
    await post(`${base}/${ev.id}/publish`, undefined, { token: ownerA.token }),
    409,
    'event_cancelled',
    'publish cancelled event',
    'SPEC.md:181',
  );
  expectStatus(
    await post(ttBase, { name: 'late', price_cents: 1, quantity: 1 }, { token: ownerA.token }),
    409,
    'event_cancelled',
    'add ticket type to cancelled event',
    'SPEC.md:181',
  );
  expectStatus(
    await patch(`${ttBase}/${tt.id}`, { price_cents: 1 }, { token: ownerA.token }),
    409,
    'event_cancelled',
    'edit ticket type of cancelled event',
    'SPEC.md:181',
  );
  expectStatus(
    await patch(`${base}/${ev.id}`, { title: '' }, { token: ownerA.token }),
    400,
    'validation_error',
    'precedence: bad body on cancelled event → 400 before 409',
    'SPEC.md:69',
  );
  expectStatus(await get(`/api/events/${ev.id}`), 404, 'not_found', 'public detail of cancelled event', 'SPEC.md:182');
  expectStatus(
    await get(`${base}/${ev.id}`, { token: staffA.token }),
    200,
    undefined,
    'org detail of cancelled event',
    'SPEC.md:159',
  );
  const orgList = await get(base, { token: staffA.token });
  expectTrue(
    orgList.json?.items?.some((e) => e.id === ev.id) && orgList.json?.items?.some((e) => e.id === draft.id),
    'org event list has all statuses',
    'cancelled and draft present',
    'SPEC.md:158',
    orgList.json?.items?.length,
  );
  expectStatus(
    await get(base, { token: attendee.token }),
    404,
    'not_found',
    'non-member lists org events',
    'SPEC.md:109,119',
  );
  expectStatus(
    await del(`${base}/${draft.id}`, { token: ownerA.token }),
    404,
    undefined,
    'no DELETE event route',
    'SPEC.md:123',
  );
}

export async function orderProbes(fx) {
  const { ownerA, staffA, ownerB, attendee, secrets } = fx;
  const buyer = await register('buyer');
  const { org, event, tt } = await publishedEvent(ownerA, { price_cents: 2500, quantity: 20, max_per_order: 4 });
  const tt2 = await createTicketType(ownerA.token, org.id, event.id, { name: 'VIP', price_cents: 10_000, quantity: 2 });
  const { tt: foreignTt } = await publishedEvent(ownerA);
  const ordersPath = `/api/events/${event.id}/orders`;

  // Creation.
  const k1 = key();
  const o1 = await createOrder(buyer.token, event.id, [{ ticket_type_id: tt.id, quantity: 2 }], k1);
  expectStatus(o1, 201, undefined, 'create order', 'SPEC.md:195');
  expectEq(Object.keys(o1.json || {}).sort(), ['order', 'tickets'], 'order body {order, tickets}', 'SPEC.md:195');
  const order1 = o1.json?.order || {};
  expectEq(
    { st: order1.status, total: order1.total_cents },
    { st: 'pending', total: 5000 },
    'pending order with total in cents',
    'SPEC.md:203,212',
  );
  const holdMs = new Date(order1.expires_at) - new Date(order1.created_at);
  expectTrue(
    Math.abs(holdMs - HOLD_SECONDS * 1000) <= 1500,
    `expires_at = created_at + ORDER_HOLD_SECONDS (${HOLD_SECONDS}s)`,
    `${HOLD_SECONDS * 1000} ms ± 1.5 s`,
    'SPEC.md:44,212',
    holdMs,
  );
  expectTrue(/Z$/.test(order1.expires_at || ''), 'expires_at ends with Z', 'Z suffix', 'SPEC.md:36', order1.expires_at);
  expectStatus(
    await post(ordersPath, { items: [{ ticket_type_id: tt.id, quantity: 1 }] }, { token: buyer.token }),
    400,
    'validation_error',
    'missing Idempotency-Key',
    'SPEC.md:217',
  );
  expectStatus(
    await createOrder(buyer.token, event.id, [{ ticket_type_id: tt.id, quantity: 1 }], 'k'.repeat(256)),
    400,
    'validation_error',
    'Idempotency-Key 256 chars',
    'SPEC.md:217',
  );
  expectStatus(
    await createOrder(buyer.token, event.id, [{ ticket_type_id: tt.id, quantity: 1 }], 'k'.repeat(255)),
    201,
    undefined,
    'Idempotency-Key 255 chars',
    'SPEC.md:217',
  );
  expectStatus(
    await createOrder(buyer.token, event.id, [{ ticket_type_id: tt.id, quantity: 1 }], 'bad\tkey'),
    400,
    'validation_error',
    'Idempotency-Key with a tab',
    'SPEC.md:217',
  );
  expectStatus(
    await createOrder(buyer.token, event.id, [{ ticket_type_id: tt.id, quantity: 1 }], ''),
    400,
    'validation_error',
    'empty Idempotency-Key',
    'SPEC.md:217',
  );
  expectStatus(
    await createOrder(undefined, event.id, [{ ticket_type_id: tt.id, quantity: 1 }]),
    401,
    'unauthenticated',
    'order without token',
    'SPEC.md:59',
  );
  expectStatus(
    await createOrder(buyer.token, uuid(), [{ ticket_type_id: tt.id, quantity: 1 }]),
    404,
    'not_found',
    'order on unknown event',
    'SPEC.md:207',
  );
  const draft = await createEvent(ownerA.token, org.id);
  const draftTt = await createTicketType(ownerA.token, org.id, draft.id);
  expectStatus(
    await createOrder(buyer.token, draft.id, [{ ticket_type_id: draftTt.id, quantity: 1 }]),
    404,
    'not_found',
    'order on draft event',
    'SPEC.md:207',
  );
  expectStatus(
    await createOrder(ownerA.token, draft.id, [{ ticket_type_id: draftTt.id, quantity: 1 }]),
    404,
    'not_found',
    'owner orders on own draft event',
    'SPEC.md:207',
  );
  expectStatus(
    await createOrder(buyer.token, event.id, [{ ticket_type_id: foreignTt.id, quantity: 1 }]),
    400,
    'validation_error',
    'ticket type of another event',
    'SPEC.md:209',
  );
  expectStatus(
    await createOrder(buyer.token, event.id, [{ ticket_type_id: uuid(), quantity: 1 }]),
    400,
    'validation_error',
    'unknown ticket type',
    'SPEC.md:209',
  );
  expectStatus(
    await createOrder(buyer.token, event.id, [
      { ticket_type_id: tt.id, quantity: 3 },
      { ticket_type_id: tt.id, quantity: 2 },
    ]),
    400,
    'max_per_order_exceeded',
    'lines summed (3+2) over max_per_order 4',
    'SPEC.md:210',
  );
  expectStatus(
    await createOrder(buyer.token, event.id, [{ ticket_type_id: tt.id, quantity: 5 }]),
    400,
    'max_per_order_exceeded',
    'single line over max_per_order',
    'SPEC.md:210',
  );
  expectStatus(
    await createOrder(buyer.token, event.id, [
      { ticket_type_id: tt.id, quantity: 2 },
      { ticket_type_id: tt.id, quantity: 2 },
    ]),
    201,
    undefined,
    'lines summed exactly to max_per_order',
    'SPEC.md:210',
  );
  for (const items of [
    [],
    [{ ticket_type_id: tt.id, quantity: 0 }],
    [{ ticket_type_id: tt.id, quantity: -1 }],
    [{ ticket_type_id: tt.id, quantity: 1.5 }],
    [{ ticket_type_id: tt.id, quantity: '1' }],
    [{ ticket_type_id: tt.id }],
    'x',
    null,
  ]) {
    expectStatus(
      await createOrder(buyer.token, event.id, items),
      400,
      'validation_error',
      `items=${JSON.stringify(items)}`,
      'SPEC.md:58,350',
    );
  }
  expectStatus(
    await post(
      ordersPath,
      { items: [{ ticket_type_id: tt.id, quantity: 1 }], total_cents: 0 },
      { token: buyer.token, key: key() },
    ),
    400,
    undefined,
    'mass assignment: total_cents on order',
    'SPEC.md:350',
  );
  expectStatus(
    await post(
      ordersPath,
      { items: [{ ticket_type_id: tt.id, quantity: 1 }], status: 'paid' },
      { token: buyer.token, key: key() },
    ),
    400,
    undefined,
    'mass assignment: status on order',
    'SPEC.md:350',
  );
  expectStatus(
    await post(
      ordersPath,
      { items: [{ ticket_type_id: tt.id, quantity: 1, unit_price_cents: 0 }] },
      { token: buyer.token, key: key() },
    ),
    400,
    undefined,
    'mass assignment: unit_price_cents on line',
    'SPEC.md:350',
  );

  // Sold out, all-or-nothing.
  const so = await createOrder(buyer.token, event.id, [
    { ticket_type_id: tt.id, quantity: 1 },
    { ticket_type_id: tt2.id, quantity: 3 },
  ]);
  expectStatus(so, 409, 'sold_out', 'one line over stock → sold_out', 'SPEC.md:208');
  const afterSo = await get(`/api/events/${event.id}`);
  const remTt = afterSo.json?.ticket_types?.find((t) => t.id === tt.id)?.remaining;
  expectEq(remTt, 20 - 2 - 1 - 4, 'nothing held after a sold_out order', 'SPEC.md:208');

  // Sales window and start.
  const soon = await createTicketType(ownerA.token, org.id, event.id, {
    name: 'Soon',
    sales_start: '2030-01-01T00:00:00Z',
  });
  expectStatus(
    await createOrder(buyer.token, event.id, [{ ticket_type_id: soon.id, quantity: 1 }]),
    409,
    'sales_closed',
    'before sales_start',
    'SPEC.md:211',
  );
  const ended = await createTicketType(ownerA.token, org.id, event.id, {
    name: 'Ended',
    sales_start: '2020-01-01T00:00:00Z',
    sales_end: '2020-01-02T00:00:00Z',
  });
  expectStatus(
    await createOrder(buyer.token, event.id, [{ ticket_type_id: ended.id, quantity: 1 }]),
    409,
    'sales_closed',
    'after sales_end',
    'SPEC.md:211',
  );
  const started = await post(
    `/api/orgs/${org.id}/events`,
    { title: 'Started', timezone: 'UTC', starts_at_local: '2020-01-01T10:00', ends_at_local: '2020-01-01T12:00' },
    { token: ownerA.token },
  );
  if (started.status === 201) {
    const stt = await createTicketType(ownerA.token, org.id, started.json.event.id);
    await publish(ownerA.token, org.id, started.json.event.id);
    expectStatus(
      await createOrder(buyer.token, started.json.event.id, [{ ticket_type_id: stt.id, quantity: 1 }]),
      409,
      'sales_closed',
      'order after the event started',
      'SPEC.md:211',
    );
    fx.startedEvent = { event: started.json.event, tt: stt, org };
  } else skip('order after the event started', `could not create a past event: ${started.status}`);

  // Idempotency.
  const replay = await createOrder(buyer.token, event.id, [{ ticket_type_id: tt.id, quantity: 2 }], k1);
  expectEq(
    { s: replay.status, same: sameJson(replay.text, o1.text) },
    { s: 201, same: true },
    'replay same key + body → identical response (JSON, key order ignored)',
    'SPEC.md:218',
  );
  const reordered = await createOrder(
    buyer.token,
    event.id,
    [
      { ticket_type_id: tt.id, quantity: 1 },
      { ticket_type_id: tt.id, quantity: 1 },
    ],
    k1,
  );
  expectEq(
    sameJson(reordered.text, o1.text),
    true,
    'replay with the lines split differently → same response',
    'SPEC.md:218',
  );
  const km = key();
  const m1 = await createOrder(
    buyer.token,
    event.id,
    [
      { ticket_type_id: tt.id, quantity: 1 },
      { ticket_type_id: tt2.id, quantity: 1 },
    ],
    km,
  );
  const m2 = await createOrder(
    buyer.token,
    event.id,
    [
      { ticket_type_id: tt2.id, quantity: 1 },
      { ticket_type_id: tt.id, quantity: 1 },
    ],
    km,
  );
  expectEq(sameJson(m2.text, m1.text), true, 'replay with lines reordered → same response', 'SPEC.md:218');
  expectStatus(
    await createOrder(buyer.token, event.id, [{ ticket_type_id: tt.id, quantity: 1 }], k1),
    409,
    'idempotency_conflict',
    'same key, different body',
    'SPEC.md:219',
  );
  const mine = await get('/api/me/orders', { token: buyer.token });
  expectEq(
    mine.json?.items?.filter((x) => x.id === order1.id).length,
    1,
    'replays created no new order',
    'SPEC.md:218',
  );
  const kf = key();
  expectStatus(
    await createOrder(buyer.token, event.id, [{ ticket_type_id: tt2.id, quantity: 5 }], kf),
    409,
    'sold_out',
    'failed request (sold_out)',
    'SPEC.md:208',
  );
  expectStatus(
    await createOrder(buyer.token, event.id, [{ ticket_type_id: tt.id, quantity: 1 }], kf),
    201,
    undefined,
    'a failed request does not use up its key',
    'SPEC.md:220',
  );
  const kv = key();
  expectStatus(
    await createOrder(buyer.token, event.id, [{ ticket_type_id: tt.id, quantity: 99 }], kv),
    400,
    'max_per_order_exceeded',
    'failed (400) request',
    'SPEC.md:210',
  );
  expectStatus(
    await createOrder(buyer.token, event.id, [{ ticket_type_id: tt.id, quantity: 1 }], kv),
    201,
    undefined,
    'a 400 does not use up its key either',
    'SPEC.md:220',
  );
  const other = await register('other');
  const ob = await createOrder(other.token, event.id, [{ ticket_type_id: tt.id, quantity: 1 }], k1);
  expectTrue(
    ob.status === 201 && ob.json.order.user_id === other.user.id,
    'keys are scoped per user',
    '201, own order',
    'SPEC.md:217',
    `${ob.status} ${ob.json?.error?.code ?? ''}`,
  );
  expectTrue(
    !JSON.stringify(ob.json).includes(order1.id),
    "another user's key never returns someone else's order",
    'no leak',
    'SPEC.md:217',
    'ok',
  );

  // Free order.
  const free = await createTicketType(ownerA.token, org.id, event.id, { name: 'Free', price_cents: 0, quantity: 5 });
  const ledgerBefore = await get(`/api/orgs/${org.id}/ledger`, { token: ownerA.token });
  const fo = await createOrder(buyer.token, event.id, [{ ticket_type_id: free.id, quantity: 2 }]);
  expectEq(
    { s: fo.status, st: fo.json?.order?.status, n: fo.json?.tickets?.length, total: fo.json?.order?.total_cents },
    { s: 201, st: 'paid', n: 2, total: 0 },
    'free order is paid immediately with tickets',
    'SPEC.md:213',
  );
  const ledgerAfter = await get(`/api/orgs/${org.id}/ledger`, { token: ownerA.token });
  expectEq(ledgerAfter.json?.summary, ledgerBefore.json?.summary, 'free order writes no ledger entry', 'SPEC.md:213');
  for (const t of fo.json?.tickets || []) secrets.push(t.code);

  // Pay.
  expectStatus(
    await payOrder(buyer.token, order1.id, '1234567890123456'),
    400,
    'invalid_card',
    'pay with an unknown card',
    'SPEC.md:225',
  );
  expectStatus(
    await payOrder(buyer.token, order1.id, 4242424242424242),
    400,
    'invalid_card',
    'pay with card as a number',
    'SPEC.md:225',
  );
  expectStatus(
    await post(`/api/orders/${order1.id}/pay`, {}, { token: buyer.token }),
    400,
    'invalid_card',
    'pay without card_number',
    'SPEC.md:225',
  );
  const declined = await payOrder(buyer.token, order1.id, '4000000000000002');
  expectStatus(declined, 402, 'payment_declined', 'declined card', 'SPEC.md:225');
  expectEq(
    (await get(`/api/orders/${order1.id}`, { token: buyer.token })).json?.order?.status,
    'pending',
    'order stays pending after decline',
    'SPEC.md:225',
  );
  expectStatus(
    await payOrder(staffA.token, order1.id),
    403,
    'forbidden',
    "org staff pays someone else's order",
    'SPEC.md:117,121',
  );
  expectStatus(
    await payOrder(ownerA.token, order1.id),
    403,
    'forbidden',
    "org owner pays someone else's order",
    'SPEC.md:117,121',
  );
  expectStatus(await payOrder(attendee.token, order1.id), 404, 'not_found', 'stranger pays an order', 'SPEC.md:121');
  expectStatus(
    await payOrder(ownerB.token, order1.id),
    404,
    'not_found',
    "other org's owner pays an order",
    'SPEC.md:67,121',
  );
  expectStatus(await payOrder(undefined, order1.id), 401, 'unauthenticated', 'pay without token', 'SPEC.md:59');
  expectStatus(await payOrder(buyer.token, uuid()), 404, 'not_found', 'pay unknown order', 'SPEC.md:62');
  expectStatus(
    await post(
      `/api/orders/${order1.id}/pay`,
      { card_number: '4242424242424242', status: 'paid' },
      { token: buyer.token },
    ),
    400,
    undefined,
    'mass assignment on pay',
    'SPEC.md:350',
  );
  const paid = await payOrder(buyer.token, order1.id);
  expectStatus(paid, 200, undefined, 'pay with 4242', 'SPEC.md:225');
  expectEq(
    {
      keys: Object.keys(paid.json || {}).sort(),
      st: paid.json?.order?.status,
      n: paid.json?.tickets?.length,
      last4: paid.json?.order?.card_last4,
    },
    { keys: ['order', 'tickets'], st: 'paid', n: 2, last4: '4242' },
    'paid order with one ticket per unit',
    'SPEC.md:196,228',
  );
  expectTrue(
    !paid.text.includes('4242424242424242'),
    'full card number absent from pay response',
    'absent',
    'SPEC.md:227',
    'ok',
  );
  const tickets = paid.json?.tickets || [];
  for (const t of tickets) secrets.push(t.code);
  expectTrue(
    tickets.every((t) => t.holder_email === buyer.email),
    'holder_email defaults to buyer email',
    buyer.email,
    'SPEC.md:239',
    tickets.map((t) => t.holder_email),
  );
  expectTrue(
    tickets.every((t) => typeof t.code === 'string' && t.code.length >= 22),
    'ticket code has ≥ 128 bits (≥ 22 base64 chars)',
    '≥ 22 chars',
    'SPEC.md:238',
    tickets.map((t) => t.code?.length),
  );
  expectTrue(
    new Set(tickets.map((t) => t.code)).size === tickets.length,
    'ticket codes unique',
    'unique',
    'SPEC.md:238',
    'ok',
  );
  expectTrue(
    tickets.every((t) => t.status === 'valid'),
    'new tickets are valid',
    'valid',
    'SPEC.md:100',
    tickets.map((t) => t.status),
  );
  expectStatus(await payOrder(buyer.token, order1.id), 409, 'invalid_order_state', 'pay twice', 'SPEC.md:226');
  const ledgerPaid = await get(`/api/orgs/${org.id}/ledger`, { token: ownerA.token });
  expectEq(
    ledgerPaid.json?.summary?.gross_cents - ledgerAfter.json?.summary?.gross_cents,
    5000,
    'one payment ledger entry for the order total',
    'SPEC.md:228',
  );
  expectEq(
    ledgerPaid.json?.items?.filter((e) => e.order_id === order1.id && e.type === 'payment').length,
    1,
    'exactly one payment entry for the order',
    'SPEC.md:228',
  );

  // Reads.
  const gb = await get(`/api/orders/${order1.id}`, { token: buyer.token });
  expectEq(
    { s: gb.status, keys: Object.keys(gb.json || {}).sort(), codes: gb.json?.tickets?.every((t) => t.code) },
    { s: 200, keys: ['order', 'tickets'], codes: true },
    'buyer reads order with ticket codes',
    'SPEC.md:198',
  );
  const gs = await get(`/api/orders/${order1.id}`, { token: staffA.token });
  expectStatus(gs, 200, undefined, "org staff reads a buyer's order", 'SPEC.md:116,198');
  info('staff order view includes ticket codes?', gs.json?.tickets?.some((t) => t.code) ? 'yes' : 'no');
  expectStatus(
    await get(`/api/orders/${order1.id}`, { token: attendee.token }),
    404,
    'not_found',
    'stranger reads an order',
    'SPEC.md:116',
  );
  expectStatus(
    await get(`/api/orders/${order1.id}`, { token: ownerB.token }),
    404,
    'not_found',
    "other org's owner reads an order",
    'SPEC.md:67',
  );
  expectStatus(await get(`/api/orders/${order1.id}`), 401, 'unauthenticated', 'read order without token', 'SPEC.md:59');
  const myOrders = await get('/api/me/orders', { token: buyer.token });
  expectTrue(
    myOrders.json?.items?.some((x) => x.id === order1.id),
    '/me/orders lists own orders',
    'contains order',
    'SPEC.md:199',
    myOrders.json?.items?.length,
  );
  expectTrue(
    !(await get('/api/me/orders', { token: other.token })).json?.items?.some((x) => x.id === order1.id),
    "/me/orders excludes other users' orders",
    'absent',
    'SPEC.md:199',
    'ok',
  );
  const myTickets = await get('/api/me/tickets', { token: buyer.token });
  expectTrue(
    tickets.every((t) => myTickets.json?.items?.some((x) => x.id === t.id)),
    '/me/tickets lists tickets held by my email',
    'all present',
    'SPEC.md:200',
    myTickets.json?.items?.length,
  );
  const orgOrders = await get(`/api/orgs/${org.id}/orders`, { token: staffA.token });
  expectTrue(
    orgOrders.status === 200 && orgOrders.json.items.some((x) => x.id === order1.id),
    'staff lists org orders',
    '200 with order',
    'SPEC.md:201',
    orgOrders.status,
  );
  expectStatus(
    await get(`/api/orgs/${org.id}/orders`, { token: attendee.token }),
    404,
    'not_found',
    'non-member lists org orders',
    'SPEC.md:119',
  );
  expectStatus(
    await get(`/api/orgs/${org.id}/orders`, { token: ownerB.token }),
    404,
    'not_found',
    'cross-tenant org orders',
    'SPEC.md:67',
  );

  // Cancel.
  const oc = await createOrder(buyer.token, event.id, [{ ticket_type_id: tt.id, quantity: 1 }]);
  const remBefore = (await get(`/api/events/${event.id}`)).json.ticket_types.find((t) => t.id === tt.id).remaining;
  expectStatus(
    await post(`/api/orders/${oc.json.order.id}/cancel`, undefined, { token: staffA.token }),
    403,
    'forbidden',
    "org staff cancels a buyer's order",
    'SPEC.md:117,121',
  );
  expectStatus(
    await post(`/api/orders/${oc.json.order.id}/cancel`, undefined, { token: attendee.token }),
    404,
    'not_found',
    'stranger cancels an order',
    'SPEC.md:121',
  );
  const cancelled = await post(`/api/orders/${oc.json.order.id}/cancel`, undefined, { token: buyer.token });
  expectEq(
    { s: cancelled.status, keys: Object.keys(cancelled.json || {}), st: cancelled.json?.order?.status },
    { s: 200, keys: ['order'], st: 'cancelled' },
    'buyer cancels pending order',
    'SPEC.md:197',
  );
  const remAfter = (await get(`/api/events/${event.id}`)).json.ticket_types.find((t) => t.id === tt.id).remaining;
  expectEq(remAfter, remBefore + 1, 'cancel releases inventory immediately', 'SPEC.md:233');
  expectStatus(
    await post(`/api/orders/${oc.json.order.id}/cancel`, undefined, { token: buyer.token }),
    409,
    'invalid_order_state',
    'cancel twice',
    'SPEC.md:233',
  );
  expectStatus(
    await post(`/api/orders/${order1.id}/cancel`, undefined, { token: buyer.token }),
    409,
    'invalid_order_state',
    'cancel a paid order',
    'SPEC.md:233',
  );
  expectStatus(
    await payOrder(buyer.token, oc.json.order.id),
    409,
    'invalid_order_state',
    'pay a cancelled order',
    'SPEC.md:226',
  );

  fx.orders = { buyer, org, event, tt, tt2, paidOrder: paid.json.order, paidTickets: tickets, free };
}
