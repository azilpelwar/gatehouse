import { createHash } from 'node:crypto';
import { exactInt, type ExactInt } from '../../lib/json.js';
import { pool, withTransaction } from '../../db/pool.js';
import { AppError, errors } from '../../lib/errors.js';
import { isUuid, sortedIds } from '../../lib/ids.js';
import type { CursorPosition } from '../../lib/pagination.js';
import type { OrgMember } from '../../plugins/org-access.js';
import { lockEventAsMember } from '../events/service.js';
import * as orders from '../orders/repo.js';
import { canSee, leads, type Access } from '../teams/access.js';
import { promoteWaiting } from '../waitlist/promote.js';
import { applyRefund } from './core.js';
import * as repo from './repo.js';
import { normalizeTicketIds, type RefundBody } from './schema.js';

/** Idempotency scope of refunds (idempotency_keys.scope, D-031). */
const SCOPE = 'refund';

const orderNotFound = () => errors.notFound('Order not found');

/** May this caller refund an order of an event with this team? Owners always; staff only as a lead (CR-1.25). */
function mayRefund(access: Access, eventTeamId: string | null): boolean {
  return access.role === 'owner' || leads(access, eventTeamId);
}

// ---- Access (D-066, CR-1.25) ----

/**
 * Unlocked access check, before the key or the body (also for replays, D-031): an unknown order, one of another org,
 * or one whose event the caller can't see → 404; a member who can see it but is neither owner nor its event's lead
 * → 403. The refund re-checks access under its locks.
 */
export async function authorizeRefund(
  caller: OrgMember,
  access: Access,
  orderId: string,
): Promise<orders.OrderWithTeamRow> {
  const order = await orders.findOrderWithTeam(pool, orderId);
  if (!order || order.org_id !== caller.orgId) throw orderNotFound();
  if (!canSee(access, order.event_team_id)) throw orderNotFound();
  if (!mayRefund(access, order.event_team_id)) throw errors.forbidden();
  return order;
}

// ---- Refund (SPEC:253–259, D-031, D-042, D-048) ----

export type BodyResult = { ok: true; data: RefundBody } | { ok: false; error: AppError };

export type CreateRefundInput = {
  caller: OrgMember;
  /** From authorizeRefund. */
  order: orders.OrderWithTeamRow;
  /** The Idempotency-Key header if well-formed; undefined if missing or malformed (→ 400). */
  key: string | undefined;
  /** The body as validated by the route; the error is thrown only where the check order puts it (D-031). */
  body: BodyResult;
  holdSeconds: number;
};

export type StoredResponse = { status: number; body: unknown };

function requireBody(body: BodyResult): RefundBody {
  if (!body.ok) throw body.error;
  return body.data;
}

/** D-031: sha256 of the order id and the ticket ids lower-cased, deduped and sorted, from the request alone. */
function requestHash(orderId: string, ticketIds: string[]): string {
  return createHash('sha256')
    .update(JSON.stringify([orderId, ticketIds]))
    .digest('hex');
}

/**
 * POST /orgs/{orgId}/orders/{orderId}/refunds after authorizeRefund (unlocked: the fast 404/403). Locks: L0 key →
 * L2 event share (+ L2m, L2c via lockEventAsMember; access re-checked here, replays included) → stored key? replay →
 * L3 all the order's types (sorted) → L4 order → L5 tickets (sorted) → writes → promote (L6) → outbox and key row last.
 */
export async function createRefund(input: CreateRefundInput): Promise<StoredResponse> {
  const { caller, key } = input;
  const orderId = input.order.id;
  // order_items is immutable: read the order's types before locking so L3 is one sorted batch before L4.
  const items = await orders.listItems(pool, [orderId]);
  return withTransaction(async (client) => {
    // L0 (D-031): same-key requests queue here, one at a time.
    if (key !== undefined) await orders.lockIdempotencyKey(client, caller.userId, SCOPE, key);

    // Authorisation as it is NOW, under the event lock (L2 share) and the caller's membership lock (L2m, + L2c team
    // path for staff), on replays too (D-076): a request that queued on its key while the caller lost access is
    // rejected, never answered from the store. 404 if they can't see the event (or left the org), 403 if they can see
    // it but are neither owner nor a lead of its team (CR-1.25). Nothing about the order or its tickets is read here,
    // so an authorised replay still doesn't depend on their current state.
    const { event, access } = await lockEventAsMember(client, caller, input.order.event_id, 'share');
    if (!mayRefund(access, event.team_id)) throw errors.forbidden();

    // Replay (D-031): a stored key answers from the request alone, never from current business state.
    if (key !== undefined) {
      const stored = await orders.findIdempotencyKey(client, caller.userId, SCOPE, key);
      if (stored) {
        const body = requireBody(input.body);
        if (stored.request_hash !== requestHash(orderId, normalizeTicketIds(body.ticket_ids))) {
          throw errors.conflict(
            'idempotency_conflict',
            'This Idempotency-Key was already used with a different request',
          );
        }
        return { status: stored.response_status, body: stored.response_body };
      }
    }

    const body = requireBody(input.body);
    if (key === undefined) {
      throw errors.validation('Idempotency-Key: header is required, 1 to 255 printable ASCII characters');
    }
    const ticketIds = normalizeTicketIds(body.ticket_ids);

    await orders.lockTicketTypes(client, sortedIds(items.map((i) => i.ticket_type_id)));
    const [order] = await orders.lockOrders(client, [orderId]);
    if (!order) throw orderNotFound();
    const tickets = await repo.lockOrderTickets(client, orderId, ticketIds.filter(isUuid));

    // Check order (docs/API.md, D-042): not a ticket of this order → order state → void → checked in.
    if (tickets.length !== ticketIds.length) {
      const found = new Set(tickets.map((t) => t.id));
      const bad = ticketIds.find((id) => !found.has(id));
      throw errors.validation(`ticket_ids: ${bad} is not a ticket of this order`);
    }
    if (order.status !== 'paid' && order.status !== 'partially_refunded') {
      throw errors.conflict('invalid_order_state', 'Only a paid or partially refunded order can be refunded');
    }
    const voided = tickets.find((t) => t.status === 'void');
    if (voided) throw errors.conflict('already_refunded', `Ticket ${voided.id} is already refunded`);
    const scanned = tickets.find((t) => t.status === 'checked_in');
    if (scanned) throw errors.conflict('ticket_checked_in', `Ticket ${scanned.id} is already checked in`);

    const result = await applyRefund(client, order, items, tickets);
    // Released units go to the waitlist first (D-036); promotion doesn't change this order.
    await promoteWaiting(client, result.released, input.holdSeconds);

    const response: StoredResponse = { status: 201, body: { refund: result.refund, order: result.order } };
    await orders.insertIdempotencyKey(
      client,
      caller.userId,
      SCOPE,
      key,
      requestHash(orderId, ticketIds),
      response.status,
      response.body,
    );
    return response;
  });
}

// ---- Ledger (SPEC:263–266, D-047, CR-1.26) ----

/** Sums over every visible entry: exact JSON integers even past 2^53 (D-084). */
export type LedgerSummary = { gross_cents: ExactInt; refunded_cents: ExactInt; net_cents: ExactInt };

/**
 * `limit + 1` entries for toPage, plus the summary over the same filter, read in one REPEATABLE READ snapshot so
 * they agree. `teams`: null = the whole org (owner), else the caller's led teams.
 */
export function listLedger(
  orgId: string,
  teams: string[] | null,
  limit: number,
  after: CursorPosition | undefined,
): Promise<{ rows: repo.LedgerRow[]; summary: LedgerSummary }> {
  return withTransaction(async (client) => {
    await repo.beginReadOnlySnapshot(client);
    const rows = await repo.listLedger(client, orgId, teams, limit + 1, after);
    const sums = await repo.ledgerSummary(client, orgId, teams);
    // BigInt arithmetic: the sums can exceed Number.MAX_SAFE_INTEGER, and net must stay exact too.
    const gross = BigInt(sums.gross);
    const refunded = BigInt(sums.refunded);
    return {
      rows,
      summary: {
        gross_cents: exactInt(gross),
        refunded_cents: exactInt(refunded),
        net_cents: exactInt(gross - refunded),
      },
    };
  });
}
