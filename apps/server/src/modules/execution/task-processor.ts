import { TemplateError, type CredentialSecret } from '@flowforge/shared';
import type { Job } from 'bullmq';
import { and, eq } from 'drizzle-orm';
import type { Logger } from 'pino';
import type { Database } from '../../db/client.js';
import { taskRuns, workflowRuns } from '../../db/schema.js';
import { getExecutor, TaskError, type ExecutorServices } from './executors/index.js';
import type { Orchestrator, TaskError as SerializedError, TaskResult } from './orchestrator.js';
import type { TaskJobData } from './queue.js';
import { CredentialUnavailableError } from '../credentials/credentials.service.js';

export const MAX_OUTPUT_BYTES = 1024 * 1024;

export class TaskTimeoutError extends Error {
  constructor(ms: number) {
    super(`Task timed out after ${ms} ms`);
    this.name = 'TaskTimeoutError';
  }
}

/** Thrown into the executor when this worker no longer owns the task (cancelled or taken over). */
export class TaskOwnershipLostError extends Error {
  constructor() {
    super('Task is no longer owned by this worker (cancelled or reassigned)');
    this.name = 'TaskOwnershipLostError';
  }
}

interface ProcessorDeps {
  db: Database;
  orchestrator: Orchestrator;
  logger: Logger;
  workerId: string;
  heartbeatIntervalMs: number;
  /** Decrypts a credential for a run's owner. (CredentialService in production; a fake in some tests.) */
  credentials: { resolve(ownerId: string, id: string): Promise<CredentialSecret> };
  /** SSRF-safe HTTP client and JSONata sandbox, shared by all tasks of this process. */
  services: ExecutorServices;
}

export interface TaskProcessor {
  (job: Job<TaskJobData>): Promise<void>;
  /**
   * Fast-path cancellation (Pub/Sub control message): abort these tasks NOW if this process is running
   * them. Unknown ids are ignored — the message is broadcast to every worker, most don't have the task.
   */
  abort(taskRunIds: readonly string[]): number;
}

/**
 * Lifecycle of one job:
 *   claim (Postgres) → build context → execute (timeout + heartbeat) → orchestrator.completeTask
 *
 * The BullMQ job "completes" even when the TASK fails: a task failure is a business outcome recorded
 * in Postgres. Retries are scheduled by the orchestrator (state in Postgres), not by BullMQ.
 */
export function createTaskProcessor({ db, orchestrator, logger, workerId, heartbeatIntervalMs, credentials, services }: ProcessorDeps): TaskProcessor {
  /** taskRunId → controller of the execution currently running in THIS process. */
  const inFlight = new Map<string, AbortController>();

  async function processTask(job: Job<TaskJobData>): Promise<void> {
    const { taskRunId, runId } = job.data;
    const log = logger.child({ runId, taskRunId, jobId: job.id });

    // ── CLAIM: compare-and-set queued → running; attempt+1 becomes this execution's FENCING TOKEN ──
    // (Inside the orchestrator so the 'task.started' event is written in the same transaction.)
    const claimed = await orchestrator.claimTask(taskRunId, workerId);
    if (!claimed) {
      log.warn('Task not in queued state; dropping duplicate/stale job');
      return;
    }
    const attempt = claimed.attempt;

    // ── CONTEXT ─────────────────────────────────────────────────────────────────────────────
    const [run] = await db.select().from(workflowRuns).where(eq(workflowRuns.id, runId));
    const { definition } = await orchestrator.loadDag(db, run!.workflowVersionId);
    const task = definition.tasks.find((t) => t.key === claimed.taskKey)!;
    const done = await db
      .select({ key: taskRuns.taskKey, output: taskRuns.output })
      .from(taskRuns)
      .where(and(eq(taskRuns.runId, runId), eq(taskRuns.status, 'succeeded')));
    const template = { input: run!.input, tasks: Object.fromEntries(done.map((d) => [d.key, { output: d.output }])) };

    // ── HEARTBEAT: prove we're alive, and detect if we've lost ownership ────────────────────
    // One AbortController for every reason to stop: timeout, cancellation, takeover.
    const controller = new AbortController();
    inFlight.set(taskRunId, controller);
    const heartbeat = setInterval(() => {
      void db
        .update(taskRuns)
        .set({ heartbeatAt: new Date() })
        // Fenced: only refreshes if WE still own this attempt.
        .where(and(eq(taskRuns.id, taskRunId), eq(taskRuns.status, 'running'), eq(taskRuns.attempt, attempt)))
        .returning({ id: taskRuns.id })
        .then((rows) => {
          if (rows.length === 0 && !controller.signal.aborted) {
            log.info({ attempt }, 'Ownership lost (cancelled or reassigned); aborting');
            controller.abort(new TaskOwnershipLostError());
          }
        })
        // A DB hiccup must not kill the task; if heartbeats keep failing, the reconciler decides.
        .catch((err: unknown) => log.warn({ err }, 'Heartbeat failed'));
    }, heartbeatIntervalMs);

    // ── EXECUTE ─────────────────────────────────────────────────────────────────────────────
    const started = performance.now();
    let result: TaskResult;
    try {
      const output = await withTimeout(controller, task.timeoutMs, (signal) =>
        getExecutor(task.type)(task, {
          runId,
          taskKey: task.key,
          template,
          signal,
          logger: log,
          emitLog: (level, message) => orchestrator.appendTaskLog(runId, task.key, attempt, level, message),
          http: services.http,
          sandbox: services.sandbox,
          // Always the RUN's owner: a task can only ever use its own owner's credentials.
          getCredential: (id) =>
            credentials.resolve(run!.ownerId, id).catch((err: unknown) => {
              throw err instanceof CredentialUnavailableError ? new TaskError(err.message, { credentialId: id }, false) : err;
            }),
        }),
      );
      result = { ok: true, output: toJsonValue(output) };
    } catch (err) {
      result = { ok: false, error: serializeError(err) };
    } finally {
      clearInterval(heartbeat);
      inFlight.delete(taskRunId);
    }

    // ── REPORT (fenced by attempt) ──────────────────────────────────────────────────────────
    const outcome = await orchestrator.completeTask(taskRunId, attempt, result);
    log.info({ taskKey: task.key, attempt, outcome, ms: Math.round(performance.now() - started) }, 'Task attempt finished');
  }

  function abort(taskRunIds: readonly string[]): number {
    let aborted = 0;
    for (const id of taskRunIds) {
      const controller = inFlight.get(id);
      if (controller && !controller.signal.aborted) {
        controller.abort(new TaskOwnershipLostError());
        aborted++;
      }
    }
    if (aborted > 0) logger.info({ aborted }, 'Aborted tasks on cancel signal');
    return aborted;
  }

  return Object.assign(processTask, { abort });
}

/**
 * Runs `fn` with the controller's signal, aborting after `ms`. We also RACE against the signal, so even
 * an executor that ignores it can't hold the task past its timeout or cancellation.
 */
async function withTimeout<T>(controller: AbortController, ms: number, fn: (signal: AbortSignal) => Promise<T>): Promise<T> {
  const timer = setTimeout(() => controller.abort(new TaskTimeoutError(ms)), ms);
  try {
    return await Promise.race([
      fn(controller.signal),
      new Promise<never>((_, reject) => {
        if (controller.signal.aborted) reject(controller.signal.reason);
        controller.signal.addEventListener('abort', () => reject(controller.signal.reason), { once: true });
      }),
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

/**
 * Every error becomes plain JSON with an explicit `retryable` verdict:
 *   TaskError        → the executor decided (503 yes, 404 no)
 *   TaskTimeoutError → yes (the remote side may be faster next time)
 *   TemplateError    → no (same inputs → same failure)
 *   anything else    → no (an unexpected exception is probably a bug; retrying hides it)
 */
function serializeError(err: unknown): SerializedError {
  if (err instanceof TaskError) return { name: err.name, message: err.message, retryable: err.retryable, ...err.details };
  if (err instanceof TaskTimeoutError) return { name: err.name, message: err.message, retryable: true };
  if (err instanceof TaskOwnershipLostError || err instanceof TemplateError) return { name: err.name, message: err.message, retryable: false };
  if (err instanceof Error) return { name: err.name, message: err.message, retryable: false };
  return { name: 'Error', message: String(err), retryable: false };
}
