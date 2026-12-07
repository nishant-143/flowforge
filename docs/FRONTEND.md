# Phase 6: The frontend (React, TanStack Query, Zustand, React Flow, live runs)

> Read after `REALTIME.md`. All code is real, from `apps/web/src/` unless another path is given.
> Screenshots are in `docs/screenshots/`; they were taken by the end-to-end test (§11) against the
> real API and worker.

![A run in progress: amber lamps on running tasks, a lit route behind the finished one](screenshots/07-run-live.png)

---

## 0. What this phase builds

| Screen | What it does |
|---|---|
| Sign in / create account | The access token is kept in memory only, and the session is restored on reload from the httpOnly refresh cookie. |
| Workflows | A register (table) with search, keyset "Show more", and each workflow's latest run as a lamp. |
| Workflow editor | A drag-and-drop graph. Validation is the **server's own Zod schema**, run live. Loops can't be drawn. Saving uses `If-Match`, and a conflict screen appears when someone else saved first. "Save and run" is one action. |
| Runs tab | Run history, polled every 3 s only while something is active. |
| Run view | A live diagram (lamps), the event log, and task detail (output, error, attempts). Cancel and resume are available. Updates arrive over SSE and survive reconnects. |

Stack: **Vite 8**, **React 19**, **React Router 8**, **TanStack Query 5**, **Zustand 5**, **React Flow 13**
(`@xyflow/react`), **Vitest + jsdom + Testing Library**, and **playwright-core** driving the Chrome installed
on the machine for end-to-end tests.

---

## 1. Design: how the look was decided

The brief for the interface was `SKILL.md` (frontend design guidance). It asks for a two-pass process. First
write a compact plan, then review it against the generic defaults it lists, then build, then critique
screenshots and fix. Here is that process as it actually happened.

### 1.1 Subject first

- **What:** an engine that runs graphs of HTTP, transform and log tasks.
- **For whom:** developers wiring up integrations, and on-call engineers finding out why a run failed.
- **Primary job:** draw a workflow, watch a run move through it, and see where and why it stopped.

The skill says distinctive choices come from the subject's own world. A run moving through a dependency graph
*is* a train moving through a track layout, and railway **signal boxes** solved "show the state of a
network at a glance" with the **mimic panel**: a painted board with the track drawn on it, and lamps that light as
trains occupy sections. The concept follows from that mapping:

| Signal box | FlowForge |
|---|---|
| Track section | Task |
| Track between sections | Dependency edge |
| Lamp: white / amber / green / red | queued / running / succeeded / failed |
| Flashing amber | Waiting to retry |
| Route set and lit | Path the run has already taken |
| Train describer (the scrolling list of train numbers) | Event log, numbered by `seq` |

### 1.2 The plan (tokens)

```css
/* src/styles/tokens.css */
--panel: #c8d0c4;        /* painted mimic panel: the main surface */
--panel-raised: #dde3d9; /* inspector, inputs */
--slate: #26343a;        /* frame rail, track, primary text */
--slate-soft: #43514f;   /* secondary text, 5.2:1 on --panel */
--enamel: #1f4e8c;       /* actions: railway enamel-sign blue */
--lamp-green: #22a35a;  --lamp-amber: #f0a202;  --lamp-red: #d3263a;
--lamp-white: #f7f9f4;  --lamp-unlit: #9ba79a;
```

- **Type:** a single family, **Archivo** (variable), using its **width axis**: condensed (`font-stretch: 75%`)
  for headings and track-section names like signage, normal width for the interface. **JetBrains Mono** only
  where the content *is* code (JSONata, URLs, JSON output). The scale follows Bringhurst's classic progression
  (12, 14, 16, 18, 21, 24, 36, 48).
- **Layout:** a dark slate rail (the cabinet), with the panel filling the rest, left-aligned. The workflow list is a
  **table**, not a grid of cards.
- **Where the boldness goes:** only the lamps. Everything else is flat and quiet.
- **Motion:** one choreographed sequence on the sign-in page (the hero diagram's lamps light in run order,
  once). Every other animation answers a user action, except the retry flash, which *is* information.

### 1.3 Reviewing the plan against the defaults

The skill names patterns that appear in generated designs regardless of subject. Checking the plan against
them changed three things:

1. **My first instinct for a developer tool was dark mode with one neon accent.** That's default #2 on the
   skill's list, so I replaced it with a light painted panel taken from the subject.
2. **Railway signage tempted ALL-CAPS labels**, another listed default, so I changed them to condensed sentence case.
   The headings still read as signage.
3. **Monospace for small data labels** is listed too. Mono is now reserved for code. Sequence numbers and times
   use Archivo with `font-variant-numeric: tabular-nums`, so the digits still line up.

Numbering appears only in the event log, because the content really is a sequence (`seq` is the cursor
from REALTIME.md). Corner radii vary by role: lamps are round, track sections 2px, buttons 6px.

![Sign-in: the hero diagram after its one-time lighting sequence](screenshots/01-sign-in.png)

### 1.4 The lamp, the one loud element (`styles/lamp.css`)

```css
.lamp {
  --lens: var(--lamp-unlit);
  --glow: transparent;
  border-radius: 50%;
  background: radial-gradient(circle at 35% 30%, color-mix(in srgb, var(--lens) 55%, white) 0 18%, var(--lens) 60%);
  box-shadow: 0 0 0 2px var(--lamp-ring), 0 0 10px 2px var(--glow);
}
.lamp--retrying { --lens: var(--lamp-amber); animation: lamp-flash 1s steps(1, end) infinite; }
@media (prefers-reduced-motion: reduce) {
  .lamp--retrying { animation: none; box-shadow: 0 0 0 2px var(--lamp-ring), 0 0 0 4px var(--panel), 0 0 0 5.5px var(--lamp-amber); }
}
```

- Each state is a different `--lens` value, so one class per state and no repeated rules.
- `steps(1, end)` makes the flash a hard on/off like a real signal, not a soft pulse.
- Under reduced motion, "retrying" gets a **dashed-looking outer ring** instead of the flash, so it stays
  distinguishable from "running" without moving.
- **Colour is never the only signal.** The `Lamp` component has `role="img"` and an `aria-label` ("Waiting to
  retry"), and every place a lamp appears also shows the state in words.

### 1.5 The critique pass: what the screenshots caught

The skill says to *look* at the result. The e2e test (§11) saves screenshots, and reviewing them found
problems that no unit test could see:

| Seen in screenshot | Cause | Fix |
|---|---|---|
| The run page's diagram and log filled a third of the screen | `grid-template-rows: auto auto 1fr`: when the optional hint row wasn't rendered, the body became the 2nd child and got an `auto` row | flex column, with the body `flex: 1` (§10.2) |
| Diagrams touched the pane edges | **React Flow 13 changed `padding`**: a bare number now means **pixels** (`Math.floor(0.3)` = 0). It used to be a fraction | `padding: '8%'` (§9.3) |
| After "Load their version", half the graph sat behind the inspector | `fitView` on `<ReactFlow>` only runs on first render | refit on every whole-graph load (`loadCount`) |
| `{{ tasks.fetchOrder.output }}` broke across two lines | inline code wrapping | one chip per template, `white-space: nowrap` |
| "…not upstream of it. Add it to dependsOn." | the API's wording, not the editor's | editor-specific wording from structured issue data (§8.4) |
| "Waiting to retry attempt 1 of 3" ran together | two facts on one line | detail on its own line |
| Empty state said "steps", everything else says "tasks" | inconsistent vocabulary | "tasks" everywhere |

---

## 2. Architecture: three kinds of state

The most important frontend idea in this phase is that **"state" means three different things, and each
needs a different tool.**

| Kind | Example | Owner | Tool |
|---|---|---|---|
| **Server state**: a *cached copy* of data that lives on the server | workflows, runs, the event log | the server; we hold a copy that can go stale | **TanStack Query** |
| **Client state**: data that exists *only* in this browser tab | the unsaved editor draft, the selected node | this tab | **Zustand** (editor) or `useState` (local UI) |
| **Session**: who is signed in | access token, user | this tab's memory | a **vanilla Zustand store** outside React |

A common beginner mistake is putting server data in a global store (Redux or Zustand) and hand-writing
`loading`, `error`, refetch, caching and invalidation for every endpoint. TanStack Query is that code,
written once and debugged by thousands of apps. The opposite mistake is putting the editor draft in the
query cache: a background refetch would then **overwrite the user's unsaved work**.

```
apps/web/src/
  api/            client.ts (fetch + refresh), endpoints.ts (one fn per route), session.ts, types.ts
  lib/            sse.ts (SSE client), format.ts, use-debounced.ts
  features/
    auth/         AuthPage, HeroDiagram, RequireAuth, use-session
    workflows/    WorkflowsPage (the register)
    editor/       graph.ts (pure model), editor-store.ts (Zustand), EditorCanvas, Inspector, WorkflowPage
    diagram/      TrackSection node + Track edge (shared by editor and run view)
    runs/         run-state.ts (pure reducer), use-run-stream.ts, RunPage, EventLog, TaskDetail, RunsTab
  styles/         tokens, base, lamp, and one file per feature
test/             unit tests (jsdom)
e2e/smoke.ts      real-browser test
```

The layering rule: **pure logic in plain `.ts` files** (`graph.ts`, `run-state.ts`, `sse.ts`, `client.ts`), with
**React components as thin shells** around it. That's why 39 fast unit tests can cover the hard parts without
rendering anything.

---

## 3. Vite and the dev proxy

```ts
// vite.config.ts
server: {
  port: 5173,
  proxy: { '/api': { target: 'http://localhost:4000', changeOrigin: false } },
},
```

**What Vite does:**
- In development it serves your source files as **native ES modules**. The browser itself follows `import`
  statements, and Vite transforms each file (TS/JSX to JS) on request.
- Starting is near-instant because nothing is bundled up front.
- Editing a file pushes just that module over a WebSocket (**HMR**), and React Fast Refresh swaps the
  component while keeping its state.
- `vite build` produces an optimised bundle with Rolldown.

**Why the proxy matters more than it looks.** The browser only ever talks to `localhost:5173`, and Vite
forwards `/api/*` to the API. To the browser, **the page and the API are the same origin**, so:

- there are **no CORS preflights**
- the refresh cookie (`SameSite=Strict; Path=/api/auth`, see AUTH.md) **just works**, because it's a same-site
  request to `/api/auth/refresh`
- it matches production, where one reverse proxy serves both, so dev and prod behave the same

The e2e test proves the cookie survives the proxy: "reload keeps the user signed in".

**Shared code:** `@flowforge/shared` is imported straight from its TypeScript source (`exports: "./src/index.ts"`).
Vite compiles it like app code, so the editor and the API run the **same** Zod schema. A rule added on the
server is automatically enforced in the editor.

`main.tsx` uses **top-level `await`** to restore the session before rendering (§4.2). That needs an ES2022
target, which Vite's default build already meets.

---

## 4. Auth in the browser

### 4.1 Where the token lives (`api/session.ts`)

```ts
export const sessionStore = createStore<SessionState>(() => ({ status: 'unknown', accessToken: null, user: null }));
```

- **Memory only.** Not `localStorage`: any XSS can read `localStorage`, and the access token is a bearer
  credential. The refresh token is in an **httpOnly** cookie that page JavaScript can't read at all (AUTH.md).
- **A vanilla store, outside React.** The API client is plain TypeScript and needs the token; components need
  it too. `createStore` from `zustand/vanilla` serves both. Components use
  `useStore(sessionStore, selector)` (`features/auth/use-session.ts`).

### 4.2 Surviving a reload

```ts
// main.tsx
await restoreSession();   // POST /api/auth/refresh with the cookie → new access token, or signed-out
createRoot(document.getElementById('root')!).render(...);
```

A reload wipes memory, so the access token is gone. Before rendering any route, we try to exchange the
refresh cookie for a new access token. Without this, every reload would briefly redirect to sign-in.

### 4.3 Single-flight refresh (`api/client.ts`)

Access tokens live 15 minutes. When one expires, **every** request in flight gets a 401 at the same time.
After a laptop wakes up, TanStack Query refetches every visible query at once. Naive code refreshes once
**per failed request**:

```
GET /workflows  → 401 → POST /refresh (token R1) → ok, cookie = R2
GET /runs/a     → 401 → POST /refresh (token R1) → R1 was already rotated → REUSE DETECTED
                                                → server revokes the whole token family → user signed out
```

Refresh-token rotation with reuse detection (Phase 1) turns a harmless burst into a forced sign-out. So the
refresh is **single-flight**: the first caller creates the promise, and everyone else awaits the same one.

```ts
let inFlightRefresh: Promise<string> | null = null;

function refresh(): Promise<string> {
  inFlightRefresh ??= lock(async () => {
    const res = await fetchImpl('/api/auth/refresh', { method: 'POST', credentials: 'same-origin' });
    if (!res.ok) { clearSession(); throw await toApiError(res); }
    const body = (await res.json()) as { accessToken: string; user: User };
    setSession(body.accessToken, body.user);
    return body.accessToken;
  }).finally(() => { inFlightRefresh = null; });
  return inFlightRefresh;
}
```

`??=` is the whole trick: assign only if currently null. Test: *five requests failing with 401 at once
cause ONE refresh, and all succeed*. Changing `??=` to `=` fails it (sabotage W1).

### 4.4 The stale-token case

```ts
const tokenUsed = useAuth ? sessionStore.getState().accessToken : null;
let res = await send(path, opts, tokenUsed);
if (res.status === 401 && useAuth) {
  // If another request already refreshed while ours was in flight, just retry with the new token.
  const current = sessionStore.getState().accessToken;
  const token = current && current !== tokenUsed ? current : await refresh();
  res = await send(path, opts, token); // retry ONCE; a second 401 is a real answer
}
```

A slow request that left with the old token comes back 401 *after* the single-flight refresh has finished.
Without the `current !== tokenUsed` check it would start a **second** refresh, which is wasteful and, with
rotation, risky. "Retry once" matters too: if the retried request is still 401, it's a real rejection, not an
expired token, and looping would hammer the server.

### 4.5 Across tabs: the Web Locks API

Single-flight works *within* a tab, but all tabs share **one** cookie. Two tabs refreshing at the same moment
recreate the reuse problem across tabs. So the refresh runs inside a lock shared by every tab of the origin:

```ts
const webLock: CrossTabLock = (fn) =>
  typeof navigator !== 'undefined' && navigator.locks ? navigator.locks.request('flowforge-refresh', fn) : fn();
```

Tab B waits until tab A's refresh response has arrived, and the browser has by then stored the **new** cookie.
B's refresh then sends the new token: valid, rotated again, no reuse. Each tab keeps its own access token in
memory, which is fine. Only the refresh step has to be serialized.

### 4.6 Signing out

```ts
await signOut();          // server revokes the refresh token and clears the cookie
queryClient.clear();      // the next person at this computer must not see this user's cached data
```

The e2e test checks that, after signing out, protected pages redirect to sign-in, because the revoked cookie
can't restore a session.

---

## 5. TanStack Query: server state

### 5.1 The model

Every piece of server data has a **key**. Components ask for a key and get a cached value plus its status:

```ts
const query = useQuery({ queryKey: ['workflow', workflowId], queryFn: () => getWorkflow(workflowId) });
```

Under the hood:

- **De-duplication.** Three components asking for `['workflow', id]` at once cause one request.
- **Stale-while-revalidate.** The cached copy shows immediately; if it's older than `staleTime` (10 s here),
  a background refetch updates it. Window focus and reconnect also trigger refetches of stale data.
- **Garbage collection.** Unused entries are dropped after 5 minutes.

```ts
// query-client.ts
retry: (failures, error) => !(error instanceof ApiError && error.status < 500) && failures < 2,
```

Retrying a 404 can't succeed, and a 401 has already been refreshed by the client, so only 5xx and network
errors are retried. This is the same "retryable vs permanent" classification as the worker (RELIABILITY.md §3),
on the client side.

### 5.2 Writing to the cache: `setQueryData` vs `invalidateQueries`

| | When | Example |
|---|---|---|
| `setQueryData(key, value)` | the response already **is** the new state | after save: `PUT /definition` returns the workflow |
| `invalidateQueries(key)` | something changed, but we don't have the new data | after starting a run: the runs list is stale |

The run view uses `setQueryData` for every live event (§6), so the whole live UI is just "the cache changed".

### 5.3 Keyset pagination: `useInfiniteQuery`

```ts
const query = useInfiniteQuery({
  queryKey: ['workflows', { search: term }],
  queryFn: ({ pageParam }) => listWorkflows({ search: term, cursor: pageParam }),
  initialPageParam: null as string | null,
  getNextPageParam: (last) => last.nextCursor,
});
```

The server's opaque cursor (WORKFLOWS.md) becomes `pageParam`. The search term is **part of the key**, so each
search has its own cache entry, and going back to an earlier search is instant. The input is debounced
(`useDebounced`, 250 ms), so typing "orders" makes one request instead of six.

### 5.4 Polling vs streaming: picking per screen

| Screen | Changes | Choice |
|---|---|---|
| Run view | many events per second, one run | **SSE stream** |
| Runs tab | a few status flips, many runs | **poll every 3 s, only while any run is active** |
| Workflow list | rarely | default stale-while-revalidate |

```ts
refetchInterval: (q) => (q.state.data?.some((r) => ACTIVE.has(r.status)) ? 3000 : false),
```

Streaming isn't automatically better. A stream per row of a list would hold many connections for little
benefit, and the polling stops by itself once nothing can change.

### 5.5 The latest run per workflow (a server change)

The list shows each workflow's latest run as a lamp. Doing that with one request per row is the **N+1 query
problem**: 25 rows would mean 26 queries. The list endpoint now fetches all of them in **one** query:

```ts
// apps/server/src/modules/workflows/workflows.service.ts
this.db
  .selectDistinctOn([workflowRuns.workflowId], { workflowId: …, id: …, status: …, createdAt: … })
  .from(workflowRuns)
  .where(inArray(workflowRuns.workflowId, page.map((w) => w.id)))
  .orderBy(workflowRuns.workflowId, desc(workflowRuns.createdAt));
```

`DISTINCT ON (workflow_id)` keeps the **first** row per workflow in `ORDER BY` order, which is the newest run.
The existing index `(workflow_id, created_at DESC)` makes each lookup an index probe. Covered by a new server
test: *the workflow list shows each workflow's latest run*.

---

## 6. Live runs in the browser

### 6.1 Why not `EventSource`

REALTIME.md §9 already decided this: `EventSource` can't send `Authorization`. Three more reasons appeared while
building the client:

1. It can't **refresh an expired token** before reconnecting.
2. It **reconnects forever**, even after the server deliberately ended a finished run's stream (REALTIME.md §8.7).
3. Its reconnect delay is fixed (`retry:`), with **no backoff and no jitter**.

So `lib/sse.ts` reimplements the parts we need in about 150 lines.

### 6.2 The parser: chunks are not messages

TCP delivers bytes, and `fetch` hands you **arbitrary chunks**. One chunk can end in the middle of a line
(`"data: {\"se"`) or contain three messages and half of a fourth. The parser buffers until it sees a line end,
and dispatches a message on a blank line:

```ts
feed(text: string): SseMessage[] {
  this.buffer += text;
  // A trailing '\r' might be the first half of a '\r\n' split across chunks: don't treat it as a
  // terminator until we see what follows.
  const endsWithCR = this.buffer.endsWith('\r');
  const lines = (endsWithCR ? this.buffer.slice(0, -1) : this.buffer).split(/\r\n|\n|\r/);
  this.buffer = (lines.pop() ?? '') + (endsWithCR ? '\r' : '');
  ...
```

The test splits a two-message stream at **every possible byte position** and checks that the result is always
the same two messages. That's a cheap form of property testing that catches a whole class of
chunk-boundary bugs. (My first version mishandled a chunk ending in `\r`. I spotted it on re-reading, before
any test ran, and the `\r\n`-split test now pins it down.)

### 6.3 Reconnecting: cursor, backoff, jitter

```ts
failures++;
const base = Math.min(retryMs * 2 ** (failures - 1), maxDelay);    // 2 s, 4 s, 8 s … capped at 30 s
await sleep(base / 2 + random() * (base / 2), controller.signal);  // jitter: 50–100 %
```

- **Cursor:** `Last-Event-ID: <last seq received>` on every reconnect, so the server replays exactly what was
  missed (REALTIME.md §8.1).
- **Exponential backoff:** if the API is down, clients don't hammer it every 2 s forever.
- **Jitter:** when an API instance dies with 5 000 open streams, 5 000 browsers reconnect. Without jitter
  they'd all arrive in the same millisecond (a thundering herd). This is the same maths as retry backoff in the
  worker (RELIABILITY.md §3).
- **401:** refresh once, then reconnect with the new token. A second 401 means signed out, so stop.
- **404:** the run doesn't exist or isn't yours, and retrying won't change that, so stop.
- **Final event:** stop for good (`isFinal`). This is the behaviour `EventSource` lacks.

Every one of these rules has a test (`test/sse.test.ts`), using a scripted fake `fetch` and an injected `sleep`
that records delays instead of waiting. The tests run in milliseconds.

### 6.4 Streaming into the cache (`features/runs/use-run-stream.ts`)

```ts
onEvent: (event) => {
  queryClient.setQueryData<RunEvent[]>(runEventsKey(runId), (old = []) => (old.at(-1) && old.at(-1)!.seq >= event.seq ? old : [...old, event]));
  queryClient.setQueryData<RunDetail>(runKey(runId), (old) => (old ? applyRunEvent(old, event) : old));
  if (event.type === 'task.succeeded' || event.type === 'task.failed' || TERMINAL_RUN_EVENTS.has(event.type)) scheduleRefetch();
},
```

**Components don't know a stream exists.** The diagram reads `['run', id]` and the log reads
`['run-events', id]`, exactly as they would for fetched data. The stream is just another writer to the cache.
The same components would work unchanged if the data came from polling instead.

Events carry **state, not data** (REALTIME.md §3.2), so a task's output isn't in its event. When a task
finishes, the snapshot is refetched, but **throttled to once a second**, so a 30-task fan-out finishing at
once costs a few requests, not 30.

### 6.5 The reducer: snapshot + stream, made safe (`features/runs/run-state.ts`)

```ts
export function applyRunEvent(detail: RunDetail, event: RunEvent): RunDetail {
  if (event.seq <= detail.run.eventSeq) return detail;
  const run = { ...detail.run, eventSeq: event.seq };
  ...
  return { ...detail, run, tasks };
}
```

The stream replays from `seq` 0 (the log panel needs the whole history), while the snapshot from
`GET /runs/:id` may already reflect events up to, say, 37. Three properties make that overlap harmless:

1. **Seq guard.** Events at or below `eventSeq` are already in the snapshot, so they're ignored and the same
   object is returned (no re-render).
2. **Idempotent.** Every event *sets* a status ("b is succeeded") and never increments anything, so applying one
   twice equals applying it once. Test: *every event delivered twice gives the same result as once*.
3. **Pure.** It returns new objects and never mutates. React and TanStack Query detect changes by **reference**.
   Mutating in place would leave the screen stale. Test: *never mutates its input*.

The tests also cover the subtle case from §11.3 (sabotage W2): an **old** event must not drag a task backwards.

### 6.6 After resume: reopening the stream

The server closes the stream at the run's terminal event. Resuming creates new events, so the page bumps an
`epoch` counter that is a dependency of the stream's effect. The effect closes and reopens, starting
`after` the last `seq` in the cache, so there are no duplicates and no replay from scratch.

The e2e test shows the full lifecycle: running → a lamp flashing for a retry → failed (shipping is down) → fix
the dependency → **Resume** → only "Book shipping" runs again, and **the payment endpoint is not called a
second time**.

![Failed run: one red lamp, the rest green; the error and its attempt on the right](screenshots/08-run-failed.png)
![After resume: every route lit, outputs available](screenshots/09-run-succeeded.png)

---

## 7. The editor's model: a graph over a definition

### 7.1 Two shapes of the same thing (`features/editor/graph.ts`)

The server stores a **definition**: tasks with `dependsOn` arrays. React Flow needs **nodes and edges**.
Pure functions convert between them:

```ts
definitionToGraph(definition) → { nodes, edges }     // edge: dependency (source) → dependent (target)
graphToDefinition(nodes, edges) → definition          // dependsOn = sources of a node's incoming edges
```

- **Node ids start as the task key and then never change.** Renaming a task's key doesn't rewire its edges,
  because edges point at node ids, and `graphToDefinition` translates ids to the *current* keys. Test: *renaming
  a key keeps the wiring*.
- **Positions without a saved value** are laid out left to right by DAG depth (`analyzeDag(...).layers` from the
  shared package): column = layer, row = index within the layer. That's the track-diagram look.

### 7.2 A TypeScript lesson: `Omit` on a union

```ts
// WRONG: collapses the union
export type TaskDraft = Omit<TaskInput, 'dependsOn' | 'position'>;
```

`TaskInput` is `HttpTask | TransformTask | LogTask`. `Omit<A | B | C, K>` computes `keyof (A | B | C)`, which is
only the keys **all** members share, and builds **one** object type. The link between `type: 'http'` and
`config.url` disappears, and `if (task.type === 'http') task.config.url` stopped compiling: the typecheck
reported 16 errors. The fix is a **distributive** conditional type:

```ts
type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;
```

A conditional type over a naked type parameter is applied to each union member separately, so the union
survives. This comes up in interviews and real code bases alike.

### 7.3 Validation is the server's schema

```ts
export function validateGraph(nodes: TaskNode[], edges: DependencyEdge[]): Validation {
  const parsed = WorkflowDefinitionSchema.safeParse(graphToDefinition(nodes, edges));
  ...
  for (const issue of parsed.error.issues) {
    const [root, index, ...rest] = issue.path;          // ['tasks', 3, 'config', 'url']
    const node = root === 'tasks' && typeof index === 'number' ? nodes[index] : undefined;
```

The editor doesn't reimplement a single rule. It runs the API's Zod schema, including the DAG checks and
"a template may only read upstream outputs", and maps each issue's `path` index back to a node, so the canvas
can mark the exact task (dashed red border, plus a message under it). The Save button is disabled while invalid.
The server still validates on save, since the client can't be trusted, but users find problems **while
drawing**, not after clicking Save.

### 7.4 Same facts, the editor's words

The schema's messages are written for API clients: "references "fetchOrder", which is not upstream of it. Add
"fetchOrder" to dependsOn." In the editor nobody types `dependsOn`; they draw connections. So the shared
schema now attaches **structured params** to each reference issue (an additive change, with API messages
unchanged):

```ts
// packages/shared/src/workflow.ts
ctx.addIssue({ code: 'custom', message, path: ['tasks', index, 'config'], params: { code, ref } satisfies TaskReferenceIssue });
```

And the editor words the same facts its own way, using task **names**:

```ts
case 'NOT_UPSTREAM':
  return `Uses data from ${name(params.ref)}, which doesn't run before this task. Connect ${name(params.ref)} to this task.`;
```

![Editor: a task reading data from a task it isn't connected to](screenshots/04-editor-invalid.png)

The general rule: **send codes and data, not just sentences**, so each client can present an error in its own context.

### 7.5 Loops can't be drawn

```ts
// While dragging a connection, React Flow asks isValidConnection on every hover:
const isValidConnection: IsValidConnection = (c) => !wouldCreateCycle(useEditor.getState().edges, c.source, c.target);
```

```ts
export function wouldCreateCycle(edges, source, target): boolean {
  if (source === target) return true;
  // adding source → target closes a loop iff source is already reachable FROM target
  ...DFS from target along existing edges, looking for source...
}
```

The terminal simply refuses to accept the connection. Prevention beats an error message. The store's
`connect` checks again, because UI checks can be bypassed, and the server checks a third time. The e2e test
drags a loop and confirms no edge appears.

---

## 8. The editor's state: Zustand

### 8.1 Why a store, and why Zustand (`features/editor/editor-store.ts`)

The draft is client state that changes **60 times a second** while dragging and is read by the canvas, the
inspector, the header (unsaved?) and the save logic.

- `useState` in a parent component would re-render the **entire page** on every drag frame and push props
  through every layer.
- **Zustand** gives one store, with actions next to the state they change. Components subscribe to **slices**
  (`useEditor(s => s.edges)`) and re-render only when their slice changes. It needs no provider and no
  boilerplate, and it's about 1 KB.

```ts
onNodesChange: (changes) => set((s) => ({ nodes: changes.applyTo(s.nodes) })),
```

**React Flow 13:** `onNodesChange` now receives a `NodeChangeset` object with `applyTo(nodes)`, replacing v12's
`applyNodeChanges(changes, nodes)` helper, which no longer exists. I found this by reading the package's type
definitions, not from memory, because training data is mostly v11/v12.

### 8.2 "Unsaved changes" is derived, not tracked

```ts
export const useIsDirty = () => useEditor((s) => snapshotOf(s.nodes, s.edges) !== s.savedSnapshot);
```

The obvious design is `dirty = true` on every edit and `false` on save. It goes wrong when a user changes a
name and changes it back: the editor still says "Unsaved changes". Comparing the current definition with the
last saved one is always right. Test: *clean after loading, dirty after an edit, and clean again when the edit
is undone by hand*.

### 8.3 A selector bug the browser caught: "Maximum update depth exceeded"

```ts
// BROKEN
const selected = useEditor((s) => s.nodes.filter((n) => n.selected));
```

Zustand subscribes through React's `useSyncExternalStore`. React calls the selector and compares the result with
the previous one **by reference**. `filter` returns a **new array every call**, so React sees "changed",
re-renders, calls the selector, gets another new array, and so on until React aborts with
*Maximum update depth exceeded*. The unit tests didn't render `Inspector`, so the first browser run found it.

```ts
// FIXED: useShallow compares the array's ELEMENTS, not the array
const selected = useEditor(useShallow((s) => s.nodes.filter((n) => n.selected).map((n) => n.id)));
```

**Rule:** a selector that builds a new array or object needs `useShallow`, or must return primitives.

### 8.4 Validation that doesn't run 60 times a second (`use-editor-derived.ts`)

```ts
const ids = useEditor(useShallow((s) => s.nodes.map((n) => n.id)));
const datas = useEditor(useShallow((s) => s.nodes.map((n) => n.data)));
const edges = useEditor((s) => s.edges);
return useMemo(() => validateGraph(...), [ids, datas, edges]);
```

Dragging replaces each moved node object (new `position`), but its `data` object is untouched. Selecting only
ids and data, with shallow comparison, keeps these arrays **identical during a drag**, so `useMemo` skips the Zod
parse and DAG analysis. Validation runs on edits, not animation frames. The same tool fixes §8.3 and enables
this optimisation.

### 8.5 Server data → draft: never overwrite unsaved work

```ts
useEffect(() => {
  const wf = query.data;
  if (!wf) return;
  const s = useEditor.getState();
  if (s.workflowId !== wf.id || (!isDirtyNow() && wf.revision > s.revision)) s.load(wf);
}, [query.data]);
```

TanStack Query refetches on window focus. If every refetch were loaded into the editor, switching to another
window and back would **wipe unsaved edits**. The draft is replaced only for a different workflow, or for a
newer server revision **when there's nothing unsaved**.

---

## 9. Saving: optimistic concurrency in the UI

### 9.1 `If-Match` and the conflict screen

```ts
const save = useMutation({
  mutationFn: async ({ overwrite = false } = {}) => {
    const s = useEditor.getState();
    const sent = snapshotOf(s.nodes, s.edges);
    const revision = overwrite ? (await getWorkflow(workflowId)).revision : s.revision;
    const wf = await saveDefinition(workflowId, revision, graphToDefinition(s.nodes, s.edges));
    return { wf, sent };
  },
  onSuccess: ({ wf, sent }) => { useEditor.getState().markSaved(wf, sent); remember(wf); },
});
const conflict = save.error instanceof ApiError && save.error.status === 412;
```

The draft remembers the `revision` it was based on, and sends it as `If-Match: "3"` (WORKFLOWS.md §5). If
someone saved in the meantime, the server answers **412**, and instead of silently overwriting their work, the
UI asks:

![Conflict: load their version, or replace it with yours](screenshots/05-editor-conflict.png)

- **Load their version:** refetch (`staleTime: 0`) and load it into the editor.
- **Replace with mine:** fetch the *current* revision, then save against it. This is a deliberate overwrite
  after the user has seen the conflict.

The e2e test creates a real conflict by saving through the API behind the editor's back.

### 9.2 Marking saved: what was *sent*, not what is on screen

```ts
markSaved(workflow, snapshot) { set({ revision: workflow.revision, version: workflow.currentVersion, savedSnapshot: snapshot }); },
```

If the user keeps typing while the save request is in flight, those keystrokes weren't saved. Taking the
snapshot when the response arrives would mark them clean, and they could be lost on navigation. The snapshot
is taken **when the request is sent**.

Renames bump the server revision too (one ETag per workflow), so a rename calls `setRevision`. Otherwise the
next save would be a self-inflicted 412.

### 9.3 Leaving with unsaved changes

```ts
const blocker = useBlocker(({ currentLocation, nextLocation }) => isDirtyNow() && currentLocation.pathname !== nextLocation.pathname && !nextLocation.pathname.startsWith('/runs/'));
```

- **In-app navigation:** React Router's `useBlocker` shows "Leave without saving?". It reads `isDirtyNow()` (the
  store, *at click time*), not a value captured at render time. After "Save and run" saves and navigates in the
  same tick, a captured value would still say "dirty" and block the run you just started.
- **Tab close or reload:** `beforeunload` with `preventDefault()` triggers the browser's own prompt.

---

## 10. React Flow and layout specifics

### 10.1 Status via context, not node data

```tsx
<NodeStatusContext value={statusMap}>
  <ReactFlow nodes={nodes} … />
</NodeStatusContext>
```

The run view's nodes depend only on the **immutable** definition (memoised once). Lamps and attempt counts
change constantly, so they come from a context map keyed by node id. If status were put into node `data`, every
event would create new node objects, and React Flow would treat every node as changed and re-measure all of them.
`TrackSection` reads its own entry: `useContext(NodeStatusContext).get(id)`. (React 19 lets
`<Context value>` act as the provider directly.)

### 10.2 The track edge

```tsx
export function Track(props: EdgeProps<TrackEdge>) {
  const [path] = getSmoothStepPath({ ...props, borderRadius: 10 });
  return (
    <>
      <BaseEdge id={props.id} path={path} className="track" interactionWidth={16} />
      {props.data?.lit && <path d={path} className="track__light" />}
    </>
  );
}
```

A heavy slate path (5px), plus a thin white path drawn on top along the same `d` when the upstream task has
succeeded: the lit route. Edges also get an `ariaLabel` like "Announce waits for Fetch order". React Flow's
default label used the node UUIDs, which the first e2e run revealed.

### 10.3 Two layout bugs only screenshots could find

**Grid rows and optional children.** The page used `grid-template-rows: auto auto 1fr` for header, notice and body.
The notice is conditional. When it wasn't rendered, the body became the **second** child and landed in an `auto`
row, so the run page collapsed to a third of the screen. A flex column, with the body `flex: 1`, doesn't depend
on how many siblings exist.

**`fitView` padding in React Flow 13.**

```js
// node_modules/@xyflow/system/dist/index.js
function parsePadding(padding, viewport) {
  if (typeof padding === "number") return Math.floor(padding);   // ← pixels now
```

`padding: 0.3` (a fraction in older versions) became `Math.floor(0.3)` = **0 pixels**, and diagrams touched the
pane edges. The type is `number | \`${number}px\` | \`${number}%\``, so the compiler can't tell the difference.
The fix is `padding: '8%'`. **Explicit units protect you from semantic changes the type system can't see.**

---

## 11. Testing

### 11.1 Unit tests: 39, all in under a second (`apps/web/test/`)

| File | Proves |
|---|---|
| `api-client.test.ts` (7) | single-flight refresh; stale-token retry without refreshing; a failed refresh ends the session; retry only once; no refresh for login; refresh runs inside the cross-tab lock |
| `sse.test.ts` (12) | messages split at every byte; `\r\n` split across chunks; multi-line data; reconnect from the last id; drop duplicates; stop at the final event; backoff, cap and jitter; 401 → refresh; 404 → stop; `close()` |
| `run-state.test.ts` (6) | replay = final state; idempotency; old events never regress state; purity; retry display; fail, skip, resume |
| `graph.test.ts` (14) | round trip; layout; cycle detection; validation mapped to nodes, in the editor's words; derived dirty; refuses cycles and duplicates; unique keys; delete removes edges; rename keeps wiring |

The tests inject what they don't control: `fetch`, `sleep`, `random`, the lock. The SSE backoff tests check exact
delays (`[1000, 2000, 3000, 3000]`) without waiting a single real second.

### 11.2 End-to-end: a real browser against the real stack (`apps/web/e2e/smoke.ts`)

`playwright-core` drives the **Chrome already installed** (`channel: 'chrome'`), so there's no 150 MB browser
download. A small fake "outside world" runs on port 4555: an order API, a slow inventory service, a payment
provider that returns 503 on the first call, and a shipping service that's down until the test fixes it. It makes
**20 checks**, including:

- validation errors next to fields; reload keeps the session (cookie through the proxy)
- invalid reference flagged live; Save disabled; connect fixes it; loop refused
- save → version 1; external save → **412 conflict UI** → load theirs → 6-task graph
- run → live stream → **flashing retry lamp** after the 503 → failed (shipping down) → 5 of 6 green
- fix shipping → **Resume** → succeeded; **card not charged again**; output shown
- sign out → protected pages redirect
- **no unexpected console errors**

### 11.3 Sabotage: proving the tests can fail

| # | Sabotage | Result |
|---|---|---|
| W1 | `inFlightRefresh ??=` → `=` (not single-flight) | ❌ "five requests … ONE refresh" fails |
| W2 | remove the reducer's `seq ≤ eventSeq` guard | first: only "never mutates" failed. **The test written for this rule passed.** See below. |
| W3 | remove `wouldCreateCycle` from `connect` | ❌ "refuses connections that would create a cycle" fails |
| W4 | SSE client stops advancing its cursor | ❌ reconnect and dedup tests fail |

**W2's lesson.** The original test replayed the **whole** log on top of a snapshot and checked the **end** state.
A full replay converges to the correct result even without the guard, because the events are idempotent sets
applied in order. The real damage happens **in the middle**: an old `task.started` makes a finished task flash
"running", and `eventSeq` moves *backwards*. The test asserted the wrong thing. Rewritten to apply each old event
alone and expect the snapshot back **unchanged** (`toBe`, same object), it fails under sabotage.

> Testing only the end state of a process can hide bugs in the steps. If a property is about every step, test
> every step.

### 11.4 Bugs found this phase, and what found them

| Bug | Found by |
|---|---|
| SSE parser dropped a line when a chunk ended in `\r` | re-reading the code, then a test |
| `Omit` on a union broke `type` narrowing | typecheck |
| `filter` selector → infinite re-render | **e2e** (browser console) |
| Edge accessible names were UUIDs | **e2e** (Playwright's element description) |
| Run page collapsed to a third of the screen | **screenshot review** |
| React Flow 13 `padding` semantics (0 px) | **screenshot review**, confirmed in library source |
| `fitView` not re-run on a graph reload | **screenshot review** |
| "Retry" reducer test asserted the end state only | **sabotage** |

Each kind of check found bugs the others missed. That's the argument for having all of them.

---

## 12. The quality floor (done without fanfare)

- **Keyboard:** native `<button>`, `<a>`, `<select>`, `<dialog>` everywhere. A visible `:focus-visible` ring (2px
  enamel, offset). React Flow nodes are focusable.
- **Screen readers:** lamps have names; the event log is `aria-live="polite"`; edges are named "X waits for Y";
  form errors are linked with `aria-describedby` and announced with `role="alert"`.
- **Reduced motion:** all animations are cut to about 0 ms. The hero diagram shows its final state, and the retry
  lamp uses a ring instead of flashing.
- **Native `<dialog>`:** focus trapping, Escape to close and the backdrop come from the browser, so there's no focus
  trap library to get wrong.
- **Responsive:** the rail becomes a top bar under 720px, panels stack under 900px, and the register hides
  secondary columns.

![The run view at 390px wide](screenshots/12-mobile-run.png)

---

## 13. Remaining limitations

1. **No undo/redo in the editor.** The store design (immutable snapshots) makes it straightforward: keep a stack of
   `{nodes, edges}`.
2. **No version history UI.** The API has `GET /versions` and restore, but the editor doesn't show them yet.
3. **No archive/duplicate buttons.** The API supports both; they're one menu away.
4. **The run view loads the whole event log.** That's fine for hundreds of events. For huge runs, page the log
   (the API already supports `?after=`).
5. **No component tests for pages.** Logic is unit-tested and the pages are covered end to end; React Testing Library
   page tests would sit between the two.
6. **e2e isn't in `npm test`.** It needs the running stack. In CI it would run against `docker compose` services.

---

## 14. Try it yourself

```bash
npm run infra:up
cd apps/server && npm run db:migrate
npm run dev:api          # terminal 1
npm run dev:worker       # terminal 2
cd ../web && npm run dev # terminal 3 → http://localhost:5173

# with all three running:
cd apps/web && npx tsx e2e/smoke.ts            # 20 checks, screenshots in ./e2e-screenshots
npm test                                       # 39 unit tests (from apps/web)
```

Things to try by hand:

- Open the same workflow in two tabs, save in one, then save in the other. You'll get the conflict screen.
- Start a run, then stop the API (`Ctrl-C` in terminal 1). The run page says "Reconnecting". Start the API again:
  the page catches up on everything it missed, with no reload.
- In DevTools → Network, watch the `stream` request: one long response, events arriving as you watch.
- Turn on "Emulate CSS prefers-reduced-motion" in DevTools Rendering and reload the sign-in page.

---

## 15. Debugging exercises

1. **"I get logged out when I open three tabs at once after lunch."** Which two mechanisms in `client.ts` prevent
   this, and which one is specifically for the multi-tab case? What does the server log show when it fails?
2. **The flicker.** A user reports that, when opening a running run, finished tasks briefly turn amber, then
   green again. Which line of `run-state.ts` would you suspect, and how would you write a test that reproduces it?
3. **Edits vanish.** "I typed in the inspector, switched to Slack, came back, and my change was gone." What
   TanStack Query behaviour is involved, and which condition in `WorkflowPage` prevents it?
4. **Typing in Headers is janky.** Each keystroke in a 100-task workflow takes 40 ms. Use React DevTools'
   profiler: which component re-renders that shouldn't, and which Zustand selector would you narrow?
5. **Reconnect storm.** After a deploy, the API's CPU spikes for 2 seconds. Logs show 5 000 `/stream` requests in
   the same 50 ms. What is missing from the client, and what does the fix look like?
6. **Infinite loop.** A teammate adds `const tasks = useEditor(s => s.nodes.map(n => n.data.task))` and the page
   freezes. Explain why, with the word "reference", and give two fixes.

---

## 16. Self-check

1. Name the three kinds of state in this app, and the tool that owns each. What goes wrong if server data lives
   in Zustand, or the draft lives in the query cache?
2. Why does the dev setup proxy `/api` through Vite instead of enabling CORS?
3. Walk through single-flight refresh with five concurrent 401s. Where exactly does `??=` matter?
4. Why does refresh need a **cross-tab** lock when each tab has its own access token?
5. What three properties make `applyRunEvent` safe to run on overlapping replay and live events?
6. Why don't run events carry task outputs, and how does the UI get them?
7. How does the editor reuse the server's validation, and how are errors placed on the right node?
8. Why is "unsaved changes" derived instead of tracked?
9. Why does `markSaved` take the snapshot from *before* the request?
10. What does `useShallow` do, and which two problems in this phase did it solve?
11. Why did React Flow's `padding: 0.3` stop working, and why couldn't TypeScript catch it?

---

## 17. Interview questions

1. **"How do you handle access token expiry in a SPA?"** Short-lived access token in memory, rotating refresh
   token in an httpOnly cookie, silent refresh on 401 with single-flight, retry once, stale-token detection, and
   cross-tab coordination (Web Locks or BroadcastChannel) when refresh tokens are single-use.
2. **"Server state vs client state: what's the difference, and why does it matter?"** Server state is a cache
   of someone else's data: it can be stale and needs fetching, deduping, invalidation and refetch, which is the
   job of TanStack Query or SWR. Client state is owned by the tab (Zustand, useState). Mixing them leads to
   hand-written caches, or refetches overwriting user input.
3. **"How would you show live progress of a long job in the browser?"** Snapshot + stream: fetch the snapshot
   with its sequence number, stream from that number, apply events with an idempotent, pure, seq-guarded reducer
   into the cache, reconnect with backoff, jitter and the last id, and refetch large data on demand.
4. **"Why might a React component re-render infinitely with a store selector?"** `useSyncExternalStore`
   compares snapshots by reference. A selector returning a new array or object every call never stabilises. Use
   shallow equality, memoised selectors, or return primitives.
5. **"How do you prevent lost updates when two people edit the same document?"** Optimistic concurrency with
   ETags, `If-Match` on save, 412 on mismatch, and a UI that shows the conflict and lets the user choose. Mention
   what last-write-wins would lose, and when you'd need real-time collaboration (CRDTs or OT) instead.
6. **"How do you test a frontend that depends on time, network and randomness?"** Push pure logic out of
   components, inject `fetch`, `sleep`, `random` and locks, assert exact values, then add a thin layer of real-browser
   tests for integration, and sabotage the code to prove the tests can fail.
