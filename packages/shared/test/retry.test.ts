import { describe, expect, it } from 'vitest';
import { computeRetryDelay, MAX_RETRY_DELAY_MS } from '../src/retry.js';

const exp = { maxAttempts: 5, backoff: 'exponential' as const, initialDelayMs: 1000 };

describe('computeRetryDelay', () => {
  it('doubles per attempt (shown at the top of the jitter range, random = 1)', () => {
    expect([1, 2, 3, 4].map((a) => computeRetryDelay(exp, a, 1))).toEqual([1000, 2000, 4000, 8000]);
  });

  it('equal jitter: never below half the delay, never above it', () => {
    expect(computeRetryDelay(exp, 3, 0)).toBe(2000);
    expect(computeRetryDelay(exp, 3, 1)).toBe(4000);
    for (let i = 0; i < 1000; i++) {
      const d = computeRetryDelay(exp, 3);
      expect(d).toBeGreaterThanOrEqual(2000);
      expect(d).toBeLessThanOrEqual(4000);
    }
  });

  it('jitter actually spreads simultaneous retries out', () => {
    const delays = new Set(Array.from({ length: 200 }, () => computeRetryDelay(exp, 4)));
    expect(delays.size).toBeGreaterThan(150);
  });

  it('fixed backoff does not grow', () => {
    const fixed = { ...exp, backoff: 'fixed' as const };
    expect([1, 5, 9].map((a) => computeRetryDelay(fixed, a, 1))).toEqual([1000, 1000, 1000]);
  });

  it('caps runaway exponential growth', () => {
    expect(computeRetryDelay(exp, 30, 1)).toBe(MAX_RETRY_DELAY_MS);
  });

  it('honours a server-provided Retry-After as a minimum', () => {
    expect(computeRetryDelay(exp, 1, 0, 5000)).toBe(5000);
    expect(computeRetryDelay(exp, 4, 1, 100)).toBe(8000); // our backoff already longer
  });
});
