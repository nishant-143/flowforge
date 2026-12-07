import { renderTemplate, type TaskDefinition } from '@flowforge/shared';
import { TaskError, type Executor } from './types.js';

type HttpTask = Extract<TaskDefinition, { type: 'http' }>;

export const MAX_RESPONSE_BYTES = 1024 * 1024; // 1 MiB — outputs are stored in Postgres and passed downstream

export const httpExecutor: Executor<HttpTask> = async (task, ctx) => {
  // Render templates at execution time, when upstream outputs exist.
  const config = renderTemplate(task.config, ctx.template) as HttpTask['config'];

  let url: URL;
  try {
    url = new URL(String(config.url));
  } catch {
    throw new TaskError(`Invalid URL after rendering templates: ${String(config.url)}`);
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new TaskError(`Unsupported protocol ${url.protocol}`);
  // TODO(phase 8): SSRF protection — block private/loopback/link-local addresses and re-check on redirects.

  const headers = new Headers({
    'user-agent': 'FlowForge/0.1',
    // At-least-once delivery means this request MAY be sent twice (worker crash mid-request).
    // APIs that honour Idempotency-Key (Stripe, Adyen, …) will then apply it only once.
    'idempotency-key': `${ctx.runId}:${ctx.taskKey}`,
  });
  for (const [k, v] of Object.entries(config.headers ?? {})) headers.set(k, String(v));

  let body: string | undefined;
  if (config.body !== undefined && config.method !== 'GET') {
    body = typeof config.body === 'string' ? config.body : JSON.stringify(config.body);
    if (!headers.has('content-type') && typeof config.body !== 'string') headers.set('content-type', 'application/json');
  }

  let response: Response;
  try {
    response = await fetch(url, { method: config.method, headers, body, signal: ctx.signal });
  } catch (err) {
    if (ctx.signal.aborted) throw ctx.signal.reason;
    throw new TaskError(`Request failed: ${(err as Error).cause ? String((err as Error).cause) : (err as Error).message}`);
  }

  const text = await readLimited(response, MAX_RESPONSE_BYTES);
  const isJson = response.headers.get('content-type')?.includes('json') ?? false;
  let parsed: unknown = text;
  if (isJson && text.length > 0) {
    try {
      parsed = JSON.parse(text);
    } catch {
      /* keep raw text */
    }
  }
  const output = { status: response.status, headers: Object.fromEntries(response.headers), body: parsed };

  if (!response.ok) {
    throw new TaskError(`HTTP ${response.status} ${response.statusText}`, {
      status: response.status,
      body: typeof parsed === 'string' ? parsed.slice(0, 2000) : parsed,
    });
  }
  return output;
};

/** Stream the body and stop at `limit` bytes — `await res.text()` would buffer a 5 GB response first. */
async function readLimited(response: Response, limit: number): Promise<string> {
  if (!response.body) return '';
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > limit) {
      await reader.cancel();
      throw new TaskError(`Response body exceeds ${limit} bytes`);
    }
    chunks.push(value);
  }
  return new TextDecoder().decode(Buffer.concat(chunks));
}
