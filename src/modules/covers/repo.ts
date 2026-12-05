import type { Db } from '../../db/pool.js';
import type { CoverType } from './image.js';

/** One row per event: a new upload replaces the old one (SPEC:314). Parallel upserts all succeed, one row wins. */
export async function upsertCover(db: Db, eventId: string, contentType: CoverType, data: Buffer): Promise<void> {
  await db.query(
    `INSERT INTO event_covers (event_id, content_type, data) VALUES ($1, $2, $3)
     ON CONFLICT (event_id) DO UPDATE
       SET content_type = EXCLUDED.content_type, data = EXCLUDED.data, updated_at = clock_timestamp()`,
    [eventId, contentType, data],
  );
}

/** The cover of a published event; undefined for drafts, cancelled events and events with no cover (D-081). */
export async function findPublishedCover(
  db: Db,
  eventId: string,
): Promise<{ content_type: CoverType; data: Buffer } | undefined> {
  const { rows } = await db.query<{ content_type: CoverType; data: Buffer }>(
    `SELECT c.content_type, c.data
       FROM events e JOIN event_covers c ON c.event_id = e.id
      WHERE e.id = $1 AND e.status = 'published'`,
    [eventId],
  );
  return rows[0];
}
