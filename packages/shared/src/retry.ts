import type { RetryPolicy } from './workflow.js';

/** Upper bound for any single wait, so exponential growth can't schedule a retry days away. */
export const MAX_RETRY_DELAY_MS = 10 * 60 * 1000;

/**
 * How long to wait before the NEXT attempt, after attempt number `failedAttempt` (1-based) failed.
 *
 *  fixed:        initialDelayMs every time
 *  exponential:  initialDelayMs × 2^(failedAttempt-1)   → 1s, 2s, 4s, 8s, …  (capped)
 *
 * JITTER ("equal jitter"): the result is a random value in [delay/2, delay].
 * Why: if 500 tasks fail at the same moment because a downstream API blipped, deterministic backoff
 * makes all 500 retry at the SAME moment again — a "thundering herd" that can knock the API over a
 * second time. Randomising spreads them out. Equal jitter keeps a guaranteed minimum wait (delay/2),
 * unlike "full jitter" ([0, delay]) which can retry almost immediately.
 *
 * `retryAfterMs`: if the server told us when to come back (HTTP Retry-After), never retry earlier.
 * `random` is injected (defaults to Math.random) so tests are deterministic.
 */
export function computeRetryDelay(
  policy: RetryPolicy,
  failedAttempt: number,
  random: number = Math.random(),
  retryAfterMs?: number,
): number {
  const base = policy.backoff === 'fixed' ? policy.initialDelayMs : policy.initialDelayMs * 2 ** (failedAttempt - 1);
  const capped = Math.min(base, MAX_RETRY_DELAY_MS);
  const jittered = capped / 2 + random * (capped / 2);
  const serverMinimum = Math.min(retryAfterMs ?? 0, MAX_RETRY_DELAY_MS);
  return Math.round(Math.max(jittered, serverMinimum));
}
