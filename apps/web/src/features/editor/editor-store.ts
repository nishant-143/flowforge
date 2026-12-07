import type { TaskType } from '@flowforge/shared';
import type { Connection, EdgeChangeset, NodeChangeset, XYPosition } from '@xyflow/react';
import { create } from 'zustand';
import type { WorkflowDetail } from '../../api/types';
import {
  COLUMN_WIDTH,
  definitionToGraph,
  graphToDefinition,
  makeEdge,
  newTask,
  nextKey,
  wouldCreateCycle,
  type DependencyEdge,
  type TaskDraft,
  type TaskNode,
} from './graph';

/**
 * CLIENT state: the draft being edited. It is not server data (that's TanStack Query's job) — it's
 * the user's unsaved work, which changes 60 times a second while dragging. A small Zustand store:
 *   - components subscribe to SLICES (`useEditor(s => s.nodes)`), so typing in the inspector doesn't
 *     re-render the canvas,
 *   - actions live next to the state they change, callable from anywhere without prop drilling.
 *
 * "Dirty" is DERIVED, not tracked: compare the current definition with the one last saved. Tracking a
 * boolean by hand goes wrong on every undo-by-hand ("I changed it back, why is it still unsaved?").
 */
export interface EditorState {
  workflowId: string | null;
  /** The revision our draft is based on → If-Match on save. */
  revision: number;
  version: number;
  nodes: TaskNode[];
  edges: DependencyEdge[];
  savedSnapshot: string;
  /** Increments whenever a whole graph is loaded, so the canvas knows to fit it into view. */
  loadCount: number;

  load(workflow: WorkflowDetail): void;
  /** `snapshot` = what was SENT. Edits made while the save was in flight stay unsaved. */
  markSaved(workflow: WorkflowDetail, snapshot: string): void;
  /** A rename also bumps the revision; the next save must send the new one. */
  setRevision(revision: number): void;
  onNodesChange(changes: NodeChangeset<TaskNode>): void;
  onEdgesChange(changes: EdgeChangeset<DependencyEdge>): void;
  connect(connection: Connection): boolean;
  addTask(type: TaskType, position?: XYPosition): string;
  updateTask(id: string, update: (task: TaskDraft) => TaskDraft): void;
  removeTask(id: string): void;
  select(id: string | null): void;
}

export const snapshotOf = (nodes: TaskNode[], edges: DependencyEdge[]) => JSON.stringify(graphToDefinition(nodes, edges));

export const useEditor = create<EditorState>()((set, get) => ({
  workflowId: null,
  revision: 0,
  version: 0,
  nodes: [],
  edges: [],
  savedSnapshot: snapshotOf([], []),
  loadCount: 0,

  load(workflow) {
    const { nodes, edges } = definitionToGraph(workflow.definition);
    set({
      workflowId: workflow.id,
      revision: workflow.revision,
      version: workflow.currentVersion,
      nodes,
      edges,
      savedSnapshot: snapshotOf(nodes, edges),
      loadCount: get().loadCount + 1,
    });
  },

  markSaved(workflow, snapshot) {
    set({ revision: workflow.revision, version: workflow.currentVersion, savedSnapshot: snapshot });
  },

  setRevision: (revision) => set({ revision }),

  onNodesChange: (changes) => set((s) => ({ nodes: changes.applyTo(s.nodes) })),
  onEdgesChange: (changes) => set((s) => ({ edges: changes.applyTo(s.edges) })),

  connect({ source, target }) {
    const { edges } = get();
    if (!source || !target || edges.some((e) => e.source === source && e.target === target)) return false;
    if (wouldCreateCycle(edges, source, target)) return false;
    set({ edges: [...edges, makeEdge(source, target)] });
    return true;
  },

  addTask(type, position) {
    const { nodes } = get();
    const key = nextKey(type, nodes.map((n) => n.data.task.key));
    const rightmost = nodes.reduce((max, n) => Math.max(max, n.position.x), -COLUMN_WIDTH);
    const id = crypto.randomUUID();
    const node: TaskNode = {
      id,
      type: 'task',
      position: position ?? { x: rightmost + COLUMN_WIDTH, y: 0 },
      data: { task: newTask(type, key) },
      selected: true,
    };
    set({ nodes: [...nodes.map((n) => ({ ...n, selected: false })), node] });
    return id;
  },

  updateTask(id, update) {
    set((s) => ({ nodes: s.nodes.map((n) => (n.id === id ? { ...n, data: { task: update(n.data.task) } } : n)) }));
  },

  removeTask(id) {
    set((s) => ({ nodes: s.nodes.filter((n) => n.id !== id), edges: s.edges.filter((e) => e.source !== id && e.target !== id) }));
  },

  select(id) {
    set((s) => ({ nodes: s.nodes.map((n) => (n.selected === (n.id === id) ? n : { ...n, selected: n.id === id })) }));
  },
}));
