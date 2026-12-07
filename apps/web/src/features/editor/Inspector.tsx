import { getAncestors } from '@flowforge/shared';
import { useId, useState, type ReactNode } from 'react';
import { useShallow } from 'zustand/react/shallow';
import { useEditor } from './editor-store';
import type { TaskDraft, Validation } from './graph';

type HttpConfig = Extract<TaskDraft, { type: 'http' }>['config'];

export function Inspector({ validation }: { validation: Validation }) {
  // useShallow: `filter` builds a NEW array on every call. Zustand (via useSyncExternalStore) would see
  // a "changed" snapshot each time and re-render forever. Shallow comparison of the elements fixes it.
  const selected = useEditor(useShallow((s) => s.nodes.filter((n) => n.selected).map((n) => n.id)));
  if (selected.length !== 1) return <WorkflowHelp validation={validation} multiple={selected.length > 1} />;
  // `key` = node id: switching tasks remounts the form, resetting local text state (headers, body).
  return <TaskForm key={selected[0]} nodeId={selected[0]!} issues={validation.byNode.get(selected[0]!) ?? []} />;
}

function WorkflowHelp({ validation, multiple }: { validation: Validation; multiple: boolean }) {
  const problems = [...validation.general, ...[...validation.byNode.values()].flat()];
  return (
    <aside className="inspector" aria-label="Workflow details">
      <h2 className="heading inspector__title">{multiple ? 'Several tasks selected' : 'Building this workflow'}</h2>
      <p className="muted">
        Select a task to edit it. To make a task wait for another, drag from the right end of the first task to the left end of the
        second. Tasks with nothing between them run at the same time.
      </p>
      {problems.length > 0 && (
        <div className="inspector__problems">
          <h3 className="inspector__subtitle">Fix before saving</h3>
          <ul>
            {problems.map((p, i) => (
              <li key={i}>{p}</li>
            ))}
          </ul>
        </div>
      )}
    </aside>
  );
}

function TaskForm({ nodeId, issues }: { nodeId: string; issues: string[] }) {
  const task = useEditor((s) => s.nodes.find((n) => n.id === nodeId)!.data.task);
  const upstream = useEditor((s) => {
    const keyOf = new Map(s.nodes.map((n) => [n.id, n.data.task.key]));
    const deps = new Map(s.nodes.map((n) => [n.id, s.edges.filter((e) => e.target === n.id).map((e) => e.source)]));
    return getAncestors(nodeId, deps)
      .map((id) => keyOf.get(id)!)
      .sort()
      .join(',');
  });
  const { updateTask, removeTask } = useEditor.getState();
  const update = (patch: Partial<TaskDraft>) => updateTask(nodeId, (t) => ({ ...t, ...patch }) as TaskDraft);
  const updateConfig = (patch: Record<string, unknown>) => updateTask(nodeId, (t) => ({ ...t, config: { ...t.config, ...patch } }) as TaskDraft);
  const retry = { maxAttempts: 1, backoff: 'exponential' as const, initialDelayMs: 1000, ...task.retry };

  return (
    <aside className="inspector" aria-label={`Edit task ${task.name}`}>
      <h2 className="heading inspector__title">{task.name || 'Untitled task'}</h2>

      {issues.length > 0 && (
        <ul className="inspector__issues" role="alert">
          {issues.map((i) => (
            <li key={i}>{i}</li>
          ))}
        </ul>
      )}

      <Field label="Name">{(id) => <input id={id} className="input" value={task.name} onChange={(e) => update({ name: e.target.value })} />}</Field>
      <Field label="Key" hint={`Later tasks read this task's result as {{ tasks.${task.key}.output }}.`}>
        {(id) => <input id={id} className="input" value={task.key} spellCheck={false} onChange={(e) => update({ key: e.target.value })} />}
      </Field>

      {task.type === 'http' && <HttpFields config={task.config} onChange={updateConfig} />}
      {task.type === 'transform' && (
        <Field label="Expression" hint="JSONata. The result becomes this task's output.">
          {(id) => (
            <textarea id={id} className="input input--code" rows={6} spellCheck={false} value={task.config.expression} onChange={(e) => updateConfig({ expression: e.target.value })} />
          )}
        </Field>
      )}
      {task.type === 'log' && (
        <>
          <Field label="Level">
            {(id) => (
              <select id={id} className="input" value={task.config.level ?? 'info'} onChange={(e) => updateConfig({ level: e.target.value })}>
                <option value="debug">Debug</option>
                <option value="info">Info</option>
                <option value="warn">Warning</option>
                <option value="error">Error</option>
              </select>
            )}
          </Field>
          <Field label="Message">
            {(id) => <textarea id={id} className="input" rows={3} value={task.config.message} onChange={(e) => updateConfig({ message: e.target.value })} />}
          </Field>
        </>
      )}

      <div className="inspector__data">
        <p>Data this task can use</p>
        <ul>
          <li>
            <code>{'{{ input.… }}'}</code>
          </li>
          {upstream &&
            upstream.split(',').map((k) => (
              <li key={k}>
                <code>{`{{ tasks.${k}.output }}`}</code>
              </li>
            ))}
        </ul>
      </div>

      <fieldset className="inspector__group">
        <legend>When it fails</legend>
        <div className="inspector__row">
          <Field label="Attempts">
            {(id) => (
              <input id={id} className="input" type="number" min={1} max={10} value={retry.maxAttempts} onChange={(e) => update({ retry: { ...retry, maxAttempts: e.target.valueAsNumber } })} />
            )}
          </Field>
          <Field label="Wait between attempts">
            {(id) => (
              <select id={id} className="input" value={retry.backoff} onChange={(e) => update({ retry: { ...retry, backoff: e.target.value as 'fixed' | 'exponential' } })}>
                <option value="exponential">Doubling</option>
                <option value="fixed">Fixed</option>
              </select>
            )}
          </Field>
        </div>
        <div className="inspector__row">
          <Field label="First wait (seconds)">
            {(id) => (
              <input
                id={id}
                className="input"
                type="number"
                min={0}
                step={0.5}
                value={retry.initialDelayMs / 1000}
                onChange={(e) => update({ retry: { ...retry, initialDelayMs: Math.round(e.target.valueAsNumber * 1000) } })}
              />
            )}
          </Field>
          <Field label="Time limit (seconds)">
            {(id) => (
              <input
                id={id}
                className="input"
                type="number"
                min={0.1}
                step={1}
                value={(task.timeoutMs ?? 30_000) / 1000}
                onChange={(e) => update({ timeoutMs: Math.round(e.target.valueAsNumber * 1000) })}
              />
            )}
          </Field>
        </div>
        <p className="field__hint">Only temporary failures are retried: timeouts, network errors, 429 and 5xx responses.</p>
      </fieldset>

      <button className="button button--danger inspector__delete" onClick={() => removeTask(nodeId)}>
        Delete task
      </button>
    </aside>
  );
}

function HttpFields({ config, onChange }: { config: HttpConfig; onChange: (patch: Partial<HttpConfig>) => void }) {
  // Headers and body are edited as TEXT and parsed into structure. Keeping the raw text locally
  // means a half-typed line ("Authoriz") isn't destroyed by a parse/format round trip on each key.
  const [headersText, setHeadersText] = useState(() =>
    Object.entries(config.headers ?? {})
      .map(([k, v]) => `${k}: ${v}`)
      .join('\n'),
  );
  const [bodyText, setBodyText] = useState(() => (config.body === undefined ? '' : JSON.stringify(config.body, null, 2)));
  const [bodyError, setBodyError] = useState<string | null>(null);
  const hasBody = config.method !== 'GET' && config.method !== 'DELETE';

  function onHeaders(text: string) {
    setHeadersText(text);
    const headers: Record<string, string> = {};
    for (const line of text.split('\n')) {
      const i = line.indexOf(':');
      if (i > 0) headers[line.slice(0, i).trim()] = line.slice(i + 1).trim();
    }
    onChange({ headers });
  }

  function onBody(text: string) {
    setBodyText(text);
    if (text.trim() === '') {
      setBodyError(null);
      return onChange({ body: undefined });
    }
    try {
      onChange({ body: JSON.parse(text) as unknown });
      setBodyError(null);
    } catch {
      setBodyError('Body must be valid JSON. Use strings for templates, for example "{{ input.email }}".');
    }
  }

  return (
    <>
      <div className="inspector__row inspector__row--method">
        <Field label="Method">
          {(id) => (
            <select id={id} className="input" value={config.method} onChange={(e) => onChange({ method: e.target.value as HttpConfig['method'] })}>
              {['GET', 'POST', 'PUT', 'PATCH', 'DELETE'].map((m) => (
                <option key={m}>{m}</option>
              ))}
            </select>
          )}
        </Field>
        <Field label="URL">
          {(id) => <input id={id} className="input input--code" spellCheck={false} value={config.url} onChange={(e) => onChange({ url: e.target.value })} />}
        </Field>
      </div>
      <Field label="Headers" hint="One per line, as Name: value.">
        {(id) => <textarea id={id} className="input input--code" rows={2} spellCheck={false} value={headersText} onChange={(e) => onHeaders(e.target.value)} />}
      </Field>
      {hasBody && (
        <Field label="Body" error={bodyError}>
          {(id) => (
            <textarea id={id} className="input input--code" rows={5} spellCheck={false} aria-invalid={bodyError ? true : undefined} value={bodyText} onChange={(e) => onBody(e.target.value)} />
          )}
        </Field>
      )}
    </>
  );
}

function Field({ label, hint, error, children }: { label: string; hint?: string; error?: string | null; children: (id: string) => ReactNode }) {
  const id = useId();
  return (
    <div className="field">
      <label className="field__label" htmlFor={id}>
        {label}
      </label>
      {children(id)}
      {error ? <span className="field__error">{error}</span> : hint && <span className="field__hint">{hint}</span>}
    </div>
  );
}

