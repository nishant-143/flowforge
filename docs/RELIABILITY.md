# FlowForge — Reliability Deep Dive (Phase 4)

> Paths are relative to `apps/server/src/` unless they start with `packages/`.
> Prerequisites: [EXECUTION_ENGINE.md](EXECUTION_ENGINE.md) (claims, run lock, golden rule),
> [WORKFLOWS.md](WORKFLOWS.md) (compare-and-set).

## 0. What this phase solves

Phase 3 worked when everything went right. Distributed systems are defined by what happens when things
go wrong. Phase 3 ended with this list of gaps:

| Gap after Phase 3 | Phase 4 mechanism | Section |
|---|---|---|
| A flaky API (503 once) permanently fails the task | **Retries** with exponential backoff + jitter, retryable vs permanent errors, `Retry-After` | §3 |
| No record of *what happened* on each try | **`task_attempts`** history | §4 |
| `kill -9` on a worker → task stuck `running` forever | **Heartbeats** + **reconciler** "lost task" sweep | §5, §7 |
| A frozen worker wakes up and overwrites newer state | **Fencing tokens** (the attempt number) | §6 |
| Crash between COMMIT and enqueue → run stuck | **Reconciler** "stuck queued" sweep | §7 |
| No way to stop a run | **Cancellation**, reaching into the running `fetch` | §8 |
| Fixing a failure means re-running everything | **Resume** — re-run only failed/skipped, reuse succeeded outputs | §9 |
| "It recovers from crashes" is just a claim | **Chaos test**: SIGKILL a real worker process mid-request | §10 |

### Files

```
packages/shared/src/retry.ts            computeRetryDelay (backoff + equal jitter + Retry-After)
db/schema.ts                            + task_runs.heartbeat_at, next_attempt_at; workflow_runs.resume_count;
                                          task_attempts table; attempt_status enum
drizzle/0003_reliability.sql            additive migration (safe on a live database)
config/env.ts                           HEARTBEAT_INTERVAL_MS, STALE_TASK_AFTER_MS, STUCK_QUEUED_AFTER_MS, RECONCILE_INTERVAL_MS
modules/execution/
  executors/types.ts                    TaskError gains `retryable`
  executors/http.ts                     status-code classification, parseRetryAfter
  queue.ts                              delayed jobs (delayMs)
  task-processor.ts                     heartbeat loop, ownership-loss abort, fenced completion
  orchestrator.ts                       rewritten: fenced completeTask w/ retry branch, cancelRun, resumeRun
  reconciler.ts                         NEW: self-healing loop with advisory lock
  runs.service.ts / runs.routes.ts      POST /runs/:id/cancel, POST /runs/:id/resume, attempts in GET
worker.ts                               starts the reconciler; stops it on shutdown
test/reliability.test.ts                15 tests: retries, reconciler, fencing, cancel, resume
test/chaos.test.ts                      SIGKILL a real worker process
test/run-helpers.ts                     startRun / waitFor / waitForRun shared by tests
```

---

## 1. A taxonomy of failure

Before fixing failures, classify them — each class needs a different response.

| Class | Examples | Right response |
|---|---|---|
| **Transient** | 503, 429, connection reset, DNS hiccup, timeout | Wait and **retry** |
| **Permanent** | 404, 400, invalid template, bad JSONata | **Fail fast** — retrying wastes time and load |
| **Process crash** | `kill -9`, OOM killer, VM disappears | **Detect** (nobody else will tell you) and **reassign** |
| **Process freeze** | long GC pause, CPU-starved container, laptop sleep | Same as crash — *plus* the frozen process may wake up later and act on stale beliefs (**fencing**) |
| **Lost message** | crash between COMMIT and enqueue, Redis data loss | **Reconcile** from the source of truth |
| **Human decision** | "stop this run", "the API is fixed, continue" | **Cancel** / **Resume** |

The deepest problem in that table: **from the outside, a crashed process and a very slow process look
identical.** There is no message "I died". The only tool any distributed system has is: *if I haven't
heard from you in T seconds, I'll act as if you're dead* — and then design so that being wrong about
that is harmless. Heartbeats (§5) implement the first half; fencing (§6) the second.

---

## 2. Schema changes (`drizzle/0003_reliability.sql`)

```sql
ALTER TABLE "task_runs" ADD COLUMN "heartbeat_at" timestamp with time zone;
ALTER TABLE "task_runs" ADD COLUMN "next_attempt_at" timestamp with time zone;
ALTER TABLE "workflow_runs" ADD COLUMN "resume_count" integer DEFAULT 0 NOT NULL;
CREATE TYPE "public"."attempt_status" AS ENUM('succeeded', 'failed', 'cancelled');
CREATE TABLE "task_attempts" ( id, task_run_id → task_runs, attempt, status, error jsonb,
                               worker_id, started_at, finished_at );
CREATE UNIQUE INDEX "task_attempts_task_attempt_unique" ON "task_attempts" ("task_run_id","attempt");
CREATE INDEX "task_runs_status_heartbeat_idx" ON "task_runs" ("status","heartbeat_at");
```

| Column | Why |
|---|---|
| `heartbeat_at` | Last proof of life from the worker executing the task (§5) |
| `next_attempt_at` | When a scheduled retry is due — lets the reconciler tell "waiting on purpose" from "stuck" (§7) |
| `resume_count` | Audit: how many times a human resumed this run |
| `task_attempts` | Immutable history of every finished attempt (§4) |
| index `(status, heartbeat_at)` | The reconciler's "running with stale heartbeat" query reads only matching index entries |

**Every change is additive** (new nullable columns, new table). That matters operationally: during a
rolling deploy, old code still running against the new schema keeps working. A migration that renames
or drops a column would break the old version mid-deploy (the "expand → migrate → contract" pattern).

---

## 3. Retries

### 3.1 Who owns retries: BullMQ or us?

BullMQ has built-in `attempts` + `backoff` options. We **don't** use them. Retry state is owned by the
orchestrator and stored in Postgres, because:
- The **source of truth** is Postgres. If BullMQ retried silently, `task_runs` wouldn't know a retry
  is pending — the UI would show nothing and the reconciler couldn't distinguish "waiting for retry"
  from "lost".
- The retry decision needs **domain knowledge** (is a 404 worth retrying? did the server send
  `Retry-After`? what's this task's policy?).
- Each attempt needs its own **fencing token** (attempt number) and **history row**.

BullMQ is used only for what it's good at: holding a delayed job and delivering it on time.

### 3.2 Classifying errors: `retryable`

`executors/types.ts`:
```ts
export class TaskError extends Error {
  constructor(message: string, readonly details: Record<string, unknown> = {}, readonly retryable = false) { … }
}
```

`executors/http.ts`:
```ts
const RETRYABLE_STATUS = new Set([408, 425, 429, 500, 502, 503, 504]);
…
} catch (err) {
  if (ctx.signal.aborted) throw ctx.signal.reason;              // timeout/cancel: not a network error
  throw new TaskError(`Request failed: …`, {}, true);            // DNS, refused, reset → transient
}
…
if (!response.ok) {
  const retryAfterMs = parseRetryAfter(response.headers.get('retry-after'));
  throw new TaskError(`HTTP ${response.status} …`, { status, body, ...(retryAfterMs !== undefined && { retryAfterMs }) },
                      RETRYABLE_STATUS.has(response.status));
}
```
- **408/425/429/5xx** are about *the server's state right now* → may succeed later.
- **Other 4xx** are about *your request* → it will be equally wrong next time.
- **501 Not Implemented** is a 5xx that is *not* transient — that's why it's an allow-list, not
  "every 5xx".

`task-processor.ts` → `serializeError` gives **every** error an explicit verdict:
```ts
if (err instanceof TaskError)        return { name, message, retryable: err.retryable, ...err.details };
if (err instanceof TaskTimeoutError) return { name, message, retryable: true };   // may be faster next time
if (err instanceof TaskOwnershipLostError || err instanceof TemplateError)
                                     return { name, message, retryable: false };
if (err instanceof Error)            return { name, message, retryable: false };  // unexpected = probably a bug
```
Unknown exceptions default to **not** retryable: an unexpected `TypeError` is most likely a bug, and
retrying a bug three times just triples the noise and hides it.

### 3.3 The retry branch — `Orchestrator.completeTask`

```ts
if (!result.ok && result.error.retryable === true && attempt < current.maxAttempts) {
  const policy = definition.tasks.find((t) => t.key === current.taskKey)!.retry;
  const delayMs = computeRetryDelay(policy, attempt, Math.random(), result.error.retryAfterMs);
  await tx.update(taskRuns)
    .set({ status: 'queued', error: result.error, queuedAt: now,
           nextAttemptAt: new Date(now.getTime() + delayMs), workerId: null, heartbeatAt: null })
    .where(eq(taskRuns.id, taskRunId));
  return { outcome: 'retry_scheduled', jobs: [{ runId, taskRunId, attempt: attempt + 1, delayMs }] };
}
```
- It runs inside the same locked, fenced transaction as every completion (§6).
- The task goes back to **`queued`** — it is never "failed" while retries remain, so its descendants
  stay `pending` (not skipped) and the run stays `running`.
- `error` keeps the last error so the UI can show "retrying after: HTTP 503".
- The job is enqueued **after commit** with `delayMs` and the **next** attempt number.

### 3.4 Backoff and jitter — `packages/shared/src/retry.ts`

```ts
export function computeRetryDelay(policy, failedAttempt, random = Math.random(), retryAfterMs?) {
  const base = policy.backoff === 'fixed' ? policy.initialDelayMs : policy.initialDelayMs * 2 ** (failedAttempt - 1);
  const capped = Math.min(base, MAX_RETRY_DELAY_MS);              // 10 minutes
  const jittered = capped / 2 + random * (capped / 2);            // equal jitter: [delay/2, delay]
  const serverMinimum = Math.min(retryAfterMs ?? 0, MAX_RETRY_DELAY_MS);
  return Math.round(Math.max(jittered, serverMinimum));
}
```

**Exponential backoff** (initialDelay 1 s):

| After attempt | Base delay | With equal jitter |
|---|---|---|
| 1 | 1 s | 0.5 – 1 s |
| 2 | 2 s | 1 – 2 s |
| 3 | 4 s | 2 – 4 s |
| 4 | 8 s | 4 – 8 s |
| 20 | 524,288 s (6 days!) | capped → 5 – 10 min |

Why exponential: if a service is overloaded, hammering it every second keeps it overloaded. Backing off
gives it room to recover; each failure is evidence the problem is not momentary.

**Why jitter — the thundering herd.** A downstream API blips at 10:00:00 and 500 tasks fail at the same
instant. Without jitter they all retry at exactly 10:00:01, then 10:00:03, then 10:00:07 — synchronised
spikes of 500 requests that can knock the recovering API over again, every time. Jitter spreads each
wave across a window.
- **Full jitter** `[0, delay]`: maximum spread, but may retry almost immediately.
- **Equal jitter** `[delay/2, delay]` (ours): still spreads, keeps a guaranteed minimum wait.

`random` is a parameter (default `Math.random()`) — **dependency injection for randomness** so tests can
pin it: `computeRetryDelay(exp, 3, 0) === 2000`, `computeRetryDelay(exp, 3, 1) === 4000`. Another test
runs 200 calls and asserts > 150 distinct values: jitter really spreads.

**`Retry-After`**: if the server says when to come back (429/503 often do), never come back sooner.
`parseRetryAfter` handles both formats: delta-seconds (`"120"`) and an HTTP date.

### 3.5 How a delayed job waits — BullMQ's `delayed` sorted set

`queue.ts`: `opts: { jobId, ...(delayMs > 0 && { delay: delayMs }) }`. BullMQ stores the job id in
`bull:tasks:delayed`, a **sorted set scored by its due timestamp**, and updates the `marker` sorted set
with the next due time. Blocked workers' `BZPOPMIN` on the marker wakes them when the earliest delayed
job becomes due; it's moved to `wait` and processed normally. No worker sits idle "sleeping" through a
backoff — a 10-minute delay costs nothing but a sorted-set entry.

### 3.6 The idempotency key stays the same across attempts

`Idempotency-Key: <runId>:<taskKey>` — no attempt number. The key identifies the **logical operation**
("charge for this run's payment step"), not the try. If attempt 1 actually succeeded on the server but
the response was lost (timeout), attempt 2 with the same key lets an idempotent API answer "already
done" instead of charging twice. The retry test asserts every attempt sent the identical key.

### 3.7 Evidence
| Test | Shows |
|---|---|
| 503 twice, `maxAttempts: 3` | attempts `[failed, failed, succeeded]`, gap ≥ 45 ms for a 100 ms fixed backoff, same idempotency key |
| 404 with `maxAttempts: 5` | exactly 1 attempt, `retryable: false` |
| always failing, `maxAttempts: 2` | 2 attempts, then failed, descendant skipped |
| 429 + `Retry-After: 1` with a 10 ms policy | second attempt starts ≥ 950 ms later |
| template error, `maxAttempts: 3` | 1 attempt (same input → same failure) |

---

## 4. Attempt history — `task_attempts`

`task_runs` holds **current** state (one row per task, overwritten). `task_attempts` is
**append-only history** (one row per finished attempt, never updated):

```
task_run "payment"   status=succeeded  attempt=2
  ├── attempt 1  failed     worker=mac:29918  WorkerLostError   10:00:01 → 10:00:03
  └── attempt 2  succeeded  worker=survivor                     10:00:03 → 10:00:05
```

Written in three places, always inside the run-locked transaction:

| Path | Status written |
|---|---|
| `completeTask` (worker result or reconciler's WorkerLostError) | `succeeded` / `failed` |
| `cancelRun` for tasks that were executing | `cancelled` |

`UNIQUE(task_run_id, attempt)` guarantees one record per attempt even if two code paths race — and the
fencing check (§6) already ensures only the owner records, so the constraint is a backstop.
`GET /api/runs/:id` now returns `tasks[].attempts[]` (grouped with `Map.groupBy`, which is why the TS
target moved to ES2024).

---

## 5. Heartbeats — proving you're alive

### 5.1 Why our own heartbeat, when BullMQ already has a lock?
BullMQ's lock (EXECUTION_ENGINE.md §3.4–3.5) detects dead workers too, but:
- It lives in **Redis**, and its consequence is "re-deliver the job". Re-delivery hits our claim
  (`status = 'queued'`), sees `running`, and drops the job — the task stays stuck. BullMQ cannot update
  *our* state.
- We need the liveness signal **in Postgres**, next to the state it guards, so a single transactional
  decision can say "this attempt is dead → record failure → retry or fail → skip descendants".
- The same heartbeat doubles as our **cancellation and ownership channel** (§8).

### 5.2 The code — `task-processor.ts`
```ts
const controller = new AbortController();                        // ONE controller: timeout, cancel, takeover
const heartbeat = setInterval(() => {
  void db.update(taskRuns)
    .set({ heartbeatAt: new Date() })
    .where(and(eq(taskRuns.id, taskRunId), eq(taskRuns.status, 'running'), eq(taskRuns.attempt, attempt)))  // fenced
    .returning({ id: taskRuns.id })
    .then((rows) => {
      if (rows.length === 0 && !controller.signal.aborted) {
        controller.abort(new TaskOwnershipLostError());          // cancelled, or someone else owns it now
      }
    })
    .catch((err) => log.warn({ err }, 'Heartbeat failed'));      // a DB blip must not kill the task
}, heartbeatIntervalMs);
try { … execute … } finally { clearInterval(heartbeat); }
```
One query does two jobs:
1. **Liveness:** `heartbeat_at = now()` while we still own the attempt.
2. **Ownership check:** 0 rows updated ⇒ the task is no longer `running` attempt N (it was cancelled,
   or the reconciler declared us dead and attempt N+1 exists) ⇒ abort our work immediately.

The claim also sets `heartbeatAt: now` so a task is never `running` without a heartbeat value.

### 5.3 Choosing the numbers

| Setting | Default | Test value |
|---|---|---|
| `HEARTBEAT_INTERVAL_MS` | 5 s | 100 ms |
| `STALE_TASK_AFTER_MS` | 30 s | 1 s |

The staleness threshold must be **many** heartbeat intervals (here 6×). Too close and a single slow DB
write or GC pause declares a healthy worker dead — causing a needless duplicate execution. Too far and
real crashes take long to detect. This is the universal **failure-detector trade-off: speed of
detection vs. false positives.** There is no setting that gives both.

Cost: one tiny UPDATE per running task per interval. 1,000 concurrent tasks at 5 s ≈ 200 writes/s —
fine for Postgres; at much larger scale you'd heartbeat per worker instead of per task.

---

## 6. Fencing tokens — defending against zombies

### 6.1 The zombie scenario
```
10:00:00  Worker A claims payment, attempt 1
10:00:05  Worker A freezes (40 s stop-the-world GC pause)         ← A doesn't know it froze
10:00:35  Reconciler: heartbeat stale → attempt 1 failed (WorkerLostError) → retry queued
10:00:36  Worker B claims attempt 2, starts executing
10:00:45  Worker A wakes up, finishes, reports "success, output X"   ← based on stale beliefs
```
If A's report were accepted, it would overwrite B's attempt — or mark the task succeeded while B is
still running. A believes it's the owner; it has no way to know otherwise. **Any lease or timeout-based
ownership scheme has this problem.** (Martin Kleppmann's essay *"How to do distributed locking"* is the
classic explanation.)

### 6.2 The fix: a monotonically increasing token, checked by the resource
The **attempt number** is the token. It increments on every claim (`attempt = attempt + 1`) and is
**never reset**. Every write that matters carries it and is rejected if it's not current:

```ts
// Orchestrator.completeTask
const [current] = await tx.select().from(taskRuns)
  .where(and(eq(taskRuns.id, taskRunId), eq(taskRuns.status, 'running'), eq(taskRuns.attempt, attempt)));
if (!current) return { outcome: 'stale', jobs: [] };   // zombie's report: ignored
```
and the heartbeat (`… AND attempt = $attempt`). A's report says attempt 1; the row says attempt 2 → 0
rows → `'stale'`. The **resource** (Postgres) enforces the token, not the client — the zombie can't be
trusted to check anything itself.

### 6.3 Why the attempt number must never reset — even on resume
On resume we could set `attempt = 0` to give a fresh retry budget. That would make tokens repeat: a
zombie from the *old* attempt 1 could match the *new* attempt 1. Instead `resumeRun` keeps counting and
moves the budget: `maxAttempts = attempt + policy.maxAttempts` (§9). The attempt is also part of the
BullMQ jobId (`<taskRunId>-a<attempt>`), so monotonic attempts also keep job ids unique.

### 6.4 What fencing does NOT protect
Fencing protects **our database**. It cannot un-send the HTTP request the zombie may still make to an
external API after waking. That's what the stable `Idempotency-Key` is for — the external system has to
be the one to deduplicate. (Kleppmann's point exactly: fencing works only where the resource checks the
token.)

### 6.5 Evidence
Test *"fencing: a completion from a superseded attempt is ignored"*: the DB is set so attempt 2 owns the
task; `completeTask(id, 1, 'from the zombie')` → `'stale'`; `completeTask(id, 2, 'from the owner')` →
`'succeeded'`; stored output is `'from the owner'`. Sabotage — removing `eq(taskRuns.attempt, attempt)`
— makes this test fail.

---

## 7. The reconciler — a self-healing control loop

### 7.1 The idea
Kubernetes controllers, Terraform, and this reconciler share one pattern: **continuously compare
desired/recorded state with observed reality, and act to close the gap**. Instead of trying to make
every crash path perfect (impossible), you make the system *converge* back to correctness, whatever
happened.

> Postgres says this task is `running`. Is anyone actually running it? (heartbeat)
> Postgres says this task is `queued`. Will anyone ever pick it up? (time since due)

### 7.2 The code — `reconciler.ts` `runOnce()`

```ts
return this.db.transaction(async (tx) => {
  const lock = await tx.execute(sql`select pg_try_advisory_xact_lock(${RECONCILER_LOCK_KEY}) as locked`);
  if (!lock.rows[0]?.locked) return { skipped: true, lost: 0, requeued: 0 };

  const staleBefore = sql`now() - make_interval(secs => ${staleTaskAfterMs / 1000})`;
  const stuckBefore = sql`now() - make_interval(secs => ${stuckQueuedAfterMs / 1000})`;

  // 1. LOST: running, but no heartbeat for a while → the worker is dead (or frozen)
  const lost = await this.db.select({ id, attempt, workerId }).from(taskRuns)
    .where(and(eq(taskRuns.status, 'running'), lt(taskRuns.heartbeatAt, staleBefore))).limit(500);
  for (const t of lost) {
    await this.orchestrator.completeTask(t.id, t.attempt, {
      ok: false, error: { name: 'WorkerLostError', message: `Worker ${t.workerId} stopped sending heartbeats`, retryable: true },
    });
  }

  // 2. STUCK QUEUED: due (next_attempt_at, else queued_at) long ago, never started → job probably lost
  const stuck = await this.db.update(taskRuns)
    .set({ queuedAt: sql`now()`, nextAttemptAt: null })               // reset the clock
    .where(and(eq(taskRuns.status, 'queued'), lt(sql`coalesce(${taskRuns.nextAttemptAt}, ${taskRuns.queuedAt})`, stuckBefore)))
    .returning({ id, runId, attempt });
  await this.queue.enqueue(stuck.map((t) => ({ runId: t.runId, taskRunId: t.id, attempt: t.attempt + 1 })));

  return { skipped: false, lost: lost.length, requeued: stuck.length };
});
```

### 7.3 Design decisions
- **Lost tasks reuse the normal completion path.** The reconciler doesn't invent its own state
  transitions: it reports "attempt N failed, retryable" exactly as a worker would. So retries, the retry
  budget, skipping descendants, finishing the run, history rows and **fencing** all apply automatically.
  If the "dead" worker was merely slow and reports first, the reconciler's completion is the one that
  comes back `'stale'`.
- **Every repair is idempotent.** Re-enqueueing uses the deterministic jobId (a no-op if the job still
  exists in Redis) and the claim prevents double execution. Running two reconcilers at once would be
  wasteful but *correct*.
- **"Due since"** = `coalesce(next_attempt_at, queued_at)`. A task waiting 5 minutes for its backoff is
  queued *on purpose*; only time past its due moment counts as stuck.
- **Reset the clock on re-enqueue** — otherwise every sweep would re-enqueue the same task. A bug I
  caught while writing it: resetting only `queued_at` isn't enough, because `coalesce` still sees the old
  `next_attempt_at` first. Both columns are reset.
- **Time comes from Postgres** (`now()`), never from the worker's clock. Clocks on different machines
  drift; every heartbeat was written with the DB's clock, so it's the only consistent reference.
- **Batch limit** (`limit(500)`) so one sweep after a mass outage can't hold everything at once; the
  next sweep continues.

### 7.4 Advisory locks — "only one sweeper at a time"
Every worker process runs a reconciler (no special "leader" process to deploy or lose). To stop them all
sweeping simultaneously, the sweep runs inside a transaction that first calls
`pg_try_advisory_xact_lock(72440001)`:
- **Advisory lock** = a lock on an arbitrary number you choose, managed by Postgres, not tied to any row.
- **`try_`** = don't wait: returns `false` immediately if someone else holds it → skip this tick.
- **`_xact_`** = released automatically at COMMIT/ROLLBACK — including when the holder's connection dies.
  A crashed reconciler can never leave the lock stuck (unlike a "locked = true" column, which needs its
  own expiry logic).

This is lightweight **leader election**: whoever holds the lock is the leader for this tick. It's an
*optimisation*, not a correctness requirement, because the work is idempotent. Test: hold the lock in a
separate transaction → `runOnce()` returns `{ skipped: true }`; release → it sweeps.

### 7.5 Evidence
| Test | Simulation | Result |
|---|---|---|
| lost worker | task set to `running` by `ghost-worker:999` with heartbeat 10 s old | attempt 1 `WorkerLostError` (ghost) → attempt 2 succeeds on `test-worker` |
| lost enqueue | run started, then `queue.drain()` deletes the job from Redis | reconciler re-enqueues after ~1 s; run succeeds |
| advisory lock | lock held elsewhere | `skipped: true` |
| sabotage: ignore stale heartbeats | — | lost-worker test and chaos test hang with `payment=running#1` — exactly the Phase 3 gap |

---

## 8. Cancellation

### 8.1 Flow
```
POST /api/runs/:id/cancel
  └─ Orchestrator.cancelRun   ONE transaction, run row locked:
       • tasks currently running → task_attempts row 'cancelled'
       • pending / queued / running tasks → status 'cancelled'
       • run → 'cancelled'
     COMMIT  → response 200 (state is final from this instant)

Worker executing a cancelled task (≤ one heartbeat interval later):
  heartbeat UPDATE … WHERE status='running' AND attempt=N  → 0 rows
  → controller.abort(new TaskOwnershipLostError())
  → fetch() rejects immediately; the socket is closed; withTimeout's race rejects too
  → completeTask(…, N, …) → fenced → 'stale' (nothing overwritten)
  → BullMQ job completes; the worker slot is free
```

### 8.2 The code — `Orchestrator.cancelRun`
```ts
return this.db.transaction(async (tx) => {
  const run = await this.lockRun(tx, runId);
  if (!run || TERMINAL_RUN.has(run.status)) return false;                 // → 409 RUN_NOT_ACTIVE
  const running = await tx.select().from(taskRuns).where(and(eq(taskRuns.runId, runId), eq(taskRuns.status, 'running')));
  if (running.length > 0) await tx.insert(taskAttempts).values(running.map((t) => ({ …, status: 'cancelled' })));
  await tx.update(taskRuns).set({ status: 'cancelled', finishedAt: now, nextAttemptAt: null, heartbeatAt: null })
    .where(and(eq(taskRuns.runId, runId), inArray(taskRuns.status, ['pending', 'queued', 'running'])));
  await tx.update(workflowRuns).set({ status: 'cancelled', finishedAt: now }).where(eq(workflowRuns.id, runId));
  return true;
});
```
Why the run lock matters here too: without it, a completion transaction running concurrently could
queue a new task *after* we cancelled the pending ones. With it, cancellation and completions are
serialised: either the completion committed first (and the newly queued task gets cancelled by us), or
we committed first (and the completion's fenced check finds `cancelled`, not `running`).

Delayed retry jobs and queued jobs still sitting in Redis are harmless: when delivered, the claim finds
`cancelled`, not `queued`, and drops them.

### 8.3 Cooperative cancellation, end to end
JavaScript can't kill a running function. Cancellation works because every layer **listens to the same
signal**: the heartbeat aborts the `AbortController` → its `signal` was passed to `fetch()` → `fetch`
aborts the request and closes the socket. The `Promise.race` in `withTimeout` guarantees the processor
stops waiting even if an executor ignored the signal.

**Latency** = up to one heartbeat interval (5 s by default). Phase 5 adds Redis Pub/Sub; publishing a
"cancel" message could make it near-instant. The heartbeat path stays as the reliable fallback (a
Pub/Sub message can be missed; a database row can't).

### 8.4 Evidence
Test: a 5-second HTTP task is running; cancel → response shows both tasks `cancelled`; the BullMQ active
count drops to 0 well within 2 s (the 5 s request was aborted, not awaited); the attempt is recorded as
`cancelled`; the downstream task never started (`attempt: 0, startedAt: null`). Sabotage — heartbeat
never reacts to lost ownership — fails this test (the worker slot stays busy for the full 5 s).

---

## 9. Resume from failure

### 9.1 Semantics
| Task status before | After resume |
|---|---|
| `succeeded` | untouched — **output reused** by downstream templates |
| `failed` / `skipped` / `cancelled` | `pending`, with a fresh retry budget |
then, exactly like a normal completion, every pending task whose dependencies all succeeded is queued.

```
  a ✔ ──▶ b ✘ ──▶ c ⊘          resume →     a ✔ (kept) ──▶ b ↻ ──▶ c ↻
  └──▶ d ✔                                  └──▶ d ✔ (kept)
```

This is only correct because of two earlier decisions:
1. **Immutable versions** (WORKFLOWS.md §1): the graph being resumed is byte-for-byte the graph that
   failed. If edits could change it, `a`'s old output might not match what the new `b` expects.
2. **Persisted outputs**: `a`'s output is in `task_runs.output`, so `c` can render
   `{{ tasks.a.output.body.ok }}` without re-running `a`.

### 9.2 The code — `Orchestrator.resumeRun`
```ts
const run = await this.lockRun(tx, runId);
if (!run || (run.status !== 'failed' && run.status !== 'cancelled')) return null;    // → 409 RUN_NOT_RESUMABLE
const policies = new Map(definition.tasks.map((t) => [t.key, t.retry.maxAttempts]));
for (const t of toReset /* failed | skipped | cancelled */) {
  await tx.update(taskRuns).set({
    status: 'pending',
    maxAttempts: t.attempt + policies.get(t.key)!,      // fresh budget, attempt keeps counting (§6.3)
    output: null, error: null, queuedAt: null, startedAt: null, finishedAt: null,
    nextAttemptAt: null, heartbeatAt: null, workerId: null,
  }).where(eq(taskRuns.id, t.id));
}
await tx.update(workflowRuns).set({ status: 'running', finishedAt: null, error: null,
                                    resumeCount: sql`${workflowRuns.resumeCount} + 1` });
return this.queueReadyTasks(tx, runId, dag);            // the same helper completeTask uses
```

### 9.3 Retry vs resume vs re-run
| | Trigger | Scope | Typical cause |
|---|---|---|---|
| **Retry** | automatic | one task | transient error |
| **Resume** | human | failed part of one run | permanent error that a human fixed (credentials, downstream bug) |
| **Re-run** | human | a brand-new run | want fresh data end-to-end |

### 9.4 Evidence
| Test | Shows |
|---|---|
| a → b(broken) → c, a → d | after fixing `b` and resuming: hits `a=1, d=1, b=2`; `b` attempts `[1 failed, 2 succeeded]`; `c` used `a`'s **original** output; `resumeCount=1` |
| fresh budget | `maxAttempts: 2` fails twice → resume → attempt 3 fails, attempt 4 succeeds; `maxAttempts` became 4 |
| resume after cancel | attempts `['cancelled', 'succeeded']` |
| resume a succeeded run | 409; other user → 404 (cancel too) |

---

## 10. Chaos engineering — killing a real worker

### 10.1 SIGTERM vs SIGKILL
| Signal | Catchable? | What happens |
|---|---|---|
| `SIGTERM` (Docker/K8s stop) | yes | our handler: stop taking jobs, finish active ones, close connections (graceful) |
| `SIGKILL` (`kill -9`, OOM killer, power loss) | **no** | process vanishes instantly: no `finally`, no handlers, no goodbye |

Graceful shutdown is a courtesy; you must survive the impolite version.

### 10.2 The test — `test/chaos.test.ts`
1. Spawn a **real worker process** running `src/worker.ts` (what production runs), on this test file's
   queue.
2. Start a run: `start → payment (1.5 s HTTP) → receipt`, `payment` with `maxAttempts: 3`.
3. Wait until `payment` is `running` **and the fake API has received the request** (mid-request).
4. `child.kill('SIGKILL')`.
5. Start a healthy in-process worker (`survivor`) and a reconciler.
6. Assert: run `succeeded`; `payment` attempts = `[1 failed WorkerLostError by <killed pid>, 2 succeeded
   by survivor]`; detection took < 5 s; `receipt` succeeded.
7. Assert the **honest consequence**: the fake API received the payment request **twice** — but both
   with the identical `Idempotency-Key`.

Passed 5/5 consecutive runs.

### 10.3 What the chaos test taught us (real bugs found while writing it)

**Bug 1 — killing the wrong process.** The first version spawned the `tsx` CLI. The test failed: the
task was completed by **PID 29919**, but we had killed **PID 29918**. `tsx` is a *wrapper* that starts
the real Node process as its child. SIGKILL killed the wrapper; the real worker became an **orphan**,
was adopted by PID 1 (`ps` showed `PPID 1`), and happily finished the task. Killing a parent does **not**
kill its children.

Fix: `spawn(process.execPath, ['--import', 'tsx', 'src/worker.ts'])` — Node itself, with tsx as a module
loader, so the PID we kill *is* the worker.

Production relevance: this is exactly why Docker entrypoint scripts should `exec node …` (replace the
shell instead of becoming its child) and why containers use an init like `tini`: otherwise `docker stop`
signals the shell, the shell doesn't forward it, and your app is SIGKILLed 10 s later without its
graceful shutdown.

**Bug 2 — the kill landed too early.** 1 run in 3 failed: the test expected the fake API to see the
payment request **2** times and it saw **1**. `status = running` is set at **claim** time, before the
HTTP request is sent. Sometimes the kill landed between
claim and request; the crash was survived correctly, but the remote API saw only one call, so the
duplicate-side-effect assertion failed. The fix was to make the test express its intent: wait until
the fake API has *received* the request before killing.

**Bug 3 — setup order.** `beforeAll` registered the user, then the shared `beforeEach` truncated the
tables (deleting her). Hooks run `beforeAll → beforeEach → test`; data created in `beforeAll` doesn't
survive a per-test truncate.

### 10.4 Test-suite robustness
Sabotaging the fencing check initially made **three unrelated tests** time out: the fencing test pauses
the worker and resumed it only at the end, so its failed assertion left the worker paused for the rest
of the file. Fixed with `try { … } finally { worker.resume() }` in every test that pauses. A failing test
should fail **alone** — cascades hide the real cause.

---

## 11. Sabotage summary — each mechanism is load-bearing

| Removed | Test(s) that caught it |
|---|---|
| `attempt` in completeTask's fencing check | fencing test |
| heartbeat reacting to lost ownership | cancellation test (worker slot busy for the full 5 s) |
| `retryable` gate on retries | 404 not retried; template errors not retried |
| reconciler's stale-heartbeat sweep | lost-worker test and chaos test (`payment=running#1` forever) |

---

## 12. Remaining limitations (honest list)

| Limitation | Impact | Possible fix |
|---|---|---|
| Cancellation latency ≤ heartbeat interval | a cancelled HTTP call may run up to 5 s more | Redis Pub/Sub "cancel" message (phase 5) with heartbeat fallback |
| A zombie can still send an external request after being replaced | duplicate side effect | stable `Idempotency-Key` (needs the remote API's support) |
| If a BullMQ job for `(task, attempt)` ends up in the **failed** set (e.g. DB down during the claim), the reconciler's re-enqueue with the same jobId is a no-op until BullMQ trims it (`removeOnFail: 1000`) | task stays queued longer | before re-enqueueing, remove a failed job with that id (`queue.getJob(id)` → `remove()`) |
| Per-task heartbeats | ~1 write/5 s per running task | per-worker heartbeat + "tasks owned by worker" at very large scale |
| Detection needs `STALE_TASK_AFTER_MS` (30 s) | slow recovery after a crash | lower it — at the cost of more false "dead" verdicts (§5.3) |
| JSONata runs on the worker's event loop | one CPU-heavy expression blocks heartbeats → can look "dead" | worker threads / sandbox process (phase 8) |

---

## 13. Try it yourself

```bash
# terminals 1–3
npm run dev:api -w @flowforge/server
npm run dev:worker -w @flowforge/server
npm run dev:worker -w @flowforge/server

# terminal 4 (TOKEN from AUTH.md §6)
H=(-H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json')
WF=$(curl -s "${H[@]}" -X POST localhost:4000/api/workflows -d '{"name":"chaos","definition":{"tasks":[
  {"key":"slow","name":"slow","type":"http","config":{"method":"GET","url":"https://httpbin.org/delay/20"},
   "retry":{"maxAttempts":3,"backoff":"exponential","initialDelayMs":1000},"timeoutMs":60000}]}}' \
  | node -pe "JSON.parse(require('fs').readFileSync(0)).workflow.id")
RUN=$(curl -s "${H[@]}" -X POST localhost:4000/api/workflows/$WF/runs -d '{}' | node -pe "JSON.parse(require('fs').readFileSync(0)).run.id")

# Which worker has it? (pid is after the colon)
docker compose exec postgres psql -U flowforge -c "select task_key, status, attempt, worker_id, heartbeat_at from task_runs where run_id='$RUN';"
kill -9 <that pid>
# Watch: heartbeat_at stops moving; ~30 s later the other worker logs "Reconciler repaired state"
# and runs attempt 2. Then look at the history:
docker compose exec postgres psql -U flowforge -c "select attempt, status, worker_id, error->>'name' from task_attempts order by finished_at;"

# Cancel / resume
curl -s "${H[@]}" -X POST localhost:4000/api/runs/$RUN/cancel | head -c 300; echo
curl -s "${H[@]}" -X POST localhost:4000/api/runs/$RUN/resume | head -c 300; echo
```

---

## 14. Self-check

1. Why does the orchestrator own retries instead of BullMQ's built-in `attempts`?
2. Classify: 400, 401, 404, 408, 429, 500, 501, 503, connection refused, timeout, template error. Which are retryable and why? Why is 501 special?
3. Compute the delay range after attempt 3 with `initialDelayMs: 500`, exponential, equal jitter. What problem does the jitter solve?
4. Why must the `Idempotency-Key` be identical across attempts?
5. Why can't any system distinguish a dead worker from a slow one? What two mechanisms together make being wrong harmless?
6. Walk through the zombie timeline in §6.1 and show exactly which `WHERE` clause rejects the zombie.
7. Why must the attempt number never reset, even on resume? How does resume give a fresh retry budget instead?
8. Why does the reconciler report lost tasks through `completeTask` instead of updating `task_runs` directly?
9. What does `pg_try_advisory_xact_lock` give you that a `locked boolean` column doesn't? Is the lock needed for correctness?
10. Why does the reconciler use `now()` from Postgres instead of `Date.now()`?
11. Trace a cancellation from the HTTP request to the closed socket of the running `fetch`.
12. Why is resume only safe because of immutable versions and persisted outputs?
13. Why did killing the `tsx` process not kill the worker? How does this relate to Docker's PID 1?

## 15. Interview questions

1. "Design a job system that survives worker crashes." — leases/heartbeats, reconciliation, idempotent
   handlers, fencing tokens, at-least-once + idempotency keys.
2. "Explain fencing tokens. Why isn't a distributed lock with a TTL enough?"
3. "How do you choose retry policies? What's a retry storm and how do you prevent it?" — backoff, jitter,
   retry budgets, classify errors, respect `Retry-After`, circuit breakers.
4. "What's the difference between SIGTERM and SIGKILL, and how should a worker handle each?"
5. "How would you implement 'resume from failure' for a pipeline? What has to be true about your data
   model?"
6. "Your heartbeat threshold is 30 s. Product wants 2 s crash detection. What breaks?"
