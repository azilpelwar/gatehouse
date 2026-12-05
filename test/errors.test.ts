import { createHmac, randomUUID } from 'node:crypto';
import type { FastifyInstance, LightMyRequestResponse } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { pool } from '../src/db/pool.js';
import { errors } from '../src/lib/errors.js';
import { parseId } from '../src/lib/ids.js';
import { parseBody } from '../src/lib/validate.js';
import { requireAuth } from '../src/plugins/auth.js';
import { authHeader, createTestApp } from './helpers/app.js';
import { createUser } from './helpers/auth.js';

let app: FastifyInstance;

const bodySchema = z.strictObject({
  name: z.string().min(1).max(20),
  items: z.array(z.strictObject({ quantity: z.number().int().min(1) })).optional(),
});

// Test-only routes exercising each error source. They exist only in this test's app instance.
async function registerTestRoutes(a: FastifyInstance) {
  a.post('/api/__test/body', async (req) => parseBody(req, bodySchema));
  a.post('/api/__test/things/:id', {
    preHandler: async (req) => {
      const id = parseId((req.params as { id: string }).id, 'Thing');
      if (id !== '00000000-0000-4000-8000-000000000001') throw errors.notFound('Thing not found');
    },
    handler: async (req) => parseBody(req, bodySchema),
  });
  a.post('/api/__test/protected', { onRequest: requireAuth }, async (req) => ({
    sub: req.user.sub,
    body: parseBody(req, bodySchema),
  }));
  a.get('/api/__test/protected', { onRequest: requireAuth }, async (req) => ({ sub: req.user.sub }));
  a.post('/api/__test/no-body', async (_req, reply) => reply.code(204).send());
  a.get('/api/__test/boom', async () => {
    throw new Error('secret internal detail /srv/app/src/x.ts');
  });
  a.get('/api/__test/sql-boom', async () => {
    await pool.query('SELECT * FROM table_that_does_not_exist');
  });
}

function expectErrorShape(res: LightMyRequestResponse, status: number, code: string) {
  expect(res.statusCode).toBe(status);
  expect(res.headers['content-type']).toMatch(/^application\/json/);
  const body = res.json();
  expect(Object.keys(body)).toEqual(['error']);
  expect(Object.keys(body.error).sort()).toEqual(['code', 'message']);
  expect(body.error.code).toBe(code);
  expect(typeof body.error.message).toBe('string');
  return body.error as { code: string; message: string };
}

function hs256(secret: string, header: object, payload: object): string {
  const enc = (o: object) => Buffer.from(JSON.stringify(o)).toString('base64url');
  const data = `${enc(header)}.${enc(payload)}`;
  return `${data}.${createHmac('sha256', secret).update(data).digest('base64url')}`;
}

beforeAll(async () => {
  app = await createTestApp();
  await registerTestRoutes(app);
  await app.ready();
});

afterAll(async () => {
  await app.close();
  await pool.end();
});

describe('error shape: exactly {"error": {"code", "message"}} from every source (D-002)', () => {
  it('unknown route → 404 not_found', async () => {
    expectErrorShape(await app.inject({ method: 'GET', url: '/api/nope' }), 404, 'not_found');
  });

  it('wrong method on a known path → 404 not_found (D-044)', async () => {
    expectErrorShape(await app.inject({ method: 'DELETE', url: '/api/health' }), 404, 'not_found');
  });

  it('malformed percent-encoding in the path → 400 validation_error, no framework details', async () => {
    for (const url of ['/api/%', '/api/%E0%A4%A', '/api/health%', '/%zz']) {
      const res = await app.inject({ method: 'GET', url });
      expect(expectErrorShape(res, 400, 'validation_error').message).toBe('Malformed URL');
      expect(res.body).not.toContain('FST_');
    }
  });

  it('malformed path on a protected-looking route still gets the envelope (POST with body)', async () => {
    const res = await app.inject({ method: 'POST', url: '/api/__test/things/%', payload: { name: 'a' } });
    expectErrorShape(res, 400, 'validation_error');
  });

  it('over-long path id → 404 not_found after the auth check, never 414', async () => {
    const id = 'a'.repeat(500);
    expectErrorShape(
      await app.inject({ method: 'POST', url: `/api/__test/things/${id}`, payload: {} }),
      404,
      'not_found',
    );
    const huge = 'b'.repeat(5000);
    expectErrorShape(
      await app.inject({ method: 'POST', url: `/api/__test/things/${huge}`, payload: {} }),
      404,
      'not_found',
    );
  });

  it('malformed JSON → 400 validation_error', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/api/__test/body',
      headers: { 'content-type': 'application/json' },
      payload: '{"name": ',
    });
    expectErrorShape(res, 400, 'validation_error');
  });

  it('wrong Content-Type → 400 validation_error, not 415 (D-010)', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/api/__test/body',
      headers: { 'content-type': 'text/plain' },
      payload: 'name=x',
    });
    expectErrorShape(res, 400, 'validation_error');
  });

  it('unknown body field → 400 naming the field (D-050)', async () => {
    const res = await app.inject({ method: 'POST', url: '/api/__test/body', payload: { name: 'a', role: 'owner' } });
    expect(expectErrorShape(res, 400, 'validation_error').message).toContain('role');
  });

  it('unknown nested field → 400 naming the path', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/api/__test/body',
      payload: { name: 'a', items: [{ quantity: 1, price: 0 }] },
    });
    expect(expectErrorShape(res, 400, 'validation_error').message).toContain('items.0');
  });

  it('wrong type and missing field → 400 with the field path', async () => {
    const res = await app.inject({ method: 'POST', url: '/api/__test/body', payload: { items: [{ quantity: 0 }] } });
    const err = expectErrorShape(res, 400, 'validation_error');
    expect(err.message).toContain('name');
    expect(err.message).toContain('items.0.quantity');
  });

  it('__proto__ in the body → 400, never a 500', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/api/__test/body',
      headers: { 'content-type': 'application/json' },
      payload: '{"name":"a","__proto__":{"admin":true}}',
    });
    expectErrorShape(res, 400, 'validation_error');
  });

  it('empty or missing body on a route that needs one → 400', async () => {
    expectErrorShape(await app.inject({ method: 'POST', url: '/api/__test/body' }), 400, 'validation_error');
    const res = await app.inject({
      method: 'POST',
      url: '/api/__test/body',
      headers: { 'content-type': 'application/json' },
      payload: '',
    });
    expectErrorShape(res, 400, 'validation_error');
  });

  it('accepts a valid body', async () => {
    const res = await app.inject({ method: 'POST', url: '/api/__test/body', payload: { name: 'ok' } });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ name: 'ok' });
  });

  it('body over 100 KB → 413 payload_too_large', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/api/__test/body',
      payload: { name: 'x'.repeat(110 * 1024) },
    });
    expectErrorShape(res, 413, 'payload_too_large');
  });

  it('a route that takes no body ignores a malformed one (D-050)', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/api/__test/no-body',
      headers: { 'content-type': 'application/json' },
      payload: '{oops',
    });
    expect(res.statusCode).toBe(204);
  });

  it('unexpected error → 500 internal_error with a generic message and no details', async () => {
    const err = expectErrorShape(await app.inject({ method: 'GET', url: '/api/__test/boom' }), 500, 'internal_error');
    expect(err.message).toBe('Internal server error');
  });

  it('SQL error → 500 internal_error without SQL text', async () => {
    const res = await app.inject({ method: 'GET', url: '/api/__test/sql-boom' });
    expectErrorShape(res, 500, 'internal_error');
    expect(res.body).not.toContain('table_that_does_not_exist');
  });
});

describe('401 from the JWT plugin', () => {
  const claims = () => ({ sub: randomUUID(), jti: randomUUID() });

  it('accepts a token the app issued for a live session', async () => {
    const { user, token } = await createUser(app);
    const res = await app.inject({ method: 'GET', url: '/api/__test/protected', headers: authHeader(token) });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ sub: user.id });
  });

  it('rejects a validly signed token with no session behind it (D-005)', async () => {
    const res = await app.inject({
      method: 'GET',
      url: '/api/__test/protected',
      headers: authHeader(app.jwt.sign(claims())),
    });
    expectErrorShape(res, 401, 'unauthenticated');
  });

  it('no Authorization header → 401 unauthenticated', async () => {
    expectErrorShape(await app.inject({ method: 'GET', url: '/api/__test/protected' }), 401, 'unauthenticated');
  });

  it('garbage token and non-Bearer scheme → 401', async () => {
    let res = await app.inject({ method: 'GET', url: '/api/__test/protected', headers: authHeader('not.a.jwt') });
    expectErrorShape(res, 401, 'unauthenticated');
    res = await app.inject({
      method: 'GET',
      url: '/api/__test/protected',
      headers: { authorization: `Basic ${app.jwt.sign(claims())}` },
    });
    expectErrorShape(res, 401, 'unauthenticated');
  });

  it('alg "none" token → 401', async () => {
    const enc = (o: object) => Buffer.from(JSON.stringify(o)).toString('base64url');
    const token = `${enc({ alg: 'none', typ: 'JWT' })}.${enc(claims())}.`;
    const res = await app.inject({ method: 'GET', url: '/api/__test/protected', headers: authHeader(token) });
    expectErrorShape(res, 401, 'unauthenticated');
  });

  it('token signed with another secret → 401', async () => {
    const now = Math.floor(Date.now() / 1000);
    const token = hs256('x'.repeat(32), { alg: 'HS256', typ: 'JWT' }, { ...claims(), iat: now, exp: now + 3600 });
    const res = await app.inject({ method: 'GET', url: '/api/__test/protected', headers: authHeader(token) });
    expectErrorShape(res, 401, 'unauthenticated');
  });

  it('expired token → 401', async () => {
    const now = Math.floor(Date.now() / 1000);
    const token = hs256(
      app.secrets.jwtSecret,
      { alg: 'HS256', typ: 'JWT' },
      { ...claims(), iat: now - 90_000, exp: now - 10 },
    );
    const res = await app.inject({ method: 'GET', url: '/api/__test/protected', headers: authHeader(token) });
    expectErrorShape(res, 401, 'unauthenticated');
  });

  it('issues tokens that expire in 24 h (D-005)', () => {
    const decoded = app.jwt.decode<{ iat: number; exp: number }>(app.jwt.sign(claims()));
    expect(decoded!.exp - decoded!.iat).toBe(24 * 3600);
  });
});

describe('error precedence 401 → 404 → 400 (SPEC, D-009)', () => {
  it('missing token wins over a malformed body', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/api/__test/protected',
      headers: { 'content-type': 'application/json' },
      payload: '{bad',
    });
    expectErrorShape(res, 401, 'unauthenticated');
  });

  it('a missing resource wins over a malformed body and a wrong Content-Type', async () => {
    let res = await app.inject({
      method: 'POST',
      url: `/api/__test/things/${randomUUID()}`,
      headers: { 'content-type': 'application/json' },
      payload: '{bad',
    });
    expectErrorShape(res, 404, 'not_found');
    res = await app.inject({
      method: 'POST',
      url: `/api/__test/things/${randomUUID()}`,
      headers: { 'content-type': 'text/plain' },
      payload: 'x',
    });
    expectErrorShape(res, 404, 'not_found');
  });

  it('a malformed id is a 404, not a 400 (D-008)', async () => {
    const res = await app.inject({ method: 'POST', url: '/api/__test/things/not-a-uuid', payload: { name: 'a' } });
    expectErrorShape(res, 404, 'not_found');
  });

  it('an existing resource then reports the body error', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/api/__test/things/00000000-0000-4000-8000-000000000001',
      headers: { 'content-type': 'application/json' },
      payload: '{bad',
    });
    expectErrorShape(res, 400, 'validation_error');
  });
});

describe('429 from the rate limiter', () => {
  it('returns 429 rate_limited in the standard shape once the per-IP limit is hit', async () => {
    const limited = await createTestApp({ config: { rateLimitPerMinute: 2 } });
    await limited.ready();
    try {
      await limited.inject({ method: 'GET', url: '/api/health' });
      await limited.inject({ method: 'GET', url: '/api/health' });
      const res = await limited.inject({ method: 'GET', url: '/api/health' });
      expectErrorShape(res, 429, 'rate_limited');
      expect(res.headers['retry-after']).toBeDefined();
    } finally {
      await limited.close();
    }
  });

  it('with the default limit, a burst from one IP above the old 20,000/min backstop gets no 429 (D-012)', async () => {
    const app = await createTestApp();
    await app.ready();
    try {
      // 50 concurrent clients, as in the latency benchmark (SPEC:347), on a route that needs no database.
      const statuses = new Map<number, number>();
      for (let batch = 0; batch < 420; batch++) {
        const results = await Promise.all(
          Array.from({ length: 50 }, () => app.inject({ method: 'GET', url: '/api/events?org=x' })),
        );
        for (const r of results) statuses.set(r.statusCode, (statuses.get(r.statusCode) ?? 0) + 1);
      }
      expect(Object.fromEntries(statuses)).toEqual({ 200: 21_000 });
    } finally {
      await app.close();
    }
  }, 60_000);
});
