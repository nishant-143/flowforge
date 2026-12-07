import { Router, type Request, type Response } from 'express';
import type { Logger } from 'pino';
import type { Database } from '../../db/client.js';
import { badRequest } from '../../lib/errors.js';
import { uuidParam } from '../../lib/http.js';
import type { TokenService } from '../../lib/tokens.js';
import { authenticate, requireAuth } from '../../middleware/authenticate.js';
import type { RunService } from '../execution/runs.service.js';
import type { EventBus } from './event-bus.js';
import { loadEventsAfter, TERMINAL_RUN_EVENTS, type RunEvent } from './events.js';

interface StreamOptions {
  catchUpIntervalMs: number;
}

/** Cursor = the last seq the client has. `Last-Event-ID` (set by browsers on reconnect) wins over ?after. */
function readCursor(req: Request): number {
  const raw = req.header('last-event-id') ?? (typeof req.query.after === 'string' ? req.query.after : '0');
  const cursor = Number(raw);
  if (!Number.isInteger(cursor) || cursor < 0) throw badRequest('Event cursor must be a non-negative integer');
  return cursor;
}

export function eventsRouter(deps: { db: Database; runs: RunService; bus: EventBus; tokens: TokenService; logger: Logger }, opts: StreamOptions): Router {
  const { db, runs, bus, tokens, logger } = deps;
  const router = Router();
  const auth = authenticate(tokens);

  /** Plain JSON page of the event log — the run timeline, and a polling fallback. */
  router.get('/runs/:runId/events', auth, async (req, res) => {
    const runId = uuidParam(req, 'runId');
    await runs.assertOwned(requireAuth(req).userId, runId);
    res.json({ events: await loadEventsAfter(db, runId, readCursor(req)) });
  });

  /** Server-Sent Events: live stream with replay from any cursor. */
  router.get('/runs/:runId/stream', auth, async (req, res) => {
    const runId = uuidParam(req, 'runId');
    await runs.assertOwned(requireAuth(req).userId, runId); // 404 BEFORE switching to a stream
    await streamRunEvents(req, res, { db, bus, logger: logger.child({ runId, stream: true }), runId, cursor: readCursor(req), ...opts });
  });

  return router;
}

/**
 * The delivery algorithm. Invariant: the client receives every event with seq > cursor EXACTLY ONCE,
 * IN ORDER — even if Pub/Sub messages are lost, duplicated, or overtake the database read.
 *
 *   1. SUBSCRIBE first, then read the backlog from Postgres. (Read-then-subscribe has a gap: an event
 *      committed between the two would be neither in the backlog nor in the subscription.)
 *   2. Everything goes through ONE serialized `deliver` step that tracks `lastSent`:
 *        seq ≤ lastSent          → duplicate (backlog and Pub/Sub overlapped)  → drop (cheap path)
 *        seq == lastSent + 1     → next in line                                → send
 *        seq >  lastSent + 1     → we missed something                         → re-read Postgres
 *   3. Every catchUpIntervalMs: re-read Postgres anyway (covers a LOST final message, which no later
 *      event would reveal) and send a comment line as keep-alive.
 *   4. After the run's terminal event: close. The run can't change any more (until a resume, which a
 *      client handles by reconnecting with its cursor).
 */
export async function streamRunEvents(
  req: Request,
  res: Response,
  params: { db: Database; bus: EventBus; logger: Logger; runId: string; cursor: number; catchUpIntervalMs: number },
): Promise<void> {
  const { db, bus, logger, runId, catchUpIntervalMs } = params;
  let lastSent = params.cursor;
  let closed = false;
  // A promise chain = a mutex. Pub/Sub callbacks, the timer and the initial load all run one at a time,
  // so two of them can never both decide "seq 8 is next" and send it twice.
  let queue: Promise<void> = Promise.resolve();
  const serialized = (fn: () => Promise<void>) => {
    queue = queue.then(fn).catch((err: unknown) => {
      logger.warn({ err }, 'Stream step failed; closing so the client reconnects');
      close();
    });
  };

  res.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache, no-transform', // proxies must not cache or gzip-buffer the stream
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no', // nginx: don't buffer this response
  });
  res.write('retry: 2000\n\n'); // tells EventSource how long to wait before reconnecting

  const send = (event: RunEvent) => {
    // One SSE message: `id` becomes the browser's Last-Event-ID; `event` selects the listener.
    res.write(`id: ${event.seq}\nevent: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
    lastSent = event.seq;
    if (TERMINAL_RUN_EVENTS.has(event.type)) close();
  };

  const catchUp = async () => {
    while (!closed) {
      const events = await loadEventsAfter(db, runId, lastSent, 500);
      for (const e of events) if (!closed) send(e);
      if (events.length < 500) return;
    }
  };

  const deliver = async (events: RunEvent[]) => {
    for (const e of events) {
      // Duplicate/stale. (Not needed for CORRECTNESS — the gap branch below would re-read Postgres for
      // seq > lastSent and find nothing new — but it saves that query.)
      if (closed || e.seq <= lastSent) continue;
      if (e.seq === lastSent + 1) send(e);
      else return catchUp(); // gap: the database has everything up to e.seq
    }
  };

  const unsubscribe = await bus.subscribe(runId, (events) => serialized(() => deliver(events)));
  const timer = setInterval(() => {
    serialized(async () => {
      if (!closed) res.write(': keep-alive\n\n'); // comment line: ignored by clients, keeps proxies happy
      await catchUp();
    });
  }, catchUpIntervalMs);

  function close() {
    if (closed) return;
    closed = true;
    clearInterval(timer);
    void unsubscribe().catch(() => {});
    res.end();
  }
  req.on('close', close); // browser tab closed / navigated away → release the subscription

  serialized(async () => {
    await catchUp();
    if (closed) return;
    // Already-finished runs whose terminal event the client HAS: nothing will ever come. Close.
    const tail = await loadEventsAfter(db, runId, lastSent - 1, 1);
    if (tail[0] && TERMINAL_RUN_EVENTS.has(tail[0].type)) close();
  });
}
