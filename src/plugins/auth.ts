import jwt from '@fastify/jwt';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import fp from 'fastify-plugin';
import { errors } from '../lib/errors.js';

export const TOKEN_TTL = '24h'; // SPEC: tokens expire after 24 hours (D-005)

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
    sign: { algorithm: 'HS256', expiresIn: TOKEN_TTL },
    verify: { algorithms: ['HS256'] }, // pins the algorithm: alg "none" and others are rejected
  });
}

export const auth = fp(authPlugin, { name: 'auth' });

/**
 * onRequest hook for protected routes: any missing/invalid/expired token → 401 unauthenticated.
 * The sessions-table check (revoked on logout, D-005) is added with the auth slice.
 */
export async function requireAuth(request: FastifyRequest): Promise<void> {
  try {
    await request.jwtVerify();
  } catch {
    throw errors.unauthenticated();
  }
}
