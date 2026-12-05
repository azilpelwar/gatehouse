import type { FastifyInstance, FastifyRequest } from 'fastify';
import { parseId } from '../../lib/ids.js';
import { decodeCursor, parseLimit, toPage } from '../../lib/pagination.js';
import { parseBody } from '../../lib/validate.js';
import { requireAuth } from '../../plugins/auth.js';
import { loadOrgMember, orgMember, requireRole } from '../../plugins/org-access.js';
import * as repo from './repo.js';
import { createWebhookBody } from './schema.js';
import * as service from './service.js';
import type { Resolver } from './ssrf.js';

declare module 'fastify' {
  interface FastifyRequest {
    /** Set by loadWebhook: the live webhook named by `:webhookId`, known to belong to the org. */
    webhook?: repo.Webhook;
  }
}

/** Unknown, deleted or another org's webhook → 404, before the role check (401 → 404 → 403, docs/API.md). */
async function loadWebhook(request: FastifyRequest): Promise<void> {
  const webhookId = parseId((request.params as { webhookId?: unknown }).webhookId, 'Webhook');
  request.webhook = await service.requireWebhook(orgMember(request).orgId, webhookId);
}

function pageQuery(request: FastifyRequest, secret: string, scope: string) {
  const q = (request.query ?? {}) as Record<string, unknown>;
  return { limit: parseLimit(q.limit), after: decodeCursor(secret, scope, q.cursor) };
}

export function webhookRoutes(resolve: Resolver) {
  return async (app: FastifyInstance) => {
    const secret = app.secrets.cursorSecret;
    const owner = { onRequest: requireAuth, preHandler: [loadOrgMember, requireRole('owner')] };
    const ownerOnWebhook = { onRequest: requireAuth, preHandler: [loadOrgMember, loadWebhook, requireRole('owner')] };

    app.post('/orgs/:orgId/webhooks', owner, async (request, reply) => {
      const body = parseBody(request, createWebhookBody);
      const { orgId, userId } = orgMember(request);
      const created = await service.createWebhook(orgId, userId, body, app.config.webhookAllowedHosts, resolve);
      return reply.code(201).send(created);
    });

    app.get('/orgs/:orgId/webhooks', owner, async (request) => {
      const { orgId } = orgMember(request);
      const scope = `org:${orgId}:webhooks`;
      const { limit, after } = pageQuery(request, secret, scope);
      const rows = await service.listWebhooks(orgId, limit, after);
      return toPage(rows, limit, secret, scope, (r) => ({ t: r.t, id: r.id }), repo.toWebhook);
    });

    // No body: anything sent is ignored (D-050).
    app.delete('/orgs/:orgId/webhooks/:webhookId', ownerOnWebhook, async (request, reply) => {
      const { orgId, userId } = orgMember(request);
      await service.deleteWebhook(orgId, userId, request.webhook!.id);
      return reply.code(204).send();
    });

    app.get('/orgs/:orgId/webhooks/:webhookId/deliveries', ownerOnWebhook, async (request) => {
      const webhookId = request.webhook!.id;
      const scope = `webhook:${webhookId}:deliveries`;
      const { limit, after } = pageQuery(request, secret, scope);
      const rows = await service.listAttempts(webhookId, limit, after);
      return toPage(rows, limit, secret, scope, (r) => ({ t: r.t, id: r.id }), repo.toAttempt);
    });
  };
}
