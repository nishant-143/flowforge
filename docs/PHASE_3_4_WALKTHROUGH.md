# FlowForge: Phases 3 & 4, Explained Through the Code

> **How to read this.** Part A gives the mental model. Part B follows **one run** through the Phase 3
> code, from "Run" clicked to "succeeded". Part C **breaks things on purpose** and shows the Phase 4 code
> that handles each failure. Part D is a one-page summary, and Part E has self-check questions with
> answers you can expand.
>
> Diagrams use **Mermaid**. They render on GitHub and in VS Code's Markdown preview (install the
> *Markdown Preview Mermaid Support* extension).
> Paths are relative to `apps/server/src/` unless they start with `packages/`. Line numbers refer to
> commit `4baba6c`.
>
> Deeper reference for Phase 4: [RELIABILITY.md](RELIABILITY.md).

---

## Contents

- [Part A: The mental model](#part-a-the-mental-model)
- [Part B: Phase 3, following one run](#part-b-phase-3-following-one-run)
  - [Step 1: the HTTP request](#step-1-run-is-clicked)
  - [Step 2: create the run](#step-2-create-the-run-in-one-transaction)
  - [Step 3: enqueue a pointer](#step-3-put-a-note-in-redis)
  - [Step 4: a worker wakes up](#step-4-a-worker-wakes-up)
  - [Step 5: claim the task](#step-5-claim-the-task)
  - [Step 6: build the context](#step-6-build-the-tasks-context)
  - [Step 7: execute](#step-7-execute)
  - [Step 8: timeout](#step-8-enforce-the-timeout)
  - [Step 9: complete and advance the graph](#step-9-report-the-result-and-advance-the-graph)
- [Part C: Phase 4, breaking things on purpose](#part-c-phase-4-breaking-things-on-purpose)
  - [C1 Retries](#c1-the-api-returned-503-once--retries) ·
    [C2 History](#c2-what-happened-on-each-try--task_attempts) ·
    [C3 Heartbeats](#c3-the-worker-was-kill--9d-mid-task--heartbeats) ·
    [C4 Fencing](#c4-the-dead-worker-was-only-frozen--fencing-tokens) ·
    [C5 Reconciler](#c5-who-notices-the-dead-worker--the-reconciler) ·
    [C6 Cancel](#c6-stop-this-run--cancellation) ·
    [C7 Resume](#c7-we-fixed-the-bug-now-continue--resume) ·
    [C8 Chaos test](#c8-proof-the-chaos-test)
- [Part D: One-page summary](#part-d-one-page-summary)
- [Part E: Check your understanding](#part-e-check-your-understanding)

---

# Part A: The mental model

Three kinds of process take part in every run: the API, Redis, and one or more workers.

```mermaid
flowchart LR
    U([User clicks Run]) --> API
    subgraph Truth["🗄️ POSTGRES: the TRUTH"]
        WR[(workflow_runs)]
        TR[(task_runs)]
        TA[(task_attempts)]
    end
    subgraph Transport["📨 REDIS: the TRANSPORT"]
        Q[["BullMQ queue<br/>wait · active · delayed"]]
    end
    API["API process"] -- "① INSERT run + tasks<br/>(one transaction)" --> Truth
    API -- "② AFTER commit:<br/>enqueue pointer" --> Q
    Q -- "③ deliver job" --> W["Worker process(es)"]
    W -- "④ claim<br/>⑥ report result" --> Truth
    W -- "⑦ enqueue next tasks" --> Q
    W -. "⑤ execute (HTTP / transform / log)" .-> EXT(("outside world"))
    R["Reconciler<br/>(inside each worker)"] -. "compares truth with reality,<br/>repairs Redis" .-> Truth
    R -.-> Q
```

> ### 🥇 The golden rule
> **Postgres is the truth, Redis is the transport.**
> Redis only ever carries a note that says *"go look at task X"*. Everything real (status, attempts,
> outputs) lives in Postgres. When the two disagree, **Postgres wins**, and the reconciler repairs Redis
> to match.

### The three patterns that do almost all the work

| | Pattern | One-line idea | Where it appears |
|---|---|---|---|
| 🔁 | **Compare-and-set** | `UPDATE … WHERE status = <what I expect>`; 0 rows changed means someone else got there first | claim, heartbeat, completion, cancel |
| 🔒 | **Lock the run row** | `SELECT … FOR UPDATE` on the run, so its state changes happen one at a time | every orchestrator method |
| 📮 | **Commit, then enqueue** | Change Postgres first; tell Redis only after COMMIT | every orchestrator method |

Learn these three, and the rest of the code is details.

---

# Part B: Phase 3, following one run

Our example is a **diamond**: one task fans out to two parallel tasks, which fan back in.

```mermaid
flowchart TD
    fetch["<b>fetch</b><br/>http: GET /users/:userId"]
    shape["<b>shape</b><br/>transform (JSONata)"]
    audit["<b>audit</b><br/>log"]
    notify["<b>notify</b><br/>http POST<br/><i>waits for BOTH parents</i>"]
    fetch --> shape
    fetch --> audit
    shape --> notify
    audit --> notify
    style notify stroke-width:3px
```

Here is the whole Phase 3 happy path in one picture. Each numbered step below zooms into one part of it.

```mermaid
sequenceDiagram
    autonumber
    actor User
    participant API
    participant PG as Postgres
    participant Redis
    participant W as Worker

    User->>API: POST /api/workflows/:id/runs
    API->>PG: BEGIN · INSERT run · INSERT 4 task_runs<br/>(fetch=queued, others=pending) · COMMIT
    API->>Redis: addBulk {runId, taskRunId} · jobId = taskRunId-a1
    API-->>User: 202 Accepted {run}
    Redis-->>W: BZPOPMIN wakes worker · job moved wait→active + lock
    W->>PG: CLAIM: UPDATE … SET running, attempt+1 WHERE status='queued'
    W->>PG: read run input + succeeded outputs
    W->>W: render templates · execute (fetch with AbortSignal)
    W->>PG: completeTask: BEGIN · lock run · save output ·<br/>queue ready tasks (shape, audit) · COMMIT
    W->>Redis: enqueue shape-a1, audit-a1 (AFTER commit)
    Note over W,Redis: …same loop for shape, audit, then notify…
    W->>PG: last completion: nothing active → run = succeeded
```

---

## Step 1: "Run" is clicked

**`POST /api/workflows/:id/runs`**

| Layer | File | Job |
|---|---|---|
| Route | `runs.routes.ts` | Parse the request, call the service, return **202 Accepted** ("accepted for later", not "done") |
| Service | `runs.service.ts` | Check ownership (**404** if not yours, to avoid leaking existence), check the workflow isn't archived and has a saved graph (**409**) |
| Orchestrator | `orchestrator.ts` | Everything that changes run state |

---

## Step 2: create the run in one transaction

`orchestrator.ts:48-91`

```ts
const { dag } = this.analyze(params.versionId, params.definition);   // Phase 0: roots, deps, dependents
const roots = new Set(dag.roots);                                     // → { fetch }

const { run, jobs } = await this.db.transaction(async (tx) => {
  const [run] = await tx.insert(workflowRuns).values({ ..., workflowVersionId: params.versionId }).returning();
  const rows = await tx.insert(taskRuns).values(
    params.definition.tasks.map((t) => ({
      runId: run!.id, taskKey: t.key, taskType: t.type, maxAttempts: t.retry.maxAttempts,
      status: roots.has(t.key) ? 'queued' : 'pending',     // fetch=queued, others=pending
      queuedAt: roots.has(t.key) ? now : null,
    })),
  ).returning({ id: taskRuns.id, status: taskRuns.status });
  const jobs = rows.filter((r) => r.status === 'queued')
                   .map((r) => ({ runId: run!.id, taskRunId: r.id, attempt: 1 }));
  return { run: run!, jobs };
});

await this.queue.enqueue(jobs);   // ← AFTER the transaction committed
```

**The database right after this step:**

| task | status | attempt |
|---|:---:|:---:|
| fetch | 🟦 **queued** | 0 |
| shape | ⬜ pending | 0 |
| audit | ⬜ pending | 0 |
| notify | ⬜ pending | 0 |

- **Why one transaction?** Either the run *and* all four task rows exist, or none of them do. A run never has half its tasks.
- **Why `workflowVersionId`?** The run is pinned to one saved version, and versions are immutable. Editing the workflow mid-run doesn't affect this run.

### Why enqueue *after* commit: the dual-write problem

Postgres and Redis can't share one transaction, so one of the two writes must happen first. Compare
what a crash between them leaves behind:

```mermaid
flowchart LR
    subgraph Bad["❌ enqueue → commit"]
        direction TB
        b1[Job added to Redis] --> b2{{💥 crash}} --> b3["Redis has a job for a run<br/>that does NOT exist"]
        b3 --> b4[Worker acts on ghost data]
    end
    subgraph Good["✅ commit → enqueue"]
        direction TB
        g1[Run committed in Postgres] --> g2{{💥 crash}} --> g3["Postgres says 'queued',<br/>Redis has no job"]
        g3 --> g4["Reconciler (Phase 4)<br/>re-enqueues it"]
    end
```

> We choose the order whose failure **can be repaired**: Postgres still knows the truth.

---

## Step 3: put a note in Redis

`queue.ts:43-54`

```ts
await this.queue.addBulk(jobs.map((j) => ({
  name: 'execute-task',
  data: { runId: j.runId, taskRunId: j.taskRunId },     // a POINTER, not the work itself
  opts: {
    jobId: `${j.taskRunId}-a${j.attempt}`,              // deterministic → dedupe
    ...(j.delayMs && j.delayMs > 0 && { delay: j.delayMs }),
  },
})));
```

| Design choice | Why |
|---|---|
| **Pointer payload** | If the job carried config and inputs, a stale or duplicated job could act on old data. A pointer can't go stale: the worker reads the current truth from Postgres. |
| **Deterministic `jobId`** | Adding the same (task, attempt) twice while the first is still in Redis is a no-op. The reconciler relies on this. `-a` is used because BullMQ forbids `:` in custom IDs. |

Inside Redis, a BullMQ Lua script pushes the ID onto `bull:tasks:wait` and "rings the doorbell" (the
`marker` sorted set) to wake a sleeping worker.

---

## Step 4: a worker wakes up

`queue.ts:61-75`, started by `worker.ts`

```ts
return new Worker<TaskJobData>(name, processor, { connection, concurrency, lockDuration: 30_000 });
```

```mermaid
sequenceDiagram
    participant W as Worker (idle)
    participant R as Redis
    W->>R: BZPOPMIN marker (blocks, no polling)
    Note over R: job added → marker updated
    R-->>W: wake up
    W->>R: Lua moveToActive:<br/>RPOPLPUSH wait → active<br/>SET lock token PX 30000
    Note over R: Redis runs one command at a time,<br/>so two workers can't both take it
    R-->>W: job {runId, taskRunId}
    W->>W: processTask(job)
    loop every 15 s while active
        W->>R: extendLock (renew)
    end
```

`concurrency: 10` means one Node process works on 10 tasks at once. Tasks mostly wait on the network,
so one event loop can overlap many of them.

> ⚠️ **At-least-once.** If a worker freezes long enough for the 30 s lock to expire, BullMQ's
> stalled-job check hands the job to *another* worker. So **the same job can arrive twice.** Step 5 is
> the defence.

---

## Step 5: claim the task

`task-processor.ts:50-58`

```ts
const [claimed] = await db
  .update(taskRuns)
  .set({ status: 'running', attempt: sql`${taskRuns.attempt} + 1`,
         startedAt: now, heartbeatAt: now, nextAttemptAt: null, workerId })
  .where(and(eq(taskRuns.id, taskRunId), eq(taskRuns.status, 'queued')))   // ← compare-and-set
  .returning();
if (!claimed) { log.warn('Task not in queued state; dropping duplicate/stale job'); return; }
const attempt = claimed.attempt;   // = 1 → this execution's identity (fencing token, Phase 4)
```

What happens when **5 copies** of one job arrive at the same instant:

```mermaid
sequenceDiagram
    participant A as Copy 1
    participant B as Copies 2–5
    participant PG as Postgres row (fetch)
    A->>PG: UPDATE … WHERE status='queued'
    B->>PG: UPDATE … WHERE status='queued'
    Note over PG: Copy 1 gets the row lock,<br/>copies 2–5 WAIT
    PG-->>A: 1 row → status=running ✅
    Note over PG: Copy 1 commits
    Note over PG: Each waiting UPDATE re-checks<br/>WHERE against the NEW row:<br/>status='running' ≠ 'queued'
    PG-->>B: 0 rows → drop job 🗑️
```

> 🧪 **Proven by test:** 5 deliveries made **1** HTTP call. With the `status = 'queued'` guard removed,
> they made **5** HTTP calls.

---

## Step 6: build the task's context

`task-processor.ts:63-70`

```ts
const [run] = await db.select().from(workflowRuns).where(eq(workflowRuns.id, runId));
const { definition } = await orchestrator.loadDag(db, run!.workflowVersionId);     // cached ✅
const task = definition.tasks.find((t) => t.key === claimed.taskKey)!;
const done = await db.select({ key: taskRuns.taskKey, output: taskRuns.output })
  .from(taskRuns).where(and(eq(taskRuns.runId, runId), eq(taskRuns.status, 'succeeded')));  // fresh ✅
const template = { input: run!.input,
                   tasks: Object.fromEntries(done.map((d) => [d.key, { output: d.output }])) };
```

| Data | Cached? | Why |
|---|:---:|---|
| Workflow definition | ✅ yes (`orchestrator.ts:315-332`, max 500 entries) | Versions never change, so a cached copy can't become wrong |
| Upstream outputs | ❌ never | They change during the run; a cache *would* be wrong |

The template context `notify` sees:

```js
{
  input: { userId: 42 },
  tasks: {
    fetch: { output: { status: 200, body: { … } } },
    shape: { output: { … } },
    audit: { output: { … } },
  },
}
```

---

## Step 7: execute

`executors/http.ts`

```ts
const config = renderTemplate(task.config, ctx.template);       // "{{ input.userId }}" → 42
url = new URL(String(config.url));                              // invalid → TaskError
if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new TaskError(...);
const headers = new Headers({
  'user-agent': 'FlowForge/0.1',
  'idempotency-key': `${ctx.runId}:${ctx.taskKey}`,             // same on every attempt (Phase 4)
});
response = await fetch(url, { method: config.method, headers, body, signal: ctx.signal });  // abortable
const text = await readLimited(response, MAX_RESPONSE_BYTES);   // stops reading at 1 MiB
```

### Templates (`packages/shared/src/template.ts`)

| Rule | Example | Why |
|---|---|---|
| Path lookups only | `{{ tasks.fetch.output.body.id }}` | No function calls means nothing to exploit |
| Whole-string template keeps its type | `"{{ tasks.shape.output }}"` → the object | Not `"[object Object]"` |
| `undefined` throws `TemplateError` | `{{ tasks.fetch.output.nope }}` | Calling `/users/undefined` would be far worse |
| Dangerous keys rejected | `__proto__`, `prototype`, `constructor` | Prototype pollution |

**Save-time rule** (`workflow.ts`, `validateTaskReferences`): a task may only reference tasks
**upstream** of it (`getAncestors`).

```mermaid
flowchart LR
    fetch --> shape
    fetch --> audit
    audit -. "❌ references tasks.shape.output<br/>shape is NOT an ancestor" .-> shape
```

`audit` and `shape` run in parallel, so that reference would work only when `shape` happened to finish
first: an intermittent bug. It's rejected when the workflow is saved.

**`readLimited`:** `await response.text()` would load a 5 GB body into memory *before* you could check
its size. Streaming the body lets us stop at 1 MiB.

---

## Step 8: enforce the timeout

`task-processor.ts:116-129`

```ts
const timer = setTimeout(() => controller.abort(new TaskTimeoutError(ms)), ms);
return await Promise.race([
  fn(controller.signal),                                  // fetch listens → closes the socket
  new Promise<never>((_, reject) =>
    controller.signal.addEventListener('abort', () => reject(controller.signal.reason))),
]);
```

```mermaid
flowchart LR
    T["⏱️ setTimeout(ms)"] -->|abort| C(("AbortController"))
    H["💓 heartbeat finds 0 rows<br/>(Phase 4)"] -->|abort| C
    C -->|signal| F["fetch()<br/>closes socket"]
    C -->|signal| P["Promise.race<br/>stops waiting even if<br/>executor ignores signal"]
```

JavaScript can't kill a running function; it can only *signal* it. One controller handles **every**
reason to stop. Afterwards, `toJsonValue` (`:132`) forces the output into plain JSON capped at 1 MiB,
because it goes into a `jsonb` column.

---

## Step 9: report the result and advance the graph

`orchestrator.ts:107-177`, the Phase 3 core (Phase 4 additions are in Part C):

```ts
const { outcome, jobs } = await this.db.transaction(async (tx) => {
  const run = await this.lockRun(tx, ref.runId);            // SELECT … FOR UPDATE   ← ★
  /* … record result … */
  await tx.update(taskRuns).set({ status: 'succeeded', output: result.output, ... }).where(...);
  if (!result.ok) { /* mark descendants 'skipped' */ }
  const jobs = result.ok ? await this.queueReadyTasks(tx, run.id, dag) : [];
  await this.finishRunIfDone(tx, run.id);
  return { outcome, jobs };
});
await this.queue.enqueue(jobs);                              // AFTER commit
```

`queueReadyTasks` (`:285-297`) is **Kahn's algorithm from Phase 0, run inside a database transaction**:

```ts
const succeeded = new Set(tasks.filter((t) => t.status === 'succeeded').map((t) => t.key));
const pending   = new Set(tasks.filter((t) => t.status === 'pending').map((t) => t.key));
const ready = readyTasks(dag.dependencies, succeeded, pending);  // pending + ALL deps succeeded
await tx.update(taskRuns).set({ status: 'queued', ... })
  .where(and(eq(taskRuns.runId, runId), inArray(taskRuns.taskKey, ready), eq(taskRuns.status, 'pending')))
```

### The diamond, event by event

| # | Event | Ready computed | fetch | shape | audit | notify | run |
|:-:|---|---|:-:|:-:|:-:|:-:|:-:|
| 0 | run created | – | 🟦 | ⬜ | ⬜ | ⬜ | queued |
| 1 | fetch ✔ | shape, audit | ✅ | 🟦 | 🟦 | ⬜ | running |
| 2 | shape ✔ (worker A) | *none* (audit not done) | ✅ | ✅ | 🟨 | ⬜ | running |
| 3 | audit ✔ (worker B) | **notify** | ✅ | ✅ | ✅ | 🟦 | running |
| 4 | notify ✔ | *none*, nothing active | ✅ | ✅ | ✅ | ✅ | **succeeded** |

Legend: ⬜ pending · 🟦 queued · 🟨 running · ✅ succeeded

### ★ Why `lockRun`: the fan-in race (lost wake-up)

Events 2 and 3 can happen **at the same instant** on two workers. Postgres's default isolation is READ
COMMITTED: each statement sees only data committed before it started.

**Without the lock:**

```mermaid
sequenceDiagram
    participant A as Worker A (shape done)
    participant PG as Postgres
    participant B as Worker B (audit done)
    A->>PG: BEGIN
    B->>PG: BEGIN
    A->>PG: UPDATE shape → succeeded (uncommitted)
    B->>PG: UPDATE audit → succeeded (uncommitted)
    A->>PG: SELECT tasks
    PG-->>A: audit = running (B's write invisible)
    B->>PG: SELECT tasks
    PG-->>B: shape = running (A's write invisible)
    Note over A: "notify not ready"
    Note over B: "notify not ready"
    A->>PG: COMMIT
    B->>PG: COMMIT
    rect rgb(255, 220, 220)
    Note over A,B: 💀 notify stays PENDING FOREVER: the run hangs
    end
```

**With `SELECT … FROM workflow_runs WHERE id = $1 FOR UPDATE`** (`:279-282`):

```mermaid
sequenceDiagram
    participant A as Worker A (shape done)
    participant PG as Postgres
    participant B as Worker B (audit done)
    A->>PG: BEGIN · lock run row 🔒
    B->>PG: BEGIN · lock run row…
    Note over B: ⏳ WAITS
    A->>PG: shape → succeeded · SELECT: audit running · notify not ready
    A->>PG: COMMIT 🔓
    PG-->>B: lock granted 🔒
    B->>PG: audit → succeeded · SELECT tasks
    PG-->>B: shape = succeeded ✅ (new statement sees A's commit)
    B->>PG: notify → queued · COMMIT
    rect rgb(220, 255, 220)
    Note over A,B: ✅ exactly one of them queues notify
    end
```

> 🧪 **Proven by experiment:** with the lock removed, **4 of 6** test runs hung, each with all 30
> parents succeeded and the child stuck at `pending`.
>
> Different runs lock **different rows**, so runs never slow each other down.
>
> ⚠️ This fix depends on READ COMMITTED. Under REPEATABLE READ, B's snapshot would be taken at its first
> statement and it still wouldn't see A's commit.

### Failure isolation (`:159-168`)

```ts
const doomed = getDescendants(current.taskKey, dag.dependents);   // Phase 0 BFS
await tx.update(taskRuns).set({ status: 'skipped' })
  .where(and(..., inArray(taskRuns.taskKey, doomed), eq(taskRuns.status, 'pending')));
```

```mermaid
flowchart TD
    fetch["fetch ✅"] --> shape["shape ❌ failed"]
    fetch --> audit["audit ✅ still finishes"]
    shape --> notify["notify ⊘ skipped"]
    audit --> notify
    style shape fill:#fdd,stroke:#c00
    style notify fill:#eee,stroke:#999,stroke-dasharray: 5 5
    style audit fill:#dfd,stroke:#090
```

The run ends **`failed`** with `error.failedTasks: ['shape']`. Independent branches aren't punished.

---

# Part C: Phase 4, breaking things on purpose

Phase 3 works when nothing goes wrong. Each section injects one failure and shows the code that handles it.

```mermaid
mindmap
  root((Failures))
    Transient
      503 / 429 / timeout
      → C1 Retries
    Process crash
      kill -9 / OOM
      → C3 Heartbeats
      → C5 Reconciler
    Process freeze
      GC pause / sleep
      → C4 Fencing
    Lost message
      crash between COMMIT and enqueue
      → C5 Reconciler
    Human decision
      → C6 Cancel
      → C7 Resume
```

> 💡 **The deepest problem:** a **crashed** process and a **very slow** one look identical from
> outside. There is no "I died" message. The only tool is *"if I don't hear from you for T seconds, I'll
> assume you're dead"*, plus a design where **being wrong about that is harmless.** Heartbeats (C3)
> handle the first half; fencing (C4) handles the second.

---

## C1. "The API returned 503 once" → retries

```mermaid
flowchart TD
    E["Executor throws"] --> S["serializeError()<br/>task-processor.ts:145"]
    S --> R{"retryable === true?"}
    R -- no --> F["❌ failed<br/>descendants skipped"]
    R -- yes --> M{"attempt < maxAttempts?"}
    M -- no --> F
    M -- yes --> D["computeRetryDelay()<br/>backoff + jitter + Retry-After"]
    D --> Q["task → 🟦 queued<br/>nextAttemptAt = now + delay"]
    Q --> J["enqueue attempt+1<br/>with delay (BullMQ delayed set)"]
    J --> W["⏳ worker claims when due"]
```

### Step 1: classify the error (`executors/http.ts`)

```ts
const RETRYABLE_STATUS = new Set([408, 425, 429, 500, 502, 503, 504]);   // 501 deliberately absent
throw new TaskError(`HTTP ${status} …`, { status, body, retryAfterMs }, RETRYABLE_STATUS.has(status));
// network errors (DNS, refused, reset):
throw new TaskError(`Request failed: …`, {}, true);
```

| Error | Retry? | Reason |
|---|:---:|---|
| 408, 425, 429 | ✅ | about the server's state **right now** |
| 500, 502, 503, 504 | ✅ | overloaded or briefly down |
| **501** Not Implemented | ❌ | a 5xx that will **never** change, which is why this is an allow-list |
| 400, 401, 403, 404 | ❌ | about **your request**; it'll be equally wrong next time |
| DNS / refused / reset | ✅ | network blip |
| Timeout | ✅ | may be faster next time |
| TemplateError | ❌ | same input → same failure |
| Unknown exception | ❌ | probably a bug; retrying just hides it |

### Step 2: every error gets an explicit verdict (`task-processor.ts:145-151`)

```ts
if (err instanceof TaskError)        return { ..., retryable: err.retryable, ...err.details };
if (err instanceof TaskTimeoutError) return { ..., retryable: true };
if (err instanceof TemplateError)    return { ..., retryable: false };
if (err instanceof Error)            return { ..., retryable: false };
```

### Step 3: the orchestrator decides (`orchestrator.ts:138-147`)

```ts
if (!result.ok && result.error.retryable === true && attempt < current.maxAttempts) {
  const delayMs = computeRetryDelay(policy, attempt, Math.random(), result.error.retryAfterMs);
  await tx.update(taskRuns).set({ status: 'queued', error: result.error, queuedAt: now,
        nextAttemptAt: new Date(now.getTime() + delayMs), workerId: null, heartbeatAt: null })...
  return { outcome: 'retry_scheduled', jobs: [{ runId, taskRunId, attempt: attempt + 1, delayMs }] };
}
```

- The task goes back to **`queued`**, not `failed`. Descendants stay `pending` (not skipped) and the run stays `running`.
- `error` keeps the last error, so the UI can show *"retrying after: HTTP 503"*.
- The delayed job sits in `bull:tasks:delayed`, a sorted set scored by due time. No worker sits idle waiting.

### Step 4: the delay (`packages/shared/src/retry.ts`)

```ts
const base = policy.backoff === 'fixed' ? policy.initialDelayMs
                                        : policy.initialDelayMs * 2 ** (failedAttempt - 1);
const capped = Math.min(base, MAX_RETRY_DELAY_MS);            // never more than 10 min
const jittered = capped / 2 + random * (capped / 2);          // random point in [delay/2, delay]
return Math.round(Math.max(jittered, Math.min(retryAfterMs ?? 0, MAX_RETRY_DELAY_MS)));
```

Exponential backoff with `initialDelayMs = 1000` (█ = guaranteed wait, ░ = jitter window):

| After attempt | Base | Actual range (equal jitter) | |
|:-:|:-:|:-:|---|
| 1 | 1 s | 0.5 – 1 s | `█░` |
| 2 | 2 s | 1 – 2 s | `██░░` |
| 3 | 4 s | 2 – 4 s | `████░░░░` |
| 4 | 8 s | 4 – 8 s | `████████░░░░░░░░` |
| 20 | 6 days 😱 | **capped: 5 – 10 min** | `▓▓▓ cap ▓▓▓` |

**Why jitter? The thundering herd.**

```mermaid
flowchart LR
    subgraph NoJ["❌ No jitter"]
        direction TB
        n1["10:00:00 500 tasks fail"] --> n2["10:00:01 500 retries at once 💥"]
        n2 --> n3["10:00:03 500 retries at once 💥"]
    end
    subgraph J["✅ Equal jitter"]
        direction TB
        j1["10:00:00 500 tasks fail"] --> j2["retries spread over<br/>10:00:00.5 – 10:00:01"]
        j2 --> j3["API recovers gradually"]
    end
```

- **`Retry-After`**: if the server says when to come back, we never come back sooner.
- **`random` is a parameter.** That's dependency injection for randomness, so tests can pin it: `computeRetryDelay(exp, 3, 0) === 2000`.

> ❓ **Why not BullMQ's built-in `attempts`?** Retry state must live in **Postgres**. Then the UI sees
> "retrying", the reconciler can tell "waiting for a retry" from "lost", and every attempt gets its own
> history row and fencing token.

> 🔑 **`Idempotency-Key` stays the same across attempts** (`runId:taskKey`, no attempt number). It
> names the *logical operation*. If attempt 1 actually succeeded but its response was lost, attempt 2
> lets an idempotent API answer "already done".

---

## C2. "What happened on each try?" → `task_attempts`

| Table | Holds | Updated? |
|---|---|---|
| `task_runs` | **current** state (one row per task) | overwritten |
| `task_attempts` | **history** (one row per finished attempt) | append-only |

```
task_run "payment"   status=succeeded  attempt=2
  ├── attempt 1  ❌ failed     worker=mac:29918  WorkerLostError   10:00:01 → 10:00:03
  └── attempt 2  ✅ succeeded  worker=survivor                     10:00:03 → 10:00:05
```

Rows are written inside the same locked transaction (`orchestrator.ts:125-133`, and by `cancelRun`).
`UNIQUE(task_run_id, attempt)` guarantees one record per attempt. `GET /api/runs/:id` returns
`tasks[].attempts[]`, grouped with `Map.groupBy` (which needs the ES2024 TypeScript target).

---

## C3. "The worker was `kill -9`'d mid-task" → heartbeats

After a crash, the task says `running` in Postgres and nobody is running it.

`task-processor.ts:74-90`

```ts
const controller = new AbortController();               // ONE controller: timeout, cancel, takeover
const heartbeat = setInterval(() => {
  void db.update(taskRuns).set({ heartbeatAt: new Date() })
    .where(and(eq(taskRuns.id, taskRunId), eq(taskRuns.status, 'running'), eq(taskRuns.attempt, attempt)))
    .returning({ id: taskRuns.id })
    .then((rows) => {
      if (rows.length === 0 && !controller.signal.aborted)
        controller.abort(new TaskOwnershipLostError());
    })
    .catch((err) => log.warn({ err }, 'Heartbeat failed'));   // a DB blip must not kill the task
}, heartbeatIntervalMs);                                      // every 5 s
```

**One query, two jobs:**

```mermaid
flowchart LR
    HB["💓 heartbeat UPDATE<br/>WHERE status='running'<br/>AND attempt=N"] --> Q{rows updated?}
    Q -- "1" --> A["✅ I'm alive<br/>heartbeat_at refreshed"]
    Q -- "0" --> L["🚨 I lost ownership<br/>(cancelled or reassigned)"]
    L --> AB["controller.abort()<br/>fetch closes immediately"]
```

**Choosing the numbers:**

```
time ─────────────────────────────────────────────────────────────▶
heartbeats  ♥    ♥    ♥    ♥    ♥    ♥    ✗ (crash)
            0s   5s   10s  15s  20s  25s  │
                                          │◀────── 30 s silence ──────▶│ declared dead
```

| Setting | Default | In tests |
|---|:-:|:-:|
| `HEARTBEAT_INTERVAL_MS` | 5 s | 100 ms |
| `STALE_TASK_AFTER_MS` | 30 s (6 intervals) | 1 s |

> ⚖️ **The failure-detector trade-off.** A threshold too close to the interval means one slow DB write
> gets a healthy worker declared dead, so its task runs twice. A threshold too far means slow recovery
> from real crashes. **Faster detection always means more false alarms.**

---

## C4. "The 'dead' worker was only frozen" → fencing tokens

```mermaid
sequenceDiagram
    participant A as Worker A
    participant PG as Postgres
    participant R as Reconciler
    participant B as Worker B
    A->>PG: claim → attempt = 1
    Note over A: 🥶 FROZEN 40 s (GC pause)<br/>A doesn't know
    R->>PG: heartbeat stale → completeTask(id, 1, WorkerLostError)
    Note over PG: attempt 1 failed → task re-queued
    B->>PG: claim → attempt = 2
    Note over A: wakes up 🧟
    A->>PG: completeTask(id, attempt=1, "success!")
    rect rgb(255, 235, 200)
    PG-->>A: WHERE attempt = 1 → 0 rows → 'stale' (ignored)
    end
    B->>PG: completeTask(id, attempt=2, result)
    PG-->>B: ✅ succeeded
```

The **attempt number is a fencing token.** It goes up on every claim, is never reset, and is checked on every write that matters (`orchestrator.ts:117-121`):

```ts
const [current] = await tx.select().from(taskRuns)
  .where(and(eq(taskRuns.id, taskRunId), eq(taskRuns.status, 'running'), eq(taskRuns.attempt, attempt)));
if (!current) return { outcome: 'stale', jobs: [] };
```

| Property | Why it matters |
|---|---|
| The **resource** (Postgres) checks the token | A zombie can't be trusted to check anything itself |
| **Monotonic**, never reset (even on resume) | If it repeated, an old zombie's "attempt 1" could match a new attempt 1 |
| Part of the BullMQ `jobId` | Monotonic attempts keep job IDs unique |

> ⚠️ **What fencing can't protect:** an HTTP request the zombie sends to an **external** API after
> waking. The database is safe; the outside world isn't. That's what the stable `Idempotency-Key` is
> for, and it only works if the remote API honours it.

---

## C5. Who notices the dead worker? → the reconciler

The reconciler is a **control loop**: it repeatedly compares the truth (Postgres) with reality and closes
the gap, the same pattern as Kubernetes controllers. Every worker process runs one, every 10 s.

```mermaid
flowchart TD
    T(["⏰ every 10 s"]) --> L{"pg_try_advisory_xact_lock<br/>(72440001)"}
    L -- "false: someone else is sweeping" --> S["skip this tick"]
    L -- true --> S1["① LOST TASKS<br/>status='running' AND<br/>heartbeat_at < now() − 30 s"]
    S1 --> C["for each: orchestrator.completeTask(<br/>id, attempt, WorkerLostError, retryable)"]
    C --> S2["② STUCK QUEUED<br/>status='queued' AND<br/>coalesce(next_attempt_at, queued_at) < now() − 60 s"]
    S2 --> RQ["reset clock (queued_at=now, next_attempt_at=null)<br/>enqueue attempt+1"]
    RQ --> E(["COMMIT → lock auto-released"])
```

`reconciler.ts:78-117`

```ts
return this.db.transaction(async (tx) => {
  const lock = await tx.execute(sql`select pg_try_advisory_xact_lock(${RECONCILER_LOCK_KEY}) as locked`);
  if (!lock.rows[0]?.locked) return { skipped: true, lost: 0, requeued: 0 };

  // ① LOST
  const lost = await this.db.select(...).from(taskRuns)
    .where(and(eq(taskRuns.status, 'running'), lt(taskRuns.heartbeatAt, staleBefore))).limit(500);
  for (const t of lost) {
    await this.orchestrator.completeTask(t.id, t.attempt, {
      ok: false, error: { name: 'WorkerLostError', message: ..., retryable: true } });
  }

  // ② STUCK QUEUED
  const stuck = await this.db.update(taskRuns)
    .set({ queuedAt: sql`now()`, nextAttemptAt: null })                 // reset the clock
    .where(and(eq(taskRuns.status, 'queued'),
               lt(sql`coalesce(${taskRuns.nextAttemptAt}, ${taskRuns.queuedAt})`, stuckBefore)))
    .returning(...);
  await this.queue.enqueue(stuck.map((t) => ({ ..., attempt: t.attempt + 1 })));
});
```

### Design decisions

| Choice | Why |
|---|---|
| Lost tasks go through **`completeTask`** | They get the same retries, history, skipping and **fencing** for free. If the "dead" worker was only slow and reports first, the reconciler's call is the one marked `'stale'`. |
| `coalesce(next_attempt_at, queued_at)` | A task waiting out its backoff is queued *on purpose*; only time past its due moment counts |
| Reset **both** columns | Resetting only `queued_at` leaves the old `next_attempt_at` winning the `coalesce`, so the task would be re-enqueued every sweep (🐛 caught while writing it) |
| `now()` from **Postgres** | Machine clocks drift; every heartbeat was stamped with the DB's clock |
| `limit(500)` | One sweep after a mass outage can't hold everything at once |
| Idempotent repairs | Deterministic jobId plus the claim mean a duplicate enqueue is harmless |

### The advisory lock, decoded

```
pg_try_advisory_xact_lock(72440001)
   │    │         │           └─ any number you pick: "the reconciler" lock
   │    │         └─ xact: released automatically at COMMIT/ROLLBACK, even if the process dies
   │    └─ advisory: a lock on an idea, not on a row
   └─ try: don't wait; return false immediately if it's taken
```

This is lightweight **leader election**. It's an *optimisation*, not a correctness requirement, because
every repair is idempotent. Unlike a `locked boolean` column, it can never get stuck after a crash.

> 🧪 Sweep ② closes the "crashed between COMMIT and enqueue" gap from Step 2. A test deletes the job from
> Redis (`queue.drain()`), and the run still completes about 1 s later.

---

## C6. "Stop this run" → cancellation

`orchestrator.ts:188-216`

```ts
const run = await this.lockRun(tx, runId);
if (!run || TERMINAL_RUN.has(run.status)) return false;                 // → 409 RUN_NOT_ACTIVE
// record attempts of currently-running tasks as 'cancelled', then:
await tx.update(taskRuns).set({ status: 'cancelled', ... })
  .where(and(eq(taskRuns.runId, runId), inArray(taskRuns.status, ['pending', 'queued', 'running'])));
await tx.update(workflowRuns).set({ status: 'cancelled', finishedAt: now })...
```

How it reaches into a running `fetch` with **no extra code**:

```mermaid
sequenceDiagram
    actor User
    participant API
    participant PG as Postgres
    participant W as Worker (mid-fetch)
    participant X as External API
    User->>API: POST /runs/:id/cancel
    API->>PG: lock run · tasks → cancelled · run → cancelled · COMMIT
    API-->>User: 200 (state is final NOW)
    Note over W: ≤ 5 s later…
    W->>PG: 💓 heartbeat WHERE status='running' AND attempt=N
    PG-->>W: 0 rows
    W->>W: controller.abort(TaskOwnershipLostError)
    W--xX: socket closed ✂️
    W->>PG: completeTask(…, N, …)
    PG-->>W: 'stale' (fenced, nothing overwritten)
    Note over W: worker slot free
```

- **Jobs still in Redis** (including delayed retries) are harmless: when delivered, the claim finds `cancelled` instead of `queued` and drops them.
- **The run lock** stops a concurrent completion from queueing a new task *during* cancellation.
- **Latency** is up to one heartbeat interval. Phase 5 can make it near-instant with Redis Pub/Sub, keeping the heartbeat as the reliable fallback.

> 🧪 In the test, a 5-second request was aborted in **under 2 s**, and the downstream task never started
> (`attempt: 0, startedAt: null`).

---

## C7. "We fixed the bug, now continue" → resume

`orchestrator.ts:227-265`

```ts
if (!run || (run.status !== 'failed' && run.status !== 'cancelled')) return null;    // → 409
for (const t of toReset /* failed, skipped, cancelled */) {
  await tx.update(taskRuns).set({
    status: 'pending',
    maxAttempts: t.attempt + policies.get(t.key)!,   // fresh budget; attempt keeps counting
    output: null, error: null, /* …timestamps cleared… */
  })...
}
await tx.update(workflowRuns).set({ status: 'running', resumeCount: sql`… + 1`, ... });
return this.queueReadyTasks(tx, runId, dag);          // the SAME helper normal completions use
```

```mermaid
flowchart LR
    subgraph Before["Before resume (run = failed)"]
        direction TB
        f1["fetch ✅"] --> s1["shape ❌"]
        f1 --> a1["audit ✅"]
        s1 --> n1["notify ⊘"]
        a1 --> n1
    end
    subgraph After["After resume"]
        direction TB
        f2["fetch ✅ kept<br/>(output reused)"] --> s2["shape 🔄 re-run"]
        f2 --> a2["audit ✅ kept"]
        s2 --> n2["notify 🔄 re-run"]
        a2 --> n2
    end
    Before ==> |"POST /runs/:id/resume"| After
```

**Retry budget example** (`maxAttempts: 2`):

| | attempt | maxAttempts | result |
|---|:-:|:-:|---|
| Original | 1 | 2 | ❌ |
| Original | 2 | 2 | ❌ → run failed |
| *resume* | – | **2 + 2 = 4** | |
| Resumed | 3 | 4 | ❌ (retryable) |
| Resumed | 4 | 4 | ✅ |

Resume is only correct because of two earlier decisions:
1. **Immutable versions**: the graph you resume is exactly the graph that failed.
2. **Persisted outputs**: `fetch`'s output is in Postgres, so `notify` can render it without rerunning `fetch`.

| | Trigger | Scope | Typical cause |
|---|---|---|---|
| **Retry** | automatic | one task | transient error |
| **Resume** | human | the failed part of one run | permanent error a human fixed |
| **Re-run** | human | a brand-new run | you want fresh data end to end |

> 🧪 After resume, the API had been hit by `fetch` and `audit` **once** in total and by `shape` **twice**.

---

## C8. Proof: the chaos test

`test/chaos.test.ts`

```mermaid
sequenceDiagram
    participant T as Test
    participant C as Child worker process<br/>(real src/worker.ts)
    participant API as Fake payment API
    participant PG as Postgres
    participant S as Survivor worker + reconciler
    T->>C: spawn(node --import tsx src/worker.ts)
    T->>PG: start run: start → payment (1.5 s) → receipt
    C->>PG: claim payment (attempt 1)
    C->>API: POST /slow (Idempotency-Key K)
    T->>T: wait until API has RECEIVED the request
    T--xC: SIGKILL 💀 (no finally, no handlers)
    T->>S: start survivor + reconciler
    Note over PG: heartbeat goes silent…
    S->>PG: stale → completeTask(attempt 1, WorkerLostError)
    S->>PG: claim attempt 2
    S->>API: POST /slow (Idempotency-Key K, same key)
    S->>PG: payment ✅ → receipt ✅ → run ✅
```

**Assertions** (passed 5/5 consecutive runs):

- ✅ run `succeeded`
- ✅ attempts: `[1 ❌ WorkerLostError by <killed pid>, 2 ✅ by survivor]`
- ✅ detection took **< 5 s**
- ✅ the API received the payment **twice**, with the **same** `Idempotency-Key`. That's at-least-once delivery, made visible.

### Three bugs found while writing it

| Bug | Symptom | Cause | Fix and lesson |
|---|---|---|---|
| Killed the wrong process | Task finished by PID 29919, we killed 29918 | `tsx` CLI is a **wrapper**; the worker was its child and survived as an orphan (PPID 1) | `spawn(process.execPath, ['--import','tsx', …])`. Same reason Docker entrypoints should `exec node …` |
| Killed too early | 1 in 3 runs: API saw 1 request, expected 2 | `running` is set at claim, before the request is sent | Wait until the fake API **received** the request |
| User vanished | 401s | `beforeAll` created the user, then `beforeEach` TRUNCATE deleted them | Create data inside the test |

```
SIGTERM (docker stop, k8s)       SIGKILL (kill -9, OOM killer)
──────────────────────────       ─────────────────────────────
catchable                        NOT catchable
graceful shutdown runs           process vanishes instantly
finish active jobs               no finally, no goodbye
   → a courtesy                     → you must survive this one
```

### Sabotage: every mechanism is load-bearing

| Removed | Test(s) that caught it |
|---|---|
| `attempt` in the fencing check | fencing test |
| heartbeat reacting to lost ownership | cancellation test (worker busy for the full 5 s) |
| the `retryable` gate | 404 and template-error tests (wrongly retried) |
| reconciler's stale-heartbeat sweep | lost-worker and chaos tests (`payment=running#1` forever) |

---

# Part D: One-page summary

### The four compare-and-set guards (all the same idea)

| Where | `WHERE` clause | Stops |
|---|---|---|
| Claim, `task-processor.ts:53` | `status = 'queued'` | duplicate deliveries running twice |
| Heartbeat, `task-processor.ts:80` | `status = 'running' AND attempt = N` | a cancelled or replaced worker carrying on |
| Completion, `orchestrator.ts:120` | `status = 'running' AND attempt = N` | zombie results overwriting newer state |
| Ready → queued, `orchestrator.ts:294` | `status = 'pending'` | a task being queued twice |

### Task state machine

```mermaid
stateDiagram-v2
    [*] --> pending : createRun (non-root)
    [*] --> queued : createRun (root)
    pending --> queued : queueReadyTasks (all deps succeeded)
    pending --> skipped : an ancestor failed
    queued --> running : claim (attempt + 1)
    running --> succeeded : completeTask ok
    running --> queued : retryable error, attempts left (delayed job)
    running --> failed : permanent error / out of attempts
    running --> failed : reconciler WorkerLostError (no attempts left)
    queued --> queued : reconciler re-enqueue (stuck)
    pending --> cancelled : cancelRun
    queued --> cancelled : cancelRun
    running --> cancelled : cancelRun
    failed --> pending : resumeRun
    skipped --> pending : resumeRun
    cancelled --> pending : resumeRun
    succeeded --> [*]
```

### Run state machine

```mermaid
stateDiagram-v2
    [*] --> queued : createRun
    queued --> running : first task claimed (markRunStarted)
    running --> succeeded : finishRunIfDone, no failures
    running --> failed : finishRunIfDone, some task failed
    queued --> cancelled : cancelRun
    running --> cancelled : cancelRun
    failed --> running : resumeRun
    cancelled --> running : resumeRun
```

### Which guarantee comes from which code

| Guarantee | Code |
|---|---|
| A run exists completely or not at all | the transaction in `createRun` |
| A run never silently hangs | run lock (fan-in) + reconciler sweeps ① and ② |
| A task never runs twice *in effect* | claim + fencing; external side effects use `Idempotency-Key` |
| Transient errors heal themselves | `retryable` classification + `computeRetryDelay` + delayed jobs |
| Edits don't affect running or resumed runs | `workflowVersionId` pinning + immutable versions |
| What Postgres says is happening, really is | the reconciler |

### Configuration

| Env var | Default | Purpose |
|---|:-:|---|
| `WORKER_CONCURRENCY` | 10 | tasks per worker process |
| `HEARTBEAT_INTERVAL_MS` | 5000 | how often a running task proves it's alive |
| `STALE_TASK_AFTER_MS` | 30000 | silence before a task is declared lost |
| `STUCK_QUEUED_AFTER_MS` | 60000 | overdue time before a queued task is re-enqueued |
| `RECONCILE_INTERVAL_MS` | 10000 | how often the reconciler sweeps |

### Known limitations

| Limitation | Possible fix |
|---|---|
| Cancellation latency ≤ heartbeat interval | Redis Pub/Sub "cancel" (Phase 5), heartbeat as fallback |
| A zombie can still call an external API | stable `Idempotency-Key` (needs remote support) |
| A same-ID job left in BullMQ's failed set blocks re-enqueue | remove the failed job before re-enqueueing |
| JSONata runs on the event loop; heavy expressions delay heartbeats | worker threads / sandbox (Phase 8) |
| No SSRF protection on HTTP tasks | block private addresses (Phase 8) |

---

# Part E: Check your understanding

Click each question to reveal the answer.

<details>
<summary><b>1.</b> Five copies of one job arrive at the same time. Which exact line stops four of them, and what does Postgres do internally?</summary>

`task-processor.ts:53`, `.where(... eq(taskRuns.status, 'queued'))`. The first `UPDATE` takes the row
lock; the others block on it. When the first commits, each waiting `UPDATE` re-evaluates its `WHERE`
against the **newest committed version** of the row (Postgres's EvalPlanQual re-check), sees
`running`, and updates 0 rows. `claimed` is undefined, so the job is dropped.
</details>

<details>
<summary><b>2.</b> Remove <code>lockRun</code> from <code>completeTask</code>. Draw the timeline in which <code>notify</code> never runs.</summary>

See the first fan-in sequence diagram in Step 9. Both transactions update their own task, then each
`SELECT`s the tasks while the other's update is still uncommitted. Each sees its sibling as `running`,
so neither queues `notify`. Both commit, and `notify` stays `pending` forever.
</details>

<details>
<summary><b>3.</b> Why does the retry branch set the task back to <code>queued</code> instead of <code>failed</code>?</summary>

`failed` triggers failure isolation: descendants such as `notify` would be marked `skipped`, and
`finishRunIfDone` might end the run. A task with retries left hasn't failed yet. `queued` keeps
descendants `pending`, keeps the run `running`, and tells the reconciler (via `next_attempt_at`) that
it's waiting on purpose.
</details>

<details>
<summary><b>4.</b> Worker A freezes for 60 s. List every <code>WHERE</code> clause A's activity hits after it wakes, and what each returns.</summary>

By then the reconciler has failed attempt N, and attempt N+1 (on worker B) has bumped `attempt`.
- **Heartbeat** `status='running' AND attempt=N` → 0 rows → A aborts its executor.
- **completeTask fencing select** `status='running' AND attempt=N` → no row → `'stale'`; nothing written.

A's in-flight external call may still have reached the API; only `Idempotency-Key` protects against that.
</details>

<details>
<summary><b>5.</b> Why does the reconciler handle lost tasks via <code>completeTask</code> instead of <code>UPDATE task_runs SET status='failed'</code>?</summary>

`completeTask` already implements everything correctly: the run lock, the fencing check (in case the
worker was only slow and has just reported), the history row, the retry decision and budget, skipping
descendants, queueing ready tasks and finishing the run. A direct UPDATE would duplicate that logic and
inevitably miss part of it, for example never retrying, or hanging the run.
</details>

<details>
<summary><b>6.</b> Why is <code>attempt</code> never reset on resume? How does resume give a fresh budget instead?</summary>

`attempt` is the fencing token and part of the BullMQ job ID, so it must be monotonic. A reset would let
an old zombie's attempt 1 match a new attempt 1, and could collide with an old job ID still in Redis.
Instead, resume moves the ceiling: `maxAttempts = attempt + policy.maxAttempts`.
</details>

<details>
<summary><b>7.</b> Cancellation is instant in Postgres but takes up to 5 s in the worker. Why? What would make it faster?</summary>

The worker learns about it only on its next heartbeat. Publishing a "cancel" message on Redis Pub/Sub
(Phase 5) would make it near-instant. Keep the heartbeat path as the fallback: a Pub/Sub message can be
missed (fire-and-forget, a subscriber that's reconnecting), but a database row can't.
</details>

<details>
<summary><b>8.</b> Why does the reconciler use <code>now()</code> from Postgres instead of <code>Date.now()</code>?</summary>

Machine clocks drift. If a worker's clock ran 40 s fast, `Date.now()` comparisons would declare healthy
tasks dead. Every `heartbeat_at` is compared against the same reference, the database clock, so
comparisons are consistent.
</details>

<details>
<summary><b>9.</b> Is the advisory lock needed for correctness?</summary>

No. Every repair is idempotent: the deterministic jobId dedupes enqueues, the claim prevents double
execution, and fencing turns a second "lost" verdict into `'stale'`. The lock just avoids duplicate work
and noisy logs. `try` means it never waits; `xact` means a crash can't leave it held.
</details>

<details>
<summary><b>10.</b> Why did killing the <code>tsx</code> process not kill the worker?</summary>

`tsx` (the CLI) spawns the real Node process as a child. Signals go to one PID; killing a parent
doesn't kill its children. The orphan was re-parented to PID 1 and kept running. In Docker, use
`exec` in entrypoint scripts or an init like `tini`, so signals reach the app.
</details>

### Interview questions to practise out loud

1. Design a job system that survives worker crashes. *(leases/heartbeats, reconciliation, idempotent handlers, fencing, at-least-once + idempotency keys)*
2. What is the dual-write problem, and how did you order the writes?
3. Explain fencing tokens. Why isn't a lock with a TTL enough?
4. What's a retry storm, and how do you prevent one? *(backoff, jitter, budgets, classification, `Retry-After`)*
5. Explain a lost wake-up / fan-in race and how isolation levels affect the fix.
6. SIGTERM vs SIGKILL: how should a worker handle each?
7. How would you implement "resume from failure"? What must be true about your data model?
8. Your heartbeat threshold is 30 s. Product wants 2 s crash detection. What breaks?
