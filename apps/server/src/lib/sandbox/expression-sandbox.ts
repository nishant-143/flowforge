import { createRequire } from 'node:module';
import { Worker } from 'node:worker_threads';

/**
 * Runs JSONata expressions in worker threads that can be KILLED.
 *
 * JSONata is safe from code injection (no require, no fs, no network), but not from denial of service.
 * We measured on the main thread:
 *   ($loop := function($n){ $loop($n) }; $loop(1))   never returns, and the event loop got 0 timer
 *                                                      ticks while it ran
 * On a worker that means: heartbeats stop, the task timeout (a timer!) never fires, the reconciler declares
 * the task lost and retries it on ANOTHER worker, which hangs too. One saved expression, and the whole
 * fleet stalls: a "poison pill". No timer or AbortSignal in the same thread can interrupt synchronous code.
 *
 * A worker thread has its own V8 isolate and event loop. The main thread stays responsive, and
 * worker.terminate() stops the isolate even mid-loop. resourceLimits caps its heap: a $map that builds
 * 10 million objects kills the thread (ERR_WORKER_OUT_OF_MEMORY) instead of the process. (A bare [1..1e9]
 * never gets that far: JSONata itself refuses ranges over 10 million items.)
 *
 * Threads are POOLED: starting one costs tens of milliseconds, far more than a typical expression. A thread is
 * only replaced when it had to be terminated.
 */

export class ExpressionError extends Error {
  override name = 'ExpressionError';
  constructor(
    message: string,
    readonly reason: 'invalid' | 'failed' | 'timeout' | 'memory' | 'aborted',
    readonly position?: number,
  ) {
    super(message);
  }
}

/** 48 MB was the smallest that contained an OOM in our measurement; 64 leaves a margin. */
export const MIN_THREAD_MEMORY_MB = 64;

export interface SandboxOptions {
  threads: number;
  timeoutMs: number;
  maxMemoryMb: number;
}

interface Job {
  expression: string;
  data: unknown;
  signal?: AbortSignal;
  resolve: (value: unknown) => void;
  reject: (err: Error) => void;
}

// Plain CommonJS, evaluated as a string: no build step, and it works the same under node, tsx and vitest.
const WORKER_SOURCE = `
const { parentPort, workerData } = require('node:worker_threads');
const jsonata = require(workerData.jsonataPath);
parentPort.on('message', async ({ expression, data }) => {
  let compiled;
  try { compiled = jsonata(expression); }
  catch (e) { return parentPort.postMessage({ ok: false, reason: 'invalid', message: e.message, position: e.position }); }
  try {
    const value = await compiled.evaluate(data);
    // JSON round trip: JSONata results can contain functions and extra array properties that can't cross threads.
    parentPort.postMessage({ ok: true, value: value === undefined ? null : JSON.parse(JSON.stringify(value) ?? 'null') });
  } catch (e) {
    parentPort.postMessage({ ok: false, reason: 'failed', message: e.message, position: e.position });
  }
});
`;

class Slot {
  worker: Worker;
  busy = false;
  constructor(private readonly opts: SandboxOptions) {
    this.worker = this.spawn();
  }
  spawn(): Worker {
    const worker = new Worker(WORKER_SOURCE, {
      eval: true,
      workerData: { jsonataPath: createRequire(import.meta.url).resolve('jsonata') },
      resourceLimits: { maxOldGenerationSizeMb: this.opts.maxMemoryMb, maxYoungGenerationSizeMb: 16 },
    });
    worker.unref(); // an idle pool must not keep the process alive
    return worker;
  }
}

export class ExpressionSandbox {
  private readonly slots: Slot[];
  private readonly queue: Job[] = [];
  private closed = false;

  constructor(private readonly opts: SandboxOptions) {
    // MEASURED (Node 26, test/sandbox.test.ts history): with a thread heap of 16 or 32 MB, an expression that
    // exhausts it aborts the WHOLE PROCESS (V8 fatal OOM, node::OOMErrorHandler) instead of ending only the
    // thread with ERR_WORKER_OUT_OF_MEMORY; from 48 MB up the thread dies and the process survives. Below the
    // floor the "sandbox" would turn a user's expression into a worker crash, so refuse to start.
    if (opts.maxMemoryMb < MIN_THREAD_MEMORY_MB) throw new Error(`Transform threads need at least ${MIN_THREAD_MEMORY_MB} MB (got ${opts.maxMemoryMb})`);
    this.slots = Array.from({ length: opts.threads }, () => new Slot(opts));
  }

  evaluate(expression: string, data: unknown, signal?: AbortSignal): Promise<unknown> {
    if (this.closed) return Promise.reject(new Error('Sandbox is closed'));
    return new Promise((resolve, reject) => {
      this.queue.push({ expression, data, signal, resolve, reject });
      this.pump();
    });
  }

  async close(): Promise<void> {
    this.closed = true;
    await Promise.all(this.slots.map((s) => s.worker.terminate()));
  }

  private pump(): void {
    for (const slot of this.slots) {
      if (slot.busy) continue;
      const job = this.queue.shift();
      if (!job) return;
      if (job.signal?.aborted) {
        job.reject(new ExpressionError('Cancelled before it started', 'aborted'));
        continue;
      }
      this.run(slot, job);
    }
  }

  private run(slot: Slot, job: Job): void {
    slot.busy = true;
    const worker = slot.worker;
    let settled = false;

    const finish = (outcome: { value: unknown } | { error: Error }, kill: boolean) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      job.signal?.removeEventListener('abort', onAbort);
      worker.off('message', onMessage);
      worker.off('error', onError);
      worker.off('exit', onExit);
      if (kill || !this.isAlive(worker)) {
        // The only way to stop a busy isolate. Replace the thread so the pool keeps its size.
        void worker.terminate();
        if (!this.closed) slot.worker = slot.spawn();
      }
      slot.busy = false;
      if ('error' in outcome) job.reject(outcome.error);
      else job.resolve(outcome.value);
      this.pump();
    };

    const onMessage = (m: { ok: true; value: unknown } | { ok: false; reason: 'invalid' | 'failed'; message: string; position?: number }) =>
      m.ok ? finish({ value: m.value }, false) : finish({ error: new ExpressionError(m.message, m.reason, m.position) }, false);
    const onError = (err: Error & { code?: string }) =>
      finish(
        {
          error:
            err.code === 'ERR_WORKER_OUT_OF_MEMORY'
              ? new ExpressionError(`The expression used more than ${this.opts.maxMemoryMb} MB of memory. Check for very large ranges, or $map over them.`, 'memory')
              : new ExpressionError(err.message, 'failed'),
        },
        true,
      );
    const onExit = () => finish({ error: new ExpressionError('The expression stopped unexpectedly', 'failed') }, true);
    const onAbort = () => finish({ error: new ExpressionError('Cancelled', 'aborted') }, true);
    const timer = setTimeout(
      () =>
        finish(
          {
            error: new ExpressionError(
              `The expression did not finish within ${this.opts.timeoutMs} ms. Check for a function that calls itself without stopping, or a very large range.`,
              'timeout',
            ),
          },
          true,
        ),
      this.opts.timeoutMs,
    );

    worker.on('message', onMessage);
    worker.on('error', onError);
    worker.on('exit', onExit);
    job.signal?.addEventListener('abort', onAbort, { once: true });
    worker.postMessage({ expression: job.expression, data: job.data });
  }

  private isAlive(worker: Worker): boolean {
    return worker.threadId !== -1;
  }
}
