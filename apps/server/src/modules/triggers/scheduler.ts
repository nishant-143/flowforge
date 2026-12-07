import { nextRun } from '@flowforge/shared';
import { and, asc, eq, lte } from 'drizzle-orm';
import type { Logger } from 'pino';
import type { Database } from '../../db/client.js';
import { workflows, workflowTriggers, workflowVersions } from '../../db/schema.js';
import type { CreatedRun, Effects, Orchestrator } from '../execution/orchestrator.js';

export interface SchedulerOptions {
  intervalMs: number;
  batchSize?: number;
  /** Injectable clock: tests move time instead of waiting for it. */
  now?: () => Date;
}

export interface TickReport {
  fired: number;
  skipped: number;
}

/**
 * Fires cron schedules. Runs inside EVERY worker process, so it must never fire one schedule twice.
 *
 * The work queue is a column: `next_run_at`. One tick is one transaction:
 *
 *   SELECT … WHERE enabled AND type = 'schedule' AND next_run_at <= $now
 *            FOR UPDATE OF workflow_triggers SKIP LOCKED      ← claim, without waiting for each other
 *   for each: INSERT the run (idempotency key "schedule:<trigger>:<fire time>")
 *             UPDATE next_run_at = next fire time after now
 *   COMMIT
 *   then enqueue the runs' first tasks and publish their events (after COMMIT, like everything else)
 *
 * Why it can't double-fire:
 *   - SKIP LOCKED: two schedulers ticking at once take DIFFERENT rows; a locked row is simply skipped.
 *   - Creating the run and advancing next_run_at commit together, so once the run exists the schedule
 *     is no longer due. A crash before COMMIT undoes both; the next tick fires it again (correctly once).
 *   - Belt and braces: the idempotency key makes a second run for the same fire time impossible even
 *     if the first two guards were somehow bypassed (say, a bug that forgot SKIP LOCKED).
 *
 * Crash after COMMIT but before enqueue? The run's root tasks are 'queued' with no job: the Phase 4
 * reconciler re-enqueues stuck queued tasks. No scheduler-specific recovery needed.
 *
 * Misfires (the system was down at fire time): we fire ONCE for the earliest missed time, then jump
 * to the next future time. Firing every missed occurrence after a weekend outage would start dozens of
 * identical runs at once; skipping them silently would lose the work. The run's input carries
 * `scheduledFor`, so a workflow can tell it is running late.
 */
export class Scheduler {
  private timer: NodeJS.Timeout | undefined;
  private ticking: Promise<unknown> = Promise.resolve();

  constructor(
    private readonly db: Database,
    private readonly orchestrator: Orchestrator,
    private readonly logger: Logger,
    private readonly opts: SchedulerOptions,
  ) {}

  start(): void {
    this.timer = setInterval(() => {
      this.ticking = this.tick().catch((err: unknown) => this.logger.error({ err }, 'Scheduler tick failed'));
    }, this.opts.intervalMs);
  }

  async stop(): Promise<void> {
    clearInterval(this.timer);
    await this.ticking;
  }

  async tick(): Promise<TickReport> {
    const batchSize = this.opts.batchSize ?? 50;
    const report: TickReport = { fired: 0, skipped: 0 };
    // Keep going while batches come back full (a backlog after downtime), each batch its own transaction.
    for (;;) {
      const batch = await this.fireBatch(batchSize);
      report.fired += batch.fired;
      report.skipped += batch.skipped;
      if (batch.claimed < batchSize) return report;
    }
  }

  private async fireBatch(batchSize: number) {
    const now = this.opts.now?.() ?? new Date();
    const created: (CreatedRun & { effects: Effects })[] = [];
    let skipped = 0;

    const claimed = await this.db.transaction(async (tx) => {
      const due = await tx
        .select({ trigger: workflowTriggers, archivedAt: workflows.archivedAt, version: workflowVersions })
        .from(workflowTriggers)
        .innerJoin(workflows, eq(workflows.id, workflowTriggers.workflowId))
        .leftJoin(workflowVersions, and(eq(workflowVersions.workflowId, workflows.id), eq(workflowVersions.version, workflows.currentVersion)))
        .where(and(eq(workflowTriggers.type, 'schedule'), eq(workflowTriggers.enabled, true), lte(workflowTriggers.nextRunAt, now)))
        .orderBy(asc(workflowTriggers.nextRunAt))
        .limit(batchSize)
        .for('update', { of: workflowTriggers, skipLocked: true });

      for (const { trigger, archivedAt, version } of due) {
        const scheduledFor = trigger.nextRunAt!;
        let lastError: string | null = null;
        if (archivedAt) lastError = 'Skipped: the workflow is archived.';
        else if (!version) lastError = 'Skipped: the workflow has no saved definition.';
        else {
          try {
            // A savepoint: if this one run fails to insert, the others in the batch still commit.
            const result = await tx.transaction((sp) =>
              this.orchestrator.insertRun(sp, {
                workflowId: trigger.workflowId,
                versionId: version.id,
                definition: version.definition,
                ownerId: trigger.ownerId,
                input: { scheduledFor: scheduledFor.toISOString() },
                trigger: 'schedule',
                triggerId: trigger.id,
                idempotencyKey: `schedule:${trigger.id}:${scheduledFor.toISOString()}`,
                requestHash: null,
              }),
            );
            created.push(result);
          } catch (err) {
            this.logger.error({ err, triggerId: trigger.id }, 'Scheduled run could not be created');
            lastError = `Skipped: ${(err as Error).message}`;
          }
        }
        if (lastError) skipped++;
        await tx
          .update(workflowTriggers)
          .set({ nextRunAt: nextRun(trigger.cron!, trigger.timezone!, now), lastFiredAt: now, lastError })
          .where(eq(workflowTriggers.id, trigger.id));
      }
      return due.length;
    });

    for (const result of created) await this.orchestrator.publishCreated(result);
    const fired = created.filter((c) => c.created).length;
    if (claimed > 0) this.logger.info({ claimed, fired, skipped }, 'Scheduler fired due schedules');
    return { claimed, fired, skipped };
  }
}
