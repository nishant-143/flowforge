// Imported here, not in main.tsx, so they travel in the lazy chunk with the diagram. React Flow's base
// first, ours second: same order (and so the same cascade) as before.
import '@xyflow/react/dist/base.css';
import '../../styles/diagram.css';
import { BaseEdge, getSmoothStepPath, Handle, Position, type Edge, type EdgeProps, type NodeProps } from '@xyflow/react';
import { createContext, useContext } from 'react';
import { Lamp, STATE_WORDS } from '../../components/Lamp';
import type { TaskNode } from '../editor/graph';
import type { LampState } from '../runs/run-state';

/**
 * Shared by the editor and the run view. What differs between them — lamps and attempt counts in a
 * run, validation problems in the editor — comes in through context, keyed by node id, so node
 * OBJECTS stay stable: React Flow re-renders a node only when that node's own entry changes.
 */
export interface NodeStatus {
  lamp?: LampState;
  issues?: string[];
  detail?: string;
}
export const NodeStatusContext = createContext<ReadonlyMap<string, NodeStatus>>(new Map());

const TYPE_WORDS = { http: 'HTTP request', transform: 'Transform', log: 'Log' } as const;

export function TrackSection({ id, data, selected }: NodeProps<TaskNode>) {
  const status = useContext(NodeStatusContext).get(id);
  const { task } = data;
  const classes = ['section'];
  if (selected) classes.push('section--selected');
  if (status?.issues?.length) classes.push('section--invalid');
  if (status?.lamp) classes.push(`section--${status.lamp}`);

  return (
    <div className={classes.join(' ')}>
      <Handle type="target" position={Position.Left} className="section__handle" />
      {status?.lamp && <Lamp state={status.lamp} />}
      <div className="section__body">
        <div className="section__name">{task.name}</div>
        <div className="section__meta">
          {TYPE_WORDS[task.type]} <span className="section__key">{task.key}</span>
        </div>
        {status?.lamp && (
          <div className="section__state">
            {STATE_WORDS[status.lamp]}
            {status.detail && <span className="section__detail">{status.detail}</span>}
          </div>
        )}
      </div>
      <Handle type="source" position={Position.Right} className="section__handle" />
      {status?.issues?.length ? (
        <div className="section__issue" role="note">
          {status.issues.length === 1 ? status.issues[0] : `${status.issues.length} problems: select to see them`}
        </div>
      ) : null}
    </div>
  );
}

export type TrackEdge = Edge<{ lit?: boolean }>;

/** Track: a heavy right-angled line; once its upstream task succeeded, a light runs down the middle. */
export function Track(props: EdgeProps<TrackEdge>) {
  const [path] = getSmoothStepPath({ ...props, borderRadius: 10 });
  return (
    <>
      <BaseEdge id={props.id} path={path} className={props.selected ? 'track track--selected' : 'track'} interactionWidth={16} />
      {props.data?.lit && <path d={path} className="track__light" />}
    </>
  );
}

export const nodeTypes = { task: TrackSection };
export const edgeTypes = { track: Track };
export const defaultEdgeOptions = { type: 'track' };
