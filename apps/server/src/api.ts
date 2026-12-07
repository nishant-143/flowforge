import { pino } from 'pino';
import { createApp } from './app.js';
import { loadEnv } from './config/env.js';
import { createDb } from './db/client.js';
import { createRedis } from './lib/redis.js';
import { BullTaskQueue } from './modules/execution/queue.js';

/** API process: serves HTTP. Never executes tasks — it only creates runs and enqueues root tasks. */
const env = loadEnv();
const logger = pino({ level: env.LOG_LEVEL });
const { db, pool } = createDb(env.DATABASE_URL);
const redis = createRedis(env.REDIS_URL);
const taskQueue = new BullTaskQueue(redis, env.TASK_QUEUE_NAME);
const server = createApp({ db, env, logger, taskQueue }).listen(env.PORT, () => logger.info(`API listening on :${env.PORT}`));

/**
 * Graceful shutdown: on SIGTERM (what Docker/Kubernetes send before killing a container) stop
 * accepting connections, let in-flight requests finish, then close Redis and the DB pool.
 */
const shutdown = (signal: string) => {
  logger.info({ signal }, 'Shutting down');
  server.close(async () => {
    await taskQueue.close();
    redis.disconnect();
    await pool.end();
    process.exit(0);
  });
  setTimeout(() => process.exit(1), 10_000).unref();
};
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
