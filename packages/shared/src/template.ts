/**
 * Template engine for passing data between tasks.
 *
 *   "https://api.example.com/users/{{ tasks.fetchUser.output.body.id }}"
 *   "Hello {{ input.name }}"
 *
 * Deliberately NOT a general expression language: a template is only a *path lookup* into the context
 * ({ input, tasks }). No function calls, no arithmetic, no eval → no code-injection surface. Anything
 * that needs computation belongs in a `transform` task (JSONata), which is also sandboxed.
 */

export interface TemplateContext {
  input: unknown;
  /** Outputs of tasks that already succeeded in this run. */
  tasks: Record<string, { output: unknown }>;
}

export class TemplateError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'TemplateError';
  }
}

const TEMPLATE = /\{\{\s*([^{}]*?)\s*\}\}/g;
const WHOLE_TEMPLATE = /^\{\{\s*([^{}]*?)\s*\}\}$/;
// input.a.b   tasks.fetch.output.items[0].id   tasks.fetch.output.headers.content-type
const PATH_SYNTAX = /^[A-Za-z_]\w*(?:\.[A-Za-z0-9_$-]+|\[\d+\])*$/;
const FORBIDDEN_SEGMENTS = new Set(['__proto__', 'prototype', 'constructor']);

/** Walks a dot/bracket path. Only own properties: `{{ input.__proto__ }}` must not reach Object.prototype. */
export function resolvePath(context: TemplateContext, path: string): unknown {
  if (!PATH_SYNTAX.test(path)) throw new TemplateError(`Invalid template expression "{{ ${path} }}"`);
  const segments = [...path.matchAll(/([^.[\]]+)|\[(\d+)\]/g)].map((m) => m[1] ?? Number(m[2]));
  if (segments[0] !== 'input' && segments[0] !== 'tasks') {
    throw new TemplateError(`Template "{{ ${path} }}" must start with "input." or "tasks."`);
  }
  let current: unknown = context;
  for (const segment of segments) {
    if (typeof segment === 'string' && FORBIDDEN_SEGMENTS.has(segment)) {
      throw new TemplateError(`Forbidden path segment "${segment}"`);
    }
    if (current === null || typeof current !== 'object' || !Object.hasOwn(current, segment)) return undefined;
    current = (current as Record<string | number, unknown>)[segment];
  }
  return current;
}

function resolveOrThrow(context: TemplateContext, path: string): unknown {
  const value = resolvePath(context, path);
  // Fail loudly: silently sending "https://api/users/" (empty id) is far worse than a clear error.
  if (value === undefined) throw new TemplateError(`"{{ ${path} }}" resolved to undefined`);
  return value;
}

const stringify = (v: unknown) => (typeof v === 'string' ? v : JSON.stringify(v));

/**
 * Recursively renders every string inside `value`.
 * - A string that is exactly one template returns the RAW value, preserving its type:
 *   body: "{{ tasks.shape.output }}"  → the object itself, not "[object Object]"
 * - Otherwise templates are interpolated as text.
 * Object keys are never templated.
 */
export function renderTemplate(value: unknown, context: TemplateContext): unknown {
  if (typeof value === 'string') {
    const whole = WHOLE_TEMPLATE.exec(value);
    if (whole) return resolveOrThrow(context, whole[1]!);
    return value.replace(TEMPLATE, (_m, path: string) => stringify(resolveOrThrow(context, path)));
  }
  if (Array.isArray(value)) return value.map((v) => renderTemplate(v, context));
  if (value !== null && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, renderTemplate(v, context)]));
  }
  return value;
}

/**
 * Every task key referenced anywhere inside a config (templates AND JSONata expressions use the same
 * `tasks.<key>` shape). Used at SAVE time to reject references to tasks that aren't upstream.
 */
export function extractTaskReferences(value: unknown, found = new Set<string>()): Set<string> {
  if (typeof value === 'string') {
    for (const m of value.matchAll(/\btasks\.([A-Za-z][A-Za-z0-9_]*)/g)) found.add(m[1]!);
  } else if (Array.isArray(value)) {
    for (const v of value) extractTaskReferences(v, found);
  } else if (value !== null && typeof value === 'object') {
    for (const v of Object.values(value)) extractTaskReferences(v, found);
  }
  return found;
}
