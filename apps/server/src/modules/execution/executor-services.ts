import type { Env } from '../../config/env.js';
import { NetworkPolicy } from '../../lib/net/network-policy.js';
import { createSafeHttp } from '../../lib/net/safe-http.js';
import { ExpressionSandbox } from '../../lib/sandbox/expression-sandbox.js';
import type { ExecutorServices } from './executors/types.js';

/** Built once per worker process (and once per test file); closed on shutdown. */
export function createExecutorServices(env: Env): ExecutorServices & { close(): Promise<void> } {
  const http = createSafeHttp(new NetworkPolicy(env.HTTP_TASK_ALLOWED_CIDRS));
  const sandbox = new ExpressionSandbox({ threads: env.TRANSFORM_THREADS, timeoutMs: env.TRANSFORM_TIMEOUT_MS, maxMemoryMb: env.TRANSFORM_MAX_MEMORY_MB });
  return { http, sandbox, close: async () => (await http.close(), await sandbox.close()) };
}
