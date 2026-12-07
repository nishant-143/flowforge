import { sql } from 'drizzle-orm';
import { beforeEach, describe, expect, it } from 'vitest';
import { signPayload } from '../src/modules/triggers/signature.js';
import { createUser, setupTestApp } from './helpers.js';
import { logTask, runHelpers } from './run-helpers.js';

const { request, db, startWorker } = setupTestApp();
let alice: string;
const { waitForRun, getRun } = runHelpers(request, () => alice);
startWorker();

let workflowId: string;
let hook: { path: string; secret: string };

beforeEach(async () => {
  alice = await createUser(request, 'alice@example.com');
  const wf = await request()
    .post('/api/workflows')
    .set('Authorization', alice)
    .send({ name: 'On order', definition: { tasks: [logTask('note', [], 'Order {{ input.orderId }}')] } });
  workflowId = wf.body.workflow.id;
  const created = await request().post(`/api/workflows/${workflowId}/triggers/webhook`).set('Authorization', alice);
  expect(created.status).toBe(201);
  hook = { path: created.body.webhook.path, secret: created.body.secret };
});

const now = () => Math.floor(Date.now() / 1000);

function deliver(body: string, opts: { secret?: string; t?: number; signature?: string; key?: string; contentType?: string } = {}) {
  const req = request()
    .post(hook.path)
    .set('Content-Type', opts.contentType ?? 'application/json')
    .set('X-Shop', 'north')
    .set('Authorization', 'Bearer should-not-be-stored');
  const signature = opts.signature ?? signPayload(opts.secret ?? hook.secret, body, opts.t ?? now());
  if (signature) req.set('FlowForge-Signature', signature);
  if (opts.key) req.set('Idempotency-Key', opts.key);
  return req.send(body);
}
const runCount = async () => Number((await db.execute(sql`SELECT count(*) AS n FROM workflow_runs`)).rows[0]!.n);

describe('webhook triggers', () => {
  it('a correctly signed JSON body becomes the run input as-is, the same contract as a manual run', async () => {
    const res = await deliver(JSON.stringify({ orderId: 'A1042' }));
    expect(res.status).toBe(202);
    const run = await waitForRun(res.body.runId);
    expect(run.run.status).toBe('succeeded');
    const detail = (await request().get(`/api/runs/${res.body.runId}`).set('Authorization', alice)).body;
    expect(detail.run).toMatchObject({ trigger: 'webhook', input: { orderId: 'A1042' } });
  });

  it('request facts go to the run.created event: safe headers only, never Authorization or the signature', async () => {
    const res = await deliver('{"orderId":1}');
    const events = (await request().get(`/api/runs/${res.body.runId}/events`).set('Authorization', alice)).body.events;
    const created = events.find((e: { type: string }) => e.type === 'run.created');
    expect(created.data.request.headers).toMatchObject({ 'x-shop': 'north', 'content-type': 'application/json' });
    expect(created.data.request.headers).not.toHaveProperty('authorization');
    expect(created.data.request.headers).not.toHaveProperty('flowforge-signature');
    expect(created.data.request.receivedAt).toEqual(expect.any(String));
  });

  it('the secret is shown once: GET never returns it', async () => {
    const view = await request().get(`/api/workflows/${workflowId}/triggers`).set('Authorization', alice);
    expect(view.body.webhook).toMatchObject({ enabled: true, path: hook.path });
    expect(JSON.stringify(view.body)).not.toContain(hook.secret);
  });

  it.each([
    ['no signature', { signature: '' }, 'missing'],
    ['garbage', { signature: 'sha256=abc' }, 'malformed'],
    ['wrong secret', { secret: 'whsec_wrong' }, 'mismatch'],
    ['ten minutes old', { t: Math.floor(Date.now() / 1000) - 600 }, 'expired'],
    ['from the future', { t: Math.floor(Date.now() / 1000) + 600 }, 'expired'],
  ])('rejects %s with 401 and says why', async (_name, opts, reason) => {
    const res = await deliver('{"orderId":1}', opts);
    expect(res.status).toBe(401);
    expect(res.body.error).toMatchObject({ code: 'INVALID_SIGNATURE', details: { reason } });
    expect(await runCount()).toBe(0);
  });

  it('a body changed after signing is rejected (the MAC covers the exact bytes)', async () => {
    const t = now();
    const signature = signPayload(hook.secret, '{"amount":10}', t);
    const res = await deliver('{"amount":10000}', { signature });
    expect(res.status).toBe(401);
  });

  it('a replayed request (same signature) does not start a second run', async () => {
    const t = now();
    const body = '{"orderId":"A1"}';
    const signature = signPayload(hook.secret, body, t);
    const first = await deliver(body, { signature });
    const replay = await deliver(body, { signature });
    expect(first.status).toBe(202);
    expect(replay.status).toBe(200);
    expect(replay.headers['idempotent-replayed']).toBe('true');
    expect(replay.body.runId).toBe(first.body.runId);
    expect(await runCount()).toBe(1);
  });

  it("a sender's retry (re-signed, same Idempotency-Key) is deduplicated", async () => {
    const body = '{"orderId":"A2"}';
    const first = await deliver(body, { key: 'delivery-77', t: now() - 5 });
    const retry = await deliver(body, { key: 'delivery-77', t: now() });
    expect(retry.body.runId).toBe(first.body.runId);
    expect(await runCount()).toBe(1);
  });

  it('rotating the secret invalidates the old one immediately', async () => {
    const rotated = await request().post(`/api/workflows/${workflowId}/triggers/webhook`).set('Authorization', alice);
    expect(rotated.status).toBe(200);
    expect(rotated.body.webhook.path).toBe(hook.path); // same URL, new secret
    expect((await deliver('{}', { secret: hook.secret })).status).toBe(401);
    expect((await deliver('{}', { secret: rotated.body.secret })).status).toBe(202);
  });

  it('a disabled or unknown webhook is a 404 (the response does not reveal which)', async () => {
    await request().patch(`/api/workflows/${workflowId}/triggers/webhook`).set('Authorization', alice).send({ enabled: false });
    const disabled = await deliver('{}');
    const unknown = await request().post('/api/hooks/00000000-0000-4000-8000-000000000000').send('{}');
    expect(disabled.status).toBe(404);
    expect(unknown.status).toBe(404);
    expect(disabled.body).toEqual(unknown.body);
  });

  it('non-JSON bodies arrive as text; invalid JSON is a 400 that says what to do', async () => {
    const text = await deliver('order=1&paid=yes', { contentType: 'application/x-www-form-urlencoded' });
    expect(text.status).toBe(202);
    expect((await getRun(text.body.runId)).run).toBeDefined();
    const detail = (await request().get(`/api/runs/${text.body.runId}`).set('Authorization', alice)).body;
    expect(detail.run.input).toEqual({ body: 'order=1&paid=yes' });
    const bad = await deliver('{not json');
    expect(bad.status).toBe(400);
    expect(bad.body.error.code).toBe('INVALID_JSON');
  });

  it('only the owner can manage the webhook', async () => {
    const mallory = await createUser(request, 'mallory@example.com');
    expect((await request().get(`/api/workflows/${workflowId}/triggers`).set('Authorization', mallory)).status).toBe(404);
    expect((await request().post(`/api/workflows/${workflowId}/triggers/webhook`).set('Authorization', mallory)).status).toBe(404);
  });
});
