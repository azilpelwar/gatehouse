import { randomUUID } from 'node:crypto';
import cors from '@fastify/cors';
import helmet from '@fastify/helmet';
import rateLimit from '@fastify/rate-limit';
import Fastify, { type FastifyInstance, type FastifyReply } from 'fastify';
import { serializerCompiler, validatorCompiler, type ZodTypeProvider } from 'fastify-type-provider-zod';
import { config as defaultConfig, type Config } from './config.js';
import { pool } from './db/pool.js';
import { loadSecrets, type Secrets } from './db/secrets.js';
import { errors } from './lib/errors.js';
import { authRoutes } from './modules/auth/routes.js';
import { checkInRoutes } from './modules/checkin/routes.js';
import { coverRoutes } from './modules/covers/routes.js';
import { csvImportRoutes } from './modules/csv-import/routes.js';
import { eventCancelRoutes } from './modules/event-cancel/routes.js';
import { eventRoutes } from './modules/events/routes.js';
import { healthRoutes } from './modules/health/routes.js';
import { orderRoutes } from './modules/orders/routes.js';
import { OrderSweeper } from './modules/orders/sweeper.js';
import { orgRoutes } from './modules/orgs/routes.js';
import { refundRoutes } from './modules/refunds/routes.js';
import { teamRoutes } from './modules/teams/routes.js';
import { waitlistRoutes } from './modules/waitlist/routes.js';
import { webhookRoutes } from './modules/webhooks/routes.js';
import { defaultResolver, type Resolver } from './modules/webhooks/ssrf.js';
import { WebhookWorker } from './modules/webhooks/worker.js';
import { auth } from './plugins/auth.js';
import { bodyParser } from './plugins/body-parser.js';
import { errorHandler, sendError, toAppError } from './plugins/error-handler.js';
import { requestId } from './plugins/request-id.js';

export const JSON_BODY_LIMIT = 100 * 1024; // 100 KB (D-011)

declare module 'fastify' {
  interface FastifyInstance {
    config: Config;
    secrets: Secrets;
    webhookWorker: WebhookWorker;
    orderSweeper: OrderSweeper;
  }
}

export type BuildAppOptions = {
  config?: Partial<Config>;
  secrets?: Secrets;
  /** Tests only: capture log output to check that no secret is ever logged. */
  logStream?: NodeJS.WritableStream;
  /** Tests only: DNS for the webhook SSRF guard, to simulate a host that changes what it resolves to. */
  webhookResolver?: Resolver;
};

/** Builds the app with all plugins and routes. Does not listen: tests use app.inject(). */
export async function buildApp(opts: BuildAppOptions = {}): Promise<FastifyInstance> {
  const config: Config = { ...defaultConfig, ...opts.config };
  const secrets = opts.secrets ?? (await loadSecrets(pool, config));
  const resolve = opts.webhookResolver ?? defaultResolver;

  const app = Fastify({
    logger: {
      level: config.logLevel,
      // Never log secrets (SPEC: passwords, tokens, webhook secrets, card numbers). Bodies are never logged.
      redact: {
        paths: [
          'req.headers.authorization',
          'req.headers.cookie',
          '*.password',
          '*.token',
          '*.secret',
          '*.card_number',
          '*.cvc',
        ],
        censor: '[redacted]',
      },
      ...(opts.logStream ? { stream: opts.logStream } : {}),
    },
    bodyLimit: JSON_BODY_LIMIT,
    genReqId: () => randomUUID(),
    requestIdHeader: false,
    trustProxy: false,
    // Backstop for slow request bodies (D-082). Node checks it only every 30 s; uploads have their own, exact timer.
    requestTimeout: 60_000,
    // Over-long path params must reach our hooks (401 first, then parseId → 404, D-008) instead of the router's
    // 414 reply, which skips both. 2,048 matches the longest URL we accept anywhere (D-011).
    routerOptions: { maxParamLength: 2048 },
    // Errors raised by the router before any hook runs (malformed percent-encoding in the path, constraint errors)
    // bypass setErrorHandler; route them through the same formatter so they keep the spec's envelope (D-002).
    frameworkErrors: (err, _request, reply) => {
      void sendError(reply as unknown as FastifyReply, toAppError(err));
    },
  }).withTypeProvider<ZodTypeProvider>();

  app.setValidatorCompiler(validatorCompiler);
  app.setSerializerCompiler(serializerCompiler);
  app.decorate('config', config);
  app.decorate('secrets', secrets);

  await app.register(errorHandler);
  await app.register(requestId);
  await app.register(bodyParser);
  await app.register(helmet);
  await app.register(cors, { origin: false }); // no browser client in the spec (D-001)
  await app.register(rateLimit, {
    global: true,
    max: config.rateLimitPerMinute,
    timeWindow: '1 minute',
    errorResponseBuilder: () => errors.rateLimited(),
  });
  await app.register(auth, { secret: secrets.jwtSecret });

  await app.register(
    async (api) => {
      await api.register(healthRoutes);
      await api.register(authRoutes);
      await api.register(orgRoutes);
      await api.register(teamRoutes);
      await api.register(eventRoutes);
      await api.register(orderRoutes);
      await api.register(waitlistRoutes);
      await api.register(checkInRoutes);
      await api.register(refundRoutes);
      await api.register(eventCancelRoutes);
      await api.register(webhookRoutes(resolve));
      // File uploads (D-081, D-082): here no body is ever read by a parser, so the 401/404 checks run before any body
      // error and a caller who can't see the event never learns about the upload (CR-1.22, CR-1.23). The handler then
      // reads and validates the whole multipart body with readUploadedFile() (413 / 400) before it writes anything.
      await api.register(async (uploads) => {
        uploads.removeAllContentTypeParsers();
        uploads.addContentTypeParser('*', (_request, _payload, done) => done(null, undefined));
        await uploads.register(coverRoutes);
        await uploads.register(csvImportRoutes);
      });
    },
    { prefix: '/api' },
  );

  // Delivery worker: runs while the app is up (after listen/ready), stops before the pool closes.
  const webhookWorker = new WebhookWorker({
    allowedHosts: config.webhookAllowedHosts,
    resolve,
    timeoutMs: config.webhookTimeoutMs,
    retryBaseSeconds: config.webhookRetryBaseSeconds,
    pollIntervalMs: config.webhookPollIntervalMs,
    log: app.log,
  });
  app.decorate('webhookWorker', webhookWorker);
  if (config.webhookWorkerEnabled) {
    app.addHook('onReady', async () => webhookWorker.start());
  }
  app.addHook('onClose', async () => webhookWorker.stop());

  // Expiry sweeper (docs/API.md "Expiry"): marks overdue pending orders expired and releases their units.
  const orderSweeper = new OrderSweeper({
    intervalMs: config.orderSweepIntervalMs,
    holdSeconds: config.orderHoldSeconds,
    log: app.log,
  });
  app.decorate('orderSweeper', orderSweeper);
  if (config.orderSweeperEnabled) {
    app.addHook('onReady', async () => orderSweeper.start());
  }
  app.addHook('onClose', async () => orderSweeper.stop());

  return app;
}
