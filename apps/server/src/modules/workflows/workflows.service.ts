import type { WorkflowDefinition } from '@flowforge/shared';
import { and, desc, eq, ilike, inArray, isNotNull, isNull, sql, type SQL } from 'drizzle-orm';
import type { PgUpdateSetSource } from 'drizzle-orm/pg-core';
import type { Database } from '../../db/client.js';
import { workflowRuns, workflows, workflowVersions, type RunStatus, type Workflow } from '../../db/schema.js';
import { badRequest, notFound, preconditionFailed } from '../../lib/errors.js';
import type { CredentialService } from '../credentials/credentials.service.js';
import type { CreateWorkflowInput, ListWorkflowsQuery, UpdateWorkflowInput } from './workflows.schemas.js';

/** A transaction handle has the same query API as the db; this lets helpers run inside either. */
type Tx = Parameters<Parameters<Database['transaction']>[0]>[0];

export interface WorkflowSummary {
  id: string;
  name: string;
  description: string;
  revision: number;
  currentVersion: number;
  archived: boolean;
  createdAt: Date;
  updatedAt: Date;
}

/** List rows also carry the latest run, so the list can show each workflow's current state at a glance. */
export interface WorkflowListItem extends WorkflowSummary {
  lastRun: { id: string; status: RunStatus; createdAt: Date } | null;
}

export interface WorkflowDetail extends WorkflowSummary {
  definition: WorkflowDefinition | null;
}

export interface VersionSummary {
  id: string;
  version: number;
  taskCount: number;
  createdBy: string | null;
  createdAt: Date;
}

const toSummary = (w: Workflow): WorkflowSummary => ({
  id: w.id,
  name: w.name,
  description: w.description,
  revision: w.revision,
  currentVersion: w.currentVersion,
  archived: w.archivedAt !== null,
  createdAt: w.createdAt,
  updatedAt: w.updatedAt,
});

/**
 * AUTHORIZATION RULE: every query in this service filters by owner_id. A workflow owned by someone
 * else is indistinguishable from one that doesn't exist (404). Returning 403 would confirm to an
 * attacker that the ID is valid — information leak. Forgetting this filter in ONE query is an IDOR
 * (Insecure Direct Object Reference) vulnerability, which is why tests probe every endpoint with a
 * second user.
 */
export class WorkflowService {
  constructor(
    private readonly db: Database,
    private readonly credentials: CredentialService,
  ) {}

  async create(ownerId: string, input: CreateWorkflowInput): Promise<WorkflowDetail> {
    // Two inserts that must succeed or fail together → one transaction.
    return this.db.transaction(async (tx) => {
      const [workflow] = await tx
        .insert(workflows)
        .values({ ownerId, name: input.name, description: input.description, currentVersion: input.definition ? 1 : 0 })
        .returning();
      if (input.definition) {
        // Same check as saveDefinition: a definition can reference only the creator's own credentials.
        await this.credentials.assertUsable(tx, ownerId, input.definition);
        await tx.insert(workflowVersions).values({ workflowId: workflow!.id, version: 1, definition: input.definition, createdBy: ownerId });
      }
      return { ...toSummary(workflow!), definition: input.definition ?? null };
    });
  }

  /**
   * KEYSET PAGINATION. OFFSET 10000 makes Postgres read and discard 10,000 rows, and if a row is
   * inserted while the user pages, OFFSET shifts everything (duplicates/skips). Instead the cursor
   * encodes the last row's sort key, and the next page is "rows strictly after it":
   *   WHERE (updated_at, id) < ($cursorUpdatedAt, $cursorId) ORDER BY updated_at DESC, id DESC
   * `id` breaks ties between rows with identical timestamps; without it, ties could be skipped.
   * Cost is O(page size) via the (owner_id, updated_at, id) index, however deep you page.
   */
  async list(ownerId: string, query: ListWorkflowsQuery): Promise<{ items: WorkflowListItem[]; nextCursor: string | null }> {
    const conditions: SQL[] = [
      eq(workflows.ownerId, ownerId),
      query.archived ? isNotNull(workflows.archivedAt) : isNull(workflows.archivedAt),
    ];
    if (query.search) conditions.push(ilike(workflows.name, `%${escapeLike(query.search)}%`));
    if (query.cursor) {
      const [updatedAt, id] = decodeCursor(query.cursor);
      conditions.push(sql`(${workflows.updatedAt}, ${workflows.id}) < (${updatedAt}::timestamptz, ${id}::uuid)`);
    }

    // Fetch one extra row: if it exists, there is a next page (no COUNT(*) needed).
    const rows = await this.db
      .select()
      .from(workflows)
      .where(and(...conditions))
      .orderBy(desc(workflows.updatedAt), desc(workflows.id))
      .limit(query.limit + 1);

    const page = rows.slice(0, query.limit);
    const last = page.at(-1);

    // Latest run per workflow in ONE query for the whole page (not one per row: the N+1 problem).
    // DISTINCT ON keeps the first row per workflow_id in ORDER BY order, i.e. the newest run; the
    // (workflow_id, created_at desc) index makes each lookup an index probe.
    const lastRuns = page.length
      ? await this.db
          .selectDistinctOn([workflowRuns.workflowId], {
            workflowId: workflowRuns.workflowId,
            id: workflowRuns.id,
            status: workflowRuns.status,
            createdAt: workflowRuns.createdAt,
          })
          .from(workflowRuns)
          .where(inArray(workflowRuns.workflowId, page.map((w) => w.id)))
          .orderBy(workflowRuns.workflowId, desc(workflowRuns.createdAt))
      : [];
    const lastRunBy = new Map(lastRuns.map(({ workflowId, ...run }) => [workflowId, run]));

    return {
      items: page.map((w) => ({ ...toSummary(w), lastRun: lastRunBy.get(w.id) ?? null })),
      nextCursor: rows.length > query.limit && last ? encodeCursor(last.updatedAt, last.id) : null,
    };
  }

  async get(ownerId: string, id: string): Promise<WorkflowDetail> {
    const [row] = await this.db
      .select({ workflow: workflows, definition: workflowVersions.definition })
      .from(workflows)
      .leftJoin(
        workflowVersions,
        and(eq(workflowVersions.workflowId, workflows.id), eq(workflowVersions.version, workflows.currentVersion)),
      )
      .where(and(eq(workflows.id, id), eq(workflows.ownerId, ownerId)));
    if (!row) throw notFound('Workflow not found');
    return { ...toSummary(row.workflow), definition: row.definition ?? null };
  }

  async update(ownerId: string, id: string, expectedRevision: number, patch: UpdateWorkflowInput): Promise<WorkflowDetail> {
    await this.db.transaction(async (tx) => {
      await this.bumpRevision(tx, ownerId, id, expectedRevision, {
        ...(patch.name !== undefined && { name: patch.name }),
        ...(patch.description !== undefined && { description: patch.description }),
        ...(patch.archived !== undefined && { archivedAt: patch.archived ? new Date() : null }),
      });
    });
    return this.get(ownerId, id);
  }

  /** Saving a definition never overwrites: it appends version N+1. */
  async saveDefinition(ownerId: string, id: string, expectedRevision: number, definition: WorkflowDefinition): Promise<WorkflowDetail> {
    const saved = await this.db.transaction(async (tx) => {
      const workflow = await this.bumpRevision(tx, ownerId, id, expectedRevision, {
        currentVersion: sql`${workflows.currentVersion} + 1`,
      });
      // Every referenced credential must exist and be ours; FOR SHARE also stops it being deleted mid-save.
      await this.credentials.assertUsable(tx, ownerId, definition);
      // We hold the row lock on `workflows` (taken by the UPDATE inside bumpRevision) until COMMIT,
      // so no other transaction can be computing the same version number concurrently.
      await tx.insert(workflowVersions).values({ workflowId: id, version: workflow.currentVersion, definition, createdBy: ownerId });
      return workflow;
    });
    return { ...toSummary(saved), definition };
  }

  async listVersions(ownerId: string, id: string): Promise<VersionSummary[]> {
    await this.assertOwned(ownerId, id);
    return this.db
      .select({
        id: workflowVersions.id,
        version: workflowVersions.version,
        taskCount: sql<number>`jsonb_array_length(${workflowVersions.definition}->'tasks')`.mapWith(Number),
        createdBy: workflowVersions.createdBy,
        createdAt: workflowVersions.createdAt,
      })
      .from(workflowVersions)
      .where(eq(workflowVersions.workflowId, id))
      .orderBy(desc(workflowVersions.version));
  }

  async getVersion(ownerId: string, id: string, version: number) {
    await this.assertOwned(ownerId, id);
    const row = await this.db.query.workflowVersions.findFirst({
      where: and(eq(workflowVersions.workflowId, id), eq(workflowVersions.version, version)),
    });
    if (!row) throw notFound('Version not found');
    return { id: row.id, version: row.version, definition: row.definition, createdBy: row.createdBy, createdAt: row.createdAt };
  }

  /** Like `git revert`, not `git reset`: restoring v2 creates a NEW version with v2's content. History is append-only. */
  async restoreVersion(ownerId: string, id: string, version: number, expectedRevision: number): Promise<WorkflowDetail> {
    const old = await this.getVersion(ownerId, id, version);
    return this.saveDefinition(ownerId, id, expectedRevision, old.definition);
  }

  async duplicate(ownerId: string, id: string): Promise<WorkflowDetail> {
    const source = await this.get(ownerId, id);
    return this.create(ownerId, {
      name: `${source.name} (copy)`.slice(0, 120),
      description: source.description,
      ...(source.definition && { definition: source.definition }),
    });
  }

  /**
   * OPTIMISTIC CONCURRENCY via compare-and-set — the same pattern as refresh-token rotation:
   *   UPDATE workflows SET revision = revision + 1, …
   *   WHERE id = $id AND owner_id = $owner AND revision = $expected
   *   RETURNING *
   * "Optimistic" = we don't lock while the user edits (that could be minutes); we only verify at
   * save time that nobody else saved in between. If 0 rows matched, find out why: gone (404) or
   * stale (412). The UPDATE also row-locks the workflow until the transaction commits, which
   * serialises concurrent saves.
   */
  private async bumpRevision(
    tx: Tx,
    ownerId: string,
    id: string,
    expectedRevision: number,
    changes: PgUpdateSetSource<typeof workflows>,
  ): Promise<Workflow> {
    const [updated] = await tx
      .update(workflows)
      .set({ ...changes, revision: sql`${workflows.revision} + 1`, updatedAt: sql`now()` })
      .where(and(eq(workflows.id, id), eq(workflows.ownerId, ownerId), eq(workflows.revision, expectedRevision)))
      .returning();
    if (updated) return updated;

    const current = await tx.query.workflows.findFirst({
      columns: { revision: true },
      where: and(eq(workflows.id, id), eq(workflows.ownerId, ownerId)),
    });
    if (!current) throw notFound('Workflow not found');
    throw preconditionFailed(current.revision);
  }

  private async assertOwned(ownerId: string, id: string): Promise<void> {
    const found = await this.db.query.workflows.findFirst({
      columns: { id: true },
      where: and(eq(workflows.id, id), eq(workflows.ownerId, ownerId)),
    });
    if (!found) throw notFound('Workflow not found');
  }
}

/** In LIKE patterns % and _ are wildcards; a user searching "100%" must match a literal %. */
const escapeLike = (s: string) => s.replace(/[\\%_]/g, (c) => `\\${c}`);

// Cursors are opaque to clients (base64url) so we can change their format without breaking anyone.
const encodeCursor = (updatedAt: Date, id: string) => Buffer.from(JSON.stringify([updatedAt.toISOString(), id])).toString('base64url');

function decodeCursor(cursor: string): [string, string] {
  try {
    const value: unknown = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'));
    if (
      Array.isArray(value) &&
      value.length === 2 &&
      typeof value[0] === 'string' &&
      !Number.isNaN(Date.parse(value[0])) &&
      typeof value[1] === 'string' &&
      /^[0-9a-f-]{36}$/i.test(value[1])
    ) {
      return [value[0], value[1]];
    }
  } catch {
    /* fall through */
  }
  throw badRequest('Invalid cursor');
}
