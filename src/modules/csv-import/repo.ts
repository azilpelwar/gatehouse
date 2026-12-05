import type { Db } from '../../db/pool.js';

/**
 * The event's ticket types named in `names` (already trimmed), matched case-insensitively the way names are kept
 * unique (lower(name), D-024). Returns lower(input name) → type id; names with no type are absent.
 */
export async function resolveTypeNames(db: Db, eventId: string, names: string[]): Promise<Map<string, string>> {
  if (names.length === 0) return new Map();
  const { rows } = await db.query<{ key: string; id: string }>(
    `SELECT x.name AS key, t.id
       FROM unnest($2::text[]) AS x(name)
       JOIN ticket_types t ON t.event_id = $1 AND lower(t.name) = lower(x.name)`,
    [eventId, names],
  );
  return new Map(rows.map((r) => [r.key, r.id]));
}

export type NewComp = { ticket_type_id: string; holder_email: string; holder_name: string; code: string };

/**
 * Comp tickets (D-080): no order (`order_id` NULL), price 0, status `valid` by default, one holder per ticket.
 * Chunked like orders' insertTickets so each statement stays small; an import has at most 1,000 rows.
 */
export async function insertComps(db: Db, eventId: string, comps: NewComp[]): Promise<void> {
  for (let start = 0; start < comps.length; start += COMP_INSERT_CHUNK) {
    const chunk = comps.slice(start, start + COMP_INSERT_CHUNK);
    await db.query(
      `INSERT INTO tickets (order_id, event_id, ticket_type_id, holder_email, holder_name, code, price_cents)
       SELECT NULL, $1, x.tt, x.email, x.name, x.code, 0
         FROM unnest($2::uuid[], $3::text[], $4::text[], $5::text[]) WITH ORDINALITY AS x(tt, email, name, code, n)
        ORDER BY x.n`,
      [
        eventId,
        chunk.map((c) => c.ticket_type_id),
        chunk.map((c) => c.holder_email),
        chunk.map((c) => c.holder_name),
        chunk.map((c) => c.code),
      ],
    );
  }
}

const COMP_INSERT_CHUNK = 1000;
