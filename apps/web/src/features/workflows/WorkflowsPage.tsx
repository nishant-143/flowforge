import { useInfiniteQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { Link, useNavigate } from 'react-router';
import { createWorkflow, listWorkflows } from '../../api/endpoints';
import { ErrorNotice } from '../../components/ErrorNotice';
import { Lamp, STATE_WORDS } from '../../components/Lamp';
import { relativeTime } from '../../lib/format';
import { useDebounced } from '../../lib/use-debounced';

export function WorkflowsPage() {
  const [search, setSearch] = useState('');
  const term = useDebounced(search.trim());
  const navigate = useNavigate();
  const queryClient = useQueryClient();

  // Keyset pagination (docs/WORKFLOWS.md): each page hands us the cursor for the next.
  const query = useInfiniteQuery({
    queryKey: ['workflows', { search: term }],
    queryFn: ({ pageParam }) => listWorkflows({ search: term, cursor: pageParam }),
    initialPageParam: null as string | null,
    getNextPageParam: (last) => last.nextCursor,
  });

  const create = useMutation({
    mutationFn: () => createWorkflow('Untitled workflow'),
    onSuccess: (workflow) => {
      void queryClient.invalidateQueries({ queryKey: ['workflows'] });
      navigate(`/workflows/${workflow.id}`);
    },
  });

  const items = query.data?.pages.flatMap((p) => p.items) ?? [];
  const isEmpty = query.isSuccess && items.length === 0;

  return (
    <div className="page">
      <header className="page__header">
        <h1 className="page__title heading">Workflows</h1>
        <input
          className="input register__search"
          type="search"
          placeholder="Search by name"
          aria-label="Search workflows by name"
          value={search}
          onChange={(e) => setSearch(e.target.value)}
        />
        <button className="button button--primary" onClick={() => create.mutate()} disabled={create.isPending}>
          {create.isPending ? 'Creating…' : 'New workflow'}
        </button>
      </header>

      {create.isError && <ErrorNotice error={create.error} />}
      {query.isError && <ErrorNotice error={query.error} onRetry={() => void query.refetch()} />}

      {isEmpty && !term && (
        <section className="register-empty">
          <h2 className="heading register-empty__title">No workflows yet</h2>
          <p>A workflow is a set of tasks that run in order: call an API, reshape what it returns, log the result. Tasks that don't depend on each other run at the same time.</p>
          <button className="button button--primary" onClick={() => create.mutate()} disabled={create.isPending}>
            Create your first workflow
          </button>
        </section>
      )}
      {isEmpty && term && <p className="muted">No workflows match “{term}”.</p>}

      {items.length > 0 && (
        <table className="register">
          <thead>
            <tr>
              <th scope="col">
                <span className="visually-hidden">Last run</span>
              </th>
              <th scope="col">Name</th>
              <th scope="col">Version</th>
              <th scope="col">Last run</th>
              <th scope="col">Edited</th>
            </tr>
          </thead>
          <tbody>
            {items.map((w) => (
              <tr key={w.id}>
                <td className="register__lamp">{w.lastRun ? <Lamp state={w.lastRun.status} /> : <Lamp state="pending" />}</td>
                <td>
                  <Link className="register__name" to={`/workflows/${w.id}`}>
                    {w.name}
                  </Link>
                  {w.description && <p className="register__description">{w.description}</p>}
                </td>
                <td>{w.currentVersion > 0 ? `v${w.currentVersion}` : <span className="muted">Not saved</span>}</td>
                <td>
                  {w.lastRun ? (
                    <Link to={`/runs/${w.lastRun.id}`} className="register__run">
                      {STATE_WORDS[w.lastRun.status]} <span className="muted">{relativeTime(w.lastRun.createdAt)}</span>
                    </Link>
                  ) : (
                    <span className="muted">Never run</span>
                  )}
                </td>
                <td className="muted">{relativeTime(w.updatedAt)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}

      {query.hasNextPage && (
        <button className="button register__more" onClick={() => void query.fetchNextPage()} disabled={query.isFetchingNextPage}>
          {query.isFetchingNextPage ? 'Loading…' : 'Show more'}
        </button>
      )}
    </div>
  );
}
