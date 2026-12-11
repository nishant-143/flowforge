# FlowForge

[![CI](https://github.com/nishant-143/flowforge/actions/workflows/ci.yml/badge.svg)](https://github.com/nishant-143/flowforge/actions/workflows/ci.yml)

**A workflow orchestration engine, built from scratch.** Draw a graph of tasks (HTTP calls, data
transforms, logs), then run it. Background workers execute the graph in parallel with retries,
timeouts, crash recovery and live status in the browser. Think of it as a small
[Temporal](https://temporal.io) / [n8n](https://n8n.io), written to understand how durable
execution actually works.

![Workflow editor](docs/screenshots/06-editor-graph.png)

| Live run | Failure isolation |
|---|---|
| ![Run in progress](docs/screenshots/07-run-live.png) | ![Failed run](docs/screenshots/08-run-failed.png) |

## Features

- **Visual editor:** build DAGs with React Flow. The same Zod schemas validate on the client and the server.
  Every save is an immutable version.
- **Execution engine:** parallel branches, per-task retry policies (fixed or exponential backoff with jitter),
  timeouts, cancellation, and **resume from failure** that reuses successful outputs.
- **Reliability:** Postgres is the source of truth and Redis is only the transport. Fencing tokens reject
  results from zombie workers, a reconciler recovers tasks from crashed workers, and run creation is
  idempotent.
- **Real-time:** run events go over Redis Pub/Sub to **Server-Sent Events**. A reconnecting browser resumes
  with `Last-Event-ID`.
- **Triggers:** manual, HMAC-signed webhooks, and cron schedules (`FOR UPDATE SKIP LOCKED`, so many workers
  never fire the same schedule twice).
- **Security:** SSRF-safe HTTP client (every redirect hop is checked too), JSONata transforms in killable
  worker threads, credentials encrypted with AES-256-GCM (with key rotation), argon2id passwords, rotating
  refresh tokens, and Redis token-bucket rate limits.
- **Tested against real infrastructure:** about 290 tests with Vitest + Supertest against real Postgres
  and Redis, including chaos tests that `SIGKILL` workers mid-task.

## Architecture

```mermaid
flowchart LR
  UI[React app] -- REST + SSE --> API
  API -- transactions --> PG[(PostgreSQL)]
  API -- enqueue --> R[(Redis)]
  R -- jobs --> W[Workers ×N]
  W -- claims, results --> PG
  W -- events --> R
  R -- pub/sub --> API
```

Two process types share one codebase: a stateless **API** and horizontally scalable **workers**. Every
state change is written to Postgres in one transaction together with the event that describes it. Jobs
are enqueued and events published only **after commit**, and the reconciler repairs whatever a crash
lost in between.

### What happens when you click Run

1. **API** validates the request and, in **one Postgres transaction**, creates the run, a row per task
   (roots `queued`, the rest `pending`) and a `run.created` event. If an `Idempotency-Key` was already
   used, the existing run comes back instead.
2. **After commit**, root tasks are enqueued in BullMQ and the event is published on Redis Pub/Sub.
   The browser's SSE stream shows the run start.
3. A **worker** claims a task with a compare-and-set (`queued → running`, `attempt + 1`). That attempt
   number is a **fencing token**: if this worker stalls and the task is handed to someone else, its late
   result is rejected.
4. The worker executes the task (HTTP, JSONata transform or log) and sends heartbeats while it runs.
5. On completion the orchestrator locks the run row, records the attempt, and either:
   - schedules a **retry** with backoff (transient error and attempts left),
   - **enqueues every child whose parents have all succeeded** (fan-out / fan-in), or
   - marks the task failed and its descendants `skipped`, while independent branches keep running.
6. When no task is active, the run is finished as `succeeded`, `failed` or `cancelled`. A failed run
   can be **resumed**: successful outputs are reused and only the failed part runs again.
7. If a worker dies mid-task, its heartbeats stop and the **reconciler** requeues the task.

## Tech stack

**Backend:** TypeScript, Node.js, Express 5, PostgreSQL + Drizzle ORM, Redis + BullMQ, Zod, JSONata, pino<br>
**Frontend:** React 19, Vite, TanStack Query, Zustand, React Flow, React Router<br>
**Testing / Ops:** Vitest, Supertest, Testing Library, Docker Compose (local infra), GitHub Actions

## Run it locally

Requirements: **Node 26+** (on Node 22 a transform that exhausts its 64 MB thread heap crashes the whole process instead of just the thread), Docker.

```bash
npm install
npm run infra:up                       # Postgres + Redis in Docker
cp .env.example .env                   # then set CREDENTIALS_ENCRYPTION_KEY (openssl rand -base64 32)
npm run db:migrate -w @flowforge/server

# three terminals
npm run dev:api    -w @flowforge/server   # API on :4000
npm run dev:worker -w @flowforge/server   # start as many workers as you like
npm run dev        -w @flowforge/web      # UI on http://localhost:5173
```

## Tests

```bash
npm run infra:up    # the server tests use real Postgres and Redis
npm test            # all workspaces
npm run typecheck
```

CI runs typecheck, all tests and the web build on every push and pull request.

## Example workflow

Fetch a user, then fetch their posts and summarise them in parallel. Tasks pass data with
`{{ templates }}`, and transforms are [JSONata](https://jsonata.org) expressions over `{ input, tasks }`:

```json
{
  "tasks": [
    {
      "key": "fetchUser", "name": "Fetch user", "type": "http",
      "config": { "method": "GET", "url": "https://jsonplaceholder.typicode.com/users/{{ input.userId }}" },
      "retry": { "maxAttempts": 3, "backoff": "exponential", "initialDelayMs": 1000 }
    },
    {
      "key": "fetchPosts", "name": "Fetch posts", "type": "http", "dependsOn": ["fetchUser"],
      "config": { "method": "GET", "url": "https://jsonplaceholder.typicode.com/posts?userId={{ tasks.fetchUser.output.body.id }}" }
    },
    {
      "key": "summary", "name": "Summarise", "type": "transform", "dependsOn": ["fetchUser", "fetchPosts"],
      "config": { "expression": "{ 'name': tasks.fetchUser.output.body.name, 'posts': $count(tasks.fetchPosts.output.body) }" }
    },
    {
      "key": "done", "name": "Log", "type": "log", "dependsOn": ["summary"],
      "config": { "message": "{{ tasks.summary.output.name }} has {{ tasks.summary.output.posts }} posts" }
    }
  ]
}
```

Saving validates the graph: cycles, unknown dependencies, and templates that read a task that is not
an ancestor (which would be a race) are rejected with errors that point at the task.

## API overview

All routes are under `/api` and need a bearer access token, except auth and webhooks.

| Method | Route | Purpose |
|---|---|---|
| `POST` | `/auth/register`, `/auth/login`, `/auth/refresh`, `/auth/logout` | Sessions (short-lived JWT + rotating refresh cookie) |
| `GET` `POST` | `/workflows` | List (cursor pagination, search) / create |
| `PUT` | `/workflows/:id/definition` | Save the graph as a new immutable version |
| `GET` | `/workflows/:id/versions` | Version history (`…/versions/:v/restore` to roll back) |
| `POST` | `/workflows/:id/runs` | Start a run (`{ "input": {…} }`, optional `Idempotency-Key` header) |
| `GET` | `/runs/:runId` | Run with task states, outputs and attempts |
| `GET` | `/runs/:runId/stream` | Live run events over SSE (resumable with `Last-Event-ID`) |
| `POST` | `/runs/:runId/cancel`, `/runs/:runId/resume` | Cancel a run / resume a failed one |
| `PUT` `POST` | `/workflows/:id/triggers/schedule`, `…/triggers/webhook` | Cron schedule / signed webhook URL |
| `POST` | `/hooks/:triggerId` | Webhook receiver (HMAC signature, replay window) |
| `GET` `POST` `PUT` `DELETE` | `/credentials` | Encrypted secrets for HTTP tasks (values never returned) |

## Project layout

```
apps/server     API + worker (Express, BullMQ, Drizzle), tests, migrations, load test
apps/web        React frontend
packages/shared Workflow schema, DAG analysis, templates, retry and cron logic (used by both)
docs/           Design docs and screenshots
```
