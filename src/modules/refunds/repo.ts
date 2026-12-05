import type { Db } from '../../db/pool.js';
import { exactInt, type ExactInt } from '../../lib/json.js';
import type { CursorPosition } from '../../lib/pagination.js';
import type { TicketRow } from '../orders/repo.js';

// ---- Rows ----

export type RefundRow = { id: string; created_at: Date };

/** A ticket voided by a refund: its type and price (bigint → text from pg). */
export type VoidedTicketRow = { id: string; ticket_type_id: string; price_cents: string };

export type LedgerType = 'payment' | 'refund';

export type LedgerRow = {
  id: string;
  org_id: string;
  order_id: string;
  type: LedgerType;
  /** bigint → text from pg. */
  amount_cents: string;
  created_at: Date;
  /** created_at as Postgres text (microsecond precision), the cursor position. */
  t: string;
};

/** Sums as text (bigint/numeric → text from pg). */
export type LedgerSummaryRow = { gross: string; refunded: string };

export type LedgerEntry = {
  id: string;
  org_id: string;
  order_id: string;
  type: LedgerType;
  /** Exact even beyond 2^53 (D-084). */
  amount_cents: ExactInt;
  created_at: string;
};

const TICKET_COLS = `id, order_id, event_id, ticket_type_id, holder_email, holder_name, code, status, checked_in_at,
  created_at`;
const LEDGER_COLS = `l.id, l.org_id, l.order_id, l.type, l.amount_cents::text AS amount_cents, l.created_at,
  l.created_at::text AS t`;

// ---- Mappers ----

/** Integer text from Postgres (bigint or numeric sum) → number; refuses values a JS number can't hold exactly. */
export function centsToNumber(text: string): number {
  const n = Number(BigInt(text));
  if (!Number.isSafeInteger(n)) throw new Error(`amount out of safe integer range: ${text}`);
  return n;
}

export function toLedgerEntry(row: LedgerRow): LedgerEntry {
  return {
    id: row.id,
    org_id: row.org_id,
    order_id: row.order_id,
    type: row.type,
    amount_cents: exactInt(row.amount_cents),
    created_at: row.created_at.toISOString(),
  };
}

// ---- Refund writes ----

/**
 * L5: the requested tickets that belong to this order, in id order. Pass only well-formed UUIDs, lower-cased; an id
 * that isn't returned is not a ticket of this order.
 */
export async function lockOrderTickets(db: Db, orderId: string, ids: string[]): Promise<TicketRow[]> {
  if (ids.length === 0) return [];
  const { rows } = await db.query<TicketRow>(
    `SELECT ${TICKET_COLS} FROM tickets WHERE id = ANY ($1::uuid[]) AND order_id = $2 ORDER BY id FOR UPDATE`,
    [ids, orderId],
  );
  return rows;
}

/**
 * Voids these tickets (caller holds them at L5) and returns each one's type and price, in one statement.
 * checked_in_at is cleared too (tickets_checked_in_at_matches): event cancel also voids checked-in tickets.
 */
export async function voidTickets(db: Db, ids: string[]): Promise<VoidedTicketRow[]> {
  if (ids.length === 0) return [];
  const { rows } = await db.query<VoidedTicketRow>(
    `UPDATE tickets SET status = 'void', checked_in_at = NULL WHERE id = ANY ($1::uuid[])
     RETURNING id, ticket_type_id, price_cents::text AS price_cents`,
    [ids],
  );
  return rows;
}

/** sold_count −= quantity per type (one row per type). Caller holds the L3 locks. */
export async function subtractSold(db: Db, items: { ticket_type_id: string; quantity: number }[]): Promise<void> {
  if (items.length === 0) return;
  await db.query(
    `UPDATE ticket_types t SET sold_count = t.sold_count - x.q
       FROM unnest($1::uuid[], $2::int[]) AS x(id, q) WHERE t.id = x.id`,
    [items.map((i) => i.ticket_type_id), items.map((i) => i.quantity)],
  );
}

/** True if every ticket of the order is void (caller holds the order at L4, so no other refund runs meanwhile). */
export async function allTicketsVoid(db: Db, orderId: string): Promise<boolean> {
  const { rows } = await db.query<{ all_void: boolean }>(
    "SELECT NOT EXISTS (SELECT 1 FROM tickets WHERE order_id = $1 AND status <> 'void') AS all_void",
    [orderId],
  );
  return rows[0]!.all_void;
}

/** The refund row and its tickets. `created_at` from clock_timestamp() (D-051). */
export async function insertRefund(
  db: Db,
  orderId: string,
  orgId: string,
  amountCents: string,
  ticketIds: string[],
): Promise<RefundRow> {
  const { rows } = await db.query<RefundRow>(
    'INSERT INTO refunds (order_id, org_id, amount_cents) VALUES ($1, $2, $3::bigint) RETURNING id, created_at',
    [orderId, orgId, amountCents],
  );
  const refund = rows[0]!;
  if (ticketIds.length > 0) {
    await db.query(
      'INSERT INTO refund_tickets (refund_id, ticket_id) SELECT $1, x.id FROM unnest($2::uuid[]) AS x(id)',
      [refund.id, ticketIds],
    );
  }
  return refund;
}

/** One `refund` ledger entry; 0 cents is valid (D-048). */
export async function insertRefundEntry(db: Db, orgId: string, orderId: string, amountCents: string): Promise<void> {
  await db.query(
    `INSERT INTO ledger_entries (org_id, order_id, type, amount_cents) VALUES ($1, $2, 'refund', $3::bigint)`,
    [orgId, orderId, amountCents],
  );
}

// ---- Ledger reads ----

/** First statement of a read transaction: items and summary then come from one snapshot. */
export async function beginReadOnlySnapshot(db: Db): Promise<void> {
  await db.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY');
}

/**
 * Shared WHERE for the ledger list and summary. `$1` org id, `$2` teams: null = every entry of the org (owner),
 * otherwise only entries whose order's event has one of these teams (a lead's led teams, CR-1.26).
 */
const LEDGER_FILTER = `l.org_id = $1
  AND ($2::uuid[] IS NULL OR EXISTS (
        SELECT 1 FROM orders o JOIN events e ON e.id = o.event_id
         WHERE o.id = l.order_id AND e.team_id = ANY ($2::uuid[])))`;

/** The org's ledger entries, oldest first; `limit` rows after `after` (keyset). */
export async function listLedger(
  db: Db,
  orgId: string,
  teams: string[] | null,
  limit: number,
  after: CursorPosition | undefined,
): Promise<LedgerRow[]> {
  const select = `SELECT ${LEDGER_COLS} FROM ledger_entries l WHERE ${LEDGER_FILTER}`;
  const order = 'ORDER BY l.created_at, l.id LIMIT $3';
  const { rows } = after
    ? await db.query<LedgerRow>(`${select} AND (l.created_at, l.id) > ($4::timestamptz, $5::uuid) ${order}`, [
        orgId,
        teams,
        limit,
        after.t,
        after.id,
      ])
    : await db.query<LedgerRow>(`${select} ${order}`, [orgId, teams, limit]);
  return rows;
}

/** Σ payments and Σ refunds over the same filter as listLedger, independent of the page (D-047). */
export async function ledgerSummary(db: Db, orgId: string, teams: string[] | null): Promise<LedgerSummaryRow> {
  const { rows } = await db.query<LedgerSummaryRow>(
    `SELECT COALESCE(SUM(l.amount_cents) FILTER (WHERE l.type = 'payment'), 0)::text AS gross,
            COALESCE(SUM(l.amount_cents) FILTER (WHERE l.type = 'refund'), 0)::text AS refunded
       FROM ledger_entries l WHERE ${LEDGER_FILTER}`,
    [orgId, teams],
  );
  return rows[0]!;
}
