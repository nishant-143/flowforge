import type { RunStatus } from '../api/types';
import type { LampState } from '../features/runs/run-state';

export const STATE_WORDS: Record<LampState | RunStatus, string> = {
  pending: 'Waiting',
  queued: 'Queued',
  running: 'Running',
  retrying: 'Waiting to retry',
  succeeded: 'Succeeded',
  failed: 'Failed',
  skipped: 'Skipped',
  cancelled: 'Cancelled',
};

/** Colour is never the only signal: the lamp carries an accessible name, and callers show words too. */
export function Lamp({ state, size, label }: { state: LampState | RunStatus; size?: number; label?: string }) {
  return (
    <span
      className={`lamp lamp--${state}`}
      role="img"
      aria-label={label ?? STATE_WORDS[state]}
      style={size ? ({ '--lamp-size': `${size}px` } as React.CSSProperties) : undefined}
    />
  );
}
