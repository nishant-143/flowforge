import {
  analyzeDag,
  DEFAULT_RETRY_POLICY,
  DEFAULT_TASK_TIMEOUT_MS,
  WorkflowDefinitionSchema,
  type DagError,
  type TaskReferenceIssue,
  type TaskType,
  type WorkflowDefinition,
  type WorkflowDefinitionInput,
} from '@flowforge/shared';
import type { Edge, Node } from '@xyflow/react';

/**
 * The editor works on a GRAPH (React Flow nodes + edges); the server stores a DEFINITION
 * (tasks with `dependsOn`). These pure functions convert between the two, so the editor never
 * invents its own idea of what a valid workflow is: validation is the SAME Zod schema the API uses.
 *
 * Edge direction follows execution: source = the dependency, target = the task that waits for it.
 */

export type TaskInput = WorkflowDefinitionInput['tasks'][number];
/**
 * Omit for unions. Plain `Omit<A | B | C, K>` is NOT distributive: it computes `keyof (A | B | C)` —
 * only the keys ALL members share — and builds ONE object type, losing the link between `type` and
 * `config` (narrowing on `task.type === 'http'` stops working). `T extends unknown ? … : never`
 * distributes: Omit is applied to A, B and C separately, and the union survives.
 */
type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;

/** A task as edited: everything except the parts the graph itself owns (edges, position). */
export type TaskDraft = DistributiveOmit<TaskInput, 'dependsOn' | 'position'>;
export type TaskNode = Node<{ task: TaskDraft }, 'task'>;
export type DependencyEdge = Edge;

export const COLUMN_WIDTH = 280;
export const ROW_HEIGHT = 110;

const edgeId = (source: string, target: string) => `${source}->${target}`;
export const makeEdge = (source: string, target: string): DependencyEdge => ({ id: edgeId(source, target), source, target, type: 'track' });

export function definitionToGraph(definition: WorkflowDefinition | WorkflowDefinitionInput | null): { nodes: TaskNode[]; edges: DependencyEdge[] } {
  if (!definition) return { nodes: [], edges: [] };
  const layout = autoLayout(definition.tasks);
  // Node ids start as the task key and then stay put, so renaming a task doesn't rewire its edges.
  const nodes: TaskNode[] = definition.tasks.map(({ dependsOn: _d, position, ...task }) => ({
    id: task.key,
    type: 'task',
    position: position ?? layout.get(task.key) ?? { x: 0, y: 0 },
    data: { task },
  }));
  const edges = definition.tasks.flatMap((t) => (t.dependsOn ?? []).map((dep) => makeEdge(dep, t.key)));
  return { nodes, edges };
}

export function graphToDefinition(nodes: TaskNode[], edges: DependencyEdge[]): WorkflowDefinitionInput {
  const keyOf = new Map(nodes.map((n) => [n.id, n.data.task.key]));
  return {
    tasks: nodes.map((n) => ({
      ...n.data.task,
      dependsOn: edges.filter((e) => e.target === n.id).map((e) => keyOf.get(e.source) ?? e.source),
      position: { x: Math.round(n.position.x), y: Math.round(n.position.y) },
    })) as TaskInput[],
  };
}

/** Columns by dependency depth (DAG layers), rows within a column: a left-to-right track diagram. */
export function autoLayout(tasks: readonly Pick<TaskInput, 'key' | 'dependsOn'>[]): Map<string, { x: number; y: number }> {
  const result = analyzeDag(tasks.map((t) => ({ id: t.key, dependsOn: t.dependsOn ?? [] })));
  const layers = result.ok ? result.value.layers : [tasks.map((t) => t.key)];
  const positions = new Map<string, { x: number; y: number }>();
  layers.forEach((layer, col) => layer.forEach((key, row) => positions.set(key, { x: col * COLUMN_WIDTH, y: row * ROW_HEIGHT })));
  return positions;
}

/** Would adding source → target close a loop? Only if `source` is already reachable FROM `target`. */
export function wouldCreateCycle(edges: readonly DependencyEdge[], source: string, target: string): boolean {
  if (source === target) return true;
  const next = Map.groupBy(edges, (e) => e.source);
  const stack = [target];
  const seen = new Set<string>();
  while (stack.length) {
    const id = stack.pop()!;
    if (id === source) return true;
    if (seen.has(id)) continue;
    seen.add(id);
    for (const e of next.get(id) ?? []) stack.push(e.target);
  }
  return false;
}

export interface Validation {
  ok: boolean;
  definition: WorkflowDefinition | null;
  /** node id → messages, so the canvas can mark the exact task that is wrong. */
  byNode: Map<string, string[]>;
  general: string[];
}

const FIELD_LABELS: Record<string, string> = {
  key: 'Key',
  name: 'Name',
  url: 'URL',
  expression: 'Expression',
  message: 'Message',
  maxAttempts: 'Attempts',
  initialDelayMs: 'Retry delay',
  timeoutMs: 'Timeout',
};

export function validateGraph(nodes: TaskNode[], edges: DependencyEdge[]): Validation {
  if (nodes.length === 0) return { ok: false, definition: null, byNode: new Map(), general: ['Add a task to get started.'] };
  const parsed = WorkflowDefinitionSchema.safeParse(graphToDefinition(nodes, edges));
  if (parsed.success) return { ok: true, definition: parsed.data, byNode: new Map(), general: [] };

  const byNode = new Map<string, string[]>();
  const general: string[] = [];
  const nameOfKey = new Map(nodes.map((n) => [n.data.task.key, n.data.task.name]));
  for (const issue of parsed.error.issues) {
    const [root, index, ...rest] = issue.path;
    const node = root === 'tasks' && typeof index === 'number' ? nodes[index] : undefined;
    if (!node) {
      general.push(issue.message);
      continue;
    }
    const field = [...rest].reverse().find((p): p is string => typeof p === 'string' && p in FIELD_LABELS);
    const params = issue.code === 'custom' ? (issue.params as TaskReferenceIssue | DagError | undefined) : undefined;
    const message = (params && editorWording(params, nameOfKey)) ?? (field ? `${FIELD_LABELS[field]}: ${issue.message}` : issue.message);
    byNode.set(node.id, [...(byNode.get(node.id) ?? []), message]);
  }
  return { ok: false, definition: null, byNode, general };
}

/**
 * The schema's messages are written for API clients ("add it to dependsOn"). In the editor nobody
 * types dependsOn — they draw connections — so the same facts are worded in the editor's terms.
 */
function editorWording(params: TaskReferenceIssue | DagError, nameOfKey: Map<string, string>): string | undefined {
  const name = (key: string) => `“${nameOfKey.get(key) ?? key}”`;
  switch (params.code) {
    case 'NOT_UPSTREAM':
      return `Uses data from ${name(params.ref)}, which doesn't run before this task. Connect ${name(params.ref)} to this task.`;
    case 'UNKNOWN_REFERENCE':
      return `Uses data from tasks.${params.ref}, but no task has the key “${params.ref}”.`;
    case 'SELF_REFERENCE':
      return "Can't use its own output. Read from a task that runs before it.";
    case 'DUPLICATE_ID':
      return `Another task already uses the key “${params.taskId}”. Each key must be unique.`;
    default:
      return undefined;
  }
}

const KEY_STEM: Record<TaskType, string> = { http: 'request', transform: 'transform', log: 'log' };

export function nextKey(type: TaskType, taken: Iterable<string>): string {
  const used = new Set(taken);
  for (let i = 1; ; i++) if (!used.has(`${KEY_STEM[type]}${i}`)) return `${KEY_STEM[type]}${i}`;
}

/** Starting config for a new task: valid as-is, and shows the user what a real value looks like. */
export function newTask(type: TaskType, key: string): TaskDraft {
  const base = { key, retry: { ...DEFAULT_RETRY_POLICY }, timeoutMs: DEFAULT_TASK_TIMEOUT_MS };
  switch (type) {
    case 'http':
      return { ...base, type, name: 'HTTP request', config: { method: 'GET', url: 'https://jsonplaceholder.typicode.com/users/1', headers: {} } };
    case 'transform':
      return { ...base, type, name: 'Transform', config: { expression: 'input' } };
    case 'log':
      return { ...base, type, name: 'Log', config: { level: 'info', message: 'Run {{ input.id }} reached this step' } };
  }
}
