import { TRIGGER_WORDS } from '../../api/types';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Controls, ReactFlow, ReactFlowProvider } from '@xyflow/react';
import { useMemo, useState } from 'react';
import { Link, useParams } from 'react-router';
import { cancelRun, getRun, getWorkflow, resumeRun } from '../../api/endpoints';
import type { RunDetail, RunEvent } from '../../api/types';
import { ErrorNotice } from '../../components/ErrorNotice';
import { Lamp, STATE_WORDS } from '../../components/Lamp';
import { dateTime, duration } from '../../lib/format';
import type { StreamStatus } from '../../lib/sse';
import { edgeTypes, NodeStatusContext, nodeTypes, type NodeStatus, type TrackEdge } from '../diagram/diagram';
import { definitionToGraph } from '../editor/graph';
import { EventLog } from './EventLog';
import { lampFor } from './run-state';
import { TaskDetail } from './TaskDetail';
import { runEventsKey, runKey, useRunStream } from './use-run-stream';

const STREAM_WORDS: Record<StreamStatus, string> = {
  connecting: 'Connecting',
  live: 'Live',
  reconnecting: 'Reconnecting',
  ended: 'Finished',
  failed: 'Updates unavailable',
};

export function RunPage() {
  const runId = useParams().runId!;
  const queryClient = useQueryClient();
  const [epoch, setEpoch] = useState(0);
  const [selectedKey, setSelectedKey] = useState<string | null>(null);

  const query = useQuery({ queryKey: runKey(runId), queryFn: () => getRun(runId) });
  const events = useQuery<RunEvent[]>({ queryKey: runEventsKey(runId), queryFn: () => [], staleTime: Infinity, initialData: [] }).data;
  const streamStatus = useRunStream(runId, epoch);
  const workflow = useQuery({
    queryKey: ['workflow', query.data?.run.workflowId],
    queryFn: () => getWorkflow(query.data!.run.workflowId),
    enabled: !!query.data,
  });

  const onActionDone = (detail: RunDetail) => {
    queryClient.setQueryData(runKey(runId), detail);
    void queryClient.invalidateQueries({ queryKey: ['runs', detail.run.workflowId] });
    setEpoch((n) => n + 1); // the stream closed at the terminal event; resumed runs need a new one
  };
  const cancel = useMutation({ mutationFn: () => cancelRun(runId), onSuccess: onActionDone });
  const resume = useMutation({ mutationFn: () => resumeRun(runId), onSuccess: onActionDone });

  if (query.isError) return <div className="page"><ErrorNotice error={query.error} onRetry={() => void query.refetch()} /></div>;
  if (!query.data) return <div className="page muted">Loading run…</div>;

  const { run, tasks } = query.data;
  const active = run.status === 'queued' || run.status === 'running';
  const selected = tasks.find((t) => t.taskKey === selectedKey);
  const nameOf = (key: string) => query.data.definition.tasks.find((t) => t.key === key)?.name ?? key;

  return (
    <div className="run">
      <header className="run__header">
        <Link to={`/workflows/${run.workflowId}/runs`} className="workflow__back">
          {workflow.data?.name ?? 'Workflow'}
        </Link>
        <h1 className="heading run__title">
          <Lamp state={run.status} size={18} />
          {STATE_WORDS[run.status]}
        </h1>
        <dl className="run__facts">
          <div>
            <dt>Started</dt>
            <dd>{dateTime(run.createdAt)}</dd>
          </div>
          <div>
            <dt>Started by</dt>
            <dd>{TRIGGER_WORDS[run.trigger] ?? run.trigger}</dd>
          </div>
          <div>
            <dt>Duration</dt>
            <dd>{run.startedAt ? duration(run.startedAt, run.finishedAt) : 'Not started'}</dd>
          </div>
          <div>
            <dt>Updates</dt>
            <dd className={`run__stream run__stream--${streamStatus}`}>{STREAM_WORDS[streamStatus]}</dd>
          </div>
        </dl>
        <div className="workflow__actions">
          {active && (
            <button className="button button--danger" onClick={() => cancel.mutate()} disabled={cancel.isPending}>
              {cancel.isPending ? 'Cancelling…' : 'Cancel run'}
            </button>
          )}
          {(run.status === 'failed' || run.status === 'cancelled') && (
            <button className="button button--primary" onClick={() => resume.mutate()} disabled={resume.isPending}>
              {resume.isPending ? 'Resuming…' : 'Resume run'}
            </button>
          )}
        </div>
      </header>
      {(run.status === 'failed' || run.status === 'cancelled') && !resume.isPending && (
        <p className="run__hint">Resume runs the failed, skipped and cancelled tasks again. Tasks that succeeded keep their results.</p>
      )}
      {cancel.isError && <ErrorNotice error={cancel.error} />}
      {resume.isError && <ErrorNotice error={resume.error} />}

      <div className="run__body">
        <ReactFlowProvider>
          <RunDiagram detail={query.data} selectedKey={selectedKey} onSelect={setSelectedKey} />
        </ReactFlowProvider>
        {selected ? (
          <TaskDetail task={selected} name={nameOf(selected.taskKey)} />
        ) : (
          <aside className="inspector">
            <h2 className="heading inspector__title">Run input</h2>
            <pre className="task-detail__json">{JSON.stringify(run.input, null, 2)}</pre>
            <p className="muted">Select a task to see its output, errors and attempts.</p>
          </aside>
        )}
        <EventLog events={events} onSelectTask={setSelectedKey} />
      </div>
    </div>
  );
}

function RunDiagram({ detail, selectedKey, onSelect }: { detail: RunDetail; selectedKey: string | null; onSelect: (key: string | null) => void }) {
  // The graph only depends on the (immutable) definition; statuses change all the time and come
  // through context, so React Flow doesn't rebuild nodes on every event.
  const graph = useMemo(() => definitionToGraph(detail.definition), [detail.definition]);
  const nodes = useMemo(() => graph.nodes.map((n) => ({ ...n, selected: n.id === selectedKey, draggable: false })), [graph, selectedKey]);

  const statusMap = useMemo(() => {
    const map = new Map<string, NodeStatus>();
    for (const t of detail.tasks) {
      const lamp = lampFor(t);
      const detailText = t.attempt > 1 || lamp === 'retrying' ? `Attempt ${t.attempt} of ${t.maxAttempts}` : undefined;
      map.set(t.taskKey, { lamp, detail: detailText });
    }
    return map;
  }, [detail.tasks]);

  // A track lights once the task feeding it has succeeded: the route the run has taken.
  const edges = useMemo<TrackEdge[]>(
    () => graph.edges.map((e) => ({ ...e, data: { lit: statusMap.get(e.source)?.lamp === 'succeeded' } })),
    [graph, statusMap],
  );

  return (
    <div className="run__diagram diagram">
      <NodeStatusContext value={statusMap}>
        <ReactFlow
          nodes={nodes}
          edges={edges}
          nodeTypes={nodeTypes}
          edgeTypes={edgeTypes}
          nodesConnectable={false}
          nodesDraggable={false}
          edgesFocusable={false}
          onNodeClick={(_, n) => onSelect(n.id)}
          onPaneClick={() => onSelect(null)}
          fitView
          fitViewOptions={{ maxZoom: 1, padding: '8%' }}
          minZoom={0.3}
          aria-label="Run diagram. Each task shows its current state."
        >
          <Controls showInteractive={false} position="bottom-left" />
        </ReactFlow>
      </NodeStatusContext>
    </div>
  );
}
