import { sql } from 'drizzle-orm';
import { beforeEach, describe, expect, it } from 'vitest';
import { createUser, setupTestApp } from './helpers.js';
import { logTask } from './run-helpers.js';

const { request, db } = setupTestApp();
let alice: string;
let workflowId: string;

beforeEach(async () => {
  alice = await createUser(request, 'alice@example.com');
  const wf = await request().post('/api/workflows').set('Authorization', alice).send({ name: 'wf', definition: { tasks: [logTask('a')] } });
  workflowId = wf.body.workflow.id;
});

const start = (key: string | null, input: object = { orderId: 1 }, id = workflowId) => {
  const req = request().post(`/api/workflows/${id}/runs`).set('Authorization', alice);
  if (key) req.set('Idempotency-Key', key);
  return req.send({ input });
};
const runCount = async () => Number((await db.execute(sql`SELECT count(*) AS n FROM workflow_runs`)).rows[0]!.n);

describe('Idempotency-Key on POST /workflows/:id/runs', () => {
  it('a retry with the same key returns the same run (200, Idempotent-Replayed) instead of starting another', async () => {
    const first = await start('order-1-attempt');
    const retry = await start('order-1-attempt');
    expect(first.status).toBe(202);
    expect(retry.status).toBe(200);
    expect(retry.headers['idempotent-replayed']).toBe('true');
    expect(retry.body.run.id).toBe(first.body.run.id);
    expect(await runCount()).toBe(1);
  });

  it('key order in the input does not matter (the request hash is canonical)', async () => {
    await start('k', { a: 1, b: { c: 2, d: 3 } });
    expect((await start('k', { b: { d: 3, c: 2 }, a: 1 })).status).toBe(200);
  });

  it('20 concurrent requests with one key create exactly one run (the unique index decides the race)', async () => {
    const results = await Promise.all(Array.from({ length: 20 }, () => start('double-click')));
    expect(new Set(results.map((r) => r.body.run.id)).size).toBe(1);
    expect(results.filter((r) => r.status === 202)).toHaveLength(1);
    expect(await runCount()).toBe(1);
  });

  it('the same key with a different request is refused (422), and points at the original run', async () => {
    const first = await start('reused', { orderId: 1 });
    const other = await start('reused', { orderId: 2 });
    expect(other.status).toBe(422);
    expect(other.body.error).toMatchObject({ code: 'IDEMPOTENCY_KEY_REUSED', details: { runId: first.body.run.id } });
    expect(await runCount()).toBe(1);
  });

  it('without a key every request starts a run; keys are scoped per workflow', async () => {
    await start(null);
    await start(null);
    const other = await request().post('/api/workflows').set('Authorization', alice).send({ name: 'other', definition: { tasks: [logTask('a')] } });
    await start('shared-key');
    expect((await start('shared-key', { orderId: 1 }, other.body.workflow.id)).status).toBe(202);
    expect(await runCount()).toBe(4);
  });

  it('rejects keys that are not printable ASCII', async () => {
    expect((await start('has space')).status).toBe(400);
    expect((await start('x'.repeat(256))).status).toBe(400);
  });
});
