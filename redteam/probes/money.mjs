// Refunds and ledger (SPEC:245–266), waitlist (SPEC:247–274), event cancellation (SPEC:187).
import {
  buyPaid,
  createOrder,
  createTicketType,
  del,
  expectEq,
  expectStatus,
  expectTrue,
  get,
  info,
  key,
  payOrder,
  post,
  publishedEvent,
  sameJson,
  register,
  uuid,
  HOLD_SECONDS,
} from '../lib.mjs';

export async function refundProbes(fx) {
  const { ownerA, staffA, ownerB, attendee, secrets } = fx;
  const buyer = await register('rbuyer');
  const { org, event, tt } = await publishedEvent(ownerA, { price_cents: 1000, quantity: 50 });
  const cheap = await createTicketType(ownerA.token, org.id, event.id, {
    name: 'Cheap',
    price_cents: 300,
    quantity: 50,
  });
  const paid = await buyPaid(buyer, event.id, tt.id, 3);
  const [t1, t2, t3] = paid.tickets;
  for (const t of paid.tickets) secrets.push(t.code);
  const path = `/api/orgs/${org.id}/orders/${paid.order.id}/refunds`;

  expectStatus(
    await post(path, { ticket_ids: [t1.id] }, { token: ownerA.token }),
    400,
    'validation_error',
    'refund without Idempotency-Key',
    'SPEC.md:245,217',
  );
  expectStatus(
    await post(path, { ticket_ids: [t1.id] }, { token: staffA.token, key: key() }),
    403,
    'forbidden',
    'staff issues refund',
    'SPEC.md:113,119',
  );
  expectStatus(
    await post(path, { ticket_ids: 'x' }, { token: staffA.token, key: key() }),
    403,
    'forbidden',
    'precedence: staff + bad body → 403 before 400',
    'SPEC.md:69',
  );
  expectStatus(
    await post(path, { ticket_ids: [t1.id] }, { token: attendee.token, key: key() }),
    404,
    'not_found',
    'non-member issues refund',
    'SPEC.md:119',
  );
  expectStatus(
    await post(path, { ticket_ids: [t1.id] }, { token: ownerB.token, key: key() }),
    404,
    'not_found',
    'cross-tenant refund',
    'SPEC.md:67',
  );
  expectStatus(
    await post(path, { ticket_ids: [t1.id] }, { token: buyer.token, key: key() }),
    404,
    'not_found',
    'buyer refunds own order via org route',
    'SPEC.md:119',
  );
  expectStatus(
    await post(path, { ticket_ids: [] }, { token: ownerA.token, key: key() }),
    400,
    'validation_error',
    'refund with empty ticket_ids',
    'SPEC.md:58',
  );
  expectStatus(
    await post(path, { ticket_ids: [uuid()] }, { token: ownerA.token, key: key() }),
    400,
    undefined,
    'refund an unknown ticket id',
    'SPEC.md:257',
  );
  const otherPaid = await buyPaid(buyer, event.id, cheap.id, 1);
  secrets.push(...otherPaid.tickets.map((t) => t.code));
  expectStatus(
    await post(path, { ticket_ids: [otherPaid.tickets[0].id] }, { token: ownerA.token, key: key() }),
    400,
    undefined,
    'ticket from another order',
    'SPEC.md:257',
  );
  const pendingOrder = await createOrder(buyer.token, event.id, [{ ticket_type_id: tt.id, quantity: 1 }]);
  expectStatus(
    await post(
      `/api/orgs/${org.id}/orders/${pendingOrder.json.order.id}/refunds`,
      { ticket_ids: [t1.id] },
      { token: ownerA.token, key: key() },
    ),
    400,
    'validation_error',
    'refund a pending order (its ticket ids can only be foreign → 400 before 409 per precedence)',
    'SPEC.md:69,253,257',
  );

  const remBefore = (await get(`/api/events/${event.id}`)).json.ticket_types.find((x) => x.id === tt.id).remaining;
  const kr = key();
  const r1 = await post(path, { ticket_ids: [t1.id] }, { token: ownerA.token, key: kr });
  expectStatus(r1, 201, undefined, 'partial refund', 'SPEC.md:245');
  expectEq(
    { keys: Object.keys(r1.json || {}).sort(), amount: r1.json?.refund?.amount_cents, st: r1.json?.order?.status },
    { keys: ['order', 'refund'], amount: 1000, st: 'partially_refunded' },
    'refund body, amount = ticket price, order partially_refunded',
    'SPEC.md:254,256',
  );
  const remAfter = (await get(`/api/events/${event.id}`)).json.ticket_types.find((x) => x.id === tt.id).remaining;
  expectEq(remAfter, remBefore + 1, 'refund releases inventory', 'SPEC.md:255');
  const afterRefund = await get(`/api/orders/${paid.order.id}`, { token: buyer.token });
  expectEq(
    afterRefund.json?.tickets?.find((t) => t.id === t1.id)?.status,
    'void',
    'refunded ticket is void',
    'SPEC.md:255',
  );
  const replay = await post(path, { ticket_ids: [t1.id] }, { token: ownerA.token, key: kr });
  expectEq(
    { s: replay.status, same: sameJson(replay.text, r1.text) },
    { s: 201, same: true },
    'refund replay with same key → same body, nothing new',
    'SPEC.md:258',
  );
  expectStatus(
    await post(path, { ticket_ids: [t2.id] }, { token: ownerA.token, key: kr }),
    409,
    'idempotency_conflict',
    'refund same key different body',
    'SPEC.md:219,258',
  );
  expectStatus(
    await post(path, { ticket_ids: [t1.id] }, { token: ownerA.token, key: key() }),
    409,
    'already_refunded',
    'refund an already void ticket (new key)',
    'SPEC.md:257',
  );
  const beforeMixed = await get(`/api/orders/${paid.order.id}`, { token: buyer.token });
  expectStatus(
    await post(path, { ticket_ids: [t1.id, t2.id] }, { token: ownerA.token, key: key() }),
    409,
    'already_refunded',
    'mixed list (void + valid)',
    'SPEC.md:257',
  );
  const afterMixed = await get(`/api/orders/${paid.order.id}`, { token: buyer.token });
  expectEq(
    afterMixed.json?.tickets?.find((t) => t.id === t2.id)?.status,
    'valid',
    'a failed mixed refund refunds nothing',
    'SPEC.md:257',
  );
  expectEq(
    afterMixed.json?.order?.status,
    beforeMixed.json?.order?.status,
    'order status unchanged after failed refund',
    'SPEC.md:257',
  );
  // Check-in then refund.
  const ci = await post(`/api/orgs/${org.id}/events/${event.id}/check-in`, { code: t3.code }, { token: staffA.token });
  expectStatus(ci, 200, undefined, 'check in a ticket (setup for refund probe)', 'SPEC.md:280');
  expectStatus(
    await post(path, { ticket_ids: [t3.id] }, { token: ownerA.token, key: key() }),
    409,
    'ticket_checked_in',
    'refund a checked-in ticket',
    'SPEC.md:257',
  );
  const ledger1 = await get(`/api/orgs/${org.id}/ledger`, { token: ownerA.token });
  expectEq(
    ledger1.json?.items?.filter((e) => e.order_id === paid.order.id && e.type === 'refund').length,
    1,
    'exactly one refund ledger entry so far',
    'SPEC.md:259,258',
  );
  const full = await post(path, { ticket_ids: [t2.id] }, { token: ownerA.token, key: key() });
  info(
    'refund the last refundable ticket while one is checked in → order status',
    `${full.status} ${full.json?.order?.status ?? full.json?.error?.code}`,
  );

  // Ledger.
  const led = await get(`/api/orgs/${org.id}/ledger`, { token: ownerA.token });
  expectEq(
    Object.keys(led.json || {}).sort(),
    ['items', 'next_cursor', 'summary'],
    'ledger body {items, next_cursor, summary}',
    'SPEC.md:246',
  );
  const s = led.json?.summary || {};
  expectEq(Object.keys(s).sort(), ['gross_cents', 'net_cents', 'refunded_cents'], 'summary keys', 'SPEC.md:265');
  expectEq(s.net_cents, s.gross_cents - s.refunded_cents, 'net = gross − refunded', 'SPEC.md:265');
  const sumPay = led.json?.items?.filter((e) => e.type === 'payment').reduce((a, e) => a + e.amount_cents, 0);
  const sumRef = led.json?.items?.filter((e) => e.type === 'refund').reduce((a, e) => a + e.amount_cents, 0);
  expectEq(
    { g: s.gross_cents, r: s.refunded_cents },
    { g: sumPay, r: sumRef },
    'summary equals the sum of entries',
    'SPEC.md:265',
  );
  const page = await get(`/api/orgs/${org.id}/ledger?limit=1`, { token: ownerA.token });
  expectEq(
    { n: page.json?.items?.length, summary: page.json?.summary },
    { n: 1, summary: s },
    'summary covers the whole org on a 1-item page',
    'SPEC.md:263',
  );
  expectStatus(
    await get(`/api/orgs/${org.id}/ledger`, { token: staffA.token }),
    403,
    'forbidden',
    'staff views ledger',
    'SPEC.md:113,119',
  );
  expectStatus(
    await get(`/api/orgs/${org.id}/ledger`, { token: attendee.token }),
    404,
    'not_found',
    'non-member views ledger',
    'SPEC.md:119',
  );
  expectStatus(
    await get(`/api/orgs/${org.id}/ledger`, { token: ownerB.token }),
    404,
    'not_found',
    'cross-tenant ledger',
    'SPEC.md:67',
  );
  expectTrue(
    led.json?.items?.every(
      (e) => ['payment', 'refund'].includes(e.type) && Number.isInteger(e.amount_cents) && /Z$/.test(e.created_at),
    ),
    'ledger entry shape',
    'type ∈ {payment, refund}, integer cents, Z timestamps',
    'SPEC.md:102',
    led.json?.items?.[0],
  );

  // Parallel refunds of the same ticket, different keys.
  const paid2 = await buyPaid(buyer, event.id, tt.id, 2);
  secrets.push(...paid2.tickets.map((t) => t.code));
  const path2 = `/api/orgs/${org.id}/orders/${paid2.order.id}/refunds`;
  const par = await Promise.all(
    Array.from({ length: 15 }, () =>
      post(path2, { ticket_ids: [paid2.tickets[0].id] }, { token: ownerA.token, key: key() }),
    ),
  );
  const n201 = par.filter((r) => r.status === 201).length;
  const n409 = par.filter((r) => r.status === 409 && r.json?.error?.code === 'already_refunded').length;
  expectEq(
    { n201, n409 },
    { n201: 1, n409: 14 },
    '15 parallel refunds of one ticket: one 201, rest 409 already_refunded',
    'SPEC.md:257,258',
  );
  const led2 = await get(`/api/orgs/${org.id}/ledger`, { token: ownerA.token });
  expectEq(
    led2.json?.items?.filter((e) => e.order_id === paid2.order.id && e.type === 'refund').length,
    1,
    'one refund ledger entry after the parallel storm',
    'SPEC.md:259',
  );
  const allRefund = await post(path2, { ticket_ids: [paid2.tickets[1].id] }, { token: ownerA.token, key: key() });
  expectEq(allRefund.json?.order?.status, 'refunded', 'order refunded when all tickets void', 'SPEC.md:256');
  expectStatus(
    await post(path2, { ticket_ids: [paid2.tickets[1].id] }, { token: ownerA.token, key: key() }),
    409,
    undefined,
    'refund a fully refunded order',
    'SPEC.md:253,257',
  );

  // Free order refund: 0 cents.
  const freeTt = await createTicketType(ownerA.token, org.id, event.id, { name: 'Free', price_cents: 0, quantity: 5 });
  const fo = await createOrder(buyer.token, event.id, [{ ticket_type_id: freeTt.id, quantity: 1 }]);
  const fr = await post(
    `/api/orgs/${org.id}/orders/${fo.json.order.id}/refunds`,
    { ticket_ids: [fo.json.tickets[0].id] },
    { token: ownerA.token, key: key() },
  );
  expectEq(
    { s: fr.status, amount: fr.json?.refund?.amount_cents, st: fr.json?.order?.status },
    { s: 201, amount: 0, st: 'refunded' },
    'refund of a free (paid) order is 0 cents',
    'SPEC.md:213,253,256',
  );
  fx.refunds = { org, event, tt, buyer };
}

export async function waitlistProbes(fx) {
  const { ownerA, receiver } = fx;
  const w1 = await register('w1');
  const w2 = await register('w2');
  const w3 = await register('w3');
  const holder = await register('holder');
  const { org, event, tt } = await publishedEvent(ownerA, { price_cents: 500, quantity: 2 });
  const wl = `/api/events/${event.id}/ticket-types/${tt.id}/waitlist`;
  if (receiver) {
    await post(
      `/api/orgs/${org.id}/webhooks`,
      { url: receiver.url(`/ok/wl-${org.id}`), events: ['waitlist.promoted'] },
      { token: ownerA.token },
    );
  }

  expectStatus(
    await post(wl, undefined, { token: w1.token }),
    409,
    'not_sold_out',
    'join while remaining > 0',
    'SPEC.md:270',
  );
  const hold = await createOrder(holder.token, event.id, [{ ticket_type_id: tt.id, quantity: 2 }]);
  expectEq(
    (await get(`/api/events/${event.id}`)).json.ticket_types[0].remaining,
    0,
    'remaining 0 while held',
    'SPEC.md:185',
  );
  expectStatus(await post(wl, undefined), 401, 'unauthenticated', 'join without token', 'SPEC.md:59');
  expectStatus(
    await get(`${wl}/me`, { token: w1.token }),
    404,
    'not_found',
    'position when not on the list',
    'SPEC.md:249',
  );
  expectStatus(await del(wl, { token: w1.token }), 404, 'not_found', 'leave when not on the list', 'SPEC.md:271');
  const j1 = await post(wl, undefined, { token: w1.token });
  expectEq(
    { s: j1.status, body: j1.json },
    { s: 201, body: { position: 1 } },
    'first join → position 1',
    'SPEC.md:247,271',
  );
  expectStatus(await post(wl, undefined, { token: w1.token }), 409, 'already_on_waitlist', 'join twice', 'SPEC.md:270');
  expectEq(
    (await post(wl, undefined, { token: w2.token })).json,
    { position: 2 },
    'second join → position 2',
    'SPEC.md:271',
  );
  expectEq(
    (await post(wl, undefined, { token: w3.token })).json,
    { position: 3 },
    'third join → position 3',
    'SPEC.md:271',
  );
  expectEq((await get(`${wl}/me`, { token: w2.token })).json, { position: 2 }, 'waitlist/me', 'SPEC.md:249');
  expectStatus(await del(wl, { token: w1.token }), 204, undefined, 'leave', 'SPEC.md:248');
  expectEq(
    (await get(`${wl}/me`, { token: w2.token })).json,
    { position: 1 },
    'everyone behind moves up after a leave',
    'SPEC.md:271',
  );
  expectStatus(
    await get(`${wl}/me`, { token: w1.token }),
    404,
    'not_found',
    'left user has no position',
    'SPEC.md:249',
  );
  expectStatus(
    await post(`/api/events/${event.id}/ticket-types/${uuid()}/waitlist`, undefined, { token: w1.token }),
    404,
    'not_found',
    'join unknown ticket type',
    'SPEC.md:270',
  );
  const draft = await (async () => {
    const r = await post(
      `/api/orgs/${org.id}/events`,
      { title: 'D', timezone: 'UTC', starts_at_local: '2027-06-01T10:00', ends_at_local: '2027-06-01T12:00' },
      { token: ownerA.token },
    );
    const t = await createTicketType(ownerA.token, org.id, r.json.event.id, { quantity: 1 });
    return { event: r.json.event, tt: t };
  })();
  expectStatus(
    await post(`/api/events/${draft.event.id}/ticket-types/${draft.tt.id}/waitlist`, undefined, { token: w1.token }),
    404,
    'not_found',
    'join waitlist of a draft event',
    'SPEC.md:270',
  );
  if (fx.startedEvent) {
    const { event: se, tt: stt } = fx.startedEvent;
    expectStatus(
      await post(`/api/events/${se.id}/ticket-types/${stt.id}/waitlist`, undefined, { token: w1.token }),
      409,
      'sales_closed',
      'join waitlist after the event started',
      'SPEC.md:270',
    );
  }

  // Promotion on cancel: w2 is first in line (w3 second).
  const cancel = await post(`/api/orders/${hold.json.order.id}/cancel`, undefined, { token: holder.token });
  expectStatus(cancel, 200, undefined, 'holder cancels (releases 2 units)', 'SPEC.md:233');
  const w2Orders = await get('/api/me/orders', { token: w2.token });
  const promoted = w2Orders.json?.items?.find((o) => o.event_id === event.id);
  expectEq(
    { st: promoted?.status, items: promoted?.items?.map((i) => i.quantity) },
    { st: 'pending', items: [1] },
    'first in line gets a pending order for 1 ticket',
    'SPEC.md:272',
  );
  expectTrue(
    promoted && Math.abs(new Date(promoted.expires_at) - new Date(promoted.created_at) - HOLD_SECONDS * 1000) <= 1500,
    'promoted order holds for ORDER_HOLD_SECONDS',
    `${HOLD_SECONDS}s`,
    'SPEC.md:272',
    promoted && new Date(promoted.expires_at) - new Date(promoted.created_at),
  );
  expectStatus(
    await get(`${wl}/me`, { token: w2.token }),
    404,
    'not_found',
    'promoted user removed from waitlist',
    'SPEC.md:272',
  );
  const w3o = (await get('/api/me/orders', { token: w3.token })).json?.items?.find((o) => o.event_id === event.id);
  expectEq(w3o?.status, 'pending', 'each released unit promotes one person (second unit → w3)', 'SPEC.md:273');
  expectEq(
    (await get(`/api/events/${event.id}`)).json.ticket_types[0].remaining,
    0,
    'remaining stays 0 while promoted holds exist',
    'SPEC.md:274',
  );
  if (receiver) {
    const ok = await receiver.waitFor(
      (hits) => hits.filter((h) => h.path === `/ok/wl-${org.id}` && h.body?.type === 'waitlist.promoted').length >= 2,
      8000,
    );
    expectTrue(
      ok,
      'waitlist.promoted webhook fires per promotion',
      '2 deliveries',
      'SPEC.md:272',
      receiver.hitsFor(`/ok/wl-${org.id}`).length,
    );
    const hit = receiver.hitsFor(`/ok/wl-${org.id}`)[0];
    expectTrue(
      hit && !/"code"/.test(hit.raw),
      'waitlist.promoted payload has no ticket codes',
      'no code',
      'SPEC.md:331',
      hit?.raw?.slice(0, 100),
    );
  }
  // Promoted order cancelled → next in line (w1 rejoins first).
  expectEq(
    (await post(wl, undefined, { token: w1.token })).json,
    { position: 1 },
    'rejoin after leaving → back of the (now empty) list',
    'SPEC.md:271',
  );
  await post(`/api/orders/${promoted.id}/cancel`, undefined, { token: w2.token });
  const w1o = (await get('/api/me/orders', { token: w1.token })).json?.items?.find((o) => o.event_id === event.id);
  expectEq(w1o?.status, 'pending', 'cancelling a promoted order promotes the next person', 'SPEC.md:273');
  // Pay promoted order
  expectStatus(await payOrder(w3.token, w3o.id), 200, undefined, 'promoted order can be paid', 'SPEC.md:272');
  // Release with empty list → remaining goes public again.
  await post(`/api/orders/${w1o.id}/cancel`, undefined, { token: w1.token });
  expectEq(
    (await get(`/api/events/${event.id}`)).json.ticket_types[0].remaining,
    1,
    'released inventory goes public when the waitlist is empty',
    'SPEC.md:274',
  );

  // Free ticket type: promotion creates a paid order.
  const freeTt = await createTicketType(ownerA.token, org.id, event.id, { name: 'Free', price_cents: 0, quantity: 1 });
  const fwl = `/api/events/${event.id}/ticket-types/${freeTt.id}/waitlist`;
  const fh = await createOrder(holder.token, event.id, [{ ticket_type_id: freeTt.id, quantity: 1 }]);
  // free orders are paid immediately; release via refund by owner
  await post(fwl, undefined, { token: w2.token });
  await post(
    `/api/orgs/${org.id}/orders/${fh.json.order.id}/refunds`,
    { ticket_ids: [fh.json.tickets[0].id] },
    { token: ownerA.token, key: key() },
  );
  const w2free = (await get('/api/me/orders', { token: w2.token })).json?.items?.find(
    (o) => o.items?.[0]?.ticket_type_id === freeTt.id,
  );
  expectEq(w2free?.status, 'paid', 'promotion on a free ticket type creates a paid order', 'SPEC.md:272');

  // 30 parallel joins → positions 1..30 each once.
  const { event: e2, tt: tt2 } = await publishedEvent(ownerA, { quantity: 1 });
  await createOrder(holder.token, e2.id, [{ ticket_type_id: tt2.id, quantity: 1 }]);
  const joiners = await Promise.all(Array.from({ length: 30 }, (_, i) => register(`pj${i}`)));
  const joins = await Promise.all(
    joiners.map((u) => post(`/api/events/${e2.id}/ticket-types/${tt2.id}/waitlist`, undefined, { token: u.token })),
  );
  const positions = joins.map((r) => r.json?.position).sort((a, b) => a - b);
  expectEq(
    positions,
    Array.from({ length: 30 }, (_, i) => i + 1),
    '30 parallel joins get positions 1..30 exactly once',
    'SPEC.md:271',
  );
  fx.waitlist = { org, event, tt };
}

export async function cancelProbes(fx) {
  const { ownerA, staffA, receiver, secrets } = fx;
  const buyer = await register('cbuyer');
  const waiter = await register('cwaiter');
  const { org, event, tt } = await publishedEvent(ownerA, { price_cents: 700, quantity: 3 });
  if (receiver) {
    await post(
      `/api/orgs/${org.id}/webhooks`,
      { url: receiver.url(`/ok/cancel-${org.id}`), events: ['event.cancelled', 'order.refunded'] },
      { token: ownerA.token },
    );
  }
  const paid = await buyPaid(buyer, event.id, tt.id, 2);
  secrets.push(...paid.tickets.map((t) => t.code));
  await post(
    `/api/orgs/${org.id}/events/${event.id}/check-in`,
    { code: paid.tickets[0].code },
    { token: staffA.token },
  );
  const pending = await createOrder(waiter.token, event.id, [{ ticket_type_id: tt.id, quantity: 1 }]);
  const w = await register('cw2');
  await post(`/api/events/${event.id}/ticket-types/${tt.id}/waitlist`, undefined, { token: w.token });
  const before = (await get(`/api/orgs/${org.id}/ledger`, { token: ownerA.token })).json.summary;

  const r = await post(`/api/orgs/${org.id}/events/${event.id}/cancel`, undefined, { token: ownerA.token });
  expectEq(
    { s: r.status, st: r.json?.event?.status },
    { s: 200, st: 'cancelled' },
    'cancel event with paid, checked-in and pending orders',
    'SPEC.md:187',
  );
  const po = await get(`/api/orders/${paid.order.id}`, { token: buyer.token });
  expectEq(
    { st: po.json?.order?.status, tickets: po.json?.tickets?.map((t) => t.status) },
    { st: 'refunded', tickets: ['void', 'void'] },
    'paid order refunded, all tickets void (checked-in included)',
    'SPEC.md:187',
  );
  const pe = await get(`/api/orders/${pending.json.order.id}`, { token: waiter.token });
  expectEq(pe.json?.order?.status, 'cancelled', 'pending order cancelled by event cancel', 'SPEC.md:187');
  const after = (await get(`/api/orgs/${org.id}/ledger`, { token: ownerA.token })).json.summary;
  expectEq(
    after.refunded_cents - before.refunded_cents,
    1400,
    'cancellation refunds write ledger entries',
    'SPEC.md:187,266',
  );
  expectStatus(
    await get(`/api/events/${event.id}/ticket-types/${tt.id}/waitlist/me`, { token: w.token }),
    404,
    'not_found',
    'waitlist cleared on cancel',
    'SPEC.md:187',
  );
  expectStatus(
    await get('/api/me/orders', { token: w.token }).then((x) => ({
      status: x.json.items.some((o) => o.event_id === event.id) ? 500 : 200,
      json: {},
    })),
    200,
    undefined,
    'nobody promoted on cancel',
    'SPEC.md:187',
  );
  if (receiver) {
    const got = await receiver.waitFor(
      (h) => h.some((x) => x.path === `/ok/cancel-${org.id}` && x.body?.type === 'event.cancelled'),
      8000,
    );
    expectTrue(
      got,
      'event.cancelled webhook fires',
      'delivered',
      'SPEC.md:187',
      receiver.hitsFor(`/ok/cancel-${org.id}`).map((h) => h.body?.type),
    );
    const refundedHooks = receiver.hitsFor(`/ok/cancel-${org.id}`).filter((h) => h.body?.type === 'order.refunded');
    expectEq(refundedHooks.length, 1, 'one order.refunded per refunded order on cancel', 'SPEC.md:187');
  }
  expectStatus(
    await post(
      `/api/events/${event.id}/orders`,
      { items: [{ ticket_type_id: tt.id, quantity: 1 }] },
      { token: buyer.token, key: key() },
    ),
    404,
    'not_found',
    'order on cancelled event',
    'SPEC.md:207',
  );
}
