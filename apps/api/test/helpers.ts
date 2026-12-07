import { pino } from 'pino';
import { sql } from 'drizzle-orm';
import supertest from 'supertest';
import { afterAll, beforeEach } from 'vitest';
import { createApp } from '../src/app.js';
import { loadEnv } from '../src/config/env.js';
import { createDb } from '../src/db/client.js';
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
  const { db, pool } = createDb(env.DATABASE_URL);
  const app = createApp({ db, env, logger: pino({ level: 'silent' }) });

  beforeEach(async () => {
    await db.execute(sql`TRUNCATE users, refresh_tokens, workflows, workflow_versions CASCADE`);
  });
  afterAll(() => pool.end());

  return { app, db, env, request: () => supertest(app) };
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
