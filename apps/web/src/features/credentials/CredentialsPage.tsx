import { CredentialInputSchema, type CredentialInput } from '@flowforge/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { ApiError } from '../../api/client';
import { createCredential, deleteCredential, listCredentials, replaceCredential } from '../../api/endpoints';
import type { Credential, CredentialType } from '../../api/types';
import { ConfirmDialog, Dialog } from '../../components/Dialog';
import { ErrorNotice, errorMessage } from '../../components/ErrorNotice';
import { Field } from '../../components/Field';
import { relativeTime } from '../../lib/format';

export const CREDENTIAL_TYPE_WORDS: Record<CredentialType, string> = {
  bearer: 'Bearer token',
  header: 'Custom header',
  basic: 'Username and password',
};

/** What the credential adds to each request, in the words of an HTTP request. */
export function credentialEffect(c: Pick<Credential, 'type' | 'hint'>): string {
  if (c.type === 'bearer') return 'Adds Authorization: Bearer … to the request.';
  if (c.type === 'basic') return 'Adds Authorization: Basic … to the request.';
  return `Adds the ${c.hint.split(' ')[0] || 'custom'} header to the request.`;
}

export const credentialsKey = ['credentials'] as const;

export function CredentialsPage() {
  const queryClient = useQueryClient();
  const query = useQuery({ queryKey: credentialsKey, queryFn: listCredentials });
  const [editing, setEditing] = useState<Credential | 'new' | null>(null);
  const [deleting, setDeleting] = useState<Credential | null>(null);

  const remove = useMutation({
    mutationFn: (id: string) => deleteCredential(id),
    onSuccess: () => void queryClient.invalidateQueries({ queryKey: credentialsKey }),
    onSettled: () => setDeleting(null),
  });

  return (
    <div className="page">
      <header className="page__header">
        <h1 className="heading page__title">Credentials</h1>
        <button className="button button--primary" onClick={() => setEditing('new')}>
          New credential
        </button>
      </header>
      <p className="page__lede">
        API keys and passwords your HTTP tasks use to sign in to other services. They are stored encrypted, and no one can view a
        secret after saving it, including you. To change one, replace it.
      </p>

      {remove.isError && <ErrorNotice error={remove.error} />}
      {query.isError && <ErrorNotice error={query.error} onRetry={() => void query.refetch()} />}
      {query.data?.length === 0 && (
        <div className="register-empty">
          <h2 className="heading register-empty__title">No credentials yet</h2>
          <p>Add one, then choose it in an HTTP task under Credential. The task sends it with every request.</p>
        </div>
      )}
      {query.data && query.data.length > 0 && (
        <table className="register">
          <thead>
            <tr>
              <th scope="col">Name</th>
              <th scope="col">Type</th>
              <th scope="col">Identifies as</th>
              <th scope="col">Last used</th>
              <th scope="col">
                <span className="visually-hidden">Actions</span>
              </th>
            </tr>
          </thead>
          <tbody>
            {query.data.map((c) => (
              <tr key={c.id}>
                <td className="register__name">{c.name}</td>
                <td>{CREDENTIAL_TYPE_WORDS[c.type]}</td>
                <td className="muted">{c.hint || 'Hidden'}</td>
                <td className="muted">{c.lastUsedAt ? relativeTime(c.lastUsedAt) : 'Never'}</td>
                <td className="register__actions">
                  <button className="button button--small" onClick={() => setEditing(c)} aria-label={`Replace ${c.name}`}>
                    Replace
                  </button>
                  <button className="button button--small button--danger" onClick={() => setDeleting(c)} aria-label={`Delete ${c.name}`}>
                    Delete
                  </button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}

      {editing && <CredentialDialog existing={editing === 'new' ? null : editing} onClose={() => setEditing(null)} />}
      {deleting && (
        <ConfirmDialog
          title={`Delete ${deleting.name}?`}
          body="Tasks can't use it after this. Workflows that use it must be changed first."
          confirm="Delete credential"
          cancel="Keep it"
          onConfirm={() => remove.mutate(deleting.id)}
          onCancel={() => setDeleting(null)}
        />
      )}
    </div>
  );
}

type Draft = { type: CredentialType; name: string; token: string; headerName: string; value: string; username: string; password: string };

function CredentialDialog({ existing, onClose }: { existing: Credential | null; onClose: () => void }) {
  const queryClient = useQueryClient();
  const [draft, setDraft] = useState<Draft>({
    type: existing?.type ?? 'bearer',
    name: existing?.name ?? '',
    token: '',
    // The header name and username are not secret, and the hint carries them: prefill to save retyping.
    headerName: existing?.type === 'header' ? existing.hint.split(' ')[0]! : '',
    value: '',
    username: existing?.type === 'basic' ? existing.hint : '',
    password: '',
  });
  const [errors, setErrors] = useState<Record<string, string>>({});
  const set = (patch: Partial<Draft>) => setDraft((d) => ({ ...d, ...patch }));

  const save = useMutation({
    mutationFn: (input: CredentialInput) => (existing ? replaceCredential(existing.id, input) : createCredential(input)),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: credentialsKey });
      onClose();
    },
    onError: (err) => {
      if (err instanceof ApiError && err.code === 'CREDENTIAL_NAME_TAKEN') setErrors({ name: err.message });
      else if (err instanceof ApiError && Array.isArray(err.details)) setErrors(Object.fromEntries((err.details as { path: string; message: string }[]).map((d) => [d.path, d.message])));
    },
  });

  function submit(e: React.FormEvent) {
    e.preventDefault();
    // The server's own schema, run here first: same rules, same messages, no round trip.
    const parsed = CredentialInputSchema.safeParse(draft);
    if (!parsed.success) {
      setErrors(Object.fromEntries(parsed.error.issues.map((i) => [i.path.join('.'), i.message])));
      return;
    }
    setErrors({});
    save.mutate(parsed.data);
  }

  return (
    <Dialog title={existing ? `Replace ${existing.name}` : 'New credential'} onClose={onClose}>
      <form className="dialog__body" onSubmit={submit} noValidate>
        {existing && <p className="muted">Enter the new secret. Workflows that use this credential send the new one from their next run.</p>}
        <fieldset className="choice">
          <legend className="field__label">How the service expects it</legend>
          {(Object.keys(CREDENTIAL_TYPE_WORDS) as CredentialType[]).map((t) => (
            <label key={t} className="choice__option">
              <input type="radio" name="type" value={t} checked={draft.type === t} onChange={() => set({ type: t })} />
              {CREDENTIAL_TYPE_WORDS[t]}
            </label>
          ))}
        </fieldset>
        <Field label="Name" hint="For you, for example Stripe live key." error={errors.name}>
          {(id) => <input id={id} className="input" value={draft.name} onChange={(e) => set({ name: e.target.value })} aria-invalid={errors.name ? true : undefined} autoFocus />}
        </Field>
        {draft.type === 'bearer' && (
          <Field label="Token" hint="Sent as Authorization: Bearer <token>." error={errors.token}>
            {(id) => <SecretInput id={id} value={draft.token} onChange={(token) => set({ token })} invalid={!!errors.token} />}
          </Field>
        )}
        {draft.type === 'header' && (
          <>
            <Field label="Header name" hint="For example X-API-Key." error={errors.headerName}>
              {(id) => <input id={id} className="input input--code" spellCheck={false} value={draft.headerName} onChange={(e) => set({ headerName: e.target.value })} aria-invalid={errors.headerName ? true : undefined} />}
            </Field>
            <Field label="Value" error={errors.value}>
              {(id) => <SecretInput id={id} value={draft.value} onChange={(value) => set({ value })} invalid={!!errors.value} />}
            </Field>
          </>
        )}
        {draft.type === 'basic' && (
          <>
            <Field label="Username" error={errors.username}>
              {(id) => <input id={id} className="input" autoComplete="off" value={draft.username} onChange={(e) => set({ username: e.target.value })} aria-invalid={errors.username ? true : undefined} />}
            </Field>
            <Field label="Password" error={errors.password}>
              {(id) => <SecretInput id={id} value={draft.password} onChange={(password) => set({ password })} invalid={!!errors.password} />}
            </Field>
          </>
        )}
        {save.isError && !(save.error instanceof ApiError && (save.error.code === 'CREDENTIAL_NAME_TAKEN' || Array.isArray(save.error.details))) && (
          <p className="field__error">{errorMessage(save.error)}</p>
        )}
        <div className="dialog__actions">
          <button type="button" className="button" onClick={onClose}>
            Cancel
          </button>
          <button className="button button--primary" disabled={save.isPending}>
            {save.isPending ? 'Saving…' : existing ? 'Replace secret' : 'Save credential'}
          </button>
        </div>
      </form>
    </Dialog>
  );
}

/**
 * type=password hides the secret from people looking over a shoulder; autocomplete="new-password" stops the
 * browser from offering to save it as the user's FlowForge password (it isn't one).
 */
function SecretInput({ id, value, onChange, invalid }: { id: string; value: string; onChange: (v: string) => void; invalid: boolean }) {
  return (
    <input
      id={id}
      className="input input--code"
      type="password"
      autoComplete="new-password"
      spellCheck={false}
      value={value}
      onChange={(e) => onChange(e.target.value)}
      aria-invalid={invalid ? true : undefined}
    />
  );
}
