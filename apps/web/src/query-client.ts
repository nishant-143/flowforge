import { QueryClient } from '@tanstack/react-query';
import { ApiError } from './api/client';

/**
 * SERVER state cache. Every piece of server data has one key (['workflow', id], ['run', id], …);
 * components ask for a key and TanStack Query handles fetching, de-duplicating identical requests,
 * caching, background refetching and loading/error states.
 */
export const queryClient = new QueryClient({
  defaultOptions: {
    queries: {
      staleTime: 10_000,
      // Retrying a 4xx can't help (404 stays 404; 401 was already refreshed by the API client).
      retry: (failures, error) => !(error instanceof ApiError && error.status < 500) && failures < 2,
    },
  },
});
