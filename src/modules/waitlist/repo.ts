import type { Db } from '../../db/pool.js';

// SQL only for `waitlist_entries` (migrations/014_waitlist.sql). Every write here runs while the caller holds the
// ticket type's L3 row lock (docs/ARCHITECTURE.md "Lock order"), so `seq` order is commit order (D-036).

/** Whether the user is on the type's list. Caller holds L3 on the type. */
export async function isOnList(db: Db, ticketTypeId: string, userId: string): Promise<boolean> {
  const { rows } = await db.query('SELECT 1 FROM waitlist_entries WHERE ticket_type_id = $1 AND user_id = $2', [
    ticketTypeId,
    userId,
  ]);
  return rows.length > 0;
}

/**
 * L6 insert, then the position at commit: 1 + entries of the type with a smaller `seq`. Caller holds L3 on the type,
 * so every earlier join has committed and nobody can join in between. Throws pg 23505 on
 * `waitlist_entries_one_per_user` for a duplicate.
 */
export async function insertEntry(db: Db, ticketTypeId: string, userId: string): Promise<number> {
  const { rows } = await db.query<{ position: number }>(
    `WITH ins AS (
       INSERT INTO waitlist_entries (ticket_type_id, user_id) VALUES ($1, $2) RETURNING seq
     )
     SELECT 1 + (SELECT count(*) FROM waitlist_entries w WHERE w.ticket_type_id = $1 AND w.seq < ins.seq)::int
            AS position
       FROM ins`,
    [ticketTypeId, userId],
  );
  return rows[0]!.position;
}

/** L6 delete of the user's entry. True if there was one. Caller holds L3 on the type. */
export async function deleteEntry(db: Db, ticketTypeId: string, userId: string): Promise<boolean> {
  const { rowCount } = await db.query('DELETE FROM waitlist_entries WHERE ticket_type_id = $1 AND user_id = $2', [
    ticketTypeId,
    userId,
  ]);
  return (rowCount ?? 0) > 0;
}

/**
 * The user's position on the list of a type of a published event; undefined if the event isn't published, the type
 * isn't the event's, or the user isn't on the list. One unlocked statement, one snapshot.
 */
export async function findPosition(
  db: Db,
  eventId: string,
  ticketTypeId: string,
  userId: string,
): Promise<number | undefined> {
  const { rows } = await db.query<{ position: number }>(
    `SELECT 1 + (SELECT count(*) FROM waitlist_entries o
                  WHERE o.ticket_type_id = w.ticket_type_id AND o.seq < w.seq)::int AS position
       FROM waitlist_entries w
       JOIN ticket_types t ON t.id = w.ticket_type_id
       JOIN events e ON e.id = t.event_id
      WHERE w.ticket_type_id = $2 AND w.user_id = $3 AND t.event_id = $1 AND e.status = 'published'`,
    [eventId, ticketTypeId, userId],
  );
  return rows[0]?.position;
}

// ---- Promotion ----

export type HeadEntry = { id: string; user_id: string };

/** L6: the first `limit` entries of the type by `seq`, locked. Caller holds L3 on the type. */
export async function lockHead(db: Db, ticketTypeId: string, limit: number): Promise<HeadEntry[]> {
  const { rows } = await db.query<HeadEntry>(
    `SELECT id, user_id FROM waitlist_entries WHERE ticket_type_id = $1 ORDER BY seq LIMIT $2 FOR UPDATE`,
    [ticketTypeId, limit],
  );
  return rows;
}

/** Deletes entries the caller holds at L6. */
export async function deleteEntries(db: Db, ids: string[]): Promise<void> {
  if (ids.length === 0) return;
  await db.query('DELETE FROM waitlist_entries WHERE id = ANY ($1::uuid[])', [ids]);
}

/** What a promotion needs from each type: its current price and its event (rows already held at L3, no new lock). */
export type PromotionTypeRow = { id: string; event_id: string; org_id: string; price_cents: number };

export async function readPromotionTypes(db: Db, ids: string[]): Promise<PromotionTypeRow[]> {
  const { rows } = await db.query<PromotionTypeRow>(
    `SELECT t.id, t.event_id, e.org_id, t.price_cents
       FROM ticket_types t JOIN events e ON e.id = t.event_id
      WHERE t.id = ANY ($1::uuid[]) ORDER BY t.id`,
    [ids],
  );
  return rows;
}

/**
 * People waiting per ticket type, read without locks (inline expiry phase 1, D-077). Types nobody waits for are
 * absent. Only sizes how many overdue holds to discover; the counts that matter are re-read under the L3 locks.
 */
export async function countWaiting(db: Db, ticketTypeIds: string[]): Promise<Map<string, number>> {
  if (ticketTypeIds.length === 0) return new Map();
  const { rows } = await db.query<{ ticket_type_id: string; n: number }>(
    `SELECT ticket_type_id, count(*)::int AS n FROM waitlist_entries
      WHERE ticket_type_id = ANY ($1::uuid[]) GROUP BY ticket_type_id`,
    [ticketTypeIds],
  );
  return new Map(rows.map((r) => [r.ticket_type_id, r.n]));
}
