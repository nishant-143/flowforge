import { and, asc, eq, gt, sql } from 'drizzle-orm';
import type { Database } from '../../db/client.js';
import { runEvents, workflowRuns, type RunEventRow } from '../../db/schema.js';

type Tx = Parameters<Parameters<Database['transaction']>[0]>[0];

/**
 * Event catalogue. Events describe STATE CHANGES, not data: outputs can be 1 MiB, so clients fetch
 * them from GET /api/runs/:id when needed. Events stay small enough to fan out cheaply.
 */
export type RunEventType =
  | 'run.created'
  | 'run.started'
  | 'run.succeeded'
  | 'run.failed'
  | 'run.cancelled'
  | 'run.resumed'
  | 'task.queued'
  | 'task.started'
  | 'task.succeeded'
  | 'task.failed'
  | 'task.retry_scheduled'
  | 'task.skipped'
  | 'task.cancelled'
  | 'task.reset'
  | 'task.log';

export const TERMINAL_RUN_EVENTS: ReadonlySet<string> = new Set(['run.succeeded', 'run.failed', 'run.cancelled']);

export interface NewRunEvent {
  type: RunEventType;
  taskKey?: string;
  data?: Record<string, unknown>;
}

/** What clients receive (SSE data) and what is published on Pub/Sub. */
export interface RunEvent {
  runId: string;
  seq: number;
  type: RunEventType;
  taskKey: string | null;
  data: Record<string, unknown>;
  at: string;
}

export const toRunEvent = (row: RunEventRow): RunEvent => ({
  runId: row.runId,
  seq: row.seq,
  type: row.type as RunEventType,
  taskKey: row.taskKey,
  data: row.data as Record<string, unknown>,
  at: row.createdAt.toISOString(),
});

/**
 * Appends events to a run INSIDE the caller's transaction.
 *
 * Sequence numbers come from `UPDATE workflow_runs SET event_seq = event_seq + n RETURNING event_seq`.
 * That UPDATE row-locks the run until COMMIT, so:
 *   - two transactions can never get the same numbers,
 *   - a later transaction can't even OBTAIN numbers until the earlier one has committed,
 *     → seq order == commit order, with no holes.
 * Contiguity is what lets a client detect a missed event: after 7 comes 8; receiving 10 means 8–9
 * are missing (and, being committed before 10, are guaranteed to be in the database).
 *
 * (A global BIGSERIAL id would NOT work as a cursor: ids are handed out at INSERT time, so a
 * transaction holding id 104 can commit after one holding 105. A client that saw 105 and resumes from
 * "> 105" would skip 104 forever.)
 */
export async function appendEvents(tx: Tx, runId: string, events: NewRunEvent[]): Promise<RunEvent[]> {
  if (events.length === 0) return [];
  const [run] = await tx
    .update(workflowRuns)
    .set({ eventSeq: sql`${workflowRuns.eventSeq} + ${events.length}` })
    .where(eq(workflowRuns.id, runId))
    .returning({ last: workflowRuns.eventSeq });
  const first = run!.last - events.length + 1;
  const rows = await tx
    .insert(runEvents)
    .values(events.map((e, i) => ({ runId, seq: first + i, type: e.type, taskKey: e.taskKey ?? null, data: e.data ?? {} })))
    .returning();
  return rows.map(toRunEvent);
}

export async function loadEventsAfter(db: Pick<Database, 'select'>, runId: string, afterSeq: number, limit = 1000): Promise<RunEvent[]> {
  const rows = await db
    .select()
    .from(runEvents)
    .where(and(eq(runEvents.runId, runId), gt(runEvents.seq, afterSeq)))
    .orderBy(asc(runEvents.seq))
    .limit(limit);
  return rows.map(toRunEvent);
}
