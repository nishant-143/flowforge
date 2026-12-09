import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { Express } from 'express';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../src/app.js';
import { SilentEventBus, type EventBus } from '../src/modules/events/event-bus.js';
import { TERMINAL_RUN_EVENTS, type RunEvent } from '../src/modules/events/events.js';
import { startFakeApi, type FakeApi } from './fixtures/http-server.js';
import { openSse } from './fixtures/sse-client.js';
import { createUser, setupTestApp } from './helpers.js';
import { httpTask, logTask, retry, runHelpers } from './run-helpers.js';

// Catch-up timer effectively OFF for the main app: anything that arrives promptly arrived via Pub/Sub.
const { app, request, startWorker, db, redis, env, logger, taskQueue, bus } = setupTestApp({ SSE_CATCHUP_INTERVAL_MS: '60000' });

let api: FakeApi;
let alice: string;
const { startRun, waitForRun } = runHelpers(request, () => alice);
const servers: Server[] = [];

/** Real sockets (SSE needs streaming; Supertest buffers whole responses). */
async function listen(expressApp: Express): Promise<string> {
  const server = expressApp.listen(0);
  servers.push(server);
  await new Promise<void>((r) => server.once('listening', () => r()));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}
let baseUrl: string;

beforeAll(async () => {
  api = await startFakeApi();
  startWorker({ concurrency: 10 });
  baseUrl = await listen(app);
});
afterAll(async () => {
  for (const s of servers) s.closeAllConnections();
  await Promise.all(servers.map((s) => new Promise((r) => s.close(r))));
  await api.close();
});
beforeEach(async () => {
  alice = await createUser(request, 'alice@example.com');
});

const uniq = () => Math.random().toString(36).slice(2);
const getEvents = async (runId: string, after = 0): Promise<RunEvent[]> =>
  (await request().get(`/api/runs/${runId}/events?after=${after}`).set('Authorization', alice)).body.events;
const seqs = (events: { seq: number }[]) => events.map((e) => e.seq);
const range = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, i) => from + i);
const indexOf = (events: RunEvent[], type: string, taskKey?: string) => events.findIndex((e) => e.type === type && (taskKey === undefined || e.taskKey === taskKey));
const isTerminal = (events: RunEvent[]) => events.some((e) => TERMINAL_RUN_EVENTS.has(e.type));

// ─────────────────────────────────────────────────────────────────────────────────────────────────
describe('the event log', () => {
  it('records every state change, numbered 1..n with no gaps, in causal order', async () => {
    //      a
    //     / \
    //    b   c
    //     \ /
    //      d
    const runId = await startRun({ tasks: [logTask('a'), logTask('b', ['a']), logTask('c', ['a']), logTask('d', ['b', 'c'])] });
    await waitForRun(runId);
    const events = await getEvents(runId);

    expect(seqs(events)).toEqual(range(1, events.length));
    expect(events[0]!.type).toBe('run.created');
    expect(events.at(-1)!.type).toBe('run.succeeded');
    expect(events.filter((e) => e.type === 'run.started')).toHaveLength(1);

    for (const key of ['a', 'b', 'c', 'd']) {
      const lifecycle = ['task.queued', 'task.started', 'task.log', 'task.succeeded'].map((t) => indexOf(events, t, key));
      expect(lifecycle.every((i) => i >= 0), key).toBe(true);
      expect([...lifecycle].sort((x, y) => x - y), `lifecycle of ${key}`).toEqual(lifecycle);
    }
    // Fan-in: d is queued only AFTER both parents succeeded — the log proves the scheduler's ordering.
    expect(indexOf(events, 'task.queued', 'd')).toBeGreaterThan(indexOf(events, 'task.succeeded', 'b'));
    expect(indexOf(events, 'task.queued', 'd')).toBeGreaterThan(indexOf(events, 'task.succeeded', 'c'));
    expect(events.find((e) => e.type === 'task.log' && e.taskKey === 'b')!.data).toMatchObject({ level: 'info', message: 'b', attempt: 1 });

    // The snapshot tells the client where the log currently ends → it can stream from there.
    const snapshot = await request().get(`/api/runs/${runId}`).set('Authorization', alice);
    expect(snapshot.body.run.eventSeq).toBe(events.length);
  });

  it('records retries, failures, skips, and a resume — and numbering continues across the resume', async () => {
    const runId = await startRun({
      tasks: [
        httpTask('flaky', `${api.url}/flaky?key=${uniq()}&fail=1&status=503`, [], retry(3, 50)),
        httpTask('broken', `${api.url}/status/404`),
        logTask('after', ['broken']),
      ],
    });
    await waitForRun(runId);
    const first = await getEvents(runId);

    const retryEvent = first.find((e) => e.type === 'task.retry_scheduled')!;
    expect(retryEvent).toMatchObject({ taskKey: 'flaky', data: { attempt: 1, nextAttempt: 2, error: { name: 'TaskError' } } });
    expect(first.find((e) => e.type === 'task.started' && e.taskKey === 'flaky' && e.data.attempt === 2)).toBeDefined();
    expect(first.find((e) => e.type === 'task.failed')).toMatchObject({ taskKey: 'broken' });
    expect(first.find((e) => e.type === 'task.skipped')).toMatchObject({ taskKey: 'after', data: { because: 'broken' } });
    expect(first.at(-1)).toMatchObject({ type: 'run.failed', data: { failedTasks: ['broken'] } });

    const resumed = await request().post(`/api/runs/${runId}/resume`).set('Authorization', alice);
    expect(resumed.status).toBe(202);
    await waitForRun(runId);
    const all = await getEvents(runId);
    const tail = all.slice(first.length);

    expect(seqs(all)).toEqual(range(1, all.length));
    expect(tail[0]).toMatchObject({ type: 'run.resumed', data: { resumeCount: 1 } });
    expect(tail.filter((e) => e.type === 'task.reset').map((e) => e.taskKey).sort()).toEqual(['after', 'broken']);
    expect(tail.some((e) => e.taskKey === 'flaky')).toBe(false); // succeeded work is not redone
  });

  it('gives concurrent writers distinct, contiguous numbers (30 parallel tasks)', async () => {
    const tasks = Array.from({ length: 30 }, (_, i) => logTask(`t${i}`));
    const runId = await startRun({ tasks });
    await waitForRun(runId);
    const events = await getEvents(runId);
    // 1 run.created + 30 queued + 1 run.started + 30×(started, log, succeeded) + 1 run.succeeded
    expect(events).toHaveLength(1 + 30 + 1 + 90 + 1);
    expect(seqs(events)).toEqual(range(1, events.length));
  });

  it('pages from a cursor', async () => {
    const runId = await startRun({ tasks: [logTask('a'), logTask('b', ['a'])] });
    await waitForRun(runId);
    const all = await getEvents(runId);
    expect(seqs(await getEvents(runId, 4))).toEqual(range(5, all.length));
  });
});

// ─────────────────────────────────────────────────────────────────────────────────────────────────
describe('SSE stream', () => {
  it('replays a finished run from the start, then closes', async () => {
    const runId = await startRun({ tasks: [logTask('a'), logTask('b', ['a'])] });
    await waitForRun(runId);
    const res = await request().get(`/api/runs/${runId}/stream`).set('Authorization', alice); // resolves only because the server ENDS the stream

    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toMatch(/^text\/event-stream/);
    expect(res.headers['cache-control']).toContain('no-cache');
    expect(res.text.startsWith('retry: 2000\n\n')).toBe(true);
    const ids = [...res.text.matchAll(/^id: (\d+)$/gm)].map((m) => Number(m[1]));
    expect(ids).toEqual(range(1, (await getEvents(runId)).length));
    expect(res.text).toMatch(/event: run\.succeeded\ndata: \{/);
  });

  it('resumes after Last-Event-ID without repeating what the client has', async () => {
    const runId = await startRun({ tasks: [logTask('a'), logTask('b', ['a'])] });
    await waitForRun(runId);
    const stream = await openSse(`${baseUrl}/api/runs/${runId}/stream`, { Authorization: alice, 'Last-Event-ID': '5' });
    await stream.ended;
    expect(seqs(stream.events())[0]).toBe(6);
    expect(stream.messages[0]!.id).toBe('6');
  });

  it('delivers live events as they happen, exactly once, in order', async () => {
    const runId = await startRun({
      tasks: [httpTask('slow', `${api.url}/slow?ms=400`), logTask('l1', ['slow']), logTask('l2', ['slow']), logTask('end', ['l1', 'l2'])],
    });
    const stream = await openSse(`${baseUrl}/api/runs/${runId}/stream`, { Authorization: alice });
    // Opened while 'slow' is still running: what follows can only arrive via Pub/Sub (catch-up is 60 s).
    const events = await stream.waitFor(isTerminal);
    await stream.ended;

    expect(seqs(events)).toEqual(range(1, events.length));
    expect(events).toEqual(await getEvents(runId)); // identical to the durable log
    expect(stream.comments).toBe(0); // no catch-up tick happened — it really was Pub/Sub
  });

  it('closes the stream when the run reaches a terminal state', async () => {
    const runId = await startRun({ tasks: [logTask('a')] });
    const stream = await openSse(`${baseUrl}/api/runs/${runId}/stream`, { Authorization: alice });
    await Promise.race([stream.ended, new Promise((_, rej) => setTimeout(() => rej(new Error('stream did not end')), 5000))]);
    expect(stream.events().at(-1).type).toBe('run.succeeded');
  });

  it('streams cancellation', async () => {
    const runId = await startRun({ tasks: [httpTask('slow', `${api.url}/slow?ms=3000`), logTask('next', ['slow'])] });
    const stream = await openSse(`${baseUrl}/api/runs/${runId}/stream`, { Authorization: alice });
    await stream.waitFor((ev) => ev.some((e) => e.type === 'task.started'));
    await request().post(`/api/runs/${runId}/cancel`).set('Authorization', alice).expect(200);
    const events = await stream.waitFor(isTerminal);
    expect(events.filter((e) => e.type === 'task.cancelled').map((e) => e.taskKey).sort()).toEqual(['next', 'slow']);
    expect(events.at(-1).type).toBe('run.cancelled');
  });

  it('enforces ownership and validates the cursor', async () => {
    const runId = await startRun({ tasks: [logTask('a')] });
    const mallory = await createUser(request, 'mallory@example.com');
    await request().get(`/api/runs/${runId}/stream`).expect(401);
    await request().get(`/api/runs/${runId}/stream`).set('Authorization', mallory).expect(404);
    await request().get(`/api/runs/${runId}/events`).set('Authorization', mallory).expect(404);
    await request().get(`/api/runs/${runId}/stream`).set('Authorization', alice).set('Last-Event-ID', 'abc').expect(400);
  });
});

// ─────────────────────────────────────────────────────────────────────────────────────────────────
describe('when Pub/Sub messages are lost', () => {
  /** A second API instance sharing the DB, with its own bus and timing. */
  async function apiWith(bus: EventBus, catchUpIntervalMs: number): Promise<string> {
    return listen(createApp({ db, redis, env: { ...env, SSE_CATCHUP_INTERVAL_MS: catchUpIntervalMs }, logger, taskQueue, bus }));
  }

  /** Wraps the real bus, letting a test tamper with what a subscriber receives. */
  const tamperedBus = (subscribe: EventBus['subscribe']): EventBus => ({
    publish: bus.publish.bind(bus),
    publishControl: bus.publishControl.bind(bus),
    subscribeControl: bus.subscribeControl.bind(bus),
    close: async () => {},
    subscribe,
  });

  it('detects a gap in sequence numbers and fills it from Postgres', async () => {
    // Drops every notification that STARTS with an even seq (but never the terminal one, which no later
    // event could reveal as missing — that case is the next test's).
    let dropped = 0;
    const lossy = tamperedBus((runId, listener) =>
      bus.subscribe(runId, (events) => {
        if (events[0]!.seq % 2 === 0 && !isTerminal(events)) return void dropped++;
        listener(events);
      }),
    );
    const url = await apiWith(lossy, 60_000);
    const runId = await startRun({ tasks: [httpTask('slow', `${api.url}/slow?ms=300`), ...['a', 'b', 'c', 'd'].map((k) => logTask(k, ['slow']))] });
    const stream = await openSse(`${url}/api/runs/${runId}/stream`, { Authorization: alice });
    const events = await stream.waitFor(isTerminal, 5000);

    expect(dropped).toBeGreaterThan(0);
    expect(seqs(events)).toEqual(range(1, events.length));
  });

  it('ignores duplicate and stale notifications (every message delivered twice, plus a replay of old ones)', async () => {
    const seen: RunEvent[][] = [];
    const url = await apiWith(
      tamperedBus((runId, listener) =>
        bus.subscribe(runId, (events) => {
          listener(events);
          listener(events); // at-least-once transports can duplicate
          for (const old of seen) listener(old); // …and deliver late
          seen.push(events);
        }),
      ),
      60_000,
    );
    const runId = await startRun({ tasks: [httpTask('slow', `${api.url}/slow?ms=300`), logTask('a', ['slow']), logTask('b', ['a'])] });
    const stream = await openSse(`${url}/api/runs/${runId}/stream`, { Authorization: alice });
    const events = await stream.waitFor(isTerminal, 5000);
    await stream.ended;

    expect(seqs(events)).toEqual(range(1, events.length));
  });

  it('subscribes BEFORE reading the backlog (events during a slow SUBSCRIBE are not lost)', async () => {
    // SUBSCRIBE is a network round trip; here it takes 1 s to become effective, and anything published
    // meanwhile is lost to this subscriber. The whole run finishes inside that window, so no later event
    // can reveal a gap, and the catch-up timer is 60 s away. Only the ordering saves us:
    //   subscribe (slow) → THEN read the backlog: the backlog read sees everything committed so far.
    const url = await apiWith(
      tamperedBus(async (runId, listener) => {
        let live = false;
        const unsubscribe = await bus.subscribe(runId, (events) => live && listener(events));
        await new Promise((r) => setTimeout(r, 1000));
        live = true;
        return unsubscribe;
      }),
      60_000,
    );
    const runId = await startRun({ tasks: [httpTask('slow', `${api.url}/slow?ms=200`), logTask('a', ['slow'])] });
    const stream = await openSse(`${url}/api/runs/${runId}/stream`, { Authorization: alice });
    const events = await stream.waitFor(isTerminal, 5000);

    expect(seqs(events)).toEqual(range(1, events.length));
  });

  it('still delivers everything — even with NO notifications at all — via the periodic catch-up', async () => {
    const url = await apiWith(new SilentEventBus(), 200);
    const runId = await startRun({ tasks: [httpTask('slow', `${api.url}/slow?ms=300`), logTask('a', ['slow'])] });
    const stream = await openSse(`${url}/api/runs/${runId}/stream`, { Authorization: alice });
    const events = await stream.waitFor(isTerminal, 5000);

    expect(seqs(events)).toEqual(range(1, events.length));
    expect(stream.comments).toBeGreaterThan(0); // keep-alives were sent along with each catch-up
  });
});
