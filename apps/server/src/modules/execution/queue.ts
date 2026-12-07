import { Queue, Worker, type Job, type ConnectionOptions } from 'bullmq';

/**
 * The job payload is deliberately tiny: just a pointer. The worker re-reads the real state from
 * Postgres. If the job said "execute this config with these inputs", a stale or duplicated job could
 * act on outdated data. A pointer can't be stale — the row it points to is the truth.
 */
export interface TaskJobData {
  runId: string;
  taskRunId: string;
}

export interface TaskJob extends TaskJobData {
  /** Attempt number this job is meant to execute (1-based). Part of the job id → dedupe key. */
  attempt: number;
  /**
   * Retry backoff. BullMQ puts delayed jobs in a sorted set scored by "run at" timestamp
   * (bull:<queue>:delayed) and promotes them to `wait` when due — no worker sits idle waiting.
   */
  delayMs?: number;
}

/** What the rest of the code depends on — an interface, so tests or a future backend can swap it. */
export interface TaskQueue {
  enqueue(jobs: TaskJob[]): Promise<void>;
  close(): Promise<void>;
}

export class BullTaskQueue implements TaskQueue {
  readonly queue: Queue<TaskJobData>;

  constructor(connection: ConnectionOptions, name: string) {
    this.queue = new Queue<TaskJobData>(name, {
      connection,
      defaultJobOptions: {
        // Keep Redis small: finished jobs are deleted, history lives in Postgres.
        removeOnComplete: true,
        removeOnFail: 1000,
      },
    });
  }

  async enqueue(jobs: TaskJob[]): Promise<void> {
    if (jobs.length === 0) return;
    await this.queue.addBulk(
      jobs.map((j) => ({
        name: 'execute-task',
        data: { runId: j.runId, taskRunId: j.taskRunId },
        // Deterministic job id: adding the same (task, attempt) twice while the first is still in
        // Redis is a no-op. BullMQ forbids ':' in custom ids, hence '-a'.
        opts: { jobId: `${j.taskRunId}-a${j.attempt}`, ...(j.delayMs && j.delayMs > 0 && { delay: j.delayMs }) },
      })),
    );
  }

  close(): Promise<void> {
    return this.queue.close();
  }
}

export function createTaskWorker(
  connection: ConnectionOptions,
  name: string,
  concurrency: number,
  processor: (job: Job<TaskJobData>) => Promise<void>,
): Worker<TaskJobData> {
  return new Worker<TaskJobData>(name, processor, {
    connection,
    concurrency,
    // While a job is active the worker holds a lock in Redis and renews it every lockDuration/2.
    // If the process freezes or dies, the lock expires and the stalled-job checker moves the job
    // back to "wait" → another worker runs it. That's why delivery is AT-LEAST-once.
    lockDuration: 30_000,
  });
}
