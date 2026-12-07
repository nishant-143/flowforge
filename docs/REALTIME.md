# Phase 5: Real-time updates (run events, Redis Pub/Sub, Server-Sent Events)

> Read after `RELIABILITY.md`. Every snippet is real code from this repo. File paths are relative to
> `apps/server/` unless they start with `packages/` or `docs/`.

---

## 0. What this phase solves

Up to Phase 4 a client had one way to know what a run was doing, and that was asking:

```
GET /api/runs/:id      → "running"
GET /api/runs/:id      → "running"          (every 500 ms…)
GET /api/runs/:id      → "running"
GET /api/runs/:id      → "succeeded"
```

That is **polling**. It is simple and reliable, and our tests still use it (`waitFor` in `test/run-helpers.ts`).
It has three problems for a UI:

| Problem | Why it hurts |
|---|---|
| **Latency vs cost** | Poll every 5 s and the UI lags by up to 5 s. Poll every 100 ms and 1 000 open tabs send 10 000 req/s, almost all of them answered "nothing changed". |
| **Missed steps** | A task that goes queued → running → failed → retry → succeeded between two polls just looks like "succeeded". The UI can't show what happened, only where it ended. |
| **Full snapshots** | Each poll re-sends every task row (with outputs up to 1 MiB) even when only one status changed. |

What we want instead:

1. The server **pushes** a small message whenever something changes, within milliseconds.
2. **Every** step arrives, **in order**, **exactly once**.
3. A client that disconnects (laptop sleeps, Wi-Fi drops, the API server is redeployed) **resumes where it left off**, with nothing lost and nothing doubled.
4. It works with **many API servers** behind a load balancer, where the worker that made the change and the API server holding the browser's connection are different processes.

Bonus: cancellation, which in Phase 4 took effect at the next heartbeat (up to 5 s), becomes near-instant.

---

## 1. The big picture

```mermaid
flowchart LR
  subgraph Worker process
    O1[Orchestrator]
  end
  subgraph API process A
    S1[SSE stream: run 42]
    S2[SSE stream: run 42]
  end
  subgraph API process B
    S3[SSE stream: run 42]
  end
  PG[(Postgres<br/>run_events)]
  R{{Redis Pub/Sub<br/>channel flowforge:run:42}}

  O1 -- "1. BEGIN; UPDATE state; INSERT run_events; COMMIT" --> PG
  O1 -- "2. PUBLISH (the doorbell)" --> R
  R -- "3. message" --> S1 & S2 & S3
  S1 & S2 & S3 -- "4. on gap / every 15 s / on connect:<br/>SELECT … WHERE seq > lastSent" --> PG
  S1 -- "5. id: 8 / event: task.succeeded / data: {…}" --> B1[Browser tab]
```

The one sentence to remember: **Postgres holds the events, and Redis only says "something new exists".**

- If every Redis message arrives, a stream never needs to read Postgres except on connect.
- If **any** Redis message is lost, the stream notices (by sequence number) or catches up on a timer, and reads the truth from Postgres.

This is the same rule as Phase 3 ("Postgres is truth, Redis is transport") applied to notifications.

New files:

```
src/modules/events/
  events.ts          event types, appendEvents (sequence allocation), loadEventsAfter
  event-bus.ts       EventBus interface, RedisEventBus (Pub/Sub), SilentEventBus (tests)
  events.routes.ts   GET /runs/:id/events (JSON), GET /runs/:id/stream (SSE) + the delivery algorithm
drizzle/0004_run_events.sql
test/events.test.ts          14 tests: the log, the stream, and lossy/duplicating/slow buses
test/cancel-signal.test.ts   instant cancel via Pub/Sub, plus a control experiment
test/fixtures/sse-client.ts  a tiny SSE parser over fetch
```

---

## 2. Choosing the transport: polling vs long polling vs SSE vs WebSocket

| | Short polling | Long polling | **Server-Sent Events** | WebSocket |
|---|---|---|---|---|
| Direction | client → server | client → server (server delays its answer) | **server → client** | both ways |
| Protocol | plain HTTP | plain HTTP | **plain HTTP** (one long response) | HTTP upgrade, then its own framing |
| Latency | up to the poll interval | low | **low** | low |
| Reconnect + resume | you build it | you build it | **built into the browser** (`retry:`, `Last-Event-ID`) | you build it |
| Through proxies / load balancers / CDNs | ✅ | ✅ | ✅ (with buffering turned off) | often needs special config (Upgrade, sticky sessions) |
| Auth | normal headers | normal headers | cookies with `EventSource`; any header with fetch-based clients | usually a token in the URL or the first message |
| Binary data | ✅ | ✅ | ❌ text only | ✅ |

**Why SSE here:** run updates flow **one way** (server → browser). The browser never needs to push
anything over that channel, because actions like "cancel" are ordinary `POST`s. SSE gives us reconnect and
resume-from-cursor **for free** in the browser, and it is "just HTTP", so Express middleware,
auth, helmet, CORS and load balancers all keep working.

WebSockets would make sense for a collaborative editor (many cursors, both directions) or for binary data.
Choosing them here would mean building reconnect, resume, heartbeats and a message format ourselves.

**One limitation:** browsers allow only **6 concurrent HTTP/1.1 connections per origin**, and every open SSE
stream holds one. Ten tabs on the same origin would starve each other. HTTP/2 multiplexes all streams over one
connection (the default limit is about 100 streams), so production should serve the API over HTTP/2. The frontend (Phase 6)
will also open **one** stream per visible run, not one per task.

---

## 3. The event log: `run_events`

### 3.1 Schema (`src/db/schema.ts`, `drizzle/0004_run_events.sql`)

```ts
export const runEvents = pgTable(
  'run_events',
  {
    id: bigserial('id', { mode: 'number' }).primaryKey(),
    runId: uuid('run_id').notNull().references(() => workflowRuns.id, { onDelete: 'cascade' }),
    /** Per-run, contiguous, commit-ordered. This (not `id`) is the SSE event id / reconnect cursor. */
    seq: integer('seq').notNull(),
    type: text('type').notNull(),
    taskKey: text('task_key'),
    data: jsonb('data').notNull().default({}),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  // Doubles as the index for the replay query: WHERE run_id = ? AND seq > ? ORDER BY seq
  (t) => [uniqueIndex('run_events_run_seq_unique').on(t.runId, t.seq)],
);
```

And one counter on the run:

```ts
eventSeq: integer('event_seq').notNull().default(0),   // on workflow_runs
```

The migration is **additive**: one new table and one column with a default. Old code keeps working during a
rolling deploy (see RELIABILITY.md §2 for why that matters).

The unique index on `(run_id, seq)` serves two purposes:

1. **An invariant:** two events of one run can never share a number. If the code had a bug that tried, the
   INSERT would fail and the whole transaction would roll back. A crash is better than a silent duplicate.
2. **The replay index:** `WHERE run_id = $1 AND seq > $2 ORDER BY seq LIMIT 500` is a B-tree range scan
   that returns rows already in order, with no sort step.

### 3.2 The event catalogue (`src/modules/events/events.ts`)

```ts
export type RunEventType =
  | 'run.created' | 'run.started' | 'run.succeeded' | 'run.failed' | 'run.cancelled' | 'run.resumed'
  | 'task.queued' | 'task.started' | 'task.succeeded' | 'task.failed'
  | 'task.retry_scheduled' | 'task.skipped' | 'task.cancelled' | 'task.reset' | 'task.log';
```

Each event looks like this on the wire:

```json
{ "runId": "f0a5…", "seq": 6, "type": "task.succeeded", "taskKey": "hello",
  "data": { "attempt": 1, "durationMs": 16 }, "at": "2026-12-07T20:24:31.985Z" }
```

**Design decision: events describe *state changes*, not data.** `task.succeeded` does **not** carry the
task's output, which can be up to 1 MiB. Here's why:

- An event is copied to **every** subscriber on **every** API server. Fan-out multiplies size: 1 MiB to 50
  watchers is 50 MiB pushed through Redis and the network.
- Redis disconnects a Pub/Sub subscriber whose output buffer gets too big (`client-output-buffer-limit pubsub 32mb 8mb 60`).
  Big messages make that much more likely.
- The UI only needs the output when the user **clicks** a task, and then it calls `GET /api/runs/:id`.

Events are small notifications, and the database holds the big records.

### 3.3 Where the events come from

Every state transition in the orchestrator now appends events **in the same transaction**:

| Method | Events |
|---|---|
| `createRun` | `run.created`, `task.queued` × roots |
| `claimTask` | `run.started` (first claim only), `task.started` |
| `completeTask`, retry branch | `task.retry_scheduled` |
| `completeTask`, final branch | `task.succeeded` or `task.failed`, `task.skipped` × descendants, `task.queued` × newly ready, `run.succeeded`/`run.failed` |
| `appendTaskLog` | `task.log` (from the `log` executor via `ctx.emitLog`) |
| `cancelRun` | `task.cancelled` × unfinished, `run.cancelled` |
| `resumeRun` | `run.resumed`, `task.reset` × reset tasks, `task.queued` × newly ready |

A real run (two tasks: `hello` → `shout`), captured with curl from the real API and worker processes:

```
id: 1   run.created      {"trigger":"manual","taskCount":2}
id: 2   task.queued      hello {"attempt":1}
id: 3   run.started
id: 4   task.started     hello {"attempt":1,"workerId":"…:35410"}
id: 5   task.log         hello {"level":"info","message":"Hello Nishanth"}
id: 6   task.succeeded   hello {"attempt":1,"durationMs":16}
id: 7   task.queued      shout {"attempt":1}
id: 8   task.started     shout
id: 9   task.succeeded   shout {"attempt":1,"durationMs":6}
id: 10  run.succeeded
```

Notice that 6 and 7 come from the **same transaction**. Finishing `hello` and queueing `shout` are one
atomic step, and the log shows it.

---

## 4. Sequence numbers: the hardest part of this phase

### 4.1 Why the client needs a number at all

On reconnect, the browser says "I have everything up to **X**, send me what comes after." For that to work,
the cursor X must have one property:

> **If a client has seen event X, every event that will ever be numbered below X is already visible.**

Without this property, "send me everything after X" can skip events **permanently**.

### 4.2 Why the global `id BIGSERIAL` breaks that property

`bigserial` draws from a Postgres **sequence**. The number is handed out **at INSERT time**, but becomes
visible to others **at COMMIT time**, and transactions commit in whatever order they finish:

```
time   Transaction T1 (task b finishes)         Transaction T2 (task c finishes)
────   ───────────────────────────────────      ───────────────────────────────────
 t1    INSERT run_events → id = 104
 t2                                             INSERT run_events → id = 105
 t3                                             COMMIT          ← 105 visible
 t4    (client reads "id > 100" → gets 105, cursor = 105)
 t5    COMMIT                                    ← 104 visible… but the client is past it
 t6    (client reads "id > 105" → nothing. Event 104 is lost forever.)
```

This isn't hypothetical. In our engine T1 and T2 are two workers finishing sibling tasks at the same moment,
which is exactly the fan-in case from Phase 3. Sequences are also **non-transactional**: a rolled-back
transaction burns its number, so ids have holes, and a hole is indistinguishable from "not committed yet".

### 4.3 Our scheme: a per-run counter behind a row lock

```ts
// src/modules/events/events.ts
export async function appendEvents(tx: Tx, runId: string, events: NewRunEvent[]): Promise<RunEvent[]> {
  if (events.length === 0) return [];
  const [run] = await tx
    .update(workflowRuns)
    .set({ eventSeq: sql`${workflowRuns.eventSeq} + ${events.length}` })
    .where(eq(workflowRuns.id, runId))
    .returning({ last: workflowRuns.eventSeq });
  const first = run!.last - events.length + 1;
  const rows = await tx
    .insert(runEvents)
    .values(events.map((e, i) => ({ runId, seq: first + i, type: e.type, taskKey: e.taskKey ?? null, data: e.data ?? {} })))
    .returning();
  return rows.map(toRunEvent);
}
```

The `UPDATE … SET event_seq = event_seq + n` **row-locks** the run until COMMIT. Replay the scenario with it:

```
time   T1                                         T2
────   ───────────────────────────────────        ───────────────────────────────────
 t1    UPDATE workflow_runs … → event_seq = 7
       (holds the run row lock)
 t2                                               UPDATE workflow_runs …  ⏳ BLOCKED on T1's lock
 t3    INSERT seq 7; COMMIT  → lock released
 t4                                               (EvalPlanQual: re-reads the row → event_seq = 7)
                                                  → event_seq = 8; INSERT seq 8; COMMIT
```

T2 **cannot even obtain** its number until T1 has committed. So within a run:

- **Unique:** the lock makes `event_seq + n` atomic.
- **Commit order = seq order:** a smaller number always commits first.
- **Contiguous (no holes):** if T1 rolls back, its UPDATE rolls back too, and T2 gets 7 instead of 8. Unlike a
  sequence, a counter in a row is **transactional**.

Contiguity is what makes gap detection possible: after 7 comes 8, so receiving 10 means 8 and 9 are
missing, and because they committed before 10, **they are guaranteed to be in the database** already.

In practice the orchestrator already holds this lock. Every method starts with `lockRun()`
(`SELECT … FOR UPDATE`, the fan-in fix from Phase 3). `appendEvents` still takes the lock itself, so the
function is correct on its own and doesn't rely on its caller remembering.

### 4.4 The cost: one hot row per run

Every event for run 42 serializes on run 42's row. With 30 parallel tasks, 30 workers queue up briefly on
that lock. That's fine at our scale, because each transaction holds it for a few milliseconds, and the test
"gives concurrent writers distinct, contiguous numbers (30 parallel tasks)" passes.

It **would** become a bottleneck if one run had thousands of tasks finishing per second. At that scale you'd
loosen the guarantee: per-task streams, or a global order produced by a single writer such as a Kafka
partition per run. Different runs never contend with each other, because the lock is per row.

### 4.5 Lock ordering, and why `claimTask` moved into the orchestrator

In Phase 4 the worker claimed a task with a bare `UPDATE task_runs … WHERE status='queued'`. Now the claim
also writes `task.started`, which needs the run lock. The orchestrator documents a rule:

```ts
/**
 * LOCK ORDERING: every transaction that touches a run locks the RUN ROW FIRST, then task rows.
 * Two transactions that take the same locks in opposite orders can deadlock (A holds run, waits for
 * task; B holds task, waits for run). One global order makes that cycle impossible.
 */
```

So the claim is now `Orchestrator.claimTask`: it locks the run, then runs the conditional task UPDATE, then
appends events. If it had kept its old shape (UPDATE the task row first, then append an event and lock the
run), it would be the "B" in that comment while `cancelRun` (run first, then tasks) is the "A". Postgres
would detect the cycle after `deadlock_timeout` (1 s) and abort one transaction with `40P01`. The order
matters even though nothing would be silently corrupted.

---

## 5. Writing events in the transaction, publishing after COMMIT

Every orchestrator method now has this shape:

```ts
const { jobs, events } = await this.db.transaction(async (tx) => {
  // …change task_runs / workflow_runs…
  const events = await appendEvents(tx, run.id, [...]);
  return { jobs, events };
});
await this.afterCommit(run.id, { jobs, events });
```

```ts
private async afterCommit(runId: string, effects: Effects): Promise<void> {
  await this.queue.enqueue(effects.jobs);
  if (effects.events.length > 0) {
    await this.bus.publish(runId, effects.events).catch((err: unknown) => {
      this.logger.warn({ err, runId }, 'Event publish failed; clients will catch up from the database');
    });
  }
}
```

Three things to notice:

1. **State and event commit together.** No crash can produce a `succeeded` task without its
   `task.succeeded` event, or the other way around. This is the core idea of the **transactional outbox
   pattern**: write the message to the database in the business transaction, deliver it afterwards.
2. **Publish happens after COMMIT, never before.** If we published first and the transaction then rolled back
   (fencing said "stale", or the DB failed), browsers would show an event that never happened.
   Publishing after COMMIT can only be *late* or *lost*, never *false*. Late and lost are both repaired from
   Postgres.
3. **A failed publish is swallowed (logged).** The state change is committed, so throwing now would make
   the worker think the task failed. The event is safe in Postgres, and streams will pick it up.

**Difference from a "real" outbox:** a classic outbox has a relay process that reads the outbox table and
publishes with retries, so delivery is guaranteed. We don't need the relay, because our *readers* poll
the table as a fallback (§8). The table is both the outbox and the read model.

---

## 6. Redis Pub/Sub internals

### 6.1 The commands

```
SUBSCRIBE flowforge:run:42          ← connection A: "deliver messages on this channel to me"
PUBLISH   flowforge:run:42 '[…]'    ← connection B: returns the number of receivers, e.g. (integer) 3
```

How Redis implements it: a hash table `channel → list of subscribed client connections`. `PUBLISH` looks up
the channel and **appends the message to each subscriber's output buffer**, then forgets it. That's all.

| Property | Consequence for us |
|---|---|
| **No storage** | A subscriber that isn't connected at that instant never sees the message, so we need replay from Postgres. |
| **No acknowledgement** | Redis doesn't know whether the API server processed it. |
| **At-most-once** | 0 or 1 delivery per subscriber. Our streams also handle duplicates (§8), because a *future* transport (or our test's tampered bus) might be at-least-once. |
| **Fan-out is O(subscribers)** | One PUBLISH to 3 API servers costs 3 buffer writes. It doesn't matter how many browsers each server has (see 6.2). |
| **Slow subscriber protection** | `client-output-buffer-limit pubsub 32mb 8mb 60`: a subscriber that falls behind (32 MB at once, or 8 MB for 60 s) is **disconnected**. Its messages are gone, and that's another reason for replay. |
| **Fire-and-forget across failover** | If Redis restarts, subscriptions vanish. ioredis re-subscribes automatically on reconnect, but messages published in between are lost, and our catch-up covers them. |

### 6.2 Pub/Sub vs Streams vs BullMQ: three Redis tools for three jobs

| | Pub/Sub | Redis Streams (`XADD`/`XREAD`) | BullMQ (lists + sorted sets) |
|---|---|---|---|
| Delivery | to **all** current subscribers | to all readers, **from any offset** | to **one** worker |
| Stored? | no | yes (until trimmed) | yes |
| Used for | **doorbell** (this phase) | could replace run_events + Pub/Sub | **work** distribution (Phase 3) |

Why not Redis Streams, which store and replay? Because we already need the events in **Postgres**. They
must commit atomically with the state change (§5), and Postgres is our durability story. Streams would be a
**second** copy that has to be kept consistent with the first: the dual-write problem from Phase 3 again.
Pub/Sub adds no second copy. It carries no truth, so it can't disagree with the truth.

### 6.3 One subscriber connection per process (`src/modules/events/event-bus.ts`)

A connection that has run `SUBSCRIBE` enters **subscriber mode**. Until it unsubscribes, it can only run
(P)SUBSCRIBE/UNSUBSCRIBE/PING. It can't `PUBLISH` or `GET`. So the bus uses **two** connections:

```ts
constructor(private readonly publisher: Redis, private readonly prefix: string, private readonly logger: Logger) {
  this.subscriber = publisher.duplicate();
  this.subscriber.on('message', (channel: string, raw: string) => this.dispatch(channel, raw));
}
```

Naively, each browser stream would open its own Redis connection. 10 000 browsers would mean 10 000 Redis
connections, each one a file descriptor and about 20 KB of memory on Redis. Instead, **one** subscriber
connection per process is shared by all streams in it, with reference counting per channel:

```ts
async subscribe(runId: string, listener: (events: RunEvent[]) => void): Promise<() => Promise<void>> {
  const channel = this.runChannel(runId);
  let set = this.listeners.get(channel);
  if (!set) {
    set = new Set();
    this.listeners.set(channel, set);
    await this.subscriber.subscribe(channel); // first listener for this run in this process
  }
  set.add(listener);
  return async () => {
    set.delete(listener);
    if (set.size === 0 && this.listeners.get(channel) === set) {
      this.listeners.delete(channel);
      await this.subscriber.unsubscribe(channel); // last one left
    }
  };
}
```

Five tabs watching run 42 on the same API server mean **one** Redis subscription and **five** listeners. The
`this.listeners.get(channel) === set` check prevents a subtle bug: if the last listener left and a new one
arrived (creating a fresh `Set`) before the old unsubscribe ran, we must not delete the new set.

Channel names carry a prefix (`EVENTS_CHANNEL_PREFIX`, default `flowforge`). Pub/Sub channels are **global
to the Redis server** and ignore the `SELECT`ed database number, so tests give every test file its own
prefix. That's the same trick as the unique BullMQ queue name per test file.

---

## 7. The SSE wire protocol

An SSE response is one HTTP response that never finishes on its own:

```http
HTTP/1.1 200 OK
Content-Type: text/event-stream; charset=utf-8
Cache-Control: no-cache, no-transform
Connection: keep-alive
X-Accel-Buffering: no

retry: 2000

id: 6
event: task.succeeded
data: {"runId":"f0a5…","seq":6,"type":"task.succeeded",…}

: keep-alive

id: 7
event: task.queued
data: {…}

```

The rules are short:

- Messages are separated by a **blank line**. Each line is `field: value`.
- `data:` is the payload. Several `data:` lines are joined with `\n`. We always send one JSON line.
- `event:` names the event. In the browser, `es.addEventListener('task.succeeded', …)` receives only those. Without
  `event:`, the generic `onmessage` gets it.
- `id:` is the important one. The browser remembers the last `id` it received, and when it **reconnects
  automatically** it sends it back as the `Last-Event-ID` request header. We use `seq`.
- `retry: 2000` tells the browser how many ms to wait before reconnecting after a drop.
- A line starting with `:` is a **comment**. Clients ignore it, which makes it the standard keep-alive.

Each response header has a job:

| Header | Why |
|---|---|
| `Content-Type: text/event-stream` | Makes `EventSource` accept the response. |
| `Cache-Control: no-cache, no-transform` | No caching. `no-transform` also stops proxies from gzip-compressing, because compressors **buffer** output and events would arrive in clumps, late. |
| `X-Accel-Buffering: no` | nginx buffers upstream responses by default. This header turns it off for this response. |
| `Connection: keep-alive` | Explicit for HTTP/1.1 proxies. |

Keep-alive comments matter because many load balancers close a connection that has been **idle** for some time
(AWS ALB defaults to 60 s, and many nginx configs use 60 s). A run waiting on a 5-minute retry backoff produces no events, so
without a comment every 15 s the proxy would cut the stream, the browser would reconnect, replay nothing, and
the cycle would repeat. That's harmless with `Last-Event-ID`, but noisy.

---

## 8. The delivery algorithm (`src/modules/events/events.routes.ts`)

The stream's invariant is:

> The client receives every event with `seq > cursor` **exactly once**, **in order**, even if Pub/Sub
> messages are lost, duplicated, or delayed past the database read.

### 8.1 The cursor

```ts
function readCursor(req: Request): number {
  const raw = req.header('last-event-id') ?? (typeof req.query.after === 'string' ? req.query.after : '0');
  const cursor = Number(raw);
  if (!Number.isInteger(cursor) || cursor < 0) throw badRequest('Event cursor must be a non-negative integer');
  return cursor;
}
```

`Last-Event-ID` (sent by the browser on automatic reconnect) takes priority over `?after=` (set by the app on a
deliberate first connect, §10). Validation happens **before** the 200 status line is written. After `writeHead`
we can't send a 400 any more. The same applies to `assertOwned`, which runs before the stream starts, so a
stranger gets a proper 404.

### 8.2 Step 1: subscribe first, then read the backlog

```ts
const unsubscribe = await bus.subscribe(runId, (events) => serialized(() => deliver(events)));
// …
serialized(async () => {
  await catchUp();                      // the backlog: everything after the cursor
  ...
});
```

Why this order? Try it the other way round, **read and then subscribe**:

```
t1  stream: SELECT … WHERE seq > 0  → events 1..5
t2  worker: COMMIT event 6; PUBLISH 6   → nobody subscribed yet → gone
t3  stream: SUBSCRIBE
t4  …run finishes; no more events. The client never sees 6 (until the 15 s catch-up, if it's still connected).
```

Subscribing first closes the window. Anything published after the subscription is active reaches us, and
anything committed before it is in the backlog read. Some events may arrive **both** ways, and §8.4 handles that.

This is a general rule for **any "snapshot + change feed" system**: start listening for changes **before**
taking the snapshot, then de-duplicate. Kubernetes informers (LIST + WATCH from a resourceVersion), database
replication (snapshot + WAL position), and our Phase 6 frontend all follow it.

### 8.3 Step 2: one step at a time (a promise-chain mutex)

Three things can trigger delivery at any moment: the initial backlog read, a Pub/Sub message, and the timer.
If two ran **concurrently**, both could decide "seq 8 is next" and send it twice, or one could send 9
before the other had sent 8. So they all go through one queue:

```ts
let queue: Promise<void> = Promise.resolve();
const serialized = (fn: () => Promise<void>) => {
  queue = queue.then(fn).catch((err: unknown) => {
    logger.warn({ err }, 'Stream step failed; closing so the client reconnects');
    close();
  });
};
```

Each new step is chained after the previous one, so the steps run strictly one after another. That's a
mutex in four lines. It works because Node is single-threaded: assigning `queue = queue.then(...)` is atomic
with respect to other callbacks.

On error (for example, the DB is down), the stream **closes** instead of continuing in an unknown state.
The browser reconnects with its `Last-Event-ID` and the new stream starts clean, which is safer than trying
to repair an in-memory state machine.

### 8.4 Step 3: deliver, deduplicate, or detect a gap

```ts
const deliver = async (events: RunEvent[]) => {
  for (const e of events) {
    // Duplicate/stale. (Not needed for CORRECTNESS — the gap branch below would re-read Postgres for
    // seq > lastSent and find nothing new — but it saves that query.)
    if (closed || e.seq <= lastSent) continue;
    if (e.seq === lastSent + 1) send(e);
    else return catchUp(); // gap: the database has everything up to e.seq
  }
};

const catchUp = async () => {
  while (!closed) {
    const events = await loadEventsAfter(db, runId, lastSent, 500);
    for (const e of events) if (!closed) send(e);
    if (events.length < 500) return;
  }
};
```

| Incoming `seq` | Meaning | Action |
|---|---|---|
| `≤ lastSent` | Duplicate: the backlog read and Pub/Sub overlapped, or the message is stale | drop |
| `= lastSent + 1` | Next in line (the normal case, with zero DB queries) | send |
| `> lastSent + 1` | A message was lost in between | re-read Postgres from `lastSent` |

The gap case is safe **because** of §4.3: event 10 exists only because 8 and 9 committed earlier, so the
query is guaranteed to find them.

Note the comment on the duplicate line. A sabotage experiment (§13) showed that **removing** that line breaks
nothing: a stale message falls into the gap branch, which queries `seq > lastSent` and sends only what's
new. The line is an optimisation, not a correctness guard, and the comment says so.

`catchUp` pages in batches of 500, so a client reconnecting to a 100 000-event run doesn't make the server
load everything into memory at once.

### 8.5 Step 4: the safety-net timer

```ts
const timer = setInterval(() => {
  serialized(async () => {
    if (!closed) res.write(': keep-alive\n\n');
    await catchUp();
  });
}, catchUpIntervalMs);   // SSE_CATCHUP_INTERVAL_MS, default 15 000
```

Gap detection needs a **later** event to reveal a missing one. If the **last** message (say
`run.succeeded`) is lost, nothing follows it, so nothing reveals the gap. The timer covers exactly this case:
the worst outcome of a lost final message is 15 s of extra delay. It also sends the keep-alive (§7).

Cost: one indexed query per open stream every 15 s. 10 000 open streams make about 670 queries/s, each a
tiny index range scan. That's acceptable. Shortening the interval trades DB load for worst-case latency.

### 8.6 Step 5: end of stream, and cleanup

```ts
const send = (event: RunEvent) => {
  res.write(`id: ${event.seq}\nevent: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
  lastSent = event.seq;
  if (TERMINAL_RUN_EVENTS.has(event.type)) close();
};
```

After `run.succeeded`, `run.failed` or `run.cancelled`, nothing more can happen to the run (except a
resume, after which the client opens a new stream from its cursor), so we end the response. Without that,
every finished run viewed in the UI would keep a connection, a timer and a subscription open forever.

```ts
function close() {
  if (closed) return;
  closed = true;
  clearInterval(timer);
  void unsubscribe().catch(() => {});
  res.end();
}
req.on('close', close); // browser tab closed / navigated away → release the subscription
```

`req.on('close')` is the **leak prevention**. Every stream holds a timer, a listener and possibly a Redis
subscription. If they weren't released when the browser goes away, a busy server would slowly run out of memory.

There's one subtle case: a client that connects to an **already finished** run with `Last-Event-ID` equal to
the terminal event's seq has nothing to replay, so `send` never runs and never closes the stream. We check
for it explicitly:

```ts
const tail = await loadEventsAfter(db, runId, lastSent - 1, 1);
if (tail[0] && TERMINAL_RUN_EVENTS.has(tail[0].type)) close();
```

### 8.7 A note on `EventSource` and closing

When the server ends a stream normally, a browser `EventSource` **reconnects anyway** after `retry` ms, because
the spec treats the end as a dropped connection. Our server would then replay nothing and close again, every
2 s. Clients should therefore call `es.close()` themselves when they receive a terminal event. The Phase 6 hook
will do that. (`HTTP 204` is the spec's way to say "stop reconnecting", but we can only send it before the stream
starts.)

---

## 9. Authenticating a stream

`GET /api/runs/:id/stream` uses the same `authenticate` middleware as everything else: a `Bearer` access
token in the `Authorization` header. The catch is that **the browser's `EventSource` cannot set request
headers**. The options:

| Option | How | Trade-off |
|---|---|---|
| **Cookie** | The access token travels in a cookie. `EventSource` sends cookies (`withCredentials`) | Needs CSRF thinking for every other endpoint. Our refresh cookie is deliberately scoped to `/api/auth` (AUTH.md). |
| **Token in the URL** | `?access_token=…` | URLs end up in proxy logs, browser history and `Referer`. Acceptable only with a **short-lived, single-use ticket** (`POST /stream-tickets` → 30 s ticket). |
| **fetch-based SSE client** | `fetch()` with headers, then parse `text/event-stream` from `res.body` | You reimplement reconnect and `Last-Event-ID` (about 60 lines). Full control, normal auth. |

We choose the **fetch-based client** for Phase 6. It keeps one auth mechanism, and it lets the client
refresh an expired access token **before** reconnecting. `test/fixtures/sse-client.ts` is already a
minimal version of it.

**A known gap:** the token is checked **at connect time**. A stream opened at minute 14 of a 15-minute token
keeps streaming after the token expires. That's acceptable here, since the stream only reveals the run the user
was authorized for a moment ago and closes when the run ends. A stricter system would close streams at token
expiry (`setTimeout(close, exp - now)`), forcing a reconnect with a fresh token.

---

## 10. How a client should use this: snapshot + stream

```
1.  GET /api/runs/:id               → { run: { …, eventSeq: 37 }, tasks: [...], definition }
2.  GET /api/runs/:id/stream?after=37
3.  apply each event to the local copy of the snapshot
4.  on disconnect → reconnect with Last-Event-ID = last seq applied
```

`eventSeq` is returned with the run (it's a column), so the snapshot says "this picture is accurate up to
event 37". The client streams **from there**: no replay of what the snapshot already shows, and nothing
missing between them.

The snapshot reads `workflow_runs` and `task_runs` in separate statements, so a task row can be slightly
**newer** than `eventSeq` says. The client then re-applies an event whose effect it already has. This is
harmless as long as applying an event is **idempotent**: "set task b's status to succeeded", never "increment
the succeeded counter". Write the reducer that way, and an event applied twice is the same as applied once.

---

## 11. Near-instant cancellation through a control channel

Phase 4's cancellation was safe but slow. The worker found out at its next heartbeat (up to
`HEARTBEAT_INTERVAL_MS`, 5 s), so a cancelled 30-second HTTP call kept its worker slot for up to 5 s.

Now `cancelRun` also rings a second doorbell, **after** COMMIT:

```ts
// src/modules/execution/orchestrator.ts — cancelRun
await this.afterCommit(runId, { jobs: [], events: result.events });
if (result.runningIds.length > 0) {
  await this.bus.publishControl({ type: 'cancel', taskRunIds: result.runningIds }).catch((err: unknown) => {
    this.logger.warn({ err, runId }, 'Cancel signal not published; workers will notice via heartbeat');
  });
}
```

Every worker process listens on one `…:control` channel:

```ts
// src/worker.ts
await bus.subscribeControl((msg) => {
  if (msg.type === 'cancel') processor.abort(msg.taskRunIds);
});
```

The processor keeps a map of what **this** process is executing right now:

```ts
// src/modules/execution/task-processor.ts
const inFlight = new Map<string, AbortController>();
// … in processTask:  inFlight.set(taskRunId, controller);  …  finally { inFlight.delete(taskRunId); }

function abort(taskRunIds: readonly string[]): number {
  let aborted = 0;
  for (const id of taskRunIds) {
    const controller = inFlight.get(id);
    if (controller && !controller.signal.aborted) {
      controller.abort(new TaskOwnershipLostError());
      aborted++;
    }
  }
  return aborted;
}
```

The message is **broadcast** to all workers, because the orchestrator doesn't track which process runs what.
`workerId` is in the database, but channels per worker would add bookkeeping for little gain. Workers that don't
have the task ignore it, which is a map lookup.

Aborting the controller does exactly what a timeout does (Phase 3): `fetch` aborts, and `withTimeout`'s race
rejects immediately even if the executor ignores the signal. The processor then calls `completeTask`, and
the **fencing check rejects it** because the task is already `cancelled` in Postgres.

**Two paths, one truth:**

| | Fast path (Pub/Sub) | Safe path (heartbeat) |
|---|---|---|
| Latency | milliseconds | ≤ heartbeat interval |
| Can be lost? | yes | no: it re-reads Postgres every interval |
| Decides anything? | no, it only says "check now" | no, Postgres already decided |

The fast path can be lost at no risk. It's an **optimisation layered on a correct mechanism**, which is how
to add any cache or notification safely: the system must be correct with it switched off.

---

## 12. Running many API servers

What changes when there are 3 API instances behind a load balancer?

- **Any instance can serve any stream.** All of them can read Postgres and subscribe to Redis. No sticky
  sessions are needed.
- **Workers don't know where the browsers are.** They publish to a channel, and Redis fans out to whichever
  instances subscribed. That decoupling is the reason Pub/Sub sits in the middle.
- **Deploys:** `server.close()` waits for open connections to finish, but SSE connections never finish. The API
  process therefore closes idle connections, gives in-flight requests a 2 s grace period, then drops the
  remaining streams:

  ```ts
  // src/api.ts
  server.closeIdleConnections();
  setTimeout(() => server.closeAllConnections(), 2_000).unref(); // grace period, then drop streams
  ```

  Browsers reconnect (with `Last-Event-ID`) and the load balancer routes them to a live instance. Nothing is
  lost, because the cursor is on the client and the events are in Postgres. The stream server holds **no state
  that matters**.
- **Reconnect storms:** if an instance holding 5 000 streams dies, 5 000 browsers reconnect after about 2 s, all at
  once. Each reconnect costs one indexed query. To spread them out, a client can add **jitter** to its
  reconnect delay (the same thundering-herd fix as retry backoff in RELIABILITY.md §3).
- **Per-instance resources:** each stream costs one socket, one timer, one closure, and a share of one Redis
  subscription. Node handles tens of thousands of idle sockets. The limits are usually file descriptors
  (`ulimit -n`) and proxy connection caps.

---

## 13. Testing it, and proving every mechanism matters

### 13.1 Why real sockets

Supertest buffers the entire response and resolves when it **ends**. That's great for "replay a finished run and
close" (it even proves that the server closes), but useless for watching live events. So tests that need
streaming do `app.listen(0)` and use `test/fixtures/sse-client.ts`, a small parser over `fetch()` that speaks the
wire format from §7.

### 13.2 Simulating a misbehaving network deterministically

Pub/Sub failures are rare and timing-dependent, so waiting for one in a test would be flaky. Instead the tests
start a **second API instance** sharing the database, and give it a **tampered bus**:

| Test | Bus behaviour | Proves |
|---|---|---|
| detects a gap… | drops every message starting at an even seq | gap → Postgres re-read (catch-up timer set to 60 s, so it can't be the timer) |
| ignores duplicate and stale… | delivers every message twice, and replays all older ones | exactly-once output despite at-least-once input |
| subscribes BEFORE reading the backlog | SUBSCRIBE takes 1 s to become effective, and the run finishes inside that window | the ordering in §8.2 |
| NO notifications at all | `SilentEventBus` (publishes nothing) | the 15 s safety net (set to 200 ms here) |

The main app sets `SSE_CATCHUP_INTERVAL_MS=60000`. In the live test, events arriving within milliseconds
**must** have come through Pub/Sub, and the test also asserts `stream.comments === 0` (no timer tick happened).

For cancellation, `cancel-signal.test.ts` sets the heartbeat to 60 s, so only Pub/Sub can stop the task quickly.
It watches BullMQ's **active job count**, which is the honest measure of "worker slot freed". It includes a
**control experiment**: the same scenario with a worker that doesn't listen stays busy. Without the
control, a green result could just mean the measurement was broken.

### 13.3 Sabotage results

Each mechanism was broken on purpose, and the suite was run against it:

| # | Sabotage | Result |
|---|---|---|
| 1 | Gap branch sends the out-of-order event instead of catching up | ❌ "detects a gap" fails |
| 2 | Timer sends keep-alives but no longer catches up | ❌ "NO notifications" fails (times out) |
| 3 | Orchestrator never publishes | ❌ live, terminal-close and cancellation stream tests fail (only the 60 s timer could deliver) |
| 4 | Processor's `abort()` does nothing | ❌ "aborts the executing task within milliseconds" fails (3.1 s, the full HTTP call) |
| 5 | Remove the `seq ≤ lastSent` duplicate check | ✅ **still passes.** See §8.4: the gap branch makes duplicates harmless. The check is an optimisation, and its comment was corrected. |
| 6 | Read the backlog, **then** subscribe | ❌ "subscribes BEFORE reading" fails (the last events are never delivered) |

Number 5 is the lesson of this phase's testing. A test staying green under sabotage means **either** the test
is weak **or** the code you removed wasn't doing what you thought. Here it was the second. Finding that out
changed the code's documentation instead of adding a fake test.

Full suite: **124 tests** (35 shared + 89 server), green 3 runs in a row.

---

## 14. Failure scenarios

| What fails | What the user sees | Why it's OK |
|---|---|---|
| A Pub/Sub message is lost | the next event arrives normally, and the missing ones are filled from Postgres first | gap detection (§8.4) |
| The **last** message is lost | that event arrives ≤ 15 s late | catch-up timer (§8.5) |
| Redis is down entirely | updates arrive every 15 s instead of instantly. Cancel takes effect at the next heartbeat. (Task execution also stops, because BullMQ needs Redis; that's Phase 3's failure mode, not this phase's.) | every Pub/Sub path has a Postgres fallback |
| The API instance dies mid-stream | the browser reconnects after `retry` (2 s) to another instance and resumes from `Last-Event-ID` | stateless stream servers, cursor on the client |
| The browser sleeps for an hour | it reconnects and receives the backlog in pages of 500 | durable log |
| Postgres is briefly down | the stream step fails, the stream closes, the browser reconnects and resumes | fail closed and restart clean (§8.3) |
| The worker crashes after COMMIT, before PUBLISH | the event arrives ≤ 15 s late | events committed with state (§5) |
| A proxy buffers the response | events arrive in clumps | `X-Accel-Buffering: no`, `no-transform` (§7) |
| An idle proxy timeout | none: keep-alive comments every 15 s | §7 |

---

## 15. Remaining limitations (honest list)

1. **`run_events` grows forever.** A retention job (delete events of runs finished more than N days ago, or
   partition the table by month and drop old partitions) belongs in Phase 8.
2. **One hot row per run** (§4.4). Fine for hundreds of tasks per run, not for thousands per second.
3. **`task.log` takes the run lock.** A task that logs in a tight loop would contend with the scheduler. A real
   system would buffer logs, or store them outside the ordered event stream.
4. **No per-user connection limit.** A malicious client could open thousands of streams. Rate limiting is Phase 8.
5. **Token checked only at connect** (§9).
6. **Streams are per run.** "All my runs" (a dashboard) would need a per-user channel and cursor. That's the
   same design with `owner_id` instead of `run_id`, and is deferred until the UI needs it.

---

## 16. Try it yourself

```bash
npm run infra:up
cd apps/server && npm run db:migrate
npm run dev:api        # terminal 1
npm run dev:worker     # terminal 2
```

```bash
B=http://localhost:4000/api
TOKEN=$(curl -s -X POST $B/auth/register -H 'content-type: application/json' \
  -d '{"email":"me@example.com","password":"password123","name":"me"}' | jq -r .accessToken)
WF=$(curl -s -X POST $B/workflows -H "authorization: Bearer $TOKEN" -H 'content-type: application/json' \
  -d '{"name":"demo","definition":{"tasks":[
        {"key":"wait","name":"wait","type":"http","dependsOn":[],"config":{"method":"GET","url":"https://httpbin.org/delay/3"}},
        {"key":"hello","name":"hello","type":"log","dependsOn":["wait"],"config":{"message":"done waiting"}}]}}' \
  | jq -r .workflow.id)
RUN=$(curl -s -X POST $B/workflows/$WF/runs -H "authorization: Bearer $TOKEN" -H 'content-type: application/json' -d '{}' | jq -r .run.id)

curl -N $B/runs/$RUN/stream -H "authorization: Bearer $TOKEN"                          # live
curl -N $B/runs/$RUN/stream -H "authorization: Bearer $TOKEN" -H 'Last-Event-ID: 4'    # resume
curl -s "$B/runs/$RUN/events?after=0" -H "authorization: Bearer $TOKEN" | jq '.events[] | [.seq,.type,.taskKey]'
```

Watch the raw Pub/Sub traffic while a run executes:

```bash
docker compose exec redis redis-cli PSUBSCRIBE 'flowforge:*'
```

Look at the counter and the log side by side:

```sql
SELECT id, status, event_seq FROM workflow_runs ORDER BY created_at DESC LIMIT 1;
SELECT seq, type, task_key, data FROM run_events WHERE run_id = '<id>' ORDER BY seq;
```

---

## 17. Debugging exercises

1. **The stuck spinner.** A user reports "the run finished 10 seconds ago but my UI still says running, and then
   it suddenly updated." No errors in the API logs. Name the most likely cause, the log line you'd search the
   **worker** logs for, and why the UI did eventually update. *(Hint: §5 and §8.5.)*
2. **The doubled log line.** Someone "optimises" `deliver` to `if (e.seq > lastSent) send(e)`. Which test
   fails, and what does the user see? Construct the exact sequence of messages that causes it.
3. **Deadlock in production.** After a refactor, Postgres logs `ERROR: deadlock detected` about once a day,
   always with one `cancelRun` transaction and one other. What rule was probably broken, and how would you find
   the offending code? *(§4.5.)*
4. **Memory leak.** Heap snapshots show `Set` objects in `RedisEventBus.listeners` growing over days, even
   though run counts are flat. Which line in `streamRunEvents` would you check first, and which client behaviour
   (that a browser never does but a buggy script might) could trigger it?
5. **The 60-second disconnect.** In staging behind nginx, streams for runs with long retry backoffs reconnect
   exactly every 60 s. Which setting is involved, and which part of our code is supposed to prevent it? Why might
   it still happen if someone set `SSE_CATCHUP_INTERVAL_MS=90000`?

---

## 18. Self-check

1. Why can't the global `id BIGSERIAL` be the reconnect cursor? Draw the two-transaction timeline.
2. What exactly makes `seq` contiguous **and** commit-ordered? What would change if `appendEvents` were called
   without the run row already locked?
3. Why is the event published **after** COMMIT? What goes wrong if it's published **before**?
4. Why subscribe **before** reading the backlog? Name another system that uses the same rule.
5. Which kind of lost message can gap detection **not** detect, and what covers it?
6. Why does the stream close after a terminal event, and why must the client also call `es.close()`?
7. Why do we keep **one** Redis subscriber connection per process, and why does it have to be a separate connection?
8. Why don't events include task outputs?
9. What happens to open streams during a deploy, and why is nothing lost?
10. The cancel Pub/Sub message is lost. What happens, and how long does it take?

---

## 19. Interview questions

1. **"Design live progress updates for a job system with many API servers."**
   Durable event log written in the same transaction as the state change, with per-entity contiguous sequence
   numbers. A Pub/Sub broadcast as a lossy notification layer. SSE with `Last-Event-ID` for resume.
   Subscribe-then-read, deduplicate by seq, gap-fill from the log, periodic catch-up. Stateless stream servers.
2. **"SSE vs WebSockets: when would you pick each?"** One-way updates over standard HTTP with built-in resume →
   SSE. Bidirectional, low-latency, or binary → WebSocket. Mention HTTP/1.1's 6-connection limit and HTTP/2.
3. **"Redis Pub/Sub vs Redis Streams vs Kafka for this?"** Pub/Sub: no storage, at-most-once, cheap fan-out.
   Streams: stored, replayable, consumer groups. Kafka: partitioned, durable log, ordering per partition.
   We already need durability in Postgres (atomic with state), so a second durable copy would be a dual write.
4. **"How do you guarantee clients don't miss events across reconnects?"** Monotonic, gap-free cursor
   assigned in commit order, a replayable log, the client sends its cursor, and the server replays `> cursor`
   before going live.
5. **"What is the transactional outbox pattern?"** Write the message to a table in the same transaction as the
   business change, deliver it asynchronously. It solves the dual write between a DB and a broker. Compare it
   to our variant, where readers poll the outbox instead of a relay pushing it.
6. **"How would you scale this to 100 k concurrent viewers?"** One Redis subscription per process per channel
   (multiplexing), HTTP/2, connection caps per user, jittered reconnects, catch-up interval vs DB load, read
   replicas for replay queries, and splitting hot runs' event streams if one entity's lock becomes the bottleneck.
