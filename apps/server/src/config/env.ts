import { z } from 'zod';

/**
 * Validate process.env ONCE at startup ("fail fast"). A missing secret should stop the process
 * immediately with a clear message, not surface as a confusing 500 on the first login.
 */
const EnvSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  PORT: z.coerce.number().int().default(4000),
  DATABASE_URL: z.url(),
  REDIS_URL: z.url().default('redis://localhost:6379'),
  JWT_ACCESS_SECRET: z.string().min(32, 'JWT_ACCESS_SECRET must be at least 32 characters'),
  ACCESS_TOKEN_TTL_SECONDS: z.coerce.number().int().positive().default(15 * 60),
  REFRESH_TOKEN_TTL_DAYS: z.coerce.number().int().positive().default(30),
  TASK_QUEUE_NAME: z.string().min(1).default('tasks'),
  /** How many tasks ONE worker process executes concurrently (they're mostly I/O-bound: HTTP calls). */
  WORKER_CONCURRENCY: z.coerce.number().int().min(1).max(500).default(10),
  /** How often a busy worker proves it's alive. */
  HEARTBEAT_INTERVAL_MS: z.coerce.number().int().positive().default(5_000),
  /** A running task with no heartbeat for this long is presumed lost (worker died). Must be ≫ heartbeat interval. */
  STALE_TASK_AFTER_MS: z.coerce.number().int().positive().default(30_000),
  /** A queued task not picked up for this long is re-enqueued (its job may have been lost). */
  STUCK_QUEUED_AFTER_MS: z.coerce.number().int().positive().default(60_000),
  RECONCILE_INTERVAL_MS: z.coerce.number().int().positive().default(10_000),
  /**
   * SSE safety net: every open stream re-checks Postgres this often (and sends a keep-alive), so an
   * event whose Pub/Sub notification was lost still arrives. Also keeps proxies from closing idle streams.
   */
  SSE_CATCHUP_INTERVAL_MS: z.coerce.number().int().positive().default(15_000),
  /** Prefix for Redis Pub/Sub channels (lets several environments/test files share one Redis). */
  EVENTS_CHANNEL_PREFIX: z.string().min(1).default('flowforge'),
  /**
   * 32 random bytes, base64 (`openssl rand -base64 32`). Encrypts credentials and webhook secrets at rest.
   * Required: starting without it would mean either refusing every credential or storing them in plain text.
   */
  CREDENTIALS_ENCRYPTION_KEY: z
    .string()
    .refine((k) => Buffer.from(k, 'base64').length === 32, 'must be 32 bytes, base64-encoded (openssl rand -base64 32)'),
  /** Comma-separated old keys, kept only to DECRYPT values sealed before a key rotation. */
  CREDENTIALS_PREVIOUS_KEYS: z
    .string()
    .default('')
    .transform((s) => s.split(',').map((k) => k.trim()).filter(Boolean)),
  /** How often each worker checks for due schedules. Cron has minute precision, so a few seconds is plenty. */
  SCHEDULER_INTERVAL_MS: z.coerce.number().int().positive().default(5_000),
  /** Webhook signatures older (or newer) than this are rejected — limits how long a captured request can be replayed. */
  WEBHOOK_TOLERANCE_SECONDS: z.coerce.number().int().positive().default(300),
  CORS_ORIGIN: z.string().default('http://localhost:5173'),
  LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']).default('info'),
});

export type Env = z.infer<typeof EnvSchema>;

export function loadEnv(source: NodeJS.ProcessEnv = process.env): Env {
  const result = EnvSchema.safeParse(source);
  if (!result.success) {
    const problems = result.error.issues.map((i) => `  - ${i.path.join('.')}: ${i.message}`).join('\n');
    throw new Error(`Invalid environment configuration:\n${problems}`);
  }
  return result.data;
}
