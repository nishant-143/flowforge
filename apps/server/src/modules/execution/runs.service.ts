import type { WorkflowDefinition } from '@flowforge/shared';
import { and, asc, desc, eq } from 'drizzle-orm';
import type { Database } from '../../db/client.js';
import { taskAttempts, taskRuns, workflowRuns, workflows, workflowVersions, type TaskAttempt, type TaskRun, type WorkflowRun } from '../../db/schema.js';
import { conflict, notFound, unprocessable } from '../../lib/errors.js';
import { IdempotencyKeyReusedError, type CreatedRun, type Orchestrator, type RunTrigger } from './orchestrator.js';

export interface RunDetail {
  run: WorkflowRun;
  tasks: (TaskRun & { attempts: TaskAttempt[] })[];
  /** The exact graph this run executes (its pinned version) — the UI draws the run view from it. */
  definition: WorkflowDefinition;
}

export interface StartOptions {
  trigger?: RunTrigger;
  triggerId?: string | null;
  /** Already namespaced by the caller ("api:…", "webhook:…"). */
  idempotencyKey?: string | null;
  requestHash?: string | null;
  triggerData?: Record<string, unknown>;
}

/** API-facing operations on runs. Ownership checks live here; state transitions live in the Orchestrator. */
export class RunService {
  constructor(
    private readonly db: Database,
    private readonly orchestrator: Orchestrator,
  ) {}

  /**
   * Start a run of the workflow's CURRENT version. `ownerId` is the caller (manual/API) or the trigger's
   * owner (webhook/schedule) — either way the workflow must belong to them.
   */
  async start(ownerId: string, workflowId: string, input: unknown, opts: StartOptions = {}): Promise<CreatedRun> {
    const { version } = await this.loadRunnable(ownerId, workflowId);
    try {
      return await this.orchestrator.createRun({
        workflowId,
        versionId: version.id,
        definition: version.definition,
        ownerId,
        input,
        trigger: opts.trigger ?? 'manual',
        triggerId: opts.triggerId ?? null,
        idempotencyKey: opts.idempotencyKey ?? null,
        requestHash: opts.requestHash ?? null,
        triggerData: opts.triggerData,
      });
    } catch (err) {
      if (err instanceof IdempotencyKeyReusedError) {
        throw unprocessable('IDEMPOTENCY_KEY_REUSED', 'This Idempotency-Key was already used with a different request. Use a new key for a new request.', {
          runId: err.existingRunId,
        });
      }
      throw err;
    }
  }

  /** The workflow and its current version, or the reason it can't run. Also used by the scheduler. */
  async loadRunnable(ownerId: string, workflowId: string) {
    const [row] = await this.db
      .select({ workflow: workflows, version: workflowVersions })
      .from(workflows)
      .leftJoin(workflowVersions, and(eq(workflowVersions.workflowId, workflows.id), eq(workflowVersions.version, workflows.currentVersion)))
      .where(and(eq(workflows.id, workflowId), eq(workflows.ownerId, ownerId)));
    if (!row) throw notFound('Workflow not found');
    if (row.workflow.archivedAt) throw conflict('WORKFLOW_ARCHIVED', 'Archived workflows cannot be run');
    if (!row.version) throw conflict('NO_DEFINITION', 'Save a workflow definition before running it');
    return { workflow: row.workflow, version: row.version };
  }

  async get(ownerId: string, runId: string): Promise<RunDetail> {
    const [row] = await this.db
      .select({ run: workflowRuns, definition: workflowVersions.definition })
      .from(workflowRuns)
      .innerJoin(workflowVersions, eq(workflowVersions.id, workflowRuns.workflowVersionId))
      .where(and(eq(workflowRuns.id, runId), eq(workflowRuns.ownerId, ownerId)));
    if (!row) throw notFound('Run not found');
    const tasks = await this.db.select().from(taskRuns).where(eq(taskRuns.runId, runId)).orderBy(asc(taskRuns.createdAt), asc(taskRuns.taskKey));
    const attempts = await this.db
      .select({ attempt: taskAttempts })
      .from(taskAttempts)
      .innerJoin(taskRuns, eq(taskRuns.id, taskAttempts.taskRunId))
      .where(eq(taskRuns.runId, runId))
      .orderBy(asc(taskAttempts.attempt));
    const byTask = Map.groupBy(attempts.map((a) => a.attempt), (a) => a.taskRunId);
    return { run: row.run, tasks: tasks.map((t) => ({ ...t, attempts: byTask.get(t.id) ?? [] })), definition: row.definition };
  }

  async cancel(ownerId: string, runId: string): Promise<RunDetail> {
    await this.assertOwned(ownerId, runId);
    if (!(await this.orchestrator.cancelRun(runId))) throw conflict('RUN_NOT_ACTIVE', 'Only queued or running runs can be cancelled');
    return this.get(ownerId, runId);
  }

  async resume(ownerId: string, runId: string): Promise<RunDetail> {
    await this.assertOwned(ownerId, runId);
    if (!(await this.orchestrator.resumeRun(runId))) throw conflict('RUN_NOT_RESUMABLE', 'Only failed or cancelled runs can be resumed');
    return this.get(ownerId, runId);
  }

  async assertWorkflowOwned(ownerId: string, workflowId: string): Promise<void> {
    const [row] = await this.db.select({ id: workflows.id }).from(workflows).where(and(eq(workflows.id, workflowId), eq(workflows.ownerId, ownerId)));
    if (!row) throw notFound('Workflow not found');
  }

  async assertOwned(ownerId: string, runId: string): Promise<void> {
    const [row] = await this.db.select({ id: workflowRuns.id }).from(workflowRuns).where(and(eq(workflowRuns.id, runId), eq(workflowRuns.ownerId, ownerId)));
    if (!row) throw notFound('Run not found');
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
