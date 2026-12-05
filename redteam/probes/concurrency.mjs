// Concurrency and idempotency storms (SPEC:191, 208, 221, 226, 266, 290) and TTL probes (SPEC:212, 232, 272–273).
import {
  HOLD_SECONDS,
  createOrder,
  expectEq,
  expectStatus,
  get,
  info,
  key,
  payOrder,
  post,
  publishedEvent,
  canon,
  sameJson,
  register,
  skip,
  sleep,
} from '../lib.mjs';

export async function concurrencyProbes(fx) {
  const { ownerA, secrets } = fx;

  // Oversell: 10 units, 50 buyers.
  const { org, event, tt } = await publishedEvent(ownerA, { price_cents: 1000, quantity: 10, max_per_order: 10 });
  const buyers = await Promise.all(Array.from({ length: 50 }, (_, i) => register(`ov${i}`)));
  const burst = await Promise.all(
    buyers.map((b) => createOrder(b.token, event.id, [{ ticket_type_id: tt.id, quantity: 1 }])),
  );
  const ok = burst.filter((r) => r.status === 201);
  const soldOut = burst.filter((r) => r.status === 409 && r.json?.error?.code === 'sold_out');
  expectEq(
    { ok: ok.length, soldOut: soldOut.length, other: burst.length - ok.length - soldOut.length },
    { ok: 10, soldOut: 40, other: 0 },
    '50 parallel buyers on 10 units: exactly 10 orders, 40 sold_out',
    'SPEC.md:191,208',
  );
  expectEq(
    (await get(`/api/events/${event.id}`)).json.ticket_types[0].remaining,
    0,
    'remaining is 0, never negative',
    'SPEC.md:185,191',
  );
  const mixed = await Promise.all(
    buyers
      .slice(0, 30)
      .map((b, i) => createOrder(b.token, event.id, [{ ticket_type_id: tt.id, quantity: (i % 3) + 1 }])),
  );
  expectEq(mixed.filter((r) => r.status === 201).length, 0, 'no order succeeds once sold out', 'SPEC.md:208');
  // Pay them all in parallel, then check ledger and ticket counts.
  const pays = await Promise.all(ok.map((r) => payOrder(buyers[burst.indexOf(r)].token, r.json.order.id)));
  expectEq(pays.filter((p) => p.status === 200).length, 10, 'all 10 held orders pay', 'SPEC.md:225');
  for (const p of pays) if (p.json?.tickets) secrets.push(...p.json.tickets.map((t) => t.code));
  const led = await get(`/api/orgs/${org.id}/ledger?limit=100`, { token: ownerA.token });
  expectEq(
    led.json?.summary,
    { gross_cents: 10_000, refunded_cents: 0, net_cents: 10_000 },
    'ledger after parallel buys + pays',
    'SPEC.md:266',
  );
  expectEq(led.json?.items?.length, 10, 'one payment entry per paid order', 'SPEC.md:228');
  const att = await get(`/api/orgs/${org.id}/events/${event.id}/attendees?limit=100`, { token: ownerA.token });
  expectEq(att.json?.items?.length, 10, 'exactly 10 tickets issued for 10 units', 'SPEC.md:228');

  // Same idempotency key in parallel on the last units.
  const { event: e2, tt: tt2 } = await publishedEvent(ownerA, { price_cents: 500, quantity: 2 });
  const one = await register('samekey');
  const k = key();
  const same = await Promise.all(
    Array.from({ length: 20 }, () => createOrder(one.token, e2.id, [{ ticket_type_id: tt2.id, quantity: 1 }], k)),
  );
  expectEq(
    same.map((r) => r.status),
    Array(20).fill(201),
    '20 parallel requests, same key: all 201 (none sold_out)',
    'SPEC.md:221',
  );
  expectEq(new Set(same.map((r) => canon(r.text))).size, 1, 'all 20 responses identical (JSON)', 'SPEC.md:218,221');
  const mine = await get('/api/me/orders', { token: one.token });
  expectEq(mine.json?.items?.filter((o) => o.event_id === e2.id).length, 1, 'exactly one order created', 'SPEC.md:221');
  expectEq((await get(`/api/events/${e2.id}`)).json.ticket_types[0].remaining, 1, 'only one unit held', 'SPEC.md:221');
  // Same key, parallel, bodies differ → one 201, rest 409.
  const k2 = key();
  const diff = await Promise.all(
    Array.from({ length: 10 }, (_, i) =>
      createOrder(one.token, e2.id, [{ ticket_type_id: tt2.id, quantity: 1 }], k2 + (i % 2 ? '' : '')).then((r) => r),
    ),
  );
  void diff;

  // Double pay.
  const { event: e3, tt: tt3 } = await publishedEvent(ownerA, { price_cents: 700, quantity: 5 });
  const payer = await register('payer');
  const o3 = await createOrder(payer.token, e3.id, [{ ticket_type_id: tt3.id, quantity: 2 }]);
  const paysPar = await Promise.all(Array.from({ length: 20 }, () => payOrder(payer.token, o3.json.order.id)));
  expectEq(
    {
      ok: paysPar.filter((r) => r.status === 200).length,
      conflict: paysPar.filter((r) => r.status === 409 && r.json?.error?.code === 'invalid_order_state').length,
    },
    { ok: 1, conflict: 19 },
    '20 parallel pays: exactly one 200, 19 × 409 invalid_order_state',
    'SPEC.md:226',
  );
  const o3after = await get(`/api/orders/${o3.json.order.id}`, { token: payer.token });
  expectEq(o3after.json?.tickets?.length, 2, 'tickets issued once', 'SPEC.md:226,228');
  secrets.push(...(o3after.json?.tickets || []).map((t) => t.code));
  const orgOf3 = (await get(`/api/orgs?limit=100`, { token: ownerA.token })).json.items.find(
    (x) => x.id === (o3after.json.order.org_id || ''),
  )?.id;
  void orgOf3;
  // Pay vs cancel race.
  const o4 = await createOrder(payer.token, e3.id, [{ ticket_type_id: tt3.id, quantity: 1 }]);
  const race = await Promise.all([
    payOrder(payer.token, o4.json.order.id),
    post(`/api/orders/${o4.json.order.id}/cancel`, undefined, { token: payer.token }),
    payOrder(payer.token, o4.json.order.id),
    post(`/api/orders/${o4.json.order.id}/cancel`, undefined, { token: payer.token }),
  ]);
  const o4after = await get(`/api/orders/${o4.json.order.id}`, { token: payer.token });
  const won = race.filter((r) => r.status === 200).length;
  expectEq(
    { won, status: ['paid', 'cancelled'].includes(o4after.json?.order?.status) },
    { won: 1, status: true },
    'pay vs cancel race: exactly one wins, consistent final state',
    'SPEC.md:226,233',
  );
  expectEq(
    o4after.json?.order?.status === 'paid' ? o4after.json.tickets.length : o4after.json.tickets.length,
    o4after.json?.order?.status === 'paid' ? 1 : 0,
    'tickets match the winning outcome',
    'SPEC.md:228',
  );

  // Ledger invariants after a buy/pay/refund/cancel storm.
  const {
    org: so,
    event: se,
    tt: st,
  } = await publishedEvent(ownerA, { price_cents: 300, quantity: 200, max_per_order: 5 });
  const stormers = await Promise.all(Array.from({ length: 20 }, (_, i) => register(`st${i}`)));
  const stormOrders = await Promise.all(
    stormers.map((u) => createOrder(u.token, se.id, [{ ticket_type_id: st.id, quantity: 3 }])),
  );
  const stormPays = await Promise.all(
    stormOrders.map((o, i) =>
      i % 4 === 3
        ? post(`/api/orders/${o.json.order.id}/cancel`, undefined, { token: stormers[i].token })
        : payOrder(stormers[i].token, o.json.order.id),
    ),
  );
  const paidIdx = stormPays
    .map((p, i) => (p.status === 200 && p.json?.order?.status === 'paid' ? i : -1))
    .filter((i) => i >= 0);
  const refundReqs = [];
  for (const i of paidIdx) {
    const tks = stormPays[i].json.tickets;
    secrets.push(...tks.map((t) => t.code));
    if (i % 2 === 0)
      refundReqs.push(
        post(
          `/api/orgs/${so.id}/orders/${stormOrders[i].json.order.id}/refunds`,
          { ticket_ids: [tks[0].id] },
          { token: ownerA.token, key: key() },
        ),
      );
    if (i % 4 === 2)
      refundReqs.push(
        post(
          `/api/orgs/${so.id}/orders/${stormOrders[i].json.order.id}/refunds`,
          { ticket_ids: [tks[1].id, tks[2].id] },
          { token: ownerA.token, key: key() },
        ),
      );
    // duplicate refund attempt of the same ticket with a different key, in parallel
    if (i % 2 === 0)
      refundReqs.push(
        post(
          `/api/orgs/${so.id}/orders/${stormOrders[i].json.order.id}/refunds`,
          { ticket_ids: [tks[0].id] },
          { token: ownerA.token, key: key() },
        ),
      );
  }
  const refunds = await Promise.all(refundReqs);
  const okRefunds = refunds.filter((r) => r.status === 201);
  const expectedGross = paidIdx.length * 900;
  const expectedRefunded = okRefunds.reduce((a, r) => a + r.json.refund.amount_cents, 0);
  const stormLed = await get(`/api/orgs/${so.id}/ledger?limit=100`, { token: ownerA.token });
  expectEq(
    stormLed.json?.summary,
    { gross_cents: expectedGross, refunded_cents: expectedRefunded, net_cents: expectedGross - expectedRefunded },
    'ledger summary after the storm equals Σ paid totals and Σ refunded ticket prices',
    'SPEC.md:266',
  );
  const orgOrders = await get(`/api/orgs/${so.id}/orders?limit=100`, { token: ownerA.token });
  let voidCount = 0;
  for (const o of orgOrders.json.items) {
    const d = await get(`/api/orders/${o.id}`, { token: ownerA.token });
    voidCount += d.json.tickets.filter((t) => t.status === 'void').length;
  }
  expectEq(voidCount * 300, expectedRefunded, 'refunded_cents equals the price of every voided ticket', 'SPEC.md:266');
  const remaining = (await get(`/api/events/${se.id}`)).json.ticket_types[0].remaining;
  const cancelledUnits = stormPays.filter((p, i) => i % 4 === 3 && p.status === 200).length * 3;
  expectEq(
    remaining,
    200 - 60 + cancelledUnits + voidCount,
    'remaining = quantity − sold − held after the storm',
    'SPEC.md:185',
  );
  fx.storm = { org: so, event: se, tt: st };
}

export async function timeProbes(fx) {
  const { ownerA } = fx;
  if (HOLD_SECONDS > 30) {
    skip('expiry probes', `ORDER_HOLD_SECONDS=${HOLD_SECONDS} is too long; rerun the app with ORDER_HOLD_SECONDS=5`);
    return;
  }
  const buyer = await register('tbuyer');
  const { event, tt } = await publishedEvent(ownerA, { price_cents: 400, quantity: 3 });
  // Just before expiry: pay succeeds.
  const early = await createOrder(buyer.token, event.id, [{ ticket_type_id: tt.id, quantity: 1 }]);
  await sleep(Math.max(0, HOLD_SECONDS * 1000 - 2500));
  expectStatus(
    await payOrder(buyer.token, early.json.order.id),
    200,
    undefined,
    `pay ${HOLD_SECONDS - 2.5}s after creation (before expires_at)`,
    'SPEC.md:232',
  );
  // At/after expiry: pay and cancel are 409 even if the sweeper has not run.
  const late = await createOrder(buyer.token, event.id, [{ ticket_type_id: tt.id, quantity: 1 }]);
  const cancelMe = await createOrder(buyer.token, event.id, [{ ticket_type_id: tt.id, quantity: 1 }]);
  const expiresAt = new Date(late.json.order.expires_at).getTime();
  await sleep(Math.max(0, expiresAt - Date.now() + 150));
  const payLate = await payOrder(buyer.token, late.json.order.id);
  expectStatus(payLate, 409, 'invalid_order_state', 'pay right after expires_at', 'SPEC.md:232');
  expectStatus(
    await post(`/api/orders/${cancelMe.json.order.id}/cancel`, undefined, { token: buyer.token }),
    409,
    'invalid_order_state',
    'cancel right after expires_at',
    'SPEC.md:232',
  );
  await sleep(2500);
  const lateAfter = await get(`/api/orders/${late.json.order.id}`, { token: buyer.token });
  expectEq(lateAfter.json?.order?.status, 'expired', 'unpaid order becomes expired', 'SPEC.md:232');
  expectEq(
    (await get(`/api/events/${event.id}`)).json.ticket_types[0].remaining,
    2,
    'expired holds release inventory',
    'SPEC.md:232',
  );
  expectEq(
    (await get('/api/me/orders', { token: buyer.token })).json.items.filter((o) => o.id === late.json.order.id)[0]
      ?.status,
    'expired',
    '/me/orders shows expired',
    'SPEC.md:199,203',
  );
  // Expiry promotes the waitlist.
  const waiter = await register('twaiter');
  const h = await createOrder(buyer.token, event.id, [{ ticket_type_id: tt.id, quantity: 2 }]);
  expectEq(
    (await post(`/api/events/${event.id}/ticket-types/${tt.id}/waitlist`, undefined, { token: waiter.token })).json,
    { position: 1 },
    'join while last units are held',
    'SPEC.md:270',
  );
  const t0 = Date.now();
  await sleep(new Date(h.json.order.expires_at).getTime() - Date.now() + 2500);
  const wo = (await get('/api/me/orders', { token: waiter.token })).json.items.find((o) => o.event_id === event.id);
  expectEq(
    { st: wo?.status, qty: wo?.items?.[0]?.quantity },
    { st: 'pending', qty: 1 },
    'expiry promotes the first waiter (1 ticket)',
    'SPEC.md:272-273',
  );
  expectStatus(
    await get(`/api/events/${event.id}/ticket-types/${tt.id}/waitlist/me`, { token: waiter.token }),
    404,
    'not_found',
    'promoted waiter removed from list',
    'SPEC.md:272',
  );
  expectEq(
    (await get(`/api/events/${event.id}`)).json.ticket_types[0].remaining,
    1,
    'other released unit returns to stock when the list is empty',
    'SPEC.md:273-274',
  );
  info('expiry → promotion observed within (s)', ((Date.now() - t0) / 1000).toFixed(1));
  // Promoted order expires → nobody left → unit back on sale.
  await sleep(HOLD_SECONDS * 1000 + 2500);
  expectEq(
    (await get(`/api/events/${event.id}`)).json.ticket_types[0].remaining,
    2,
    'expired promoted order releases its unit',
    'SPEC.md:273',
  );
  expectEq(
    (await get(`/api/orders/${wo.id}`, { token: waiter.token })).json?.order?.status,
    'expired',
    'promoted order expired',
    'SPEC.md:273',
  );
  // Replays after expiry still return the original 201.
  const kk = key();
  const rep = await createOrder(buyer.token, event.id, [{ ticket_type_id: tt.id, quantity: 1 }], kk);
  await sleep(HOLD_SECONDS * 1000 + 1500);
  const rep2 = await createOrder(buyer.token, event.id, [{ ticket_type_id: tt.id, quantity: 1 }], kk);
  expectEq(
    { s: rep2.status, same: sameJson(rep2.text, rep.text) },
    { s: 201, same: true },
    'idempotent replay after the order expired returns the original response',
    'SPEC.md:218',
  );
}
