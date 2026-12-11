# FlowForge — Execution Engine Deep Dive (Phase 3)

> All paths are relative to `apps/server/src/` unless they start with `packages/`.
> Prerequisites: [AUTH.md](AUTH.md), [WORKFLOWS.md](WORKFLOWS.md) (immutable versions, compare-and-set).

## 0. The big picture

Phase 2 stored workflows. Phase 3 **executes** them: clicking "Run" turns a saved graph into real
HTTP calls, data transforms and logs, executed by background processes, in parallel where the graph
allows, with outputs flowing from task to task.

```
┌───────────────┐   POST /runs    ┌───────────────┐                ┌───────────────────────┐
│ Browser/curl  │ ──────────────▶ │  API process  │  ① transaction │                       │
└───────────────┘   202 Accepted  │  src/api.ts   │ ─────────────▶ │      PostgreSQL       │
                                  └──────┬────────┘                │  (source of truth)    │
                                         │ ② enqueue roots         │  workflow_runs        │
                                         ▼                         │  task_runs            │
                                  ┌───────────────┐                └───────────▲───────────┘
                                  │     Redis     │                            │ ④ claim
                                  │   (BullMQ)    │  ③ deliver job             │ ⑥ completeTask
                                  │  transport    │ ─────────────▶ ┌───────────┴───────────┐
                                  └───────▲───────┘                │ Worker process × N    │
                                          │ ⑦ enqueue newly-ready  │ src/worker.ts         │
                                          └─────────────────────── │ ⑤ execute task        │
                                                                   └───────────────────────┘
```

### Files

```
api.ts / worker.ts                    the two process entry points (one codebase: "modular monolith")
lib/redis.ts                          ioredis connection with maxRetriesPerRequest: null
db/schema.ts                          + workflow_runs, task_runs, run_status / task_status enums
drizzle/0002_runs.sql                 migration
modules/execution/
  queue.ts                            BullMQ Queue/Worker wrappers; TaskQueue interface
  orchestrator.ts                     ★ every run/task state transition: createRun, completeTask
  task-processor.ts                   ★ per-job worker logic: claim → context → execute → report
  executors/types.ts                  ExecutorContext, Executor type, TaskError
  executors/{http,transform,log}.ts   one function per task type
  executors/index.ts                  registry
  runs.service.ts / runs.routes.ts    API: start run, get run, list runs
packages/shared/src/template.ts       {{ tasks.x.output }} rendering + reference extraction
packages/shared/src/workflow.ts       + save-time "only reference upstream tasks" validation
test/engine.test.ts                   11 end-to-end tests (real Postgres + Redis + worker)
test/fixtures/http-server.ts          fake third-party API used by the tests
```

### Why one codebase but two processes?

| Concern | API process | Worker process |
|---|---|---|
| Job | Answer HTTP requests fast | Execute slow tasks (HTTP calls can take seconds or minutes) |
| Scale by | Request rate | Task volume |
| Failure impact | Must stay responsive | Can crash; others pick up the work |

If the API executed tasks itself, a burst of slow workflows would occupy its event loop and
connections and make login slow. Separate processes let you run 2 API instances and 20 workers, deploy
them independently, and restart workers without dropping user requests. Keeping them in **one
codebase** (n8n does the same: `n8n start` vs `n8n worker`) means the orchestrator, schema and types
exist exactly once — there is no way for the API and the worker to disagree about state transitions.

---

## 1. Core concepts primer

### Queue
A buffer between "work requested" and "work done". Producers add jobs; consumers (workers) take them.
It gives you:
- **Decoupling in time:** the API returns `202 Accepted` immediately; the work happens later.
- **Load levelling:** 10,000 runs at once just make the queue longer; workers drain it at their pace.
- **Horizontal scaling:** add workers to drain faster. They don't need to know about each other.
- **Crash tolerance:** a job whose worker dies is handed to another worker.

### Delivery guarantees
| Guarantee | Meaning | Cost |
|---|---|---|
| At-most-once | Never processed twice, may be lost | Simple, lossy |
| **At-least-once** | Never lost, **may be processed twice** | What BullMQ (and SQS, Kafka consumers, …) give you |
| Exactly-once | Processed exactly once | Impossible end-to-end across a network: a worker can always crash *after* doing the work but *before* recording that it did |

Practical systems use at-least-once delivery **plus idempotent processing** = "effectively once".
Our idempotency tools: the claim (§6.2) and the `Idempotency-Key` header (§8).

### 202 Accepted
`POST /api/workflows/:id/runs` returns **202**, not 200/201: "your request was accepted for
asynchronous processing; it is not finished". The `Location` header points at `/api/runs/:id`, where
the client follows progress (and in phase 5, a live event stream).

---

## 2. Redis primer

Redis is an **in-memory data-structure server**. Clients send commands over TCP; Redis executes them
on **a single thread**, one at a time. That single thread is a feature: any one command is atomic,
and there are no locks inside Redis.

Data types BullMQ uses:

| Type | Think of it as | BullMQ uses it for |
|---|---|---|
| STRING (with TTL) | a value that can expire | job locks, `stalled-check` |
| HASH | a small object `{field: value}` | each job's data and metadata |
| LIST | a double-ended queue | `wait`, `active` |
| SET | unordered unique members | `stalled` candidates |
| SORTED SET (ZSET) | members ordered by a numeric score | `delayed` (score = run-at time), `completed`, `failed`, the wake-up `marker` |
| STREAM | append-only log | `events` (added, active, completed…) |

**Lua scripts:** `EVAL`/`EVALSHA` runs a whole Lua script inside Redis **as one atomic step** — no
other command runs in the middle. BullMQ implements every state change (add, move to active, complete,
move stalled jobs) as a Lua script, so multi-step changes can't be observed half-done.

**Durability** (`docker-compose.yml`):
- `--appendonly yes` — append every write to a log on disk; a Redis restart doesn't lose queued jobs.
- `--maxmemory-policy noeviction` — when memory is full, refuse writes rather than silently delete keys.
  The default policies may evict keys — for a queue, an evicted key is a lost job.

**Connection setting** (`lib/redis.ts`):
```ts
export function createRedis(url: string): Redis {
  return new Redis(url, { maxRetriesPerRequest: null });
}
```
Workers park on *blocking* commands. With a retry limit, a short Redis outage would make those commands
fail and the worker stop consuming; with `null`, ioredis keeps retrying through reconnects. BullMQ
warns if this isn't set (we verified this in its source: `redis-connection.js`).

---

## 3. BullMQ internals (verified against the installed source)

Our queue is called `tasks`, so all keys start with `bull:tasks:`. This snapshot was taken from the
real Redis while a task was executing:

```
bull:tasks:<taskRunId>-a1        HASH     the job: name, data {runId, taskRunId}, opts, timestamps
bull:tasks:<taskRunId>-a1:lock   STRING   the owning worker's token, expires after lockDuration (30 s)
bull:tasks:active                LIST     ids of jobs currently being processed
bull:tasks:events                STREAM   lifecycle events
bull:tasks:stalled-check         STRING   short TTL; ensures one stalled scan per interval cluster-wide
bull:tasks:meta                  HASH     queue settings (paused, version…)
bull:tasks:id                    STRING   counter for auto-generated ids
(empty → not shown) :wait LIST, :marker ZSET, :delayed ZSET, :stalled SET, :failed ZSET
```

### 3.1 Adding a job (`addStandardJob` Lua script)
`queue.addBulk([...])` runs a script that, atomically:
1. Refuses if a job with the same **jobId** already exists (deduplication — see §3.6).
2. Creates the job HASH.
3. Pushes the id onto the `wait` LIST.
4. Adds an entry to the `marker` ZSET — the "doorbell" that wakes sleeping workers.

### 3.2 How an idle worker waits — no polling
An idle worker sends `BZPOPMIN bull:tasks:marker <timeout>`: "pop the smallest member of this sorted
set; if it's empty, **block** until something arrives". The connection simply sits there. When step 4
above rings the doorbell, Redis immediately wakes one blocked worker. Result: millisecond latency with
zero wasted polling traffic. (This is why a blocking connection needs `maxRetriesPerRequest: null`.)

### 3.3 Taking a job (`moveToActive` Lua script)
```lua
local jobId = rcall("RPOPLPUSH", waitKey, activeKey)          -- move id: wait → active
...
rcall("SET", lockKey, opts['token'], "PX", opts['lockDuration'])  -- lock with expiry
```
Popping from `wait` and pushing to `active` is **one atomic operation** inside one atomic script, so
two workers can never take the same job from `wait`. The lock value is a random token unique to this
worker, with a 30 s expiry (`lockDuration` in `queue.ts`).

### 3.4 Lock renewal while working (`extendLock`)
Every `lockDuration / 2` (15 s) the worker re-`SET`s its lock for another 30 s **and removes the job
from the `stalled` SET** (`SREM`). Long tasks are fine as long as the process stays alive and its event
loop isn't blocked.

### 3.5 Detecting dead workers (`moveStalledJobsToWait` — mark & sweep)
Every `stalledInterval` (30 s), exactly one worker (guarded by `stalled-check`) runs:
1. **Sweep:** for each id in the `stalled` SET that **has no lock key** → the owner stopped renewing →
   remove from `active`, push back to `wait`, emit a `stalled` event. If it has stalled more than
   `maxStalledCount` times (default **1**), BullMQ fails it instead.
2. **Mark:** copy every id currently in `active` into the `stalled` SET.

Healthy workers remove their jobs from `stalled` at each renewal (§3.4), so only jobs whose worker
stopped renewing survive until the next sweep. Detection therefore takes roughly 30–60 s.

**This is where duplicates come from.** A worker that is merely *frozen* (long GC pause, CPU-starved
container, laptop sleep) loses its lock, its job is re-delivered to another worker, and then the frozen
worker wakes up and continues. Now two workers are running the same task. BullMQ cannot prevent this —
it can't distinguish "dead" from "slow". Our claim (§6.2) handles it.

### 3.6 Our job design (`queue.ts`)
```ts
await this.queue.addBulk(jobs.map((j) => ({
  name: 'execute-task',
  data: { runId: j.runId, taskRunId: j.taskRunId },   // a POINTER, not the work itself
  opts: { jobId: `${j.taskRunId}-a${j.attempt}` },    // deterministic id → dedupe
})));
```
- **Pointer payload.** If the job carried the task config and inputs, a duplicated or delayed job
  could act on stale data. A pointer can't be stale: the worker reads the current truth from Postgres.
- **Deterministic jobId** `<taskRunId>-a<attempt>`: adding the same (task, attempt) twice while the
  first is still in Redis is a no-op. (BullMQ forbids `:` in custom ids and purely numeric ids — we
  checked `job.js`.) This matters in phase 4 when a reconciler may re-enqueue.
- `removeOnComplete: true` — Redis keeps no history; **history lives in Postgres**.
- `concurrency` (from `WORKER_CONCURRENCY`) = how many jobs one process handles at once. Tasks are
  mostly waiting on network I/O, so one Node process can overlap many of them on its event loop.

---

## 4. Data model

```
workflow_runs                                       task_runs
┌──────────────────────────────────┐                ┌──────────────────────────────────────┐
│ id                               │◀───────────────│ run_id                               │
│ workflow_id                      │                │ task_key        UNIQUE(run_id, key)  │
│ workflow_version_id  ← PINNED    │                │ task_type                            │
│ owner_id   (denormalised)        │                │ status   task_status enum            │
│ status     run_status enum       │                │ attempt, max_attempts                │
│ trigger, input jsonb, error jsonb│                │ output jsonb, error jsonb            │
│ created/started/finished_at      │                │ worker_id                            │
└──────────────────────────────────┘                │ queued/started/finished_at           │
                                                    └──────────────────────────────────────┘
```

- **`workflow_version_id`** pins the run to an immutable graph (WORKFLOWS.md §1). A test edits the
  workflow mid-run and checks the run still executes the old graph.
- **`owner_id` denormalised** onto runs: authorization checks (`WHERE owner_id = $user`) need no join.
- **Postgres enums** (`run_status`, `task_status`): the database itself rejects a typo like
  `'sucess'`, even from a buggy query.
- **One `task_runs` row per task per run**, created up front when the run starts. The whole run's
  state is visible in one table — this is what the UI will draw, and what the orchestrator reasons
  about.

### State machines
```
run:   queued ──(first task claimed)──▶ running ──(no active tasks left)──▶ succeeded | failed
task:  pending ──(all deps succeeded)──▶ queued ──(claimed)──▶ running ──▶ succeeded | failed
       pending ──(an ancestor failed)──▶ skipped
```
Every transition is a **guarded UPDATE** (`… WHERE status = '<expected>'`), so an illegal or
duplicate transition changes 0 rows instead of corrupting state.

---

## 5. The golden rule and the dual-write problem

> **Postgres is the truth, Redis is the transport.**

Starting a run writes to **two** systems: rows in Postgres, jobs in Redis. There is no transaction
that spans both. Whatever order you choose, a crash between the two writes leaves them inconsistent:

| Order | Crash in between leaves… | Consequence |
|---|---|---|
| Enqueue, then commit | a job pointing at rows that were rolled back / never committed | A worker executes something the DB doesn't know about. **Unsafe.** |
| **Commit, then enqueue** (ours) | committed `queued` rows with no job | Nothing runs; the run is stuck — but the DB still *knows* what should be running, so it's **repairable** |

We pick the failure we can repair. In phase 4 a **reconciler** periodically finds `queued` tasks with
no recent progress and re-enqueues them (safe thanks to deterministic jobIds and the claim).

Alternatives worth knowing:
- **Transactional outbox:** write "job to enqueue" rows in the *same* Postgres transaction; a relay
  process copies them to Redis. Never loses an enqueue; costs an extra table and process.
- **Postgres as the queue** (`SELECT … FOR UPDATE SKIP LOCKED`, e.g. pg-boss, graphile-worker): the
  dual write disappears entirely because state and queue share one transaction. Trade-off: polling or
  LISTEN/NOTIFY instead of Redis's blocking pops, and queue load lands on your main database. A very
  reasonable choice at our scale — we chose Redis/BullMQ for delayed jobs, throughput, and to learn it.

In code, every orchestrator method follows the same shape:
```ts
const jobs = await this.db.transaction(async (tx) => { /* state changes; return what to enqueue */ });
await this.queue.enqueue(jobs);   // AFTER commit
```

---

## 6. A run, step by step through the code

### 6.1 Starting — `RunService.start()` → `Orchestrator.createRun()`

`runs.service.ts` checks ownership (404), archive (409 `WORKFLOW_ARCHIVED`) and that a definition
exists (409 `NO_DEFINITION`), then:

```ts
// orchestrator.ts — createRun
const { dag } = this.analyze(params.versionId, params.definition);     // Phase 0 code: roots, deps
const roots = new Set(dag.roots);

const { run, jobs } = await this.db.transaction(async (tx) => {
  const [run] = await tx.insert(workflowRuns).values({ ... }).returning();
  const rows = await tx.insert(taskRuns).values(
    params.definition.tasks.map((t) => ({
      runId: run!.id, taskKey: t.key, taskType: t.type, maxAttempts: t.retry.maxAttempts,
      status: roots.has(t.key) ? 'queued' : 'pending',               // roots can start now
      queuedAt: roots.has(t.key) ? now : null,
    })),
  ).returning({ id: taskRuns.id, status: taskRuns.status });
  return { run, jobs: rows.filter((r) => r.status === 'queued').map(...) };
});
await this.queue.enqueue(jobs);                                       // AFTER commit
```
One transaction creates the run **and all its task rows**: either the whole run exists or none of it.

### 6.2 Claiming — `task-processor.ts`

```ts
const [claimed] = await db
  .update(taskRuns)
  .set({ status: 'running', attempt: sql`${taskRuns.attempt} + 1`, startedAt: new Date(), workerId })
  .where(and(eq(taskRuns.id, taskRunId), eq(taskRuns.status, 'queued')))
  .returning();
if (!claimed) {
  log.warn('Task not in queued state; dropping duplicate/stale job');
  return;
}
```
The third appearance of **compare-and-set** (after refresh rotation and `bumpRevision`). If five
copies of a job arrive, all five run this UPDATE; Postgres's row lock makes them take turns; the first
flips `queued → running`; the other four re-check `status = 'queued'`, find it false, get 0 rows and
drop the job. Then `markRunStarted` flips the run `queued → running` (guarded the same way, so it only
happens once).

### 6.3 Building the context

```ts
const [run] = await db.select().from(workflowRuns).where(eq(workflowRuns.id, runId));
const { definition } = await orchestrator.loadDag(db, run!.workflowVersionId);   // cached
const task = definition.tasks.find((t) => t.key === claimed.taskKey)!;
const done = await db.select({ key: taskRuns.taskKey, output: taskRuns.output })
  .from(taskRuns).where(and(eq(taskRuns.runId, runId), eq(taskRuns.status, 'succeeded')));
const template = { input: run!.input, tasks: Object.fromEntries(done.map((d) => [d.key, { output: d.output }])) };
```
- The **definition** comes from an in-memory cache keyed by version id. Safe *only because versions
  are immutable* — a cache entry can never become stale. (Bounded at 500 entries.)
- **Outputs** are always read fresh from Postgres: they change during the run, so caching them would
  be wrong.

### 6.4 Executing with a timeout

```ts
const output = await withTimeout(task.timeoutMs, (signal) =>
  getExecutor(task.type)(task, { runId, taskKey: task.key, template, signal, logger: log }),
);
result = { ok: true, output: toJsonValue(output) };
// on any throw: result = { ok: false, error: serializeError(err) };
```

```ts
async function withTimeout<T>(ms: number, fn: (signal: AbortSignal) => Promise<T>): Promise<T> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new TaskTimeoutError(ms)), ms);
  try {
    return await Promise.race([
      fn(controller.signal),                                         // cooperative: fetch() aborts
      new Promise<never>((_, reject) =>                              // hard stop: we stop WAITING
        controller.signal.addEventListener('abort', () => reject(controller.signal.reason), { once: true })),
    ]);
  } finally {
    clearTimeout(timer);
  }
}
```
JavaScript has only **cooperative cancellation**: you can't kill a running function, you can only
signal it and hope it listens. `fetch` listens to `AbortSignal` and closes the socket. The `race`
guarantees that even an executor that ignores the signal can't hold the task past its timeout (its work
may continue in the background, but the task is recorded as timed out). Phase 4 reuses the same
`AbortController` for user-initiated cancellation.

`toJsonValue` round-trips the output through `JSON.stringify/parse`: guarantees a plain JSON value
for `jsonb` (no `undefined`, functions, class instances) and enforces a 1 MiB cap so one task can't
bloat the database or downstream memory.

### 6.5 Reporting — `Orchestrator.completeTask()` (the heart)

```ts
const jobs = await this.db.transaction(async (tx) => {
  // 1. Serialise all completions of this run
  const [run] = await tx.select().from(workflowRuns).where(eq(workflowRuns.id, runId)).for('update');

  // 2. Record outcome — guarded: only a 'running' task can complete
  const [finished] = await tx.update(taskRuns)
    .set(result.ok ? { status: 'succeeded', output, finishedAt } : { status: 'failed', error, finishedAt })
    .where(and(eq(taskRuns.id, taskRunId), eq(taskRuns.status, 'running')))
    .returning({ taskKey: taskRuns.taskKey });
  if (!finished) return [];

  // 3. Snapshot the whole run (we hold the lock → nobody else is changing it)
  const { dag } = await this.loadDag(tx, run.workflowVersionId);
  const tasks = await tx.select(...).from(taskRuns).where(eq(taskRuns.runId, run.id));

  // 4a. Success → queue every pending task whose deps ALL succeeded   (Phase 0's readyTasks)
  // 4b. Failure → mark all pending descendants 'skipped'             (Phase 0's getDescendants)

  // 5. Nothing pending/queued/running? → finish the run: succeeded, or failed + list of failed tasks
  return newlyQueuedJobs;
});
await this.queue.enqueue(jobs);  // AFTER commit
```

This is **Kahn's algorithm from Phase 0, distributed**: "when a node finishes, decrement its
children; enqueue any child whose remaining count hits zero" — except the "counts" are rows in
Postgres and the decrement happens inside a locked transaction on whichever worker finished the task.

---

## 7. The fan-in race (lost wake-up) — why `FOR UPDATE`

### 7.1 How Postgres isolates transactions (MVCC)
Postgres never overwrites a row in place. An UPDATE writes a **new version** of the row; readers see
whichever version is visible to their **snapshot**. Under the default isolation level,
**READ COMMITTED**, every *statement* takes a fresh snapshot containing everything committed before
that statement started — and never anything uncommitted by other transactions.

### 7.2 The race
`sink` depends on `p28` and `p29`. Both finish at the same moment on two workers. Without a lock:

```
Worker 1 (p28 finished)                         Worker 2 (p29 finished)
BEGIN                                           BEGIN
UPDATE p28 → succeeded   (uncommitted)          UPDATE p29 → succeeded   (uncommitted)
SELECT run's tasks:                             SELECT run's tasks:
  p29 = running  ← can't see W2's change          p28 = running  ← can't see W1's change
"sink not ready"                                "sink not ready"
COMMIT                                          COMMIT
                 Both parents succeeded. Nobody queued sink. Run hangs forever.
```
Each transaction made a correct decision **based on its snapshot**; the snapshots were just taken
before the other side committed. This is the classic **lost wake-up**: each party assumes the other
will do the waking.

### 7.3 The fix
```ts
const [run] = await tx.select().from(workflowRuns).where(eq(workflowRuns.id, runId)).for('update');
```
`SELECT … FOR UPDATE` takes a row lock on the run. Worker 2's lock request **waits** until Worker 1
commits. When it proceeds, its *next* statement (the SELECT of task rows) takes a fresh snapshot that
includes Worker 1's commit → it sees `p28 = succeeded` → queues `sink`.

- Completions **within one run** are serialised — a few milliseconds each; fine.
- **Different runs** lock different rows → full parallelism across runs.
- The run row is a natural "mutex for this run's state": one lock protects a consistent multi-row
  decision.

### 7.4 Proven experimentally
Test *"fan-in stress: 30 parallel parents → 1 child, many runs at once"*: 6 runs × 30 parallel parents,
worker concurrency 25. With `FOR UPDATE` removed, **4 of 6 runs hung**; the database showed, for each,
`run = running, sink = pending, parents succeeded = 30/30`. With the lock: always succeeds.

### 7.5 Subtlety: this depends on READ COMMITTED
Under **REPEATABLE READ**, a transaction keeps the snapshot from its **first** statement for its whole
life. Worker 2 would wait for the lock, then still read its *old* snapshot (`p28 = running`) → same
hang. Under **SERIALIZABLE**, Postgres would detect the dangerous pattern and abort one transaction
with a serialization error, which the code would then need to retry.

### 7.6 Alternatives
| Approach | How | Trade-off |
|---|---|---|
| **Run-row lock** (ours) | `FOR UPDATE` on the run | Simple; serialises one run's completions |
| Atomic counter | `UPDATE task_runs SET remaining_deps = remaining_deps - 1 … RETURNING`; whoever hits 0 enqueues | Lock-free per run, but counters must be rebuilt on resume/retry |
| SERIALIZABLE + retry | Let Postgres detect conflicts | Correct, but requires retry loops everywhere |
| Advisory lock | `pg_advisory_xact_lock(hash(runId))` | Same effect as the row lock without touching a row |

---

## 8. Duplicate delivery & idempotency

Sources of duplicate jobs: BullMQ stalled-job re-delivery (§3.5), and (phase 4) the reconciler
re-enqueuing. Three layers handle them:

| Layer | Protects against |
|---|---|
| Deterministic `jobId` | The same (task, attempt) enqueued twice while still in Redis |
| **Claim** `WHERE status = 'queued'` | Any duplicate delivery → only one execution starts |
| `completeTask` guard `WHERE status = 'running'` | A stale completion can't overwrite a finished task |

Test *"a duplicated job executes the task only once"*: the worker is paused, the run is started, and
4 extra jobs for the same task are added with different ids; then the worker resumes with 25 parallel
slots. The fake API's "payment" endpoint was hit **once**. With the claim's status guard removed: **5**.

### The remaining hole: external side effects
If a worker crashes **after** its HTTP request reached the server but **before** recording success,
the task will be re-executed and the request sent again. No local trick fixes this — the external
system has to help. Our HTTP executor always sends:
```
Idempotency-Key: <runId>:<taskKey>
```
APIs that support it (Stripe, Adyen, many payment/banking APIs) apply a request with a key they've
already seen only once. That's how real systems get "effectively once" across network boundaries.

---

## 9. Executors — the Strategy pattern

```ts
// executors/types.ts
export type Executor<T extends TaskDefinition = TaskDefinition> = (task: T, ctx: ExecutorContext) => Promise<unknown>;

// executors/index.ts
const executors = { http: httpExecutor, transform: transformExecutor, log: logExecutor }
  satisfies { [K in TaskType]: Executor<Extract<TaskDefinition, { type: K }>> };
```
One function per task type, picked by `task.type`. `satisfies` makes the build **fail** if someone adds
a task type to the shared schema without an executor. Adding a type = schema in `@flowforge/shared`
+ one executor + one registry line.

Contract: **return the output** (any JSON) or **throw** (a `TaskError` with structured `details` ends
up in `task_runs.error`).

### 9.1 HTTP (`executors/http.ts`)
1. `renderTemplate(task.config, ctx.template)` — fill in `{{ … }}` now that upstream outputs exist.
2. Validate the rendered URL; only `http:`/`https:` (no `file:`, `ftp:`…). *(Phase 8: SSRF protection —
   blocking internal addresses like `169.254.169.254`.)*
3. Headers: `user-agent`, `idempotency-key`, then the user's headers.
4. Body: objects are JSON-encoded with `content-type: application/json`; strings sent as-is; no body on GET.
5. `fetch(url, { …, signal: ctx.signal })` — the timeout signal aborts the socket.
6. **Stream** the response and stop at 1 MiB (`readLimited`). `await res.text()` would first buffer
   the entire response — a 5 GB response would exhaust memory before you could check its size.
7. Output: `{ status, headers, body }` (body parsed if JSON). Non-2xx → `TaskError("HTTP 500 …", { status, body })`.

### 9.2 Transform (`executors/transform.ts`) — why JSONata and not JavaScript
Letting users write JavaScript (`eval`, `new Function`, even Node's `vm` module — which is explicitly
*not* a security boundary) means letting them run code **on your servers**: read environment
variables (your DB password, JWT secret), open network connections, read files. **JSONata** is a
declarative query/transform language for JSON: it can only compute over the data you pass it.
```
{ "greeting": "Hi " & tasks.fetchUser.output.body.name,
  "domain":   $substringAfter(tasks.fetchUser.output.body.email, "@") }
```
Compile errors → `TaskError("Invalid JSONata expression…")`; `undefined` result → `null`.
*Known limitation (phase 8):* an expensive JSONata expression runs on the worker's event loop.

### 9.3 Log (`executors/log.ts`)
Renders the message, writes it to the structured logger with `runId`/`taskKey`, returns
`{ level, message }` as its output. (Phase 5 will also stream it to the UI.)

---

## 10. Templates (`packages/shared/src/template.ts`)

```
"https://api.example.com/users/{{ input.userId }}"
"Hello {{ tasks.shape.output.greeting }}"
body: "{{ tasks.shape.output }}"
```
Context: `{ input: <run input>, tasks: { <key>: { output } } }` — only tasks that already succeeded.

### Rules
- **Whole-string template keeps the type.** `"{{ tasks.shape.output }}"` becomes the object itself,
  not `"[object Object]"`; `"{{ input.userId }}"` with `42` stays the number `42`.
- **Mixed text interpolates**; objects inside text are JSON-encoded.
- **Path lookups only:** `input.a.b`, `tasks.x.output.items[0].id`, `headers.content-type`. No function
  calls, no operators → nothing to exploit. Computation belongs in a `transform` task.
- **Prototype safety:** only *own* properties are followed (`Object.hasOwn`), and `__proto__`,
  `prototype`, `constructor` are rejected — `{{ input.__proto__ }}` must not reach `Object.prototype`.
- **Fail loudly:** a path resolving to `undefined` throws `TemplateError`. Sending `/users/undefined`
  (or an empty string) to a real API is far worse than a clear failure. (Test: the fake API never
  received `/users/undefined`.)

### Save-time rule: only reference upstream tasks
```
      root
     /    \
  left    right: "{{ tasks.left.output }}"     ← left and right run in PARALLEL
```
Sometimes `left` finishes first and `right` works; sometimes not and `right` fails. That's an
**intermittent** bug — it passes your test and fails in production. So `WorkflowDefinitionSchema` now
rejects it when saving: `extractTaskReferences` finds every `tasks.<key>` in a task's config (templates
*and* JSONata expressions), and each must be an **ancestor** (`getAncestors`, Phase 0). Error:
`Task "right" references "left", which is not upstream of it. Add "left" (or a task after it) to dependsOn.`
Because the schema is shared, the editor will show this before the user even saves.

---

## 11. Failure handling

### Task failure ≠ job failure
| | Task failure | Job failure |
|---|---|---|
| Example | HTTP 500, timeout, bad template | Postgres unreachable, a bug in the processor |
| Meaning | A *business* outcome | *Infrastructure* broke |
| Recorded in | `task_runs.status = 'failed'`, `error` | BullMQ `failed` set, worker `failed` event, logs |
| BullMQ job | completes normally | fails |

The processor catches every executor error and turns it into a result, so a failing HTTP endpoint never
looks like a broken worker.

### Failure isolation
```
root ─┬─ bad(500) ── afterBad ── afterAfter        bad: failed; afterBad, afterAfter: skipped
      └─ good ── afterGood                          good, afterGood: succeeded (unaffected)
run: failed, error = { message: "1 task(s) failed", failedTasks: ["bad"] }
```
Descendants of a failed task can never run (they depend on its output), so they're `skipped` right
away rather than left `pending` forever. Independent branches continue: maximum useful work is done,
and phase 4's **resume** will only need to re-run `bad` and its descendants.

### Known gaps — the motivation for Phase 4
| Failure | Today |
|---|---|
| Worker `kill -9` mid-task | Lock expires (~30–60 s) → job re-delivered → claim sees `running` → dropped → **task stuck `running`** |
| API crashes between COMMIT and enqueue | Roots `queued` in Postgres, no job in Redis → **run stuck** |
| Postgres unreachable inside `completeTask` | Job fails → **task stuck `running`** |
| Flaky API returns 503 once | Task **fails**; no retries yet |
All are "Postgres says X should be happening, but nothing is". Phase 4 adds heartbeats + a
**reconciler** that compares the truth with reality and repairs it, plus retries.

---

## 12. Running at scale

- **More throughput** = more worker processes and/or higher `WORKER_CONCURRENCY`. Workers share
  nothing but Redis and Postgres. (Demo: two worker processes split one run's tasks between them.)
- **DB pool ≥ concurrency:** `createDb(url, WORKER_CONCURRENCY + 2)` in `worker.ts`. Otherwise tasks
  queue up waiting for a database connection instead of doing work.
- **Graceful shutdown:** on SIGTERM, `worker.close()` stops taking new jobs and **waits for active
  ones** to finish, then closes Redis and the pool. Without it, every deploy would kill tasks mid-flight
  and rely on stalled-job recovery (slow, and a duplicate side-effect risk).
- **Where it breaks first:** Postgres write volume (each task = several row writes) and connection
  count. Next steps would be PgBouncer (connection pooling), partitioning `task_runs` by time, and
  batching completions.

---

## 13. How we tested it

- **Real infrastructure:** real Postgres, real Redis, real BullMQ worker running in-process, real HTTP
  — concurrency bugs don't show up against mocks.
- **Isolation:** each test file uses a unique queue name (`test-<uuid>`), so files never steal each
  other's jobs; tables are truncated before each test.
- **Fake third-party API** (`test/fixtures/http-server.ts`): controllable delays and status codes,
  records hit counts (for the duplicate test) and start/end times (to prove parallelism).
- **`waitForRun`** polls until the run is terminal; on timeout it prints every task's status — e.g.
  `stuck in "running": p0=succeeded, …, sink=pending` — so a failing test tells you *what* broke.
- **Proof of parallelism:** two 300 ms tasks; the test asserts their time intervals overlap and that the
  fan-in task started after both finished.
- **Sabotage experiments:** removing `FOR UPDATE` → 4/6 runs hung; removing the claim guard → 5 HTTP
  calls instead of 1. A test only proves something if it fails when the protection is removed.

---

## 14. Try it yourself

```bash
# terminal 1, 2, 3
npm run dev:api -w @flowforge/server
WORKER_CONCURRENCY=3 npm run dev:worker -w @flowforge/server
WORKER_CONCURRENCY=3 npm run dev:worker -w @flowforge/server

# terminal 4 (TOKEN from AUTH.md §6)
H=(-H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json')
WF=$(curl -s "${H[@]}" -X POST localhost:4000/api/workflows -d '{"name":"fan-out","definition":{"tasks":[
  {"key":"start","name":"start","type":"log","config":{"message":"go"}},
  {"key":"slow","name":"slow","type":"http","dependsOn":["start"],"config":{"method":"GET","url":"https://httpbin.org/delay/2"}},
  {"key":"sum","name":"sum","type":"transform","dependsOn":["start"],"config":{"expression":"$sum([1,2,3])"}},
  {"key":"done","name":"done","type":"log","dependsOn":["slow","sum"],"config":{"message":"sum={{ tasks.sum.output }}"}}]}}' \
  | node -pe "JSON.parse(require('fs').readFileSync(0)).workflow.id")
RUN=$(curl -s "${H[@]}" -X POST localhost:4000/api/workflows/$WF/runs -d '{}' | node -pe "JSON.parse(require('fs').readFileSync(0)).run.id")

# while it runs: what's in Redis?
docker compose exec redis redis-cli --scan --pattern 'bull:tasks:*'
# every Redis command, live (Ctrl-C to stop) — look for EVALSHA and BZPOPMIN
docker compose exec redis redis-cli MONITOR

# afterwards: which worker ran what?
docker compose exec postgres psql -U flowforge -c \
  "select task_key, status, attempt, worker_id, finished_at - started_at as took from task_runs where run_id = '$RUN';"
```

## 15. Self-check

1. Why does the job payload contain only `{ runId, taskRunId }`?
2. Explain how an idle BullMQ worker waits for work without polling, and how two workers are prevented from taking the same job from `wait`.
3. Describe the mark-and-sweep stalled-job check. Why can't BullMQ tell a dead worker from a frozen one, and what does that imply?
4. Why do we commit to Postgres *before* enqueueing to Redis? What failure does that leave, and how will it be repaired?
5. Draw the fan-in race timeline. Why does `FOR UPDATE` fix it under READ COMMITTED but not under REPEATABLE READ?
6. Five copies of the same job arrive at once. Walk through exactly what happens in Postgres.
7. Why is the definition cached but upstream outputs are not?
8. Why does referencing a parallel task's output get rejected at save time instead of failing at run time?
9. A task calls a payment API and the worker crashes right after the request is sent. What happens next, and what limits the damage?
10. What's the difference between a task failure and a job failure, and why keep them separate?
