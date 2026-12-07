import type { TaskType, WorkflowDefinition } from '@flowforge/shared';

/**
 * Response shapes as they arrive over JSON. The server's types use `Date`; on the wire dates are ISO
 * strings, so the client declares its own types instead of importing server code (which would also
 * drag database code into the browser bundle). `WorkflowDefinition` IS shared: same schema both sides.
 */
export interface User {
  id: string;
  email: string;
  name: string;
}

export type RunStatus = 'queued' | 'running' | 'succeeded' | 'failed' | 'cancelled';
export type TaskStatus = 'pending' | 'queued' | 'running' | 'succeeded' | 'failed' | 'skipped' | 'cancelled';

export interface WorkflowSummary {
  id: string;
  name: string;
  description: string;
  revision: number;
  currentVersion: number;
  archived: boolean;
  createdAt: string;
  updatedAt: string;
}
export interface WorkflowListItem extends WorkflowSummary {
  lastRun: { id: string; status: RunStatus; createdAt: string } | null;
}
export interface WorkflowDetail extends WorkflowSummary {
  definition: WorkflowDefinition | null;
}
export interface VersionSummary {
  id: string;
  version: number;
  taskCount: number;
  createdAt: string;
}

export interface TaskErrorInfo {
  name: string;
  message: string;
  retryable?: boolean;
  [key: string]: unknown;
}

export interface TaskAttempt {
  attempt: number;
  status: 'succeeded' | 'failed' | 'cancelled';
  error: TaskErrorInfo | null;
  workerId: string | null;
  startedAt: string;
  finishedAt: string;
}

export interface TaskRun {
  id: string;
  taskKey: string;
  taskType: TaskType;
  status: TaskStatus;
  attempt: number;
  maxAttempts: number;
  output: unknown;
  error: TaskErrorInfo | null;
  nextAttemptAt: string | null;
  queuedAt: string | null;
  startedAt: string | null;
  finishedAt: string | null;
  attempts: TaskAttempt[];
}

export interface WorkflowRun {
  id: string;
  workflowId: string;
  status: RunStatus;
  trigger: string;
  input: unknown;
  error: { message: string; failedTasks?: string[] } | null;
  resumeCount: number;
  /** The event log position this snapshot reflects: stream from here. */
  eventSeq: number;
  createdAt: string;
  startedAt: string | null;
  finishedAt: string | null;
}

export interface RunDetail {
  run: WorkflowRun;
  tasks: TaskRun[];
  definition: WorkflowDefinition;
}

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

export interface RunEvent {
  runId: string;
  seq: number;
  type: RunEventType;
  taskKey: string | null;
  data: Record<string, any>;
  at: string;
}

export const TERMINAL_RUN_EVENTS: ReadonlySet<RunEventType> = new Set(['run.succeeded', 'run.failed', 'run.cancelled']);

export const TRIGGER_WORDS: Record<string, string> = { manual: 'Manual', api: 'API', webhook: 'Webhook', schedule: 'Schedule' };

export type CredentialType = 'bearer' | 'header' | 'basic';
export interface Credential {
  id: string;
  name: string;
  type: CredentialType;
  /** "…4242", "X-API-Key …4242" or a username — enough to recognise it, never the secret. */
  hint: string;
  lastUsedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface WebhookTrigger {
  id: string;
  enabled: boolean;
  path: string;
  createdAt: string;
  updatedAt: string;
}
export interface ScheduleTrigger {
  id: string;
  enabled: boolean;
  cron: string;
  timezone: string;
  nextRunAt: string | null;
  lastFiredAt: string | null;
  lastError: string | null;
  upcoming: string[];
}
export interface Triggers {
  webhook: WebhookTrigger | null;
  schedule: ScheduleTrigger | null;
}
