import { pino } from 'pino';
import { createApp } from './app.js';
import { loadEnv } from './config/env.js';
import { createDb } from './db/client.js';
import { createRedis } from './lib/redis.js';
import { RedisEventBus } from './modules/events/event-bus.js';
import { BullTaskQueue } from './modules/execution/queue.js';

/** API process: serves HTTP. Never executes tasks — it only creates runs and enqueues root tasks. */
const env = loadEnv();
const logger = pino({ level: env.LOG_LEVEL });
const { db, pool } = createDb(env.DATABASE_URL);
const redis = createRedis(env.REDIS_URL);
const taskQueue = new BullTaskQueue(redis, env.TASK_QUEUE_NAME);
const bus = new RedisEventBus(redis, env.EVENTS_CHANNEL_PREFIX, logger);
const server = createApp({ db, redis, env, logger, taskQueue, bus }).listen(env.PORT, () => logger.info(`API listening on :${env.PORT}`));

/**
 * Graceful shutdown: on SIGTERM (what Docker/Kubernetes send before killing a container) stop
 * accepting connections, let in-flight requests finish, then close Redis and the DB pool.
 * SSE streams never "finish" on their own, so server.close() would wait for them forever:
 * closeAllConnections() ends them, and browsers reconnect (with Last-Event-ID) to another instance.
 */
const shutdown = (signal: string) => {
  logger.info({ signal }, 'Shutting down');
  server.close(async () => {
    await bus.close();
    await taskQueue.close();
    redis.disconnect();
    await pool.end();
    process.exit(0);
  });
  server.closeIdleConnections();
  setTimeout(() => server.closeAllConnections(), 2_000).unref(); // grace period, then drop streams
  setTimeout(() => process.exit(1), 10_000).unref();
};
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
