import { sql } from 'drizzle-orm';
import { beforeEach, describe, expect, it } from 'vitest';
import { RetentionJob } from '../src/modules/maintenance/retention.js';
import { createUser, setupTestApp } from './helpers.js';
import { logTask, runHelpers } from './run-helpers.js';

const { request, db, logger, startWorker } = setupTestApp();
let alice: string;
const { startRun, waitForRun } = runHelpers(request, () => alice);
startWorker();

const NOW = new Date('2027-06-01T00:00:00Z');
const job = (batchSize = 500) => new RetentionJob(db, logger, { runRetentionDays: 30, intervalMs: 60_000, batchSize, now: () => NOW });
const count = async (table: string) => Number((await db.execute(sql.raw(`SELECT count(*) AS n FROM ${table}`))).rows[0]!.n);

beforeEach(async () => {
  alice = await createUser(request, 'alice@example.com');
});

async function finishedRunAt(finishedAt: string): Promise<string> {
  const id = await startRun({ tasks: [logTask('a'), logTask('b', ['a'])] });
  await waitForRun(id);
  await db.execute(sql`UPDATE workflow_runs SET finished_at = ${finishedAt} WHERE id = ${id}`);
  return id;
}

describe('retention', () => {
  it('deletes finished runs older than the window with their tasks, attempts and events; keeps recent ones', async () => {
    const old = await finishedRunAt('2027-04-01T00:00:00Z');
    const recent = await finishedRunAt('2027-05-20T00:00:00Z');
    expect(await job().sweep()).toMatchObject({ runs: 1 });
    const left = (await db.execute<{ id: string }>(sql`SELECT id FROM workflow_runs`)).rows.map((r) => r.id);
    expect(left).toEqual([recent]);
    for (const table of ['task_runs', 'task_attempts', 'run_events']) {
      const orphans = await db.execute(sql.raw(`SELECT count(*) AS n FROM ${table} WHERE ${table === 'task_attempts' ? "task_run_id IN (SELECT id FROM task_runs WHERE run_id = '" + old + "')" : "run_id = '" + old + "'"}`));
      expect(Number(orphans.rows[0]!.n), table).toBe(0);
    }
    expect(await count('run_events')).toBeGreaterThan(0); // the recent run's events are still there
  });

  it('never deletes a run that is not finished, however old', async () => {
    const id = await finishedRunAt('2027-01-01T00:00:00Z');
    await db.execute(sql`UPDATE workflow_runs SET status = 'running', finished_at = NULL, created_at = '2026-01-01' WHERE id = ${id}`);
    expect(await job().sweep()).toMatchObject({ runs: 0 });
  });

  it('works in small batches until done', async () => {
    for (let i = 0; i < 5; i++) await finishedRunAt('2027-03-01T00:00:00Z');
    expect(await job(2).sweep()).toMatchObject({ runs: 5 });
    expect(await count('workflow_runs')).toBe(0);
  });

  it('deletes expired refresh tokens but keeps revoked unexpired ones (reuse detection needs them)', async () => {
    await db.execute(sql`UPDATE refresh_tokens SET expires_at = '2027-05-01', revoked_at = NULL`);
    await createUser(request, 'bob@example.com');
    await db.execute(sql`UPDATE refresh_tokens SET expires_at = '2027-07-01', revoked_at = '2027-05-30' WHERE user_id = (SELECT id FROM users WHERE email = 'bob@example.com')`);
    expect(await job().sweep()).toMatchObject({ refreshTokens: 1 });
    expect(await count('refresh_tokens')).toBe(1);
  });

  it('two workers sweeping at once: one does the work, the other steps aside, nothing breaks', async () => {
    for (let i = 0; i < 4; i++) await finishedRunAt('2027-03-01T00:00:00Z');
    const reports = await Promise.all([job(1).sweep(), job(1).sweep()]);
    expect(reports.reduce((n, r) => n + r.runs, 0)).toBe(4);
    expect(await count('workflow_runs')).toBe(0);
  });
});

describe('health and readiness', () => {
  it('/health is liveness only; /ready checks Postgres and Redis', async () => {
    expect((await request().get('/health')).body).toEqual({ status: 'ok' });
    const ready = await request().get('/ready');
    expect(ready.status).toBe(200);
    expect(ready.body).toEqual({ status: 'ready', checks: { postgres: 'ok', redis: 'ok' } });
  });
});
