import type { TaskRun } from '../../api/types';
import { Lamp, STATE_WORDS } from '../../components/Lamp';
import { clock, duration } from '../../lib/format';
import { lampFor } from './run-state';

export function TaskDetail({ task, name }: { task: TaskRun; name: string }) {
  const lamp = lampFor(task);
  return (
    <aside className="inspector" aria-label={`Task ${name}`}>
      <h2 className="heading inspector__title">{name}</h2>
      <p className="task-detail__status">
        <Lamp state={lamp} /> {STATE_WORDS[lamp]}
        {task.attempt > 0 && (
          <span className="muted">
            {' '}
            attempt {task.attempt} of {task.maxAttempts}
          </span>
        )}
      </p>
      {lamp === 'retrying' && task.nextAttemptAt && <p className="muted">Next attempt at {clock(task.nextAttemptAt)}.</p>}

      {task.error && (
        <div className="task-detail__block">
          <h3 className="inspector__subtitle">Error</h3>
          <p className="task-detail__error">{task.error.message}</p>
          <pre className="task-detail__json">{JSON.stringify(task.error, null, 2)}</pre>
        </div>
      )}

      {task.status === 'succeeded' && (
        <div className="task-detail__block">
          <h3 className="inspector__subtitle">Output</h3>
          {task.output === undefined ? <p className="muted">Loading output…</p> : <pre className="task-detail__json">{JSON.stringify(task.output, null, 2)}</pre>}
        </div>
      )}

      {task.attempts.length > 0 && (
        <div className="task-detail__block">
          <h3 className="inspector__subtitle">Attempts</h3>
          <ol className="attempts">
            {task.attempts.map((a) => (
              <li key={a.attempt} className="attempts__item">
                <Lamp state={a.status} size={10} />
                <span>
                  Attempt {a.attempt}: {STATE_WORDS[a.status].toLowerCase()} after {duration(a.startedAt, a.finishedAt)}
                  {a.error && <span className="attempts__error">{a.error.message}</span>}
                  {a.workerId && <span className="muted attempts__worker">on {a.workerId}</span>}
                </span>
              </li>
            ))}
          </ol>
        </div>
      )}
    </aside>
  );
}
