import type { FastifyInstance, FastifyRequest } from 'fastify';
import { parseId } from '../../lib/ids.js';
import { decodeCursor, parseLimit, toPage } from '../../lib/pagination.js';
import { parseBody } from '../../lib/validate.js';
import { requireAuth } from '../../plugins/auth.js';
import { errors } from '../../lib/errors.js';
import { callerAccess, loadOrgMember, orgMember } from '../../plugins/org-access.js';
import { isLead } from '../teams/access.js';
import * as repo from './repo.js';
import { createWebhookBody } from './schema.js';
import * as service from './service.js';
import type { Resolver } from './ssrf.js';

declare module 'fastify' {
  interface FastifyRequest {
    /** Set by loadWebhook: the live webhook named by `:webhookId`, known to belong to the org. */
    webhook?: repo.Webhook;
    /** Set by loadWebhookScope: owner (null), team lead (their id), or neither (undefined → 403). */
    webhookScope?: repo.WebhookScope;
  }
}

/** CR-1: owners manage every webhook, team leads only their own, anyone else nothing (403 in requireManager). */
async function loadWebhookScope(request: FastifyRequest): Promise<void> {
  const access = await callerAccess(request);
  if (access.role === 'owner') request.webhookScope = null;
  else if (isLead(access)) request.webhookScope = orgMember(request).userId;
}

/**
 * Unknown, deleted or another org's webhook → 404, before the role check (401 → 404 → 403, docs/API.md). For a lead,
 * a webhook that isn't theirs is also 404. For a member who manages no webhooks, the org's webhooks are checked so
 * that an existing one gives 403, as before CR-1.
 */
async function loadWebhook(request: FastifyRequest): Promise<void> {
  const webhookId = parseId((request.params as { webhookId?: unknown }).webhookId, 'Webhook');
  request.webhook = await service.requireWebhook(orgMember(request).orgId, webhookId, request.webhookScope ?? null);
}

async function requireManager(request: FastifyRequest): Promise<void> {
  if (request.webhookScope === undefined) throw errors.forbidden();
}

function pageQuery(request: FastifyRequest, secret: string, scope: string) {
  const q = (request.query ?? {}) as Record<string, unknown>;
  return { limit: parseLimit(q.limit), after: decodeCursor(secret, scope, q.cursor) };
}

export function webhookRoutes(resolve: Resolver) {
  return async (app: FastifyInstance) => {
    const secret = app.secrets.cursorSecret;
    const manager = { onRequest: requireAuth, preHandler: [loadOrgMember, loadWebhookScope, requireManager] };
    const managerOnWebhook = {
      onRequest: requireAuth,
      preHandler: [loadOrgMember, loadWebhookScope, loadWebhook, requireManager],
    };

    app.post('/orgs/:orgId/webhooks', manager, async (request, reply) => {
      const body = parseBody(request, createWebhookBody);
      const { orgId, userId } = orgMember(request);
      const created = await service.createWebhook(orgId, userId, body, app.config.webhookAllowedHosts, resolve);
      return reply.code(201).send(created);
    });

    app.get('/orgs/:orgId/webhooks', manager, async (request) => {
      const { orgId } = orgMember(request);
      const owned = request.webhookScope ?? null;
      const scope = owned === null ? `org:${orgId}:webhooks` : `org:${orgId}:webhooks:lead:${owned}`;
      const { limit, after } = pageQuery(request, secret, scope);
      const rows = await service.listWebhooks(orgId, owned, limit, after);
      return toPage(rows, limit, secret, scope, (r) => ({ t: r.t, id: r.id }), repo.toWebhook);
    });

    // No body: anything sent is ignored (D-050).
    app.delete('/orgs/:orgId/webhooks/:webhookId', managerOnWebhook, async (request, reply) => {
      const { orgId, userId } = orgMember(request);
      await service.deleteWebhook(orgId, userId, request.webhook!.id);
      return reply.code(204).send();
    });

    app.get('/orgs/:orgId/webhooks/:webhookId/deliveries', managerOnWebhook, async (request) => {
      const webhookId = request.webhook!.id;
      const scope = `webhook:${webhookId}:deliveries`;
      const { limit, after } = pageQuery(request, secret, scope);
      const rows = await service.listAttempts(webhookId, limit, after);
      return toPage(rows, limit, secret, scope, (r) => ({ t: r.t, id: r.id }), repo.toAttempt);
    });
  };
}
