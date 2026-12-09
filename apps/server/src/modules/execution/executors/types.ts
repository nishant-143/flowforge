import type { CredentialSecret, TaskDefinition, TemplateContext } from '@flowforge/shared';
import type { Logger } from 'pino';
import type { SafeHttp } from '../../../lib/net/safe-http.js';
import type { ExpressionSandbox } from '../../../lib/sandbox/expression-sandbox.js';

export interface ExecutorContext {
  runId: string;
  taskKey: string;
  /** { input, tasks: { <key>: { output } } } — outputs of tasks that already succeeded in this run. */
  template: TemplateContext;
  /** Aborted on timeout (and, in phase 4, on cancellation). Executors must pass it to any I/O. */
  signal: AbortSignal;
  logger: Logger;
  /** Records a user-visible log line as a 'task.log' run event (streamed live to the UI). */
  emitLog: (level: string, message: string) => Promise<void>;
  /** Decrypted credential of the run's owner. Rejects with a non-retryable TaskError if it is gone. */
  getCredential: (id: string) => Promise<CredentialSecret>;
  /** Outbound HTTP with the SSRF policy applied to every connection and redirect. */
  http: SafeHttp;
  /** Kill-able worker threads for JSONata. */
  sandbox: ExpressionSandbox;
}

/** Long-lived, per-process services handed to every executor. */
export interface ExecutorServices {
  http: SafeHttp;
  sandbox: ExpressionSandbox;
}

/** Strategy pattern: one function per task type, selected by `task.type`. */
export type Executor<T extends TaskDefinition = TaskDefinition> = (task: T, ctx: ExecutorContext) => Promise<unknown>;

/**
 * A task failure with structured details that end up in task_runs.error (shown in the UI).
 *
 * `retryable` is the executor's judgement of whether trying again could succeed:
 *   transient (network blip, 503, 429, timeout)    → true   — retrying may work
 *   permanent (404, 400, bad template, bad JSONata) → false  — retrying wastes time and load
 */
export class TaskError extends Error {
  constructor(
    message: string,
    readonly details: Record<string, unknown> = {},
    readonly retryable = false,
  ) {
    super(message);
    this.name = 'TaskError';
  }
}
