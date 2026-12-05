import { pool, withTransaction } from '../../db/pool.js';
import { AppError, errors } from '../../lib/errors.js';
import type { OrgMember } from '../../plugins/org-access.js';
import { lockEventAsMember } from '../events/service.js';
import { type CoverType, detectCoverType } from './image.js';
import * as repo from './repo.js';

/**
 * The image type from the file's bytes only, never the filename or part Content-Type (SPEC:312, D-043): a complete,
 * well-formed PNG or JPEG (D-081). Anything else, including an empty, signature-only or truncated file → 400
 * unsupported_media_type.
 */
export function sniffCoverType(data: Buffer): CoverType {
  const type = detectCoverType(data);
  if (!type) throw new AppError(400, 'unsupported_media_type', 'file: must be a complete PNG or JPEG image');
  return type;
}

export const coverUrl = (eventId: string) => `/api/events/${eventId}/cover`;

/**
 * L2 event share lock (re-checks membership and team coverage under lock → 404, D-059) → 409 event_cancelled
 * (drafts allowed, D-039) → upsert. The caller has already sniffed the type (400 before 409, D-081).
 */
export async function putCover(
  caller: OrgMember,
  eventId: string,
  contentType: CoverType,
  data: Buffer,
): Promise<{ cover_url: string }> {
  await withTransaction(async (client) => {
    const { event } = await lockEventAsMember(client, caller, eventId, 'share');
    if (event.status === 'cancelled') {
      throw errors.conflict('event_cancelled', 'This event is cancelled and can no longer be changed');
    }
    await repo.upsertCover(client, eventId, contentType, data);
  });
  return { cover_url: coverUrl(eventId) };
}

/** Public: only a published event's cover (D-081); anything else → 404. */
export async function getPublicCover(eventId: string) {
  const cover = await repo.findPublishedCover(pool, eventId);
  if (!cover) throw errors.notFound('Cover not found');
  return cover;
}
