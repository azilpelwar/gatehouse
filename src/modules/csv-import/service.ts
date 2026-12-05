import { randomBytes } from 'node:crypto';
import { CommitThenThrow, withTransaction } from '../../db/pool.js';
import { errors } from '../../lib/errors.js';
import type { OrgMember } from '../../plugins/org-access.js';
import { email as emailSchema, registerBody } from '../auth/schema.js';
import { lockEventAsMember } from '../events/service.js';
import { lockTypesExpiringOverdue } from '../orders/service.js';
import * as ordersRepo from '../orders/repo.js';
import { decodeUtf8, parseCsv } from './csv.js';
import * as repo from './repo.js';

/** SPEC:303: more than 1,000 data rows → 413. */
export const MAX_IMPORT_ROWS = 1000;

const REQUIRED = ['email', 'name', 'ticket_type'] as const;

/** Holder name: the same rules as a registering user's name (trimmed, 1–200, no NUL). */
const nameSchema = registerBody.shape.name;

export type RowError = { row: number; reason: string };
/** A row that passed every check that needs no database; `typeName` is trimmed and still to be resolved. */
export type CandidateRow = { row: number; email: string; name: string; typeName: string };
export type ParsedImport = { candidates: CandidateRow[]; errors: RowError[] };

/**
 * Everything before the transaction, in D-080's order: UTF-8 → CSV → header (400) → > 1,000 non-blank data rows (413)
 * → per-row checks. Row numbers count non-blank data records from 1. Reasons, first failing wins:
 * `malformed row` (bad quoting with an unambiguous end, D-080), `wrong number of columns`, `invalid characters` (NUL), `invalid email`, `name is required`, `name too long`;
 * `unknown ticket type` is decided under the event lock (importComps).
 */
export function parseImport(data: Buffer): ParsedImport {
  const records = parseCsv(decodeUtf8(data)).filter((r) => !r.blank);
  const [header, ...rows] = records;
  if (!header) throw errors.validation('file: header row is required (email, name, ticket_type)');
  if (header.malformed) throw errors.validation('file: malformed CSV in the header row');

  const cells = header.fields.map((c) => c.trim().toLowerCase());
  const index = {} as Record<(typeof REQUIRED)[number], number>;
  for (const col of REQUIRED) {
    const at = cells.indexOf(col);
    if (at < 0) throw errors.validation(`file: header must contain an "${col}" column`);
    if (cells.indexOf(col, at + 1) >= 0) throw errors.validation(`file: header has "${col}" more than once`);
    index[col] = at;
  }

  if (rows.length > MAX_IMPORT_ROWS) {
    throw errors.payloadTooLarge(`file: more than ${MAX_IMPORT_ROWS} data rows`);
  }

  const candidates: CandidateRow[] = [];
  const rowErrors: RowError[] = [];
  rows.forEach(({ fields, malformed }, i) => {
    const row = i + 1;
    const fail = (reason: string) => rowErrors.push({ row, reason });
    if (malformed) return fail('malformed row');
    if (fields.length !== cells.length) return fail('wrong number of columns');
    if (fields.some((f) => f.includes('\u0000'))) return fail('invalid characters');
    const email = emailSchema.safeParse(fields[index.email]!);
    if (!email.success) return fail('invalid email');
    const rawName = fields[index.name]!;
    if (rawName.trim() === '') return fail('name is required');
    const name = nameSchema.safeParse(rawName);
    if (!name.success) return fail('name too long'); // empty and NUL are already ruled out
    candidates.push({ row, email: email.data, name: name.data, typeName: fields[index.ticket_type]!.trim() });
  });
  return { candidates, errors: rowErrors };
}

/**
 * Imports comps (D-080). Locks (D-049): L2 event share (membership and teams re-checked, 404, D-059) → 409
 * event_cancelled → names resolved → L3 the imported types with inline expiry sized by each type's need plus waiters
 * (lockTypesExpiringOverdue, D-053, D-077, D-079) → 409 sold_out if any type's remaining is short (the expiry and its
 * promotions still commit, D-072; nothing is imported) → tickets inserted → sold_count raised. Comps ignore sales
 * windows and allow drafts (D-039); no order, ledger entry or webhook.
 */
export async function importComps(
  caller: OrgMember,
  eventId: string,
  parsed: ParsedImport,
  holdSeconds: number,
): Promise<{ imported: number; errors: RowError[] }> {
  return withTransaction(async (client) => {
    const { event } = await lockEventAsMember(client, caller, eventId, 'share');
    if (event.status === 'cancelled') {
      throw errors.conflict('event_cancelled', 'This event is cancelled and can no longer be changed');
    }

    const names = [...new Set(parsed.candidates.map((c) => c.typeName).filter((n) => n !== ''))];
    const typeIds = await repo.resolveTypeNames(client, eventId, names);
    const rowErrors = [...parsed.errors];
    const valid: (CandidateRow & { ticket_type_id: string })[] = [];
    for (const c of parsed.candidates) {
      const id = c.typeName === '' ? undefined : typeIds.get(c.typeName);
      if (id) valid.push({ ...c, ticket_type_id: id });
      else rowErrors.push({ row: c.row, reason: 'unknown ticket type' });
    }
    rowErrors.sort((a, b) => a.row - b.row);
    if (valid.length === 0) return { imported: 0, errors: rowErrors };

    const need = new Map<string, number>();
    for (const v of valid) need.set(v.ticket_type_id, (need.get(v.ticket_type_id) ?? 0) + 1);
    const wanted = [...need].map(([ticket_type_id, n]) => ({ ticket_type_id, need: n }));
    const types = await lockTypesExpiringOverdue(client, wanted, holdSeconds);

    for (const tt of types) {
      if (tt.quantity - tt.sold_count - tt.held_count < need.get(tt.id)!) {
        return new CommitThenThrow(errors.conflict('sold_out', `Not enough tickets left for ticket type ${tt.id}`));
      }
    }

    await repo.insertComps(
      client,
      eventId,
      valid.map((v) => ({
        ticket_type_id: v.ticket_type_id,
        holder_email: v.email,
        holder_name: v.name,
        code: randomBytes(32).toString('base64url'), // as issueTickets: 32 random bytes, base64url (43 chars)
      })),
    );
    await ordersRepo.addSold(
      client,
      wanted.map((w) => ({ ticket_type_id: w.ticket_type_id, quantity: w.need })),
    );
    return { imported: valid.length, errors: rowErrors };
  });
}
