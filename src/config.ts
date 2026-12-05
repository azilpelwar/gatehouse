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
  // Flood backstop only (D-012): every client usually reaches the app from Docker's gateway IP, so the default sits
  // far above what the 50-client benchmark (SPEC:347) sends. The per-email login lockout (SPEC:147) is separate.
  RATE_LIMIT_PER_MINUTE: z.coerce.number().int().min(1).default(1_000_000),
  // SPEC:147: more than 10 failed logins for one email within this window → 429 (D-015). Lowered only in tests.
  LOGIN_FAILURE_WINDOW_SECONDS: z.coerce.number().int().min(1).max(3600).default(60),
  // Password hashes allowed to wait for a worker before register/login answer 429 (D-057). ~6 ms each at 4 workers.
  PASSWORD_WORK_QUEUE_MAX: z.coerce.number().int().min(1).max(1000).default(256),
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
  loginFailureWindowSeconds: number;
  passwordWorkQueueMax: number;
  /** Not an env var: how long a login waits for in-flight attempts of its email before 429 busy (D-015). */
  loginAdmissionTimeoutMs: number;
  orderHoldSeconds: number;
  /** Not env vars: the expiry sweeper's knobs (docs/API.md "Expiry"). Tests shorten or disable it. */
  orderSweeperEnabled: boolean;
  orderSweepIntervalMs: number;
  webhookRetryBaseSeconds: number;
  webhookAllowedHosts: string[];
  /** Not env vars: the delivery worker's knobs. Tests shorten them; SPEC:334 fixes the timeout at 5 s. */
  webhookWorkerEnabled: boolean;
  webhookPollIntervalMs: number;
  webhookTimeoutMs: number;
  /**
   * Not an env var: the longest an upload's file may take to arrive (D-082). The socket is destroyed after that, so
   * a slow sender can't keep up to 5 MB of memory per request. Tests shorten it.
   */
  uploadTimeoutMs: number;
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
    loginFailureWindowSeconds: e.LOGIN_FAILURE_WINDOW_SECONDS,
    passwordWorkQueueMax: e.PASSWORD_WORK_QUEUE_MAX,
    loginAdmissionTimeoutMs: 5_000,
    orderHoldSeconds: e.ORDER_HOLD_SECONDS,
    orderSweeperEnabled: true,
    orderSweepIntervalMs: 1_000,
    webhookRetryBaseSeconds: e.WEBHOOK_RETRY_BASE_SECONDS,
    webhookAllowedHosts: e.WEBHOOK_ALLOWED_HOSTS,
    webhookWorkerEnabled: true,
    webhookPollIntervalMs: 250,
    webhookTimeoutMs: 5_000,
    uploadTimeoutMs: 30_000,
  };
}

export const config: Config = loadConfig();
