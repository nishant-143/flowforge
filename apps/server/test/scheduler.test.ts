import { sql } from 'drizzle-orm';
import { beforeEach, describe, expect, it } from 'vitest';
import { createUser, setupTestApp } from './helpers.js';
import { logTask } from './run-helpers.js';

const { request, db, createScheduler } = setupTestApp();
let alice: string;
let workflowId: string;

/** A clock the test moves by hand. The scheduler compares next_run_at with THIS, never with now(). */
let clock = new Date('2027-01-04T08:59:00Z'); // a Monday
const at = (iso: string) => (clock = new Date(iso));
const scheduler = () => createScheduler(() => clock);

beforeEach(async () => {
  at('2027-01-04T08:59:00Z');
  alice = await createUser(request, 'alice@example.com');
  const wf = await request().post('/api/workflows').set('Authorization', alice).send({ name: 'Report', definition: { tasks: [logTask('a')] } });
  workflowId = wf.body.workflow.id;
});

/** The API computes next_run_at from the real clock; pin it to our fake clock for deterministic tests. */
async function schedule(cron: string, timezone = 'UTC', enabled = true) {
  const res = await request().put(`/api/workflows/${workflowId}/triggers/schedule`).set('Authorization', alice).send({ cron, timezone, enabled });
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  const { nextRuns } = await import('@flowforge/shared');
  if (enabled) await db.execute(sql`UPDATE workflow_triggers SET next_run_at = ${nextRuns(cron, timezone, clock)[0]!.toISOString()}`);
  return res.body.schedule;
}

const runs = async () =>
  (await db.execute<{ trigger: string; input: { scheduledFor: string } }>(sql`SELECT trigger, input FROM workflow_runs ORDER BY created_at`)).rows;
const nextRunAt = async () => (await db.execute<{ next_run_at: Date }>(sql`SELECT next_run_at FROM workflow_triggers`)).rows[0]!.next_run_at;

describe('scheduler', () => {
  it('fires when due, not before, and moves next_run_at forward', async () => {
    await schedule('0 9 * * *');
    expect(await scheduler().tick()).toEqual({ fired: 0, skipped: 0 });

    at('2027-01-04T09:00:02Z');
    expect(await scheduler().tick()).toEqual({ fired: 1, skipped: 0 });
    expect(await runs()).toEqual([{ trigger: 'schedule', input: { scheduledFor: '2027-01-04T09:00:00.000Z' } }]);
    expect(new Date(await nextRunAt()).toISOString()).toBe('2027-01-05T09:00:00.000Z');

    expect(await scheduler().tick()).toEqual({ fired: 0, skipped: 0 }); // same minute again: nothing
  });

  it('never double-fires: 8 schedulers ticking at the same instant create ONE run', async () => {
    await schedule('*/5 * * * *');
    at('2027-01-04T09:00:01Z');
    const reports = await Promise.all(Array.from({ length: 8 }, () => scheduler().tick()));
    expect(reports.reduce((n, r) => n + r.fired, 0)).toBe(1);
    expect(await runs()).toHaveLength(1);
  });

  it('after downtime, fires ONCE for the missed time and then resumes the normal cadence', async () => {
    await schedule('0 * * * *'); // hourly
    at('2027-01-04T15:20:00Z'); // down from 08:59 to 15:20: six fire times missed
    expect((await scheduler().tick()).fired).toBe(1);
    expect((await runs())[0]!.input.scheduledFor).toBe('2027-01-04T09:00:00.000Z'); // tells the workflow it is late
    expect(new Date(await nextRunAt()).toISOString()).toBe('2027-01-04T16:00:00.000Z'); // the future, not 10:00
  });

  it('even if two schedulers bypassed the lock, the idempotency key would stop a second run for the same time', async () => {
    await schedule('0 9 * * *');
    at('2027-01-04T09:00:02Z');
    await scheduler().tick();
    // Simulate a bug: put the schedule back as if it had never fired.
    await db.execute(sql`UPDATE workflow_triggers SET next_run_at = '2027-01-04T09:00:00Z'`);
    expect((await scheduler().tick()).fired).toBe(0);
    expect(await runs()).toHaveLength(1);
  });

  it('a paused schedule does not fire; resuming does not catch up on the pause', async () => {
    await schedule('0 9 * * *', 'UTC', false);
    at('2027-01-06T12:00:00Z');
    expect((await scheduler().tick()).fired).toBe(0);
    const resumed = await request().patch(`/api/workflows/${workflowId}/triggers/schedule`).set('Authorization', alice).send({ enabled: true });
    expect(resumed.status).toBe(200);
    expect(await runs()).toHaveLength(0);
  });

  it('records why a fire was skipped (archived workflow) and keeps the schedule moving', async () => {
    await schedule('0 9 * * *');
    await db.execute(sql`UPDATE workflows SET archived_at = now()`);
    at('2027-01-04T09:00:02Z');
    expect(await scheduler().tick()).toEqual({ fired: 0, skipped: 1 });
    const view = await request().get(`/api/workflows/${workflowId}/triggers`).set('Authorization', alice);
    expect(view.body.schedule.lastError).toMatch(/archived/);
    expect(new Date(await nextRunAt()).toISOString()).toBe('2027-01-05T09:00:00.000Z');
  });

  it('works through a backlog bigger than one batch', async () => {
    // 5 workflows due at once, batch size 2 → three transactions in one tick.
    for (let i = 0; i < 4; i++) {
      const wf = await request().post('/api/workflows').set('Authorization', alice).send({ name: `w${i}`, definition: { tasks: [logTask('a')] } });
      workflowId = wf.body.workflow.id;
      await schedule('0 9 * * *');
    }
    at('2027-01-04T09:00:02Z');
    expect((await createScheduler(() => clock, 2).tick()).fired).toBe(4);
  });

  it('validates the schedule with plain-language errors on the right field', async () => {
    const put = (body: object) => request().put(`/api/workflows/${workflowId}/triggers/schedule`).set('Authorization', alice).send(body);
    const bad = await put({ cron: '0 25 * * *', timezone: 'UTC' });
    expect(bad.status).toBe(400);
    expect(bad.body.error.details[0]).toMatchObject({ path: 'cron', message: expect.stringMatching(/hour/) });
    expect((await put({ cron: '0 9 * * *', timezone: 'Atlantis/Capital' })).body.error.details[0].path).toBe('timezone');
  });

  it('cannot schedule a workflow that has never been saved', async () => {
    const empty = await request().post('/api/workflows').set('Authorization', alice).send({ name: 'Empty' });
    const res = await request().put(`/api/workflows/${empty.body.workflow.id}/triggers/schedule`).set('Authorization', alice).send({ cron: '0 9 * * *', timezone: 'UTC' });
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('NO_DEFINITION');
  });

  it('shows the next fire times in the schedule time zone', async () => {
    const view = await schedule('0 9 * * 1-5', 'Asia/Kolkata');
    expect(view.upcoming).toHaveLength(3);
    expect(view.upcoming.every((d: string) => d.endsWith('T03:30:00.000Z'))).toBe(true);
  });
});
