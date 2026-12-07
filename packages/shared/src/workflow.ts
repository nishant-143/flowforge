import { z } from 'zod';
import { analyzeDag, getAncestors, type DagError } from './dag.js';
import { extractTaskReferences } from './template.js';

/**
 * Schema-first design: this file is THE definition of what a workflow is. The API validates request
 * bodies with it, the worker trusts data that passed it, and the editor validates as the user draws.
 * `z.infer` derives TypeScript types from the schema, so types and runtime checks cannot drift apart.
 */

export const MAX_TASKS_PER_WORKFLOW = 100;

/** Task keys are referenced in templates (`{{ tasks.fetchUser.output }}`), so keep them identifier-like. */
export const TaskKeySchema = z
  .string()
  .regex(/^[a-zA-Z][a-zA-Z0-9_]{0,63}$/, 'Must start with a letter; letters, digits and _ only (max 64)');

export const RetryPolicySchema = z.object({
  /** Total attempts including the first one. 1 = no retries. */
  maxAttempts: z.number().int().min(1).max(10),
  backoff: z.enum(['fixed', 'exponential']),
  initialDelayMs: z.number().int().min(0).max(60 * 60 * 1000),
});
export type RetryPolicy = z.infer<typeof RetryPolicySchema>;

export const DEFAULT_RETRY_POLICY: RetryPolicy = { maxAttempts: 1, backoff: 'exponential', initialDelayMs: 1000 };
export const DEFAULT_TASK_TIMEOUT_MS = 30_000;

const HttpMethodSchema = z.enum(['GET', 'POST', 'PUT', 'PATCH', 'DELETE']);

// Config strings may contain {{ templates }}, which is why `url` is a plain string here; the worker
// validates the *rendered* URL (and blocks private network addresses) at execution time.
export const HttpTaskConfigSchema = z.object({
  method: HttpMethodSchema,
  url: z.string().min(1).max(2048),
  headers: z.record(z.string(), z.string()).default({}),
  body: z.unknown().optional(),
  credentialId: z.uuid().optional(),
});

export const TransformTaskConfigSchema = z.object({
  /** JSONata expression evaluated against { input, tasks } */
  expression: z.string().min(1).max(10_000),
});

export const LogTaskConfigSchema = z.object({
  level: z.enum(['debug', 'info', 'warn', 'error']).default('info'),
  message: z.string().min(1).max(5_000),
});

const taskBase = {
  key: TaskKeySchema,
  name: z.string().min(1).max(120),
  dependsOn: z.array(TaskKeySchema).max(MAX_TASKS_PER_WORKFLOW).default([]),
  retry: RetryPolicySchema.default(DEFAULT_RETRY_POLICY),
  timeoutMs: z.number().int().min(100).max(15 * 60 * 1000).default(DEFAULT_TASK_TIMEOUT_MS),
  /** Canvas position — purely visual, ignored by the engine. */
  position: z.object({ x: z.number(), y: z.number() }).optional(),
};

/**
 * A discriminated union: the `type` field tells Zod (and TypeScript) which config shape applies.
 * In code, `if (task.type === 'http') task.config.url` type-checks with no casts.
 */
export const TaskDefinitionSchema = z.discriminatedUnion('type', [
  z.object({ ...taskBase, type: z.literal('http'), config: HttpTaskConfigSchema }),
  z.object({ ...taskBase, type: z.literal('transform'), config: TransformTaskConfigSchema }),
  z.object({ ...taskBase, type: z.literal('log'), config: LogTaskConfigSchema }),
]);
export type TaskDefinition = z.infer<typeof TaskDefinitionSchema>;
export type TaskType = TaskDefinition['type'];

export const WorkflowDefinitionSchema = z
  .object({
    tasks: z.array(TaskDefinitionSchema).min(1).max(MAX_TASKS_PER_WORKFLOW),
  })
  .superRefine((def, ctx) => {
    // Structural graph validation on top of per-field validation.
    const result = analyzeDag(def.tasks.map((t) => ({ id: t.key, dependsOn: t.dependsOn })));
    if (result.ok) {
      validateTaskReferences(def.tasks, result.value.dependencies, ctx);
      return;
    }
    for (const error of result.errors) {
      // Point every error at a concrete task so the editor can highlight it (for a cycle: its first member).
      const taskKey = 'taskId' in error ? error.taskId : error.code === 'CYCLE' ? error.cycle[0] : undefined;
      const taskIndex = taskKey === undefined ? -1 : def.tasks.findIndex((t) => t.key === taskKey);
      ctx.addIssue({
        code: 'custom',
        message: describeDagError(error),
        path: taskIndex >= 0 ? ['tasks', taskIndex] : ['tasks'],
        params: error,
      });
    }
  });
export type WorkflowDefinition = z.infer<typeof WorkflowDefinitionSchema>;
/** Shape *before* defaults are applied — what a client may send. */
export type WorkflowDefinitionInput = z.input<typeof WorkflowDefinitionSchema>;

/** Structured form of a template-reference problem (in the Zod issue's `params`). */
export interface TaskReferenceIssue {
  code: 'UNKNOWN_REFERENCE' | 'SELF_REFERENCE' | 'NOT_UPSTREAM';
  ref: string;
}

export function describeDagError(error: DagError): string {
  switch (error.code) {
    case 'EMPTY_GRAPH':
      return 'Workflow must contain at least one task';
    case 'DUPLICATE_ID':
      return `Duplicate task key "${error.taskId}"`;
    case 'SELF_DEPENDENCY':
      return `Task "${error.taskId}" cannot depend on itself`;
    case 'DUPLICATE_DEPENDENCY':
      return `Task "${error.taskId}" lists dependency "${error.dependsOn}" more than once`;
    case 'UNKNOWN_DEPENDENCY':
      return `Task "${error.taskId}" depends on unknown task "${error.dependsOn}"`;
    case 'CYCLE':
      return `Dependency cycle: ${error.cycle.join(' → ')}`;
  }
}

/**
 * A task may only read outputs of its ANCESTORS. Referencing a task that runs in parallel would be a
 * race: sometimes its output exists when we render the template, sometimes not — a bug that would
 * only show up intermittently in production. We reject it at save time instead.
 */
function validateTaskReferences(
  tasks: { key: string; config: unknown }[],
  dependencies: Map<string, string[]>,
  ctx: z.RefinementCtx,
): void {
  const keys = new Set(tasks.map((t) => t.key));
  tasks.forEach((task, index) => {
    const ancestors = new Set(getAncestors(task.key, dependencies));
    for (const ref of extractTaskReferences(task.config)) {
      let message: string | undefined;
      let code: TaskReferenceIssue['code'] | undefined;
      if (!keys.has(ref)) {
        code = 'UNKNOWN_REFERENCE';
        message = `Task "${task.key}" references unknown task "${ref}"`;
      } else if (ref === task.key) {
        code = 'SELF_REFERENCE';
        message = `Task "${task.key}" cannot reference its own output`;
      } else if (!ancestors.has(ref)) {
        code = 'NOT_UPSTREAM';
        message = `Task "${task.key}" references "${ref}", which is not upstream of it. Add "${ref}" (or a task after it) to dependsOn.`;
      }
      // `params` carries the same facts as data, so a UI can word the problem its own way.
      if (message && code) ctx.addIssue({ code: 'custom', message, path: ['tasks', index, 'config'], params: { code, ref } satisfies TaskReferenceIssue });
    }
  });
}
