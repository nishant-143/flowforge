import type { WorkflowDefinitionInput } from '@flowforge/shared';
import { beforeEach, describe, expect, it } from 'vitest';
import { workflowVersions } from '../src/db/schema.js';
import { createUser, setupTestApp } from './helpers.js';

const { request, db } = setupTestApp();

const linear: WorkflowDefinitionInput = {
  tasks: [
    { key: 'fetch', name: 'Fetch', type: 'http', config: { method: 'GET', url: 'https://example.com' } },
    { key: 'log', name: 'Log', type: 'log', dependsOn: ['fetch'], config: { message: 'done' } },
  ],
};
const single: WorkflowDefinitionInput = { tasks: [{ key: 'only', name: 'Only', type: 'log', config: { message: 'hi' } }] };

let alice: string;
let bob: string;
beforeEach(async () => {
  alice = await createUser(request, 'alice@example.com');
  bob = await createUser(request, 'bob@example.com');
});

async function createWorkflow(auth = alice, body: object = { name: 'My flow', definition: linear }) {
  const res = await request().post('/api/workflows').set('Authorization', auth).send(body);
  expect(res.status).toBe(201);
  return res.body.workflow as { id: string; revision: number; currentVersion: number; definition: unknown; name: string };
}

describe('create & read', () => {
  it('creates an empty draft (no definition yet)', async () => {
    const res = await request().post('/api/workflows').set('Authorization', alice).send({ name: '  Draft ' });
    expect(res.status).toBe(201);
    expect(res.headers.etag).toBe('"1"');
    expect(res.headers.location).toBe(`/api/workflows/${res.body.workflow.id}`);
    expect(res.body.workflow).toMatchObject({ name: 'Draft', revision: 1, currentVersion: 0, definition: null, archived: false });
  });

  it('creates with a definition as version 1 and stores the normalised (defaults applied) graph', async () => {
    const wf = await createWorkflow();
    expect(wf.currentVersion).toBe(1);
    const res = await request().get(`/api/workflows/${wf.id}`).set('Authorization', alice);
    expect(res.body.workflow.definition.tasks[0]).toMatchObject({
      key: 'fetch',
      dependsOn: [],
      retry: { maxAttempts: 1, backoff: 'exponential', initialDelayMs: 1000 },
      timeoutMs: 30_000,
      config: { headers: {} },
    });
  });

  it('rejects a cyclic graph using the shared DAG validator, pointing at the task', async () => {
    const res = await request()
      .post('/api/workflows')
      .set('Authorization', alice)
      .send({
        name: 'Bad',
        definition: {
          tasks: [
            { key: 'a', name: 'A', type: 'log', dependsOn: ['b'], config: { message: 'x' } },
            { key: 'b', name: 'B', type: 'log', dependsOn: ['a'], config: { message: 'y' } },
          ],
        },
      });
    expect(res.status).toBe(400);
    expect(res.body.error.details[0]).toEqual({ path: expect.stringMatching(/^definition\.tasks\.[01]$/), message: expect.stringMatching(/^Dependency cycle/) });
  });

  it('supports conditional GET: If-None-Match with the current ETag → 304, no body', async () => {
    const wf = await createWorkflow();
    const res = await request().get(`/api/workflows/${wf.id}`).set('Authorization', alice).set('If-None-Match', '"1"');
    expect(res.status).toBe(304);
    expect(res.text).toBe('');
  });

  it('requires authentication', async () => {
    expect((await request().get('/api/workflows')).status).toBe(401);
  });

  it('returns 404 (not 500) for a malformed id', async () => {
    const res = await request().get('/api/workflows/not-a-uuid').set('Authorization', alice);
    expect(res.status).toBe(404);
  });
});

describe('immutable versions', () => {
  it('saving a definition appends a version; old versions are untouched', async () => {
    const wf = await createWorkflow();
    const save = await request()
      .put(`/api/workflows/${wf.id}/definition`)
      .set('Authorization', alice)
      .set('If-Match', '"1"')
      .send({ definition: single });
    expect(save.status).toBe(200);
    expect(save.headers.etag).toBe('"2"');
    expect(save.body.workflow).toMatchObject({ revision: 2, currentVersion: 2 });

    const versions = await request().get(`/api/workflows/${wf.id}/versions`).set('Authorization', alice);
    expect(versions.body.versions.map((v: { version: number; taskCount: number }) => [v.version, v.taskCount])).toEqual([
      [2, 1],
      [1, 2],
    ]);

    const v1 = await request().get(`/api/workflows/${wf.id}/versions/1`).set('Authorization', alice);
    expect(v1.body.version.definition.tasks.map((t: { key: string }) => t.key)).toEqual(['fetch', 'log']);
    expect(v1.headers['cache-control']).toContain('immutable');
  });

  it('renaming bumps the revision but does not create a version', async () => {
    const wf = await createWorkflow();
    const res = await request().patch(`/api/workflows/${wf.id}`).set('Authorization', alice).set('If-Match', '"1"').send({ name: 'Renamed' });
    expect(res.status).toBe(200);
    expect(res.body.workflow).toMatchObject({ name: 'Renamed', revision: 2, currentVersion: 1 });
  });

  it('restore creates a NEW version with the old content (history is append-only)', async () => {
    const wf = await createWorkflow();
    await request().put(`/api/workflows/${wf.id}/definition`).set('Authorization', alice).set('If-Match', '"1"').send({ definition: single });
    const res = await request().post(`/api/workflows/${wf.id}/versions/1/restore`).set('Authorization', alice).set('If-Match', '"2"');
    expect(res.status).toBe(200);
    expect(res.body.workflow.currentVersion).toBe(3);
    expect(res.body.workflow.definition.tasks).toHaveLength(2);
    expect(await db.$count(workflowVersions)).toBe(3);
  });

  it('returns 404 for a version that does not exist', async () => {
    const wf = await createWorkflow();
    expect((await request().get(`/api/workflows/${wf.id}/versions/99`).set('Authorization', alice)).status).toBe(404);
    expect((await request().get(`/api/workflows/${wf.id}/versions/abc`).set('Authorization', alice)).status).toBe(404);
  });
});

describe('optimistic concurrency (ETag / If-Match)', () => {
  it('requires If-Match on modifications (428)', async () => {
    const wf = await createWorkflow();
    const res = await request().patch(`/api/workflows/${wf.id}`).set('Authorization', alice).send({ name: 'x' });
    expect(res.status).toBe(428);
  });

  it('prevents the lost-update problem: a stale tab gets 412, not a silent overwrite', async () => {
    const wf = await createWorkflow(); // both tabs load revision 1
    const tabA = await request().patch(`/api/workflows/${wf.id}`).set('Authorization', alice).set('If-Match', '"1"').send({ name: 'From tab A' });
    expect(tabA.status).toBe(200);

    const tabB = await request()
      .put(`/api/workflows/${wf.id}/definition`)
      .set('Authorization', alice)
      .set('If-Match', '"1"') // stale!
      .send({ definition: single });
    expect(tabB.status).toBe(412);
    expect(tabB.body.error).toMatchObject({ code: 'REVISION_CONFLICT', details: { currentRevision: 2 } });

    const current = await request().get(`/api/workflows/${wf.id}`).set('Authorization', alice);
    expect(current.body.workflow).toMatchObject({ name: 'From tab A', currentVersion: 1 });
  });

  it('concurrent saves against the same revision: exactly one wins, no duplicate version numbers', async () => {
    const wf = await createWorkflow();
    const results = await Promise.all(
      Array.from({ length: 8 }, () =>
        request().put(`/api/workflows/${wf.id}/definition`).set('Authorization', alice).set('If-Match', '"1"').send({ definition: single }),
      ),
    );
    expect(results.map((r) => r.status).sort()).toEqual([200, 412, 412, 412, 412, 412, 412, 412]);
    expect(await db.$count(workflowVersions)).toBe(2);
  });

  it('sequential saves each based on the latest ETag all succeed', async () => {
    const wf = await createWorkflow();
    let etag = '"1"';
    for (let i = 0; i < 5; i++) {
      const res = await request().put(`/api/workflows/${wf.id}/definition`).set('Authorization', alice).set('If-Match', etag).send({ definition: single });
      expect(res.status).toBe(200);
      etag = res.headers.etag!;
    }
    expect(etag).toBe('"6"');
  });
});

describe('authorization (IDOR protection)', () => {
  it("another user gets 404 on every endpoint for Alice's workflow", async () => {
    const wf = await createWorkflow();
    const base = `/api/workflows/${wf.id}`;
    const attempts = {
      'GET workflow': () => request().get(base),
      'PATCH workflow': () => request().patch(base).set('If-Match', '"1"').send({ name: 'pwned' }),
      'PUT definition': () => request().put(`${base}/definition`).set('If-Match', '"1"').send({ definition: single }),
      'GET versions': () => request().get(`${base}/versions`),
      'GET version 1': () => request().get(`${base}/versions/1`),
      'POST restore': () => request().post(`${base}/versions/1/restore`).set('If-Match', '"1"'),
      'POST duplicate': () => request().post(`${base}/duplicate`),
    };
    for (const [label, attempt] of Object.entries(attempts)) {
      const res = await attempt().set('Authorization', bob);
      expect(res.status, label).toBe(404);
    }
    const untouched = await request().get(base).set('Authorization', alice);
    expect(untouched.body.workflow).toMatchObject({ name: 'My flow', revision: 1 });
  });

  it("lists only the caller's workflows", async () => {
    await createWorkflow(alice, { name: 'Alice flow' });
    await createWorkflow(bob, { name: 'Bob flow' });
    const res = await request().get('/api/workflows').set('Authorization', bob);
    expect(res.body.items.map((w: { name: string }) => w.name)).toEqual(['Bob flow']);
  });
});

describe('listing: keyset pagination, search, archive', () => {
  it('pages through every workflow exactly once, newest first', async () => {
    for (let i = 0; i < 25; i++) await createWorkflow(alice, { name: `wf-${i}` });
    const seen: string[] = [];
    const pageSizes: number[] = [];
    let cursor: string | null = null;
    do {
      const res: { body: { items: { name: string }[]; nextCursor: string | null } } = await request()
        .get('/api/workflows')
        .query({ limit: 10, ...(cursor && { cursor }) })
        .set('Authorization', alice);
      pageSizes.push(res.body.items.length);
      seen.push(...res.body.items.map((w) => w.name));
      cursor = res.body.nextCursor;
    } while (cursor);
    expect(pageSizes).toEqual([10, 10, 5]);
    expect(new Set(seen).size).toBe(25);
    expect(seen[0]).toBe('wf-24');
  });

  it('a workflow created between page requests causes no duplicates (unlike OFFSET)', async () => {
    for (let i = 0; i < 6; i++) await createWorkflow(alice, { name: `wf-${i}` });
    const page1 = await request().get('/api/workflows?limit=3').set('Authorization', alice);
    await createWorkflow(alice, { name: 'inserted-meanwhile' });
    const page2 = await request().get('/api/workflows').query({ limit: 3, cursor: page1.body.nextCursor }).set('Authorization', alice);
    const names1 = page1.body.items.map((w: { name: string }) => w.name);
    const names2 = page2.body.items.map((w: { name: string }) => w.name);
    expect(names1).toEqual(['wf-5', 'wf-4', 'wf-3']);
    expect(names2).toEqual(['wf-2', 'wf-1', 'wf-0']);
  });

  it('rejects a tampered cursor with 400', async () => {
    const res = await request().get('/api/workflows?cursor=garbage').set('Authorization', alice);
    expect(res.status).toBe(400);
  });

  it('search treats % and _ literally', async () => {
    await createWorkflow(alice, { name: 'Sync 100% of orders' });
    await createWorkflow(alice, { name: 'Sync 1000 orders' });
    const res = await request().get('/api/workflows').query({ search: '100%' }).set('Authorization', alice);
    expect(res.body.items.map((w: { name: string }) => w.name)).toEqual(['Sync 100% of orders']);
  });

  it('archived workflows move to the archived list and back', async () => {
    const wf = await createWorkflow();
    await request().patch(`/api/workflows/${wf.id}`).set('Authorization', alice).set('If-Match', '"1"').send({ archived: true });
    expect((await request().get('/api/workflows').set('Authorization', alice)).body.items).toHaveLength(0);
    const archived = await request().get('/api/workflows?archived=true').set('Authorization', alice);
    expect(archived.body.items).toMatchObject([{ id: wf.id, archived: true }]);
  });
});

describe('duplicate', () => {
  it('copies the current definition into a brand-new workflow at version 1', async () => {
    const wf = await createWorkflow();
    const res = await request().post(`/api/workflows/${wf.id}/duplicate`).set('Authorization', alice);
    expect(res.status).toBe(201);
    expect(res.body.workflow).toMatchObject({ name: 'My flow (copy)', currentVersion: 1, revision: 1 });
    expect(res.body.workflow.id).not.toBe(wf.id);
    expect(res.body.workflow.definition.tasks).toHaveLength(2);
  });
});
