import { useMemo } from 'react';
import { useShallow } from 'zustand/react/shallow';
import { snapshotOf, useEditor } from './editor-store';
import { validateGraph, type TaskNode } from './graph';

/** Unsaved changes? Derived by comparing with the last saved definition (see editor-store.ts). */
export const useIsDirty = () => useEditor((s) => snapshotOf(s.nodes, s.edges) !== s.savedSnapshot);
/** Same, outside React (navigation guards run at click time, not render time). */
export const isDirtyNow = () => {
  const s = useEditor.getState();
  return snapshotOf(s.nodes, s.edges) !== s.savedSnapshot;
};

/**
 * Validation, re-run only when something that CAN change validity changes.
 *
 * Dragging a node replaces the node object 60×/s (new position), but its `data` object is untouched.
 * `useShallow` compares the selected arrays element by element, so these arrays keep their identity
 * during a drag and `useMemo` skips re-validating — the Zod parse + DAG analysis runs on edits, not frames.
 */
export function useValidation() {
  const ids = useEditor(useShallow((s) => s.nodes.map((n) => n.id)));
  const datas = useEditor(useShallow((s) => s.nodes.map((n) => n.data)));
  const edges = useEditor((s) => s.edges);
  return useMemo(() => {
    const nodes = ids.map((id, i): TaskNode => ({ id, type: 'task', position: { x: 0, y: 0 }, data: datas[i]! }));
    return validateGraph(nodes, edges);
  }, [ids, datas, edges]);
}
