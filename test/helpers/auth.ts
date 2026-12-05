import { randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';

export type TestUser = { id: string; email: string; name: string; created_at: string };

export const TEST_PASSWORD = 'correct horse battery';

export function uniqueEmail(prefix = 'user'): string {
  return `${prefix}-${randomUUID()}@example.com`;
}

/** Registers a user through the API and returns `{ user, token, password }`. */
export async function createUser(
  app: FastifyInstance,
  overrides: Partial<{ email: string; password: string; name: string }> = {},
): Promise<{ user: TestUser; token: string; password: string }> {
  const body = { email: uniqueEmail(), password: TEST_PASSWORD, name: 'Test User', ...overrides };
  const res = await app.inject({ method: 'POST', url: '/api/auth/register', payload: body });
  if (res.statusCode !== 201) throw new Error(`createUser failed: ${res.statusCode} ${res.body}`);
  const json = res.json() as { user: TestUser; token: string };
  return { ...json, password: body.password };
}
