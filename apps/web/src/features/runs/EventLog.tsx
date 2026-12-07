import { useEffect, useRef } from 'react';
import type { RunEvent } from '../../api/types';
import { clock } from '../../lib/format';

/** One line of plain language per event. */
export function describeEvent(e: RunEvent): string {
  const t = e.taskKey ?? '';
  const attempt = e.data.attempt as number | undefined;
  const nth = attempt && attempt > 1 ? `, attempt ${attempt}` : '';
  switch (e.type) {
    case 'run.created': {
      const by = { webhook: ' by a webhook', schedule: ' by the schedule' }[e.data.trigger as string] ?? '';
      const agent = e.data.request?.headers?.['user-agent'];
      return `Run created${by} with ${e.data.taskCount} tasks${agent ? ` (sent by ${agent})` : ''}`;
    }
    case 'run.started':
      return 'Run started';
    case 'run.succeeded':
      return 'Run succeeded';
    case 'run.failed':
      return `Run failed: ${(e.data.failedTasks as string[] | undefined)?.join(', ') ?? 'a task'} did not succeed`;
    case 'run.cancelled':
      return 'Run cancelled';
    case 'run.resumed':
      return 'Run resumed from the tasks that did not succeed';
    case 'task.queued':
      return `${t} queued${nth}`;
    case 'task.started':
      return `${t} started${nth}`;
    case 'task.succeeded':
      return `${t} succeeded in ${e.data.durationMs} ms`;
    case 'task.failed':
      return `${t} failed: ${e.data.error?.message ?? 'unknown error'}`;
    case 'task.retry_scheduled':
      return `${t} failed (${e.data.error?.message ?? 'error'}); retrying in ${(Number(e.data.delayMs) / 1000).toFixed(1)} s`;
    case 'task.skipped':
      return `${t} skipped because ${e.data.because} failed`;
    case 'task.cancelled':
      return `${t} cancelled`;
    case 'task.reset':
      return `${t} reset`;
    case 'task.log':
      return `${t}: ${e.data.message}`;
  }
}

const TONE: Partial<Record<RunEvent['type'], string>> = {
  'run.succeeded': 'good',
  'task.succeeded': 'good',
  'run.failed': 'bad',
  'task.failed': 'bad',
  'task.retry_scheduled': 'warn',
  'task.log': 'log',
};

/**
 * The train describer: every event in order. The seq number IS a real sequence here (it's the
 * cursor a reconnecting client resumes from), so numbering lines is information, not decoration.
 */
export function EventLog({ events, onSelectTask }: { events: RunEvent[]; onSelectTask: (key: string) => void }) {
  const ref = useRef<HTMLOListElement>(null);
  const pinned = useRef(true);

  // Follow new events only if the reader is already at the bottom; don't yank them away from history.
  useEffect(() => {
    const el = ref.current;
    if (el && pinned.current) el.scrollTop = el.scrollHeight;
  }, [events.length]);

  return (
    <section className="log" aria-labelledby="log-title">
      <h2 id="log-title" className="log__title">
        Event log
      </h2>
      <ol
        ref={ref}
        className="log__list"
        aria-live="polite"
        aria-relevant="additions"
        onScroll={(e) => {
          const el = e.currentTarget;
          pinned.current = el.scrollHeight - el.scrollTop - el.clientHeight < 24;
        }}
      >
        {events.map((e) => (
          <li key={e.seq} className={`log__line log__line--${TONE[e.type] ?? 'plain'}`}>
            <span className="log__seq">{e.seq}</span>
            <time className="log__time" dateTime={e.at}>
              {clock(e.at)}
            </time>
            <span className="log__text">
              {e.taskKey ? (
                <button className="log__task" onClick={() => onSelectTask(e.taskKey!)}>
                  {describeEvent(e)}
                </button>
              ) : (
                describeEvent(e)
              )}
            </span>
          </li>
        ))}
      </ol>
    </section>
  );
}
