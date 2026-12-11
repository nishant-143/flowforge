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

Design docs explain the decisions behind each part:

| Doc | Covers |
|---|---|
| [ARCHITECTURE](docs/ARCHITECTURE.md) | System overview, tech choices and why |
| [EXECUTION_ENGINE](docs/EXECUTION_ENGINE.md) | DAG scheduling, claims, fan-out/fan-in, lock ordering |
| [RELIABILITY](docs/RELIABILITY.md) | Fencing tokens, heartbeats, reconciler, at-least-once delivery |
| [REALTIME](docs/REALTIME.md) | Run events, Pub/Sub, SSE with catch-up |
| [TRIGGERS_AND_CREDENTIALS](docs/TRIGGERS_AND_CREDENTIALS.md) | Webhooks, cron, idempotency keys, secret encryption |
| [HARDENING](docs/HARDENING.md) | SSRF, sandboxing, rate limits, retention |
| [FRONTEND](docs/FRONTEND.md) | React, TanStack Query, Zustand, the editor and live runs |
| [DEPLOYMENT](docs/DEPLOYMENT.md) | Running it in production with Docker Compose + Caddy |

## Tech stack

**Backend:** TypeScript, Node.js, Express 5, PostgreSQL + Drizzle ORM, Redis + BullMQ, Zod, JSONata, pino<br>
**Frontend:** React 19, Vite, TanStack Query, Zustand, React Flow, React Router<br>
**Testing / Ops:** Vitest, Supertest, Testing Library, Docker, GitHub Actions, Caddy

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

CI runs typecheck, all tests and the web build on every push and pull request, and checks that both
Docker images build.

## Deploy

One command on any Linux server with Docker. Caddy serves the UI, proxies the API and gets HTTPS
certificates automatically:

```bash
cp .env.production.example .env.production   # set DOMAIN and the secrets
docker compose -f docker-compose.prod.yml --env-file .env.production up -d --build
```

Step-by-step guide (including a free Azure for Students VM): **[docs/DEPLOYMENT.md](docs/DEPLOYMENT.md)**.

## Project layout

```
apps/server     API + worker (Express, BullMQ, Drizzle), tests, migrations, load test
apps/web        React frontend
packages/shared Workflow schema, DAG analysis, templates, retry and cron logic (used by both)
docs/           Design docs and screenshots
deploy/         Caddyfile for production
```
