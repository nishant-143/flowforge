import { clearSession, sessionStore, setSession } from './session';
import type { User } from './types';

/** Every non-2xx response becomes an ApiError carrying the server's { error: { code, message, details } }. */
export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly details?: unknown,
  ) {
    super(message);
    this.name = 'ApiError';
  }
}

export interface RequestOptions {
  method?: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
  body?: unknown;
  headers?: Record<string, string>;
  signal?: AbortSignal;
  /** false for login/register/refresh: no token, and a 401 means "wrong password", not "refresh". */
  auth?: boolean;
}

export interface ApiResponse<T> {
  data: T;
  response: Response;
}

/**
 * Runs `fn` while holding a lock shared by every tab of this origin (Web Locks API).
 * Why: all tabs share ONE refresh cookie. Refresh tokens are single-use (rotation + reuse detection,
 * see docs/AUTH.md). If two tabs refreshed at the same instant with the same cookie, the second
 * would present an already-rotated token → the server sees "reuse", revokes the whole family and
 * signs the user out everywhere. Holding a cross-tab lock makes the second tab wait; by the time it
 * sends its request the browser has stored the NEW cookie from the first tab's response.
 */
export type CrossTabLock = <T>(fn: () => Promise<T>) => Promise<T>;
const webLock: CrossTabLock = (fn) =>
  typeof navigator !== 'undefined' && navigator.locks ? navigator.locks.request('flowforge-refresh', fn) : fn();

export interface ApiClientOptions {
  fetch?: typeof fetch;
  lock?: CrossTabLock;
}

export function createApiClient({ fetch: fetchImpl = (...args) => globalThis.fetch(...args), lock = webLock }: ApiClientOptions = {}) {
  /**
   * SINGLE-FLIGHT refresh. Ten requests failing with 401 at once (e.g. after the laptop wakes up, when
   * every query refetches) must cause ONE refresh, not ten: rotation would turn the extra nine into
   * "reuse" and log the user out. The first caller creates the promise; everyone else awaits the same one.
   */
  let inFlightRefresh: Promise<string> | null = null;

  function refresh(): Promise<string> {
    inFlightRefresh ??= lock(async () => {
      const res = await fetchImpl('/api/auth/refresh', { method: 'POST', credentials: 'same-origin' });
      if (!res.ok) {
        clearSession();
        throw await toApiError(res);
      }
      const body = (await res.json()) as { accessToken: string; user: User };
      setSession(body.accessToken, body.user);
      return body.accessToken;
    }).finally(() => {
      inFlightRefresh = null;
    });
    return inFlightRefresh;
  }

  async function send(path: string, opts: RequestOptions, token: string | null): Promise<Response> {
    const headers: Record<string, string> = { Accept: 'application/json', ...opts.headers };
    if (opts.body !== undefined) headers['Content-Type'] = 'application/json';
    if (token) headers.Authorization = `Bearer ${token}`;
    return fetchImpl(path, {
      method: opts.method ?? 'GET',
      headers,
      body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
      signal: opts.signal,
      credentials: 'same-origin',
    });
  }

  async function request<T>(path: string, opts: RequestOptions = {}): Promise<ApiResponse<T>> {
    const useAuth = opts.auth !== false;
    const tokenUsed = useAuth ? sessionStore.getState().accessToken : null;
    let res = await send(path, opts, tokenUsed);

    if (res.status === 401 && useAuth) {
      // If another request already refreshed while ours was in flight, just retry with the new token.
      const current = sessionStore.getState().accessToken;
      const token = current && current !== tokenUsed ? current : await refresh();
      res = await send(path, opts, token); // retry ONCE; a second 401 is a real answer
    }
    if (!res.ok) throw await toApiError(res);
    const data = (res.status === 204 || res.status === 304 ? undefined : await res.json()) as T;
    return { data, response: res };
  }

  return { request, refresh };
}

async function toApiError(res: Response): Promise<ApiError> {
  try {
    const body = (await res.json()) as { error?: { code?: string; message?: string; details?: unknown } };
    return new ApiError(res.status, body.error?.code ?? 'HTTP_ERROR', body.error?.message ?? res.statusText, body.error?.details);
  } catch {
    return new ApiError(res.status, 'HTTP_ERROR', res.statusText || `Request failed (${res.status})`);
  }
}

export type ApiClient = ReturnType<typeof createApiClient>;
/** The app-wide instance. Tests create their own with a fake fetch. */
export const api = createApiClient();
