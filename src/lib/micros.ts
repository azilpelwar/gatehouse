// Timestamps kept to Postgres precision (microseconds). JS Date only holds milliseconds, so a value such as
// `2027-01-01T00:00:00.0001Z` would be rounded if it passed through a Date. Used for ticket-type sales bounds (D-058).

import { isRepresentable } from './local-time.js';

/** ISO 8601 with seconds, up to 6 fraction digits, and `Z` or `±HH:mm`. */
const ISO_OFFSET_RE = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})(?:\.(\d{1,6}))?(Z|[+-]\d{2}:\d{2})$/;

export type ParsedMicros = { ok: true; us: bigint } | { ok: false; message: string };

/**
 * Microseconds since the epoch, exactly. The text must already have passed zod's ISO check (which validates the
 * calendar and offset ranges); this adds the precision and year limits.
 */
export function parseIsoMicros(text: string): ParsedMicros {
  const m = ISO_OFFSET_RE.exec(text);
  if (!m) return { ok: false, message: 'must have seconds, at most 6 fraction digits, and Z or ±HH:mm' };
  const wholeSecondMs = Date.parse(`${m[1]}${m[3]}`);
  if (Number.isNaN(wholeSecondMs)) return { ok: false, message: 'must be a valid timestamp' };
  const fraction = BigInt((m[2] ?? '').padEnd(6, '0'));
  const us = BigInt(wholeSecondMs) * 1000n + fraction;
  if (!isRepresentable(Number(floorDiv(us, 1000n))))
    return { ok: false, message: 'must fall between the years 0001 and 9999 in UTC' };
  return { ok: true, us };
}

function floorDiv(a: bigint, b: bigint): bigint {
  const q = a / b;
  return a % b !== 0n && a < 0n ? q - 1n : q;
}

/**
 * UTC ISO string: `.sssZ` like every other timestamp, or `.ssssssZ` when there are sub-millisecond digits, so a
 * stored value is never shown rounded. Also the form passed to Postgres (`$n::timestamptz`), which keeps it exact.
 */
export function formatMicros(us: bigint): string {
  const ms = floorDiv(us, 1000n);
  const sub = us - ms * 1000n;
  const base = new Date(Number(ms)).toISOString();
  return sub === 0n ? base : `${base.slice(0, -1)}${sub.toString().padStart(3, '0')}Z`;
}

/** SQL expression giving a timestamptz column as epoch microseconds, read back as text: `${epochMicrosSql('x')}`. */
export const epochMicrosSql = (column: string) => `(extract(epoch FROM ${column}) * 1000000)::bigint::text`;
