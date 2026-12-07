import { analyzeDag, computeRetryDelay, getDescendants, readyTasks, type DagAnalysis, type WorkflowDefinition } from '@flowforge/shared';
import { and, eq, inArray, sql } from 'drizzle-orm';
import type { Logger } from 'pino';
import type { Database } from '../../db/client.js';
import {
  taskAttempts,
  taskRuns,
  workflowRuns,
  workflowVersions,
  type TaskRun,
  type TaskStatus,
  type WorkflowRun,
} from '../../db/schema.js';
import type { EventBus } from '../events/event-bus.js';
import { appendEvents, type NewRunEvent, type RunEvent } from '../events/events.js';
import type { TaskJob, TaskQueue } from './queue.js';

export type TaskError = Record<string, unknown> & { name: string; message: string; retryable?: boolean; retryAfterMs?: number };
export type TaskResult = { ok: true; output: unknown } | { ok: false; error: TaskError };

export type Tx = Parameters<Parameters<Database['transaction']>[0]>[0];
type DagEntry = { definition: WorkflowDefinition; dag: DagAnalysis };

const ACTIVE: ReadonlySet<TaskStatus> = new Set(['pending', 'queued', 'running']);
const TERMINAL_RUN = new Set(['succeeded', 'failed', 'cancelled']);

export type CompletionOutcome = 'stale' | 'retry_scheduled' | 'succeeded' | 'failed';

/** What a transaction hands back for after-COMMIT side effects. */
export interface Effects {
  jobs: TaskJob[];
  events: RunEvent[];
}
const NO_EFFECTS: Effects = { jobs: [], events: [] };

export type RunTrigger = 'manual' | 'api' | 'webhook' | 'schedule';

export interface CreateRunParams {
  workflowId: string;
  versionId: string;
  definition: WorkflowDefinition;
  ownerId: string;
  input: unknown;
  trigger: RunTrigger;
  triggerId?: string | null;
  idempotencyKey?: string | null;
  requestHash?: string | null;
  /** Facts about how the run was started (webhook headers, receive time). Recorded in the run.created event, not in the input. */
  triggerData?: Record<string, unknown>;
}

export interface CreatedRun {
  run: WorkflowRun;
  /** false = an earlier request with the same idempotency key already created `run`. */
  created: boolean;
}

/** Same idempotency key, different request: almost always a client bug (a reused key), so refuse loudly. */
export class IdempotencyKeyReusedError extends Error {
  override name = 'IdempotencyKeyReusedError';
  constructor(readonly existingRunId: string) {
    super('This Idempotency-Key was already used with a different request');
  }
}

/**
 * The orchestrator owns every state transition of runs and task_runs.
 *
 * GOLDEN RULE: Postgres is the truth, Redis is the transport. Each method:
 *   1. in ONE transaction: change state AND append run_events describing the change,
 *   2. COMMIT,
 *   3. only then: enqueue jobs (BullMQ) and publish the events (Pub/Sub doorbell).
 *
 * LOCK ORDERING: every transaction that touches a run locks the RUN ROW FIRST, then task rows.
 * Two transactions that take the same locks in opposite orders can deadlock (A holds run, waits for
 * task; B holds task, waits for run). One global order makes that cycle impossible.
 */
export class Orchestrator {
  /** Versions are immutable, so their parsed DAG can be cached forever (bounded for memory). */
  private readonly dagCache = new Map<string, DagEntry>();

  constructor(
    private readonly db: Database,
    private readonly queue: TaskQueue,
    private readonly bus: EventBus,
    private readonly logger: Logger,
  ) {}

  // ─────────────────────────────────────────────────────────────────────────────────────────────
  // Start
  // ─────────────────────────────────────────────────────────────────────────────────────────────

  /** Create a run in its own transaction, then enqueue and publish. */
  async createRun(params: CreateRunParams): Promise<CreatedRun> {
    const result = await this.db.transaction((tx) => this.insertRun(tx, params));
    await this.publishCreated(result);
    return { run: result.run, created: result.created };
  }

  /**
   * Insert a run inside the CALLER's transaction (the scheduler creates the run and advances
   * next_run_at atomically). The caller must call publishCreated() after COMMIT.
   *
   * Idempotency: INSERT … ON CONFLICT (workflow_id, idempotency_key) DO NOTHING.
   *   - no key                → always inserts (NULLs never conflict)
   *   - new key               → inserts
   *   - key seen before       → inserts nothing; we return the run the first request created
   *   - two requests at once  → the second INSERT WAITS for the first transaction (unique index),
   *                             then does nothing once it commits — so even a race yields one run.
   * The check and the insert are ONE statement. "SELECT, and INSERT if missing" would be two, and two
   * concurrent requests could both see "missing" and both insert.
   */
  async insertRun(tx: Tx, params: CreateRunParams): Promise<CreatedRun & { effects: Effects }> {
    const { dag } = this.analyze(params.versionId, params.definition);
    const roots = new Set(dag.roots);

    const [run] = await tx
      .insert(workflowRuns)
      .values({
        workflowId: params.workflowId,
        workflowVersionId: params.versionId,
        ownerId: params.ownerId,
        input: params.input ?? {},
        trigger: params.trigger,
        triggerId: params.triggerId ?? null,
        idempotencyKey: params.idempotencyKey ?? null,
        requestHash: params.requestHash ?? null,
      })
      .onConflictDoNothing({ target: [workflowRuns.workflowId, workflowRuns.idempotencyKey] })
      .returning();

    if (!run) {
      // Conflict: a run with this key exists (committed — ON CONFLICT waited for it). Read committed sees it.
      const [existing] = await tx
        .select()
        .from(workflowRuns)
        .where(and(eq(workflowRuns.workflowId, params.workflowId), eq(workflowRuns.idempotencyKey, params.idempotencyKey!)));
      if (existing!.requestHash !== (params.requestHash ?? null)) throw new IdempotencyKeyReusedError(existing!.id);
      return { run: existing!, created: false, effects: NO_EFFECTS };
    }

    const now = new Date();
    const rows = await tx
      .insert(taskRuns)
      .values(
        params.definition.tasks.map((t) => ({
          runId: run.id,
          taskKey: t.key,
          taskType: t.type,
          maxAttempts: t.retry.maxAttempts,
          status: roots.has(t.key) ? ('queued' as const) : ('pending' as const),
          queuedAt: roots.has(t.key) ? now : null,
        })),
      )
      .returning({ id: taskRuns.id, key: taskRuns.taskKey, status: taskRuns.status });
    const queued = rows.filter((r) => r.status === 'queued');
    const events = await appendEvents(tx, run.id, [
      { type: 'run.created', data: { trigger: params.trigger, taskCount: rows.length, ...(params.triggerData && { request: params.triggerData }) } },
      ...queued.map((r): NewRunEvent => ({ type: 'task.queued', taskKey: r.key, data: { attempt: 1 } })),
    ]);
    return { run, created: true, effects: { events, jobs: queued.map((r) => ({ runId: run.id, taskRunId: r.id, attempt: 1 })) } };
  }

  /** After COMMIT of insertRun's transaction. A no-op for an idempotent replay. */
  async publishCreated(result: CreatedRun & { effects: Effects }): Promise<void> {
    if (!result.created) return;
    await this.afterCommit(result.run.id, result.effects);
    this.logger.info({ runId: result.run.id, trigger: result.run.trigger, roots: result.effects.jobs.length }, 'Run created');
  }

  // ─────────────────────────────────────────────────────────────────────────────────────────────
  // Claim (called by a worker when a job arrives)
  // ─────────────────────────────────────────────────────────────────────────────────────────────

  /**
   * Compare-and-set queued → running. The incremented `attempt` is this execution's FENCING TOKEN.
   * Returns null if the task isn't queued (duplicate/stale job, or cancelled).
   * Takes the run lock first (lock ordering) — it also has to, to append 'task.started' in order.
   */
  async claimTask(taskRunId: string, workerId: string): Promise<TaskRun | null> {
    const result = await this.db.transaction(async (tx) => {
      const [ref] = await tx.select({ runId: taskRuns.runId }).from(taskRuns).where(eq(taskRuns.id, taskRunId));
      if (!ref) return null;
      const run = await this.lockRun(tx, ref.runId);
      if (!run) return null;

      const now = new Date();
      const [claimed] = await tx
        .update(taskRuns)
        .set({ status: 'running', attempt: sql`${taskRuns.attempt} + 1`, startedAt: now, heartbeatAt: now, nextAttemptAt: null, workerId })
        .where(and(eq(taskRuns.id, taskRunId), eq(taskRuns.status, 'queued')))
        .returning();
      if (!claimed) return null;

      const newEvents: NewRunEvent[] = [];
      if (run.status === 'queued') {
        await tx.update(workflowRuns).set({ status: 'running', startedAt: run.startedAt ?? now }).where(eq(workflowRuns.id, run.id));
        newEvents.push({ type: 'run.started' });
      }
      newEvents.push({ type: 'task.started', taskKey: claimed.taskKey, data: { attempt: claimed.attempt, workerId } });
      return { claimed, events: await appendEvents(tx, run.id, newEvents) };
    });
    if (!result) return null;
    await this.afterCommit(result.claimed.runId, { jobs: [], events: result.events });
    return result.claimed;
  }

  // ─────────────────────────────────────────────────────────────────────────────────────────────
  // Complete (called by workers, and by the reconciler for lost workers)
  // ─────────────────────────────────────────────────────────────────────────────────────────────

  /**
   * Records the outcome of ONE attempt and decides what happens next. `attempt` is the fencing token:
   * a completion from a superseded attempt (zombie worker) matches nothing and is ignored ('stale').
   */
  async completeTask(taskRunId: string, attempt: number, result: TaskResult): Promise<CompletionOutcome> {
    const { outcome, runId, effects } = await this.db.transaction(async (tx) => {
      const stale = { outcome: 'stale' as const, runId: '', effects: NO_EFFECTS };
      const [ref] = await tx.select({ runId: taskRuns.runId }).from(taskRuns).where(eq(taskRuns.id, taskRunId));
      if (!ref) return stale;

      // Fan-in race protection + lock ordering: run row first.
      const run = await this.lockRun(tx, ref.runId);
      if (!run) return stale;

      // Fencing check: is this still the attempt that owns the task?
      const [current] = await tx
        .select()
        .from(taskRuns)
        .where(and(eq(taskRuns.id, taskRunId), eq(taskRuns.status, 'running'), eq(taskRuns.attempt, attempt)));
      if (!current) return stale;

      const now = new Date();
      const durationMs = now.getTime() - (current.startedAt ?? now).getTime();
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
      const errorSummary = result.ok ? undefined : { name: result.error.name, message: result.error.message };

      // ── Retry? Only if the error is transient AND attempts remain ──────────────────────────
      if (!result.ok && result.error.retryable === true && attempt < current.maxAttempts) {
        const policy = definition.tasks.find((t) => t.key === current.taskKey)!.retry;
        const delayMs = computeRetryDelay(policy, attempt, Math.random(), result.error.retryAfterMs);
        await tx
          .update(taskRuns)
          .set({ status: 'queued', error: result.error, queuedAt: now, nextAttemptAt: new Date(now.getTime() + delayMs), workerId: null, heartbeatAt: null })
          .where(eq(taskRuns.id, taskRunId));
        const events = await appendEvents(tx, run.id, [
          { type: 'task.retry_scheduled', taskKey: current.taskKey, data: { attempt, nextAttempt: attempt + 1, delayMs, error: errorSummary } },
        ]);
        this.logger.info({ runId: run.id, taskKey: current.taskKey, attempt, delayMs }, 'Retry scheduled');
        return { outcome: 'retry_scheduled' as const, runId: run.id, effects: { events, jobs: [{ runId: run.id, taskRunId, attempt: attempt + 1, delayMs }] } };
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
      const newEvents: NewRunEvent[] = [
        result.ok
          ? { type: 'task.succeeded', taskKey: current.taskKey, data: { attempt, durationMs } }
          : { type: 'task.failed', taskKey: current.taskKey, data: { attempt, durationMs, error: errorSummary } },
      ];

      if (!result.ok) {
        // Failure isolation: everything downstream can never run → skipped. Other branches continue.
        const doomed = getDescendants(current.taskKey, dag.dependents);
        if (doomed.length > 0) {
          const skipped = await tx
            .update(taskRuns)
            .set({ status: 'skipped', finishedAt: now })
            .where(and(eq(taskRuns.runId, run.id), inArray(taskRuns.taskKey, doomed), eq(taskRuns.status, 'pending')))
            .returning({ key: taskRuns.taskKey });
          newEvents.push(...skipped.map((s): NewRunEvent => ({ type: 'task.skipped', taskKey: s.key, data: { because: current.taskKey } })));
        }
      }

      const ready = result.ok ? await this.queueReadyTasks(tx, run.id, dag) : { jobs: [], events: [] };
      newEvents.push(...ready.events);
      const finished = await this.finishRunIfDone(tx, run.id);
      if (finished) newEvents.push(finished);

      const events = await appendEvents(tx, run.id, newEvents);
      return { outcome: result.ok ? ('succeeded' as const) : ('failed' as const), runId: run.id, effects: { jobs: ready.jobs, events } };
    });

    if (runId) await this.afterCommit(runId, effects);
    return outcome;
  }

  /** A log line from a running task (e.g. the `log` executor). Locked like every other append. */
  async appendTaskLog(runId: string, taskKey: string, attempt: number, level: string, message: string): Promise<void> {
    const events = await this.db.transaction(async (tx) => {
      if (!(await this.lockRun(tx, runId))) return [];
      return appendEvents(tx, runId, [{ type: 'task.log', taskKey, data: { attempt, level, message: message.slice(0, 2000) } }]);
    });
    await this.afterCommit(runId, { jobs: [], events });
  }

  // ─────────────────────────────────────────────────────────────────────────────────────────────
  // Cancel & resume
  // ─────────────────────────────────────────────────────────────────────────────────────────────

  /**
   * Marks the run and every unfinished task 'cancelled'. Executing tasks are told to stop TWO ways:
   *   fast path:  a Pub/Sub control message → the worker aborts within milliseconds
   *   safe path:  the worker's next heartbeat finds status ≠ running → aborts (works even if the
   *               Pub/Sub message is lost)
   * Either way, the worker's eventual completion is rejected by the fencing check.
   */
  async cancelRun(runId: string): Promise<boolean> {
    const result = await this.db.transaction(async (tx) => {
      const run = await this.lockRun(tx, runId);
      if (!run || TERMINAL_RUN.has(run.status)) return null;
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
      const cancelled = await tx
        .update(taskRuns)
        .set({ status: 'cancelled', finishedAt: now, nextAttemptAt: null, heartbeatAt: null })
        .where(and(eq(taskRuns.runId, runId), inArray(taskRuns.status, ['pending', 'queued', 'running'])))
        .returning({ key: taskRuns.taskKey });
      await tx.update(workflowRuns).set({ status: 'cancelled', finishedAt: now }).where(eq(workflowRuns.id, runId));
      const events = await appendEvents(tx, runId, [
        ...cancelled.map((c): NewRunEvent => ({ type: 'task.cancelled', taskKey: c.key })),
        { type: 'run.cancelled' },
      ]);
      return { events, runningIds: running.map((t) => t.id) };
    });
    if (!result) return false;

    await this.afterCommit(runId, { jobs: [], events: result.events });
    if (result.runningIds.length > 0) {
      await this.bus.publishControl({ type: 'cancel', taskRunIds: result.runningIds }).catch((err: unknown) => {
        this.logger.warn({ err, runId }, 'Cancel signal not published; workers will notice via heartbeat');
      });
    }
    this.logger.info({ runId }, 'Run cancelled');
    return true;
  }

  /**
   * Resume a failed/cancelled run WITHOUT re-running what already succeeded. `attempt` keeps counting
   * (fencing token, part of the job id); the retry budget moves instead: max_attempts = attempt + policy.
   */
  async resumeRun(runId: string): Promise<boolean> {
    const result = await this.db.transaction(async (tx) => {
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
      const [updated] = await tx
        .update(workflowRuns)
        .set({ status: 'running', finishedAt: null, error: null, resumeCount: sql`${workflowRuns.resumeCount} + 1` })
        .where(eq(workflowRuns.id, runId))
        .returning({ resumeCount: workflowRuns.resumeCount });
      const ready = await this.queueReadyTasks(tx, runId, dag);
      const events = await appendEvents(tx, runId, [
        { type: 'run.resumed', data: { resumeCount: updated!.resumeCount } },
        ...toReset.map((t): NewRunEvent => ({ type: 'task.reset', taskKey: t.key })),
        ...ready.events,
      ]);
      return { jobs: ready.jobs, events };
    });
    if (result === null) return false;
    await this.afterCommit(runId, result);
    this.logger.info({ runId, requeued: result.jobs.length }, 'Run resumed');
    return true;
  }

  // ─────────────────────────────────────────────────────────────────────────────────────────────
  // Shared steps (always inside a transaction that holds the run lock)
  // ─────────────────────────────────────────────────────────────────────────────────────────────

  private async lockRun(tx: Tx, runId: string): Promise<WorkflowRun | undefined> {
    const [run] = await tx.select().from(workflowRuns).where(eq(workflowRuns.id, runId)).for('update');
    return run;
  }

  /** Kahn's algorithm step: every pending task whose dependencies ALL succeeded becomes queued. */
  private async queueReadyTasks(tx: Tx, runId: string, dag: DagAnalysis): Promise<{ jobs: TaskJob[]; events: NewRunEvent[] }> {
    const tasks = await tx.select({ key: taskRuns.taskKey, status: taskRuns.status }).from(taskRuns).where(eq(taskRuns.runId, runId));
    const succeeded = new Set(tasks.filter((t) => t.status === 'succeeded').map((t) => t.key));
    const pending = new Set(tasks.filter((t) => t.status === 'pending').map((t) => t.key));
    const ready = readyTasks(dag.dependencies, succeeded, pending);
    if (ready.length === 0) return { jobs: [], events: [] };
    const queued = await tx
      .update(taskRuns)
      .set({ status: 'queued', queuedAt: new Date() })
      .where(and(eq(taskRuns.runId, runId), inArray(taskRuns.taskKey, ready), eq(taskRuns.status, 'pending')))
      .returning({ id: taskRuns.id, key: taskRuns.taskKey, attempt: taskRuns.attempt });
    return {
      jobs: queued.map((t) => ({ runId, taskRunId: t.id, attempt: t.attempt + 1 })),
      events: queued.map((t) => ({ type: 'task.queued', taskKey: t.key, data: { attempt: t.attempt + 1 } })),
    };
  }

  /** If nothing is pending/queued/running, the run is over. Returns the terminal event to append. */
  private async finishRunIfDone(tx: Tx, runId: string): Promise<NewRunEvent | null> {
    const tasks = await tx.select({ key: taskRuns.taskKey, status: taskRuns.status }).from(taskRuns).where(eq(taskRuns.runId, runId));
    if (tasks.some((t) => ACTIVE.has(t.status))) return null;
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
    return failed.length === 0 ? { type: 'run.succeeded' } : { type: 'run.failed', data: { failedTasks: failed } };
  }

  /**
   * After COMMIT: enqueue jobs, then ring the doorbell. A failed PUBLISH is logged, never thrown:
   * the events are safely in Postgres and every open stream re-checks the database periodically.
   */
  private async afterCommit(runId: string, effects: Effects): Promise<void> {
    await this.queue.enqueue(effects.jobs);
    if (effects.events.length > 0) {
      await this.bus.publish(runId, effects.events).catch((err: unknown) => {
        this.logger.warn({ err, runId }, 'Event publish failed; clients will catch up from the database');
      });
    }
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
