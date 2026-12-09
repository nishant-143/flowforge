import { hostname } from 'node:os';
import { pino } from 'pino';
import { loadEnv } from './config/env.js';
import { createDb } from './db/client.js';
import { createRedis } from './lib/redis.js';
import { RedisEventBus } from './modules/events/event-bus.js';
import { Orchestrator } from './modules/execution/orchestrator.js';
import { BullTaskQueue, createTaskWorker } from './modules/execution/queue.js';
import { Reconciler } from './modules/execution/reconciler.js';
import { createTaskProcessor } from './modules/execution/task-processor.js';
import { SecretBox } from './lib/secret-box.js';
import { CredentialService } from './modules/credentials/credentials.service.js';
import { Scheduler } from './modules/triggers/scheduler.js';
import { createExecutorServices } from './modules/execution/executor-services.js';
import { RetentionJob } from './modules/maintenance/retention.js';

/**
 * Worker process: pulls task jobs from Redis and executes them. Run as many copies as you like
 * (`npm run start:worker` in several terminals) — they coordinate only through Redis (who gets which
 * job) and Postgres (claims and run state). No worker knows about any other.
 */
const env = loadEnv();
const logger = pino({ level: env.LOG_LEVEL }).child({ process: 'worker' });
const workerId = `${hostname()}:${process.pid}`;
// Pool size ≥ concurrency, otherwise tasks wait for a DB connection rather than for real work.
const { db, pool } = createDb(env.DATABASE_URL, env.WORKER_CONCURRENCY + 2);
const redis = createRedis(env.REDIS_URL);
const queue = new BullTaskQueue(redis, env.TASK_QUEUE_NAME); // workers enqueue downstream tasks too
const bus = new RedisEventBus(redis, env.EVENTS_CHANNEL_PREFIX, logger);
const orchestrator = new Orchestrator(db, queue, bus, logger);

// Only the worker (and the API, to encrypt) holds the key. Decrypted secrets live in memory for one HTTP request.
const credentials = new CredentialService(db, SecretBox.fromBase64(env.CREDENTIALS_ENCRYPTION_KEY, env.CREDENTIALS_PREVIOUS_KEYS));
// SSRF-safe HTTP client + killable JSONata threads, shared by every task this process runs.
const services = createExecutorServices(env);
const processor = createTaskProcessor({ db, orchestrator, logger, workerId, heartbeatIntervalMs: env.HEARTBEAT_INTERVAL_MS, credentials, services });
const worker = createTaskWorker(redis, env.TASK_QUEUE_NAME, env.WORKER_CONCURRENCY, processor);
// Fast-path cancellation: every worker hears every cancel; only the one running the task acts on it.
await bus.subscribeControl((msg) => {
  if (msg.type === 'cancel') processor.abort(msg.taskRunIds);
});
worker.on('failed', (job, err) => logger.error({ jobId: job?.id, err }, 'Job crashed (infrastructure error)'));
// Every worker process runs a reconciler; an advisory lock in Postgres lets only one sweep at a time.
const reconciler = new Reconciler(db, orchestrator, queue, logger, {
  staleTaskAfterMs: env.STALE_TASK_AFTER_MS,
  stuckQueuedAfterMs: env.STUCK_QUEUED_AFTER_MS,
  intervalMs: env.RECONCILE_INTERVAL_MS,
});
reconciler.start();
// Every worker runs a scheduler too; FOR UPDATE SKIP LOCKED makes them share the due schedules without overlap.
const scheduler = new Scheduler(db, orchestrator, logger, { intervalMs: env.SCHEDULER_INTERVAL_MS });
scheduler.start();
const retention = new RetentionJob(db, logger, { runRetentionDays: env.RUN_RETENTION_DAYS, intervalMs: env.RETENTION_INTERVAL_MS });
retention.start();
worker.on('ready', () => logger.info({ workerId, concurrency: env.WORKER_CONCURRENCY, queue: env.TASK_QUEUE_NAME }, 'Worker ready'));

/**
 * worker.close() stops fetching NEW jobs and waits for the active ones to finish. Without this, a
 * deploy would kill tasks mid-flight; their locks would expire and they'd be re-run elsewhere
 * (correct thanks to at-least-once + claims, but wasteful and possibly a duplicate side effect).
 */
const shutdown = async (signal: string) => {
  logger.info({ signal }, 'Draining worker');
  setTimeout(() => process.exit(1), 30_000).unref();
  await reconciler.stop();
  await scheduler.stop();
  await retention.stop();
  await worker.close();
  await queue.close();
  await services.close();
  await bus.close();
  redis.disconnect();
  await pool.end();
  process.exit(0);
};
process.on('SIGTERM', () => void shutdown('SIGTERM'));
process.on('SIGINT', () => void shutdown('SIGINT'));
