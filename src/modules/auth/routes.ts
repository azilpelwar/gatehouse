import type { FastifyInstance } from 'fastify';
import { errors } from '../../lib/errors.js';
import { KeyedMutex } from '../../lib/keyed-mutex.js';
import { WorkQueue } from '../../lib/work-queue.js';
import { parseBody } from '../../lib/validate.js';
import { requireAuth } from '../../plugins/auth.js';
import { loginBody, registerBody } from './schema.js';
import * as service from './service.js';

const PRUNE_EVERY_MS = 5 * 60_000;

export async function authRoutes(app: FastifyInstance) {
  // Keeps login_failures and sessions from growing without bound (review of slice 1). Unref'd: never holds the
  // process open; errors are logged and the next tick retries.
  const timer = setInterval(() => {
    service.pruneAuthTables(app.config.loginFailureWindowSeconds).catch((err: unknown) => {
      app.log.warn({ err }, 'auth prune failed');
    });
  }, PRUNE_EVERY_MS);
  timer.unref();
  app.addHook('onClose', async () => clearInterval(timer));

  // libuv runs 4 crypto jobs at once by default; more concurrency would only queue inside libuv (D-057).
  const passwordWork = new WorkQueue(4, app.config.passwordWorkQueueMax);
  const loginDeps: service.LoginDeps = {
    windowSeconds: app.config.loginFailureWindowSeconds,
    admissionTimeoutMs: app.config.loginAdmissionTimeoutMs,
    work: passwordWork,
    emailMutex: new KeyedMutex(),
  };
  const tokenFor = (s: service.Session) => app.jwt.sign({ sub: s.user.id, jti: s.sessionId });

  app.post('/auth/register', async (request, reply) => {
    const body = parseBody(request, registerBody);
    const session = await service.register(body, passwordWork);
    return reply.code(201).send({ user: session.user, token: tokenFor(session) });
  });

  app.post('/auth/login', async (request, reply) => {
    const body = parseBody(request, loginBody);
    const result = await service.login(body, loginDeps);
    if (result.kind === 'locked') {
      reply.header('retry-after', String(result.retryAfterSeconds));
      throw errors.rateLimited('Too many failed logins for this email, try again later');
    }
    if (result.kind === 'busy') throw errors.rateLimited(service.BUSY_MESSAGE);
    if (result.kind === 'failed') throw errors.unauthenticated(service.LOGIN_FAILED_MESSAGE);
    return reply.code(200).send({ user: result.session.user, token: tokenFor(result.session) });
  });

  // No body: anything sent is ignored (D-050).
  app.post('/auth/logout', { onRequest: requireAuth }, async (request, reply) => {
    await service.logout(request.user.jti, request.user.sub);
    return reply.code(204).send();
  });

  app.get('/me', { onRequest: requireAuth }, async (request) => {
    return { user: await service.me(request.user.sub) };
  });
}
