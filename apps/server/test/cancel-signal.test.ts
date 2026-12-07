import { afterAll, beforeAll, beforeEach, expect, it } from 'vitest';
import { startFakeApi, type FakeApi } from './fixtures/http-server.js';
import { createUser, setupTestApp } from './helpers.js';
import { httpTask, runHelpers } from './run-helpers.js';

/**
 * Heartbeats are effectively OFF here (60 s) and nothing reconciles, so the ONLY way a running task
 * can learn about a cancel quickly is the Pub/Sub control message. "Worker slot freed" is observed as
 * BullMQ's active-job count dropping to zero.
 */
const { request, startWorker, taskQueue } = setupTestApp({ HEARTBEAT_INTERVAL_MS: '60000', STALE_TASK_AFTER_MS: '600000' });

let api: FakeApi;
let alice: string;
const { startRun, waitFor } = runHelpers(request, () => alice);

beforeAll(async () => {
  api = await startFakeApi();
});
afterAll(() => api.close());
beforeEach(async () => {
  alice = await createUser(request, 'alice@example.com');
});

async function activeCountAfterCancel(waitMs: number): Promise<{ active: number; elapsedMs: number }> {
  const runId = await startRun({ tasks: [httpTask('slow', `${api.url}/slow?ms=3000`)] });
  await waitFor(runId, (r) => r.task('slow').status === 'running');
  const t0 = performance.now();
  await request().post(`/api/runs/${runId}/cancel`).set('Authorization', alice).expect(200);
  const deadline = Date.now() + waitMs;
  let active = await taskQueue.queue.getActiveCount();
  while (active > 0 && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 10));
    active = await taskQueue.queue.getActiveCount();
  }
  return { active, elapsedMs: performance.now() - t0 };
}

it('aborts the executing task within milliseconds via the Pub/Sub control channel', async () => {
  const worker = startWorker({ concurrency: 1 });
  try {
    const { active, elapsedMs } = await activeCountAfterCancel(1000);
    expect(active).toBe(0);
    expect(elapsedMs).toBeLessThan(500); // vs. up to a heartbeat interval (60 s here) without it
  } finally {
    await worker.close();
  }
});

it('control: a worker NOT listening keeps running the cancelled task (proves the test above is sensitive)', async () => {
  const worker = startWorker({ concurrency: 1, listenForCancel: false });
  try {
    const { active } = await activeCountAfterCancel(1000);
    expect(active).toBe(1); // still busy: nothing told it to stop
  } finally {
    await worker.close(); // waits for the 3 s request to finish
  }
});
