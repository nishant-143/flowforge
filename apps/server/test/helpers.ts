import { randomUUID } from 'node:crypto';
import type { Worker } from 'bullmq';
import { pino } from 'pino';
import { sql } from 'drizzle-orm';
import supertest from 'supertest';
import { afterAll, beforeEach } from 'vitest';
import { createApp } from '../src/app.js';
import { loadEnv } from '../src/config/env.js';
import { createDb } from '../src/db/client.js';
import { createRedis } from '../src/lib/redis.js';
import { RedisEventBus, type EventBus } from '../src/modules/events/event-bus.js';
import { Orchestrator } from '../src/modules/execution/orchestrator.js';
import { BullTaskQueue, createTaskWorker } from '../src/modules/execution/queue.js';
import { Reconciler } from '../src/modules/execution/reconciler.js';
import { createTaskProcessor } from '../src/modules/execution/task-processor.js';
import { TEST_DATABASE_URL } from './global-setup.js';
import { isPgError } from '../src/lib/errors.js';
import { SecretBox } from '../src/lib/secret-box.js';
import { CredentialService } from '../src/modules/credentials/credentials.service.js';
import { Scheduler } from '../src/modules/triggers/scheduler.js';
import { createExecutorServices } from '../src/modules/execution/executor-services.js';

/** Fixed, test-only key (32 zero-ish bytes would also do; a real deployment uses `openssl rand -base64 32`). */
export const TEST_ENCRYPTION_KEY = Buffer.alloc(32, 7).toString('base64');

/** One app + pool per test file; tables wiped before each test so tests can't leak state into each other. */
export function setupTestApp(envOverrides: Record<string, string> = {}) {
  const env = loadEnv({
    NODE_ENV: 'test',
    DATABASE_URL: TEST_DATABASE_URL,
    JWT_ACCESS_SECRET: 'test-secret-that-is-at-least-32-characters',
    LOG_LEVEL: 'silent',
    CREDENTIALS_ENCRYPTION_KEY: TEST_ENCRYPTION_KEY,
    // Test fixtures (fake APIs) listen on loopback. The SSRF tests build their own strict policy.
    HTTP_TASK_ALLOWED_CIDRS: '127.0.0.0/8,::1/128',
    // Most test files sign in and start runs far faster than any human; rate-limit.test.ts turns this on.
    RATE_LIMITS_ENABLED: 'false',
    // Fast reliability timings so tests observe heartbeats/reconciliation in ~1 s, not minutes.
    HEARTBEAT_INTERVAL_MS: '100',
    STALE_TASK_AFTER_MS: '1000',
    STUCK_QUEUED_AFTER_MS: '1000',
    RECONCILE_INTERVAL_MS: '200',
    // Unique Pub/Sub namespace per test file (like the queue name): files can't hear each other's events.
    EVENTS_CHANNEL_PREFIX: `test-${randomUUID()}`,
    ...envOverrides,
  });
  const { db, pool } = createDb(env.DATABASE_URL, 30);
  const logger = pino({ level: 'silent' });
  // A unique queue name per test file: test files never steal each other's jobs.
  const queueName = `test-${randomUUID()}`;
  const redis = createRedis(env.REDIS_URL);
  const taskQueue = new BullTaskQueue(redis, queueName);
  const bus = new RedisEventBus(redis, env.EVENTS_CHANNEL_PREFIX, logger);
  const orchestrator = new Orchestrator(db, taskQueue, bus, logger);
  const app = createApp({ db, redis, env, logger, taskQueue, bus });
  const box = SecretBox.fromBase64(env.CREDENTIALS_ENCRYPTION_KEY, env.CREDENTIALS_PREVIOUS_KEYS);
  const credentials = new CredentialService(db, box);
  const services = createExecutorServices(env);
  const workers: Worker[] = [];

  /** Starts an in-process worker — the same code `src/worker.ts` runs, minus process plumbing. */
  function startWorker(opts: { concurrency?: number; workerId?: string; orchestrator?: Orchestrator; bus?: EventBus; listenForCancel?: boolean } = {}): Worker {
    const processor = createTaskProcessor({
      db,
      orchestrator: opts.orchestrator ?? orchestrator,
      logger,
      workerId: opts.workerId ?? 'test-worker',
      heartbeatIntervalMs: env.HEARTBEAT_INTERVAL_MS,
      credentials,
      services,
    });
    const worker = createTaskWorker(redis, queueName, opts.concurrency ?? 10, processor);
    if (opts.listenForCancel !== false) {
      void (opts.bus ?? bus).subscribeControl((msg) => {
        if (msg.type === 'cancel') processor.abort(msg.taskRunIds);
      });
    }
    workers.push(worker);
    return worker;
  }

  const reconcilers: Reconciler[] = [];
  function createReconciler(): Reconciler {
    const r = new Reconciler(db, orchestrator, taskQueue, logger, {
      staleTaskAfterMs: env.STALE_TASK_AFTER_MS,
      stuckQueuedAfterMs: env.STUCK_QUEUED_AFTER_MS,
      intervalMs: env.RECONCILE_INTERVAL_MS,
    });
    reconcilers.push(r);
    return r;
  }

  /** A scheduler with a controllable clock. Tests call tick() directly instead of start(). */
  function createScheduler(now: () => Date, batchSize?: number): Scheduler {
    return new Scheduler(db, orchestrator, logger, { intervalMs: 60_000, now, batchSize });
  }

  beforeEach(async () => {
    // TRUNCATE takes exclusive locks table by table. If a worker is still finishing a run from the previous
    // test, its transaction (run row → task rows) and TRUNCATE can lock in opposite orders: a deadlock, and
    // Postgres aborts one side (40P01). That's a property of the test setup, not of the product: retry.
    for (let attempt = 1; ; attempt++) {
      try {
        await db.execute(
          sql`TRUNCATE users, refresh_tokens, workflows, workflow_versions, workflow_runs, task_runs, task_attempts, run_events, credentials, workflow_triggers CASCADE`,
        );
        break;
      } catch (err) {
        if (attempt >= 5 || !isPgError(err, '40P01')) throw err;
      }
    }
  });
  afterAll(async () => {
    await Promise.all(reconcilers.map((r) => r.stop()));
    await Promise.all(workers.map((w) => w.close()));
    await taskQueue.queue.obliterate({ force: true });
    await taskQueue.close();
    await services.close();
    await bus.close();
    redis.disconnect();
    await pool.end();
  });

  return { app, db, redis, env, bus, box, logger, taskQueue, orchestrator, credentials, startWorker, createReconciler, createScheduler, queueName, request: () => supertest(app) };
}

/** Extract the raw refresh token value from a Set-Cookie header. */
export function refreshCookieFrom(res: { headers: Record<string, unknown> }): string | undefined {
  const cookies = (res.headers['set-cookie'] as string[] | undefined) ?? [];
  const match = cookies.map((c) => /^ff_refresh=([^;]*)/.exec(c)).find(Boolean);
  return match?.[1] || undefined;
}

/** Registers a user and returns a ready-to-use Authorization header value. */
export async function createUser(request: () => supertest.Agent, email: string): Promise<string> {
  const res = await request().post('/api/auth/register').send({ email, password: 'password123', name: email.split('@')[0] });
  if (res.status !== 201) throw new Error(`register failed: ${res.status} ${JSON.stringify(res.body)}`);
  return `Bearer ${res.body.accessToken}`;
}
