import { Agent, fetch, type Response } from 'undici';
import { BlockedAddressError, type NetworkPolicy } from './network-policy.js';

export interface SafeRequest {
  method: string;
  headers: Headers;
  body?: string;
  signal: AbortSignal;
}

export interface SafeHttp {
  /** `followRedirects: false` returns 3xx responses as they are (used when a credential is attached). */
  request(url: URL, init: SafeRequest, opts: { followRedirects: boolean }): Promise<Response>;
  close(): Promise<void>;
}

export class TooManyRedirectsError extends Error {
  override name = 'TooManyRedirectsError';
}

const REDIRECTS = new Set([301, 302, 303, 307, 308]);

/**
 * fetch with the network policy applied to EVERY connection (the Agent's lookup) and EVERY redirect hop.
 *
 * Why follow redirects by hand: a public server can answer `302 Location: http://169.254.169.254/`.
 * The Agent's lookup would never see that hop (IP literals skip DNS), so each Location is checked like
 * the original URL before we follow it.
 */
export function createSafeHttp(policy: NetworkPolicy, opts: { maxRedirects?: number } = {}): SafeHttp {
  const maxRedirects = opts.maxRedirects ?? 5;
  // One pool per worker process: keep-alive connections are reused across tasks. Only connections created
  // through policy.lookup exist in it, so a reused socket was checked when it was opened.
  const agent = new Agent({ connect: { lookup: policy.lookup as never } });

  async function request(url: URL, init: SafeRequest, { followRedirects }: { followRedirects: boolean }): Promise<Response> {
    let current = url;
    let { method, body } = init;
    const headers = new Headers(init.headers);
    for (let hop = 0; ; hop++) {
      policy.assertUrlAllowed(current);
      const response = await fetch(current, { method, headers: Object.fromEntries(headers), body, signal: init.signal, redirect: 'manual', dispatcher: agent }).catch((err: unknown) => {
        throw findBlocked(err) ?? err;
      });
      const location = response.headers.get('location');
      if (!followRedirects || !REDIRECTS.has(response.status) || !location) return response;
      await response.body?.cancel();
      if (hop >= maxRedirects) throw new TooManyRedirectsError(`Stopped after ${maxRedirects} redirects`);

      const next = new URL(location, current);
      if (next.protocol !== 'http:' && next.protocol !== 'https:') throw new TypeError(`Redirect to unsupported protocol ${next.protocol}`);
      // Browser semantics: 303 always becomes GET; 301/302 turn POST into GET; 307/308 keep method and body.
      if (response.status === 303 || ((response.status === 301 || response.status === 302) && method === 'POST')) {
        method = 'GET';
        body = undefined;
        headers.delete('content-type');
      }
      // Same rule as the fetch spec: don't carry authorization to another origin.
      if (next.origin !== current.origin) {
        headers.delete('authorization');
        headers.delete('cookie');
      }
      current = next;
    }
  }

  return { request, close: () => agent.close() };
}

/** undici wraps connection errors: TypeError('fetch failed') → cause → (sometimes) cause. */
export function findBlocked(err: unknown): BlockedAddressError | undefined {
  for (let e = err as { cause?: unknown } | undefined, i = 0; e && i < 5; e = e.cause as typeof e, i++) {
    if (e instanceof BlockedAddressError) return e;
  }
  return undefined;
}
