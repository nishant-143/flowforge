import { sql } from 'drizzle-orm';
import type { Logger } from 'pino';
import type { Database } from '../../db/client.js';

export interface RetentionOptions {
  /** Finished runs older than this are deleted, with their tasks, attempts and events (ON DELETE CASCADE). */
  runRetentionDays: number;
  intervalMs: number;
  /** Runs per DELETE statement. Small on purpose: see below. */
  batchSize?: number;
  /** Upper bound per sweep, so one sweep can't run for hours after retention is first switched on. */
  maxBatchesPerSweep?: number;
  now?: () => Date;
}

export interface RetentionReport {
  skipped: boolean;
  runs: number;
  refreshTokens: number;
}

const RETENTION_LOCK_KEY = 72_440_002;

/**
 * Every run writes ~3 events per task. 1,000 runs a day of a 10-task workflow is 30,000 run_events rows a
 * day, 11 million a year, all kept for a UI nobody opens after a week. Retention bounds the database.
 *
 * Deleting in BATCHES, not one `DELETE … WHERE finished_at < cutoff`:
 *   - one huge DELETE holds its row locks and its transaction open for the whole time, blocks vacuum,
 *     and writes a burst of WAL that replicas must replay (replication lag);
 *   - batches of a few hundred runs each commit quickly, and a pause between them lets normal traffic in.
 * (At much larger scale you'd PARTITION run_events by month and DROP old partitions: instant, no row-by-row
 * deletes at all. That changes the primary key and every query plan, so it's a later step.)
 */
export class RetentionJob {
  private timer: NodeJS.Timeout | undefined;
  private running: Promise<unknown> = Promise.resolve();

  constructor(
    private readonly db: Database,
    private readonly logger: Logger,
    private readonly opts: RetentionOptions,
  ) {}

  start(): void {
    this.timer = setInterval(() => {
      this.running = this.sweep().catch((err: unknown) => this.logger.error({ err }, 'Retention sweep failed'));
    }, this.opts.intervalMs);
  }

  async stop(): Promise<void> {
    clearInterval(this.timer);
    await this.running;
  }

  async sweep(): Promise<RetentionReport> {
    const now = this.opts.now?.() ?? new Date();
    const cutoff = new Date(now.getTime() - this.opts.runRetentionDays * 86_400_000);
    const batchSize = this.opts.batchSize ?? 500;

    let runs = 0;
    let skipped = false;
    for (let batch = 0; batch < (this.opts.maxBatchesPerSweep ?? 100); batch++) {
      // One short transaction per batch, each taking a TRANSACTION-scoped advisory lock: only one worker
      // sweeps at a time (deleting twice is harmless, but N workers deleting the same rows just contend).
      // NOT pg_advisory_lock + pg_advisory_unlock: those are per SESSION, and with a connection pool the
      // unlock can run on a different connection than the lock did. It then silently does nothing, and the
      // lock stays held by an idle pooled connection forever. The xact lock is released by COMMIT, always.
      const deleted = await this.db.transaction(async (tx) => {
        const [lock] = (await tx.execute<{ ok: boolean }>(sql`SELECT pg_try_advisory_xact_lock(${RETENTION_LOCK_KEY}) AS ok`)).rows;
        if (!lock?.ok) return -1;
        // Only FINISHED runs. Resume sets finished_at back to NULL, so a resumed old run is never deleted mid-flight.
        const res = await tx.execute(sql`
          DELETE FROM workflow_runs
           WHERE id IN (SELECT id FROM workflow_runs
                         WHERE status IN ('succeeded', 'failed', 'cancelled')
                           AND finished_at < ${cutoff.toISOString()}
                         ORDER BY finished_at
                         LIMIT ${batchSize})`);
        return res.rowCount ?? 0;
      });
      if (deleted < 0) {
        skipped = true;
        break;
      }
      runs += deleted;
      if (deleted < batchSize) break;
      await new Promise((r) => setTimeout(r, 50)); // let other transactions in between batches
    }
    if (skipped && runs === 0) return { skipped: true, runs: 0, refreshTokens: 0 };

    // EXPIRED refresh tokens only. A revoked-but-unexpired token must stay: if a thief presents it, finding
    // it revoked is what triggers reuse detection (revoke the whole family). Deleting it early would turn
    // "theft detected" into a quiet "unknown token". Once expired it is rejected either way.
    const tokens = await this.db.execute(sql`DELETE FROM refresh_tokens WHERE expires_at < ${now.toISOString()}`);

    const report = { skipped: false, runs, refreshTokens: tokens.rowCount ?? 0 };
    if (report.runs || report.refreshTokens) this.logger.info({ ...report, cutoff }, 'Retention sweep');
    return report;
  }
}
