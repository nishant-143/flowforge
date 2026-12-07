import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { startFakeApi, type FakeApi } from './fixtures/http-server.js';
import { createUser, setupTestApp } from './helpers.js';
import { runHelpers } from './run-helpers.js';

const { request, db, startWorker } = setupTestApp();
let alice: string;
let mallory: string;
const { waitForRun } = runHelpers(request, () => alice);

let api: FakeApi;
/** Records the headers of every request and can answer with a redirect. */
let probe: Server;
let probeUrl: string;
const seen: Record<string, string | string[] | undefined>[] = [];

beforeAll(async () => {
  api = await startFakeApi();
  probe = createServer((req, res) => {
    seen.push(req.headers);
    if (req.url === '/redirect') {
      res.writeHead(302, { location: `${probeUrl}/landing` }).end();
      return;
    }
    res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ ok: true }));
  });
  await new Promise<void>((r) => probe.listen(0, '127.0.0.1', r));
  probeUrl = `http://127.0.0.1:${(probe.address() as AddressInfo).port}`;
  startWorker();
});
afterAll(async () => {
  await api.close();
  await new Promise((r) => probe.close(r));
});
beforeEach(async () => {
  seen.length = 0;
  alice = await createUser(request, 'alice@example.com');
  mallory = await createUser(request, 'mallory@example.com');
});

const TOKEN = 'sk_test_51H8abcdefghijklmnopqrstuv';

async function createCredential(body: object, auth = alice) {
  const res = await request().post('/api/credentials').set('Authorization', auth).send(body);
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  return res.body.credential as { id: string; hint: string };
}

const httpTask = (url: string, credentialId?: string, method = 'GET') => ({
  key: 'call',
  name: 'Call',
  type: 'http' as const,
  config: { method, url, ...(credentialId && { credentialId }), ...(method === 'POST' && { body: { hello: 'world' } }) },
});

async function runWorkflow(task: object, auth = alice) {
  const wf = await request().post('/api/workflows').set('Authorization', auth).send({ name: 'wf', definition: { tasks: [task] } });
  expect(wf.status, JSON.stringify(wf.body)).toBe(201);
  const run = await request().post(`/api/workflows/${wf.body.workflow.id}/runs`).set('Authorization', auth).send({});
  return waitForRun(run.body.run.id);
}

describe('storing credentials', () => {
  it('never returns the secret (create, list) and stores only ciphertext', async () => {
    const created = await request().post('/api/credentials').set('Authorization', alice).send({ type: 'bearer', name: 'Stripe', token: TOKEN });
    const list = await request().get('/api/credentials').set('Authorization', alice);
    for (const body of [created.body, list.body]) expect(JSON.stringify(body)).not.toContain(TOKEN);
    expect(list.body.credentials).toEqual([expect.objectContaining({ name: 'Stripe', type: 'bearer', hint: '…stuv' })]);

    const raw = await db.execute<{ secret_sealed: string }>(sql`SELECT secret_sealed FROM credentials`);
    expect(raw.rows[0]!.secret_sealed).toMatch(/^v1\./);
    expect(raw.rows[0]!.secret_sealed).not.toContain(TOKEN);
  });

  it('gives short secrets no hint (the last 4 of a 6-character secret is most of it)', async () => {
    expect((await createCredential({ type: 'bearer', name: 'Short', token: 'abc123' })).hint).toBe('');
  });

  it("only the owner sees, replaces or deletes a credential", async () => {
    const { id } = await createCredential({ type: 'bearer', name: 'Mine', token: TOKEN });
    expect((await request().get('/api/credentials').set('Authorization', mallory)).body.credentials).toEqual([]);
    const replace = await request().put(`/api/credentials/${id}`).set('Authorization', mallory).send({ type: 'bearer', name: 'x', token: 'y' });
    expect(replace.status).toBe(404);
    expect((await request().delete(`/api/credentials/${id}`).set('Authorization', mallory)).status).toBe(404);
  });

  it('names must be unique per person, with a message that says what to do', async () => {
    await createCredential({ type: 'bearer', name: 'Stripe', token: TOKEN });
    const dup = await request().post('/api/credentials').set('Authorization', alice).send({ type: 'bearer', name: 'Stripe', token: 'other' });
    expect(dup.status).toBe(409);
    expect(dup.body.error.code).toBe('CREDENTIAL_NAME_TAKEN');
    await createCredential({ type: 'bearer', name: 'Stripe', token: TOKEN }, mallory); // other people may reuse it
  });
});

describe('using credentials in tasks', () => {
  it('a bearer credential becomes an Authorization header, and an echoed secret is redacted from the output', async () => {
    const { id } = await createCredential({ type: 'bearer', name: 'Stripe', token: TOKEN });
    const run = await runWorkflow(httpTask(`${api.url}/echo`, id, 'POST'));
    expect(run.run.status).toBe('succeeded');
    // The fake API echoes the Authorization header back: it reached the server…
    expect(run.task('call').output.body.auth).toBe('Bearer [redacted]');
    // …but nothing stored (output, events) contains the token.
    const stored = await db.execute(sql`SELECT (SELECT json_agg(output) FROM task_runs)::text || (SELECT json_agg(data) FROM run_events)::text AS all`);
    expect(String(stored.rows[0]!.all)).not.toContain(TOKEN);
  });

  it('custom header and basic credentials send the right header', async () => {
    const header = await createCredential({ type: 'header', name: 'Shop', headerName: 'X-API-Key', value: 'key-1234567890abcdef' });
    const basic = await createCredential({ type: 'basic', name: 'Legacy', username: 'svc', password: 'hunter2hunter2' });
    expect((await runWorkflow(httpTask(`${probeUrl}/a`, header.id))).run.status).toBe('succeeded');
    expect((await runWorkflow(httpTask(`${probeUrl}/b`, basic.id))).run.status).toBe('succeeded');
    expect(seen[0]!['x-api-key']).toBe('key-1234567890abcdef');
    expect(seen[1]!.authorization).toBe(`Basic ${Buffer.from('svc:hunter2hunter2').toString('base64')}`);
  });

  it('a header typed into the task cannot override the credential', async () => {
    const { id } = await createCredential({ type: 'bearer', name: 'Real', token: TOKEN });
    const task = httpTask(`${probeUrl}/c`, id);
    (task.config as Record<string, unknown>).headers = { Authorization: 'Bearer something-else' };
    await runWorkflow(task);
    expect(seen[0]!.authorization).toBe(`Bearer ${TOKEN}`);
  });

  it('does not follow redirects with a credential attached (a redirect could hand the key to another host)', async () => {
    const { id } = await createCredential({ type: 'header', name: 'Shop', headerName: 'X-API-Key', value: 'key-1234567890abcdef' });
    const run = await runWorkflow(httpTask(`${probeUrl}/redirect`, id));
    expect(run.run.status).toBe('failed');
    expect(run.task('call').error.message).toMatch(/redirected/);
    expect(seen.map((h) => h['x-api-key'])).toEqual(['key-1234567890abcdef']); // the landing page never saw it
  });

  it("IDOR: you cannot save a workflow that references someone else's credential", async () => {
    const { id } = await createCredential({ type: 'bearer', name: 'Alice key', token: TOKEN });
    const res = await request()
      .post('/api/workflows')
      .set('Authorization', mallory)
      .send({ name: 'steal', definition: { tasks: [httpTask(`${probeUrl}/attacker`, id)] } });
    expect(res.status).toBe(400);
    expect(res.body.error.details).toEqual([{ path: 'tasks.0.config.credentialId', message: 'Credential not found' }]);
  });

  it('a credential in use cannot be deleted; the error names the workflows', async () => {
    const { id } = await createCredential({ type: 'bearer', name: 'Stripe', token: TOKEN });
    await request().post('/api/workflows').set('Authorization', alice).send({ name: 'Charge customers', definition: { tasks: [httpTask(`${probeUrl}/x`, id)] } });
    const res = await request().delete(`/api/credentials/${id}`).set('Authorization', alice);
    expect(res.status).toBe(409);
    expect(res.body.error).toMatchObject({ code: 'CREDENTIAL_IN_USE', message: expect.stringContaining('Charge customers') });
  });

  it('replacing a secret takes effect on the next run without editing the workflow', async () => {
    const { id } = await createCredential({ type: 'bearer', name: 'Rotating', token: 'old-token-0000000000' });
    const wf = await request().post('/api/workflows').set('Authorization', alice).send({ name: 'wf', definition: { tasks: [httpTask(`${probeUrl}/r`, id)] } });
    await request().put(`/api/credentials/${id}`).set('Authorization', alice).send({ type: 'bearer', name: 'Rotating', token: 'new-token-1111111111' });
    const run = await request().post(`/api/workflows/${wf.body.workflow.id}/runs`).set('Authorization', alice).send({});
    await waitForRun(run.body.run.id);
    expect(seen[0]!.authorization).toBe('Bearer new-token-1111111111');
  });

  it('if the credential disappears, the task fails once with a clear, non-retried error', async () => {
    const { id } = await createCredential({ type: 'bearer', name: 'Gone', token: TOKEN });
    const wf = await request().post('/api/workflows').set('Authorization', alice).send({
      name: 'wf',
      definition: { tasks: [{ ...httpTask(`${probeUrl}/g`, id), retry: { maxAttempts: 3, backoff: 'fixed', initialDelayMs: 10 } }] },
    });
    await db.execute(sql`DELETE FROM credentials WHERE id = ${id}`); // e.g. deleted by an admin script
    const run = await waitForRun((await request().post(`/api/workflows/${wf.body.workflow.id}/runs`).set('Authorization', alice).send({})).body.run.id);
    expect(run.task('call')).toMatchObject({ status: 'failed', attempt: 1 });
    expect(run.task('call').error.message).toMatch(/was deleted/);
    expect(seen).toHaveLength(0);
  });
});
