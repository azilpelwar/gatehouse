import { createHmac, timingSafeEqual } from 'node:crypto';
import { errors } from './errors.js';
import { isUuid } from './ids.js';

// SPEC "Pagination" + D-003: default 50, over 100 → 100, under 1 or not an integer → 400.
export const DEFAULT_LIMIT = 50;
export const MAX_LIMIT = 100;

export function parseLimit(raw: unknown): number {
  if (raw === undefined) return DEFAULT_LIMIT;
  if (typeof raw !== 'string' || !/^\d+$/.test(raw)) {
    throw errors.validation('limit: must be an integer between 1 and 100');
  }
  const n = Number(raw);
  if (n < 1) throw errors.validation('limit: must be an integer between 1 and 100');
  return Math.min(n, MAX_LIMIT);
}

/** Position after the last item of a page. `t` is created_at as text from Postgres (full microsecond precision). */
export type CursorPosition = { t: string; id: string };

function sign(secret: string, scope: string, payload: string): Buffer {
  return createHmac('sha256', secret).update(`${scope}\n${payload}`).digest();
}

/**
 * Opaque cursor: base64url(JSON position) + "." + HMAC(scope, payload). `scope` names the list
 * (e.g. `org:<id>:orders`), so a cursor issued for one list is rejected by every other list (D-003).
 */
export function encodeCursor(secret: string, scope: string, position: CursorPosition): string {
  const payload = Buffer.from(JSON.stringify([position.t, position.id])).toString('base64url');
  return `${payload}.${sign(secret, scope, payload).toString('base64url')}`;
}

/** undefined → first page. Anything this server did not issue for this list → 400. */
export function decodeCursor(secret: string, scope: string, raw: unknown): CursorPosition | undefined {
  if (raw === undefined) return undefined;
  const invalid = () => errors.validation('cursor: invalid cursor');
  if (typeof raw !== 'string' || raw.length > 512) throw invalid();
  const [payload, mac, extra] = raw.split('.');
  if (!payload || !mac || extra !== undefined) throw invalid();
  // Only canonical base64url, exactly as encodeCursor writes it: same alphabet, no padding, and the payload must
  // re-encode to the same text (the signature check below covers the MAC the same way).
  if (!/^[A-Za-z0-9_-]+$/.test(payload) || Buffer.from(payload, 'base64url').toString('base64url') !== payload) {
    throw invalid();
  }
  // Compare the signature as the exact string we issued. Decoding it first would accept variants: Node's base64url
  // decoder ignores stray characters ('!', '=') and the unused low bits of the last character, so several strings
  // decode to the same bytes and a cursor the server never issued would pass.
  const expected = Buffer.from(sign(secret, scope, payload).toString('base64url'));
  const given = Buffer.from(mac);
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) throw invalid();
  let decoded: unknown;
  try {
    decoded = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
  } catch {
    throw invalid();
  }
  if (!Array.isArray(decoded) || decoded.length !== 2) throw invalid();
  const [t, id] = decoded as unknown[];
  if (typeof t !== 'string' || Number.isNaN(Date.parse(t)) || !isUuid(id)) throw invalid();
  return { t, id };
}

export type Page<T> = { items: T[]; next_cursor: string | null };

/**
 * Repos fetch `limit + 1` rows ordered (created_at ASC, id ASC); the extra row only signals that a next page exists.
 * `position` returns the row's created_at as Postgres text (`created_at::text`) and its id.
 */
export function toPage<R, T>(
  rows: R[],
  limit: number,
  secret: string,
  scope: string,
  position: (row: R) => CursorPosition,
  map: (row: R) => T,
): Page<T> {
  const pageRows = rows.slice(0, limit);
  const last = pageRows[pageRows.length - 1];
  return {
    items: pageRows.map(map),
    next_cursor: rows.length > limit && last ? encodeCursor(secret, scope, position(last)) : null,
  };
}
