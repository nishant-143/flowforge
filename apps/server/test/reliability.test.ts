import { sql } from 'drizzle-orm';
import { eq } from 'drizzle-orm';
import type { Worker } from 'bullmq';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { taskRuns } from '../src/db/schema.js';
import { startFakeApi, type FakeApi } from './fixtures/http-server.js';
import { createUser, setupTestApp } from './helpers.js';
import { httpTask, logTask, retry, runHelpers } from './run-helpers.js';

const { request, startWorker, createReconciler, taskQueue, orchestrator, db } = setupTestApp();

let api: FakeApi;
let worker: Worker;
let alice: string;
const { startRun, getRun, waitFor, waitForRun } = runHelpers(request, () => alice);

beforeAll(async () => {
  api = await startFakeApi();
  worker = startWorker({ concurrency: 10 });
  createReconciler().start();
});
afterAll(() => api.close());
beforeEach(async () => {
  api.hits.clear();
  api.keys.clear();
  api.broken.clear();
  alice = await createUser(request, 'alice@example.com');
});

const ms = (iso: string) => new Date(iso).getTime();
const uniq = () => Math.random().toString(36).slice(2);

// ─────────────────────────────────────────────────────────────────────────────────────────────────
describe('retries', () => {
  it('retries a transient failure (503) with backoff until it succeeds, recording every attempt', async () => {
    const runId = await startRun({ tasks: [httpTask('flaky', `${api.url}/flaky?key=${uniq()}&fail=2&status=503`, [], retry(3, 100))] });
    const { run, task } = await waitForRun(runId);

    expect(run.status).toBe('succeeded');
    const t = task('flaky');
    expect(t.attempt).toBe(3);
    expect(t.attempts.map((a) => a.status)).toEqual(['failed', 'failed', 'succeeded']);
    expect(t.attempts[0]!.error).toMatchObject({ status: 503, retryable: true });
    // Backoff respected: fixed 100 ms with equal jitter → at least 50 ms between attempts
    expect(ms(t.attempts[1]!.startedAt) - ms(t.attempts[0]!.finishedAt)).toBeGreaterThanOrEqual(45);
    // Every attempt sent the SAME idempotency key (it identifies the logical operation, not the attempt)
    expect(new Set(api.keys.get('/flaky'))).toEqual(new Set([`${runId}:flaky`]));
  });

  it('does NOT retry a permanent failure (404), even with attempts left', async () => {
    const runId = await startRun({ tasks: [httpTask('missing', `${api.url}/status/404`, [], retry(5))] });
    const { task } = await waitForRun(runId);
    expect(task('missing').status).toBe('failed');
    expect(task('missing').attempts).toHaveLength(1);
    expect(task('missing').error).toMatchObject({ status: 404, retryable: false });
  });

  it('gives up after maxAttempts and then skips descendants', async () => {
    const runId = await startRun({
      tasks: [httpTask('down', `${api.url}/flaky?key=${uniq()}&fail=99`, [], retry(2)), logTask('after', ['down'])],
    });
    const { run, task } = await waitForRun(runId);
    expect(run.status).toBe('failed');
    expect(task('down').attempts.map((a) => a.status)).toEqual(['failed', 'failed']);
    expect(task('after').status).toBe('skipped');
  });

  it("honours the server's Retry-After header over our shorter backoff", async () => {
    const runId = await startRun({ tasks: [httpTask('rl', `${api.url}/rate-limited?key=${uniq()}`, [], retry(2, 10))] });
    const { task } = await waitForRun(runId);
    const [first, second] = task('rl').attempts;
    expect(first!.error).toMatchObject({ status: 429, retryAfterMs: 1000 });
    expect(ms(second!.startedAt) - ms(first!.finishedAt)).toBeGreaterThanOrEqual(950);
    expect(second!.status).toBe('succeeded');
  });

  it('does not retry template errors (same input → same failure)', async () => {
    const runId = await startRun({
      tasks: [logTask('a'), httpTask('b', `${api.url}/users/{{ tasks.a.output.nope }}`, ['a'], retry(3))],
    });
    const { task } = await waitForRun(runId);
    expect(task('b').attempts).toHaveLength(1);
    expect(task('b').error).toMatchObject({ name: 'TemplateError', retryable: false });
  });
});

// ─────────────────────────────────────────────────────────────────────────────────────────────────
describe('reconciler (self-healing)', () => {
  it('detects a task whose worker died (stale heartbeat) and retries it on a healthy worker', async () => {
    await worker.pause();
    const runId = await startRun({ tasks: [httpTask('job', `${api.url}/users/1`, [], retry(2))] });
    // Simulate a worker that claimed the task and then died 10 s ago: running, stale heartbeat.
    await db
      .update(taskRuns)
      .set({ status: 'running', attempt: 1, workerId: 'ghost-worker:999', startedAt: sql`now() - interval '10 seconds'`, heartbeatAt: sql`now() - interval '10 seconds'` })
      .where(eq(taskRuns.runId, runId))
      .finally(() => worker.resume()); // the original job is delivered, sees 'running', and is dropped as stale

    const { run, task } = await waitForRun(runId);
    expect(run.status).toBe('succeeded');
    expect(task('job').attempts).toMatchObject([
      { attempt: 1, status: 'failed', workerId: 'ghost-worker:999', error: { name: 'WorkerLostError', retryable: true } },
      { attempt: 2, status: 'succeeded', workerId: 'test-worker' },
    ]);
  });

  it('re-enqueues a task whose job never reached Redis (crash between COMMIT and enqueue)', async () => {
    await worker.pause();
    const runId = await startRun({ tasks: [logTask('root'), logTask('next', ['root'])] });
    try {
      await taskQueue.queue.drain(); // the job is gone; Postgres still says 'queued'
      expect(await taskQueue.queue.getWaitingCount()).toBe(0);
    } finally {
      worker.resume();
    }

    const { run } = await waitForRun(runId, 8_000); // reconciler notices after STUCK_QUEUED_AFTER_MS (1 s in tests)
    expect(run.status).toBe('succeeded');
  });

  it('fencing: a completion from a superseded attempt is ignored', async () => {
    await worker.pause();
    try {
      const runId = await startRun({ tasks: [logTask('t')] });
      const [row] = await db.select().from(taskRuns).where(eq(taskRuns.runId, runId));
      // Attempt 2 now owns the task (attempt 1's worker was declared lost and replaced).
      await db.update(taskRuns).set({ status: 'running', attempt: 2, startedAt: new Date(), heartbeatAt: new Date() }).where(eq(taskRuns.id, row!.id));

      expect(await orchestrator.completeTask(row!.id, 1, { ok: true, output: 'from the zombie' })).toBe('stale');
      expect(await orchestrator.completeTask(row!.id, 2, { ok: true, output: 'from the owner' })).toBe('succeeded');
      const { task, run } = await getRun(runId);
      expect(task('t').output).toBe('from the owner');
      expect(run.status).toBe('succeeded');
    } finally {
      // Always resume, or one failing test would leave the worker paused and hang every later test.
      await taskQueue.queue.drain();
      worker.resume();
    }
  });

  it('only one reconciler sweeps at a time (Postgres advisory lock)', async () => {
    let release!: () => void;
    const held = new Promise<void>((r) => (release = r));
    let acquired!: () => void;
    const isHeld = new Promise<void>((r) => (acquired = r));
    // Another "reconciler" holds the lock inside its transaction…
    const holder = db.transaction(async (tx) => {
      await tx.execute(sql`select pg_advisory_xact_lock(72440001)`);
      acquired();
      await held;
    });
    await isHeld;
    expect(await createReconciler().runOnce()).toEqual({ skipped: true, lost: 0, requeued: 0 });
    release();
    await holder;
    expect((await createReconciler().runOnce()).skipped).toBe(false);
  });
});

// ─────────────────────────────────────────────────────────────────────────────────────────────────
describe('cancellation', () => {
  it('cancels pending tasks immediately and aborts the executing one at its next heartbeat', async () => {
    const runId = await startRun({ tasks: [httpTask('slow', `${api.url}/slow?ms=5000&tag=${uniq()}`), logTask('after', ['slow'])] });
    await waitFor(runId, (r) => r.task('slow').status === 'running');

    const t0 = Date.now();
    const res = await request().post(`/api/runs/${runId}/cancel`).set('Authorization', alice);
    expect(res.status).toBe(200);
    expect(res.body.run.status).toBe('cancelled');
    expect(res.body.tasks.map((t: { status: string }) => t.status)).toEqual(['cancelled', 'cancelled']);

    // The worker's job ends far sooner than the 5 s request: the heartbeat noticed and aborted fetch().
    while ((await taskQueue.queue.getActiveCount()) > 0) {
      expect(Date.now() - t0, 'worker slot freed promptly').toBeLessThan(2000);
      await new Promise((r) => setTimeout(r, 25));
    }
    const { task } = await getRun(runId);
    expect(task('slow').attempts).toMatchObject([{ attempt: 1, status: 'cancelled' }]);
    expect(task('after')).toMatchObject({ status: 'cancelled', attempt: 0, startedAt: null }); // never started
  });

  it('refuses to cancel a finished run', async () => {
    const runId = await startRun({ tasks: [logTask('a')] });
    await waitForRun(runId);
    const res = await request().post(`/api/runs/${runId}/cancel`).set('Authorization', alice);
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('RUN_NOT_ACTIVE');
  });
});

// ─────────────────────────────────────────────────────────────────────────────────────────────────
describe('resume from failure', () => {
  it('re-runs only the failed task and what it blocked; reuses outputs of tasks that succeeded', async () => {
    //   a ──▶ b(broken) ──▶ c (uses a's output)
    //   └──▶ d
    api.broken.add('b');
    const runId = await startRun({
      tasks: [
        httpTask('a', `${api.url}/switch/a`),
        httpTask('b', `${api.url}/switch/b`, ['a']),
        logTask('c', ['b'], 'a said {{ tasks.a.output.body.ok }}'),
        httpTask('d', `${api.url}/switch/d`, ['a']),
      ],
    });
    const failed = await waitForRun(runId);
    expect(failed.tasks.map((t) => [t.taskKey, t.status])).toEqual([
      ['a', 'succeeded'],
      ['b', 'failed'],
      ['c', 'skipped'],
      ['d', 'succeeded'],
    ]);

    api.broken.delete('b'); // "fix the downstream API"
    const res = await request().post(`/api/runs/${runId}/resume`).set('Authorization', alice);
    expect(res.status).toBe(202);

    const { run, task } = await waitForRun(runId);
    expect(run).toMatchObject({ status: 'succeeded', resumeCount: 1, error: null });
    expect(api.hits.get('/switch/a')).toBe(1); // NOT re-run
    expect(api.hits.get('/switch/d')).toBe(1); // NOT re-run
    expect(api.hits.get('/switch/b')).toBe(2);
    expect(task('b').attempts.map((a) => [a.attempt, a.status])).toEqual([
      [1, 'failed'],
      [2, 'succeeded'],
    ]);
    expect(task('c').output.message).toBe('a said a'); // a's output from the ORIGINAL execution
  });

  it('gives a resumed task a fresh retry budget', async () => {
    const key = uniq();
    const runId = await startRun({ tasks: [httpTask('f', `${api.url}/flaky?key=${key}&fail=3`, [], retry(2))] });
    expect((await waitForRun(runId)).run.status).toBe('failed'); // attempts 1, 2 fail
    await request().post(`/api/runs/${runId}/resume`).set('Authorization', alice);
    const { run, task } = await waitForRun(runId); // attempt 3 fails (retryable), attempt 4 succeeds
    expect(run.status).toBe('succeeded');
    expect(task('f')).toMatchObject({ attempt: 4, maxAttempts: 4 });
  });

  it('can resume a cancelled run', async () => {
    const runId = await startRun({ tasks: [logTask('a'), httpTask('s', `${api.url}/slow?ms=600&tag=${uniq()}`, ['a'])] });
    await waitFor(runId, (r) => r.task('s').status === 'running');
    await request().post(`/api/runs/${runId}/cancel`).set('Authorization', alice);
    await request().post(`/api/runs/${runId}/resume`).set('Authorization', alice);
    const { run, task } = await waitForRun(runId);
    expect(run.status).toBe('succeeded');
    expect(task('s').attempts.map((a) => a.status)).toEqual(['cancelled', 'succeeded']);
  });

  it('refuses to resume a run that succeeded; other users get 404', async () => {
    const runId = await startRun({ tasks: [logTask('a')] });
    await waitForRun(runId);
    expect((await request().post(`/api/runs/${runId}/resume`).set('Authorization', alice)).status).toBe(409);
    const bob = await createUser(request, 'bob@example.com');
    expect((await request().post(`/api/runs/${runId}/resume`).set('Authorization', bob)).status).toBe(404);
    expect((await request().post(`/api/runs/${runId}/cancel`).set('Authorization', bob)).status).toBe(404);
  });
});
