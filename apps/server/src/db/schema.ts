import { sql } from 'drizzle-orm';
import { bigserial, boolean, index, integer, jsonb, pgEnum, pgTable, text, timestamp, uniqueIndex, uuid, type AnyPgColumn } from 'drizzle-orm/pg-core';
import type { WorkflowDefinition } from '@flowforge/shared';

/**
 * Drizzle schema = TypeScript description of the tables. `drizzle-kit generate` diffs this file
 * against the previous snapshot and writes a plain SQL migration into ./drizzle — commit those files;
 * they are the real history of the database.
 */

export const users = pgTable(
  'users',
  {
    id: uuid('id').primaryKey().default(sql`gen_random_uuid()`),
    // Stored already normalised (trimmed + lower-cased) by the service layer.
    email: text('email').notNull(),
    passwordHash: text('password_hash').notNull(),
    name: text('name').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  // The UNIQUE constraint is the real guard against duplicate accounts — not the application's
  // "SELECT then INSERT" (two concurrent registrations can both pass the SELECT).
  (t) => [uniqueIndex('users_email_unique').on(t.email)],
);

/**
 * Refresh tokens are opaque random strings; only their SHA-256 hash is stored, so a database leak
 * doesn't hand out valid sessions (same reason we hash passwords).
 *
 * family_id groups every token produced by rotating one login session:
 *   login → T1 → (refresh) T2 → (refresh) T3 …   all share family_id
 * If an already-rotated token (e.g. T1) is presented again, someone has a stolen copy → revoke
 * the entire family. That's "refresh token reuse detection".
 */
export const refreshTokens = pgTable(
  'refresh_tokens',
  {
    id: uuid('id').primaryKey().default(sql`gen_random_uuid()`),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    familyId: uuid('family_id').notNull(),
    tokenHash: text('token_hash').notNull(),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    revokedAt: timestamp('revoked_at', { withTimezone: true }),
    replacedById: uuid('replaced_by_id'),
    userAgent: text('user_agent'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex('refresh_tokens_token_hash_unique').on(t.tokenHash),
    index('refresh_tokens_family_idx').on(t.familyId),
    index('refresh_tokens_user_idx').on(t.userId),
    index('refresh_tokens_expires_idx').on(t.expiresAt),
  ],
);

export type User = typeof users.$inferSelect;
export type RefreshToken = typeof refreshTokens.$inferSelect;

/**
 * A workflow is the mutable "folder": name, description, archived flag.
 * Its graph lives in workflow_versions, which are IMMUTABLE — every definition save appends a new
 * version. Runs (phase 3) will point at a version id, so editing a workflow can never change a run
 * that is executing or about to be resumed.
 *
 * Two counters, two purposes:
 *   revision        bumps on ANY change (rename, archive, new definition). It is the optimistic-
 *                   concurrency token, sent to clients as the HTTP ETag.
 *   currentVersion  the latest definition version number (0 = no definition saved yet).
 */
export const workflows = pgTable(
  'workflows',
  {
    id: uuid('id').primaryKey().default(sql`gen_random_uuid()`),
    ownerId: uuid('owner_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    name: text('name').notNull(),
    description: text('description').notNull().default(''),
    revision: integer('revision').notNull().default(1),
    currentVersion: integer('current_version').notNull().default(0),
    archivedAt: timestamp('archived_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    // precision 3 (milliseconds): this column is part of the pagination cursor, and JS Dates only
    // hold milliseconds. With Postgres' default microseconds, a cursor round-tripped through JS would
    // be slightly *earlier* than the real value and rows would be skipped/duplicated across pages.
    updatedAt: timestamp('updated_at', { withTimezone: true, precision: 3 }).notNull().defaultNow(),
  },
  (t) => [
    // Matches the list query exactly: WHERE owner_id = ? ORDER BY updated_at DESC, id DESC
    index('workflows_owner_updated_idx').on(t.ownerId, t.updatedAt.desc(), t.id.desc()),
  ],
);

export const workflowVersions = pgTable(
  'workflow_versions',
  {
    id: uuid('id').primaryKey().default(sql`gen_random_uuid()`),
    workflowId: uuid('workflow_id')
      .notNull()
      .references(() => workflows.id, { onDelete: 'cascade' }),
    version: integer('version').notNull(),
    definition: jsonb('definition').$type<WorkflowDefinition>().notNull(),
    createdBy: uuid('created_by').references(() => users.id, { onDelete: 'set null' }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  // Backstop invariant: even if application logic is wrong, two versions can't share a number.
  (t) => [uniqueIndex('workflow_versions_workflow_version_unique').on(t.workflowId, t.version)],
);

export type Workflow = typeof workflows.$inferSelect;
export type WorkflowVersion = typeof workflowVersions.$inferSelect;

/**
 * Postgres enums: the DB itself rejects an invalid status like 'sucess', even from a buggy query.
 * The state machines (docs/ARCHITECTURE.md §4):
 *   run:  queued → running → succeeded | failed | cancelled
 *   task: pending → queued → running → succeeded | failed;  pending → skipped
 */
export const runStatus = pgEnum('run_status', ['queued', 'running', 'succeeded', 'failed', 'cancelled']);
export const taskStatus = pgEnum('task_status', ['pending', 'queued', 'running', 'succeeded', 'failed', 'skipped', 'cancelled']);

export const TERMINAL_TASK_STATUSES = ['succeeded', 'failed', 'skipped', 'cancelled'] as const;

export const workflowRuns = pgTable(
  'workflow_runs',
  {
    id: uuid('id').primaryKey().default(sql`gen_random_uuid()`),
    workflowId: uuid('workflow_id')
      .notNull()
      .references(() => workflows.id, { onDelete: 'cascade' }),
    // A run is pinned to an immutable version — this is what makes later edits (and resume) safe.
    workflowVersionId: uuid('workflow_version_id')
      .notNull()
      .references(() => workflowVersions.id, { onDelete: 'cascade' }),
    // Denormalised from workflows.owner_id so authorization checks on runs need no join.
    ownerId: uuid('owner_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    status: runStatus('status').notNull().default('queued'),
    /** 'manual' | 'api' | 'webhook' | 'schedule' — who or what started the run. */
    trigger: text('trigger').notNull().default('manual'),
    /** The webhook or schedule that started it, if any. Kept (as NULL) when the trigger is deleted. */
    triggerId: uuid('trigger_id').references((): AnyPgColumn => workflowTriggers.id, { onDelete: 'set null' }),
    /**
     * Makes "start a run" safe to retry. Namespaced by source ("api:…", "webhook:…", "schedule:…") and
     * unique per workflow, so a retried request finds the run its first attempt created instead of
     * creating a second one. NULL = no key; Postgres treats NULLs as distinct, so they never collide.
     */
    idempotencyKey: text('idempotency_key'),
    /** SHA-256 of the request that used the key: the same key with a DIFFERENT request is a client bug (422). */
    requestHash: text('request_hash'),
    input: jsonb('input').notNull().default({}),
    error: jsonb('error'),
    resumeCount: integer('resume_count').notNull().default(0),
    /**
     * Last event sequence number issued for this run. Incremented by the same UPDATE that locks the
     * run row, so events of one run get CONTIGUOUS numbers (1, 2, 3, …) in COMMIT order.
     */
    eventSeq: integer('event_seq').notNull().default(0),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    startedAt: timestamp('started_at', { withTimezone: true }),
    finishedAt: timestamp('finished_at', { withTimezone: true }),
  },
  (t) => [
    index('workflow_runs_workflow_created_idx').on(t.workflowId, t.createdAt.desc()),
    // The arbiter for ON CONFLICT (workflow_id, idempotency_key) DO NOTHING — also wins concurrent races.
    uniqueIndex('workflow_runs_idempotency_unique').on(t.workflowId, t.idempotencyKey),
    // Retention: "finished before the cutoff, oldest first". Partial: active runs (NULL) aren't in it.
    index('workflow_runs_finished_idx').on(t.finishedAt).where(sql`${t.finishedAt} IS NOT NULL`),
  ],
);

/**
 * One row per task per run. This table — not Redis — is the source of truth for execution state.
 * A BullMQ job only says "go execute task_run X"; the worker re-reads everything from here.
 */
export const taskRuns = pgTable(
  'task_runs',
  {
    id: uuid('id').primaryKey().default(sql`gen_random_uuid()`),
    runId: uuid('run_id')
      .notNull()
      .references(() => workflowRuns.id, { onDelete: 'cascade' }),
    taskKey: text('task_key').notNull(),
    taskType: text('task_type').notNull(),
    status: taskStatus('status').notNull().default('pending'),
    attempt: integer('attempt').notNull().default(0),
    maxAttempts: integer('max_attempts').notNull().default(1),
    output: jsonb('output'),
    error: jsonb('error'),
    workerId: text('worker_id'),
    /** Refreshed every few seconds by the worker executing the task. Stale → the worker is presumed dead. */
    heartbeatAt: timestamp('heartbeat_at', { withTimezone: true }),
    /** When a scheduled retry becomes due (null when not waiting for a retry). */
    nextAttemptAt: timestamp('next_attempt_at', { withTimezone: true }),
    queuedAt: timestamp('queued_at', { withTimezone: true }),
    startedAt: timestamp('started_at', { withTimezone: true }),
    finishedAt: timestamp('finished_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex('task_runs_run_task_unique').on(t.runId, t.taskKey),
    // Reconciler sweeps: "running with a stale heartbeat" and "queued for too long".
    index('task_runs_status_queued_idx').on(t.status, t.queuedAt),
    index('task_runs_status_heartbeat_idx').on(t.status, t.heartbeatAt),
  ],
);

export type WorkflowRun = typeof workflowRuns.$inferSelect;
export type TaskRun = typeof taskRuns.$inferSelect;
export type RunStatus = (typeof runStatus.enumValues)[number];
export type TaskStatus = (typeof taskStatus.enumValues)[number];

export const attemptStatus = pgEnum('attempt_status', ['succeeded', 'failed', 'cancelled']);

/**
 * Append-only history: one row per FINISHED attempt of a task. task_runs holds only the latest state;
 * this table answers "what happened on attempt 1, 2, 3?" — which worker, how long, which error.
 */
export const taskAttempts = pgTable(
  'task_attempts',
  {
    id: uuid('id').primaryKey().default(sql`gen_random_uuid()`),
    taskRunId: uuid('task_run_id')
      .notNull()
      .references(() => taskRuns.id, { onDelete: 'cascade' }),
    attempt: integer('attempt').notNull(),
    status: attemptStatus('status').notNull(),
    error: jsonb('error'),
    workerId: text('worker_id'),
    startedAt: timestamp('started_at', { withTimezone: true }).notNull(),
    finishedAt: timestamp('finished_at', { withTimezone: true }).notNull(),
  },
  // One record per attempt, even if two code paths race to record it.
  (t) => [uniqueIndex('task_attempts_task_attempt_unique').on(t.taskRunId, t.attempt)],
);

export type TaskAttempt = typeof taskAttempts.$inferSelect;

/**
 * Append-only event log of everything that happened in a run — the source for live updates (SSE),
 * reconnect replay, and the run timeline in the UI. Written in the SAME transaction as the state change
 * it describes, so "state changed" and "event recorded" can never disagree.
 */
export const runEvents = pgTable(
  'run_events',
  {
    id: bigserial('id', { mode: 'number' }).primaryKey(),
    runId: uuid('run_id')
      .notNull()
      .references(() => workflowRuns.id, { onDelete: 'cascade' }),
    /** Per-run, contiguous, commit-ordered. This (not `id`) is the SSE event id / reconnect cursor. */
    seq: integer('seq').notNull(),
    type: text('type').notNull(),
    taskKey: text('task_key'),
    data: jsonb('data').notNull().default({}),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  // Doubles as the index for the replay query: WHERE run_id = ? AND seq > ? ORDER BY seq
  (t) => [uniqueIndex('run_events_run_seq_unique').on(t.runId, t.seq)],
);

export type RunEventRow = typeof runEvents.$inferSelect;

/**
 * Secrets that tasks use to call other APIs. The secret part is sealed with AES-256-GCM (see
 * lib/secret-box.ts); the API returns only metadata. `hint` (last 4 characters, or the username) lets
 * people tell credentials apart without revealing them — the same idea as "card ending in 4242".
 */
export const credentials = pgTable(
  'credentials',
  {
    // Generated by the APP, not the database: the id is part of the AAD, so it must be known before encrypting.
    id: uuid('id').primaryKey(),
    ownerId: uuid('owner_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    name: text('name').notNull(),
    type: text('type').$type<'bearer' | 'header' | 'basic'>().notNull(),
    hint: text('hint').notNull(),
    secretSealed: text('secret_sealed').notNull(),
    lastUsedAt: timestamp('last_used_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [uniqueIndex('credentials_owner_name_unique').on(t.ownerId, t.name)],
);

export type Credential = typeof credentials.$inferSelect;

/**
 * Ways a workflow starts without someone pressing Run. At most one webhook and one schedule per workflow.
 *
 *   webhook   POST /api/hooks/<id>, signed with an HMAC secret (sealed here, shown to the user once)
 *   schedule  cron + IANA time zone; `next_run_at` is the scheduler's work queue
 */
export const workflowTriggers = pgTable(
  'workflow_triggers',
  {
    id: uuid('id').primaryKey(),
    workflowId: uuid('workflow_id')
      .notNull()
      .references(() => workflows.id, { onDelete: 'cascade' }),
    ownerId: uuid('owner_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    type: text('type').$type<'webhook' | 'schedule'>().notNull(),
    enabled: boolean('enabled').notNull().default(true),
    secretSealed: text('secret_sealed'),
    cron: text('cron'),
    timezone: text('timezone'),
    nextRunAt: timestamp('next_run_at', { withTimezone: true }),
    lastFiredAt: timestamp('last_fired_at', { withTimezone: true }),
    /** Why the last scheduled fire did not start a run (e.g. the workflow was archived). Shown in the UI. */
    lastError: text('last_error'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex('workflow_triggers_workflow_type_unique').on(t.workflowId, t.type),
    // The scheduler's poll: WHERE enabled AND type = 'schedule' AND next_run_at <= $now ORDER BY next_run_at.
    // Partial, so the index holds only active schedules no matter how many webhooks exist.
    index('workflow_triggers_due_idx').on(t.nextRunAt).where(sql`${t.enabled} AND ${t.type} = 'schedule'`),
  ],
);

export type WorkflowTrigger = typeof workflowTriggers.$inferSelect;
