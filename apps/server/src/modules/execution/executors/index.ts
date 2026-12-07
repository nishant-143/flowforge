import type { TaskDefinition, TaskType } from '@flowforge/shared';
import { httpExecutor } from './http.js';
import { logExecutor } from './log.js';
import { transformExecutor } from './transform.js';
import type { Executor } from './types.js';

/**
 * Registry: adding a task type = write an executor + add a schema in @flowforge/shared + register here.
 * The `satisfies` clause makes TypeScript fail the build if a task type has no executor.
 */
const executors = {
  http: httpExecutor,
  transform: transformExecutor,
  log: logExecutor,
} satisfies { [K in TaskType]: Executor<Extract<TaskDefinition, { type: K }>> };

export function getExecutor(type: TaskType): Executor {
  return executors[type] as Executor;
}

export * from './types.js';
