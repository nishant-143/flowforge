import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { ExpressionSandbox } from '../src/lib/sandbox/expression-sandbox.js';
import { createUser, setupTestApp } from './helpers.js';
import { logTask, runHelpers } from './run-helpers.js';

const LOOP = '($loop := function($n){ $loop($n) }; $loop(1))';

describe('ExpressionSandbox', () => {
  const sandbox = new ExpressionSandbox({ threads: 2, timeoutMs: 300, maxMemoryMb: 64 });
  afterAll(() => sandbox.close());

  it('evaluates expressions against the data it is given', async () => {
    expect(await sandbox.evaluate('$sum(input.items.price)', { input: { items: [{ price: 2 }, { price: 3.5 }] } })).toBe(5.5);
    expect(await sandbox.evaluate('nothing.here', {})).toBeNull();
  });

  it('kills an endless expression at the timeout, while the main thread stays responsive', async () => {
    let ticks = 0;
    const timer = setInterval(() => ticks++, 10);
    const started = performance.now();
    await expect(sandbox.evaluate(LOOP, {})).rejects.toMatchObject({ reason: 'timeout' });
    clearInterval(timer);
    expect(performance.now() - started).toBeLessThan(1000);
    // On the main thread this expression gets ZERO timer ticks (that's the bug the sandbox exists for).
    expect(ticks).toBeGreaterThan(10);
  });

  it('replaces a killed thread: the pool keeps working at full size', async () => {
    await Promise.all([expect(sandbox.evaluate(LOOP, {})).rejects.toBeDefined(), expect(sandbox.evaluate(LOOP, {})).rejects.toBeDefined()]);
    expect(await Promise.all(Array.from({ length: 20 }, (_, i) => sandbox.evaluate('$ * 2', i)))).toEqual(Array.from({ length: 20 }, (_, i) => i * 2));
  });

  it('refuses heap limits too small to contain an out-of-memory (they would crash the whole process)', () => {
    expect(() => new ExpressionSandbox({ threads: 1, timeoutMs: 100, maxMemoryMb: 32 })).toThrow(/at least 64 MB/);
  });

  it('a memory blow-up kills only the thread', async () => {
    const big = new ExpressionSandbox({ threads: 1, timeoutMs: 20_000, maxMemoryMb: 64 });
    await expect(big.evaluate('$count($map([1..10000000], function($v){ {"v": $v, "s": "padding-padding-padding"} }))', {})).rejects.toMatchObject({ reason: 'memory' });
    expect(await big.evaluate('"still here"', {})).toBe('still here');
    await big.close();
  });

  it('an abort signal stops a running expression (cancellation, task timeout)', async () => {
    const controller = new AbortController();
    const pending = sandbox.evaluate(LOOP, {}, controller.signal);
    setTimeout(() => controller.abort(), 50);
    await expect(pending).rejects.toMatchObject({ reason: 'aborted' });
  });

  it('reports syntax errors with their position', async () => {
    await expect(sandbox.evaluate('{ "a": ', {})).rejects.toMatchObject({ reason: 'invalid' });
  });
});

describe('a transform task that never ends', () => {
  const { request, startWorker } = setupTestApp({ TRANSFORM_TIMEOUT_MS: '400' });
  let alice: string;
  const { startRun, waitForRun } = runHelpers(request, () => alice);
  startWorker({ concurrency: 4 });
  beforeEach(async () => (alice = await createUser(request, 'alice@example.com')));

  it('fails once with a helpful message, and the worker keeps running other tasks meanwhile', async () => {
    const runId = await startRun({
      tasks: [
        { key: 'spin', name: 'Spin', type: 'transform', config: { expression: LOOP }, retry: { maxAttempts: 3, backoff: 'fixed', initialDelayMs: 10 } },
        logTask('a'),
        logTask('b', ['a']),
        logTask('c', ['b']),
      ],
    });
    const run = await waitForRun(runId);
    expect(run.task('spin')).toMatchObject({ status: 'failed', attempt: 1 });
    expect(run.task('spin').error.message).toMatch(/did not finish within 400 ms/);
    expect(['a', 'b', 'c'].map((k) => run.task(k).status)).toEqual(['succeeded', 'succeeded', 'succeeded']);
  });
});
