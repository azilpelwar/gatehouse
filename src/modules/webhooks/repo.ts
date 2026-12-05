import type { Db } from '../../db/pool.js';
import type { CursorPosition } from '../../lib/pagination.js';
import type { WebhookEventType } from './schema.js';

/** SPEC:334: 5 attempts in total. */
export const MAX_ATTEMPTS = 5;

export type Webhook = { id: string; org_id: string; url: string; events: WebhookEventType[]; created_at: string };
export type DeliveryAttempt = {
  id: string;
  webhook_id: string;
  event_id: string;
  event_type: WebhookEventType;
  attempt: number;
  status_code: number | null;
  created_at: string;
};

type WebhookRow = { id: string; org_id: string; url: string; events: WebhookEventType[]; created_at: Date };
/** `t` is created_at as Postgres text (microsecond precision), used as the cursor position. */
export type WebhookListRow = WebhookRow & { t: string };
export type AttemptListRow = Omit<DeliveryAttempt, 'created_at'> & { created_at: Date; t: string };

const WEBHOOK_COLS = 'id, org_id, url, events, created_at';

export function toWebhook(row: WebhookRow): Webhook {
  return { id: row.id, org_id: row.org_id, url: row.url, events: row.events, created_at: row.created_at.toISOString() };
}

export function toAttempt(row: AttemptListRow): DeliveryAttempt {
  return {
    id: row.id,
    webhook_id: row.webhook_id,
    event_id: row.event_id,
    event_type: row.event_type,
    attempt: row.attempt,
    status_code: row.status_code,
    created_at: row.created_at.toISOString(),
  };
}

/**
 * Whose webhooks a caller may see (CR-1, D-065): null = an org owner, every webhook of the org; a user id = that
 * team lead, only the webhooks they created.
 */
export type WebhookScope = string | null;

/** `leadUserId` null = an owner's org-wide webhook; set = a lead's webhook (receives only events they lead). */
export async function insertWebhook(
  db: Db,
  orgId: string,
  url: string,
  events: WebhookEventType[],
  secret: string,
  leadUserId: WebhookScope,
): Promise<Webhook> {
  const { rows } = await db.query<WebhookRow>(
    `INSERT INTO webhooks (org_id, url, events, secret, lead_user_id) VALUES ($1, $2, $3, $4, $5)
     RETURNING ${WEBHOOK_COLS}`,
    [orgId, url, events, secret, leadUserId],
  );
  return toWebhook(rows[0]!);
}

/** L1 for webhook create: serialises creates in one org so the per-org cap holds. False if the org is gone. */
export async function lockOrgForWebhooks(db: Db, orgId: string): Promise<boolean> {
  const { rowCount } = await db.query('SELECT 1 FROM orgs WHERE id = $1 FOR NO KEY UPDATE', [orgId]);
  return rowCount === 1;
}

export async function countLiveWebhooks(db: Db, orgId: string): Promise<number> {
  const { rows } = await db.query<{ n: number }>(
    'SELECT count(*)::int AS n FROM webhooks WHERE org_id = $1 AND deleted_at IS NULL',
    [orgId],
  );
  return rows[0]!.n;
}

/** A live (not deleted) webhook of this org, within the caller's scope. */
export async function findWebhook(
  db: Db,
  orgId: string,
  webhookId: string,
  scope: WebhookScope,
): Promise<Webhook | undefined> {
  const { rows } = await db.query<WebhookRow>(
    `SELECT ${WEBHOOK_COLS} FROM webhooks
      WHERE id = $1 AND org_id = $2 AND deleted_at IS NULL AND ($3::uuid IS NULL OR lead_user_id = $3::uuid)`,
    [webhookId, orgId, scope],
  );
  return rows[0] ? toWebhook(rows[0]) : undefined;
}

/** Soft-deletes a live webhook of this org within the caller's scope. False if there was none. */
export async function softDeleteWebhook(
  db: Db,
  orgId: string,
  webhookId: string,
  scope: WebhookScope,
): Promise<boolean> {
  const { rowCount } = await db.query(
    `UPDATE webhooks SET deleted_at = clock_timestamp()
      WHERE id = $1 AND org_id = $2 AND deleted_at IS NULL AND ($3::uuid IS NULL OR lead_user_id = $3::uuid)`,
    [webhookId, orgId, scope],
  );
  return rowCount === 1;
}

/** Stops every delivery of the webhook that hasn't finished (D-034). */
export async function cancelPendingDeliveries(db: Db, webhookId: string): Promise<void> {
  await db.query(
    `UPDATE webhook_deliveries SET status = 'cancelled', locked_until = NULL, lease_token = NULL
      WHERE webhook_id = $1 AND status = 'pending'`,
    [webhookId],
  );
}

export async function listWebhooks(
  db: Db,
  orgId: string,
  scope: WebhookScope,
  limit: number,
  after: CursorPosition | undefined,
): Promise<WebhookListRow[]> {
  const select = `SELECT ${WEBHOOK_COLS}, created_at::text AS t FROM webhooks
                   WHERE org_id = $1 AND deleted_at IS NULL AND ($3::uuid IS NULL OR lead_user_id = $3::uuid)`;
  const order = 'ORDER BY created_at, id LIMIT $2';
  const { rows } = after
    ? await db.query<WebhookListRow>(`${select} AND (created_at, id) > ($4::timestamptz, $5::uuid) ${order}`, [
        orgId,
        limit,
        scope,
        after.t,
        after.id,
      ])
    : await db.query<WebhookListRow>(`${select} ${order}`, [orgId, limit, scope]);
  return rows;
}

export async function listAttempts(
  db: Db,
  webhookId: string,
  limit: number,
  after: CursorPosition | undefined,
): Promise<AttemptListRow[]> {
  const select = `SELECT a.id, a.webhook_id, d.event_id, e.type AS event_type, a.attempt, a.status_code,
                         a.created_at, a.created_at::text AS t
                    FROM webhook_attempts a
                    JOIN webhook_deliveries d ON d.id = a.delivery_id
                    JOIN webhook_events e ON e.id = d.event_id
                   WHERE a.webhook_id = $1`;
  const order = 'ORDER BY a.created_at, a.id LIMIT $2';
  const { rows } = after
    ? await db.query<AttemptListRow>(`${select} AND (a.created_at, a.id) > ($3::timestamptz, $4::uuid) ${order}`, [
        webhookId,
        limit,
        after.t,
        after.id,
      ])
    : await db.query<AttemptListRow>(`${select} ${order}`, [webhookId, limit]);
  return rows;
}

// --- Outbox (emit) -----------------------------------------------------------------------------------------------

/**
 * Ids of the org's live webhooks subscribed to this event type that receive it (CR-1, D-065): every owner webhook
 * (lead_user_id NULL), plus each lead webhook whose lead leads the event right now — the event has a team, and the
 * lead is `lead` of that team or one of its ancestors. An event with no team reaches no lead webhook.
 */
export async function findSubscribers(
  db: Db,
  orgId: string,
  eventId: string,
  type: WebhookEventType,
): Promise<string[]> {
  const { rows } = await db.query<{ id: string }>(
    `WITH RECURSIVE up(id, parent, dist) AS (
       SELECT t.id, t.parent_team_id, 0 FROM events e JOIN teams t ON t.id = e.team_id
        WHERE e.id = $3 AND e.org_id = $1
       UNION
       SELECT t.id, t.parent_team_id, up.dist + 1 FROM teams t JOIN up ON t.id = up.parent WHERE up.dist < 10
     ),
     leaders AS (
       SELECT tm.user_id FROM team_memberships tm JOIN up ON up.id = tm.team_id WHERE tm.role = 'lead'
     )
     SELECT w.id FROM webhooks w
      WHERE w.org_id = $1 AND w.deleted_at IS NULL AND $2 = ANY (w.events)
        AND (w.lead_user_id IS NULL OR w.lead_user_id IN (SELECT user_id FROM leaders))`,
    [orgId, type, eventId],
  );
  return rows.map((r) => r.id);
}

export async function insertEvent(
  db: Db,
  id: string,
  orgId: string,
  type: WebhookEventType,
  body: string,
  createdAt: Date,
): Promise<void> {
  await db.query('INSERT INTO webhook_events (id, org_id, type, body, created_at) VALUES ($1, $2, $3, $4, $5)', [
    id,
    orgId,
    type,
    body,
    createdAt,
  ]);
}

/** One delivery per subscribed webhook; the unique (webhook_id, event_id) makes a repeat a no-op. */
export async function insertDeliveries(db: Db, eventId: string, webhookIds: string[]): Promise<void> {
  await db.query(
    `INSERT INTO webhook_deliveries (webhook_id, event_id)
     SELECT unnest($2::uuid[]), $1
     ON CONFLICT ON CONSTRAINT webhook_deliveries_once DO NOTHING`,
    [eventId, webhookIds],
  );
}

// --- Worker ------------------------------------------------------------------------------------------------------
//
// Attempt lifecycle (D-061), all guarded by the lease token so a worker whose lease expired can do nothing more:
//   claim          lease taken; no attempt used yet. Lease expires here → an unused claim: the row is simply claimable
//                  again and the same attempt number is used next time.
//   markStarted    just before the connection opens: attempts + 1, in_flight = true. Lease expires here → the worker
//                  died with the outcome unknown: recoverInFlight writes that attempt's history row (status null) and
//                  schedules the retry as for any failed attempt.
//   recordAttempt  outcome saved: history row, in_flight = false, next state.
// An attempt that fails before connecting (blocked address, DNS past the deadline) is recorded without markStarted.

export type ClaimedDelivery = {
  id: string;
  lease_token: string;
  attempt: number; // the attempt about to be made, 1-based (attempts + 1)
  url: string;
  secret: string;
  body: string;
  /** The webhook was deleted after this delivery was fanned out (a race with emit): cancel instead of sending. */
  deleted: boolean;
};

export type AttemptOutcome = { succeeded: boolean; statusCode: number | null; error: string | null };

/**
 * Leases up to `limit` due deliveries. SKIP LOCKED + the lease let several workers (or a restarted one) share the
 * queue without taking the same row. Rows with an attempt in flight are left to recoverInFlight.
 */
export async function claimDue(db: Db, limit: number, leaseSeconds: number): Promise<ClaimedDelivery[]> {
  const { rows } = await db.query<ClaimedDelivery>(
    `WITH due AS (
       SELECT d.id FROM webhook_deliveries d
        WHERE d.status = 'pending' AND NOT d.in_flight AND d.next_attempt_at <= clock_timestamp()
          AND (d.locked_until IS NULL OR d.locked_until < clock_timestamp())
          AND d.attempts < $3
        ORDER BY d.next_attempt_at
        LIMIT $1
        FOR UPDATE SKIP LOCKED
     )
     UPDATE webhook_deliveries d
        SET locked_until = clock_timestamp() + make_interval(secs => $2::float8),
            lease_token = gen_random_uuid()
       FROM due, webhooks w, webhook_events e
      WHERE d.id = due.id AND w.id = d.webhook_id AND e.id = d.event_id
     RETURNING d.id, d.lease_token, d.attempts + 1 AS attempt, w.url, w.secret, e.body,
               w.deleted_at IS NOT NULL AS deleted`,
    [limit, leaseSeconds, MAX_ATTEMPTS],
  );
  return rows;
}

/**
 * Persists "attempt n is about to connect" before any byte is sent. False if the lease is gone or expired (another
 * worker may own the row): the caller must not send.
 */
export async function markStarted(db: Db, d: ClaimedDelivery): Promise<boolean> {
  const { rowCount } = await db.query(
    `UPDATE webhook_deliveries SET attempts = $3::int, in_flight = true
      WHERE id = $1 AND lease_token = $2 AND status = 'pending' AND NOT in_flight AND attempts = $3::int - 1
        AND locked_until > clock_timestamp()`,
    [d.id, d.lease_token, d.attempt],
  );
  return rowCount === 1;
}

const NEXT_STATE = `status = CASE WHEN $succeeded THEN 'succeeded' WHEN $n >= ${MAX_ATTEMPTS} THEN 'failed' ELSE 'pending' END,
              next_attempt_at = clock_timestamp() + make_interval(secs => $base * power(2, $n - 1)),
              in_flight = false, locked_until = NULL, lease_token = NULL`;

/**
 * Started attempts whose lease expired before the outcome was saved: the receiver may or may not have the request.
 * Writes the history row (status_code null) and moves on exactly as after a failed attempt: retry after
 * base × 2^(n−1) s, or `failed` after attempt 5. Returns how many were recovered.
 */
export async function recoverInFlight(db: Db, retryBaseSeconds: number): Promise<number> {
  const sql = `WITH upd AS (
       UPDATE webhook_deliveries
          SET ${NEXT_STATE.replaceAll('$succeeded', 'false').replaceAll('$n', 'attempts').replaceAll('$base', '$1::float8')}
        WHERE status = 'pending' AND in_flight AND locked_until < clock_timestamp()
        RETURNING id, webhook_id, attempts
     )
     INSERT INTO webhook_attempts (delivery_id, webhook_id, attempt, status_code, error)
     SELECT id, webhook_id, attempts, NULL, 'outcome unknown: worker lost its lease after sending' FROM upd
     ON CONFLICT ON CONSTRAINT webhook_attempts_once DO NOTHING`;
  const { rowCount } = await db.query(sql, [retryBaseSeconds]);
  return rowCount ?? 0;
}

export async function cancelDelivery(db: Db, d: ClaimedDelivery): Promise<void> {
  await db.query(
    `UPDATE webhook_deliveries SET status = 'cancelled', in_flight = false, locked_until = NULL, lease_token = NULL
      WHERE id = $1 AND lease_token = $2 AND status = 'pending'`,
    [d.id, d.lease_token],
  );
}

/**
 * Saves attempt `d.attempt`'s outcome and history row. `started`: markStarted ran for it (it connected or tried to);
 * otherwise it failed before connecting and is counted here. Only the current lease holder may record: a stale
 * worker's result is dropped (false).
 */
export async function recordAttempt(
  db: Db,
  d: ClaimedDelivery,
  outcome: AttemptOutcome,
  started: boolean,
  retryBaseSeconds: number,
): Promise<boolean> {
  const set = NEXT_STATE.replaceAll('$succeeded', '$4::boolean')
    .replaceAll('$n', '$3::int')
    .replaceAll('$base', '$5::float8');
  const { rowCount } = await db.query(
    `WITH upd AS (
       UPDATE webhook_deliveries
          SET attempts = $3::int, ${set}
        WHERE id = $1 AND lease_token = $2 AND status = 'pending'
          AND in_flight = $8::boolean AND attempts = CASE WHEN $8::boolean THEN $3::int ELSE $3::int - 1 END
        RETURNING id, webhook_id
     )
     INSERT INTO webhook_attempts (delivery_id, webhook_id, attempt, status_code, error)
     SELECT id, webhook_id, $3::int, $6::int, $7::text FROM upd`,
    [d.id, d.lease_token, d.attempt, outcome.succeeded, retryBaseSeconds, outcome.statusCode, outcome.error, started],
  );
  return rowCount === 1;
}
