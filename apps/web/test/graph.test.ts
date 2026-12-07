import type { WorkflowDefinitionInput } from '@flowforge/shared';
import { beforeEach, describe, expect, it } from 'vitest';
import type { WorkflowDetail } from '../src/api/types';
import { snapshotOf, useEditor } from '../src/features/editor/editor-store';
import { autoLayout, COLUMN_WIDTH, definitionToGraph, graphToDefinition, nextKey, validateGraph, wouldCreateCycle, makeEdge } from '../src/features/editor/graph';

const log = (key: string, dependsOn: string[] = [], message = `hello from ${key}`) => ({ key, name: key, type: 'log' as const, dependsOn, config: { message } });
const diamond: WorkflowDefinitionInput = { tasks: [log('a'), log('b', ['a']), log('c', ['a']), log('d', ['b', 'c'])] };

describe('definition ⇄ graph', () => {
  it('round-trips: definition → graph → definition keeps tasks and dependencies', () => {
    const { nodes, edges } = definitionToGraph(diamond);
    expect(edges.map((e) => e.id).sort()).toEqual(['a->b', 'a->c', 'b->d', 'c->d']);
    const back = graphToDefinition(nodes, edges);
    expect(back.tasks.map((t) => [t.key, t.dependsOn])).toEqual([
      ['a', []],
      ['b', ['a']],
      ['c', ['a']],
      ['d', ['b', 'c']],
    ]);
  });

  it('lays out tasks without a saved position left-to-right by dependency depth', () => {
    const pos = autoLayout(diamond.tasks);
    expect(pos.get('a')).toEqual({ x: 0, y: 0 });
    expect(pos.get('b')!.x).toBe(COLUMN_WIDTH);
    expect(pos.get('c')!.x).toBe(COLUMN_WIDTH);
    expect(pos.get('b')!.y).not.toBe(pos.get('c')!.y);
    expect(pos.get('d')!.x).toBe(2 * COLUMN_WIDTH);
  });

  it('keeps saved positions', () => {
    const { nodes } = definitionToGraph({ tasks: [{ ...log('a'), position: { x: 40, y: 90 } }] });
    expect(nodes[0]!.position).toEqual({ x: 40, y: 90 });
  });
});

describe('wouldCreateCycle', () => {
  const edges = ['a->b', 'b->c'].map((id) => makeEdge(id[0]!, id[3]!));
  it('rejects edges that close a loop, including self-loops', () => {
    expect(wouldCreateCycle(edges, 'c', 'a')).toBe(true);
    expect(wouldCreateCycle(edges, 'b', 'a')).toBe(true);
    expect(wouldCreateCycle(edges, 'a', 'a')).toBe(true);
  });
  it('allows edges that keep the graph acyclic', () => {
    expect(wouldCreateCycle(edges, 'a', 'c')).toBe(false);
    expect(wouldCreateCycle(edges, 'c', 'd')).toBe(false);
  });
});

describe('validateGraph (the shared server schema, mapped onto nodes)', () => {
  it('accepts a valid graph', () => {
    const { nodes, edges } = definitionToGraph(diamond);
    expect(validateGraph(nodes, edges)).toMatchObject({ ok: true, general: [] });
  });

  it('points a template reference to a NON-upstream task at the task that contains it', () => {
    const { nodes, edges } = definitionToGraph({ tasks: [log('a'), log('b'), log('c', ['a'], 'b said {{ tasks.b.output.message }}')] });
    const v = validateGraph(nodes, edges);
    expect(v.ok).toBe(false);
    expect([...v.byNode.keys()]).toEqual(['c']);
    expect(v.byNode.get('c')).toEqual(['Uses data from “b”, which doesn\'t run before this task. Connect “b” to this task.']);
  });

  it('names the field for per-field errors', () => {
    const { nodes, edges } = definitionToGraph({ tasks: [{ ...log('a'), key: '9bad' }] });
    expect(validateGraph(nodes, edges).byNode.get('9bad')).toEqual([expect.stringMatching(/^Key: Must start with a letter/)]);
  });

  it('asks for a first task when the canvas is empty', () => {
    expect(validateGraph([], [])).toMatchObject({ ok: false, general: ['Add a task to get started.'] });
  });
});

describe('editor store', () => {
  const workflow = (definition: WorkflowDefinitionInput | null): WorkflowDetail =>
    ({ id: 'w1', name: 'w', description: '', revision: 3, currentVersion: 2, archived: false, createdAt: '', updatedAt: '', definition }) as WorkflowDetail;
  const dirty = () => {
    const s = useEditor.getState();
    return snapshotOf(s.nodes, s.edges) !== s.savedSnapshot;
  };
  beforeEach(() => useEditor.getState().load(workflow(diamond)));

  it('is clean after loading, dirty after an edit, and clean again when the edit is undone by hand', () => {
    expect(dirty()).toBe(false);
    useEditor.getState().updateTask('a', (t) => ({ ...t, name: 'renamed' }));
    expect(dirty()).toBe(true);
    useEditor.getState().updateTask('a', (t) => ({ ...t, name: 'a' }));
    expect(dirty()).toBe(false);
  });

  it('refuses connections that would create a cycle or duplicate an edge', () => {
    const { connect } = useEditor.getState();
    expect(connect({ source: 'd', target: 'a', sourceHandle: null, targetHandle: null })).toBe(false);
    expect(connect({ source: 'a', target: 'b', sourceHandle: null, targetHandle: null })).toBe(false);
    expect(connect({ source: 'a', target: 'd', sourceHandle: null, targetHandle: null })).toBe(true);
    expect(useEditor.getState().edges).toHaveLength(5);
  });

  it('adds tasks with unique keys, selected, to the right of the existing graph', () => {
    const { addTask } = useEditor.getState();
    const id1 = addTask('http');
    const id2 = addTask('http');
    const { nodes } = useEditor.getState();
    const added = [id1, id2].map((id) => nodes.find((n) => n.id === id)!);
    expect(added.map((n) => n.data.task.key)).toEqual(['request1', 'request2']);
    expect(nodes.filter((n) => n.selected).map((n) => n.id)).toEqual([id2]);
    expect(added[0]!.position.x).toBeGreaterThan(2 * COLUMN_WIDTH);
    expect(nextKey('log', ['log1', 'log2'])).toBe('log3');
  });

  it('removing a task removes its edges', () => {
    useEditor.getState().removeTask('b');
    expect(useEditor.getState().edges.map((e) => e.id).sort()).toEqual(['a->c', 'c->d']);
  });

  it('renaming a key keeps the wiring (node ids are stable) and the definition uses the new key', () => {
    useEditor.getState().updateTask('a', (t) => ({ ...t, key: 'start' }));
    const { nodes, edges } = useEditor.getState();
    expect(graphToDefinition(nodes, edges).tasks.find((t) => t.key === 'b')!.dependsOn).toEqual(['start']);
  });
});
