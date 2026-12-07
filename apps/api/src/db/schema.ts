import { sql } from 'drizzle-orm';
import { index, integer, jsonb, pgTable, text, timestamp, uniqueIndex, uuid } from 'drizzle-orm/pg-core';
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
