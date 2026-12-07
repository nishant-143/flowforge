import { TemplateError } from '@flowforge/shared';
import type { Job } from 'bullmq';
import { and, eq, sql } from 'drizzle-orm';
import type { Logger } from 'pino';
import type { Database } from '../../db/client.js';
import { taskRuns, workflowRuns } from '../../db/schema.js';
import { getExecutor, TaskError } from './executors/index.js';
import type { Orchestrator, TaskResult } from './orchestrator.js';
import type { TaskJobData } from './queue.js';

export const MAX_OUTPUT_BYTES = 1024 * 1024;

export class TaskTimeoutError extends Error {
  constructor(ms: number) {
    super(`Task timed out after ${ms} ms`);
    this.name = 'TaskTimeoutError';
  }
}

interface ProcessorDeps {
  db: Database;
  orchestrator: Orchestrator;
  logger: Logger;
  workerId: string;
}

/**
 * Lifecycle of one job:
 *   claim (Postgres) → build context → execute (with timeout) → orchestrator.completeTask
 *
 * Note: the BullMQ job "completes" even when the TASK fails. A task failure is a business outcome,
 * recorded in Postgres. A BullMQ job failure means infrastructure broke (DB unreachable, bug).
 */
export function createTaskProcessor({ db, orchestrator, logger, workerId }: ProcessorDeps) {
  return async function processTask(job: Job<TaskJobData>): Promise<void> {
    const { taskRunId, runId } = job.data;
    const log = logger.child({ runId, taskRunId, jobId: job.id });

    // ── CLAIM: compare-and-set queued → running ─────────────────────────────────────────────
    // BullMQ is at-least-once: the same job can arrive twice (stalled lock, reconciler re-enqueue).
    // Only one claimant's UPDATE matches `status = 'queued'`; everyone else gets 0 rows and drops it.
    const [claimed] = await db
      .update(taskRuns)
      .set({ status: 'running', attempt: sql`${taskRuns.attempt} + 1`, startedAt: new Date(), workerId })
      .where(and(eq(taskRuns.id, taskRunId), eq(taskRuns.status, 'queued')))
      .returning();
    if (!claimed) {
      log.warn('Task not in queued state; dropping duplicate/stale job');
      return;
    }
    await orchestrator.markRunStarted(runId);

    // ── CONTEXT: definition (cached, immutable) + run input + outputs of succeeded tasks ────
    const [run] = await db.select().from(workflowRuns).where(eq(workflowRuns.id, runId));
    const { definition } = await orchestrator.loadDag(db, run!.workflowVersionId);
    const task = definition.tasks.find((t) => t.key === claimed.taskKey)!;
    const done = await db
      .select({ key: taskRuns.taskKey, output: taskRuns.output })
      .from(taskRuns)
      .where(and(eq(taskRuns.runId, runId), eq(taskRuns.status, 'succeeded')));
    const template = { input: run!.input, tasks: Object.fromEntries(done.map((d) => [d.key, { output: d.output }])) };

    // ── EXECUTE ─────────────────────────────────────────────────────────────────────────────
    const started = performance.now();
    let result: TaskResult;
    try {
      const output = await withTimeout(task.timeoutMs, (signal) =>
        getExecutor(task.type)(task, { runId, taskKey: task.key, template, signal, logger: log }),
      );
      result = { ok: true, output: toJsonValue(output) };
    } catch (err) {
      result = { ok: false, error: serializeError(err) };
    }
    log.info({ taskKey: task.key, ok: result.ok, ms: Math.round(performance.now() - started) }, 'Task finished');

    // ── REPORT ──────────────────────────────────────────────────────────────────────────────
    await orchestrator.completeTask(taskRunId, result);
  };
}

/**
 * Runs `fn` with an AbortSignal that fires after `ms`. We also RACE against the signal, so even an
 * executor that ignores its signal can't hold the task past its timeout. (Its work may continue in
 * the background — cooperative cancellation is the only kind JavaScript has.)
 */
async function withTimeout<T>(ms: number, fn: (signal: AbortSignal) => Promise<T>): Promise<T> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new TaskTimeoutError(ms)), ms);
  try {
    return await Promise.race([
      fn(controller.signal),
      new Promise<never>((_, reject) => controller.signal.addEventListener('abort', () => reject(controller.signal.reason), { once: true })),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

/** Outputs go into JSONB and are fed to downstream tasks: must be plain JSON, and bounded. */
function toJsonValue(value: unknown): unknown {
  const json = JSON.stringify(value ?? null);
  if (Buffer.byteLength(json) > MAX_OUTPUT_BYTES) throw new TaskError(`Task output exceeds ${MAX_OUTPUT_BYTES} bytes`);
  return JSON.parse(json);
}

function serializeError(err: unknown): Record<string, unknown> {
  if (err instanceof TaskError) return { name: err.name, message: err.message, ...err.details };
  if (err instanceof TaskTimeoutError || err instanceof TemplateError) return { name: err.name, message: err.message };
  if (err instanceof Error) return { name: err.name, message: err.message };
  return { name: 'Error', message: String(err) };
}
