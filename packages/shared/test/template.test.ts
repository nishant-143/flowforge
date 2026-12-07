import { describe, expect, it } from 'vitest';
import { extractTaskReferences, renderTemplate, TemplateError, type TemplateContext } from '../src/template.js';
import { WorkflowDefinitionSchema } from '../src/workflow.js';

const ctx: TemplateContext = {
  input: { userId: 42, name: 'Ada' },
  tasks: {
    fetch: { output: { status: 200, body: { items: [{ id: 'a1' }, { id: 'a2' }], 'content-type': 'json' } } },
    flag: { output: false },
  },
};

describe('renderTemplate', () => {
  it('interpolates values into strings', () => {
    expect(renderTemplate('https://x.io/users/{{ input.userId }}?n={{input.name}}', ctx)).toBe('https://x.io/users/42?n=Ada');
  });

  it('returns the raw typed value when the whole string is one template', () => {
    expect(renderTemplate('{{ tasks.fetch.output.body.items }}', ctx)).toEqual([{ id: 'a1' }, { id: 'a2' }]);
    expect(renderTemplate('{{ input.userId }}', ctx)).toBe(42);
    expect(renderTemplate('{{ tasks.flag.output }}', ctx)).toBe(false); // falsy but defined
  });

  it('supports array indexes and dashed keys', () => {
    expect(renderTemplate('{{ tasks.fetch.output.body.items[1].id }}', ctx)).toBe('a2');
    expect(renderTemplate('{{ tasks.fetch.output.body.content-type }}', ctx)).toBe('json');
  });

  it('renders nested objects and arrays, leaving keys and non-strings alone', () => {
    expect(renderTemplate({ '{{ input.name }}': ['{{ input.name }}', 1, null] }, ctx)).toEqual({ '{{ input.name }}': ['Ada', 1, null] });
  });

  it('JSON-encodes objects interpolated into text', () => {
    expect(renderTemplate('ids: {{ tasks.fetch.output.body.items[0] }}', ctx)).toBe('ids: {"id":"a1"}');
  });

  it('fails loudly on missing values instead of sending empty strings', () => {
    expect(() => renderTemplate('/users/{{ tasks.fetch.output.body.missing }}', ctx)).toThrow(TemplateError);
    expect(() => renderTemplate('{{ tasks.nope.output }}', ctx)).toThrow(/resolved to undefined/);
  });

  it('rejects anything that is not a plain path (no code execution, no prototype access)', () => {
    expect(() => renderTemplate('{{ process.exit() }}', ctx)).toThrow(TemplateError);
    expect(() => renderTemplate('{{ input.name.constructor }}', ctx)).toThrow(/Forbidden/);
    expect(() => renderTemplate('{{ input.__proto__ }}', ctx)).toThrow(/Forbidden/);
    expect(() => renderTemplate('{{ secrets.key }}', ctx)).toThrow(/must start with/);
  });
});

describe('extractTaskReferences', () => {
  it('finds references in templates and JSONata expressions anywhere in a config', () => {
    const refs = extractTaskReferences({ url: '{{ tasks.a.output }}', h: { x: 'pre {{tasks.b.output.y}}' }, expression: '$sum(tasks.c.output.n)' });
    expect([...refs].sort()).toEqual(['a', 'b', 'c']);
  });
});

describe('reference validation at save time', () => {
  const log = (key: string, message: string, dependsOn: string[] = []) => ({ key, name: key, type: 'log' as const, dependsOn, config: { message } });

  it('allows referencing any ancestor (direct or transitive)', () => {
    const def = { tasks: [log('a', 'x'), log('b', 'x', ['a']), log('c', '{{ tasks.a.output }} {{ tasks.b.output }}', ['b'])] };
    expect(WorkflowDefinitionSchema.safeParse(def).success).toBe(true);
  });

  it('rejects referencing a parallel (non-upstream) task — that would be a race', () => {
    const def = { tasks: [log('root', 'x'), log('left', 'x', ['root']), log('right', '{{ tasks.left.output }}', ['root'])] };
    const result = WorkflowDefinitionSchema.safeParse(def);
    expect(result.success).toBe(false);
    expect(result.error?.issues[0]).toMatchObject({ path: ['tasks', 2, 'config'], message: expect.stringContaining('not upstream') });
  });

  it('rejects unknown and self references', () => {
    const def = { tasks: [log('a', '{{ tasks.ghost.output }}'), log('b', '{{ tasks.b.output }}')] };
    const messages = WorkflowDefinitionSchema.safeParse(def).error?.issues.map((i) => i.message);
    expect(messages).toEqual([expect.stringContaining('unknown task "ghost"'), expect.stringContaining('its own output')]);
  });
});
