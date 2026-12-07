import type { TaskDefinition } from '@flowforge/shared';
import jsonata from 'jsonata';
import { TaskError, type Executor } from './types.js';

type TransformTask = Extract<TaskDefinition, { type: 'transform' }>;

/**
 * JSONata: a declarative query/transform language for JSON. It can only compute over the data we
 * hand it — there is no `require`, no filesystem, no network — so users can't run arbitrary code on
 * our workers (which `eval` / `new Function` / even Node's `vm` module would allow).
 *   expression: '{ "name": tasks.fetch.output.body.name, "total": $sum(input.items.price) }'
 */
export const transformExecutor: Executor<TransformTask> = async (task, ctx) => {
  let expression: ReturnType<typeof jsonata>;
  try {
    expression = jsonata(task.config.expression);
  } catch (err) {
    throw new TaskError(`Invalid JSONata expression: ${(err as Error).message}`, { position: (err as { position?: number }).position });
  }
  try {
    const result = await expression.evaluate({ input: ctx.template.input, tasks: ctx.template.tasks });
    return result === undefined ? null : result; // "no match" in JSONata → null output
  } catch (err) {
    throw new TaskError(`Transform failed: ${(err as Error).message}`);
  }
};
