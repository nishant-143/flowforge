/**
 * DAG (Directed Acyclic Graph) utilities.
 *
 * Edge direction: `dependsOn` lists a task's *parents*. If B.dependsOn = ['A'], the edge is A → B
 * ("A must finish before B starts").
 *
 * These functions are pure (no I/O) so they can run identically in the API, the worker and the browser.
 */

export interface DagNode {
  id: string;
  dependsOn: readonly string[];
}

export type DagError =
  | { code: 'EMPTY_GRAPH' }
  | { code: 'DUPLICATE_ID'; taskId: string }
  | { code: 'SELF_DEPENDENCY'; taskId: string }
  | { code: 'DUPLICATE_DEPENDENCY'; taskId: string; dependsOn: string }
  | { code: 'UNKNOWN_DEPENDENCY'; taskId: string; dependsOn: string }
  | { code: 'CYCLE'; cycle: string[] };

export interface DagAnalysis {
  /** A valid execution order: every task appears after all of its dependencies. */
  order: string[];
  /**
   * Tasks grouped into "waves". Everything in layers[i] depends only on tasks in layers[<i],
   * so each layer's tasks can run in parallel. Used for auto-layout in the editor and for tests.
   * (The runtime scheduler is finer-grained than this: a task starts as soon as *its own* parents
   * finish, not when the whole previous layer finishes.)
   */
  layers: string[][];
  /** Tasks with no dependencies — the entry points of a run. */
  roots: string[];
  /** Reverse adjacency: id → tasks that directly depend on it. */
  dependents: Map<string, string[]>;
  /** Forward adjacency: id → tasks it directly depends on. */
  dependencies: Map<string, string[]>;
}

export type DagResult = { ok: true; value: DagAnalysis } | { ok: false; errors: DagError[] };

export function analyzeDag(nodes: readonly DagNode[]): DagResult {
  const errors: DagError[] = [];
  if (nodes.length === 0) return { ok: false, errors: [{ code: 'EMPTY_GRAPH' }] };

  // ---- 1. Structural checks --------
  const dependencies = new Map<string, string[]>();
  for (const node of nodes) {
    if (dependencies.has(node.id)) {
      errors.push({ code: 'DUPLICATE_ID', taskId: node.id }); //task id should be unique
      continue;
    }
    dependencies.set(node.id, []);
  }

  for (const node of nodes) {
    const seen = new Set<string>();
    const deps = dependencies.get(node.id)!;  //deps is a string[]
    for (const dep of node.dependsOn) {
      if (dep === node.id) errors.push({ code: 'SELF_DEPENDENCY', taskId: node.id });
      else if (seen.has(dep)) errors.push({ code: 'DUPLICATE_DEPENDENCY', taskId: node.id, dependsOn: dep });
      else if (!dependencies.has(dep)) errors.push({ code: 'UNKNOWN_DEPENDENCY', taskId: node.id, dependsOn: dep });
      else deps.push(dep);
      seen.add(dep);
    }
  }
  // Cycle detection on a graph with dangling edges would produce misleading errors; stop here.
  if (errors.length > 0) return { ok: false, errors };

  const dependents = new Map<string, string[]>();
  for (const id of dependencies.keys()) dependents.set(id, []);
  for (const [id, deps] of dependencies) for (const dep of deps) dependents.get(dep)!.push(id);

  // ---- 2. Kahn's algorithm (topological sort by repeatedly removing nodes with in-degree 0) -----
  // in-degree here = number of unfinished dependencies. Processing layer by layer gives us the
  // parallel "waves" for free.
  const inDegree = new Map<string, number>();
  for (const [id, deps] of dependencies) inDegree.set(id, deps.length);

  const roots = [...dependencies.keys()].filter((id) => inDegree.get(id) === 0);
  const layers: string[][] = [];
  const order: string[] = [];
  let current = roots;
  while (current.length > 0) {
    layers.push(current);
    order.push(...current);
    const next: string[] = [];
    for (const id of current) {
      for (const child of dependents.get(id)!) {
        const remaining = inDegree.get(child)! - 1;
        inDegree.set(child, remaining);
        if (remaining === 0) next.push(child);
      }
    }
    current = next;
  }

  // ---- 3. If Kahn couldn't consume every node, the leftovers contain a cycle --------------------
  if (order.length < dependencies.size) {
    const done = new Set(order);
    const stuck = new Set([...dependencies.keys()].filter((id) => !done.has(id)));
    return { ok: false, errors: [{ code: 'CYCLE', cycle: findCycle(stuck, dependencies) }] };
  }

  return { ok: true, value: { order, layers, roots, dependents, dependencies } };
}

/**
 * Returns one concrete cycle, e.g. ['a', 'b', 'c', 'a'], so the UI can highlight the offending edges.
 * Classic three-colour DFS: WHITE = unvisited, GRAY = on the current DFS path, BLACK = fully explored.
 * Reaching a GRAY node means we walked back onto our own path → cycle.
 */
function findCycle(candidates: Set<string>, dependencies: Map<string, string[]>): string[] {
  const GRAY = 1;
  const BLACK = 2;
  const color = new Map<string, number>();
  const path: string[] = [];

  const dfs = (id: string): string[] | null => {
    color.set(id, GRAY);
    path.push(id);
    for (const dep of dependencies.get(id) ?? []) {
      if (!candidates.has(dep)) continue;
      if (color.get(dep) === GRAY) return [...path.slice(path.indexOf(dep)), dep].reverse();
      if (color.get(dep) === undefined) {
        const found = dfs(dep);
        if (found) return found;
      }
    }
    path.pop();
    color.set(id, BLACK);
    return null;
  };

  for (const id of candidates) {
    if (color.get(id) === undefined) {
      const found = dfs(id);
      if (found) return found;
    }
  }
  /* c8 ignore next */
  return [...candidates];
}

/**
 * All transitive dependents of `id` (not including `id`). When a task fails permanently, these are
 * the tasks that can never run and get marked `skipped`. BFS, so each node is visited once even in
 * diamond-shaped graphs.
 */
export function getDescendants(id: string, dependents: Map<string, readonly string[]>): string[] {
  return reachable(id, dependents);
}

/** All transitive dependencies of `id` — the tasks guaranteed to have succeeded before `id` starts. */
export function getAncestors(id: string, dependencies: Map<string, readonly string[]>): string[] {
  return reachable(id, dependencies);
}

function reachable(id: string, adjacency: Map<string, readonly string[]>): string[] {
  const result: string[] = [];
  const visited = new Set<string>([id]);
  const queue = [...(adjacency.get(id) ?? [])];
  while (queue.length > 0) {
    const next = queue.shift()!;
    if (visited.has(next)) continue;
    visited.add(next);
    result.push(next);
    queue.push(...(adjacency.get(next) ?? []));
  }
  return result;
}

/**
 * Given the set of succeeded tasks, which not-yet-started tasks are now runnable?
 * The worker's orchestrator calls this (inside a locked transaction) after every task completion.
 */
export function readyTasks(
  dependencies: Map<string, readonly string[]>,
  succeeded: ReadonlySet<string>,
  notStarted: ReadonlySet<string>,
): string[] {
  const ready: string[] = [];
  for (const id of notStarted) {
    const deps = dependencies.get(id) ?? [];
    if (deps.every((d) => succeeded.has(d))) ready.push(id);
  }
  return ready;
}
