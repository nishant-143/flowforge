import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiError, createApiClient, type CrossTabLock } from '../src/api/client';
import { clearSession, sessionStore, setSession } from '../src/api/session';

const user = { id: 'u1', email: 'a@example.com', name: 'A' };
const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
const authOf = (init?: RequestInit) => (init?.headers as Record<string, string> | undefined)?.Authorization;

/**
 * A fake server: `/api/auth/refresh` issues token-N (counting calls, optionally slowly); every other
 * path answers 200 only for the CURRENT token and 401 for anything else — like an expired JWT.
 */
function fakeServer(opts: { refreshDelayMs?: number; refreshFails?: boolean } = {}) {
  let valid = 'token-0';
  let refreshes = 0;
  const fetch = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
    if (String(url) === '/api/auth/refresh') {
      refreshes++;
      await new Promise((r) => setTimeout(r, opts.refreshDelayMs ?? 0));
      if (opts.refreshFails) return json(401, { error: { code: 'INVALID_REFRESH_TOKEN', message: 'Session expired' } });
      valid = `token-${refreshes}`;
      return json(200, { accessToken: valid, user });
    }
    return authOf(init) === `Bearer ${valid}` ? json(200, { ok: true, path: String(url) }) : json(401, { error: { code: 'UNAUTHORIZED', message: 'Expired' } });
  });
  return { fetch: fetch as unknown as typeof globalThis.fetch, calls: fetch, refreshCount: () => refreshes, expire: () => (valid = 'nobody-has-this') };
}

beforeEach(() => clearSession());

describe('access token refresh', () => {
  it('sends the in-memory access token', async () => {
    const server = fakeServer();
    setSession('token-0', user);
    const api = createApiClient({ fetch: server.fetch });
    await api.request('/api/workflows');
    expect(authOf(server.calls.mock.calls[0]![1])).toBe('Bearer token-0');
  });

  it('SINGLE-FLIGHT: five requests failing with 401 at once cause ONE refresh, and all succeed', async () => {
    const server = fakeServer({ refreshDelayMs: 30 });
    setSession('stale', user);
    const api = createApiClient({ fetch: server.fetch });

    const results = await Promise.all([1, 2, 3, 4, 5].map((i) => api.request<{ path: string }>(`/api/x/${i}`)));

    expect(server.refreshCount()).toBe(1);
    expect(results.map((r) => r.data.path)).toEqual(['/api/x/1', '/api/x/2', '/api/x/3', '/api/x/4', '/api/x/5']);
    expect(sessionStore.getState().accessToken).toBe('token-1');
  });

  it('a 401 for a token that was ALREADY replaced retries with the new token instead of refreshing again', async () => {
    const server = fakeServer();
    setSession('stale', user);
    const api = createApiClient({ fetch: server.fetch });
    await api.request('/api/a'); // refresh #1 → token-1
    // Simulate a request that left with the stale token before the refresh finished:
    sessionStore.setState({ accessToken: 'stale' });
    const slow = api.request('/api/b');
    sessionStore.setState({ accessToken: 'token-1' }); // …and the refresh landed meanwhile
    await slow;
    expect(server.refreshCount()).toBe(1);
  });

  it('a failed refresh ends the session and surfaces the error', async () => {
    const server = fakeServer({ refreshFails: true });
    setSession('stale', user);
    const api = createApiClient({ fetch: server.fetch });
    await expect(api.request('/api/x')).rejects.toMatchObject({ status: 401, code: 'INVALID_REFRESH_TOKEN' });
    expect(sessionStore.getState()).toMatchObject({ status: 'signed-out', accessToken: null });
  });

  it('retries only once: a second 401 after refreshing is a real answer', async () => {
    const fetch = vi.fn(async (url: string | URL | Request) =>
      String(url) === '/api/auth/refresh' ? json(200, { accessToken: 'fresh', user }) : json(401, { error: { code: 'UNAUTHORIZED', message: 'no' } }),
    );
    setSession('stale', user);
    const api = createApiClient({ fetch: fetch as unknown as typeof globalThis.fetch });
    await expect(api.request('/api/x')).rejects.toBeInstanceOf(ApiError);
    expect(fetch.mock.calls.filter(([u]) => String(u) === '/api/x')).toHaveLength(2); // original + one retry
  });

  it('does not refresh for unauthenticated calls (a 401 from /login means "wrong password")', async () => {
    const fetch = vi.fn(async () => json(401, { error: { code: 'INVALID_CREDENTIALS', message: 'Email or password is incorrect' } }));
    const api = createApiClient({ fetch: fetch as unknown as typeof globalThis.fetch });
    await expect(api.request('/api/auth/login', { method: 'POST', body: {}, auth: false })).rejects.toMatchObject({ message: 'Email or password is incorrect' });
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it('runs the refresh inside the cross-tab lock', async () => {
    const server = fakeServer();
    const held: string[] = [];
    const lock: CrossTabLock = async (fn) => {
      held.push('acquire');
      try {
        return await fn();
      } finally {
        held.push('release');
      }
    };
    setSession('stale', user);
    await createApiClient({ fetch: server.fetch, lock }).request('/api/x');
    expect(held).toEqual(['acquire', 'release']);
  });
});
