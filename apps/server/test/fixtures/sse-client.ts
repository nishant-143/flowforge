/**
 * Minimal SSE client for tests: speaks the wire format a browser's EventSource does, but over fetch so
 * we can send an Authorization header and observe raw messages.
 *
 * Wire format: messages separated by a blank line; each line is `field: value`;
 * lines starting with ':' are comments (keep-alives).
 */
export interface SseMessage {
  id?: string;
  event?: string;
  data: string;
}

export interface SseStream {
  status: number;
  messages: SseMessage[];
  comments: number;
  /** Parsed `data` of every message (our server sends RunEvent JSON). */
  events(): any[];
  /** Resolves when the server ends the stream. */
  ended: Promise<void>;
  waitFor(predicate: (events: any[]) => boolean, timeoutMs?: number): Promise<any[]>;
  close(): void;
}

export async function openSse(url: string, headers: Record<string, string>): Promise<SseStream> {
  const controller = new AbortController();
  const res = await fetch(url, { headers: { Accept: 'text/event-stream', ...headers }, signal: controller.signal });
  const stream: SseStream = {
    status: res.status,
    messages: [],
    comments: 0,
    events: () => stream.messages.filter((m) => m.data).map((m) => JSON.parse(m.data)),
    ended: Promise.resolve(),
    async waitFor(predicate, timeoutMs = 8_000) {
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        if (predicate(stream.events())) return stream.events();
        await new Promise((r) => setTimeout(r, 20));
      }
      throw new Error(`SSE wait timed out; got: ${stream.events().map((e) => `${e.seq}:${e.type}`).join(' ')}`);
    },
    close: () => controller.abort(),
  };
  if (!res.body) return stream;

  stream.ended = (async () => {
    const decoder = new TextDecoder();
    let buffer = '';
    try {
      for await (const chunk of res.body as unknown as AsyncIterable<Uint8Array>) {
        buffer += decoder.decode(chunk, { stream: true });
        let boundary: number;
        while ((boundary = buffer.indexOf('\n\n')) !== -1) {
          const block = buffer.slice(0, boundary);
          buffer = buffer.slice(boundary + 2);
          const message: SseMessage = { data: '' };
          let isComment = true;
          for (const line of block.split('\n')) {
            if (line.startsWith(':')) continue;
            isComment = false;
            const i = line.indexOf(':');
            const field = line.slice(0, i);
            const value = line.slice(i + 1).replace(/^ /, '');
            if (field === 'id') message.id = value;
            else if (field === 'event') message.event = value;
            else if (field === 'data') message.data += value;
          }
          if (isComment) stream.comments++;
          else if (message.data || message.event) stream.messages.push(message);
        }
      }
    } catch (err) {
      if ((err as Error).name !== 'AbortError') throw err;
    }
  })();
  return stream;
}
