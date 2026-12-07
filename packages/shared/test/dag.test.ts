import { describe, expect, it } from 'vitest';
import { analyzeDag, getDescendants, readyTasks, type DagNode } from '../src/dag.js';

const n = (id: string, ...dependsOn: string[]): DagNode => ({ id, dependsOn });

function expectOk(nodes: DagNode[]) {
  const result = analyzeDag(nodes);
  if (!result.ok) throw new Error(`expected valid DAG, got ${JSON.stringify(result.errors)}`);
  return result.value;
}

describe('analyzeDag', () => {
  it('handles a single task', () => {
    const dag = expectOk([n('a')]);
    expect(dag.order).toEqual(['a']);
    expect(dag.roots).toEqual(['a']);
    expect(dag.layers).toEqual([['a']]);
  });

  it('orders a linear chain', () => {
    expect(expectOk([n('c', 'b'), n('a'), n('b', 'a')]).order).toEqual(['a', 'b', 'c']);
  });

  it('groups a diamond into parallel layers', () => {
    //      a
    //     / \
    //    b   c     ← b and c can run in parallel
    //     \ /
    //      d       ← fan-in: waits for both
    const dag = expectOk([n('a'), n('b', 'a'), n('c', 'a'), n('d', 'b', 'c')]);
    expect(dag.layers).toEqual([['a'], ['b', 'c'], ['d']]);
    expect(dag.dependents.get('a')).toEqual(['b', 'c']);
    expect(dag.dependencies.get('d')).toEqual(['b', 'c']);
  });

  it('supports multiple disconnected components and multiple roots', () => {
    const dag = expectOk([n('a'), n('b', 'a'), n('x'), n('y', 'x')]);
    expect(dag.roots).toEqual(['a', 'x']);
    expect(dag.layers).toEqual([['a', 'x'], ['b', 'y']]);
  });

  it('places a task in the layer after its *deepest* dependency', () => {
    // d depends on a (layer 0) and c (layer 2) → d must be layer 3, not layer 1
    const dag = expectOk([n('a'), n('b', 'a'), n('c', 'b'), n('d', 'a', 'c')]);
    expect(dag.layers).toEqual([['a'], ['b'], ['c'], ['d']]);
  });

  it('rejects an empty graph', () => {
    expect(analyzeDag([])).toEqual({ ok: false, errors: [{ code: 'EMPTY_GRAPH' }] });
  });

  it('reports structural errors', () => {
    const result = analyzeDag([n('a'), n('a'), n('b', 'b'), n('c', 'ghost'), n('d', 'a', 'a')]);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.errors).toEqual(
      expect.arrayContaining([
        { code: 'DUPLICATE_ID', taskId: 'a' },
        { code: 'SELF_DEPENDENCY', taskId: 'b' },
        { code: 'UNKNOWN_DEPENDENCY', taskId: 'c', dependsOn: 'ghost' },
        { code: 'DUPLICATE_DEPENDENCY', taskId: 'd', dependsOn: 'a' },
      ]),
    );
  });

  it('detects a cycle and returns the exact path in execution order', () => {
    // a → b → c → a   (b depends on a, c on b, a on c)
    const result = analyzeDag([n('a', 'c'), n('b', 'a'), n('c', 'b'), n('root')]);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.errors).toHaveLength(1);
    const error = result.errors[0]!;
    expect(error.code).toBe('CYCLE');
    if (error.code !== 'CYCLE') return;
    expect(error.cycle).toEqual(['a', 'b', 'c', 'a']);
    assertIsRealCycle(error.cycle, [n('a', 'c'), n('b', 'a'), n('c', 'b')]);
  });

  it('finds the cycle even when it is downstream of valid tasks', () => {
    // start → x → y → x : start is fine, x/y form the cycle
    const nodes = [n('start'), n('x', 'start', 'y'), n('y', 'x'), n('tail', 'y')];
    const result = analyzeDag(nodes);
    expect(result.ok).toBe(false);
    if (result.ok || result.errors[0]?.code !== 'CYCLE') throw new Error('expected cycle');
    assertIsRealCycle(result.errors[0].cycle, nodes);
    expect(result.errors[0].cycle).not.toContain('tail');
  });

  it('property: every random DAG yields an order that respects all dependencies', () => {
    for (let trial = 0; trial < 200; trial++) {
      const size = 1 + Math.floor(Math.random() * 30);
      // Only allow edges from lower to higher index → guaranteed acyclic. Then shuffle input order.
      const nodes: DagNode[] = Array.from({ length: size }, (_, i) =>
        n(`t${i}`, ...Array.from({ length: i }, (_, j) => `t${j}`).filter(() => Math.random() < 0.2)),
      ).sort(() => Math.random() - 0.5);
      const dag = expectOk(nodes);
      const position = new Map(dag.order.map((id, i) => [id, i]));
      expect(dag.order).toHaveLength(size);
      for (const node of nodes) {
        for (const dep of node.dependsOn) expect(position.get(dep)!).toBeLessThan(position.get(node.id)!);
      }
    }
  });
});

describe('getDescendants', () => {
  it('returns all transitive dependents once, even through diamonds', () => {
    const { dependents } = expectOk([n('a'), n('b', 'a'), n('c', 'a'), n('d', 'b', 'c'), n('e', 'd'), n('z')]);
    expect(getDescendants('a', dependents).sort()).toEqual(['b', 'c', 'd', 'e']);
    expect(getDescendants('c', dependents).sort()).toEqual(['d', 'e']);
    expect(getDescendants('z', dependents)).toEqual([]);
  });
});

describe('readyTasks', () => {
  const { dependencies } = expectOk([n('a'), n('b', 'a'), n('c', 'a'), n('d', 'b', 'c')]);

  it('fan-in task is not ready until ALL parents succeeded', () => {
    expect(readyTasks(dependencies, new Set(['a', 'b']), new Set(['c', 'd']))).toEqual(['c']);
    expect(readyTasks(dependencies, new Set(['a', 'b', 'c']), new Set(['d']))).toEqual(['d']);
  });

  it('resume scenario: only failed branch is re-run, succeeded outputs are reused', () => {
    // a, b succeeded earlier; c failed → reset to pending; d was skipped → reset to pending.
    expect(readyTasks(dependencies, new Set(['a', 'b']), new Set(['c', 'd']))).toEqual(['c']);
  });
});

function assertIsRealCycle(cycle: string[], nodes: DagNode[]) {
  const deps = new Map(nodes.map((x) => [x.id, x.dependsOn]));
  expect(cycle[0]).toBe(cycle.at(-1));
  for (let i = 0; i < cycle.length - 1; i++) {
    // edge cycle[i] → cycle[i+1] means cycle[i+1] depends on cycle[i]
    expect(deps.get(cycle[i + 1]!)).toContain(cycle[i]);
  }
}
