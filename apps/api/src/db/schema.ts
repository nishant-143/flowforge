import { sql } from 'drizzle-orm';
import { index, pgTable, text, timestamp, uniqueIndex, uuid } from 'drizzle-orm/pg-core';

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
