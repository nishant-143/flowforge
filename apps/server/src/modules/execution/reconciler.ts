import { and, eq, lt, sql } from 'drizzle-orm';
import type { Logger } from 'pino';
import type { Database } from '../../db/client.js';
import { taskRuns } from '../../db/schema.js';
import type { Orchestrator } from './orchestrator.js';
import type { TaskQueue } from './queue.js';

export interface ReconcilerOptions {
  /** A running task whose heartbeat is older than this is presumed lost. */
  staleTaskAfterMs: number;
  /** A queued task that hasn't started this long after it became due is re-enqueued. */
  stuckQueuedAfterMs: number;
  intervalMs: number;
}

/** Arbitrary constant identifying "the reconciler" lock in Postgres' advisory-lock namespace. */
const RECONCILER_LOCK_KEY = 72_440_001;

export interface ReconcileReport {
  skipped: boolean;
  lost: number;
  requeued: number;
}

/**
 * The reconciler is the system's self-healing loop. It compares the TRUTH (Postgres) with REALITY
 * (is anyone actually working on it?) and repairs the difference:
 *
 *   1. LOST TASKS   status = 'running' but no heartbeat for staleTaskAfterMs
 *                   → the worker died (kill -9, OOM, machine gone) or froze.
 *                   → record the attempt as failed (WorkerLostError, retryable) through the normal
 *                     completeTask path: retried if attempts remain, else failed + descendants skipped.
 *
 *   2. STUCK QUEUED status = 'queued', due, but not started for stuckQueuedAfterMs
 *                   → its Redis job was probably never created (crash between COMMIT and enqueue)
 *                     or lost (Redis data loss).
 *                   → enqueue again. Safe: the deterministic jobId dedupes if the job does exist,
 *                     and the claim makes a duplicate execution impossible.
 *
 * Every repair is idempotent, so running it twice (or on several workers) is harmless. We still take
 * a Postgres advisory lock so that only one reconciler sweeps at a time — it avoids duplicate work and
 * log noise, not incorrectness.
 */
export class Reconciler {
  private timer: NodeJS.Timeout | undefined;
  private running = false;

  constructor(
    private readonly db: Database,
    private readonly orchestrator: Orchestrator,
    private readonly queue: TaskQueue,
    private readonly logger: Logger,
    private readonly opts: ReconcilerOptions,
  ) {}

  start(): void {
    this.timer = setInterval(() => void this.tick(), this.opts.intervalMs);
  }

  async stop(): Promise<void> {
    clearInterval(this.timer);
    while (this.running) await new Promise((r) => setTimeout(r, 20)); // let an in-progress sweep finish
  }

  private async tick(): Promise<void> {
    if (this.running) return; // never overlap sweeps within one process
    this.running = true;
    try {
      const report = await this.runOnce();
      if (report.lost || report.requeued) this.logger.warn(report, 'Reconciler repaired state');
    } catch (err) {
      this.logger.error({ err }, 'Reconciler sweep failed');
    } finally {
      this.running = false;
    }
  }

  async runOnce(): Promise<ReconcileReport> {
    // The outer transaction exists only to HOLD the advisory lock for the duration of the sweep.
    // pg_try_advisory_xact_lock returns immediately (true/false) and auto-releases at COMMIT/ROLLBACK,
    // so a reconciler that crashes can never leave the lock held.
    return this.db.transaction(async (tx) => {
      const lock = await tx.execute<{ locked: boolean }>(sql`select pg_try_advisory_xact_lock(${RECONCILER_LOCK_KEY}) as locked`);
      if (!lock.rows[0]?.locked) return { skipped: true, lost: 0, requeued: 0 };

      // Time is read from Postgres (now()), never from this machine's clock: worker clocks can drift,
      // the database clock is the single reference every heartbeat was written against.
      const staleBefore = sql`now() - make_interval(secs => ${this.opts.staleTaskAfterMs / 1000})`;
      const stuckBefore = sql`now() - make_interval(secs => ${this.opts.stuckQueuedAfterMs / 1000})`;

      // ── 1. Lost tasks ──────────────────────────────────────────────────────────────────────
      const lost = await this.db
        .select({ id: taskRuns.id, attempt: taskRuns.attempt, workerId: taskRuns.workerId })
        .from(taskRuns)
        .where(and(eq(taskRuns.status, 'running'), lt(taskRuns.heartbeatAt, staleBefore)))
        .limit(500);
      for (const t of lost) {
        // Same fenced path a worker uses. If the worker was only slow and reports first, this is 'stale'.
        await this.orchestrator.completeTask(t.id, t.attempt, {
          ok: false,
          error: { name: 'WorkerLostError', message: `Worker ${t.workerId ?? '?'} stopped sending heartbeats`, retryable: true },
        });
      }

      // ── 2. Stuck queued tasks ──────────────────────────────────────────────────────────────
      // "Due since" = next_attempt_at for retries (they're SUPPOSED to wait), otherwise queued_at.
      const stuck = await this.db
        .update(taskRuns)
        // Reset the clock (both columns feed the coalesce below) so we don't re-enqueue on every sweep.
        .set({ queuedAt: sql`now()`, nextAttemptAt: null })
        .where(and(eq(taskRuns.status, 'queued'), lt(sql`coalesce(${taskRuns.nextAttemptAt}, ${taskRuns.queuedAt})`, stuckBefore)))
        .returning({ id: taskRuns.id, runId: taskRuns.runId, attempt: taskRuns.attempt });
      await this.queue.enqueue(stuck.map((t) => ({ runId: t.runId, taskRunId: t.id, attempt: t.attempt + 1 })));

      return { skipped: false, lost: lost.length, requeued: stuck.length };
    });
  }
}
