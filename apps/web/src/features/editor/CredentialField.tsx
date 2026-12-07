import { useQuery } from '@tanstack/react-query';
import { Link } from 'react-router';
import { listCredentials } from '../../api/endpoints';
import { Field } from '../../components/Field';
import { credentialEffect, credentialsKey } from '../credentials/CredentialsPage';

/** Choose which stored credential an HTTP task sends. The task stores only the id, never the secret. */
export function CredentialField({ value, onChange }: { value: string | undefined; onChange: (id: string | undefined) => void }) {
  const query = useQuery({ queryKey: credentialsKey, queryFn: listCredentials });
  const list = query.data ?? [];
  const selected = list.find((c) => c.id === value);
  // A saved definition can point at a credential that was since deleted: say so rather than showing "None".
  const missing = value !== undefined && query.isSuccess && !selected;

  return (
    <Field
      label="Credential"
      error={missing ? 'This credential no longer exists. Choose another one.' : null}
      hint={selected ? credentialEffect(selected) : list.length === 0 && query.isSuccess ? undefined : 'Signs the request in to the service.'}
    >
      {(id) => (
        <>
          <select id={id} className="input" value={value ?? ''} onChange={(e) => onChange(e.target.value || undefined)} aria-invalid={missing ? true : undefined}>
            <option value="">None</option>
            {missing && <option value={value}>Deleted credential</option>}
            {list.map((c) => (
              <option key={c.id} value={c.id}>
                {c.name}
              </option>
            ))}
          </select>
          {list.length === 0 && query.isSuccess && (
            <span className="field__hint">
              No credentials yet. <Link to="/credentials">Add one</Link>, then choose it here.
            </span>
          )}
        </>
      )}
    </Field>
  );
}
