# FlowForge — Architecture

> Living document. Update it whenever an architectural decision changes.

## 1. What we are building

A platform where a user draws a **workflow**: a directed acyclic graph (DAG) of **tasks**
(HTTP call, data transform, log, …). Running the workflow creates a **run**: the platform
executes tasks asynchronously on background workers, in parallel where the graph allows,
with retries, failure isolation, resume-from-failure, live status, and full history.

### Feature set

| Area | Features |
|---|---|
| Identity | Register/login, short-lived JWT access token + rotating refresh token (httpOnly cookie), per-user ownership checks on every resource |
| Workflows | CRUD, **immutable versions** (every save = new version), archive, duplicate, validation shared by frontend & backend |
| Tasks | `http` (templated URL/headers/body, credentials, SSRF protection), `transform` (JSONata expressions, sandboxed by design), `log` |
| Data flow | Task outputs persisted; downstream tasks reference them with templates: `{{ tasks.fetchUser.output.body.id }}` |
| Execution | DAG scheduling, parallel branches, per-task retry policy (fixed/exponential backoff + jitter), per-task timeout, cancellation |
| Failure | Failure isolation (independent branches keep running, descendants are `skipped`), **resume from failure** reusing successful outputs, crash recovery via reconciler |
| Triggers | Manual, webhook (secret URL), cron schedule; idempotency key on run creation |
| Observability | Run history, per-attempt records, structured task logs, **real-time status over SSE**, metrics endpoint |
| Secrets | Credentials encrypted at rest (AES-256-GCM), never returned by the API, injected only inside workers |
| UI | Workflow list, **visual node editor** (React Flow), run timeline/graph view with live colouring, logs panel |

## 2. Technology choices (and why)

| Concern | Choice | Why / what it replaces |
|---|---|---|
| Language | TypeScript everywhere | One type system across API, worker and UI; shared schemas |
| Repo | npm workspaces monorepo | API, worker and web share `@flowforge/shared` without publishing packages |
| API | Node + **Express 5** | You know it; Express 5 forwards async errors to error middleware natively |
| Validation | **Zod** | One schema → runtime validation + static TS types, used on both client and server |
| Database | **PostgreSQL** | Source of truth. Transactions, row locks (`FOR UPDATE`), JSONB for definitions/outputs |
| DB access | **Drizzle ORM** + raw SQL where it matters | Type-safe queries that stay close to SQL; we drop to SQL for locking queries so you *see* them |
| Queue | **BullMQ on Redis** | Durable-ish job transport with delays, concurrency, stalled-job detection. Lighter than Kafka/RabbitMQ for this workload |
| Pub/Sub | Redis Pub/Sub | Workers → API instances fan-out for live updates |
| Realtime to browser | **Server-Sent Events** | One-directional (server→client) is all we need; plain HTTP, auto-reconnect with `Last-Event-ID`. WebSockets would be extra complexity |
| Transform language | **JSONata** | Running user JS (`eval`, `vm`) is a remote-code-execution hole. JSONata is a declarative query language with no I/O access |
| Passwords | argon2id | Memory-hard; current OWASP recommendation |
| Logging | pino | Structured JSON logs, fast |
| Frontend | **React + Vite**, React Router, **TanStack Query**, **Zustand**, **@xyflow/react** (React Flow), plain CSS with design tokens (no Tailwind: one small token file fits a single, deliberate visual identity better than utility classes) | See §7 and FRONTEND.md |
| Tests | Vitest, Supertest, real Postgres/Redis in Docker | Concurrency bugs don't show up against mocks |
| Local infra | Docker Compose | Postgres + Redis with one command |

**Deliberately *not* used:** microservices (one codebase, two process types is enough), Kafka (no
event-streaming/replay need), Kubernetes, GraphQL. **Temporal** is what industry uses for exactly
this problem (durable execution); we build a small version ourselves to understand it.

## 3. System overview

```mermaid
flowchart LR
  subgraph Browser
    UI[React app<br/>React Flow editor]
  end
  subgraph API["API process (stateless, N instances)"]
    REST[REST routes]
    SSE[SSE endpoint]
    HOOK[Webhook receiver<br/>HMAC-verified]
  end
  subgraph Worker["Worker process (N instances)"]
    EXEC[Task executors<br/>http / transform / log]
    NET[SSRF-safe HTTP client]
    SBX[JSONata sandbox<br/>killable threads]
    RET[Retention sweep]
    ORCH[Orchestrator<br/>completion + fan-out]
    REC[Reconciler sweeper]
    SCHED[Cron scheduler<br/>SKIP LOCKED]
  end
  PG[(PostgreSQL<br/>source of truth)]
  R[(Redis<br/>queue + pub/sub)]

  UI -- HTTPS/JSON --> REST
  UI -- EventSource --> SSE
  REST -- transactions --> PG
  REST -- enqueue --> R
  R -- jobs --> EXEC
  EXEC --> ORCH
  ORCH -- transactions --> PG
  ORCH -- enqueue next / PUBLISH --> R
  R -- SUBSCRIBE --> SSE
  REC -- find stuck work --> PG
  REC -- re-enqueue --> R
  SCHED -- due schedules → runs --> PG
  HOOK -- create run (idempotent) --> PG
  EXEC --> NET
  EXEC --> SBX
  NET -- public addresses only --> INTERNET((Internet))
  RET -- batched deletes --> PG
  REST -. rate limits .-> R
```

**The golden rule: Postgres is the truth, Redis is the transport.**
Every state change (task queued/running/succeeded) is committed to Postgres first. A Redis job only
says "go look at task_run X". If Redis loses a job, the reconciler rebuilds it from Postgres. If Redis
delivers a job twice, the worker's conditional `UPDATE` makes the duplicate a no-op.

## 4. Data model

```
users(id, email UNIQUE, password_hash, created_at)
refresh_tokens(id, user_id, token_hash, family_id, expires_at, revoked_at)

workflows(id, owner_id, name, description, revision, current_version, archived_at, created_at, updated_at)
   -- revision: bumps on every change, exposed as HTTP ETag (optimistic concurrency)
   -- current_version: latest version number (0 = draft with no definition yet)
workflow_versions(id, workflow_id, version, definition JSONB, created_by, created_at)
   UNIQUE(workflow_id, version)  -- immutable, never updated 

workflow_runs(id, workflow_id, workflow_version_id, status, trigger, trigger_id, input JSONB,
              idempotency_key, request_hash, resume_count, event_seq, error, created_at, started_at, finished_at)
   UNIQUE(workflow_id, idempotency_key)  -- "api:…", "webhook:…", "schedule:<trigger>:<time>" (phase 7)
task_runs(id, run_id, task_key, status, attempt, max_attempts, output JSONB, error JSONB,
          worker_id, heartbeat_at, queued_at, started_at, finished_at)
   UNIQUE(run_id, task_key)
task_attempts(id, task_run_id, attempt, status, error, worker_id, started_at, finished_at)   -- history
   -- task_runs also has heartbeat_at, next_attempt_at; workflow_runs has resume_count (phase 4)
run_events(id BIGSERIAL, run_id, seq, type, task_key, data JSONB, created_at)
   UNIQUE(run_id, seq)  -- per-run contiguous seq = SSE id / replay cursor; allocated from workflow_runs.event_seq (phase 5)

credentials(id, owner_id, name, type 'bearer'|'header'|'basic', hint, secret_sealed, last_used_at, …)
   UNIQUE(owner_id, name)   -- secret_sealed = "v1.<keyId>.<iv>.<ciphertext>.<tag>", AES-256-GCM, AAD = id + owner
workflow_triggers(id, workflow_id, owner_id, type 'webhook'|'schedule', enabled,
                  secret_sealed, cron, timezone, next_run_at, last_fired_at, last_error, …)
   UNIQUE(workflow_id, type);  partial INDEX (next_run_at) WHERE enabled AND type = 'schedule'  (phase 7)
```

**Why immutable versions?** A run executes a *specific* graph. If the user edits the workflow while a
run is in flight — or before resuming a failed run — task keys and dependencies could change under
it. Pinning `workflow_version_id` makes runs reproducible and resume safe.

### State machines

```
Run:   queued → running → succeeded | failed | cancelled
       failed → running            (resume)

Task:  pending → queued → running → succeeded
                    ↑        ├──→ queued        (retry, attempts left, delayed job)
                    │        └──→ failed        (attempts exhausted / non-retryable)
       pending ─────────────────→ skipped       (an ancestor failed)
       any non-terminal ────────→ cancelled
       failed|skipped|cancelled → pending       (resume)
```

## 5. Execution engine — how a run flows

```mermaid
sequenceDiagram
  participant API
  participant PG as Postgres
  participant Q as Redis/BullMQ
  participant W as Worker
  API->>PG: BEGIN; insert run + task_runs(pending); mark roots 'queued'; COMMIT
  API->>Q: add job {taskRunId} for each root
  Q->>W: deliver job
  W->>PG: UPDATE task_runs SET status='running' WHERE id=$1 AND status='queued' (claim)
  W->>W: execute task (with timeout, heartbeat)
  W->>PG: BEGIN; SELECT run FOR UPDATE; mark task succeeded;<br/>find dependents whose deps all succeeded → 'queued';<br/>if nothing left → finish run; insert run_events; COMMIT
  W->>Q: add jobs for newly queued tasks
  W->>Q: PUBLISH run:{id} events
```

### The concurrency problems and how each is solved

1. **Fan-in race (lost wake-up).** Task C depends on A and B. A and B finish at the same moment on
   two workers. Under READ COMMITTED each transaction can't see the other's uncommitted "succeeded",
   so *both* conclude "C is not ready" → C never runs.
   **Fix:** every completion transaction first takes `SELECT … FROM workflow_runs WHERE id=$1 FOR UPDATE`.
   Completions within one run are serialised; different runs still proceed in parallel.
   (Alternative: an atomic `remaining_deps` counter per task; trickier with resume.)

2. **Duplicate delivery.** BullMQ is *at-least-once*: if a worker stalls (GC pause, crash) its job lock
   expires and another worker gets the job. **Fix:** the claim is a conditional update
   (`WHERE status='queued'`); 0 rows updated → drop the job. Side-effecting HTTP calls still *could*
   double-fire if a worker dies mid-request, so we send an `Idempotency-Key: {runId}:{taskKey}` header.
   Exactly-once execution is impossible in a distributed system; we aim for *effectively-once*.

3. **Dual write (DB + Redis are not one transaction).** We commit, then enqueue. If the process crashes
   in between, the task is `queued` in Postgres with no job in Redis.
   **Fix:** the **reconciler** periodically re-enqueues `queued` tasks older than N seconds, and
   fails/retries `running` tasks whose `heartbeat_at` is stale. BullMQ `jobId = taskRunId:attempt`
   makes re-enqueueing idempotent. (Heavier alternative: the transactional outbox pattern.)

4. **Retries.** Owned by *our* orchestrator, not BullMQ's built-in attempts, so retry state lives in
   Postgres. `delay = min(cap, base · 2^(attempt-1)) ± jitter`; jitter prevents thundering herds.

5. **Failure isolation.** When a task fails permanently, its *descendants* become `skipped`;
   unrelated branches continue. The run ends `failed` when no task is queued/running.

6. **Resume.** In one transaction: `failed/skipped/cancelled → pending` (reset attempts), keep
   `succeeded` rows and their outputs, queue tasks whose dependencies are all succeeded.

7. **Cancellation.** Mark run `cancelled` and non-terminal tasks `cancelled`; running workers check
   status on heartbeat and abort via `AbortController`.

## 6. Real-time updates

Every state transition appends `run_events` rows in the same transaction, numbered `seq = 1, 2, 3…`
per run (contiguous, in commit order). After COMMIT the writer `PUBLISH`es them on `<prefix>:run:{runId}`.
Every API instance with a browser watching that run is `SUBSCRIBE`d and forwards over SSE. Pub/Sub is
only a doorbell: streams subscribe first, then read the backlog from Postgres, detect gaps by `seq`,
and re-check Postgres every 15 s, so lost messages only delay delivery. Reconnects send `Last-Event-ID`.
Cancellation also publishes on `<prefix>:control` so workers abort within milliseconds (heartbeat remains
the fallback). Details: `docs/REALTIME.md`.

## 7. Frontend architecture

- **Server state vs client state** are different problems. Server state (workflows, runs) lives in
  **TanStack Query**: caching, deduplication, background refetch, invalidation. Client state (the
  editor's nodes/edges being dragged, selection, unsaved changes) lives in a **Zustand** store.
- **React Flow** renders the canvas; the editor converts `nodes/edges ⇄ WorkflowDefinition` and runs the
  *same* Zod + DAG validation as the server, so cycles are flagged before saving.
- SSE events update the TanStack Query cache directly (`setQueryData`), so the run graph re-colours live.

## 8. Security

- Passwords argon2id; JWT access token 15 min in memory; refresh token rotated on every use,
  stored hashed, reuse detection revokes the whole token family.
- Every query is scoped by `owner_id` (prevents IDOR — accessing another user's workflow by ID).
- Zod validation on every request body; parameterised SQL only.
- **SSRF protection** in the HTTP task: IP literals checked before connecting, hostnames checked inside the
  connection's own DNS lookup (no rebinding gap), every redirect hop re-checked; private, loopback, link-local,
  CGNAT, NAT64 and IPv4-mapped forms blocked (e.g. `169.254.169.254` cloud metadata). Response size and time capped.
  See HARDENING.md.
- **Expression sandbox:** JSONata runs in a pool of worker threads with a time limit and a heap limit; a runaway
  expression kills its thread, never the worker process or its heartbeats.
- Credentials encrypted with AES-256-GCM (AAD binds each ciphertext to its row); write-only API; decrypted
  only in the worker, for the run's owner; echoed secrets redacted from outputs; no redirects with a credential.
- Webhooks: HMAC-SHA256 over the raw body + timestamp (5-minute window), constant-time compare,
  replays deduplicated by signature / Idempotency-Key. See TRIGGERS_AND_CREDENTIALS.md.
- **Rate limiting:** Redis token buckets (one Lua script, Redis clock) per IP on sign-in, sign-up and refresh; per
  account on *failed* sign-ins; per user on starting runs; per webhook. Fails open after 250 ms if Redis is down.
- **Retention:** finished runs older than 30 days (with tasks, attempts, events) and expired refresh tokens are
  deleted in small batches by the workers.
- `/health` is liveness only; `/ready` checks Postgres and Redis. helmet; CORS allow-list.

## 9. Repository layout

```
apps/server     ONE backend codebase, TWO process types (a "modular monolith", like n8n start / n8n worker):
                  src/api.ts     Express REST + SSE + webhook receiver               npm run dev:api
                  src/worker.ts  BullMQ consumer: executors, orchestrator, reconciler, scheduler, retention  npm run dev:worker
                Both share src/db, src/modules/execution (orchestrator), so state transitions have one implementation.
apps/web        React + Vite frontend (npm run dev → :5173, proxies /api to :4000); e2e/smoke.ts drives real Chrome
packages/shared Zod schemas, DAG algorithms, shared types (used by all three)
docs/           this file + deep dives: AUTH.md (phase 1), WORKFLOWS.md (phase 2), EXECUTION_ENGINE.md (phase 3), RELIABILITY.md (phase 4), REALTIME.md (phase 5), FRONTEND.md (phase 6), TRIGGERS_AND_CREDENTIALS.md (phase 7), HARDENING.md (phase 8), PHASE_3_4_WALKTHROUGH.md (visual walkthrough of 3 + 4)
```

## 10. Build plan

| Phase | Deliverable | Key concepts |
|---|---|---|
| 0 ✅ | Monorepo, Docker infra, shared schema + DAG engine with tests | Graphs, topological sort, cycle detection, schema-first design |
| 1 ✅ | DB schema + migrations, auth (register/login/refresh/logout) | Migrations, hashing, JWT, refresh rotation, transactions |
| 2 ✅ | Workflow CRUD + immutable versions | Ownership/authorization, JSONB, optimistic concurrency |
| 3 ✅ | Execution engine: queue, worker, executors, orchestrator | Redis, BullMQ internals, row locking, fan-in race |
| 4 ✅ | Retries, timeouts, failure isolation, resume, cancel, reconciler | At-least-once, idempotency, crash recovery |
| 5 ✅ | Run events + SSE | Pub/Sub, replay, horizontal scaling |
| 6 ✅ | Frontend: auth, list, editor, run view | React architecture, server vs client state, React Flow |
| 7 ✅ | Triggers (webhook, cron) + credentials | HMAC/secret URLs, distributed cron, encryption |
| 8 ✅ | Hardening: SSRF, expression sandbox, rate limits, retention, readiness, code splitting, load test | Defence in depth, measuring before claiming |
