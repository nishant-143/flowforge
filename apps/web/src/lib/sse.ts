/**
 * A fetch-based Server-Sent Events client.
 *
 * Why not the browser's EventSource? It can't send an Authorization header (docs/REALTIME.md §9), it
 * can't refresh an expired token before reconnecting, and it reconnects forever even after the server
 * closes a finished run's stream. This client does what EventSource does — parse the wire format,
 * remember the last id, reconnect with Last-Event-ID — plus those three things.
 */

export interface SseMessage {
  id?: string;
  event?: string;
  data: string;
  retry?: number;
}

/**
 * Incremental parser. Network chunks are NOT aligned with messages: one chunk can hold half a line,
 * or three messages and a bit. So we buffer until we see line ends, and dispatch a message on a
 * blank line — exactly the algorithm in the HTML spec ("event stream interpretation").
 */
export class SseParser {
  private buffer = '';
  private data: string[] = [];
  private id: string | undefined;
  private event: string | undefined;
  private retry: number | undefined;

  feed(text: string): SseMessage[] {
    this.buffer += text;
    const out: SseMessage[] = [];
    // The spec allows \r\n, \n or \r as line terminators. A trailing '\r' might be the first half
    // of a '\r\n' split across chunks, so don't treat it as a terminator until we see what follows.
    const endsWithCR = this.buffer.endsWith('\r');
    const lines = (endsWithCR ? this.buffer.slice(0, -1) : this.buffer).split(/\r\n|\n|\r/);
    // The last piece has no terminator yet (or is '' if the chunk ended exactly on one): keep it.
    this.buffer = (lines.pop() ?? '') + (endsWithCR ? '\r' : '');
    for (const line of lines) {
      if (line === '') {
        if (this.data.length > 0 || this.event !== undefined || this.retry !== undefined) {
          out.push({ id: this.id, event: this.event, data: this.data.join('\n'), retry: this.retry });
        }
        this.data = [];
        this.event = undefined;
        this.retry = undefined;
        continue;
      }
      if (line.startsWith(':')) continue; // comment / keep-alive
      const colon = line.indexOf(':');
      const field = colon === -1 ? line : line.slice(0, colon);
      let value = colon === -1 ? '' : line.slice(colon + 1);
      if (value.startsWith(' ')) value = value.slice(1);
      if (field === 'data') this.data.push(value);
      else if (field === 'event') this.event = value;
      else if (field === 'id') this.id = value;
      else if (field === 'retry' && /^\d+$/.test(value)) this.retry = Number(value);
    }
    return out;
  }
}

export type StreamStatus = 'connecting' | 'live' | 'reconnecting' | 'ended' | 'failed';

export interface EventStreamOptions<E extends { seq: number }> {
  url: string;
  /** Last seq the caller already has; the server sends everything after it. */
  after?: number;
  getToken: () => string | null;
  refresh: () => Promise<string>;
  onEvent: (event: E) => void;
  onStatus?: (status: StreamStatus, detail?: string) => void;
  /** Stop for good after this event (the run reached a terminal state). */
  isFinal?: (event: E) => boolean;
  fetch?: typeof fetch;
  random?: () => number;
  sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
  maxDelayMs?: number;
}

const defaultSleep = (ms: number, signal: AbortSignal) =>
  new Promise<void>((resolve) => {
    const t = setTimeout(resolve, ms);
    signal.addEventListener('abort', () => (clearTimeout(t), resolve()), { once: true });
  });

/**
 * Opens a stream and keeps it open until `close()` or a final event. Returns immediately.
 *
 * Reconnect delay: the server's `retry:` value (2 s), doubled per consecutive failure up to
 * `maxDelayMs`, then JITTERED to 50–100 %. Without jitter, an API instance dying with 5 000 open
 * streams gets 5 000 reconnects in the same millisecond somewhere else (thundering herd).
 */
export function openEventStream<E extends { seq: number }>(opts: EventStreamOptions<E>): { close: () => void; done: Promise<void> } {
  const controller = new AbortController();
  const fetchImpl = opts.fetch ?? ((...args) => globalThis.fetch(...args));
  const random = opts.random ?? Math.random;
  const sleep = opts.sleep ?? defaultSleep;
  const maxDelay = opts.maxDelayMs ?? 30_000;
  let lastSeq = opts.after ?? 0;
  let retryMs = 2_000;
  let failures = 0;

  const done = (async () => {
    let authRetried = false;
    while (!controller.signal.aborted) {
      opts.onStatus?.(failures === 0 ? 'connecting' : 'reconnecting');
      try {
        const token = opts.getToken();
        const res = await fetchImpl(opts.url, {
          headers: { Accept: 'text/event-stream', 'Last-Event-ID': String(lastSeq), ...(token ? { Authorization: `Bearer ${token}` } : {}) },
          signal: controller.signal,
          credentials: 'same-origin',
        });
        if (res.status === 401 && !authRetried) {
          authRetried = true;
          await opts.refresh(); // throws if the session is over → caught below → 'failed'
          continue;
        }
        if (!res.ok || !res.body) {
          // 4xx won't fix itself by retrying (404: no such run / not yours). 5xx might.
          if (res.status < 500) return opts.onStatus?.('failed', `Stream refused (${res.status})`);
          throw new Error(`HTTP ${res.status}`);
        }
        authRetried = false;
        failures = 0;
        opts.onStatus?.('live');

        const parser = new SseParser();
        const reader = res.body.pipeThrough(new TextDecoderStream()).getReader();
        for (;;) {
          const { value, done: finished } = await reader.read();
          if (finished) break;
          for (const msg of parser.feed(value)) {
            if (msg.retry !== undefined) retryMs = msg.retry;
            if (!msg.data) continue;
            const event = JSON.parse(msg.data) as E;
            if (event.seq <= lastSeq) continue; // already have it (belt and braces; the server dedupes too)
            lastSeq = event.seq;
            opts.onEvent(event);
            if (opts.isFinal?.(event)) {
              controller.abort();
              return opts.onStatus?.('ended');
            }
          }
        }
        // The server ended the stream without a final event (deploy, idle proxy): reconnect.
      } catch (err) {
        if (controller.signal.aborted) break;
        if (authRetried && !(err instanceof TypeError)) return opts.onStatus?.('failed', 'Signed out');
      }
      failures++;
      const base = Math.min(retryMs * 2 ** (failures - 1), maxDelay);
      await sleep(base / 2 + random() * (base / 2), controller.signal);
    }
    opts.onStatus?.('ended');
  })();

  return { close: () => controller.abort(), done };
}
