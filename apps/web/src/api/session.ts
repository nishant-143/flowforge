import { createStore } from 'zustand/vanilla';
import type { User } from './types';

/**
 * Who is signed in. Lives OUTSIDE React (a vanilla Zustand store) because the API client — plain
 * TypeScript, no hooks — must read and replace the access token too. Components subscribe with
 * `useSession` (src/features/auth/use-session.ts).
 *
 * The access token is held in MEMORY only: not localStorage (any XSS could read it), not a cookie.
 * A page reload loses it; `restoreSession()` gets a new one from the httpOnly refresh cookie.
 */
export interface SessionState {
  status: 'unknown' | 'signed-in' | 'signed-out';
  accessToken: string | null;
  user: User | null;
}

export const sessionStore = createStore<SessionState>(() => ({ status: 'unknown', accessToken: null, user: null }));

export const setSession = (accessToken: string, user: User) => sessionStore.setState({ status: 'signed-in', accessToken, user });
export const clearSession = () => sessionStore.setState({ status: 'signed-out', accessToken: null, user: null });
