import { hostname } from 'node:os';
import { pino } from 'pino';
import { loadEnv } from './config/env.js';
import { createDb } from './db/client.js';
import { createRedis } from './lib/redis.js';
import { Orchestrator } from './modules/execution/orchestrator.js';
import { BullTaskQueue, createTaskWorker } from './modules/execution/queue.js';
import { Reconciler } from './modules/execution/reconciler.js';
import { createTaskProcessor } from './modules/execution/task-processor.js';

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
const orchestrator = new Orchestrator(db, queue, logger);

const worker = createTaskWorker(redis, env.TASK_QUEUE_NAME, env.WORKER_CONCURRENCY, createTaskProcessor({ db, orchestrator, logger, workerId, heartbeatIntervalMs: env.HEARTBEAT_INTERVAL_MS }));
worker.on('failed', (job, err) => logger.error({ jobId: job?.id, err }, 'Job crashed (infrastructure error)'));
// Every worker process runs a reconciler; an advisory lock in Postgres lets only one sweep at a time.
const reconciler = new Reconciler(db, orchestrator, queue, logger, {
  staleTaskAfterMs: env.STALE_TASK_AFTER_MS,
  stuckQueuedAfterMs: env.STUCK_QUEUED_AFTER_MS,
  intervalMs: env.RECONCILE_INTERVAL_MS,
});
reconciler.start();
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
  await worker.close();
  await queue.close();
  redis.disconnect();
  await pool.end();
  process.exit(0);
};
process.on('SIGTERM', () => void shutdown('SIGTERM'));
process.on('SIGINT', () => void shutdown('SIGINT'));
