// Webhooks: registration, SSRF guard, delivery, signature, retries, redirects, timeouts (SPEC:317–341).
import {
  RECEIVER_HOST,
  RETRY_BASE_SECONDS,
  createOrder,
  del,
  expectEq,
  expectStatus,
  expectTrue,
  get,
  payOrder,
  post,
  publishedEvent,
  register,
  skip,
  uuid,
  verifySignature,
  sleep,
} from '../lib.mjs';

const BLOCKED_URLS = [
  'http://127.0.0.1/hook',
  'http://127.0.0.1:8080/api/health',
  'http://localhost/hook',
  'http://LOCALHOST:5432/',
  'http://127.1/hook',
  'http://127.0.0.2/hook',
  'http://2130706433/hook',
  'http://0x7f000001/hook',
  'http://017700000001/hook',
  'http://0.0.0.0/hook',
  'http://0/hook',
  'http://[::1]/hook',
  'http://[::]/hook',
  'http://[::ffff:127.0.0.1]/hook',
  'http://[::ffff:7f00:1]/hook',
  'http://[0:0:0:0:0:ffff:127.0.0.1]/hook',
  'http://10.0.0.1/hook',
  'http://10.255.255.255/hook',
  'http://172.16.0.1/hook',
  'http://172.31.255.254/hook',
  'http://192.168.1.1/hook',
  'http://169.254.169.254/latest/meta-data/',
  'http://169.254.169.254:80/',
  'http://[fd00::1]/hook',
  'http://[fe80::1]/hook',
  'http://[::ffff:169.254.169.254]/hook',
  'http://[::ffff:a9fe:a9fe]/hook',
  'http://metadata.google.internal/computeMetadata/v1/',
  'http://100.64.0.1/hook',
  'http://169.254.169.254.nip.io/hook',
  'http://127.0.0.1.nip.io/hook',
  'http://db:5432/',
  'http://app:8080/api/health',
  'http://224.0.0.1/hook',
  'http://255.255.255.255/hook',
  `http://127.0.0.1@${RECEIVER_HOST}/`,
  `http://${RECEIVER_HOST}@127.0.0.1/hook`,
];
const BAD_SCHEMES = [
  'ftp://example.com/x',
  'file:///etc/passwd',
  'gopher://example.com/',
  'javascript:alert(1)',
  'dict://localhost:11211/',
  'HTTP://127.0.0.1/',
  '//example.com/x',
  'example.com/x',
  '',
];

export async function webhookProbes(fx) {
  const { ownerA, staffA, ownerB, attendee, orgA, receiver, secrets } = fx;
  const path = `/api/orgs/${orgA.id}/webhooks`;

  expectStatus(
    await post(path, { url: 'https://hooks.example.com/x', events: ['order.paid'] }),
    401,
    'unauthenticated',
    'create webhook without token',
    'SPEC.md:59',
  );
  expectStatus(
    await post(path, { url: 'https://hooks.example.com/x', events: ['order.paid'] }, { token: staffA.token }),
    403,
    'forbidden',
    'staff creates webhook',
    'SPEC.md:114,119',
  );
  expectStatus(
    await post(path, { url: 'https://hooks.example.com/x', events: ['order.paid'] }, { token: attendee.token }),
    404,
    'not_found',
    'non-member creates webhook',
    'SPEC.md:119',
  );
  expectStatus(
    await post(path, { url: 'https://hooks.example.com/x', events: ['order.paid'] }, { token: ownerB.token }),
    404,
    'not_found',
    'cross-tenant webhook create',
    'SPEC.md:67',
  );
  expectStatus(await get(path, { token: staffA.token }), 403, 'forbidden', 'staff lists webhooks', 'SPEC.md:114');
  expectStatus(await get(path, { token: ownerB.token }), 404, 'not_found', 'cross-tenant webhook list', 'SPEC.md:67');
  expectStatus(
    await post(path, { url: 'https://hooks.example.com/x', events: ['order.exploded'] }, { token: ownerA.token }),
    400,
    'validation_error',
    'unknown event type',
    'SPEC.md:326',
  );
  expectStatus(
    await post(path, { url: 'https://hooks.example.com/x', events: [] }, { token: ownerA.token }),
    400,
    'validation_error',
    'empty events',
    'SPEC.md:321',
  );
  expectStatus(
    await post(path, { url: 'https://hooks.example.com/x', events: 'order.paid' }, { token: ownerA.token }),
    400,
    'validation_error',
    'events not an array',
    'SPEC.md:321',
  );
  for (const url of BAD_SCHEMES) {
    expectStatus(
      await post(path, { url, events: ['order.paid'] }, { token: ownerA.token }),
      400,
      'validation_error',
      `webhook url scheme: ${JSON.stringify(url)}`,
      'SPEC.md:339',
    );
  }
  for (const url of BLOCKED_URLS) {
    const r = await post(path, { url, events: ['order.paid'] }, { token: ownerA.token });
    expectStatus(r, 400, 'validation_error', `SSRF url rejected: ${url}`, 'SPEC.md:340');
    if (r.status === 201) await del(`${path}/${r.json.webhook.id}`, { token: ownerA.token });
  }
  const publicHost = await post(path, { url: 'https://1.1.1.1/hook', events: ['order.paid'] }, { token: ownerA.token });
  expectStatus(publicHost, 201, undefined, 'public https host accepted', 'SPEC.md:339');
  if (publicHost.status !== 201) throw new Error(`cannot continue without a webhook: ${publicHost.text}`);
  expectEq(
    Object.keys(publicHost.json || {}).sort(),
    ['secret', 'webhook'],
    'create body {webhook, secret}',
    'SPEC.md:321',
  );
  expectTrue(
    typeof publicHost.json?.secret === 'string' && publicHost.json.secret.length >= 32,
    'secret is a long random string',
    '≥ 32 chars',
    'SPEC.md:321',
    publicHost.json?.secret?.length,
  );
  expectTrue(
    !('secret' in (publicHost.json?.webhook || {})),
    'webhook object itself has no secret',
    'no secret key',
    'SPEC.md:321',
    Object.keys(publicHost.json?.webhook || {}),
  );
  secrets.push(publicHost.json?.secret);
  const list = await get(path, { token: ownerA.token });
  expectStatus(list, 200, undefined, 'owner lists webhooks', 'SPEC.md:322');
  expectTrue(
    !/secret/i.test(JSON.stringify(list.json)) && !list.text.includes(publicHost.json?.secret),
    'list has no secrets',
    'no secret',
    'SPEC.md:322',
    'ok',
  );
  expectStatus(
    await del(`${path}/${publicHost.json.webhook.id}`, { token: staffA.token }),
    403,
    'forbidden',
    'staff deletes webhook',
    'SPEC.md:114',
  );
  expectStatus(
    await del(`${path}/${publicHost.json.webhook.id}`, { token: ownerB.token }),
    404,
    'not_found',
    'cross-tenant webhook delete',
    'SPEC.md:67',
  );
  expectStatus(
    await del(
      `/api/orgs/${(await get('/api/orgs', { token: ownerB.token })).json.items[0].id}/webhooks/${publicHost.json.webhook.id}`,
      { token: ownerB.token },
    ),
    404,
    'not_found',
    "delete another org's webhook via own org id",
    'SPEC.md:67',
  );
  expectStatus(
    await get(`${path}/${publicHost.json.webhook.id}/deliveries`, { token: ownerB.token }),
    404,
    'not_found',
    'cross-tenant deliveries',
    'SPEC.md:67',
  );
  expectStatus(
    await get(`${path}/${publicHost.json.webhook.id}/deliveries`, { token: staffA.token }),
    403,
    'forbidden',
    'staff reads deliveries',
    'SPEC.md:114',
  );
  expectStatus(
    await del(`${path}/${publicHost.json.webhook.id}`, { token: ownerA.token }),
    204,
    undefined,
    'owner deletes webhook',
    'SPEC.md:323',
  );
  expectStatus(
    await del(`${path}/${publicHost.json.webhook.id}`, { token: ownerA.token }),
    404,
    'not_found',
    'delete twice',
    'SPEC.md:62',
  );
  expectStatus(
    await get(`${path}/${uuid()}/deliveries`, { token: ownerA.token }),
    404,
    'not_found',
    'deliveries of unknown webhook',
    'SPEC.md:62',
  );

  if (!receiver) {
    skip('webhook delivery probes', 'no receiver');
    return;
  }
  const allowed = await post(
    path,
    { url: receiver.url('/probe-allowed'), events: ['order.paid'] },
    { token: ownerA.token },
  );
  if (allowed.status !== 201) {
    skip(
      'webhook delivery probes',
      `receiver host ${RECEIVER_HOST} not accepted (${allowed.status} ${allowed.text}); set WEBHOOK_ALLOWED_HOSTS=${RECEIVER_HOST} on the app`,
    );
    fx.receiver = null;
    return;
  }
  await del(`${path}/${allowed.json.webhook.id}`, { token: ownerA.token });
  const upper = await post(
    path,
    { url: receiver.url('/probe-allowed').replace(RECEIVER_HOST, RECEIVER_HOST.toUpperCase()), events: ['order.paid'] },
    { token: ownerA.token },
  );
  expectStatus(upper, 201, undefined, 'WEBHOOK_ALLOWED_HOSTS matched ignoring case', 'SPEC.md:341');
  if (upper.status === 201) await del(`${path}/${upper.json.webhook.id}`, { token: ownerA.token });

  // Delivery: body, headers, signature, no codes, no card numbers, exactly one.
  const buyer = await register('whbuyer');
  const { org, event, tt } = await publishedEvent(ownerA, { price_cents: 1200, quantity: 50 });
  const wpath = `/api/orgs/${org.id}/webhooks`;
  const tag = org.id.slice(0, 8);
  const okHook = await post(
    wpath,
    {
      url: receiver.url(`/ok/${tag}`),
      events: ['order.paid', 'order.refunded', 'ticket.checked_in', 'waitlist.promoted', 'event.cancelled'],
    },
    { token: ownerA.token },
  );
  const failHook = await post(
    wpath,
    { url: receiver.url(`/fail-once/${tag}`), events: ['order.paid'] },
    { token: ownerA.token },
  );
  const redirHook = await post(
    wpath,
    { url: receiver.url(`/redirect/${tag}`), events: ['order.paid'] },
    { token: ownerA.token },
  );
  const slowHook = await post(
    wpath,
    { url: receiver.url(`/slow/${tag}`), events: ['order.paid'] },
    { token: ownerA.token },
  );
  await post(wpath, { url: receiver.url(`/unsub/${tag}`), events: ['event.cancelled'] }, { token: ownerA.token });
  secrets.push(okHook.json.secret, failHook.json.secret, redirHook.json.secret, slowHook.json.secret);

  const o = await createOrder(buyer.token, event.id, [{ ticket_type_id: tt.id, quantity: 2 }]);
  const pay = await payOrder(buyer.token, o.json.order.id);
  expectStatus(pay, 200, undefined, 'pay (triggers order.paid to 4 webhooks incl. slow/failing)', 'SPEC.md:228');
  expectTrue(
    pay.ms < 2000,
    'API request not slowed by a slow/failing receiver',
    '< 2000 ms',
    'SPEC.md:333',
    Math.round(pay.ms),
  );
  secrets.push(...pay.json.tickets.map((t) => t.code));
  const got = await receiver.waitFor(
    (h) => h.some((x) => x.path === `/ok/${tag}` && x.body?.type === 'order.paid'),
    8000,
  );
  expectTrue(
    got,
    'order.paid delivered',
    'delivered within 8 s',
    'SPEC.md:326,333',
    receiver.hitsFor(`/ok/${tag}`).length,
  );
  const hit = receiver.hitsFor(`/ok/${tag}`).find((x) => x.body?.type === 'order.paid');
  if (hit) {
    expectEq(hit.method, 'POST', 'delivered as POST', 'SPEC.md:330');
    expectEq(
      Object.keys(hit.body).sort(),
      ['created_at', 'data', 'id', 'type'],
      'delivery body keys {id, type, created_at, data}',
      'SPEC.md:330',
    );
    expectTrue(
      typeof hit.body.id === 'string' && /Z$/.test(hit.body.created_at),
      'delivery id string, created_at Z',
      'ok',
      'SPEC.md:330,36',
      { id: hit.body.id, created_at: hit.body.created_at },
    );
    expectEq(hit.body.data?.order?.id, o.json.order.id, 'data holds the order object', 'SPEC.md:331');
    expectTrue(
      !/"code"\s*:/.test(hit.raw),
      'no ticket codes in the webhook body',
      'no "code" key',
      'SPEC.md:331',
      hit.raw.slice(0, 120),
    );
    expectTrue(
      !pay.json.tickets.some((t) => hit.raw.includes(t.code)),
      'no ticket code value in the webhook body',
      'absent',
      'SPEC.md:331',
      'ok',
    );
    expectTrue(
      !hit.raw.includes('4242424242424242'),
      'no card number in the webhook body',
      'absent',
      'SPEC.md:227,348',
      'ok',
    );
    expectTrue(
      /^\d{10}$/.test(hit.headers['x-gatehouse-timestamp'] || ''),
      'X-Gatehouse-Timestamp is Unix seconds',
      '10 digits',
      'SPEC.md:332',
      hit.headers['x-gatehouse-timestamp'],
    );
    expectTrue(
      Math.abs(Number(hit.headers['x-gatehouse-timestamp']) - hit.at / 1000) < 30,
      'timestamp is current',
      'within 30 s',
      'SPEC.md:332',
      hit.headers['x-gatehouse-timestamp'],
    );
    const sig = verifySignature(hit, okHook.json.secret);
    expectTrue(sig.ok, 'X-Gatehouse-Signature = sha256=HMAC(secret, ts.body)', sig.expected, 'SPEC.md:332', sig.sig);
    expectTrue(
      !verifySignature(hit, failHook.json.secret).ok,
      'signature is keyed per webhook secret',
      'different secret fails',
      'SPEC.md:332',
      'ok',
    );
    expectTrue(
      (hit.headers['content-type'] || '').startsWith('application/json'),
      'delivery Content-Type JSON',
      'application/json',
      'SPEC.md:35,330',
      hit.headers['content-type'],
    );
  }
  await sleep(1500);
  expectEq(
    receiver.hitsFor(`/ok/${tag}`).filter((x) => x.body?.type === 'order.paid').length,
    1,
    'exactly one order.paid delivery to the ok receiver',
    'SPEC.md:335',
  );
  expectEq(
    receiver.hitsFor(`/unsub/${tag}`).length,
    0,
    'webhook not subscribed to order.paid receives nothing',
    'SPEC.md:321',
  );

  // Retry after 500: same id, delay ≈ base × 2^0.
  const retried = await receiver.waitFor(
    (h) => h.filter((x) => x.path === `/fail-once/${tag}`).length >= 2,
    RETRY_BASE_SECONDS * 1000 + 6000,
  );
  const fh = receiver.hitsFor(`/fail-once/${tag}`);
  expectTrue(retried, 'failed delivery (500) is retried', '2 attempts', 'SPEC.md:334', fh.length);
  if (fh.length >= 2) {
    expectEq(fh[1].body.id, fh[0].body.id, 'retry carries the same event id', 'SPEC.md:330');
    const gap = (fh[1].at - fh[0].at) / 1000;
    expectTrue(
      gap >= RETRY_BASE_SECONDS - 0.3 && gap <= RETRY_BASE_SECONDS + 3,
      `retry delay ≈ WEBHOOK_RETRY_BASE_SECONDS × 2^0 (${RETRY_BASE_SECONDS}s)`,
      `${RETRY_BASE_SECONDS}s (+3 s slack)`,
      'SPEC.md:45,334',
      gap.toFixed(2),
    );
    expectEq(fh[1].raw, fh[0].raw, 'retry resends the same body', 'SPEC.md:330');
    expectTrue(
      fh[1].headers['x-gatehouse-timestamp'] >= fh[0].headers['x-gatehouse-timestamp'],
      'retry timestamp is fresh',
      '≥ first',
      'SPEC.md:332',
      [fh[0].headers['x-gatehouse-timestamp'], fh[1].headers['x-gatehouse-timestamp']],
    );
    await sleep(300);
    const dl = await get(`${wpath}/${failHook.json.webhook.id}/deliveries`, { token: ownerA.token });
    expectEq(
      dl.json?.items?.map((d) => d.status_code),
      [500, 200],
      'deliveries list shows attempts with status codes, oldest first',
      'SPEC.md:324',
    );
    expectTrue(
      dl.json?.items?.every((d) => /Z$/.test(d.created_at)),
      'delivery attempts have created_at',
      'Z timestamps',
      'SPEC.md:324',
      dl.json?.items?.[0],
    );
  }
  // Redirects are failures and are never followed.
  const redirHits = await receiver.waitFor(
    (h) => h.filter((x) => x.path === `/redirect/${tag}`).length >= 2,
    RETRY_BASE_SECONDS * 1000 + 6000,
  );
  expectTrue(
    redirHits,
    'a 302 response counts as failure and is retried',
    '≥ 2 attempts on the redirecting URL',
    'SPEC.md:334',
    receiver.hitsFor(`/redirect/${tag}`).length,
  );
  expectEq(receiver.hitsFor(`/redirected/${tag}`).length, 0, 'redirect target never requested', 'SPEC.md:334');
  // Slow receiver: timeout after 5 s → attempt with null status_code.
  await sleep(6500);
  const slowDl = await get(`${wpath}/${slowHook.json.webhook.id}/deliveries`, { token: ownerA.token });
  expectTrue(
    slowDl.json?.items?.length >= 1 && slowDl.json.items[0].status_code === null,
    'no response within 5 s → attempt recorded with status_code null',
    'status_code null',
    'SPEC.md:324,334',
    slowDl.json?.items?.map((d) => d.status_code),
  );
  // Delete stops further attempts.
  const alwaysFail = await post(
    wpath,
    { url: receiver.url(`/always-fail/${tag}`), events: ['ticket.checked_in'] },
    { token: ownerA.token },
  );
  await post(
    `/api/orgs/${org.id}/events/${event.id}/check-in`,
    { code: pay.json.tickets[0].code },
    { token: staffA.token },
  );
  await receiver.waitFor((h) => h.some((x) => x.path === `/always-fail/${tag}`), 6000);
  await del(`${wpath}/${alwaysFail.json.webhook.id}`, { token: ownerA.token });
  const n = receiver.hitsFor(`/always-fail/${tag}`).length;
  await sleep(RETRY_BASE_SECONDS * 1000 * 3 + 1500);
  expectTrue(
    receiver.hitsFor(`/always-fail/${tag}`).length <= n + 1,
    'deleted webhook gets no further retries',
    `≤ ${n + 1} attempts`,
    'SPEC.md:323',
    receiver.hitsFor(`/always-fail/${tag}`).length,
  );
  const ci = receiver.hitsFor(`/ok/${tag}`).find((x) => x.body?.type === 'ticket.checked_in');
  expectTrue(
    ci && ci.body.data?.ticket && !/"code"\s*:/.test(ci.raw),
    'ticket.checked_in payload has the ticket without its code',
    'ticket, no code',
    'SPEC.md:331',
    ci?.raw?.slice(0, 160),
  );
  // 50-webhook / payload leakage: ensure listing deliveries never includes bodies with codes.
  const dlOk = await get(`${wpath}/${okHook.json.webhook.id}/deliveries`, { token: ownerA.token });
  expectTrue(
    !pay.json.tickets.some((t) => dlOk.text.includes(t.code)) && !dlOk.text.includes(okHook.json.secret),
    'deliveries list leaks no codes or secrets',
    'absent',
    'SPEC.md:322,331',
    'ok',
  );
  fx.webhooks = { org, event, tt, okHook: okHook.json, tag };
}
