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
import { Orchestrator } from '../src/modules/execution/orchestrator.js';
import { BullTaskQueue, createTaskWorker } from '../src/modules/execution/queue.js';
import { createTaskProcessor } from '../src/modules/execution/task-processor.js';
import { TEST_DATABASE_URL } from './global-setup.js';

/** One app + pool per test file; tables wiped before each test so tests can't leak state into each other. */
export function setupTestApp(envOverrides: Record<string, string> = {}) {
  const env = loadEnv({
    NODE_ENV: 'test',
    DATABASE_URL: TEST_DATABASE_URL,
    JWT_ACCESS_SECRET: 'test-secret-that-is-at-least-32-characters',
    LOG_LEVEL: 'silent',
    ...envOverrides,
  });
  const { db, pool } = createDb(env.DATABASE_URL, 30);
  const logger = pino({ level: 'silent' });
  // A unique queue name per test file: test files never steal each other's jobs.
  const queueName = `test-${randomUUID()}`;
  const redis = createRedis(env.REDIS_URL);
  const taskQueue = new BullTaskQueue(redis, queueName);
  const orchestrator = new Orchestrator(db, taskQueue, logger);
  const app = createApp({ db, env, logger, taskQueue });
  const workers: Worker[] = [];

  /** Starts an in-process worker — the same code `src/worker.ts` runs, minus process plumbing. */
  function startWorker(opts: { concurrency?: number; workerId?: string; orchestrator?: Orchestrator } = {}): Worker {
    const processor = createTaskProcessor({ db, orchestrator: opts.orchestrator ?? orchestrator, logger, workerId: opts.workerId ?? 'test-worker' });
    const worker = createTaskWorker(redis, queueName, opts.concurrency ?? 10, processor);
    workers.push(worker);
    return worker;
  }

  beforeEach(async () => {
    await db.execute(sql`TRUNCATE users, refresh_tokens, workflows, workflow_versions, workflow_runs, task_runs CASCADE`);
  });
  afterAll(async () => {
    await Promise.all(workers.map((w) => w.close()));
    await taskQueue.queue.obliterate({ force: true });
    await taskQueue.close();
    redis.disconnect();
    await pool.end();
  });

  return { app, db, env, taskQueue, orchestrator, startWorker, request: () => supertest(app) };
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
