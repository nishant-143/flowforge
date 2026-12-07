import type { RunDetail, RunEvent, RunStatus, TaskRun, TaskStatus } from '../../api/types';

/**
 * Applies one event to a run snapshot — the "snapshot + stream" pattern (docs/REALTIME.md §10).
 *
 * Rules that make it safe:
 *   1. PURE: returns a new object, never mutates (React and TanStack Query compare by reference).
 *   2. IDEMPOTENT: an event at or below the snapshot's `eventSeq` is already reflected → ignored.
 *      Each event SETS a status ("b is succeeded"); none increments a counter. Applying one twice
 *      therefore equals applying it once — the property that lets replay and live events overlap.
 *   3. MINIMAL: events carry state, not data. Outputs and errors in full come from refetching the
 *      snapshot, which the caller does when a run finishes or a task is opened.
 */
export function applyRunEvent(detail: RunDetail, event: RunEvent): RunDetail {
  if (event.seq <= detail.run.eventSeq) return detail;

  const run = { ...detail.run, eventSeq: event.seq };
  const runStatus = RUN_STATUS_AFTER[event.type];
  if (runStatus) run.status = runStatus;
  if (event.type === 'run.started' && !run.startedAt) run.startedAt = event.at;
  if (event.type === 'run.resumed') {
    run.finishedAt = null;
    run.error = null;
    run.resumeCount = (event.data.resumeCount as number | undefined) ?? run.resumeCount + 1;
  }
  if (runStatus && runStatus !== 'running') run.finishedAt = event.at;

  const taskStatus = TASK_STATUS_AFTER[event.type];
  const tasks =
    taskStatus && event.taskKey
      ? detail.tasks.map((t) => (t.taskKey === event.taskKey ? updateTask(t, taskStatus, event) : t))
      : detail.tasks;

  return { ...detail, run, tasks };
}

const RUN_STATUS_AFTER: Partial<Record<RunEvent['type'], RunStatus>> = {
  'run.started': 'running',
  'run.resumed': 'running',
  'run.succeeded': 'succeeded',
  'run.failed': 'failed',
  'run.cancelled': 'cancelled',
};

const TASK_STATUS_AFTER: Partial<Record<RunEvent['type'], TaskStatus>> = {
  'task.queued': 'queued',
  'task.started': 'running',
  'task.succeeded': 'succeeded',
  'task.failed': 'failed',
  'task.retry_scheduled': 'queued',
  'task.skipped': 'skipped',
  'task.cancelled': 'cancelled',
  'task.reset': 'pending',
};

function updateTask(task: TaskRun, status: TaskStatus, event: RunEvent): TaskRun {
  const next: TaskRun = { ...task, status };
  const attempt = event.data.attempt as number | undefined;
  switch (event.type) {
    case 'task.queued':
      next.queuedAt = event.at;
      next.nextAttemptAt = null;
      break;
    case 'task.started':
      if (attempt) next.attempt = attempt;
      next.startedAt = event.at;
      next.finishedAt = null;
      next.nextAttemptAt = null;
      break;
    case 'task.retry_scheduled':
      next.nextAttemptAt = new Date(new Date(event.at).getTime() + Number(event.data.delayMs ?? 0)).toISOString();
      if (event.data.error) next.error = event.data.error;
      break;
    case 'task.succeeded':
      next.finishedAt = event.at;
      next.error = null;
      break;
    case 'task.failed':
      next.finishedAt = event.at;
      if (event.data.error) next.error = event.data.error;
      break;
    case 'task.skipped':
    case 'task.cancelled':
      next.finishedAt = event.at;
      break;
    case 'task.reset':
      Object.assign(next, { output: null, error: null, startedAt: null, finishedAt: null, queuedAt: null, nextAttemptAt: null });
      break;
  }
  return next;
}

/** Display status: a queued task with a future retry time is "waiting to retry" (the flashing lamp). */
export type LampState = TaskStatus | 'retrying';
export function lampFor(task: Pick<TaskRun, 'status' | 'nextAttemptAt' | 'attempt'>): LampState {
  return task.status === 'queued' && task.nextAttemptAt && task.attempt > 0 ? 'retrying' : task.status;
}
