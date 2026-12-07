import { describe, expect, it } from 'vitest';
import type { RunDetail, RunEvent, TaskRun } from '../src/api/types';
import { applyRunEvent, lampFor } from '../src/features/runs/run-state';

const task = (taskKey: string, status: TaskRun['status'] = 'pending'): TaskRun => ({
  id: `id-${taskKey}`,
  taskKey,
  taskType: 'log',
  status,
  attempt: 0,
  maxAttempts: 3,
  output: null,
  error: null,
  nextAttemptAt: null,
  queuedAt: null,
  startedAt: null,
  finishedAt: null,
  attempts: [],
});

const snapshot = (eventSeq = 0, tasks = [task('a'), task('b')]): RunDetail => ({
  run: { id: 'r1', workflowId: 'w1', status: 'queued', trigger: 'manual', input: {}, error: null, resumeCount: 0, eventSeq, createdAt: '', startedAt: null, finishedAt: null },
  tasks,
  definition: { tasks: [] },
});

let seq = 0;
const ev = (type: RunEvent['type'], taskKey: string | null = null, data: Record<string, unknown> = {}): RunEvent => ({
  runId: 'r1',
  seq: ++seq,
  type,
  taskKey,
  data,
  at: new Date(Date.UTC(2026, 0, 1, 0, 0, seq)).toISOString(),
});

/** A complete, realistic log: a → b, where `a` fails once and is retried. */
function history(): RunEvent[] {
  seq = 0;
  return [
    ev('run.created'),
    ev('task.queued', 'a', { attempt: 1 }),
    ev('run.started'),
    ev('task.started', 'a', { attempt: 1 }),
    ev('task.retry_scheduled', 'a', { attempt: 1, nextAttempt: 2, delayMs: 500, error: { name: 'TaskError', message: 'HTTP 503' } }),
    ev('task.started', 'a', { attempt: 2 }),
    ev('task.succeeded', 'a', { attempt: 2 }),
    ev('task.queued', 'b', { attempt: 1 }),
    ev('task.started', 'b', { attempt: 1 }),
    ev('task.succeeded', 'b', { attempt: 1 }),
    ev('run.succeeded'),
  ];
}
const fold = (start: RunDetail, events: RunEvent[]) => events.reduce(applyRunEvent, start);

describe('applyRunEvent', () => {
  it('replaying the whole log produces the final state', () => {
    const end = fold(snapshot(), history());
    expect(end.run).toMatchObject({ status: 'succeeded', eventSeq: 11 });
    expect(end.run.finishedAt).not.toBeNull();
    expect(end.tasks.map((t) => [t.taskKey, t.status, t.attempt])).toEqual([
      ['a', 'succeeded', 2],
      ['b', 'succeeded', 1],
    ]);
  });

  it('is idempotent: every event delivered twice gives the same result as once', () => {
    const events = history();
    const twice = events.flatMap((e) => [e, e]);
    expect(fold(snapshot(), twice)).toEqual(fold(snapshot(), events));
  });

  it('ignores events the snapshot already reflects (seq ≤ eventSeq) — an old event never drags state backwards', () => {
    const events = history();
    const atSeven = snapshot(7, [task('a', 'succeeded'), task('b')]);
    // Event 4 is "a started". Applied on top of a snapshot that already saw a succeed, it would show
    // a running again (a visible flicker) and move eventSeq BACKWARDS to 4. Checking only the end
    // state of a full replay can't see this — the replay converges — so check each old event alone.
    for (const old of events.slice(0, 7)) expect(applyRunEvent(atSeven, old), `event ${old.seq}`).toBe(atSeven);
    const end = fold(atSeven, events);
    expect(end.run).toMatchObject({ status: 'succeeded', eventSeq: 11 });
  });

  it('never mutates its input (React compares by reference)', () => {
    const start = snapshot();
    const frozen = structuredClone(start);
    const [first] = history();
    const next = applyRunEvent(start, first!);
    expect(start).toEqual(frozen);
    expect(next).not.toBe(start);
    expect(applyRunEvent(next, first!)).toBe(next); // a no-op returns the SAME object → no re-render
  });

  it('shows a task waiting to retry, with its error, as "retrying"', () => {
    const events = history().slice(0, 5);
    const mid = fold(snapshot(), events);
    const a = mid.tasks[0]!;
    expect(a).toMatchObject({ status: 'queued', error: { message: 'HTTP 503' } });
    expect(lampFor(a)).toBe('retrying');
    expect(new Date(a.nextAttemptAt!).getTime() - new Date(events[4]!.at).getTime()).toBe(500);
  });

  it('handles failure, skip and resume', () => {
    seq = 0;
    const end = fold(snapshot(), [
      ev('task.queued', 'a'),
      ev('task.started', 'a', { attempt: 1 }),
      ev('task.failed', 'a', { error: { name: 'TaskError', message: 'HTTP 404' } }),
      ev('task.skipped', 'b', { because: 'a' }),
      ev('run.failed', null, { failedTasks: ['a'] }),
    ]);
    expect(end.run.status).toBe('failed');
    expect(end.tasks.map((t) => t.status)).toEqual(['failed', 'skipped']);

    const resumed = fold(end, [ev('run.resumed', null, { resumeCount: 1 }), ev('task.reset', 'a'), ev('task.reset', 'b'), ev('task.queued', 'a')]);
    expect(resumed.run).toMatchObject({ status: 'running', finishedAt: null, resumeCount: 1 });
    expect(resumed.tasks.map((t) => [t.status, t.error])).toEqual([
      ['queued', null],
      ['pending', null],
    ]);
  });
});
