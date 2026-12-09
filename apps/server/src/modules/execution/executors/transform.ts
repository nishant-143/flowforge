import type { TaskDefinition } from '@flowforge/shared';
import { ExpressionError } from '../../../lib/sandbox/expression-sandbox.js';
import { TaskError, type Executor } from './types.js';

type TransformTask = Extract<TaskDefinition, { type: 'transform' }>;

/**
 * JSONata: a declarative query/transform language for JSON. It can only compute over the data we
 * hand it — there is no `require`, no filesystem, no network — so users can't run arbitrary code on
 * our workers (which `eval` / `new Function` / even Node's `vm` module would allow).
 *   expression: '{ "name": tasks.fetch.output.body.name, "total": $sum(input.items.price) }'
 *
 * What JSONata does NOT prevent is an expression that never ends or eats all memory. So it runs in
 * ctx.sandbox: a pool of worker threads that are terminated on timeout, cancellation or memory blow-up
 * (lib/sandbox/expression-sandbox.ts).
 */
export const transformExecutor: Executor<TransformTask> = async (task, ctx) => {
  try {
    return await ctx.sandbox.evaluate(task.config.expression, { input: ctx.template.input, tasks: ctx.template.tasks }, ctx.signal);
  } catch (err) {
    if (!(err instanceof ExpressionError)) throw err;
    switch (err.reason) {
      case 'aborted':
        throw ctx.signal.reason ?? err; // cancellation / task timeout: report it as such, like every other executor
      case 'invalid':
        throw new TaskError(`Invalid JSONata expression: ${err.message}`, { position: err.position });
      case 'failed':
        throw new TaskError(`Transform failed: ${err.message}`, { position: err.position });
      default:
        // timeout / memory: the same input will do the same thing again, so never retry.
        throw new TaskError(err.message, { reason: err.reason }, false);
    }
  }
};
