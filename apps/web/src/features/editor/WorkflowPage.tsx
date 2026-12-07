import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { ReactFlowProvider } from '@xyflow/react';
import { useEffect, useRef, useState } from 'react';
import { Link, NavLink, useBlocker, useNavigate, useParams } from 'react-router';
import { ApiError } from '../../api/client';
import { getWorkflow, renameWorkflow, saveDefinition, startRun } from '../../api/endpoints';
import type { WorkflowDetail } from '../../api/types';
import { ConfirmDialog, Dialog } from '../../components/Dialog';
import { ErrorNotice, errorMessage } from '../../components/ErrorNotice';
import { RunsTab } from '../runs/RunsTab';
import { TriggersTab } from '../triggers/TriggersTab';
import { snapshotOf, useEditor } from './editor-store';
import { EditorCanvas } from './EditorCanvas';
import { graphToDefinition } from './graph';
import { Inspector } from './Inspector';
import { isDirtyNow, useIsDirty, useValidation } from './use-editor-derived';

export function WorkflowPage({ tab = 'diagram' }: { tab?: 'diagram' | 'runs' | 'triggers' }) {
  const workflowId = useParams().workflowId!;
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  const query = useQuery({ queryKey: ['workflow', workflowId], queryFn: () => getWorkflow(workflowId) });
  const loadedId = useEditor((s) => s.workflowId);
  const dirty = useIsDirty();
  const savedVersion = useEditor((s) => s.version);
  const validation = useValidation();
  const [runOpen, setRunOpen] = useState(false);

  // Server data → editor draft. Only when switching workflows, or when the server has a newer
  // revision AND the user has nothing unsaved. A background refetch must never wipe someone's edits.
  useEffect(() => {
    const wf = query.data;
    if (!wf) return;
    const s = useEditor.getState();
    if (s.workflowId !== wf.id || (!isDirtyNow() && wf.revision > s.revision)) s.load(wf);
  }, [query.data]);

  const remember = (wf: WorkflowDetail) => {
    queryClient.setQueryData(['workflow', workflowId], wf);
    void queryClient.invalidateQueries({ queryKey: ['workflows'] });
  };

  const save = useMutation({
    mutationFn: async ({ overwrite = false }: { overwrite?: boolean } = {}) => {
      const s = useEditor.getState();
      const sent = snapshotOf(s.nodes, s.edges);
      // Overwrite = "I've seen the conflict and want mine": base the save on the CURRENT revision.
      const revision = overwrite ? (await getWorkflow(workflowId)).revision : s.revision;
      const wf = await saveDefinition(workflowId, revision, graphToDefinition(s.nodes, s.edges));
      return { wf, sent };
    },
    onSuccess: ({ wf, sent }) => {
      useEditor.getState().markSaved(wf, sent);
      remember(wf);
    },
  });
  const conflict = save.error instanceof ApiError && save.error.status === 412;

  async function loadTheirs() {
    const wf = await queryClient.fetchQuery({ queryKey: ['workflow', workflowId], queryFn: () => getWorkflow(workflowId), staleTime: 0 });
    useEditor.getState().load(wf);
    save.reset();
  }

  const run = useMutation({
    mutationFn: async ({ input, key }: { input: Record<string, unknown>; key: string }) => {
      if (isDirtyNow()) await save.mutateAsync({});
      return startRun(workflowId, input, key);
    },
    onSuccess: (r) => {
      void queryClient.invalidateQueries({ queryKey: ['runs', workflowId] });
      navigate(`/runs/${r.id}`);
    },
  });

  // Leaving with unsaved changes: in-app navigation (router blocker) and tab close/reload (beforeunload).
  const blocker = useBlocker(({ currentLocation, nextLocation }) => isDirtyNow() && currentLocation.pathname !== nextLocation.pathname && !nextLocation.pathname.startsWith('/runs/'));
  useEffect(() => {
    const onUnload = (e: BeforeUnloadEvent) => {
      if (isDirtyNow()) e.preventDefault();
    };
    window.addEventListener('beforeunload', onUnload);
    return () => window.removeEventListener('beforeunload', onUnload);
  }, []);

  if (query.isError) {
    return (
      <div className="page">
        <ErrorNotice error={query.error} onRetry={() => void query.refetch()} />
        <p>
          <Link to="/workflows">Back to workflows</Link>
        </p>
      </div>
    );
  }
  if (!query.data || loadedId !== workflowId) return <div className="page muted">Loading workflow…</div>;
  const workflow = query.data;
  const canRun = validation.ok;

  return (
    <div className="workflow">
      <header className="workflow__header">
        <Link to="/workflows" className="workflow__back">
          Workflows
        </Link>
        <WorkflowName workflow={workflow} onRenamed={remember} />
        <span className="workflow__state" aria-live="polite">
          {save.isPending ? 'Saving…' : dirty ? 'Unsaved changes' : savedVersion > 0 ? `Saved as version ${savedVersion}` : 'Not saved yet'}
        </span>
        <nav className="workflow__tabs" aria-label="Workflow views">
          <NavLink to={`/workflows/${workflowId}`} end className="workflow__tab">
            Diagram
          </NavLink>
          <NavLink to={`/workflows/${workflowId}/runs`} className="workflow__tab">
            Runs
          </NavLink>
          <NavLink to={`/workflows/${workflowId}/triggers`} className="workflow__tab">
            Triggers
          </NavLink>
        </nav>
        <div className="workflow__actions">
          <button className="button" onClick={() => save.mutate({})} disabled={!dirty || !validation.ok || save.isPending}>
            Save
          </button>
          <button className="button button--primary" onClick={() => setRunOpen(true)} disabled={!canRun || run.isPending}>
            {dirty ? 'Save and run' : 'Run'}
          </button>
        </div>
      </header>

      {conflict && (
        <div className="notice workflow__notice" role="alert">
          <span>This workflow was saved somewhere else after you opened it. Load that version, or replace it with yours.</span>
          <button className="button button--small" onClick={() => void loadTheirs()}>
            Load their version
          </button>
          <button className="button button--small" onClick={() => save.mutate({ overwrite: true })}>
            Replace with mine
          </button>
        </div>
      )}
      {save.isError && !conflict && <ErrorNotice error={save.error} />}

      {tab === 'diagram' ? (
        <div className="editor">
          <ReactFlowProvider>
            <EditorCanvas validation={validation} />
          </ReactFlowProvider>
          <Inspector validation={validation} />
        </div>
      ) : (
        <div className="workflow__scroll">{tab === 'runs' ? <RunsTab workflowId={workflowId} /> : <TriggersTab workflowId={workflowId} />}</div>
      )}

      {runOpen && <RunDialog pending={run.isPending} error={run.error} dirty={dirty} onClose={() => (setRunOpen(false), run.reset())} onRun={(input, key) => run.mutate({ input, key })} />}

      {blocker.state === 'blocked' && (
        <ConfirmDialog
          title="Leave without saving?"
          body="Your changes to this workflow will be lost."
          confirm="Discard changes"
          cancel="Keep editing"
          onConfirm={() => {
            useEditor.getState().load(workflow);
            blocker.proceed();
          }}
          onCancel={() => blocker.reset()}
        />
      )}
    </div>
  );
}

function WorkflowName({ workflow, onRenamed }: { workflow: WorkflowDetail; onRenamed: (wf: WorkflowDetail) => void }) {
  const [editing, setEditing] = useState(false);
  const rename = useMutation({
    mutationFn: (name: string) => renameWorkflow(workflow.id, useEditor.getState().revision, name),
    onSuccess: (wf) => {
      useEditor.getState().setRevision(wf.revision);
      onRenamed({ ...wf, definition: workflow.definition });
      setEditing(false);
    },
  });

  if (!editing) {
    return (
      <h1 className="workflow__name heading">
        <button className="workflow__name-button" onClick={() => setEditing(true)} title="Rename">
          {workflow.name}
        </button>
      </h1>
    );
  }
  return (
    <form
      className="workflow__rename"
      onSubmit={(e) => {
        e.preventDefault();
        const name = String(new FormData(e.currentTarget).get('name')).trim();
        if (name && name !== workflow.name) rename.mutate(name);
        else setEditing(false);
      }}
    >
      <input className="input workflow__name-input" name="name" defaultValue={workflow.name} aria-label="Workflow name" autoFocus onKeyDown={(e) => e.key === 'Escape' && setEditing(false)} />
      <button className="button button--small" disabled={rename.isPending}>
        Rename
      </button>
      {rename.isError && <span className="field__error">{errorMessage(rename.error)}</span>}
    </form>
  );
}

function RunDialog({ pending, error, dirty, onClose, onRun }: { pending: boolean; error: unknown; dirty: boolean; onClose: () => void; onRun: (input: Record<string, unknown>, key: string) => void }) {
  const [text, setText] = useState('{\n  \n}');
  // One Idempotency-Key per intended run: pressing Start twice, or retrying after a lost response, can't
  // start two runs. Editing the input makes it a different run, so it gets a new key.
  const [key, setKey] = useState(() => crypto.randomUUID());
  const [parseError, setParseError] = useState<string | null>(null);

  function submit(e: React.FormEvent) {
    e.preventDefault();
    try {
      const value = JSON.parse(text.trim() || '{}') as unknown;
      if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new Error();
      setParseError(null);
      onRun(value as Record<string, unknown>, key);
    } catch {
      setParseError('Input must be a JSON object, for example { "orderId": 42 }.');
    }
  }

  return (
    <Dialog title="Run this workflow" onClose={onClose}>
      <form className="dialog__body" onSubmit={submit}>
        <div className="field">
          <label className="field__label" htmlFor="run-input">
            Input
          </label>
          <textarea id="run-input" className="input input--code" rows={6} value={text} onChange={(e) => (setText(e.target.value), setKey(crypto.randomUUID()))} aria-invalid={parseError ? true : undefined} />
          {parseError ? <span className="field__error">{parseError}</span> : <span className="field__hint">Tasks read these values as {'{{ input.name }}'}.</span>}
        </div>
        {error ? <ErrorNotice error={error} /> : null}
        <div className="dialog__actions">
          <button type="button" className="button" onClick={onClose}>
            Cancel
          </button>
          <button className="button button--primary" disabled={pending}>
            {pending ? 'Starting…' : dirty ? 'Save and start run' : 'Start run'}
          </button>
        </div>
      </form>
    </Dialog>
  );
}
