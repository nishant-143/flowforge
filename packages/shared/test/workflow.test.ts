import { describe, expect, it } from 'vitest';
import { WorkflowDefinitionSchema, type WorkflowDefinitionInput } from '../src/workflow.js';

const valid: WorkflowDefinitionInput = {
  tasks: [
    { key: 'fetchUser', name: 'Fetch user', type: 'http', config: { method: 'GET', url: 'https://api.example.com/users/1' } },
    {
      key: 'shape',
      name: 'Pick fields',
      type: 'transform',
      dependsOn: ['fetchUser'],
      config: { expression: '{ "name": tasks.fetchUser.output.body.name }' },
    },
    { key: 'done', name: 'Log', type: 'log', dependsOn: ['shape'], config: { message: 'Hello {{ tasks.shape.output.name }}' } },
  ],
};

describe('WorkflowDefinitionSchema', () => {
  it('accepts a valid workflow and fills defaults', () => {
    const parsed = WorkflowDefinitionSchema.parse(valid);
    const [http, , log] = parsed.tasks;
    expect(http?.retry).toEqual({ maxAttempts: 1, backoff: 'exponential', initialDelayMs: 1000 });
    expect(http?.timeoutMs).toBe(30_000);
    expect(http?.dependsOn).toEqual([]);
    if (log?.type === 'log') expect(log.config.level).toBe('info');
  });

  it('narrows config type by task type (discriminated union)', () => {
    const parsed = WorkflowDefinitionSchema.parse(valid);
    for (const task of parsed.tasks) {
      if (task.type === 'http') expect(task.config.method).toBe('GET'); // compiles only because of narrowing
    }
  });

  it('rejects config that does not match the task type', () => {
    const bad = { tasks: [{ key: 'a', name: 'A', type: 'http', config: { expression: '1+1' } }] };
    expect(WorkflowDefinitionSchema.safeParse(bad).success).toBe(false);
  });

  it('rejects unsafe task keys', () => {
    const bad = { tasks: [{ key: '1bad-key', name: 'A', type: 'log', config: { message: 'x' } }] };
    expect(WorkflowDefinitionSchema.safeParse(bad).success).toBe(false);
  });

  it('reports graph errors with a path pointing to the offending task', () => {
    const cyclic: WorkflowDefinitionInput = {
      tasks: [
        { key: 'a', name: 'A', type: 'log', dependsOn: ['b'], config: { message: 'x' } },
        { key: 'b', name: 'B', type: 'log', dependsOn: ['a'], config: { message: 'y' } },
        { key: 'c', name: 'C', type: 'log', dependsOn: ['missing'], config: { message: 'z' } },
      ],
    };
    const result = WorkflowDefinitionSchema.safeParse(cyclic);
    expect(result.success).toBe(false);
    // Unknown deps are reported first; cycle detection only runs on a structurally sound graph.
    expect(result.error?.issues).toEqual([
      expect.objectContaining({ path: ['tasks', 2], message: 'Task "c" depends on unknown task "missing"' }),
    ]);

    cyclic.tasks.pop();
    const cycleResult = WorkflowDefinitionSchema.safeParse(cyclic);
    expect(cycleResult.error?.issues[0]?.message).toMatch(/^Dependency cycle: (a → b → a|b → a → b)$/);
    expect(cycleResult.error?.issues[0]?.path).toEqual(['tasks', expect.any(Number)]);
  });
});
