import type { TaskType } from '@flowforge/shared';
import { Controls, ReactFlow, useReactFlow, type IsValidConnection } from '@xyflow/react';
import { useEffect, useMemo } from 'react';
import { defaultEdgeOptions, edgeTypes, NodeStatusContext, nodeTypes, type NodeStatus } from '../diagram/diagram';
import { useEditor } from './editor-store';
import { wouldCreateCycle, type Validation } from './graph';

const ADDABLE: { type: TaskType; label: string }[] = [
  { type: 'http', label: 'HTTP request' },
  { type: 'transform', label: 'Transform' },
  { type: 'log', label: 'Log' },
];

export function EditorCanvas({ validation }: { validation: Validation }) {
  const nodes = useEditor((s) => s.nodes);
  const edges = useEditor((s) => s.edges);
  const { onNodesChange, onEdgesChange, connect, addTask } = useEditor.getState();
  const flow = useReactFlow();
  const loadCount = useEditor((s) => s.loadCount);

  // `fitView` on <ReactFlow> only runs on first render. A loaded graph (e.g. "Load their version")
  // replaces every node, so fit again — after React Flow has measured the new nodes.
  useEffect(() => {
    const t = setTimeout(() => void flow.fitView({ maxZoom: 1, padding: '8%' }), 50);
    return () => clearTimeout(t);
  }, [loadCount, flow]);

  // Edges are stored with node ids (stable across renames); screen readers should hear task names.
  const labelledEdges = useMemo(() => {
    const name = new Map(nodes.map((n) => [n.id, n.data.task.name]));
    return edges.map((e) => ({ ...e, ariaLabel: `${name.get(e.target)} waits for ${name.get(e.source)}` }));
  }, [nodes, edges]);

  const statusMap = useMemo(
    () => new Map<string, NodeStatus>([...validation.byNode].map(([id, issues]) => [id, { issues }])),
    [validation],
  );

  // Checked WHILE dragging a connection, so a loop can't even be drawn (the terminal won't accept it).
  const isValidConnection: IsValidConnection = (c) => !wouldCreateCycle(useEditor.getState().edges, c.source, c.target);

  function add(type: TaskType) {
    const id = addTask(type);
    requestAnimationFrame(() => void flow.fitView({ nodes: [{ id }], maxZoom: 1, duration: 200 }));
  }

  return (
    <div className="editor__canvas diagram">
      <div className="editor__toolbar" role="toolbar" aria-label="Add a task">
        <span className="editor__toolbar-label">Add task</span>
        {ADDABLE.map((a) => (
          <button key={a.type} className="button button--small" onClick={() => add(a.type)}>
            {a.label}
          </button>
        ))}
      </div>

      <NodeStatusContext value={statusMap}>
        <ReactFlow
          nodes={nodes}
          edges={labelledEdges}
          nodeTypes={nodeTypes}
          edgeTypes={edgeTypes}
          defaultEdgeOptions={defaultEdgeOptions}
          onNodesChange={onNodesChange}
          onEdgesChange={onEdgesChange}
          onConnect={(c) => void connect(c)}
          isValidConnection={isValidConnection}
          deleteKeyCode={['Backspace', 'Delete']}
          fitView
          fitViewOptions={{ maxZoom: 1, padding: '8%' }}
          minZoom={0.3}
          aria-label="Workflow diagram. Tasks on the right wait for the tasks connected to their left."
        >
          <Controls showInteractive={false} position="bottom-left" />
        </ReactFlow>
      </NodeStatusContext>

      {nodes.length === 0 && (
        <div className="editor__empty">
          <h2 className="heading">Start with a task</h2>
          <p>An HTTP request is a good first task: it calls an API, and anything you connect after it can use the response.</p>
          <button className="button button--primary" onClick={() => add('http')}>
            Add an HTTP request
          </button>
        </div>
      )}
    </div>
  );
}
