import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { AppError } from '../src/lib/errors.js';
import { decodeCursor, encodeCursor, parseLimit, toPage } from '../src/lib/pagination.js';

const SECRET = 's'.repeat(43);
const position = { t: '2026-12-05 15:00:00.123456+00', id: randomUUID() };

function expect400(fn: () => unknown) {
  try {
    fn();
  } catch (err) {
    expect(err).toBeInstanceOf(AppError);
    expect((err as AppError).statusCode).toBe(400);
    expect((err as AppError).code).toBe('validation_error');
    return;
  }
  throw new Error('expected a 400');
}

describe('parseLimit', () => {
  it('defaults to 50', () => expect(parseLimit(undefined)).toBe(50));
  it('accepts 1 and 100', () => {
    expect(parseLimit('1')).toBe(1);
    expect(parseLimit('100')).toBe(100);
  });
  it('clamps values over 100 to 100', () => {
    expect(parseLimit('101')).toBe(100);
    expect(parseLimit('99999999999999999999999')).toBe(100);
  });
  it('rejects 0, negatives, decimals, text, empty and repeated params with 400', () => {
    for (const bad of ['0', '-1', '1.5', 'abc', '', ' 5', '1e2', ['5', '6']]) expect400(() => parseLimit(bad));
  });
});

describe('cursors', () => {
  it('round-trips a position for the same list', () => {
    const c = encodeCursor(SECRET, 'events:public', position);
    expect(decodeCursor(SECRET, 'events:public', c)).toEqual(position);
  });

  it('is undefined (first page) when absent', () => {
    expect(decodeCursor(SECRET, 'events:public', undefined)).toBeUndefined();
  });

  it('rejects a cursor issued for another list', () => {
    const c = encodeCursor(SECRET, 'org:a:orders', position);
    expect400(() => decodeCursor(SECRET, 'org:b:orders', c));
  });

  it('rejects a cursor signed with another secret', () => {
    const c = encodeCursor('x'.repeat(43), 'events:public', position);
    expect400(() => decodeCursor(SECRET, 'events:public', c));
  });

  it('rejects a tampered payload', () => {
    const [, mac] = encodeCursor(SECRET, 'events:public', position).split('.');
    const forged = Buffer.from(JSON.stringify(['1970-01-01', position.id])).toString('base64url');
    expect400(() => decodeCursor(SECRET, 'events:public', `${forged}.${mac}`));
  });

  it('rejects variants of a real cursor that decode to the same signature bytes', () => {
    const c = encodeCursor(SECRET, 'events:public', position);
    const [payload, mac] = c.split('.') as [string, string];
    // A 32-byte HMAC is 43 base64url chars; the last one carries 2 unused bits, so a neighbouring char decodes alike.
    const B64URL = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
    const sibling = mac.slice(0, -1) + B64URL[B64URL.indexOf(mac.at(-1)!) ^ 1];
    expect(Buffer.from(sibling, 'base64url').equals(Buffer.from(mac, 'base64url'))).toBe(true);
    for (const variant of [`${mac}!`, `${mac}=`, ` ${mac}`, sibling]) {
      expect400(() => decodeCursor(SECRET, 'events:public', `${payload}.${variant}`));
    }
    expect(decodeCursor(SECRET, 'events:public', c)).toEqual(position);
  });

  it('rejects garbage', () => {
    for (const bad of ['', 'abc', 'a.b', 'a.b.c', 'x'.repeat(600), ['a', 'b']]) {
      expect400(() => decodeCursor(SECRET, 'events:public', bad));
    }
  });
});

describe('toPage', () => {
  const rows = [1, 2, 3].map((n) => ({ n, t: `2026-12-05 15:00:0${n}+00`, id: randomUUID() }));
  const pos = (r: (typeof rows)[number]) => ({ t: r.t, id: r.id });

  it('returns next_cursor pointing after the last item when there are more rows', () => {
    const page = toPage(rows, 2, SECRET, 'l', pos, (r) => r.n);
    expect(page.items).toEqual([1, 2]);
    expect(decodeCursor(SECRET, 'l', page.next_cursor)).toEqual(pos(rows[1]!));
  });

  it('returns next_cursor null on the last page', () => {
    expect(toPage(rows, 3, SECRET, 'l', pos, (r) => r.n)).toEqual({ items: [1, 2, 3], next_cursor: null });
    expect(toPage([], 3, SECRET, 'l', pos, (r) => r.n)).toEqual({ items: [], next_cursor: null });
  });
});
