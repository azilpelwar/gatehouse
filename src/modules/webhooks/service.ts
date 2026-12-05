import { randomBytes, randomUUID } from 'node:crypto';
import type pg from 'pg';
import { dbNow, pool, withTransaction, type Db } from '../../db/pool.js';
import { errors } from '../../lib/errors.js';
import type { CursorPosition } from '../../lib/pagination.js';
import { lockMembershipShare, lockOrgKeyShare } from '../orgs/repo.js';
import { leadsAnyTeam } from '../teams/repo.js';
import * as repo from './repo.js';
import type { CreateWebhookBody, WebhookEventType } from './schema.js';
import { checkWebhookUrl, type Resolver } from './ssrf.js';

/** Live webhooks per org: bounds the rows every triggering action fans out to (SPEC:333) and outbound traffic. */
export const MAX_WEBHOOKS_PER_ORG = 50;

/**
 * Write start for webhook create/delete (D-059): the org row, then the caller's membership FOR SHARE, re-checked after
 * the route's preHandler. Removed meanwhile → 404; demoted to staff → 403. Create takes the org FOR NO KEY UPDATE so
 * parallel creates count live webhooks one at a time; it doesn't conflict with the KEY SHARE other writes take.
 *
 * CR-1: an owner manages every webhook (scope null); a team lead (staff who is `lead` of at least one team) manages
 * only their own (scope = their user id). Anyone else → 403. Team membership changes lock the member's membership
 * row FOR NO KEY UPDATE, so the lead check holds until commit.
 */
async function lockManager(
  client: pg.PoolClient,
  orgId: string,
  callerId: string,
  exclusive: boolean,
): Promise<repo.WebhookScope> {
  const locked = exclusive ? await repo.lockOrgForWebhooks(client, orgId) : await lockOrgKeyShare(client, orgId);
  if (!locked) throw errors.notFound('Org not found');
  const role = await lockMembershipShare(client, orgId, callerId);
  if (!role) throw errors.notFound('Org not found');
  if (role === 'owner') return null;
  if (await leadsAnyTeam(client, orgId, callerId)) return callerId;
  throw errors.forbidden();
}

/** 201 body: the webhook and its secret, which is never shown again (SPEC:321–322). */
export async function createWebhook(
  orgId: string,
  callerId: string,
  body: CreateWebhookBody,
  allowedHosts: string[],
  resolve: Resolver,
): Promise<{ webhook: repo.Webhook; secret: string }> {
  // DNS runs before the transaction so no lock is held while waiting on it.
  const check = await checkWebhookUrl(body.url, allowedHosts, resolve, false);
  if (!check.ok) throw errors.validation(`url: ${check.reason}`);
  const secret = randomBytes(32).toString('hex');
  const webhook = await withTransaction(async (client) => {
    const scope = await lockManager(client, orgId, callerId, true);
    if ((await repo.countLiveWebhooks(client, orgId)) >= MAX_WEBHOOKS_PER_ORG) {
      throw errors.validation(`An org can have at most ${MAX_WEBHOOKS_PER_ORG} webhooks; delete one first`);
    }
    return repo.insertWebhook(client, orgId, body.url, body.events, secret, scope);
  });
  return { webhook, secret };
}

export function listWebhooks(
  orgId: string,
  scope: repo.WebhookScope,
  limit: number,
  after: CursorPosition | undefined,
) {
  return repo.listWebhooks(pool, orgId, scope, limit + 1, after);
}

/** Soft delete; pending deliveries stop (D-034). A lead can delete only their own webhooks; others' are 404. */
export async function deleteWebhook(orgId: string, callerId: string, webhookId: string): Promise<void> {
  await withTransaction(async (client) => {
    const scope = await lockManager(client, orgId, callerId, false);
    if (!(await repo.softDeleteWebhook(client, orgId, webhookId, scope))) throw errors.notFound('Webhook not found');
    await repo.cancelPendingDeliveries(client, webhookId);
  });
}

export async function requireWebhook(
  orgId: string,
  webhookId: string,
  scope: repo.WebhookScope,
): Promise<repo.Webhook> {
  const webhook = await repo.findWebhook(pool, orgId, webhookId, scope);
  if (!webhook) throw errors.notFound('Webhook not found');
  return webhook;
}

export function listAttempts(webhookId: string, limit: number, after: CursorPosition | undefined) {
  return repo.listAttempts(pool, webhookId, limit + 1, after);
}

/** Deep copy without any `code` key: ticket codes are never sent in webhooks (SPEC:331, D-030). */
function withoutCodes(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(withoutCodes);
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>)
        .filter(([k]) => k !== 'code')
        .map(([k, v]) => [k, withoutCodes(v)]),
    );
  }
  return value;
}

/**
 * Transactional outbox (SPEC:333–335). Call inside the triggering action's transaction, as its last statements
 * (docs/ARCHITECTURE.md lock order: no lock taken). Writes the event with its final body and one delivery per webhook
 * of the org subscribed to `type` right now; the worker sends them after commit. If the action rolls back, nothing
 * is sent. No subscribers → nothing is written. Returns the event id, or null.
 *
 * `eventId` is the org event the action is about (every webhook type concerns one): owner webhooks always receive it,
 * a lead's webhook only if that lead leads the event at this moment (CR-1, D-065).
 * `data` holds API objects as the API returns them (D-033), e.g. `{ order }`.
 */
export async function emit(
  client: Db,
  orgId: string,
  eventId: string,
  type: WebhookEventType,
  data: Record<string, unknown>,
): Promise<string | null> {
  const webhookIds = await repo.findSubscribers(client, orgId, eventId, type);
  if (webhookIds.length === 0) return null;
  const id = randomUUID();
  const createdAt = await dbNow(client); // D-051: one clock
  const body = JSON.stringify({ id, type, created_at: createdAt.toISOString(), data: withoutCodes(data) });
  await repo.insertEvent(client, id, orgId, type, body, createdAt);
  await repo.insertDeliveries(client, id, webhookIds);
  return id;
}
