import type { TaskDefinition, TemplateContext } from '@flowforge/shared';
import type { Logger } from 'pino';

export interface ExecutorContext {
  runId: string;
  taskKey: string;
  /** { input, tasks: { <key>: { output } } } — outputs of tasks that already succeeded in this run. */
  template: TemplateContext;
  /** Aborted on timeout (and, in phase 4, on cancellation). Executors must pass it to any I/O. */
  signal: AbortSignal;
  logger: Logger;
}

/** Strategy pattern: one function per task type, selected by `task.type`. */
export type Executor<T extends TaskDefinition = TaskDefinition> = (task: T, ctx: ExecutorContext) => Promise<unknown>;

/** A task failure with structured details that end up in task_runs.error (shown in the UI). */
export class TaskError extends Error {
  constructor(
    message: string,
    readonly details: Record<string, unknown> = {},
  ) {
    super(message);
    this.name = 'TaskError';
  }
}
