import type { WorkflowDefinitionInput } from '@flowforge/shared';
import type supertest from 'supertest';
import { expect } from 'vitest';

export type AttemptRow = { attempt: number; status: string; error: any; workerId: string | null; startedAt: string; finishedAt: string };
export type TaskRow = {
  id: string;
  taskKey: string;
  status: string;
  attempt: number;
  maxAttempts: number;
  output: any;
  error: any;
  startedAt: string;
  finishedAt: string;
  attempts: AttemptRow[];
};
export type RunBody = { run: { id: string; status: string; error: any; resumeCount: number; workflowId: string }; tasks: TaskRow[] };
export type RunView = RunBody & { task: (key: string) => TaskRow };

/** Shared helpers for tests that start and observe runs through the public API. */
export function runHelpers(request: () => supertest.Agent, auth: () => string) {
  const view = (body: RunBody): RunView => ({ ...body, task: (k) => body.tasks.find((t) => t.taskKey === k)! });

  async function startRun(definition: WorkflowDefinitionInput, input: object = {}): Promise<string> {
    const wf = await request().post('/api/workflows').set('Authorization', auth()).send({ name: 'test', definition });
    expect(wf.status, JSON.stringify(wf.body)).toBe(201);
    const res = await request().post(`/api/workflows/${wf.body.workflow.id}/runs`).set('Authorization', auth()).send({ input });
    expect(res.status).toBe(202);
    return res.body.run.id as string;
  }

  async function getRun(runId: string): Promise<RunView> {
    return view((await request().get(`/api/runs/${runId}`).set('Authorization', auth())).body);
  }

  /** Polls until `predicate` holds; on timeout prints every task's state — the first debugging clue. */
  async function waitFor(runId: string, predicate: (r: RunView) => boolean, timeoutMs = 10_000): Promise<RunView> {
    const deadline = Date.now() + timeoutMs;
    let r: RunView;
    do {
      r = await getRun(runId);
      if (predicate(r)) return r;
      await new Promise((res) => setTimeout(res, 50));
    } while (Date.now() < deadline);
    throw new Error(`Timed out; run "${r.run.status}": ${r.tasks.map((t) => `${t.taskKey}=${t.status}#${t.attempt}`).join(', ')}`);
  }

  const waitForRun = (runId: string, timeoutMs?: number) =>
    waitFor(runId, (r) => ['succeeded', 'failed', 'cancelled'].includes(r.run.status), timeoutMs);

  return { startRun, getRun, waitFor, waitForRun };
}

export const logTask = (key: string, dependsOn: string[] = [], message = key) => ({
  key,
  name: key,
  type: 'log' as const,
  dependsOn,
  config: { message },
});

export const httpTask = (key: string, url: string, dependsOn: string[] = [], extra: object = {}) => ({
  key,
  name: key,
  type: 'http' as const,
  dependsOn,
  config: { method: 'GET' as const, url },
  ...extra,
});

export const retry = (maxAttempts: number, initialDelayMs = 50, backoff: 'fixed' | 'exponential' = 'fixed') => ({
  retry: { maxAttempts, initialDelayMs, backoff },
});
