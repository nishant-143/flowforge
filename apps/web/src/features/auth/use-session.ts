import { useStore } from 'zustand';
import { sessionStore, type SessionState } from '../../api/session';

export const useSession = <T,>(selector: (s: SessionState) => T): T => useStore(sessionStore, selector);
