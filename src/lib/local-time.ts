// Wall-clock ↔ UTC conversion for event times (SPEC:168–175, D-021), with Intl only (no tz library).

/** `YYYY-MM-DDTHH:mm` or `YYYY-MM-DDTHH:mm:ss`; no offset, no `Z`, no fractions (D-021). */
const LOCAL_RE = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2}))?$/;

/**
 * IANA-style names only: `Area/Location`, `UTC`, `Etc/GMT+5`. Intl also accepts offsets such as `+05:00`, which are
 * not IANA names, so those are rejected here (D-058).
 */
const TZ_RE = /^[A-Za-z][A-Za-z0-9_+-]*(?:\/[A-Za-z0-9_+-]+)*$/;
export const MAX_TZ_LENGTH = 64;

/**
 * Every timestamp the API returns is a 4-digit-year ISO string (SPEC:36), so an instant is accepted only if its UTC year
 * is 0001–9999 (D-058). 9999-12-31 in UTC−12 is year 10000 in UTC, which toISOString would write as "+010000-...".
 */
export const MIN_UTC_MS = Date.parse('0001-01-01T00:00:00.000Z');
export const MAX_UTC_MS = Date.parse('9999-12-31T23:59:59.999Z');
export const YEAR_RANGE_MSG = 'must fall between the years 0001 and 9999 in UTC';

export function isRepresentable(epochMs: number): boolean {
  return epochMs >= MIN_UTC_MS && epochMs <= MAX_UTC_MS;
}

type Parts = { y: number; mo: number; d: number; h: number; mi: number; s: number };

// One formatter per canonical zone. Keyed by Intl's canonical name, so case variants of a name share an entry and the
// cache stays bounded by the number of zones Intl knows.
const formatters = new Map<string, Intl.DateTimeFormat>();

function formatterFor(timeZone: string): Intl.DateTimeFormat | undefined {
  if (timeZone.length > MAX_TZ_LENGTH || !TZ_RE.test(timeZone)) return undefined;
  let probe: Intl.DateTimeFormat;
  try {
    probe = new Intl.DateTimeFormat('en-US', { timeZone });
  } catch {
    return undefined;
  }
  const canonical = probe.resolvedOptions().timeZone;
  let f = formatters.get(canonical);
  if (!f) {
    f = new Intl.DateTimeFormat('en-US', {
      timeZone: canonical,
      hourCycle: 'h23',
      era: 'short',
      year: 'numeric',
      month: 'numeric',
      day: 'numeric',
      hour: 'numeric',
      minute: 'numeric',
      second: 'numeric',
    });
    formatters.set(canonical, f);
  }
  return f;
}

export function isValidTimeZone(timeZone: string): boolean {
  return formatterFor(timeZone) !== undefined;
}

/**
 * The name to store (D-058): Intl's canonical spelling when the input is the same name in another casing
 * (`america/toronto` → `America/Toronto`), otherwise the name as sent (aliases such as `US/Eastern` are kept).
 * Undefined if the zone isn't valid.
 */
export function normalizeTimeZone(timeZone: string): string | undefined {
  const f = formatterFor(timeZone);
  if (!f) return undefined;
  const canonical = f.resolvedOptions().timeZone;
  return canonical.toLowerCase() === timeZone.toLowerCase() ? canonical : timeZone;
}

/** The epoch ms these parts would have if they were UTC. Works for every year (Date.UTC maps 0–99 to 1900s). */
function partsAsUtc(p: Parts): number {
  const d = new Date(0);
  d.setUTCFullYear(p.y, p.mo - 1, p.d);
  d.setUTCHours(p.h, p.mi, p.s, 0);
  return d.getTime();
}

function wallParts(f: Intl.DateTimeFormat, epochMs: number): Parts {
  const out: Record<string, string> = {};
  for (const part of f.formatToParts(epochMs)) out[part.type] = part.value;
  const year = Number(out.year);
  return {
    y: out.era === 'BC' || out.era === 'B' ? 1 - year : year,
    mo: Number(out.month),
    d: Number(out.day),
    h: Number(out.hour),
    mi: Number(out.minute),
    s: Number(out.second),
  };
}

/** Parses a wall-clock string; undefined if the shape or the calendar date is wrong (e.g. Feb 30, 24:00). */
export function parseLocal(value: string): Parts | undefined {
  const m = LOCAL_RE.exec(value);
  if (!m) return undefined;
  const p: Parts = {
    y: Number(m[1]),
    mo: Number(m[2]),
    d: Number(m[3]),
    h: Number(m[4]),
    mi: Number(m[5]),
    s: m[6] === undefined ? 0 : Number(m[6]),
  };
  if (p.y < 1 || p.mo < 1 || p.mo > 12 || p.d < 1 || p.h > 23 || p.mi > 59 || p.s > 59) return undefined;
  const check = new Date(partsAsUtc(p));
  if (check.getUTCDate() !== p.d || check.getUTCMonth() !== p.mo - 1) return undefined;
  return p;
}

const pad = (n: number, w = 2) => String(n).padStart(w, '0');

/** Echo format (D-021): seconds are shown only when they aren't 0. */
export function formatLocal(p: Parts): string {
  const base = `${pad(p.y, 4)}-${pad(p.mo)}-${pad(p.d)}T${pad(p.h)}:${pad(p.mi)}`;
  return p.s === 0 ? base : `${base}:${pad(p.s)}`;
}

const DAY_MS = 86_400_000;

/**
 * The UTC instant of a wall-clock time in a zone. Candidates come from the zone's offsets a day either side (no
 * zone changes offset twice within two days); each is kept only if it maps back to the same wall time.
 * None → the time falls in a DST gap → 'gap'. Two → DST overlap → the earlier one (SPEC:173–174).
 * Throws if the zone is invalid: validate it first with isValidTimeZone.
 */
export function localToUtc(p: Parts, timeZone: string): Date | 'gap' {
  const f = formatterFor(timeZone);
  if (!f) throw new Error(`invalid time zone: ${timeZone}`);
  const target = partsAsUtc(p);
  const offsets = new Set([target - DAY_MS, target, target + DAY_MS].map((t) => partsAsUtc(wallParts(f, t)) - t));
  const matches = [...offsets]
    .map((offset) => target - offset)
    .filter((candidate) => partsAsUtc(wallParts(f, candidate)) === target)
    .sort((a, b) => a - b);
  return matches.length > 0 ? new Date(matches[0]!) : 'gap';
}
