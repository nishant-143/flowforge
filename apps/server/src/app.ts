import cookieParser from 'cookie-parser';
import cors from 'cors';
import express, { type Express } from 'express';
import helmet from 'helmet';
import { pinoHttp } from 'pino-http';
import type { Logger } from 'pino';
import { sql } from 'drizzle-orm';
import type { Database } from './db/client.js';
import { errorHandler, notFoundHandler } from './middleware/error-handler.js';
import { authRouter } from './modules/auth/auth.routes.js';
import { AuthService } from './modules/auth/auth.service.js';
import { TokenService } from './lib/tokens.js';
import { workflowsRouter } from './modules/workflows/workflows.routes.js';
import { WorkflowService } from './modules/workflows/workflows.service.js';
import { Orchestrator } from './modules/execution/orchestrator.js';
import type { TaskQueue } from './modules/execution/queue.js';
import { runsRouter } from './modules/execution/runs.routes.js';
import { RunService } from './modules/execution/runs.service.js';
import type { Env } from './config/env.js';
import type { EventBus } from './modules/events/event-bus.js';
import { eventsRouter } from './modules/events/events.routes.js';

export interface AppDeps {
  db: Database;
  env: Env;
  logger: Logger;
  taskQueue: TaskQueue;
  bus: EventBus;
}

/**
 * Composition root: the one place objects are constructed and wired together ("dependency injection"
 * without a framework). Tests call createApp() with a test database; server.ts calls it with the real one.
 * Nothing here listens on a port, so Supertest can drive the app in-process.
 */
export function createApp({ db, env, logger, taskQueue, bus }: AppDeps): Express {
  const tokens = new TokenService(env.JWT_ACCESS_SECRET, env.ACCESS_TOKEN_TTL_SECONDS);
  const auth = new AuthService(db, tokens, env.REFRESH_TOKEN_TTL_DAYS);
  const workflowService = new WorkflowService(db);
  const runService = new RunService(db, new Orchestrator(db, taskQueue, bus, logger));

  const app = express();
  app.disable('x-powered-by');
  app.use(helmet());
  app.use(cors({ origin: env.CORS_ORIGIN.split(','), credentials: true, exposedHeaders: ['ETag', 'Location'] }));
  app.use(express.json({ limit: '1mb' }));
  app.use(cookieParser());
  app.use(pinoHttp({ logger, autoLogging: env.NODE_ENV !== 'test' }));

  app.get('/health', async (_req, res) => {
    await db.execute(sql`select 1`);
    res.json({ status: 'ok' });
  });

  app.use('/api/auth', authRouter(auth, tokens, { secureCookies: env.NODE_ENV === 'production' }));

  app.use('/api/workflows', workflowsRouter(workflowService, tokens));
  app.use('/api', runsRouter(runService, tokens));
  app.use('/api', eventsRouter({ db, runs: runService, bus, tokens, logger }, { catchUpIntervalMs: env.SSE_CATCHUP_INTERVAL_MS }));

  app.use(notFoundHandler);
  app.use(errorHandler);
  return app;
}
