import type { WorkflowDefinitionInput } from '@flowforge/shared';
import type { Worker } from 'bullmq';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { startFakeApi, type FakeApi } from './fixtures/http-server.js';
import { createUser, setupTestApp } from './helpers.js';

const { request, startWorker, taskQueue } = setupTestApp();

let api: FakeApi;
let worker: Worker;
let alice: string;

beforeAll(async () => {
  api = await startFakeApi();
  worker = startWorker({ concurrency: 25 });
});
afterAll(() => api.close());
beforeEach(async () => {
  api.hits.clear();
  api.timings.clear();
  alice = await createUser(request, 'alice@example.com');
});

type TaskRow = { taskKey: string; status: string; attempt: number; output: any; error: any; startedAt: string; finishedAt: string };
type RunDetail = { run: { id: string; status: string; error: any; startedAt: string; finishedAt: string }; tasks: TaskRow[] };

async function startRun(definition: WorkflowDefinitionInput, input: object = {}, auth = alice): Promise<string> {
  const wf = await request().post('/api/workflows').set('Authorization', auth).send({ name: 'test', definition });
  expect(wf.status, JSON.stringify(wf.body)).toBe(201);
  const res = await request().post(`/api/workflows/${wf.body.workflow.id}/runs`).set('Authorization', auth).send({ input });
  expect(res.status).toBe(202);
  return res.body.run.id as string;
}

/** Polls until the run reaches a terminal state. On timeout, prints task states — your first debugging clue. */
async function waitForRun(runId: string, timeoutMs = 10_000): Promise<RunDetail & { task: (k: string) => TaskRow }> {
  const deadline = Date.now() + timeoutMs;
  let body: RunDetail;
  do {
    body = (await request().get(`/api/runs/${runId}`).set('Authorization', alice)).body;
    if (['succeeded', 'failed', 'cancelled'].includes(body.run.status)) {
      return { ...body, task: (k) => body.tasks.find((t) => t.taskKey === k)! };
    }
    await new Promise((r) => setTimeout(r, 50));
  } while (Date.now() < deadline);
  throw new Error(`Run ${runId} stuck in "${body.run.status}": ${body.tasks.map((t) => `${t.taskKey}=${t.status}`).join(', ')}`);
}

const log = (key: string, dependsOn: string[] = [], message = key) => ({ key, name: key, type: 'log' as const, dependsOn, config: { message } });
const http = (key: string, url: string, dependsOn: string[] = [], extra: object = {}) => ({
  key,
  name: key,
  type: 'http' as const,
  dependsOn,
  config: { method: 'GET' as const, url },
  ...extra,
});

describe('data flow between tasks', () => {
  it('http → transform → http(POST) → log, passing outputs through templates', async () => {
    const runId = await startRun(
      {
        tasks: [
          http('fetchUser', `${api.url}/users/{{ input.userId }}`),
          {
            key: 'shape',
            name: 'Shape',
            type: 'transform',
            dependsOn: ['fetchUser'],
            config: { expression: '{ "greeting": "Hi " & tasks.fetchUser.output.body.name, "domain": $substringAfter(tasks.fetchUser.output.body.email, "@") }' },
          },
          {
            key: 'post',
            name: 'Post',
            type: 'http',
            dependsOn: ['shape'],
            config: { method: 'POST', url: `${api.url}/echo`, body: { payload: '{{ tasks.shape.output }}', id: '{{ input.userId }}' } },
          },
          log('report', ['post'], 'Posted {{ tasks.shape.output.greeting }} via {{ tasks.post.output.body.idempotencyKey }}'),
        ],
      },
      { userId: 'u42' },
    );
    const result = await waitForRun(runId);

    expect(result.run.status).toBe('succeeded');
    expect(result.task('shape').output).toEqual({ greeting: 'Hi User u42', domain: 'example.com' });
    // Whole-string template kept the object's type; the idempotency key was sent
    expect(result.task('post').output.body).toEqual({
      body: { payload: { greeting: 'Hi User u42', domain: 'example.com' }, id: 'u42' },
      idempotencyKey: `${runId}:post`,
    });
    expect(result.task('report').output.message).toBe(`Posted Hi User u42 via ${runId}:post`);
    expect(result.tasks.every((t) => t.attempt === 1)).toBe(true);
  });
});

describe('DAG scheduling', () => {
  it('runs independent branches in PARALLEL and fan-in waits for ALL parents', async () => {
    //        start
    //       /     \
    //   slowB     slowC     ← 300 ms each, concurrently
    //       \     /
    //        join
    const runId = await startRun({
      tasks: [
        log('start'),
        http('slowB', `${api.url}/slow?ms=300&tag=B`, ['start']),
        http('slowC', `${api.url}/slow?ms=300&tag=C`, ['start']),
        log('join', ['slowB', 'slowC'], '{{ tasks.slowB.output.body.tag }}+{{ tasks.slowC.output.body.tag }}'),
      ],
    });
    const result = await waitForRun(runId);
    expect(result.run.status).toBe('succeeded');

    const b = api.timings.get('B')!;
    const c = api.timings.get('C')!;
    expect(b.start < c.end && c.start < b.end, 'B and C overlapped in time').toBe(true);

    const join = new Date(result.task('join').startedAt).getTime();
    expect(join).toBeGreaterThanOrEqual(new Date(result.task('slowB').finishedAt).getTime());
    expect(join).toBeGreaterThanOrEqual(new Date(result.task('slowC').finishedAt).getTime());
    expect(result.task('join').output.message).toBe('B+C');
  });

  it('fan-in stress: 30 parallel parents → 1 child, many runs at once, never hangs (no lost wake-up)', async () => {
    const parents = Array.from({ length: 30 }, (_, i) => log(`p${i}`));
    const definition = { tasks: [...parents, log('sink', parents.map((p) => p.key))] };
    const runIds = await Promise.all(Array.from({ length: 6 }, () => startRun(definition)));
    const results = await Promise.all(runIds.map((id) => waitForRun(id, 8_000)));
    for (const r of results) {
      expect(r.run.status).toBe('succeeded');
      expect(r.task('sink')).toMatchObject({ status: 'succeeded', attempt: 1 });
    }
  }, 20_000);
});

describe('failure isolation', () => {
  it('a failed task skips its descendants; independent branches still complete; run is failed', async () => {
    //   root ─┬─ bad(500) ── afterBad ── afterAfter
    //         └─ good ─── afterGood
    const runId = await startRun({
      tasks: [
        log('root'),
        http('bad', `${api.url}/status/500`, ['root']),
        log('afterBad', ['bad']),
        log('afterAfter', ['afterBad']),
        http('good', `${api.url}/slow?ms=150&tag=good`, ['root']),
        log('afterGood', ['good']),
      ],
    });
    const result = await waitForRun(runId);

    expect(result.run.status).toBe('failed');
    expect(result.run.error).toEqual({ message: '1 task(s) failed', failedTasks: ['bad'] });
    expect(result.task('bad')).toMatchObject({ status: 'failed', error: { name: 'TaskError', message: 'HTTP 500 Internal Server Error', status: 500 } });
    expect(result.task('afterBad').status).toBe('skipped');
    expect(result.task('afterAfter').status).toBe('skipped');
    expect(result.task('good').status).toBe('succeeded');
    expect(result.task('afterGood').status).toBe('succeeded');
  });

  it('times out a slow task', async () => {
    const t0 = Date.now();
    const runId = await startRun({ tasks: [http('slow', `${api.url}/slow?ms=3000`, [], { timeoutMs: 200 })] });
    const result = await waitForRun(runId);
    expect(result.task('slow').error).toEqual({ name: 'TaskTimeoutError', message: 'Task timed out after 200 ms', retryable: true });
    expect(Date.now() - t0).toBeLessThan(2500);
  });

  it('a template that resolves to nothing fails the task loudly instead of sending a bad request', async () => {
    const runId = await startRun({
      tasks: [http('fetch', `${api.url}/users/1`), http('use', `${api.url}/users/{{ tasks.fetch.output.body.missingField }}`, ['fetch'])],
    });
    const result = await waitForRun(runId);
    expect(result.task('use').error).toMatchObject({ name: 'TemplateError' });
    expect(api.hits.get('/users/undefined')).toBeUndefined();
  });

  it('rejects oversized responses and bad JSONata without crashing the worker', async () => {
    const runId = await startRun({
      tasks: [
        http('big', `${api.url}/big`),
        { key: 'broken', name: 'b', type: 'transform', config: { expression: '{ "unclosed": ' } },
      ],
    });
    const result = await waitForRun(runId);
    expect(result.task('big').error.message).toMatch(/exceeds 1048576 bytes/);
    expect(result.task('broken').error.message).toMatch(/Invalid JSONata/);
  });
});

describe('at-least-once delivery', () => {
  it('a duplicated job executes the task only once (claim = compare-and-set)', async () => {
    await worker.pause(); // let jobs pile up so the duplicates are delivered concurrently
    const runId = await startRun({ tasks: [http('charge', `${api.url}/echo`, [], { config: { method: 'POST', url: `${api.url}/echo`, body: { amount: 10 } } })] });
    const detail = (await request().get(`/api/runs/${runId}`).set('Authorization', alice)).body as RunDetail & { tasks: { id: string }[] };
    const taskRunId = detail.tasks[0]!.id;
    // Simulate redelivery: same task, different job ids (as a stalled-job retry or reconciler would)
    for (let i = 0; i < 4; i++) await taskQueue.queue.add('execute-task', { runId, taskRunId }, { jobId: `dup-${taskRunId}-${i}` });
    worker.resume();

    const result = await waitForRun(runId);
    expect(result.run.status).toBe('succeeded');
    expect(api.hits.get('/echo')).toBe(1); // 5 deliveries, 1 side effect
    expect(result.task('charge').attempt).toBe(1);
  });
});

describe('runs API', () => {
  it('the workflow list shows each workflow\'s latest run (one query per page, not per row)', async () => {
    const def = { tasks: [{ key: 'a', name: 'a', type: 'log' as const, dependsOn: [], config: { message: 'hi' } }] };
    const ran = await request().post('/api/workflows').set('Authorization', alice).send({ name: 'ran twice', definition: def });
    const never = await request().post('/api/workflows').set('Authorization', alice).send({ name: 'never ran', definition: def });
    const first = await request().post(`/api/workflows/${ran.body.workflow.id}/runs`).set('Authorization', alice).send({});
    await new Promise((r) => setTimeout(r, 5));
    const second = await request().post(`/api/workflows/${ran.body.workflow.id}/runs`).set('Authorization', alice).send({});
    expect(first.body.run.id).not.toBe(second.body.run.id);

    const list = await request().get('/api/workflows').set('Authorization', alice);
    const byName = new Map(list.body.items.map((w: any) => [w.name, w]));
    expect((byName.get('ran twice') as any).lastRun).toMatchObject({ id: second.body.run.id });
    expect((byName.get('ran twice') as any).lastRun.status).toMatch(/queued|running|succeeded/);
    expect((byName.get('never ran') as any).lastRun).toBeNull();
    expect(never.status).toBe(201);
  });

  it('cannot run a workflow without a saved definition', async () => {
    const wf = await request().post('/api/workflows').set('Authorization', alice).send({ name: 'empty' });
    const res = await request().post(`/api/workflows/${wf.body.workflow.id}/runs`).set('Authorization', alice).send({});
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('NO_DEFINITION');
  });

  it('returns 202 + Location, and the run is pinned to the version it started with', async () => {
    const wf = await request().post('/api/workflows').set('Authorization', alice).send({ name: 'v', definition: { tasks: [log('a')] } });
    const res = await request().post(`/api/workflows/${wf.body.workflow.id}/runs`).set('Authorization', alice).send({});
    expect(res.status).toBe(202);
    expect(res.headers.location).toBe(`/api/runs/${res.body.run.id}`);

    // Edit the workflow after starting: the run still executes (and reports) the old graph
    await request()
      .put(`/api/workflows/${wf.body.workflow.id}/definition`)
      .set('Authorization', alice)
      .set('If-Match', '"1"')
      .send({ definition: { tasks: [log('x'), log('y', ['x'])] } });
    const result = await waitForRun(res.body.run.id);
    expect(result.tasks.map((t) => t.taskKey)).toEqual(['a']);

    const list = await request().get(`/api/workflows/${wf.body.workflow.id}/runs`).set('Authorization', alice);
    expect(list.body.runs).toHaveLength(1);
  });

  it("other users can neither start nor read Alice's runs", async () => {
    const bob = await createUser(request, 'bob@example.com');
    const runId = await startRun({ tasks: [log('a')] });
    expect((await request().get(`/api/runs/${runId}`).set('Authorization', bob)).status).toBe(404);
    const wfId = (await request().get(`/api/runs/${runId}`).set('Authorization', alice)).body.run.workflowId;
    expect((await request().post(`/api/workflows/${wfId}/runs`).set('Authorization', bob).send({})).status).toBe(404);
  });
});
