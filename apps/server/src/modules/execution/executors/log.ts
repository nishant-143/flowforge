import { renderTemplate, type TaskDefinition } from '@flowforge/shared';
import type { Executor } from './types.js';

type LogTask = Extract<TaskDefinition, { type: 'log' }>;

export const logExecutor: Executor<LogTask> = async (task, ctx) => {
  const message = String(renderTemplate(task.config.message, ctx.template));
  ctx.logger[task.config.level]({ runId: ctx.runId, taskKey: ctx.taskKey }, message);
  await ctx.emitLog(task.config.level, message);
  return { level: task.config.level, message };
};
