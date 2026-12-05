import { z } from 'zod';

// Empty strings (compose's `${VAR:-}`) count as "unset".
const optionalSecret = z.preprocess(
  (v) => (v === '' ? undefined : v),
  z.string().min(32, 'must be at least 32 characters').optional(),
);

const envSchema = z.object({
  PORT: z.coerce.number().int().min(1).max(65535).default(8080),
  // Required, no fallback: credentials live only in the environment (SPEC: no hardcoded credentials).
  // docker-compose.yml sets it; the app refuses to start without it.
  DATABASE_URL: z.string({ error: 'is required' }).min(1, 'is required'),
  // Unset → generated on first boot and stored in app_secrets (D-006). Never committed.
  JWT_SECRET: optionalSecret,
  CURSOR_SECRET: optionalSecret,
  DB_POOL_MAX: z.coerce.number().int().min(1).max(200).default(20),
  LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']).default('info'),
  // Per-IP backstop against floods only (D-012). Login lockout is per email and DB-backed.
  RATE_LIMIT_PER_MINUTE: z.coerce.number().int().min(1).default(20_000),
  // SPEC runtime contract.
  ORDER_HOLD_SECONDS: z.coerce.number().int().min(1).default(600),
  WEBHOOK_RETRY_BASE_SECONDS: z.coerce.number().min(0).default(2),
  WEBHOOK_ALLOWED_HOSTS: z
    .string()
    .default('')
    .transform((s) =>
      s
        .split(',')
        .map((h) => h.trim().toLowerCase())
        .filter((h) => h.length > 0),
    ),
});

export type Config = {
  port: number;
  databaseUrl: string;
  jwtSecret: string | undefined;
  cursorSecret: string | undefined;
  dbPoolMax: number;
  logLevel: z.infer<typeof envSchema>['LOG_LEVEL'];
  rateLimitPerMinute: number;
  orderHoldSeconds: number;
  webhookRetryBaseSeconds: number;
  webhookAllowedHosts: string[];
};

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const parsed = envSchema.safeParse(env);
  if (!parsed.success) {
    const problems = parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ');
    throw new Error(`Invalid environment: ${problems}`);
  }
  const e = parsed.data;
  return {
    port: e.PORT,
    databaseUrl: e.DATABASE_URL,
    jwtSecret: e.JWT_SECRET,
    cursorSecret: e.CURSOR_SECRET,
    dbPoolMax: e.DB_POOL_MAX,
    logLevel: e.LOG_LEVEL,
    rateLimitPerMinute: e.RATE_LIMIT_PER_MINUTE,
    orderHoldSeconds: e.ORDER_HOLD_SECONDS,
    webhookRetryBaseSeconds: e.WEBHOOK_RETRY_BASE_SECONDS,
    webhookAllowedHosts: e.WEBHOOK_ALLOWED_HOSTS,
  };
}

export const config: Config = loadConfig();
