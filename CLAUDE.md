# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

FlowForge is a workflow-automation platform (Zapier/n8n-like): users draw a DAG of tasks (`http`, `transform`, `log`) and run it manually, on a cron schedule, or from a signed webhook. It's an npm-workspaces monorepo: `packages/shared` (Zod schemas, DAG engine, templates, retry/schedule logic used by BOTH server and web), `apps/server` (Express API + BullMQ worker), `apps/web` (React + React Flow). `docs/` holds an in-depth write-up per phase; `docs/ARCHITECTURE.md` is the overview.

## Commands

Prerequisites: Node ≥ 22, Docker running. Config lives in the root `.env` (copy `.env.example`; `CREDENTIALS_ENCRYPTION_KEY` must be 32 random bytes, base64). Every server script loads it with `--env-file=../../.env`.

```bash
npm install
npm run infra:up                         # Postgres 17 + Redis 7 (docker compose)
cd apps/server && npm run db:migrate     # apply drizzle/ migrations

# three processes
cd apps/server && npm run dev:api        # :4000  REST, SSE, webhook receiver
cd apps/server && npm run dev:worker     # task executors, reconciler, scheduler, retention
cd apps/web && npm run dev               # :5173  (Vite proxies /api → :4000)

npm test                                 # all workspaces
npm run typecheck                        # all workspaces (no lint script exists)
cd apps/server && npx vitest run test/ssrf.test.ts         # one file
cd apps/server && npx vitest run -t "fails open"           # one test by name
cd apps/web && npx tsx e2e/smoke.ts [screenshot-dir]       # Playwright smoke test; needs all 3 processes running
cd apps/server && npx tsx --env-file=../../.env load/load-test.ts 1000 25   # load test; start API with RATE_LIMITS_ENABLED=false
```

Schema change: edit `apps/server/src/db/schema.ts`, then `npx drizzle-kit generate --name <name>` and `npm run db:migrate`. Never hand-edit applied migrations.

Server tests are integration tests against real Postgres and Redis (Docker must be up). `test/global-setup.ts` creates and migrates a separate `flowforge_test` database. Files run serially (`fileParallelism: false`) because they share it and TRUNCATE between tests. `test/helpers.ts` (`setupTestApp`, `startWorker`, `createScheduler`) builds the real app and worker in-process with test env overrides: rate limits off, loopback allowed for HTTP tasks. `test/run-helpers.ts` has `startRun`/`waitForRun`/`logTask`. `test/chaos.test.ts` spawns a real worker child process and SIGKILLs it, so new required env vars must be passed to it explicitly.

## Architecture: the rules that span files

**Postgres is the truth; Redis is only transport.** Every state change (run/task status, events) is committed to Postgres first. A BullMQ job says only "look at task_run X". Lost jobs are rebuilt by the reconciler (`modules/execution/reconciler.ts`). Duplicate jobs become no-ops through conditional `UPDATE … WHERE status = 'queued'`. Redis side effects (enqueue, pub/sub) happen in `afterCommit`, never inside the transaction.

**Orchestrator (`modules/execution/orchestrator.ts`) owns all run/task state transitions.** `claimTask`, `completeTask`, cancel and resume each run in one transaction that first takes the **run row lock** (`SELECT … FOR UPDATE` on `workflow_runs`). That lock serialises fan-in decisions and per-run event sequence numbers. Keep lock ordering: run row first, then task rows. `task_runs.attempt` is a **fencing token**: a completion from a superseded attempt matches nothing and is ignored. Workflow versions are immutable, and their parsed DAGs are cached by version id.

**Events (`modules/events/events.ts`).** `appendEvents(tx, runId, …)` allocates per-run `seq` by incrementing `workflow_runs.event_seq` in the same transaction. SSE streams replay from Postgres by `Last-Event-ID`, use Redis pub/sub only as a doorbell, and periodically re-check the DB.

**Executors (`modules/execution/executors/`)** get an `ExecutorContext`: abort `signal`, template data, `getCredential`, and per-process services from `executor-services.ts`:
- `ctx.http` (`lib/net/safe-http.ts`): all outbound task HTTP MUST go through it. It applies the SSRF `NetworkPolicy` at connect time (DNS lookup hook), checks IP-literal URLs and every redirect hop. Never use global `fetch` in executors. `HTTP_TASK_ALLOWED_CIDRS` is empty in production.
- `ctx.sandbox` (`lib/sandbox/expression-sandbox.ts`): JSONata runs only in killable worker threads (time and heap limits; heap must be ≥ 64 MB or a V8 OOM can abort the whole process).

Throw `TaskError(message, details, retryable)`. Deterministic failures (blocked address, sandbox timeout or memory, bad expression) pass `retryable = false`. Retry/backoff policy lives in `packages/shared/src/retry.ts`.

**Starting runs** always goes through `orchestrator.createRun`. It's idempotent via `UNIQUE(workflow_id, idempotency_key)` + `INSERT … ON CONFLICT DO NOTHING` and a request hash (a mismatch gives 422). Keys are namespaced: `api:`, `webhook:…`, `schedule:<trigger>:<iso>`. The scheduler (`modules/triggers/scheduler.ts`) claims due triggers with `FOR UPDATE SKIP LOCKED` and creates the run plus advances `next_run_at` atomically. The clock is injectable (`now`) for tests.

**Credentials** are AES-256-GCM via `lib/secret-box.ts`, with AAD bound to the row id; ids are generated by the app for that reason. The API is write-only (a secret is never returned). Ownership is checked when a workflow is saved or created (`CredentialService.assertUsable`, `FOR SHARE`) and resolved in the worker by the **run's owner**.

**Webhooks** verify HMAC-SHA256 over the **raw body** (`flowforge-signature: t=…,v1=…`). That's why `webhookReceiverRouter` (with `express.raw`) is mounted in `app.ts` **before** `express.json`. Keep that order.

**API conventions.** Every query is scoped by `owner_id`; other users' resources return 404, not 403. Bodies are validated with Zod (`middleware/validate.ts`). Errors are `AppError` (`lib/errors.ts`) → `{ error: { code, message, details } }`. Rate limits (`lib/rate-limit.ts`, rules in `lib/rate-rules.ts`) are Redis token buckets in Lua that fail open after 250 ms. `/health` is liveness only; `/ready` checks Postgres and Redis.

**Env** is parsed once in `config/env.ts` (Zod; the process fails fast on bad config). New variables go there and in `.env.example`.

## Frontend (`apps/web`)

React Router routes are lazy-loaded (`router.tsx`) so React Flow stays out of the sign-in bundle. Keep diagram CSS imported from `features/diagram/diagram.tsx`, not `main.tsx`. TanStack Query holds server state, and `api/client.ts` handles access-token refresh on 401. Live run state comes from SSE (`lib/sse.ts`) reduced into run state. Shared Zod schemas from `@flowforge/shared` validate forms client-side with the same rules as the server. `@flowforge/shared` exports TypeScript source directly (`exports: ./src/index.ts`); there is no build step.

UI style is a "signal box / mimic panel" look with status lamps:
- Copy is sentence case: no ALL-CAPS labels and no monospace for small labels.
- Avoid generic card-kit layouts.
- Error messages say what happened and how to fix it, without apologising (`components/ErrorNotice.tsx`).

Check visual changes with the e2e smoke test's screenshots.

## Conventions in this repo

- Each feature phase is proven with tests plus "sabotage" (break the defence, confirm a test fails), and is documented in `docs/<TOPIC>.md`. Update `docs/ARCHITECTURE.md` when architecture changes.
- Code comments explain *why* (threats, races, measured behaviour). Preserve them when editing.
