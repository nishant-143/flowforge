import { spawn, type ChildProcess } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { startFakeApi, type FakeApi } from './fixtures/http-server.js';
import { createUser, setupTestApp } from './helpers.js';
import { httpTask, logTask, retry, runHelpers } from './run-helpers.js';

/**
 * CHAOS TEST: a real worker PROCESS (src/worker.ts, exactly what production runs) is killed with
 * SIGKILL in the middle of a task. SIGKILL can't be caught: no graceful shutdown, no finally blocks,
 * no "I'm leaving" message — the same as a power cut, an OOM kill or a crashed VM.
 * The system must notice by itself (stale heartbeat), retry the task elsewhere, and finish the run.
 */
const { request, env, queueName, startWorker, createReconciler } = setupTestApp();
let alice: string;
let api: FakeApi;
let child: ChildProcess | undefined;
const { startRun, waitFor, waitForRun } = runHelpers(request, () => alice);

beforeAll(async () => {
  api = await startFakeApi();
});
afterAll(async () => {
  child?.kill('SIGKILL');
  await api.close();
});

function spawnWorker(): ChildProcess {
  const serverDir = fileURLToPath(new URL('..', import.meta.url));
  // Run Node DIRECTLY with tsx as a loader. Spawning the `tsx` CLI instead would start a wrapper
  // process whose CHILD is the real worker: SIGKILL would kill only the wrapper and the worker would
  // live on as an orphan (adopted by PID 1). The PID we kill must be the worker itself.
  return spawn(process.execPath, ['--import', 'tsx', 'src/worker.ts'], {
    cwd: serverDir,
    stdio: 'ignore',
    env: {
      ...process.env,
      NODE_ENV: 'test',
      DATABASE_URL: env.DATABASE_URL,
      REDIS_URL: env.REDIS_URL,
      JWT_ACCESS_SECRET: env.JWT_ACCESS_SECRET,
      CREDENTIALS_ENCRYPTION_KEY: env.CREDENTIALS_ENCRYPTION_KEY,
      HTTP_TASK_ALLOWED_CIDRS: env.HTTP_TASK_ALLOWED_CIDRS.join(","),
      TASK_QUEUE_NAME: queueName, // same queue as this test file
      WORKER_CONCURRENCY: '2',
      HEARTBEAT_INTERVAL_MS: '100',
      LOG_LEVEL: 'silent',
    },
  });
}

it('a worker killed with SIGKILL mid-task: the task is retried on another worker and the run completes', async () => {
  alice = await createUser(request, 'alice@example.com'); // after the per-test TRUNCATE
  child = spawnWorker();
  const runId = await startRun({
    tasks: [logTask('start'), httpTask('payment', `${api.url}/slow?ms=1500&tag=payment`, ['start'], retry(3)), logTask('receipt', ['payment'])],
  });

  // Wait until the CHILD process is executing the payment task.
  // Wait until the child is MID-REQUEST: the remote API has received the call but not yet answered.
  // (Killing right after the claim, before the request leaves, is also survivable — but then the
  // remote side would see only one call and we couldn't demonstrate the duplicate-side-effect case.)
  await waitFor(runId, (r) => r.task('payment').status === 'running', 30_000);
  while (!api.hits.get('/slow')) await new Promise((r) => setTimeout(r, 10));
  expect(child.pid).toBeDefined();

  child.kill('SIGKILL'); // 💥
  const killedAt = Date.now();

  // A healthy worker + reconciler (in this process) take over.
  startWorker({ workerId: 'survivor' });
  createReconciler().start();

  const { run, task } = await waitForRun(runId, 20_000);
  expect(run.status).toBe('succeeded');

  const attempts = task('payment').attempts;
  expect(attempts).toHaveLength(2);
  expect(attempts[0]).toMatchObject({ attempt: 1, status: 'failed', error: { name: 'WorkerLostError', retryable: true } });
  expect(attempts[0]!.workerId).toMatch(new RegExp(`:${child.pid}$`)); // it really was the killed process
  expect(attempts[1]).toMatchObject({ attempt: 2, status: 'succeeded', workerId: 'survivor' });
  expect(task('receipt').status).toBe('succeeded');

  // Detected via heartbeat staleness (1 s in tests), not BullMQ's 30 s lock expiry.
  expect(new Date(attempts[0]!.finishedAt).getTime() - killedAt).toBeLessThan(5_000);

  // The honest consequence of at-least-once: the remote API saw the request TWICE…
  expect(api.hits.get('/slow')).toBe(2);
  // …but both carried the same Idempotency-Key, so an idempotent API would apply it once.
  expect(new Set(api.keys.get('/slow'))).toEqual(new Set([`${runId}:payment`]));
}, 60_000);
