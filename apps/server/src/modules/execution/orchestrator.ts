import { analyzeDag, computeRetryDelay, getDescendants, readyTasks, type DagAnalysis, type WorkflowDefinition } from '@flowforge/shared';
import { and, eq, inArray, sql } from 'drizzle-orm';
import type { Logger } from 'pino';
import type { Database } from '../../db/client.js';
import {
  taskAttempts,
  taskRuns,
  workflowRuns,
  workflowVersions,
  type TaskStatus,
  type WorkflowRun,
} from '../../db/schema.js';
import type { TaskJob, TaskQueue } from './queue.js';

export type TaskError = Record<string, unknown> & { name: string; message: string; retryable?: boolean; retryAfterMs?: number };
export type TaskResult = { ok: true; output: unknown } | { ok: false; error: TaskError };

type Tx = Parameters<Parameters<Database['transaction']>[0]>[0];
type DagEntry = { definition: WorkflowDefinition; dag: DagAnalysis };

const ACTIVE: ReadonlySet<TaskStatus> = new Set(['pending', 'queued', 'running']);
const TERMINAL_RUN = new Set(['succeeded', 'failed', 'cancelled']);

export type CompletionOutcome = 'stale' | 'retry_scheduled' | 'succeeded' | 'failed';

/**
 * The orchestrator owns every state transition of runs and task_runs.
 *
 * GOLDEN RULE: Postgres is the truth, Redis is the transport. Each method:
 *   1. changes state in ONE Postgres transaction (holding the run's row lock),
 *   2. COMMITS,
 *   3. only then enqueues jobs for the tasks it just marked 'queued'.
 */
export class Orchestrator {
  /** Versions are immutable, so their parsed DAG can be cached forever (bounded for memory). */
  private readonly dagCache = new Map<string, DagEntry>();

  constructor(
    private readonly db: Database,
    private readonly queue: TaskQueue,
    private readonly logger: Logger,
  ) {}

  // ─────────────────────────────────────────────────────────────────────────────────────────────
  // Start
  // ─────────────────────────────────────────────────────────────────────────────────────────────

  async createRun(params: {
    workflowId: string;
    versionId: string;
    definition: WorkflowDefinition;
    ownerId: string;
    input: unknown;
    trigger: string;
  }): Promise<WorkflowRun> {
    const { dag } = this.analyze(params.versionId, params.definition);
    const roots = new Set(dag.roots);

    const { run, jobs } = await this.db.transaction(async (tx) => {
      const [run] = await tx
        .insert(workflowRuns)
        .values({
          workflowId: params.workflowId,
          workflowVersionId: params.versionId,
          ownerId: params.ownerId,
          input: params.input ?? {},
          trigger: params.trigger,
        })
        .returning();
      const now = new Date();
      const rows = await tx
        .insert(taskRuns)
        .values(
          params.definition.tasks.map((t) => ({
            runId: run!.id,
            taskKey: t.key,
            taskType: t.type,
            maxAttempts: t.retry.maxAttempts,
            status: roots.has(t.key) ? ('queued' as const) : ('pending' as const),
            queuedAt: roots.has(t.key) ? now : null,
          })),
        )
        .returning({ id: taskRuns.id, status: taskRuns.status });
      const jobs: TaskJob[] = rows.filter((r) => r.status === 'queued').map((r) => ({ runId: run!.id, taskRunId: r.id, attempt: 1 }));
      return { run: run!, jobs };
    });

    await this.queue.enqueue(jobs); // AFTER commit
    this.logger.info({ runId: run.id, roots: jobs.length }, 'Run created');
    return run;
  }

  // ─────────────────────────────────────────────────────────────────────────────────────────────
  // Complete (called by workers, and by the reconciler for lost workers)
  // ─────────────────────────────────────────────────────────────────────────────────────────────

  /**
   * Records the outcome of ONE attempt and decides what happens next.
   *
   * FENCING: `attempt` is a fencing token. Only the worker executing the CURRENT attempt may complete
   * the task. Scenario this prevents:
   *   worker A runs attempt 1 → freezes (GC pause) → heartbeat goes stale → reconciler fails attempt 1
   *   and schedules attempt 2 → worker B claims attempt 2 → worker A wakes up and reports "success".
   * Without the token, A's stale report would overwrite B's attempt. With it, A's
   * `WHERE attempt = 1` matches nothing and its report is ignored ('stale').
   */
  async completeTask(taskRunId: string, attempt: number, result: TaskResult): Promise<CompletionOutcome> {
    const { outcome, jobs } = await this.db.transaction(async (tx) => {
      const [ref] = await tx.select({ runId: taskRuns.runId }).from(taskRuns).where(eq(taskRuns.id, taskRunId));
      if (!ref) return { outcome: 'stale' as const, jobs: [] };

      // Fan-in race protection: serialise all state changes of this run (see EXECUTION_ENGINE.md §7).
      const run = await this.lockRun(tx, ref.runId);
      if (!run) return { outcome: 'stale' as const, jobs: [] };

      // Fencing check: is this still the attempt that owns the task?
      const [current] = await tx
        .select()
        .from(taskRuns)
        .where(and(eq(taskRuns.id, taskRunId), eq(taskRuns.status, 'running'), eq(taskRuns.attempt, attempt)));
      if (!current) return { outcome: 'stale' as const, jobs: [] };

      const now = new Date();
      // History: every finished attempt gets a row, success or failure.
      await tx.insert(taskAttempts).values({
        taskRunId,
        attempt,
        status: result.ok ? 'succeeded' : 'failed',
        error: result.ok ? null : result.error,
        workerId: current.workerId,
        startedAt: current.startedAt ?? now,
        finishedAt: now,
      });

      const { definition, dag } = await this.loadDag(tx, run.workflowVersionId);

      // ── Retry? Only if the error is transient AND attempts remain ──────────────────────────
      if (!result.ok && result.error.retryable === true && attempt < current.maxAttempts) {
        const policy = definition.tasks.find((t) => t.key === current.taskKey)!.retry;
        const delayMs = computeRetryDelay(policy, attempt, Math.random(), result.error.retryAfterMs);
        await tx
          .update(taskRuns)
          .set({ status: 'queued', error: result.error, queuedAt: now, nextAttemptAt: new Date(now.getTime() + delayMs), workerId: null, heartbeatAt: null })
          .where(eq(taskRuns.id, taskRunId));
        this.logger.info({ runId: run.id, taskKey: current.taskKey, attempt, delayMs }, 'Retry scheduled');
        return { outcome: 'retry_scheduled' as const, jobs: [{ runId: run.id, taskRunId, attempt: attempt + 1, delayMs }] };
      }

      // ── Final outcome for this task ────────────────────────────────────────────────────────
      await tx
        .update(taskRuns)
        .set(
          result.ok
            ? { status: 'succeeded', output: result.output, error: null, finishedAt: now, nextAttemptAt: null, heartbeatAt: null }
            : { status: 'failed', error: result.error, finishedAt: now, nextAttemptAt: null, heartbeatAt: null },
        )
        .where(eq(taskRuns.id, taskRunId));

      if (!result.ok) {
        // Failure isolation: everything downstream can never run → skipped. Other branches continue.
        const doomed = getDescendants(current.taskKey, dag.dependents);
        if (doomed.length > 0) {
          await tx
            .update(taskRuns)
            .set({ status: 'skipped', finishedAt: now })
            .where(and(eq(taskRuns.runId, run.id), inArray(taskRuns.taskKey, doomed), eq(taskRuns.status, 'pending')));
        }
      }

      const jobs = result.ok ? await this.queueReadyTasks(tx, run.id, dag) : [];
      await this.finishRunIfDone(tx, run.id);
      return { outcome: result.ok ? ('succeeded' as const) : ('failed' as const), jobs };
    });

    await this.queue.enqueue(jobs); // AFTER commit
    return outcome;
  }

  // ─────────────────────────────────────────────────────────────────────────────────────────────
  // Cancel & resume
  // ─────────────────────────────────────────────────────────────────────────────────────────────

  /**
   * Marks the run and every unfinished task 'cancelled'. Tasks currently executing are also marked;
   * their worker notices on its next heartbeat (the guarded heartbeat UPDATE matches 0 rows), aborts
   * the executor via AbortController, and its eventual completion is rejected by the fencing check.
   */
  async cancelRun(runId: string): Promise<boolean> {
    return this.db.transaction(async (tx) => {
      const run = await this.lockRun(tx, runId);
      if (!run || TERMINAL_RUN.has(run.status)) return false;
      const now = new Date();

      const running = await tx.select().from(taskRuns).where(and(eq(taskRuns.runId, runId), eq(taskRuns.status, 'running')));
      if (running.length > 0) {
        await tx.insert(taskAttempts).values(
          running.map((t) => ({
            taskRunId: t.id,
            attempt: t.attempt,
            status: 'cancelled' as const,
            error: { name: 'CancelledError', message: 'Run was cancelled' },
            workerId: t.workerId,
            startedAt: t.startedAt ?? now,
            finishedAt: now,
          })),
        );
      }
      await tx
        .update(taskRuns)
        .set({ status: 'cancelled', finishedAt: now, nextAttemptAt: null, heartbeatAt: null })
        .where(and(eq(taskRuns.runId, runId), inArray(taskRuns.status, ['pending', 'queued', 'running'])));
      await tx.update(workflowRuns).set({ status: 'cancelled', finishedAt: now }).where(eq(workflowRuns.id, runId));
      this.logger.info({ runId }, 'Run cancelled');
      return true;
    });
  }

  /**
   * Resume a failed/cancelled run WITHOUT re-running what already succeeded:
   *   succeeded              → untouched (outputs are reused by downstream templates)
   *   failed/skipped/cancelled → pending, with a fresh retry budget
   * then queue whatever is ready — exactly like a normal completion.
   *
   * `attempt` keeps counting up (it is never reset): it is the fencing token and part of the job id,
   * so it must be monotonic. The retry budget is moved instead: max_attempts = attempt + policy.
   */
  async resumeRun(runId: string): Promise<boolean> {
    const jobs = await this.db.transaction(async (tx) => {
      const run = await this.lockRun(tx, runId);
      if (!run || (run.status !== 'failed' && run.status !== 'cancelled')) return null;
      const { definition, dag } = await this.loadDag(tx, run.workflowVersionId);
      const policies = new Map(definition.tasks.map((t) => [t.key, t.retry.maxAttempts]));

      const toReset = await tx
        .select({ id: taskRuns.id, key: taskRuns.taskKey, attempt: taskRuns.attempt })
        .from(taskRuns)
        .where(and(eq(taskRuns.runId, runId), inArray(taskRuns.status, ['failed', 'skipped', 'cancelled'])));
      for (const t of toReset) {
        await tx
          .update(taskRuns)
          .set({
            status: 'pending',
            maxAttempts: t.attempt + policies.get(t.key)!,
            output: null,
            error: null,
            queuedAt: null,
            startedAt: null,
            finishedAt: null,
            nextAttemptAt: null,
            heartbeatAt: null,
            workerId: null,
          })
          .where(eq(taskRuns.id, t.id));
      }
      await tx
        .update(workflowRuns)
        .set({ status: 'running', finishedAt: null, error: null, resumeCount: sql`${workflowRuns.resumeCount} + 1` })
        .where(eq(workflowRuns.id, runId));
      return this.queueReadyTasks(tx, runId, dag);
    });
    if (jobs === null) return false;
    await this.queue.enqueue(jobs);
    this.logger.info({ runId, requeued: jobs.length }, 'Run resumed');
    return true;
  }

  /** Marks the run 'running' the first time any of its tasks starts. Idempotent. */
  async markRunStarted(runId: string): Promise<void> {
    await this.db
      .update(workflowRuns)
      .set({ status: 'running', startedAt: sql`coalesce(${workflowRuns.startedAt}, now())` })
      .where(and(eq(workflowRuns.id, runId), eq(workflowRuns.status, 'queued')));
  }

  // ─────────────────────────────────────────────────────────────────────────────────────────────
  // Shared steps (always called inside a transaction that holds the run lock)
  // ─────────────────────────────────────────────────────────────────────────────────────────────

  private async lockRun(tx: Tx, runId: string): Promise<WorkflowRun | undefined> {
    const [run] = await tx.select().from(workflowRuns).where(eq(workflowRuns.id, runId)).for('update');
    return run;
  }

  /** Kahn's algorithm step: every pending task whose dependencies ALL succeeded becomes queued. */
  private async queueReadyTasks(tx: Tx, runId: string, dag: DagAnalysis): Promise<TaskJob[]> {
    const tasks = await tx.select({ id: taskRuns.id, key: taskRuns.taskKey, status: taskRuns.status, attempt: taskRuns.attempt }).from(taskRuns).where(eq(taskRuns.runId, runId));
    const succeeded = new Set(tasks.filter((t) => t.status === 'succeeded').map((t) => t.key));
    const pending = new Set(tasks.filter((t) => t.status === 'pending').map((t) => t.key));
    const ready = readyTasks(dag.dependencies, succeeded, pending);
    if (ready.length === 0) return [];
    const queued = await tx
      .update(taskRuns)
      .set({ status: 'queued', queuedAt: new Date() })
      .where(and(eq(taskRuns.runId, runId), inArray(taskRuns.taskKey, ready), eq(taskRuns.status, 'pending')))
      .returning({ id: taskRuns.id, attempt: taskRuns.attempt });
    return queued.map((t) => ({ runId, taskRunId: t.id, attempt: t.attempt + 1 }));
  }

  /** If nothing is pending/queued/running, the run is over: succeeded, or failed with the list of failures. */
  private async finishRunIfDone(tx: Tx, runId: string): Promise<void> {
    const tasks = await tx.select({ key: taskRuns.taskKey, status: taskRuns.status }).from(taskRuns).where(eq(taskRuns.runId, runId));
    if (tasks.some((t) => ACTIVE.has(t.status))) return;
    const failed = tasks.filter((t) => t.status === 'failed').map((t) => t.key);
    await tx
      .update(workflowRuns)
      .set({
        status: failed.length === 0 ? 'succeeded' : 'failed',
        finishedAt: new Date(),
        error: failed.length === 0 ? null : { message: `${failed.length} task(s) failed`, failedTasks: failed },
      })
      .where(eq(workflowRuns.id, runId));
    this.logger.info({ runId, failed }, 'Run finished');
  }

  async loadDag(executor: Pick<Database, 'select'>, versionId: string): Promise<DagEntry> {
    const cached = this.dagCache.get(versionId);
    if (cached) return cached;
    const [version] = await executor.select({ definition: workflowVersions.definition }).from(workflowVersions).where(eq(workflowVersions.id, versionId));
    if (!version) throw new Error(`Workflow version ${versionId} not found`);
    return this.analyze(versionId, version.definition);
  }

  private analyze(versionId: string, definition: WorkflowDefinition): DagEntry {
    const cached = this.dagCache.get(versionId);
    if (cached) return cached;
    const result = analyzeDag(definition.tasks.map((t) => ({ id: t.key, dependsOn: t.dependsOn })));
    if (!result.ok) throw new Error(`Stored workflow version ${versionId} is not a valid DAG`);
    const entry = { definition, dag: result.value };
    if (this.dagCache.size >= 500) this.dagCache.delete(this.dagCache.keys().next().value!);
    this.dagCache.set(versionId, entry);
    return entry;
  }
}
