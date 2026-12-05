import type { FastifyInstance } from 'fastify';
import { buildApp, type BuildAppOptions } from '../../src/app.js';

/** Builds a fresh app for a test file. Register extra test-only routes before calling `app.ready()`. */
export async function createTestApp(opts: BuildAppOptions = {}): Promise<FastifyInstance> {
  return buildApp(opts);
}

export function authHeader(token: string): Record<string, string> {
  return { authorization: `Bearer ${token}` };
}
