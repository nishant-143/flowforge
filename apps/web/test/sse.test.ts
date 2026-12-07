import { describe, expect, it, vi } from 'vitest';
import { openEventStream, SseParser, type StreamStatus } from '../src/lib/sse';

describe('SseParser', () => {
  it('parses complete messages, ignoring comments', () => {
    const p = new SseParser();
    expect(p.feed('retry: 2000\n\n: keep-alive\n\nid: 1\nevent: run.created\ndata: {"seq":1}\n\n')).toEqual([
      { id: undefined, event: undefined, data: '', retry: 2000 },
      { id: '1', event: 'run.created', data: '{"seq":1}', retry: undefined },
    ]);
  });

  it('reassembles messages split at ANY byte boundary', () => {
    const wire = 'id: 7\nevent: task.log\ndata: {"seq":7,"msg":"a:b"}\n\nid: 8\ndata: {"seq":8}\n\n';
    for (let cut = 1; cut < wire.length; cut++) {
      const p = new SseParser();
      const got = [...p.feed(wire.slice(0, cut)), ...p.feed(wire.slice(cut))];
      expect(got.map((m) => m.data), `cut at ${cut}`).toEqual(['{"seq":7,"msg":"a:b"}', '{"seq":8}']);
    }
  });

  it('accepts \\r\\n and \\r line endings, including a \\r\\n split across chunks', () => {
    const p = new SseParser();
    // A chunk ENDING in '\r' is held back: the next chunk may begin with '\n', making it one '\r\n'.
    expect([...p.feed('data: a\r'), ...p.feed('\n\r\n'), ...p.feed('data: b\r\r')].map((m) => m.data)).toEqual(['a']);
    expect(p.feed('data: c\n\n').map((m) => m.data)).toEqual(['b', 'c']);
  });

  it('joins multi-line data with \\n', () => {
    expect(new SseParser().feed('data: one\ndata: two\n\n')[0]!.data).toBe('one\ntwo');
  });
});

/** A server whose responses are scripted: each call returns the next body (or status). */
function scriptedFetch(script: Array<{ status?: number; chunks?: string[] }>) {
  const fetch = vi.fn(async (_url: string | URL | Request, _init?: RequestInit) => {
    const step = script.shift() ?? { status: 503 };
    if (!step.chunks) return new Response(null, { status: step.status ?? 200 });
    const encoder = new TextEncoder();
    const body = new ReadableStream<Uint8Array>({
      start(c) {
        for (const chunk of step.chunks!) c.enqueue(encoder.encode(chunk));
        c.close();
      },
    });
    return new Response(body, { status: step.status ?? 200, headers: { 'Content-Type': 'text/event-stream' } });
  });
  return fetch;
}
const msg = (seq: number, type = 'task.started') => `id: ${seq}\nevent: ${type}\ndata: ${JSON.stringify({ seq, type })}\n\n`;
const lastEventIds = (fetch: ReturnType<typeof scriptedFetch>) =>
  fetch.mock.calls.map(([, init]) => (init?.headers as Record<string, string>)['Last-Event-ID']);

function open(fetch: ReturnType<typeof scriptedFetch>, extra: Partial<Parameters<typeof openEventStream>[0]> = {}) {
  const events: number[] = [];
  const statuses: StreamStatus[] = [];
  const delays: number[] = [];
  const stream = openEventStream<{ seq: number; type: string }>({
    url: '/api/runs/r1/stream',
    getToken: () => 'tok',
    refresh: async () => 'tok2',
    onEvent: (e) => events.push(e.seq),
    onStatus: (s) => statuses.push(s),
    isFinal: (e) => e.type === 'run.succeeded',
    fetch: fetch as unknown as typeof globalThis.fetch,
    random: () => 1,
    sleep: async (ms) => void delays.push(ms),
    ...extra,
  });
  return { stream, events, statuses, delays };
}

describe('openEventStream', () => {
  it('reconnects after a dropped connection, resuming from the last event it received', async () => {
    const fetch = scriptedFetch([{ chunks: [msg(1), msg(2)] }, { chunks: [msg(3), msg(4, 'run.succeeded')] }]);
    const { stream, events, statuses } = open(fetch);
    await stream.done;
    expect(events).toEqual([1, 2, 3, 4]);
    expect(lastEventIds(fetch)).toEqual(['0', '2']);
    expect(statuses).toEqual(['connecting', 'live', 'reconnecting', 'live', 'ended']);
  });

  it('starts from `after` and drops anything at or below what it already has', async () => {
    const fetch = scriptedFetch([{ chunks: [msg(4), msg(5), msg(5), msg(3), msg(6, 'run.succeeded')] }]);
    const { stream, events } = open(fetch, { after: 4 });
    await stream.done;
    expect(lastEventIds(fetch)).toEqual(['4']);
    expect(events).toEqual([5, 6]);
  });

  it('stops for good after the final event (EventSource would reconnect forever)', async () => {
    const fetch = scriptedFetch([{ chunks: [msg(1, 'run.succeeded')] }, { chunks: [msg(2)] }]);
    const { stream } = open(fetch);
    await stream.done;
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it('backs off exponentially on repeated failures, honouring the server retry: hint, with a cap', async () => {
    const fetch = scriptedFetch([{ chunks: ['retry: 1000\n\n'] }, { status: 503 }, { status: 503 }, { status: 503 }, { chunks: [msg(1, 'run.succeeded')] }]);
    const { stream, delays } = open(fetch, { maxDelayMs: 3000 });
    await stream.done;
    expect(delays).toEqual([1000, 2000, 3000, 3000]); // random() = 1 → the top of each jitter range
  });

  it('jitters each delay to between 50 % and 100 % of the backoff', async () => {
    const fetch = scriptedFetch([{ status: 503 }, { chunks: [msg(1, 'run.succeeded')] }]);
    const { stream, delays } = open(fetch, { random: () => 0 });
    await stream.done;
    expect(delays).toEqual([1000]); // 50 % of the default 2000
  });

  it('refreshes the token once on 401, then reconnects with the new one', async () => {
    const fetch = scriptedFetch([{ status: 401 }, { chunks: [msg(1, 'run.succeeded')] }]);
    let token = 'old';
    const refresh = vi.fn(async () => (token = 'new'));
    const { stream, events } = open(fetch, { getToken: () => token, refresh });
    await stream.done;
    expect(refresh).toHaveBeenCalledTimes(1);
    expect((fetch.mock.calls[1]![1]!.headers as Record<string, string>).Authorization).toBe('Bearer new');
    expect(events).toEqual([1]);
  });

  it('gives up on a 404 (no such run, or not yours) instead of retrying forever', async () => {
    const fetch = scriptedFetch([{ status: 404 }]);
    const { stream, statuses } = open(fetch);
    await stream.done;
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(statuses.at(-1)).toBe('failed');
  });

  it('close() stops reconnecting', async () => {
    const fetch = scriptedFetch([]);
    const { stream } = open(fetch, { sleep: (_ms, signal) => new Promise((r) => signal.addEventListener('abort', () => r())) });
    await new Promise((r) => setTimeout(r, 10));
    stream.close();
    await stream.done;
    expect(fetch.mock.calls.length).toBe(1);
  });
});
