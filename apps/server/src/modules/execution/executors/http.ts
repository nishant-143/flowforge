import { renderTemplate, type CredentialSecret, type TaskDefinition } from '@flowforge/shared';
import { BlockedAddressError } from '../../../lib/net/network-policy.js';
import { TooManyRedirectsError } from '../../../lib/net/safe-http.js';
import { TaskError, type Executor } from './types.js';

type HttpTask = Extract<TaskDefinition, { type: 'http' }>;

export const MAX_RESPONSE_BYTES = 1024 * 1024; // 1 MiB — outputs are stored in Postgres and passed downstream

/**
 * Status codes worth retrying. 408 Request Timeout, 425 Too Early, 429 Too Many Requests, and 5xx
 * gateway/availability errors are typically transient. Other 4xx mean "your request is wrong" — it
 * will be just as wrong next time. (501 Not Implemented is a 5xx that is NOT transient.)
 */
const RETRYABLE_STATUS = new Set([408, 425, 429, 500, 502, 503, 504]);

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

  const headers = new Headers({
    'user-agent': 'FlowForge/0.1',
    // At-least-once delivery means this request MAY be sent twice (worker crash mid-request).
    // APIs that honour Idempotency-Key (Stripe, Adyen, …) will then apply it only once.
    'idempotency-key': `${ctx.runId}:${ctx.taskKey}`,
  });
  for (const [k, v] of Object.entries(config.headers ?? {})) headers.set(k, String(v));

  // Credential headers go on LAST so a header typed into the task (or produced by a template) can't
  // silently replace them. The secret is never rendered through templates, so it can't end up in a URL.
  const secrets: string[] = [];
  if (task.config.credentialId) {
    const credential = await ctx.getCredential(task.config.credentialId);
    const applied = credentialHeader(credential);
    headers.set(applied.name, applied.value);
    secrets.push(...applied.secrets);
  }
  const scrub = <T>(value: T): T => redact(value, secrets);

  let body: string | undefined;
  if (config.body !== undefined && config.method !== 'GET') {
    body = typeof config.body === 'string' ? config.body : JSON.stringify(config.body);
    if (!headers.has('content-type') && typeof config.body !== 'string') headers.set('content-type', 'application/json');
  }

  let response: Awaited<ReturnType<typeof ctx.http.request>>;
  try {
    // No redirects when a credential is attached. fetch strips Authorization on cross-origin redirects,
    // but NOT custom headers such as X-API-Key: a redirect to another host would hand it the secret.
    response = await ctx.http.request(url, { method: config.method, headers, body, signal: ctx.signal }, { followRedirects: secrets.length === 0 });
  } catch (err) {
    if (ctx.signal.aborted) throw ctx.signal.reason;
    if (err instanceof BlockedAddressError) throw new TaskError(err.message, { host: err.host, address: err.address }, false);
    if (err instanceof TooManyRedirectsError) throw new TaskError(err.message, {}, false);
    // DNS failure, connection refused/reset, TLS error… usually transient → retryable.
    throw new TaskError(scrub(`Request failed: ${(err as Error).cause ? String((err as Error).cause) : (err as Error).message}`), {}, true);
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
  // Outputs are stored, shown in the UI and passed to downstream tasks. If the server ECHOES the request
  // (debug endpoints, httpbin, some error pages), the secret would leak into all three. Same idea as
  // GitHub Actions masking secrets in logs.
  const output = scrub({ status: response.status, headers: Object.fromEntries(response.headers), body: parsed });

  if (secrets.length > 0 && response.status >= 300 && response.status < 400) {
    throw new TaskError(`The server redirected to ${response.headers.get('location') ?? 'another URL'}. Requests with a credential don't follow redirects; use the final URL.`, {
      status: response.status,
    });
  }

  if (!response.ok) {
    const retryAfterMs = parseRetryAfter(response.headers.get('retry-after'));
    throw new TaskError(
      `HTTP ${response.status} ${response.statusText}`,
      {
        status: response.status,
        body: scrub(typeof parsed === 'string' ? parsed.slice(0, 2000) : parsed),
        ...(retryAfterMs !== undefined && { retryAfterMs }),
      },
      RETRYABLE_STATUS.has(response.status),
    );
  }
  return output;
};

/** Stream the body and stop at `limit` bytes — `await res.text()` would buffer a 5 GB response first. */
async function readLimited(response: { body: { getReader(): ReadableStreamDefaultReader<Uint8Array> } | null }, limit: number): Promise<string> {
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

/** Retry-After is either delta-seconds ("120") or an HTTP date ("Wed, 21 Oct 2026 07:28:00 GMT"). */
export function parseRetryAfter(value: string | null): number | undefined {
  if (!value) return undefined;
  if (/^\d+$/.test(value.trim())) return Number(value.trim()) * 1000;
  const date = Date.parse(value);
  return Number.isNaN(date) ? undefined : Math.max(0, date - Date.now());
}

/** The header a credential becomes, plus every string form of the secret that could be echoed back. */
export function credentialHeader(c: CredentialSecret): { name: string; value: string; secrets: string[] } {
  switch (c.type) {
    case 'bearer':
      return { name: 'authorization', value: `Bearer ${c.token}`, secrets: [c.token] };
    case 'header':
      return { name: c.headerName, value: c.value, secrets: [c.value] };
    case 'basic': {
      const encoded = Buffer.from(`${c.username}:${c.password}`).toString('base64');
      return { name: 'authorization', value: `Basic ${encoded}`, secrets: [c.password, encoded] };
    }
  }
}

/** Replace every occurrence of each secret in every string (keys included) of a JSON-like value. */
export function redact<T>(value: T, secrets: readonly string[]): T {
  const active = secrets.filter((s) => s.length > 0);
  if (active.length === 0) return value;
  const clean = (s: string) => active.reduce((acc, secret) => acc.split(secret).join('[redacted]'), s);
  const walk = (v: unknown): unknown => {
    if (typeof v === 'string') return clean(v);
    if (Array.isArray(v)) return v.map(walk);
    if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v).map(([k, x]) => [clean(k), walk(x)]));
    return v;
  };
  return walk(value) as T;
}
