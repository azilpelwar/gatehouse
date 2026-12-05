import { createHmac } from 'node:crypto';
import { Writable } from 'node:stream';
import type { FastifyInstance, LightMyRequestResponse } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { pool } from '../src/db/pool.js';
import { markFailed } from '../src/modules/auth/repo.js';
import { PENDING_TTL_SECONDS, pruneAuthTables } from '../src/modules/auth/service.js';
import { authHeader, createTestApp } from './helpers/app.js';
import { createUser, TEST_PASSWORD, uniqueEmail } from './helpers/auth.js';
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

function expectError(res: LightMyRequestResponse, status: number, code: string) {
  expect(res.statusCode).toBe(status);
  expect(res.headers['content-type']).toMatch(/^application\/json/);
  const body = res.json();
  expect(Object.keys(body)).toEqual(['error']);
  expect(Object.keys(body.error).sort()).toEqual(['code', 'message']);
  expect(body.error.code).toBe(code);
  return body.error as { code: string; message: string };
}

const ISO_Z = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

function expectUserShape(user: unknown, email: string, name: string) {
  expect(Object.keys(user as object).sort()).toEqual(['created_at', 'email', 'id', 'name']);
  const u = user as Record<string, string>;
  expect(u.id).toMatch(UUID);
  expect(u.email).toBe(email);
  expect(u.name).toBe(name);
  expect(u.created_at).toMatch(ISO_Z);
}

const register = (payload: unknown) =>
  app.inject({ method: 'POST', url: '/api/auth/register', payload: payload as object });
const login = (a: FastifyInstance, email: string, password: string) =>
  a.inject({ method: 'POST', url: '/api/auth/login', payload: { email, password } });
const me = (token: string) => app.inject({ method: 'GET', url: '/api/me', headers: authHeader(token) });

/** Inserts failed attempts for `email`, each `secondsAgo` old by database time. */
async function seedFailures(email: string, secondsAgo: number[]) {
  await pool.query(
    `INSERT INTO login_failures (email_lower, state, created_at)
     SELECT lower($1), 'failed', clock_timestamp() - make_interval(secs => s) FROM unnest($2::int[]) AS s`,
    [email, secondsAgo],
  );
}

async function attemptRows(email: string): Promise<string[]> {
  const { rows } = await pool.query<{ state: string }>(
    'SELECT state FROM login_failures WHERE email_lower = lower($1) ORDER BY id',
    [email],
  );
  return rows.map((r) => r.state);
}

describe('POST /api/auth/register', () => {
  it('returns 201 {user, token} with no hash or token inside user', async () => {
    const email = uniqueEmail('Alice');
    const res = await register({ email, password: TEST_PASSWORD, name: 'Alice' });
    expect(res.statusCode).toBe(201);
    const body = res.json();
    expect(Object.keys(body).sort()).toEqual(['token', 'user']);
    expectUserShape(body.user, email, 'Alice');
    expect(typeof body.token).toBe('string');
    expect(res.body).not.toMatch(/scrypt|password/i);
  });

  it('stores the password as a scrypt hash, never in plain text', async () => {
    const email = uniqueEmail();
    await register({ email, password: 'plain-text-check-123', name: 'P' });
    const { rows } = await pool.query<{ password_hash: string }>(
      'SELECT password_hash FROM users WHERE lower(email) = lower($1)',
      [email],
    );
    expect(rows[0]!.password_hash).toMatch(/^scrypt\$/);
    expect(rows[0]!.password_hash).not.toContain('plain-text-check-123');
  });

  it('trims the name and email', async () => {
    const email = uniqueEmail();
    const res = await register({ email: `  ${email} `, password: TEST_PASSWORD, name: '  Bob  ' });
    expect(res.statusCode).toBe(201);
    expectUserShape(res.json().user, email, 'Bob');
  });

  it('returns 409 email_taken for the same email in any casing', async () => {
    const email = uniqueEmail('carol');
    expect((await register({ email, password: TEST_PASSWORD, name: 'C' })).statusCode).toBe(201);
    expectError(await register({ email, password: TEST_PASSWORD, name: 'C' }), 409, 'email_taken');
    expectError(await register({ email: email.toUpperCase(), password: TEST_PASSWORD, name: 'C' }), 409, 'email_taken');
  });

  it('returns exactly one 201 when the same email registers 10 times in parallel', async () => {
    const email = uniqueEmail('race');
    const results = await Promise.all(
      Array.from({ length: 10 }, (_, i) =>
        register({ email: i % 2 ? email.toUpperCase() : email, password: TEST_PASSWORD, name: 'R' }),
      ),
    );
    const codes = results.map((r) => r.statusCode).sort();
    expect(codes).toEqual([201, ...Array(9).fill(409)]);
  });

  it('accepts passwords of 10 and 1,024 characters', async () => {
    expect((await register({ email: uniqueEmail(), password: 'a'.repeat(10), name: 'P' })).statusCode).toBe(201);
    expect((await register({ email: uniqueEmail(), password: 'a'.repeat(1024), name: 'P' })).statusCode).toBe(201);
  });

  it('rejects passwords of 9 and 1,025 characters with 400 naming the field', async () => {
    for (const password of ['a'.repeat(9), 'a'.repeat(1025)]) {
      const err = expectError(await register({ email: uniqueEmail(), password, name: 'P' }), 400, 'validation_error');
      expect(err.message).toContain('password');
    }
  });

  it('rejects a bad email, a too-long email and a missing or blank name with 400', async () => {
    const cases = [
      { email: 'not-an-email', password: TEST_PASSWORD, name: 'X' },
      { email: `${'a'.repeat(250)}@example.com`, password: TEST_PASSWORD, name: 'X' },
      { email: uniqueEmail(), password: TEST_PASSWORD },
      { email: uniqueEmail(), password: TEST_PASSWORD, name: '   ' },
      { email: uniqueEmail(), password: TEST_PASSWORD, name: 'x'.repeat(201) },
      { email: 42, password: TEST_PASSWORD, name: 'X' },
      {},
    ];
    for (const body of cases) expectError(await register(body), 400, 'validation_error');
  });

  it('rejects passwords with lone surrogates (would hash like U+FFFD)', async () => {
    const res = await register({ email: uniqueEmail(), password: `abcdefghij\ud800`, name: 'X' });
    expectError(res, 400, 'validation_error');
  });

  it('rejects NUL characters with 400, never a 500 from Postgres', async () => {
    expectError(
      await register({ email: uniqueEmail(), password: TEST_PASSWORD, name: 'a\u0000b' }),
      400,
      'validation_error',
    );
    expectError(
      await register({ email: `a\u0000${uniqueEmail()}`, password: TEST_PASSWORD, name: 'X' }),
      400,
      'validation_error',
    );
    expectError(await login(app, `a\u0000${uniqueEmail()}`, 'whatever-123'), 400, 'validation_error');
  });

  it('rejects unknown fields with 400 (no mass assignment of id or role, D-050)', async () => {
    const err = expectError(
      await register({ email: uniqueEmail(), password: TEST_PASSWORD, name: 'X', role: 'owner' }),
      400,
      'validation_error',
    );
    expect(err.message).toContain('role');
  });

  it('rejects malformed JSON with 400', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/api/auth/register',
      headers: { 'content-type': 'application/json' },
      payload: '{"email":',
    });
    expectError(res, 400, 'validation_error');
  });
});

describe('POST /api/auth/login', () => {
  it('returns 200 {user, token} and works with any email casing', async () => {
    const { user, password } = await createUser(app, { name: 'Dana' });
    const res = await login(app, user.email.toUpperCase(), password);
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(Object.keys(body).sort()).toEqual(['token', 'user']);
    expectUserShape(body.user, user.email, 'Dana');
    expect((await me(body.token)).statusCode).toBe(200);
  });

  it('gives an identical 401 body for a wrong password and an unknown email', async () => {
    const { user } = await createUser(app);
    const wrong = await login(app, user.email, 'wrong-password-1');
    const unknown = await login(app, uniqueEmail('nobody'), 'wrong-password-1');
    expectError(wrong, 401, 'unauthenticated');
    expectError(unknown, 401, 'unauthenticated');
    expect(wrong.body).toBe(unknown.body);
    expect(wrong.json().error.message).toBe('Invalid email or password');
  });

  it('returns 400 for missing or wrongly typed fields (D-016)', async () => {
    for (const payload of [{}, { email: 'a@b.co' }, { password: 'x' }, { email: 1, password: 'x' }]) {
      expectError(await app.inject({ method: 'POST', url: '/api/auth/login', payload }), 400, 'validation_error');
    }
  });

  it('locks the email after 10 failures: the 11th attempt gets 429 even with the right password', async () => {
    const { user, password } = await createUser(app);
    for (let i = 0; i < 10; i++) expectError(await login(app, user.email, 'wrong-password-1'), 401, 'unauthenticated');
    expectError(await login(app, user.email, password), 429, 'rate_limited');
    // Other casing is the same email.
    const res = await login(app, user.email.toUpperCase(), password);
    expectError(res, 429, 'rate_limited');
    expect(Number(res.headers['retry-after'])).toBeGreaterThan(0);
  });

  it('locks unknown emails the same way, so the lockout reveals nothing', async () => {
    const email = uniqueEmail('ghost');
    for (let i = 0; i < 10; i++) expectError(await login(app, email, 'wrong-password-1'), 401, 'unauthenticated');
    expectError(await login(app, email, 'wrong-password-1'), 429, 'rate_limited');
  });

  it('does not lock other emails', async () => {
    const a = await createUser(app);
    const b = await createUser(app);
    for (let i = 0; i < 10; i++) await login(app, a.user.email, 'wrong-password-1');
    expect((await login(app, b.user.email, b.password)).statusCode).toBe(200);
  });

  it('a successful login does not clear earlier failures', async () => {
    const { user, password } = await createUser(app);
    for (let i = 0; i < 5; i++) await login(app, user.email, 'wrong-password-1');
    expect((await login(app, user.email, password)).statusCode).toBe(200);
    for (let i = 0; i < 5; i++) expectError(await login(app, user.email, 'wrong-password-1'), 401, 'unauthenticated');
    expectError(await login(app, user.email, password), 429, 'rate_limited');
  });

  it('counts a failure 59 s old (inside the 60 s window) and ignores one 61 s old, by DB time', async () => {
    const inside = await createUser(app);
    await seedFailures(inside.user.email, [...Array(9).fill(1), 59]);
    const res = await login(app, inside.user.email, inside.password);
    expectError(res, 429, 'rate_limited');
    expect(Number(res.headers['retry-after'])).toBe(1);

    const outside = await createUser(app);
    await seedFailures(outside.user.email, [...Array(9).fill(1), 61]);
    expect((await login(app, outside.user.email, outside.password)).statusCode).toBe(200);
  });

  it('lets the right password in again once the window has passed', async () => {
    const short = await createTestApp({ config: { loginFailureWindowSeconds: 1 } });
    await short.ready();
    try {
      const { user, password } = await createUser(short);
      for (let i = 0; i < 10; i++) await login(short, user.email, 'wrong-password-1');
      expectError(await login(short, user.email, password), 429, 'rate_limited');
      await new Promise((r) => setTimeout(r, 1_200));
      expect((await login(short, user.email, password)).statusCode).toBe(200);
    } finally {
      await short.close();
    }
  });

  it('returns 400, never 500, when lowercasing makes the email longer than 254 characters', async () => {
    for (const email of ['\u0130'.repeat(200), '\u0130'.repeat(254)]) {
      expectError(await login(app, email, 'whatever-123'), 400, 'validation_error');
    }
    expectError(await login(app, 'a'.repeat(255), 'whatever-123'), 400, 'validation_error');
  });

  describe('concurrency (D-015)', () => {
    it('20 parallel wrong attempts on a fresh email → exactly 10 × 401 and 10 × 429', async () => {
      const { user } = await createUser(app);
      const results = await Promise.all(Array.from({ length: 20 }, () => login(app, user.email, 'wrong-password-1')));
      const codes = results.map((r) => r.statusCode);
      expect(codes.filter((c) => c === 401)).toHaveLength(10);
      expect(codes.filter((c) => c === 429)).toHaveLength(10);
      const { rows } = await pool.query<{ n: number }>(
        'SELECT count(*)::int AS n FROM login_failures WHERE email_lower = lower($1)',
        [user.email],
      );
      expect(rows[0]!.n).toBe(10);
    });

    it('10 failures then 5 parallel right-password attempts → all 429', async () => {
      const { user, password } = await createUser(app);
      for (let i = 0; i < 10; i++) await login(app, user.email, 'wrong-password-1');
      const results = await Promise.all(Array.from({ length: 5 }, () => login(app, user.email, password)));
      expect(results.map((r) => r.statusCode)).toEqual([429, 429, 429, 429, 429]);
    });

    it('300 parallel logins do not exhaust the pool: no 5xx, and /me stays fast', async () => {
      const { token } = await createUser(app);
      const logins = Promise.all(
        Array.from({ length: 300 }, () => login(app, uniqueEmail('flood'), 'wrong-password-1')),
      );
      await new Promise((r) => setTimeout(r, 50));
      const started = Date.now();
      const meRes = await me(token);
      const meMs = Date.now() - started;
      const results = await logins;
      expect(meRes.statusCode).toBe(200);
      expect(meMs).toBeLessThan(1_000);
      expect(results.filter((r) => r.statusCode >= 500)).toHaveLength(0);
      // 4 running + 256 waiting are accepted; the rest are turned away as busy (D-057).
      const busy = results.filter((r) => r.statusCode === 429);
      expect(results.filter((r) => r.statusCode === 401).length).toBeGreaterThanOrEqual(256);
      expect(busy.every((r) => r.json().error.code === 'rate_limited')).toBe(true);
      expect(busy.length + results.filter((r) => r.statusCode === 401).length).toBe(300);
    });

    it('11 overlapping valid logins for one email all succeed and record no failure', async () => {
      const { user, password } = await createUser(app);
      const results = await Promise.all(Array.from({ length: 11 }, () => login(app, user.email, password)));
      expect(results.map((r) => r.statusCode)).toEqual(Array(11).fill(200));
      expect(await attemptRows(user.email)).toEqual([]);
    });

    it('mixed burst (5 valid + 15 wrong), 5 rounds: exactly 10 × 401, 10 failures recorded, valid ones 200 or 429', async () => {
      // Repeated: a counting race (D-015 revision) showed up only in some runs.
      for (let round = 0; round < 5; round++) {
        const { user, password } = await createUser(app);
        const kinds = [...Array(5).fill('valid'), ...Array(15).fill('wrong')] as const;
        const results = await Promise.all(
          kinds.map((k) => login(app, user.email, k === 'valid' ? password : 'wrong-password-1')),
        );
        const wrong = results.filter((_, i) => kinds[i] === 'wrong').map((r) => r.statusCode);
        const valid = results.filter((_, i) => kinds[i] === 'valid').map((r) => r.statusCode);
        expect(wrong.filter((c) => c === 401)).toHaveLength(10);
        expect(wrong.filter((c) => c === 429)).toHaveLength(5);
        expect(valid.every((c) => c === 200 || c === 429)).toBe(true);
        expect(await attemptRows(user.email)).toEqual(Array(10).fill('failed'));
        const { rows } = await pool.query<{ n: number }>('SELECT count(*)::int AS n FROM sessions WHERE user_id = $1', [
          user.id,
        ]);
        expect(rows[0]!.n).toBe(1 + valid.filter((c) => c === 200).length); // + the register session
      }
    });

    it('an in-flight attempt is not a failure: the next attempt waits for it, then 200 if it succeeded', async () => {
      const { user, password } = await createUser(app);
      await seedFailures(user.email, Array(9).fill(1));
      const { rows } = await pool.query<{ id: string }>(
        "INSERT INTO login_failures (email_lower, state) VALUES (lower($1), 'pending') RETURNING id",
        [user.email],
      );
      const pending = login(app, user.email, password);
      await new Promise((r) => setTimeout(r, 150));
      await pool.query('DELETE FROM login_failures WHERE id = $1', [rows[0]!.id]); // it succeeded
      expect((await pending).statusCode).toBe(200);
    });

    it('…and 429 if that in-flight attempt failed and was the 10th failure', async () => {
      const { user, password } = await createUser(app);
      await seedFailures(user.email, Array(9).fill(1));
      const { rows } = await pool.query<{ id: string }>(
        "INSERT INTO login_failures (email_lower, state) VALUES (lower($1), 'pending') RETURNING id",
        [user.email],
      );
      const pending = login(app, user.email, password);
      await new Promise((r) => setTimeout(r, 150));
      await pool.query("UPDATE login_failures SET state = 'failed', created_at = clock_timestamp() WHERE id = $1", [
        rows[0]!.id,
      ]);
      expectError(await pending, 429, 'rate_limited');
    });

    it('a live pending row younger than the TTL still blocks the deciding attempt', async () => {
      const { user } = await createUser(app);
      await seedFailures(user.email, Array(9).fill(1));
      const { rows } = await pool.query<{ id: string }>(
        `INSERT INTO login_failures (email_lower, state, created_at)
         VALUES (lower($1), 'pending', clock_timestamp() - make_interval(secs => $2)) RETURNING id`,
        [user.email, PENDING_TTL_SECONDS - 5],
      );
      let settled = false;
      const attempt = login(app, user.email, 'wrong-password-1').then((r) => {
        settled = true;
        return r;
      });
      await new Promise((r) => setTimeout(r, 300));
      expect(settled).toBe(false); // waits: would be the 11th failure if the in-flight one fails
      await pool.query('DELETE FROM login_failures WHERE id = $1', [rows[0]!.id]);
      expectError(await attempt, 401, 'unauthenticated');
    });

    it('a pending row just past the TTL is ignored at once', async () => {
      const { user } = await createUser(app);
      await seedFailures(user.email, Array(9).fill(1));
      await pool.query(
        `INSERT INTO login_failures (email_lower, state, created_at)
         VALUES (lower($1), 'pending', clock_timestamp() - make_interval(secs => $2))`,
        [user.email, PENDING_TTL_SECONDS + 1],
      );
      expectError(await login(app, user.email, 'wrong-password-1'), 401, 'unauthenticated');
    });

    it('an attempt that cannot be decided in time gets the busy 429, not the lockout message', async () => {
      const quick = await createTestApp({ config: { loginAdmissionTimeoutMs: 300 } });
      await quick.ready();
      try {
        const { user, password } = await createUser(quick);
        await pool.query(
          `INSERT INTO login_failures (email_lower, state)
           SELECT lower($1), 'pending' FROM generate_series(1, 10)`,
          [user.email],
        );
        const err = expectError(await login(quick, user.email, password), 429, 'rate_limited');
        expect(err.message).toBe('Server is busy, try again shortly');
      } finally {
        await quick.close();
      }
    });

    it('2,000 parallel wrong logins on one email: exactly 10 × 401, no 5xx, other users unaffected', async () => {
      const victim = await createUser(app);
      const other = await createUser(app);
      const flood = Promise.all(Array.from({ length: 2000 }, () => login(app, victim.user.email, 'wrong-password-1')));
      await new Promise((r) => setTimeout(r, 50));
      const t0 = Date.now();
      const [otherLogin, otherMe] = await Promise.all([login(app, other.user.email, other.password), me(other.token)]);
      const otherMs = Date.now() - t0;
      const codes = (await flood).map((r) => r.statusCode);
      expect(otherLogin.statusCode).toBe(200);
      expect(otherMe.statusCode).toBe(200);
      expect(otherMs).toBeLessThan(1_000);
      expect(codes.filter((c) => c >= 500)).toHaveLength(0);
      expect(codes.filter((c) => c === 401)).toHaveLength(10);
      expect(codes.filter((c) => c === 429)).toHaveLength(1990);
      expect(await attemptRows(victim.user.email)).toEqual(Array(10).fill('failed'));
    });

    it('a pending row left by a crashed request is ignored after its TTL', async () => {
      const { user, password } = await createUser(app);
      await seedFailures(user.email, Array(9).fill(1));
      await pool.query(
        `INSERT INTO login_failures (email_lower, state, created_at)
         SELECT lower($1), 'pending', clock_timestamp() - interval '30 seconds' FROM generate_series(1, 5)`,
        [user.email],
      );
      expectError(await login(app, user.email, 'wrong-password-1'), 401, 'unauthenticated'); // 10th real failure
      expectError(await login(app, user.email, password), 429, 'rate_limited');
    });

    it('a login for one email does not wait on another email’s lock', async () => {
      const a = await createUser(app);
      const b = await createUser(app);
      const holder = await pool.connect();
      try {
        // Hold email A's login lock, as a slow in-flight login for A would.
        await holder.query('BEGIN');
        await holder.query("SELECT pg_advisory_xact_lock(hashtextextended('login:' || lower($1), 0))", [a.user.email]);
        let aDone = false;
        const aLogin = login(app, a.user.email, a.password).then((r) => {
          aDone = true;
          return r;
        });
        const bRes = await login(app, b.user.email, b.password);
        expect(bRes.statusCode).toBe(200);
        expect(aDone).toBe(false);
        await holder.query('COMMIT');
        expect((await aLogin).statusCode).toBe(200);
      } finally {
        await holder.query('ROLLBACK').catch(() => {});
        holder.release();
      }
    });
  });
});

describe('POST /api/auth/logout', () => {
  it('returns 204 and the same token is rejected afterwards', async () => {
    const { token } = await createUser(app);
    const res = await app.inject({ method: 'POST', url: '/api/auth/logout', headers: authHeader(token) });
    expect(res.statusCode).toBe(204);
    expect(res.body).toBe('');
    expectError(await me(token), 401, 'unauthenticated');
    expectError(
      await app.inject({ method: 'POST', url: '/api/auth/logout', headers: authHeader(token) }),
      401,
      'unauthenticated',
    );
  });

  it('leaves the user’s other tokens valid (D-014)', async () => {
    const { user, token, password } = await createUser(app);
    const second = (await login(app, user.email, password)).json().token as string;
    await app.inject({ method: 'POST', url: '/api/auth/logout', headers: authHeader(token) });
    expect((await me(second)).statusCode).toBe(200);
  });

  it('ignores a body (D-050)', async () => {
    const { token } = await createUser(app);
    const res = await app.inject({
      method: 'POST',
      url: '/api/auth/logout',
      headers: { ...authHeader(token), 'content-type': 'application/json' },
      payload: '{oops',
    });
    expect(res.statusCode).toBe(204);
  });

  it('returns 401 without a token', async () => {
    expectError(await app.inject({ method: 'POST', url: '/api/auth/logout' }), 401, 'unauthenticated');
  });
});

describe('GET /api/me', () => {
  it('returns 200 {user} for the token’s user', async () => {
    const { user, token } = await createUser(app, { name: 'Erin' });
    const res = await me(token);
    expect(res.statusCode).toBe(200);
    expect(Object.keys(res.json())).toEqual(['user']);
    expect(res.json().user).toEqual(user);
  });

  it('returns 401 without a token, with garbage, and with a tampered token', async () => {
    const { token } = await createUser(app);
    expectError(await app.inject({ method: 'GET', url: '/api/me' }), 401, 'unauthenticated');
    expectError(await me('garbage'), 401, 'unauthenticated');
    const [h, p, s] = token.split('.');
    const claims = JSON.parse(Buffer.from(p!, 'base64url').toString());
    const other = await createUser(app);
    claims.sub = other.user.id;
    const tampered = `${h}.${Buffer.from(JSON.stringify(claims)).toString('base64url')}.${s}`;
    expectError(await me(tampered), 401, 'unauthenticated');
  });

  it('returns 401 for an alg "none" token built from a real session', async () => {
    const { token } = await createUser(app);
    const payload = token.split('.')[1];
    const none = `${Buffer.from(JSON.stringify({ alg: 'none', typ: 'JWT' })).toString('base64url')}.${payload}.`;
    expectError(await me(none), 401, 'unauthenticated');
  });

  it('returns 401 once the session has expired, even if the JWT itself has not', async () => {
    const { token } = await createUser(app);
    const { jti } = app.jwt.decode<{ jti: string }>(token)!;
    await pool.query(
      "UPDATE sessions SET created_at = now() - interval '25 hours', expires_at = now() - interval '1 hour' WHERE id = $1",
      [jti],
    );
    expectError(await me(token), 401, 'unauthenticated');
  });

  it('returns 401 for a validly signed token whose session never existed', async () => {
    const { user } = await createUser(app);
    const forged = app.jwt.sign({ sub: user.id, jti: '00000000-0000-4000-8000-000000000000' });
    expectError(await me(forged), 401, 'unauthenticated');
  });

  it('returns 401 when the JWT exp has passed even though the session is still live', async () => {
    const { user, token } = await createUser(app);
    const { jti } = app.jwt.decode<{ jti: string }>(token)!;
    const enc = (o: object) => Buffer.from(JSON.stringify(o)).toString('base64url');
    const now = Math.floor(Date.now() / 1000);
    const data = `${enc({ alg: 'HS256', typ: 'JWT' })}.${enc({ sub: user.id, jti, iat: now - 90_000, exp: now - 10 })}`;
    const expired = `${data}.${createHmac('sha256', app.secrets.jwtSecret).update(data).digest('base64url')}`;
    expectError(await me(expired), 401, 'unauthenticated');
    expect((await me(token)).statusCode).toBe(200);
  });

  it('rejects user A’s sub with user B’s live session (signed by the server key) on /me and logout', async () => {
    const a = await createUser(app);
    const b = await createUser(app);
    const bJti = app.jwt.decode<{ jti: string }>(b.token)!.jti;
    const crossed = app.jwt.sign({ sub: a.user.id, jti: bJti });
    expectError(await me(crossed), 401, 'unauthenticated');
    expectError(
      await app.inject({ method: 'POST', url: '/api/auth/logout', headers: authHeader(crossed) }),
      401,
      'unauthenticated',
    );
    expect((await me(a.token)).json().user.id).toBe(a.user.id);
    expect((await me(b.token)).json().user.id).toBe(b.user.id);
  });

  it('returns 401 for a validly signed token with non-UUID claims, never 500', async () => {
    const enc = (o: object) => Buffer.from(JSON.stringify(o)).toString('base64url');
    const now = Math.floor(Date.now() / 1000);
    const data = `${enc({ alg: 'HS256', typ: 'JWT' })}.${enc({ sub: "x' OR 1=1", jti: 'nope', iat: now, exp: now + 60 })}`;
    const token = `${data}.${createHmac('sha256', app.secrets.jwtSecret).update(data).digest('base64url')}`;
    expectError(await me(token), 401, 'unauthenticated');
  });

  it('the session row expires 24 h after creation (D-005)', async () => {
    const { token } = await createUser(app);
    const { jti } = app.jwt.decode<{ jti: string }>(token)!;
    const { rows } = await pool.query<{ secs: number }>(
      'SELECT extract(epoch FROM expires_at - created_at)::int AS secs FROM sessions WHERE id = $1',
      [jti],
    );
    expect(rows[0]!.secs).toBe(24 * 3600);
  });
});

describe('pruneAuthTables', () => {
  it('deletes failures older than an hour and expired sessions, keeps recent ones', async () => {
    const { token } = await createUser(app);
    const live = app.jwt.decode<{ jti: string }>(token)!.jti;
    const old = await createUser(app);
    const dead = app.jwt.decode<{ jti: string }>(old.token)!.jti;
    await pool.query(
      "UPDATE sessions SET created_at = now() - interval '2 days', expires_at = now() - interval '1 day' WHERE id = $1",
      [dead],
    );
    const stale = uniqueEmail('stale');
    const fresh = uniqueEmail('fresh');
    await pool.query("INSERT INTO login_failures (email_lower, created_at) VALUES ($1, now() - interval '2 hours')", [
      stale,
    ]);
    await pool.query('INSERT INTO login_failures (email_lower) VALUES ($1)', [fresh]);

    await pruneAuthTables(60);

    const f = await pool.query('SELECT email_lower FROM login_failures WHERE email_lower = ANY($1)', [[stale, fresh]]);
    expect(f.rows.map((r) => r.email_lower)).toEqual([fresh]);
    const s = await pool.query('SELECT id FROM sessions WHERE id = ANY($1)', [[live, dead]]);
    expect(s.rows.map((r) => r.id)).toEqual([live]);
  });
});

describe('restart persistence (SPEC:34)', () => {
  it('a new app instance on the same database keeps sessions, logouts and lockouts', async () => {
    const live = await createUser(app);
    const gone = await createUser(app);
    await app.inject({ method: 'POST', url: '/api/auth/logout', headers: authHeader(gone.token) });
    const locked = await createUser(app);
    for (let i = 0; i < 10; i++) await login(app, locked.user.email, 'wrong-password-1');

    // "Restart": a fresh instance that loads its JWT secret from app_secrets, as server.ts does.
    const restarted = await createTestApp();
    await restarted.ready();
    try {
      const meOn = (t: string) => restarted.inject({ method: 'GET', url: '/api/me', headers: authHeader(t) });
      expect((await meOn(live.token)).statusCode).toBe(200);
      expectError(await meOn(gone.token), 401, 'unauthenticated');
      expectError(await login(restarted, locked.user.email, locked.password), 429, 'rate_limited');
    } finally {
      await restarted.close();
    }
  });
});

describe('secret handling (SPEC:348)', () => {
  it('never logs the password, the token or the stored hash, even at trace level', async () => {
    let logs = '';
    const sink = new Writable({
      write(chunk, _enc, cb) {
        logs += chunk.toString();
        cb();
      },
    });
    const logged = await createTestApp({ config: { logLevel: 'trace' }, logStream: sink });
    await logged.ready();
    try {
      const password = 'very-secret-pass-4711';
      const email = uniqueEmail('logs');
      const reg = await logged.inject({
        method: 'POST',
        url: '/api/auth/register',
        payload: { email, password, name: 'L' },
      });
      const token = reg.json().token as string;
      await login(logged, email, password); // success
      await login(logged, email, `${password}-wrong`); // 401
      for (let i = 0; i < 10; i++) await login(logged, email, `${password}-wrong`);
      await login(logged, email, password); // 429
      await logged.inject({
        method: 'POST',
        url: '/api/auth/register',
        payload: { email, password, name: 'L', extra: password },
      }); // 400
      await logged.inject({ method: 'GET', url: '/api/me', headers: authHeader(token) });
      await logged.inject({ method: 'POST', url: '/api/auth/logout', headers: authHeader(token) });
      await logged.inject({ method: 'GET', url: '/api/me', headers: authHeader(token) }); // 401

      const { rows } = await pool.query<{ password_hash: string }>(
        'SELECT password_hash FROM users WHERE lower(email) = lower($1)',
        [email],
      );
      const hashPart = rows[0]!.password_hash.split('$')[5]!;
      expect(logs.length).toBeGreaterThan(0);
      // The requests really were logged (incoming and completed lines for every auth route).
      expect(logs).toContain('"url":"/api/auth/login"');
      expect(logs).toContain('"url":"/api/auth/logout"');
      expect(logs).not.toContain(password);
      expect(logs).not.toContain(token);
      expect(logs).not.toContain(token.split('.')[2]!);
      expect(logs).not.toContain(hashPart);
    } finally {
      await logged.close();
    }
  });

  it('two users with the same password get different salts and hashes', async () => {
    const a = await createUser(app, { password: 'same-password-123' });
    const b = await createUser(app, { password: 'same-password-123' });
    const { rows } = await pool.query<{ password_hash: string }>(
      'SELECT password_hash FROM users WHERE id = ANY($1) ORDER BY id',
      [[a.user.id, b.user.id]],
    );
    const [h1, h2] = rows.map((r) => r.password_hash.split('$'));
    expect(h1![4]).not.toBe(h2![4]);
    expect(h1![5]).not.toBe(h2![5]);
    expect(Buffer.from(h1![4]!, 'base64')).toHaveLength(16);
  });
});

describe('password work saturation (D-057)', () => {
  it('turns away logins beyond the queue with 429, without 5xx, stray rows or slowing other routes', async () => {
    const small = await createTestApp({ config: { passwordWorkQueueMax: 8 } });
    await small.ready();
    try {
      const { token } = await createUser(small);
      const emails = Array.from({ length: 100 }, () => uniqueEmail('sat'));
      const logins = Promise.all(emails.map((e) => login(small, e, 'wrong-password-1')));
      await new Promise((r) => setTimeout(r, 20));
      const started = Date.now();
      const meRes = await small.inject({ method: 'GET', url: '/api/me', headers: authHeader(token) });
      const meMs = Date.now() - started;
      const results = await logins;

      expect(meRes.statusCode).toBe(200);
      expect(meMs).toBeLessThan(500);
      const codes = results.map((r) => r.statusCode);
      expect(codes.filter((c) => c >= 500)).toHaveLength(0);
      expect(codes.every((c) => c === 401 || c === 429)).toBe(true);
      const busy = results.filter((r) => r.statusCode === 429);
      expect(busy.length).toBeGreaterThan(0);
      expect(busy.every((r) => r.json().error.code === 'rate_limited')).toBe(true);

      // A turned-away attempt was never checked: it leaves no failure and no pending row.
      const { rows } = await pool.query<{ state: string; n: number }>(
        `SELECT state, count(*)::int AS n FROM login_failures WHERE email_lower = ANY($1) GROUP BY state`,
        [emails.map((e) => e.toLowerCase())],
      );
      expect(rows).toEqual([{ state: 'failed', n: codes.filter((c) => c === 401).length }]);
    } finally {
      await small.close();
    }
  });

  it('register is bounded the same way', async () => {
    const small = await createTestApp({ config: { passwordWorkQueueMax: 2 } });
    await small.ready();
    try {
      const results = await Promise.all(
        Array.from({ length: 30 }, () =>
          small.inject({
            method: 'POST',
            url: '/api/auth/register',
            payload: { email: uniqueEmail('satreg'), password: TEST_PASSWORD, name: 'S' },
          }),
        ),
      );
      const codes = results.map((r) => r.statusCode);
      expect(codes.every((c) => c === 201 || c === 429)).toBe(true);
      expect(codes.filter((c) => c === 429).length).toBeGreaterThan(0);
    } finally {
      await small.close();
    }
  });
});

describe('markFailed is idempotent by attempt id (safe to retry after a lost commit acknowledgement)', () => {
  const failedRows = async (email: string) =>
    (
      await pool.query<{ id: string; t: string }>(
        "SELECT id, created_at::text AS t FROM login_failures WHERE email_lower = $1 AND state = 'failed'",
        [email],
      )
    ).rows;

  it('applying the same failure write twice records exactly one failure, timed by the first write', async () => {
    const email = uniqueEmail('retry').toLowerCase();
    const { rows } = await pool.query<{ id: string }>(
      "INSERT INTO login_failures (email_lower, state) VALUES ($1, 'pending') RETURNING id",
      [email],
    );
    const id = rows[0]!.id;
    expect(await failedRows(email)).toHaveLength(0);

    await markFailed(pool, id, email);
    const first = await failedRows(email);
    expect(first).toHaveLength(1);

    await markFailed(pool, id, email); // the retry: the first commit landed, its ack was lost
    expect(await failedRows(email)).toEqual(first); // count +1 in total, same row, same time
  });

  it('records a pruned attempt once, even when the write is retried', async () => {
    const email = uniqueEmail('pruned').toLowerCase();
    const { rows } = await pool.query<{ id: string }>(
      "INSERT INTO login_failures (email_lower, state) VALUES ($1, 'pending') RETURNING id",
      [email],
    );
    const id = rows[0]!.id;
    await pool.query('DELETE FROM login_failures WHERE id = $1', [id]); // pruned while in flight

    await markFailed(pool, id, email);
    await markFailed(pool, id, email);
    const after = await failedRows(email);
    expect(after).toHaveLength(1);
    expect(after[0]!.id).toBe(id);
  });
});
