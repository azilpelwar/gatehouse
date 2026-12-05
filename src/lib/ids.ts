import { errors } from './errors.js';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function isUuid(value: unknown): value is string {
  return typeof value === 'string' && UUID_RE.test(value);
}

/** Path ids are opaque: anything that isn't a UUID is a resource that doesn't exist → 404 (D-008). */
export function parseId(value: unknown, what = 'Resource'): string {
  if (!isUuid(value)) throw errors.notFound(`${what} not found`);
  return value.toLowerCase();
}

/** Sort ids before locking rows, so every transaction locks in the same order (D-049). */
export function sortedIds(ids: Iterable<string>): string[] {
  return [...new Set(ids)].sort();
}
