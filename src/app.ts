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
import { eventRoutes } from './modules/events/routes.js';
import { healthRoutes } from './modules/health/routes.js';
import { orgRoutes } from './modules/orgs/routes.js';
import { auth } from './plugins/auth.js';
import { bodyParser } from './plugins/body-parser.js';
import { errorHandler, sendError, toAppError } from './plugins/error-handler.js';
import { requestId } from './plugins/request-id.js';

export const JSON_BODY_LIMIT = 100 * 1024; // 100 KB (D-011)

declare module 'fastify' {
  interface FastifyInstance {
    config: Config;
    secrets: Secrets;
  }
}

export type BuildAppOptions = {
  config?: Partial<Config>;
  secrets?: Secrets;
  /** Tests only: capture log output to check that no secret is ever logged. */
  logStream?: NodeJS.WritableStream;
};

/** Builds the app with all plugins and routes. Does not listen: tests use app.inject(). */
export async function buildApp(opts: BuildAppOptions = {}): Promise<FastifyInstance> {
  const config: Config = { ...defaultConfig, ...opts.config };
  const secrets = opts.secrets ?? (await loadSecrets(pool, config));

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
      await api.register(eventRoutes);
    },
    { prefix: '/api' },
  );

  return app;
}
