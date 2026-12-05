import jwt from '@fastify/jwt';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import fp from 'fastify-plugin';
import { pool } from '../db/pool.js';
import { errors } from '../lib/errors.js';
import { isUuid } from '../lib/ids.js';
import { isSessionActive } from '../modules/auth/repo.js';

export const TOKEN_TTL_SECONDS = 24 * 3600; // SPEC:146: tokens expire after 24 hours (D-005)

export type TokenClaims = { sub: string; jti: string };

declare module '@fastify/jwt' {
  interface FastifyJWT {
    payload: TokenClaims;
    user: TokenClaims;
  }
}

async function authPlugin(app: FastifyInstance, opts: { secret: string }) {
  await app.register(jwt, {
    secret: opts.secret,
    sign: { algorithm: 'HS256', expiresIn: TOKEN_TTL_SECONDS },
    verify: { algorithms: ['HS256'] }, // pins the algorithm: alg "none" and others are rejected
  });
}

export const auth = fp(authPlugin, { name: 'auth' });

/**
 * onRequest hook for protected routes: any missing/invalid/expired token → 401 unauthenticated.
 * A valid signature is not enough: the token's session (`jti`) must exist for that user, not be revoked by logout
 * and not be past its 24 h expiry in database time (D-005).
 */
export async function requireAuth(request: FastifyRequest): Promise<void> {
  try {
    await request.jwtVerify();
  } catch {
    throw errors.unauthenticated();
  }
  const { sub, jti } = request.user ?? {};
  if (!isUuid(sub) || !isUuid(jti) || !(await isSessionActive(pool, jti, sub))) {
    throw errors.unauthenticated();
  }
}
