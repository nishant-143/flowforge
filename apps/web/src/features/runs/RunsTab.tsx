import { useQuery } from '@tanstack/react-query';
import { Link } from 'react-router';
import { listRuns } from '../../api/endpoints';
import { TRIGGER_WORDS } from '../../api/types';
import { ErrorNotice } from '../../components/ErrorNotice';
import { Lamp, STATE_WORDS } from '../../components/Lamp';
import { dateTime, duration } from '../../lib/format';

const ACTIVE = new Set(['queued', 'running']);

export function RunsTab({ workflowId }: { workflowId: string }) {
  const query = useQuery({
    queryKey: ['runs', workflowId],
    queryFn: () => listRuns(workflowId),
    // A list of many runs is polled, not streamed: one cheap request every few seconds, and only
    // while something on it can still change.
    refetchInterval: (q) => (q.state.data?.some((r) => ACTIVE.has(r.status)) ? 3000 : false),
  });

  if (query.isError) return <div className="page"><ErrorNotice error={query.error} onRetry={() => void query.refetch()} /></div>;
  if (!query.data) return <div className="page muted">Loading runs…</div>;
  if (query.data.length === 0) return <div className="page"><p className="muted">This workflow hasn't run yet. Use Run to start it.</p></div>;

  return (
    <div className="page">
      <table className="register">
        <thead>
          <tr>
            <th scope="col"><span className="visually-hidden">Status</span></th>
            <th scope="col">Started</th>
            <th scope="col">Status</th>
            <th scope="col">Took</th>
            <th scope="col">Trigger</th>
          </tr>
        </thead>
        <tbody>
          {query.data.map((r) => (
            <tr key={r.id}>
              <td className="register__lamp"><Lamp state={r.status} /></td>
              <td>
                <Link className="register__run" to={`/runs/${r.id}`}>{dateTime(r.createdAt)}</Link>
              </td>
              <td>
                {STATE_WORDS[r.status]}
                {r.resumeCount > 0 && <span className="muted"> after {r.resumeCount} resume{r.resumeCount > 1 ? 's' : ''}</span>}
              </td>
              <td className="muted">{r.startedAt ? duration(r.startedAt, r.finishedAt) : ''}</td>
              <td className="muted">{TRIGGER_WORDS[r.trigger] ?? r.trigger}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
