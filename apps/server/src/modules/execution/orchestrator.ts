import { analyzeDag, getDescendants, readyTasks, type DagAnalysis, type WorkflowDefinition } from '@flowforge/shared';
import { and, eq, inArray, sql } from 'drizzle-orm';
import type { Logger } from 'pino';
import type { Database } from '../../db/client.js';
import { taskRuns, workflowRuns, workflowVersions, type TaskStatus, type WorkflowRun } from '../../db/schema.js';
import type { TaskJob, TaskQueue } from './queue.js';

export type TaskResult = { ok: true; output: unknown } | { ok: false; error: Record<string, unknown> };

const ACTIVE: ReadonlySet<TaskStatus> = new Set(['pending', 'queued', 'running']);

/**
 * The orchestrator owns every state transition of runs and task_runs.
 *
 * GOLDEN RULE: Postgres is the truth, Redis is the transport. Each method:
 *   1. changes state in ONE Postgres transaction,
 *   2. COMMITS,
 *   3. only then enqueues jobs for the tasks it just marked 'queued'.
 * If we enqueued first and the transaction then rolled back, a worker could execute a task the
 * database says isn't queued. The opposite gap (committed, crashed before enqueue) leaves a task
 * 'queued' with no job — the phase-4 reconciler repairs that from Postgres.
 */
export class Orchestrator {
  /** Versions are immutable, so their parsed DAG can be cached forever (bounded for memory). */
  private readonly dagCache = new Map<string, { definition: WorkflowDefinition; dag: DagAnalysis }>();

  constructor(
    private readonly db: Database,
    private readonly queue: TaskQueue,
    private readonly logger: Logger,
  ) {}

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
            // Roots can start immediately; everything else waits for its dependencies.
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

  /**
   * Called by a worker when a task finishes (success or failure). Decides what happens next.
   *
   * THE FAN-IN RACE this method must survive:
   *   D depends on B and C. B and C finish at the same moment on two workers.
   *   Under READ COMMITTED, transaction(B) can't see C's uncommitted 'succeeded' and vice versa,
   *   so BOTH conclude "D isn't ready yet" → D is never queued → the run hangs forever.
   * Fix: lock the run row (SELECT … FOR UPDATE) first. Completions of the same run now execute one
   * at a time, and the second one is guaranteed to see the first one's committed result.
   * Different runs lock different rows, so they still proceed fully in parallel.
   */
  async completeTask(taskRunId: string, result: TaskResult): Promise<void> {
    const jobs = await this.db.transaction(async (tx) => {
      const [taskRun] = await tx.select({ runId: taskRuns.runId }).from(taskRuns).where(eq(taskRuns.id, taskRunId));
      if (!taskRun) return [];

      // ── 1. Serialise all completions of this run ───────────────────────────────────────────
      const [run] = await tx.select().from(workflowRuns).where(eq(workflowRuns.id, taskRun.runId)).for('update');
      if (!run) return [];

      // ── 2. Record this task's outcome (guarded: only a running task can complete) ──────────
      const now = new Date();
      const [finished] = await tx
        .update(taskRuns)
        .set(
          result.ok
            ? { status: 'succeeded', output: result.output, error: null, finishedAt: now }
            : { status: 'failed', error: result.error, finishedAt: now },
        )
        .where(and(eq(taskRuns.id, taskRunId), eq(taskRuns.status, 'running')))
        .returning({ taskKey: taskRuns.taskKey });
      if (!finished) return []; // already finalised elsewhere (e.g. cancelled) — nothing to do

      // ── 3. Load the whole run's state; we hold the lock, so this snapshot can't go stale ────
      const { dag } = await this.loadDag(tx, run.workflowVersionId);
      const tasks = await tx.select({ id: taskRuns.id, key: taskRuns.taskKey, status: taskRuns.status, attempt: taskRuns.attempt }).from(taskRuns).where(eq(taskRuns.runId, run.id));
      const status = new Map(tasks.map((t) => [t.key, t.status]));

      // ── 4a. Success → queue every pending task whose dependencies have now ALL succeeded ────
      let toQueue: string[] = [];
      if (result.ok) {
        const succeeded = new Set(tasks.filter((t) => t.status === 'succeeded').map((t) => t.key));
        const pending = new Set(tasks.filter((t) => t.status === 'pending').map((t) => t.key));
        toQueue = readyTasks(dag.dependencies, succeeded, pending);
        if (toQueue.length > 0) {
          await tx
            .update(taskRuns)
            .set({ status: 'queued', queuedAt: now })
            .where(and(eq(taskRuns.runId, run.id), inArray(taskRuns.taskKey, toQueue), eq(taskRuns.status, 'pending')));
          for (const k of toQueue) status.set(k, 'queued');
        }
      } else {
        // ── 4b. Failure → every downstream task can never run: mark them skipped ───────────
        // Independent branches are untouched and keep running ("failure isolation").
        const doomed = getDescendants(finished.taskKey, dag.dependents).filter((k) => status.get(k) === 'pending');
        if (doomed.length > 0) {
          await tx
            .update(taskRuns)
            .set({ status: 'skipped', finishedAt: now })
            .where(and(eq(taskRuns.runId, run.id), inArray(taskRuns.taskKey, doomed), eq(taskRuns.status, 'pending')));
          for (const k of doomed) status.set(k, 'skipped');
        }
      }

      // ── 5. Run finished? (nothing pending, queued or running) ──────────────────────────────
      if (![...status.values()].some((s) => ACTIVE.has(s))) {
        const failed = [...status].filter(([, s]) => s === 'failed').map(([k]) => k);
        await tx
          .update(workflowRuns)
          .set({
            status: failed.length === 0 ? 'succeeded' : 'failed',
            finishedAt: now,
            error: failed.length === 0 ? null : { message: `${failed.length} task(s) failed`, failedTasks: failed },
          })
          .where(eq(workflowRuns.id, run.id));
        this.logger.info({ runId: run.id, failed }, 'Run finished');
      }

      const byKey = new Map(tasks.map((t) => [t.key, t]));
      return toQueue.map((k): TaskJob => ({ runId: run.id, taskRunId: byKey.get(k)!.id, attempt: byKey.get(k)!.attempt + 1 }));
    });

    await this.queue.enqueue(jobs); // AFTER commit
  }

  /** Marks the run 'running' the first time any of its tasks starts. Idempotent. */
  async markRunStarted(runId: string): Promise<void> {
    await this.db
      .update(workflowRuns)
      .set({ status: 'running', startedAt: sql`now()` })
      .where(and(eq(workflowRuns.id, runId), eq(workflowRuns.status, 'queued')));
  }

  async loadDag(executor: Pick<Database, 'select'>, versionId: string) {
    const cached = this.dagCache.get(versionId);
    if (cached) return cached;
    const [version] = await executor.select({ definition: workflowVersions.definition }).from(workflowVersions).where(eq(workflowVersions.id, versionId));
    if (!version) throw new Error(`Workflow version ${versionId} not found`);
    return this.analyze(versionId, version.definition);
  }

  private analyze(versionId: string, definition: WorkflowDefinition) {
    const cached = this.dagCache.get(versionId);
    if (cached) return cached;
    const result = analyzeDag(definition.tasks.map((t) => ({ id: t.key, dependsOn: t.dependsOn })));
    if (!result.ok) throw new Error(`Stored workflow version ${versionId} is not a valid DAG`); // validated on save; shouldn't happen
    const entry = { definition, dag: result.value };
    if (this.dagCache.size >= 500) this.dagCache.delete(this.dagCache.keys().next().value!); // evict oldest
    this.dagCache.set(versionId, entry);
    return entry;
  }
}
