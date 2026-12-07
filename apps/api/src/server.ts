import { pino } from 'pino';
import { createApp } from './app.js';
import { loadEnv } from './config/env.js';
import { createDb } from './db/client.js';

const env = loadEnv();
const logger = pino({ level: env.LOG_LEVEL });
const { db, pool } = createDb(env.DATABASE_URL);
const server = createApp({ db, env, logger }).listen(env.PORT, () => logger.info(`API listening on :${env.PORT}`));

/**
 * Graceful shutdown: on SIGTERM (what Docker/Kubernetes send before killing a container) stop
 * accepting new connections, let in-flight requests finish, then close the DB pool.
 * Without this, deploys cut requests off mid-flight.
 */
const shutdown = (signal: string) => {
  logger.info({ signal }, 'Shutting down');
  server.close(async () => {
    await pool.end();
    process.exit(0);
  });
  setTimeout(() => process.exit(1), 10_000).unref(); // don't hang forever
};
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
