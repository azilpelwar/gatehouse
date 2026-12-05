import { pool, withTransaction } from '../../db/pool.js';
import { errors } from '../../lib/errors.js';
import type { CursorPosition } from '../../lib/pagination.js';
import type { OrgMember } from '../../plugins/org-access.js';
import { lockEventAsMember } from '../events/service.js';
import { toTicket, type Ticket } from '../orders/repo.js';
import { emit } from '../webhooks/service.js';
import { ATTENDEES_CSV_HEADER, csvRecord } from './csv.js';
import * as repo from './repo.js';

/** Rows fetched per query while building the CSV export. */
export const EXPORT_BATCH = 1000;

/**
 * Check-in (docs/ARCHITECTURE.md lock order "Check-in: L2 share → L5 conditional UPDATE"). The route already checked
 * the event is visible (404 before 400); here the event lock re-checks membership and team access (D-059, CR-1).
 * Exactly one of any number of concurrent scans matches `status = 'valid'`; the rest read the new status → 409.
 */
export async function checkIn(caller: OrgMember, eventId: string, code: string): Promise<Ticket> {
  return withTransaction(async (client) => {
    const { event } = await lockEventAsMember(client, caller, eventId, 'share');
    const row = await repo.checkInValidTicket(client, event.id, code);
    if (!row) {
      const status = await repo.findTicketStatus(client, event.id, code);
      if (status === undefined) throw errors.notFound('Ticket not found');
      if (status === 'void') throw errors.conflict('ticket_void', 'This ticket is void');
      throw errors.conflict('already_checked_in', 'This ticket is already checked in');
    }
    const ticket = toTicket(row, false); // D-030: no code in staff views or webhooks
    await emit(client, caller.orgId, event.id, 'ticket.checked_in', { ticket });
    return ticket;
  });
}

/** Visibility is checked by the route. Fetches `limit + 1` rows for toPage. */
export function listAttendees(
  eventId: string,
  q: string | undefined,
  limit: number,
  after: CursorPosition | undefined,
) {
  return repo.listAttendees(pool, eventId, q, limit + 1, after);
}

/**
 * The whole export as one string, read in keyset batches inside one read-only REPEATABLE READ transaction so every
 * batch sees the same snapshot (no ticket skipped or duplicated by concurrent writes). Visibility checked by the route.
 */
export async function exportAttendeesCsv(eventId: string): Promise<string> {
  return withTransaction(async (client) => {
    await client.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY');
    const parts: string[] = [csvRecord(ATTENDEES_CSV_HEADER)];
    let after: CursorPosition | undefined;
    for (;;) {
      const rows = await repo.exportBatch(client, eventId, EXPORT_BATCH, after);
      for (const r of rows) {
        parts.push(
          csvRecord([
            r.id,
            r.holder_email,
            r.holder_name,
            r.ticket_type,
            r.status,
            r.checked_in_at ? r.checked_in_at.toISOString() : '',
          ]),
        );
      }
      if (rows.length < EXPORT_BATCH) break;
      const last = rows[rows.length - 1]!;
      after = { t: last.t, id: last.id };
    }
    return parts.join('');
  });
}
