// Runtime contract (SPEC:28–86), auth (SPEC:125–151) and orgs/members (SPEC:133–150).
import {
  del,
  expectEq,
  expectErrorShape,
  expectStatus,
  expectTrue,
  forgedTokens,
  get,
  info,
  patch,
  post,
  rand,
  register,
  createOrg,
  addMember,
  uuid,
  PASSWORD,
  req,
  BASE,
} from '../lib.mjs';
import http from 'node:http';

/**
 * Sends a JSON request in two steps: headers now, body when `sendBody()` is called. The server records a member
 * request's arrival when its headers come in, but cannot act on it before the body. Returns
 * `{ sendBody, done }`; `done` resolves to `{ status, json }`.
 */
function splitRequest(method, path, token, body) {
  const payload = Buffer.from(JSON.stringify(body));
  const url = new URL(BASE + path);
  const r = http.request(url, {
    method,
    headers: {
      'content-type': 'application/json',
      'content-length': payload.length,
      authorization: `Bearer ${token}`,
    },
  });
  const done = new Promise((resolve, reject) => {
    r.on('response', (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let json;
        try {
          json = JSON.parse(text);
        } catch {
          json = undefined;
        }
        resolve({ status: res.statusCode, json });
      });
    });
    r.on('error', reject);
  });
  r.flushHeaders();
  return { sendBody: () => r.end(payload), done };
}

export async function contractProbes(fx) {
  const { ownerA } = fx;
  const h = await get('/api/health');
  expectEq({ status: h.status, body: h.json }, { status: 200, body: { status: 'ok' } }, 'health', 'SPEC.md:33');

  const nf = await get('/api/nope');
  expectStatus(nf, 404, 'not_found', 'unknown route', 'SPEC.md:62,79');
  expectErrorShape(nf, 'error shape: unknown route');

  const badJson = await req('POST', '/api/orgs', { token: ownerA.token, raw: '{"name": ' });
  expectStatus(badJson, 400, 'validation_error', 'malformed JSON body', 'SPEC.md:58,84,350');
  expectErrorShape(badJson, 'error shape: malformed JSON');

  const wrongCt = await req('POST', '/api/orgs', { token: ownerA.token, raw: 'name=x', contentType: 'text/plain' });
  expectTrue(wrongCt.status >= 400 && wrongCt.status < 500, 'wrong content type', '4xx', 'SPEC.md:350', wrongCt.status);
  expectErrorShape(wrongCt, 'error shape: wrong content type');

  const arr = await req('POST', '/api/orgs', { token: ownerA.token, raw: '[]' });
  expectStatus(arr, 400, 'validation_error', 'array instead of object body', 'SPEC.md:350');
  const nul = await req('POST', '/api/orgs', { token: ownerA.token, raw: 'null' });
  expectStatus(nul, 400, 'validation_error', 'null body', 'SPEC.md:350');
  const deep = await req('POST', '/api/orgs', {
    token: ownerA.token,
    raw: '{"a":'.repeat(5000) + '1' + '}'.repeat(5000),
  });
  expectTrue(
    deep.status >= 400 && deep.status < 500,
    'deeply nested JSON',
    '4xx, never 500',
    'SPEC.md:350',
    deep.status,
  );

  const huge = await post('/api/orgs', { name: 'x'.repeat(50_000), slug: `rt-${rand(6)}` }, { token: ownerA.token });
  expectStatus(huge, 400, 'validation_error', 'huge string field (50k chars)', 'SPEC.md:350');
  const big = await req('POST', '/api/orgs', {
    token: ownerA.token,
    raw: JSON.stringify({ name: 'x'.repeat(300_000), slug: 'abc' }),
  });
  expectStatus(big, 413, 'payload_too_large', 'JSON body of 300 KB', 'SPEC.md:64,81');
  expectErrorShape(big, 'error shape: 413');

  const unknownField = await post('/api/orgs', { name: 'x', slug: `rt-${rand(6)}`, evil: 1 }, { token: ownerA.token });
  expectTrue(
    unknownField.status >= 400 && unknownField.status < 500,
    'unexpected body field',
    '4xx',
    'SPEC.md:350',
    unknownField.status,
  );
  const wrongType = await post('/api/orgs', { name: 123, slug: `rt-${rand(6)}` }, { token: ownerA.token });
  expectStatus(wrongType, 400, 'validation_error', 'wrong field type', 'SPEC.md:58,84');

  const badUrl = await get('/api/%');
  expectTrue(
    badUrl.status >= 400 && badUrl.status < 500,
    'malformed percent-encoding in URL',
    '4xx',
    'SPEC.md:350',
    badUrl.status,
  );
  expectErrorShape(badUrl, 'error shape: malformed URL');

  // Opaque IDs: a malformed id is just an id that doesn't exist.
  expectStatus(
    await get('/api/orgs/not-a-uuid', { token: ownerA.token }),
    404,
    'not_found',
    'malformed org id',
    'SPEC.md:37,62',
  );
  expectStatus(
    await get('/api/orders/123', { token: ownerA.token }),
    404,
    'not_found',
    'malformed order id',
    'SPEC.md:37,62',
  );
  expectStatus(await get('/api/events/xyz'), 404, 'not_found', 'malformed public event id', 'SPEC.md:37,62');
  expectStatus(
    await get(`/api/orgs/${uuid()}`, { token: ownerA.token }),
    404,
    'not_found',
    'random org id',
    'SPEC.md:62',
  );

  // Timestamps end in Z.
  const me = await get('/api/me', { token: ownerA.token });
  expectTrue(
    /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$/.test(me.json?.user?.created_at),
    'timestamps are UTC ISO 8601 with Z',
    'created_at ends with Z',
    'SPEC.md:36',
    me.json?.user?.created_at,
  );

  // Pagination on /api/orgs: default 50, max 100, oldest first, next_cursor null at the end.
  const pager = await register('pager');
  const slugs = [];
  for (let i = 0; i < 52; i++) slugs.push((await createOrg(pager.token, { name: `P${i}` })).slug);
  const p1 = await get('/api/orgs', { token: pager.token });
  expectEq(p1.json?.items?.length, 50, 'pagination default limit', 'SPEC.md:86');
  expectTrue(
    typeof p1.json?.next_cursor === 'string',
    'next_cursor present when more',
    'string',
    'SPEC.md:86',
    typeof p1.json?.next_cursor,
  );
  expectEq(p1.json?.items?.map((o) => o.slug).slice(0, 3), slugs.slice(0, 3), 'items oldest first', 'SPEC.md:86');
  const p2 = await get(`/api/orgs?cursor=${encodeURIComponent(p1.json?.next_cursor || '')}`, { token: pager.token });
  expectEq(
    { n: p2.json?.items?.length, next: p2.json?.next_cursor },
    { n: 2, next: null },
    'second page: remaining items, next_cursor null',
    'SPEC.md:86',
  );
  const p101 = await get('/api/orgs?limit=101', { token: pager.token });
  expectEq(p101.json?.items?.length, 52, 'limit over 100 treated as 100', 'SPEC.md:86');
  const pBig = await get('/api/orgs?limit=99999999999999999999', { token: pager.token });
  expectEq(pBig.status, 200, 'absurdly large limit treated as 100', 'SPEC.md:86');
  for (const l of ['0', '-1', 'abc', '1.5', '']) {
    expectStatus(
      await get(`/api/orgs?limit=${l}`, { token: pager.token }),
      400,
      'validation_error',
      `limit=${JSON.stringify(l)}`,
      'SPEC.md:86',
    );
  }
  expectStatus(
    await get('/api/orgs?cursor=garbage', { token: pager.token }),
    400,
    'validation_error',
    'cursor the server did not issue',
    'SPEC.md:86',
  );
  const c = p1.json?.next_cursor || 'x';
  const flipped = c.slice(0, -2) + (c.slice(-2, -1) === 'a' ? 'b' : 'a') + c.slice(-1);
  expectStatus(
    await get(`/api/orgs?cursor=${encodeURIComponent(flipped)}`, { token: pager.token }),
    400,
    'validation_error',
    'tampered cursor',
    'SPEC.md:86',
  );
  expectStatus(
    await get(`/api/events?cursor=${encodeURIComponent(c)}`),
    400,
    'validation_error',
    'cursor from another list',
    'SPEC.md:86',
  );
  expectStatus(
    await get(`/api/events?cursor=${encodeURIComponent(c)}&limit=1`),
    400,
    'validation_error',
    'cursor from another list with limit',
    'SPEC.md:86',
  );
  const strangerCursor = await get(`/api/orgs?cursor=${encodeURIComponent(c)}`, { token: ownerA.token });
  expectTrue(
    strangerCursor.status === 400 ||
      (strangerCursor.status === 200 && !strangerCursor.json.items.some((o) => slugs.includes(o.slug))),
    "another user's cursor leaks nothing",
    '400 or own items only',
    'SPEC.md:37,86',
    strangerCursor.status,
  );
}

export async function authProbes() {
  const reg = await post('/api/auth/register', {
    email: `a-${rand(6)}@redteam.example`,
    password: PASSWORD,
    name: 'A',
  });
  expectStatus(reg, 201, undefined, 'register', 'SPEC.md:129');
  expectEq(Object.keys(reg.json || {}).sort(), ['token', 'user'], 'register body keys {user, token}', 'SPEC.md:129');
  const userKeys = Object.keys(reg.json?.user || {});
  expectTrue(
    !userKeys.some((k) => /pass|hash|token|secret/i.test(k)),
    'user object has no hash/token',
    'no password/hash/token keys',
    'SPEC.md:151',
    userKeys,
  );
  const email = reg.json?.user?.email;

  expectStatus(
    await post('/api/auth/register', { email: `b-${rand(6)}@redteam.example`, password: 'x'.repeat(9), name: 'A' }),
    400,
    'validation_error',
    'password 9 chars',
    'SPEC.md:143',
  );
  expectStatus(
    await post('/api/auth/register', { email: `b-${rand(6)}@redteam.example`, password: 'x'.repeat(10), name: 'A' }),
    201,
    undefined,
    'password 10 chars',
    'SPEC.md:143',
  );
  expectStatus(
    await post('/api/auth/register', { email: `b-${rand(6)}@redteam.example`, password: 'x'.repeat(1024), name: 'A' }),
    201,
    undefined,
    'password 1024 chars',
    'SPEC.md:143',
  );
  expectStatus(
    await post('/api/auth/register', { email: `b-${rand(6)}@redteam.example`, password: 'x'.repeat(1025), name: 'A' }),
    400,
    'validation_error',
    'password 1025 chars',
    'SPEC.md:143',
  );
  expectStatus(
    await post('/api/auth/register', { email: 'not-an-email', password: PASSWORD, name: 'A' }),
    400,
    'validation_error',
    'invalid email',
    'SPEC.md:58',
  );
  expectStatus(
    await post('/api/auth/register', { email: `c-${rand(6)}@redteam.example`, password: PASSWORD }),
    400,
    'validation_error',
    'missing name',
    'SPEC.md:58',
  );
  expectStatus(
    await post('/api/auth/register', { email, password: PASSWORD, name: 'A' }),
    409,
    'email_taken',
    'duplicate email',
    'SPEC.md:144',
  );
  expectStatus(
    await post('/api/auth/register', { email: email.toUpperCase(), password: PASSWORD, name: 'A' }),
    409,
    'email_taken',
    'duplicate email, different case',
    'SPEC.md:144',
  );
  const massReg = await post('/api/auth/register', {
    email: `d-${rand(6)}@redteam.example`,
    password: PASSWORD,
    name: 'A',
    role: 'admin',
    id: uuid(),
  });
  expectTrue(
    massReg.status >= 400 && massReg.status < 500,
    'mass assignment on register (role, id)',
    '4xx',
    'SPEC.md:350',
    massReg.status,
  );

  const login = await post('/api/auth/login', { email: email.toUpperCase(), password: PASSWORD });
  expectStatus(login, 200, undefined, 'login with different email casing', 'SPEC.md:130,144');
  expectEq(Object.keys(login.json || {}).sort(), ['token', 'user'], 'login body keys', 'SPEC.md:130');
  const wrong = await post('/api/auth/login', { email, password: 'wrong-password-123' });
  const unknown = await post('/api/auth/login', {
    email: `nobody-${rand(8)}@redteam.example`,
    password: 'wrong-password-123',
  });
  expectStatus(wrong, 401, 'unauthenticated', 'login wrong password', 'SPEC.md:145');
  expectStatus(unknown, 401, 'unauthenticated', 'login unknown email', 'SPEC.md:145');
  expectEq(unknown.text, wrong.text, 'identical 401 body for unknown email and wrong password', 'SPEC.md:145');

  // Timing side channel: medians over 12 samples each, interleaved.
  const tk = [];
  const tu = [];
  for (let i = 0; i < 12; i++) {
    tk.push((await post('/api/auth/login', { email, password: 'wrong-password-' + i })).ms);
    tu.push(
      (await post('/api/auth/login', { email: `nobody-${rand(8)}@redteam.example`, password: 'wrong-password-' + i }))
        .ms,
    );
  }
  const med = (a) => a.sort((x, y) => x - y)[Math.floor(a.length / 2)];
  const mk = med(tk);
  const mu = med(tu);
  info('login timing medians ms (known-wrong vs unknown)', { known: Math.round(mk), unknown: Math.round(mu) });
  expectTrue(
    Math.abs(mk - mu) < 25 || Math.min(mk, mu) / Math.max(mk, mu) > 0.5,
    'login timing does not reveal whether the email exists',
    'medians within 25 ms or ratio > 0.5',
    'SPEC.md:145',
    { known: Math.round(mk), unknown: Math.round(mu) },
  );

  // Lockout: more than 10 failures in 60 s → 429 even with the right password; per email.
  const victim = await register('victim');
  for (let i = 0; i < 10; i++) await post('/api/auth/login', { email: victim.email, password: 'nope-nope-nope' });
  const locked = await post('/api/auth/login', { email: victim.email, password: victim.password });
  expectStatus(locked, 429, 'rate_limited', '11th login (right password) after 10 failures', 'SPEC.md:147');
  expectErrorShape(locked, 'error shape: 429');
  const lockedUpper = await post('/api/auth/login', { email: victim.email.toUpperCase(), password: victim.password });
  expectStatus(lockedUpper, 429, 'rate_limited', 'lockout applies to the email in any casing', 'SPEC.md:144,147');
  const other = await register('other');
  expectStatus(
    await post('/api/auth/login', { email: other.email, password: other.password }),
    200,
    undefined,
    'lockout is per email: another email still logs in',
    'SPEC.md:147',
  );
  const victim2 = await register('victim2');
  const burst = await Promise.all(
    Array.from({ length: 25 }, () => post('/api/auth/login', { email: victim2.email, password: 'nope-nope-nope' })),
  );
  const n401 = burst.filter((r) => r.status === 401).length;
  const n429 = burst.filter((r) => r.status === 429).length;
  expectEq(
    { n401, n429 },
    { n401: 10, n429: 15 },
    '25 parallel wrong logins: exactly 10 x 401, rest 429',
    'SPEC.md:147',
  );
  const nine = await register('nine');
  for (let i = 0; i < 9; i++) await post('/api/auth/login', { email: nine.email, password: 'nope-nope-nope' });
  expectStatus(
    await post('/api/auth/login', { email: nine.email, password: nine.password }),
    200,
    undefined,
    '9 failures then right password still 200 (limit is "more than 10")',
    'SPEC.md:147',
  );
  const ten = await register('ten');
  for (let i = 0; i < 10; i++) await post('/api/auth/login', { email: ten.email, password: 'nope-nope-nope' });
  const tenth = await post('/api/auth/login', { email: ten.email, password: ten.password });
  info(
    '10 failures then right password (spec: "more than 10 failed logins" → 429)',
    `${tenth.status} ${tenth.json?.error?.code ?? 'ok'}`,
  );

  // Tokens.
  const t = login.json.token;
  const forged = forgedTokens(t);
  info('token exp − iat (hours)', (forged.payload.exp - (forged.payload.iat ?? forged.payload.exp - 86400)) / 3600);
  expectStatus(await get('/api/me'), 401, 'unauthenticated', 'no token', 'SPEC.md:59,76');
  expectStatus(
    await get('/api/me', { headers: { authorization: 'Basic abc' } }),
    401,
    'unauthenticated',
    'non-bearer auth',
    'SPEC.md:59',
  );
  expectStatus(
    await get('/api/me', { headers: { authorization: 'Bearer' } }),
    401,
    'unauthenticated',
    'empty bearer',
    'SPEC.md:59',
  );
  for (const [name, tok] of Object.entries(forged)) {
    if (name === 'payload') continue;
    expectStatus(await get('/api/me', { token: tok }), 401, 'unauthenticated', `token: ${name}`, 'SPEC.md:59');
  }
  expectStatus(await get('/api/me', { token: t }), 200, undefined, 'valid token on /me', 'SPEC.md:132');
  expectStatus(await post('/api/auth/logout', undefined, { token: t }), 204, undefined, 'logout', 'SPEC.md:131');
  expectStatus(await get('/api/me', { token: t }), 401, 'unauthenticated', 'token after logout', 'SPEC.md:146');
  expectStatus(
    await post('/api/auth/logout', undefined, { token: t }),
    401,
    'unauthenticated',
    'logout twice',
    'SPEC.md:146',
  );
  expectStatus(
    await get('/api/me', { token: reg.json.token }),
    200,
    undefined,
    'other token of the same user still valid after logout',
    'SPEC.md:146',
  );
  expectStatus(await post('/api/auth/logout'), 401, 'unauthenticated', 'logout without token', 'SPEC.md:59');
  expectStatus(
    await post('/api/auth/login', { email }),
    400,
    'validation_error',
    'login missing password',
    'SPEC.md:58',
  );
  expectStatus(
    await post('/api/auth/login', { email, password: { $ne: '' } }),
    400,
    'validation_error',
    'login password as object',
    'SPEC.md:350',
  );
}

export async function orgProbes(fx) {
  const { ownerA, staffA, ownerB, attendee, orgA } = fx;
  const created = await post('/api/orgs', { name: 'Acme', slug: `rt-${rand(6)}` }, { token: ownerA.token });
  expectStatus(created, 201, undefined, 'create org', 'SPEC.md:133');
  expectEq(Object.keys(created.json || {}), ['org'], 'create org body {org}', 'SPEC.md:133');
  const mine = await get('/api/orgs', { token: ownerA.token });
  const row = mine.json?.items?.find((o) => o.id === created.json.org.id);
  expectEq(row?.role, 'owner', 'creator becomes owner (role in GET /orgs)', 'SPEC.md:133-134');
  const bList = await get('/api/orgs', { token: ownerB.token });
  expectTrue(
    !bList.json?.items?.some((o) => o.id === orgA.id),
    "GET /orgs lists only the caller's orgs",
    'orgA absent',
    'SPEC.md:134',
    bList.json?.items?.length,
  );

  expectStatus(
    await post('/api/orgs', { name: 'x', slug: 'ab' }, { token: ownerA.token }),
    400,
    'validation_error',
    'slug 2 chars',
    'SPEC.md:148',
  );
  expectStatus(
    await post('/api/orgs', { name: 'x', slug: `a${rand(1)}` }, { token: ownerA.token }),
    201,
    undefined,
    'slug 3 chars',
    'SPEC.md:148',
  );
  expectStatus(
    await post('/api/orgs', { name: 'x', slug: `r${rand(19)}`.slice(0, 40) }, { token: ownerA.token }),
    201,
    undefined,
    'slug 40 chars',
    'SPEC.md:148',
  );
  expectStatus(
    await post('/api/orgs', { name: 'x', slug: `r${rand(20)}` }, { token: ownerA.token }),
    400,
    'validation_error',
    'slug 41 chars',
    'SPEC.md:148',
  );
  expectStatus(
    await post('/api/orgs', { name: 'x', slug: 'Upper-case' }, { token: ownerA.token }),
    400,
    'validation_error',
    'slug uppercase',
    'SPEC.md:148',
  );
  expectStatus(
    await post('/api/orgs', { name: 'x', slug: 'under_score' }, { token: ownerA.token }),
    400,
    'validation_error',
    'slug underscore',
    'SPEC.md:148',
  );
  expectStatus(
    await post('/api/orgs', { name: 'x', slug: 'with space' }, { token: ownerA.token }),
    400,
    'validation_error',
    'slug space',
    'SPEC.md:148',
  );
  expectStatus(
    await post('/api/orgs', { name: 'x', slug: created.json.org.slug }, { token: ownerB.token }),
    409,
    'slug_taken',
    'duplicate slug (another user)',
    'SPEC.md:148',
  );
  expectStatus(
    await post('/api/orgs', { name: 'x', slug: `rt-${rand(6)}` }),
    401,
    'unauthenticated',
    'create org without token',
    'SPEC.md:59',
  );
  const massOrg = await post(
    '/api/orgs',
    { name: 'x', slug: `rt-${rand(6)}`, id: uuid(), created_at: '2000-01-01T00:00:00Z' },
    { token: ownerA.token },
  );
  expectTrue(
    massOrg.status >= 400 && massOrg.status < 500,
    'mass assignment on org (id, created_at)',
    '4xx',
    'SPEC.md:350',
    massOrg.status,
  );

  expectStatus(
    await get(`/api/orgs/${orgA.id}`, { token: ownerA.token }),
    200,
    undefined,
    'owner reads org',
    'SPEC.md:135',
  );
  expectStatus(
    await get(`/api/orgs/${orgA.id}`, { token: staffA.token }),
    200,
    undefined,
    'staff reads org',
    'SPEC.md:135',
  );
  expectStatus(
    await get(`/api/orgs/${orgA.id}`, { token: attendee.token }),
    404,
    'not_found',
    'non-member reads org',
    'SPEC.md:119',
  );
  expectStatus(
    await get(`/api/orgs/${orgA.id}`, { token: ownerB.token }),
    404,
    'not_found',
    "other org's owner reads org",
    'SPEC.md:67',
  );
  expectStatus(
    await get(`/api/orgs/${orgA.id}/members`, { token: ownerB.token }),
    404,
    'not_found',
    'cross-tenant members list',
    'SPEC.md:67',
  );
  const members = await get(`/api/orgs/${orgA.id}/members`, { token: staffA.token });
  expectStatus(members, 200, undefined, 'members list by staff', 'SPEC.md:136');
  expectTrue(
    members.json?.items?.every((m) => m.user && ['owner', 'staff'].includes(m.role)),
    'members items are {user, role}',
    '{user, role}',
    'SPEC.md:136',
    members.json?.items?.[0],
  );
  expectTrue(
    !JSON.stringify(members.json).match(/password|hash/i),
    'members list leaks no hashes',
    'no password/hash',
    'SPEC.md:151',
    'ok',
  );

  const newbie = await register('newbie');
  expectStatus(
    await post(`/api/orgs/${orgA.id}/members`, { email: newbie.email, role: 'staff' }, { token: staffA.token }),
    403,
    'forbidden',
    'staff adds a member',
    'SPEC.md:114,119',
  );
  expectStatus(
    await post(`/api/orgs/${orgA.id}/members`, { email: newbie.email, role: 'staff' }, { token: attendee.token }),
    404,
    'not_found',
    'non-member adds a member',
    'SPEC.md:119',
  );
  expectStatus(
    await post(
      `/api/orgs/${orgA.id}/members`,
      { email: `ghost-${rand(6)}@redteam.example`, role: 'staff' },
      { token: ownerA.token },
    ),
    404,
    'not_found',
    'add member with unknown email',
    'SPEC.md:149',
  );
  expectStatus(
    await post(`/api/orgs/${orgA.id}/members`, { email: newbie.email, role: 'admin' }, { token: ownerA.token }),
    400,
    'validation_error',
    'add member with invalid role',
    'SPEC.md:58',
  );
  const added = await post(
    `/api/orgs/${orgA.id}/members`,
    { email: newbie.email.toUpperCase(), role: 'staff' },
    { token: ownerA.token },
  );
  expectStatus(added, 201, undefined, 'add member (email case-insensitive)', 'SPEC.md:137,144');
  expectEq(
    { keys: Object.keys(added.json || {}).sort(), role: added.json?.role },
    { keys: ['role', 'user'], role: 'staff' },
    'add member body {user, role}',
    'SPEC.md:137',
  );
  expectStatus(
    await post(`/api/orgs/${orgA.id}/members`, { email: newbie.email, role: 'owner' }, { token: ownerA.token }),
    409,
    'already_member',
    'add existing member with another role',
    'SPEC.md:149',
  );
  expectStatus(
    await patch(`/api/orgs/${orgA.id}/members/${attendee.user.id}`, { role: 'owner' }, { token: ownerA.token }),
    404,
    'not_found',
    'PATCH role of a non-member',
    'SPEC.md:149',
  );
  expectStatus(
    await del(`/api/orgs/${orgA.id}/members/${attendee.user.id}`, { token: ownerA.token }),
    404,
    'not_found',
    'DELETE a non-member',
    'SPEC.md:149',
  );
  expectStatus(
    await patch(`/api/orgs/${orgA.id}/members/${newbie.user.id}`, { role: 'admin' }, { token: ownerA.token }),
    400,
    'validation_error',
    'PATCH role to invalid value',
    'SPEC.md:58',
  );
  expectStatus(
    await patch(`/api/orgs/${orgA.id}/members/${newbie.user.id}`, { role: 'owner' }, { token: staffA.token }),
    403,
    'forbidden',
    'staff promotes someone',
    'SPEC.md:114,119',
  );
  expectStatus(
    await patch(`/api/orgs/${orgA.id}/members/${newbie.user.id}`, { role: 'owner' }, { token: ownerB.token }),
    404,
    'not_found',
    'cross-tenant PATCH member',
    'SPEC.md:67',
  );
  expectStatus(
    await patch(`/api/orgs/${orgA.id}/members/${newbie.user.id}`, { role: 'owner' }, { token: ownerA.token }),
    200,
    undefined,
    'promote to owner',
    'SPEC.md:138',
  );
  expectStatus(
    await patch(`/api/orgs/${orgA.id}/members/${newbie.user.id}`, { role: 'staff' }, { token: ownerA.token }),
    200,
    undefined,
    'demote second owner',
    'SPEC.md:138',
  );
  expectStatus(
    await del(`/api/orgs/${orgA.id}/members/${newbie.user.id}`, { token: ownerA.token }),
    204,
    undefined,
    'remove member',
    'SPEC.md:139',
  );
  expectStatus(
    await get(`/api/orgs/${orgA.id}`, { token: newbie.token }),
    404,
    'not_found',
    'removed member loses access',
    'SPEC.md:119',
  );

  // Last owner, including the concurrent mutual demotion.
  const solo = await register('solo');
  const soloOrg = await createOrg(solo.token);
  expectStatus(
    await patch(`/api/orgs/${soloOrg.id}/members/${solo.user.id}`, { role: 'staff' }, { token: solo.token }),
    409,
    'last_owner',
    'demote the last owner',
    'SPEC.md:150',
  );
  expectStatus(
    await del(`/api/orgs/${soloOrg.id}/members/${solo.user.id}`, { token: solo.token }),
    409,
    'last_owner',
    'remove the last owner',
    'SPEC.md:150',
  );
  const o2 = await register('o2');
  await addMember(solo.token, soloOrg.id, o2.email, 'owner');
  // Guaranteed overlap: both requests' headers reach the server (each records its arrival) before either body is
  // sent, so neither demotion can commit before both requests have arrived.
  const s1 = splitRequest('PATCH', `/api/orgs/${soloOrg.id}/members/${o2.user.id}`, solo.token, { role: 'staff' });
  const s2 = splitRequest('PATCH', `/api/orgs/${soloOrg.id}/members/${solo.user.id}`, o2.token, { role: 'staff' });
  await new Promise((r) => setTimeout(r, 500));
  s1.sendBody();
  s2.sendBody();
  const [r1, r2] = await Promise.all([s1.done, s2.done]);
  const codes = [r1, r2].map((r) => `${r.status} ${r.json?.error?.code ?? 'ok'}`).sort();
  expectEq(codes, ['200 ok', '409 last_owner'], 'two owners demote each other at once', 'SPEC.md:150');
  const after = await get(`/api/orgs/${soloOrg.id}/members`, { token: solo.token }).then((r) =>
    r.status === 200 ? r : get(`/api/orgs/${soloOrg.id}/members`, { token: o2.token }),
  );
  expectEq(after.json?.items?.filter((m) => m.role === 'owner').length, 1, 'exactly one owner remains', 'SPEC.md:150');
  // After the demotion committed, the demoted owner's new request against the sole owner is 403 (SPEC:61, 119).
  const winnerIsSolo = r1.status === 200;
  const [loser, sole] = winnerIsSolo ? [o2, solo] : [solo, o2];
  for (const [label, res] of [
    [
      'PATCH',
      await patch(`/api/orgs/${soloOrg.id}/members/${sole.user.id}`, { role: 'staff' }, { token: loser.token }),
    ],
    ['DELETE', await del(`/api/orgs/${soloOrg.id}/members/${sole.user.id}`, { token: loser.token })],
  ]) {
    expectStatus(
      res,
      403,
      'forbidden',
      `former owner ${label}s the sole owner after the demotion committed`,
      'SPEC.md:119',
    );
  }
}
