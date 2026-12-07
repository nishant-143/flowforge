import { useQueryClient } from '@tanstack/react-query';
import { useEffect, useRef, useState } from 'react';
import { api } from '../../api/client';
import { sessionStore } from '../../api/session';
import { TERMINAL_RUN_EVENTS, type RunDetail, type RunEvent } from '../../api/types';
import { openEventStream, type StreamStatus } from '../../lib/sse';
import { applyRunEvent } from './run-state';

export const runKey = (runId: string) => ['run', runId] as const;
export const runEventsKey = (runId: string) => ['run-events', runId] as const;

/**
 * Live updates for one run, written STRAIGHT INTO the TanStack Query cache:
 *   ['run', id]         ← each event folded in with applyRunEvent (the diagram re-colours)
 *   ['run-events', id]  ← the event log itself (the timeline panel)
 * Components don't know a stream exists; they read the cache as usual. One source of truth.
 *
 * The stream replays from seq 0 (the timeline needs the whole history). Events the snapshot already
 * reflects are ignored by applyRunEvent's seq check — the "snapshot + stream" overlap made safe.
 *
 * `epoch` reopens the stream after it ended (a resumed run produces new events).
 */
export function useRunStream(runId: string, epoch: number): StreamStatus {
  const queryClient = useQueryClient();
  const [status, setStatus] = useState<StreamStatus>('connecting');
  const refetchTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    const have = queryClient.getQueryData<RunEvent[]>(runEventsKey(runId)) ?? [];
    // Outputs and full errors aren't in events (they can be 1 MiB). Refresh the snapshot when a task
    // finishes — at most once a second, so a 30-task fan-out costs a handful of requests, not 30.
    const scheduleRefetch = () => {
      refetchTimer.current ??= setTimeout(() => {
        refetchTimer.current = null;
        void queryClient.invalidateQueries({ queryKey: runKey(runId) });
      }, 1000);
    };

    const stream = openEventStream<RunEvent>({
      url: `/api/runs/${runId}/stream`,
      after: have.at(-1)?.seq ?? 0,
      getToken: () => sessionStore.getState().accessToken,
      refresh: api.refresh,
      isFinal: (e) => TERMINAL_RUN_EVENTS.has(e.type),
      onStatus: setStatus,
      onEvent: (event) => {
        queryClient.setQueryData<RunEvent[]>(runEventsKey(runId), (old = []) => (old.at(-1) && old.at(-1)!.seq >= event.seq ? old : [...old, event]));
        queryClient.setQueryData<RunDetail>(runKey(runId), (old) => (old ? applyRunEvent(old, event) : old));
        if (event.type === 'task.succeeded' || event.type === 'task.failed' || TERMINAL_RUN_EVENTS.has(event.type)) scheduleRefetch();
      },
    });
    return () => {
      stream.close();
      if (refetchTimer.current) clearTimeout(refetchTimer.current);
      refetchTimer.current = null;
    };
  }, [runId, epoch, queryClient]);

  return status;
}
