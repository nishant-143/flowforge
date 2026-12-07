import { drizzle, type NodePgDatabase } from 'drizzle-orm/node-postgres';
import pg from 'pg';
import * as schema from './schema.js';

export type Database = NodePgDatabase<typeof schema>;

/**
 * A Pool keeps N open TCP connections to Postgres and lends them out per query. Opening a
 * connection costs a TLS/auth handshake and a forked backend process on the server, so we reuse them.
 * `max` bounds load on Postgres: 10 API instances × max 10 = 100 connections (Postgres default limit).
 */
export function createDb(databaseUrl: string, max = 10): { db: Database; pool: pg.Pool } {
  const pool = new pg.Pool({ connectionString: databaseUrl, max });
  return { db: drizzle(pool, { schema }), pool };
}
