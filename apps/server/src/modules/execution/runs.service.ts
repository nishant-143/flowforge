import type { WorkflowDefinition } from '@flowforge/shared';
import { and, asc, desc, eq } from 'drizzle-orm';
import type { Database } from '../../db/client.js';
import { taskRuns, workflowRuns, workflows, workflowVersions, type TaskRun, type WorkflowRun } from '../../db/schema.js';
import { conflict, notFound } from '../../lib/errors.js';
import type { Orchestrator } from './orchestrator.js';

export interface RunDetail {
  run: WorkflowRun;
  tasks: TaskRun[];
  /** The exact graph this run executes (its pinned version) — the UI draws the run view from it. */
  definition: WorkflowDefinition;
}

/** API-facing operations on runs. Ownership checks live here; state transitions live in the Orchestrator. */
export class RunService {
  constructor(
    private readonly db: Database,
    private readonly orchestrator: Orchestrator,
  ) {}

  async start(ownerId: string, workflowId: string, input: unknown, trigger = 'manual'): Promise<WorkflowRun> {
    const [row] = await this.db
      .select({ workflow: workflows, version: workflowVersions })
      .from(workflows)
      .leftJoin(workflowVersions, and(eq(workflowVersions.workflowId, workflows.id), eq(workflowVersions.version, workflows.currentVersion)))
      .where(and(eq(workflows.id, workflowId), eq(workflows.ownerId, ownerId)));
    if (!row) throw notFound('Workflow not found');
    if (row.workflow.archivedAt) throw conflict('WORKFLOW_ARCHIVED', 'Archived workflows cannot be run');
    if (!row.version) throw conflict('NO_DEFINITION', 'Save a workflow definition before running it');

    return this.orchestrator.createRun({
      workflowId,
      versionId: row.version.id,
      definition: row.version.definition,
      ownerId,
      input,
      trigger,
    });
  }

  async get(ownerId: string, runId: string): Promise<RunDetail> {
    const [row] = await this.db
      .select({ run: workflowRuns, definition: workflowVersions.definition })
      .from(workflowRuns)
      .innerJoin(workflowVersions, eq(workflowVersions.id, workflowRuns.workflowVersionId))
      .where(and(eq(workflowRuns.id, runId), eq(workflowRuns.ownerId, ownerId)));
    if (!row) throw notFound('Run not found');
    const tasks = await this.db.select().from(taskRuns).where(eq(taskRuns.runId, runId)).orderBy(asc(taskRuns.createdAt), asc(taskRuns.taskKey));
    return { run: row.run, tasks, definition: row.definition };
  }

  async listForWorkflow(ownerId: string, workflowId: string, limit = 50): Promise<WorkflowRun[]> {
    return this.db
      .select()
      .from(workflowRuns)
      .where(and(eq(workflowRuns.workflowId, workflowId), eq(workflowRuns.ownerId, ownerId)))
      .orderBy(desc(workflowRuns.createdAt))
      .limit(limit);
  }
}
