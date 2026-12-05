import type { Db } from '../../db/pool.js';
import type { CursorPosition } from '../../lib/pagination.js';
import type { TicketListRow, TicketRow } from '../orders/repo.js';
import type { TicketStatus } from '../orders/schema.js';

// SQL only. Codes are selected so rows match TicketRow, but org views map them with toTicket(row, false) (D-030).
const TICKET_COLS = `t.id, t.order_id, t.event_id, t.ticket_type_id, t.holder_email, t.holder_name, t.code, t.status,
  t.checked_in_at, t.created_at`;

/**
 * L5 (docs/ARCHITECTURE.md lock order): the conditional UPDATE is the check-in. Concurrent scans of one code queue on
 * the row lock; after the winner commits the others re-check `status = 'valid'`, match nothing and get undefined.
 */
export async function checkInValidTicket(db: Db, eventId: string, code: string): Promise<TicketRow | undefined> {
  const { rows } = await db.query<TicketRow>(
    `UPDATE tickets t SET status = 'checked_in', checked_in_at = clock_timestamp()
      WHERE t.code = $1 AND t.event_id = $2 AND t.status = 'valid'
      RETURNING ${TICKET_COLS}`,
    [code, eventId],
  );
  return rows[0];
}

/** Status of the ticket with this code in this event; undefined for an unknown code or another event's code. */
export async function findTicketStatus(db: Db, eventId: string, code: string): Promise<TicketStatus | undefined> {
  const { rows } = await db.query<{ status: TicketStatus }>(
    'SELECT status FROM tickets WHERE code = $1 AND event_id = $2',
    [code, eventId],
  );
  return rows[0]?.status;
}

/** `\`, `%` and `_` escaped for `ILIKE ... ESCAPE '\'`, so the pattern is a literal substring (D-041). */
export function likeSubstring(q: string): string {
  return `%${q.replace(/[\\%_]/g, (ch) => `\\${ch}`)}%`;
}

/**
 * Keyset page of the event's tickets, every status, oldest first (created_at, id). `q`: case-insensitive literal
 * substring of holder_name or holder_email. Pass `limit + 1` to detect a next page.
 */
export async function listAttendees(
  db: Db,
  eventId: string,
  q: string | undefined,
  limit: number,
  after: CursorPosition | undefined,
): Promise<TicketListRow[]> {
  const params: unknown[] = [eventId, limit];
  let where = 't.event_id = $1';
  if (q !== undefined && q !== '') {
    params.push(likeSubstring(q));
    const p = `$${params.length}`;
    where += ` AND (t.holder_name ILIKE ${p} ESCAPE '\\' OR t.holder_email ILIKE ${p} ESCAPE '\\')`;
  }
  if (after) {
    params.push(after.t, after.id);
    where += ` AND (t.created_at, t.id) > ($${params.length - 1}::timestamptz, $${params.length}::uuid)`;
  }
  const { rows } = await db.query<TicketListRow>(
    `SELECT ${TICKET_COLS}, t.created_at::text AS t FROM tickets t
      WHERE ${where}
      ORDER BY t.created_at, t.id
      LIMIT $2`,
    params,
  );
  return rows;
}

export type ExportRow = {
  id: string;
  holder_email: string;
  holder_name: string;
  ticket_type: string;
  status: TicketStatus;
  checked_in_at: Date | null;
  /** created_at as Postgres text: the keyset position. */
  t: string;
};

/** One batch of the CSV export, oldest first, with the ticket type's name. No codes (D-030). */
export async function exportBatch(
  db: Db,
  eventId: string,
  limit: number,
  after: CursorPosition | undefined,
): Promise<ExportRow[]> {
  const select = `SELECT t.id, t.holder_email, t.holder_name, tt.name AS ticket_type, t.status, t.checked_in_at,
                         t.created_at::text AS t
                    FROM tickets t JOIN ticket_types tt ON tt.id = t.ticket_type_id
                   WHERE t.event_id = $1`;
  const order = 'ORDER BY t.created_at, t.id LIMIT $2';
  const { rows } = after
    ? await db.query<ExportRow>(`${select} AND (t.created_at, t.id) > ($3::timestamptz, $4::uuid) ${order}`, [
        eventId,
        limit,
        after.t,
        after.id,
      ])
    : await db.query<ExportRow>(`${select} ${order}`, [eventId, limit]);
  return rows;
}
