# Phase 8: Hardening

> Read after `TRIGGERS_AND_CREDENTIALS.md`. Code paths are under `apps/server/src/` unless another path is given.
> Every number in this document was measured on this project, on one laptop (Apple Silicon, Docker Desktop),
> and the commands to reproduce it are given. Where a hypothesis turned out wrong, it says so.

![Sign-in after five wrong passwords: the account is paused, and the page says for how long](screenshots/p8-sign-in-rate-limited.png)

---

## 0. What this phase builds

Phases 1–7 asked *"does it work?"*. This phase asks *"what can a hostile or merely unlucky user do to us?"*.
FlowForge is unusual: its main feature is **running things users wrote, on our machines**. An HTTP task makes
*our* server send a request to a URL the user chose. A transform runs an expression the user wrote. That is a
remote-code-execution product by design, and it has to be fenced.

| Threat | What it would do | Defence | Section |
|---|---|---|---|
| HTTP task to `169.254.169.254` | Steal the cloud credentials of our worker machines | **SSRF policy**, checked at connect time and on every redirect | §1 |
| A transform that never ends | Freeze a worker; the retry freezes the next one: the whole fleet stalls | **Expression sandbox**: killable worker threads | §2 |
| Password guessing, sign-up farms, webhook floods | Account takeover, junk accounts, queue flooding | **Token-bucket rate limits** in Redis | §3 |
| Unbounded tables | ~11 million event rows a year per busy user; slow queries, huge backups | **Retention**: batched deletes | §4 |
| A dependency blip | The orchestrator restarts every API instance at once | **Liveness vs readiness** | §5 |
| An 800 kB bundle | The sign-in page downloads the whole editor | **Route-level code splitting** | §6 |
| "It's fast" (says who?) | Decisions made on guesses | **A load test**, and an honest bottleneck hunt | §7 |

New code:

```
apps/server/src/lib/net/network-policy.ts        which addresses are internal; DNS lookup hook
apps/server/src/lib/net/safe-http.ts             fetch with the policy on every connection and redirect hop
apps/server/src/lib/sandbox/expression-sandbox.ts JSONata in a pool of killable worker threads
apps/server/src/lib/rate-limit.ts                Redis token bucket (Lua), RateLimit headers, 429
apps/server/src/lib/rate-rules.ts                one rule per threat
apps/server/src/modules/execution/executor-services.ts   builds the HTTP client + sandbox per process
apps/server/src/modules/maintenance/retention.ts batched deletes under an advisory lock
apps/server/drizzle/0006_retention_indexes.sql
apps/server/load/load-test.ts                    the load test
apps/web/src/router.tsx                          React.lazy routes
```

---

## 1. SSRF: server-side request forgery

### 1.1 The threat

Inside every cloud VM there is a **metadata service** at `http://169.254.169.254/`. It answers only requests
from the machine itself, and among other things it hands out the machine's **temporary cloud credentials**:

```
GET http://169.254.169.254/latest/meta-data/iam/security-credentials/worker-role
→ { "AccessKeyId": "ASIA…", "SecretAccessKey": "…", "Token": "…" }
```

Without protection, this FlowForge workflow is a credential-theft tool:

```json
{ "key": "steal", "type": "http", "config": { "method": "GET",
  "url": "http://169.254.169.254/latest/meta-data/iam/security-credentials/worker-role" } }
```

The response becomes the task output, shown in the run view. The attacker now holds our workers' cloud
permissions. This is the textbook SSRF, and it is how the 2019 Capital One breach worked. The same trick reaches
anything only our network can see: `http://10.0.3.7:6379/` (internal Redis), admin panels, our own API on
`localhost:4000`.

### 1.2 Why "check the URL" is not enough

The obvious fix is to parse the URL and refuse internal hosts. Each of these gets past it:

| Bypass | Example | Why a URL check misses it |
|---|---|---|
| Other spellings of an IP | `http://2130706433/`, `http://0x7f000001/`, `http://127.1/` | All are 127.0.0.1. (The WHATWG URL parser normalises these, which helps, but only if you check the *parsed* host.) |
| A name that points inside | `http://internal.attacker.com/` → `A 10.0.0.7` | The URL has no IP in it at all |
| **DNS rebinding** | resolves to `1.2.3.4` when *you* check, to `127.0.0.1` when *fetch* connects (TTL 0) | Time-of-check vs time-of-use: two lookups, two answers |
| **Redirects** | a public server answers `302 Location: http://169.254.169.254/` | You checked the first URL; fetch followed the second on its own |
| IPv6 forms | `[::ffff:127.0.0.1]`, `[::ffff:a9fe:a9fe]`, `[64:ff9b::a9fe:a9fe]` | IPv4 hidden inside IPv6 (mapped, NAT64) |
| Mixed answers | `A 93.184.216.34` **and** `A 10.0.0.7` | Check the first, the client connects to whichever works |

The robust rule is: **check the address you actually connect to, at the moment you connect, on every hop.**

### 1.3 The policy (`lib/net/network-policy.ts`)

A list of ranges no workflow should reach, from the IANA special-purpose registries, held in Node's `BlockList`
(a CIDR matcher built into `node:net`):

```ts
const BLOCKED_V4: [string, number][] = [
  ['0.0.0.0', 8],      // "this network"; 0.0.0.0 reaches localhost on Linux
  ['10.0.0.0', 8],     // private (RFC 1918)
  ['100.64.0.0', 10],  // carrier-grade NAT, also used inside some clouds
  ['127.0.0.0', 8],    // loopback: ALL of 127/8, not just 127.0.0.1
  ['169.254.0.0', 16], // link-local: cloud metadata lives at 169.254.169.254
  ['172.16.0.0', 12],  // private
  ['192.168.0.0', 16], // private
  ['224.0.0.0', 4],    // multicast
  // … documentation, benchmarking and reserved ranges
];
const BLOCKED_V6: [string, number][] = [
  ['::1', 128], ['fc00::', 7], ['fe80::', 10],   // loopback, unique-local, link-local
  ['64:ff9b::', 96], ['2002::', 16],             // NAT64 and 6to4: both embed IPv4 addresses
  // IPv4-mapped (::ffff:127.0.0.1) needs no entry: BlockList checks it against the IPv4 rules.
];
```

That last comment is a measured fact, not an assumption: `blockList.check('::ffff:127.0.0.1', 'ipv6')`
returns `true` when only `127.0.0.0/8` was added. The test file pins it (`blocks ::ffff:a9fe:a9fe`).

Exceptions come from `HTTP_TASK_ALLOWED_CIDRS`. Production leaves it empty. Local development and the tests set
`127.0.0.0/8,::1/128` so tasks can call fake APIs on this machine. A typo such as `localhost` fails at startup
rather than silently allowing nothing (or everything).

### 1.4 Check 1: at connect time, inside DNS

undici (the library behind Node's `fetch`) lets us replace the DNS lookup its connections use. Our lookup resolves
**all** addresses and refuses the name if **any** of them is blocked:

```ts
readonly lookup = (hostname, options, callback) => {
  this.resolve(hostname, { ...options, all: true }, (err, addresses) => {
    if (err) return callback(err, []);
    const bad = addresses.find((a) => this.isBlocked(a.address));
    if (bad) return callback(new BlockedAddressError(hostname, bad.address), []);
    if (options.all) return callback(null, addresses);
    callback(null, addresses[0]!.address, addresses[0]!.family);
  });
};
```

```ts
// lib/net/safe-http.ts
const agent = new Agent({ connect: { lookup: policy.lookup } });
```

Because the address we check is the address the socket connects to, **DNS rebinding has no gap**: there is
one lookup, not two. And because we refuse on *any* bad answer, the mixed record set fails too (the client's
"Happy Eyeballs" fallback would otherwise try the private address after the public one fails).

### 1.5 Check 2: IP literals (a gap we measured)

Before relying on the hook, we tested it: a request to `http://127.0.0.1:port/` **connected without ever calling
our lookup**. Node only asks DNS for *names*; an IP literal goes straight to `connect()`. So literals get their
own check, before each request:

```ts
assertUrlAllowed(url: URL): void {
  const host = url.hostname.replace(/^\[|\]$/g, '');      // [::1] → ::1
  if (isIP(host) && this.isBlocked(host)) throw new BlockedAddressError(host, host);
}
```

`url.hostname` is the *parsed* host, so `2130706433`, `0x7f000001` and `127.1` have already become `127.0.0.1`.
Five of those spellings are in the test table, and they all fail **before any connection is made**: the test
asserts the target server received zero requests.

### 1.6 Redirects, by hand

`fetch` follows redirects internally, where we can't see the next hop. A hop to an IP literal would skip the lookup
hook (§1.5), so `redirect: 'follow'` would walk straight into the metadata service. We use `redirect: 'manual'` and
implement the loop ourselves, checking every `Location` like the original URL:

```ts
for (let hop = 0; ; hop++) {
  policy.assertUrlAllowed(current);
  const response = await fetch(current, { …, redirect: 'manual', dispatcher: agent });
  const location = response.headers.get('location');
  if (!followRedirects || !REDIRECTS.has(response.status) || !location) return response;
  if (hop >= maxRedirects) throw new TooManyRedirectsError(…);
  const next = new URL(location, current);
  // 303 always becomes GET; 301/302 turn POST into GET; 307/308 keep method and body.
  // Across origins, drop authorization and cookie headers (same rule as the fetch spec).
  current = next;
}
```

Taking over redirects means taking over their **semantics** too. Browsers turn a POST into a GET after a 303, and
fetch drops `Authorization` when a redirect changes origin. Forgetting either would be a new bug introduced by the
security fix, so both have tests.

When a **credential** is attached the client doesn't follow redirects at all (Phase 7, §3.5). A custom header such
as `X-API-Key` isn't on fetch's "drop across origins" list, so a redirect could hand the secret to another host.

### 1.7 In the executor: fail once, clearly

```ts
// modules/execution/executors/http.ts
} catch (err) {
  if (ctx.signal.aborted) throw ctx.signal.reason;
  if (err instanceof BlockedAddressError) throw new TaskError(err.message, { host: err.host, address: err.address }, false);
  if (err instanceof TooManyRedirectsError) throw new TaskError(err.message, {}, false);
```

The `false` means **not retryable**. A blocked address will be blocked on the next attempt too, and retrying would
just multiply the probe. The message tells the user what to do:

> `169.254.169.254 resolves to 169.254.169.254, a private or internal network address. Tasks can only call public addresses: use the service's public URL.`

The HTTP client and its connection pool are built **once per worker process** (`executor-services.ts`) and handed
to executors through `ctx.http`. Every keep-alive socket in that pool was opened through the policy, so reusing one
is safe.

### 1.8 What this doesn't cover

Application-level SSRF filtering is one layer. Production adds more, because a single missed case is enough:
- **Network egress rules**: run workers in a subnet whose firewall forbids private ranges, or send all task traffic
  through an egress proxy (e.g. Smokescreen) that enforces the same policy outside our code.
- **IMDSv2** on AWS: the metadata service requires a PUT with a hop-limited token first, which most SSRF can't send.
- **Least privilege**: the worker's cloud role should be able to do almost nothing, so stolen credentials are worth little.

---

## 2. The expression sandbox

### 2.1 A poison pill, measured

JSONata is safe from **code injection**: no `require`, no filesystem, no network. It is not safe from **denial of
service**. We ran this on the main thread, with a 10 ms interval timer counting ticks:

```
($loop := function($n){ $loop($n) }; $loop(1))
```

It never returned, and the timer **ticked 0 times**. JSONata's evaluator is async, but a tail-recursive function
keeps resolving already-settled promises. That is microtask after microtask, and the event loop never gets back to
timers. On a worker this means:

1. The task timeout is a timer, so it never fires.
2. The heartbeat is a timer, so it stops.
3. The reconciler sees a dead worker and **retries the task on another worker**, which freezes too.
4. Repeat until every worker is stuck on the same saved expression.

One user's typo becomes a fleet-wide outage: a **poison pill**. Nothing running on the same thread can interrupt
synchronous (or microtask-bound) code, whether a timer, an `AbortSignal` or a `try`.

### 2.2 Why worker threads (and not `vm` or a timer)

| Option | Interrupts a loop? | Caps memory? | Verdict |
|---|---|---|---|
| `setTimeout` + `AbortSignal` | No: they need the event loop that the loop is starving | No | Useless here |
| `vm.runInContext(…, { timeout })` | Only synchronous code by default; JSONata's promise chains run after it returns | No | Node docs: "not a security mechanism" |
| Child process per expression | Yes (`kill`) | Yes | ~30–50 ms to start; too slow per task |
| **Worker thread pool** ✅ | Yes: `worker.terminate()` stops the isolate mid-loop | Yes: `resourceLimits` | Own V8 isolate and event loop, pooled so startup is paid once |

### 2.3 The pool (`lib/sandbox/expression-sandbox.ts`)

```ts
const worker = new Worker(WORKER_SOURCE, {
  eval: true,                                                   // plain CommonJS string: same under node, tsx, vitest
  workerData: { jsonataPath: createRequire(import.meta.url).resolve('jsonata') },
  resourceLimits: { maxOldGenerationSizeMb: 64, maxYoungGenerationSizeMb: 16 },
});
worker.unref();                                                 // an idle pool must not keep the process alive
```

Each `evaluate(expression, data, signal)` takes a free thread (or queues), posts the job and waits for one of four
outcomes, whichever comes first:

| Outcome | Result | Thread |
|---|---|---|
| `message` (ok / invalid / failed) | value, or a syntax or evaluation error | kept |
| timer fires (`TRANSFORM_TIMEOUT_MS`, 2 s) | `reason: 'timeout'` | **terminated and replaced** |
| `error` with `ERR_WORKER_OUT_OF_MEMORY` | `reason: 'memory'` | terminated and replaced |
| `signal` aborts (cancel, task timeout) | `reason: 'aborted'` | terminated and replaced |

A thread is only replaced when it had to be killed, so the pool always keeps its size. Results are JSON
round-tripped, because JSONata sequences carry extra properties and can contain functions that can't cross threads.

Measured costs: the runaway expression is killed at its deadline while the main thread **keeps ticking** (93 ticks
in one second, against 0 before), and the pool is usable again 14 ms later. 200 ordinary evaluations took **7 ms**.

### 2.4 The memory floor: a crash the test found

The first test run with a 32 MB thread heap crashed **the whole test process**:

```
Worker exited unexpectedly with signal SIGABRT …
 2: node::OOMErrorHandler(char const*, v8::OOMDetails const&)
```

We measured the same expression at several heap sizes:

| `maxOldGenerationSizeMb` | Result |
|---|---|
| 16, 24, 32 | **whole process aborts** (V8 fatal OOM) |
| 48, 64, 128 | thread ends with `ERR_WORKER_OUT_OF_MEMORY`, process fine |

Below some threshold, V8 runs out of memory inside the thread *before* it can report a heap-limit error cleanly,
and a fatal OOM takes the process with it. A "sandbox" configured too small would turn a user's expression into a
worker crash, which is worse than no sandbox. So the constructor **refuses** limits under 64 MB, and so does the env
schema (`TRANSFORM_MAX_MEMORY_MB` has `min(64)`). There's a test for the refusal.

Lesson: `resourceLimits` is a guarantee only where you've measured it, on your Node version.

### 2.5 In the executor

```ts
switch (err.reason) {
  case 'aborted': throw ctx.signal.reason ?? err;     // report cancellation/timeout like every other executor
  case 'invalid': throw new TaskError(`Invalid JSONata expression: ${err.message}`, { position });
  case 'failed':  throw new TaskError(`Transform failed: ${err.message}`, { position });
  default:        throw new TaskError(err.message, { reason }, false); // timeout / memory: never retry
}
```

The integration test runs the endless expression **next to** three ordinary tasks on the same worker. The transform
fails once ("did not finish within 400 ms…") and the other three succeed meanwhile.

---

## 3. Rate limiting

### 3.1 One rule per threat (`lib/rate-rules.ts`)

A rate limit is only as good as its **key**: it should be the thing the attacker can't cheaply change.

| Rule | Threat | Key | Limit |
|---|---|---|---|
| `login-ip` | credential stuffing: one IP, *many accounts* | client IP | burst 20, then 20/min |
| `login-account` | brute force: a botnet, *one account* | email, **failed attempts only** | 5, then 1 per 3 min |
| `register` | fake-account farms | client IP | 20/hour |
| `refresh` | a stuck client hammering `/refresh` | client IP | burst 30, 1/s |
| `start-run` | a runaway script | user id | burst 30, 1/s |
| `webhook` | a flood, or a leaked secret | trigger id | burst 50, 10/s |

### 3.2 Choosing an algorithm

| Algorithm | Behaviour | Memory per key | Flaw |
|---|---|---|---|
| Fixed window ("10 per minute", resets at :00) | simple counter + TTL | 1 number | 20 requests in 2 seconds across a boundary |
| Sliding log | a timestamp per request | O(limit) | exact, but memory grows with the limit |
| Sliding window counter | weighted mix of two windows | 2 numbers | approximate |
| **Token bucket** ✅ | refills at a steady rate, holds up to *capacity* | 2 numbers | none for our needs: allows bursts, enforces the average |

A token bucket matches how people actually behave: a burst (open five tabs), then quiet.

### 3.3 Atomic, in Redis, on Redis's clock

The bucket lives in Redis so all API instances share one count. The whole *read → refill → take → write* is **one
Lua script**, and Redis runs scripts atomically:

```lua
local t = redis.call('TIME')                                  -- Redis's clock, not each API server's
local now = tonumber(t[1]) * 1000 + math.floor(tonumber(t[2]) / 1000)
local state = redis.call('HMGET', KEYS[1], 'tokens', 'ts')
local tokens = tonumber(state[1]) or capacity
local ts = tonumber(state[2]) or now
tokens = math.min(capacity, tokens + math.max(0, now - ts) * per_ms)
local need = math.max(cost, 1)
if tokens >= need then allowed = 1; tokens = tokens - cost
else retry_ms = math.ceil((need - tokens) / per_ms) end
redis.call('HSET', KEYS[1], 'tokens', tostring(tokens), 'ts', now)
redis.call('PEXPIRE', KEYS[1], math.ceil(capacity / per_ms) + 1000)   -- a full bucket needs no storage
```

Two things to notice:
- **Atomicity.** With `GET`, then compute in Node, then `SET`, two API instances could both read "1 token left"
  and both take it. The test fires **100 concurrent requests at a bucket of 10, and exactly 10 pass**.
- **Redis `TIME`.** If each API server used its own clock, a server running 2 seconds fast would refill everyone's
  buckets early. One clock, one truth.

`defineCommand` sends the script once and then calls it by SHA (`EVALSHA`), so each check is one round trip.

### 3.4 Counting only failures, without a lockout attack

Charging every sign-in to the per-account bucket opens a cheap attack: type the victim's email five times and
**they** are locked out. So the account rule counts only *failed* attempts. That needs "check now, charge later",
which is what `cost = 0` does: it asks *is there a token?* without taking one.

```ts
router.post('/login', rateLimit(limiter, RATE_RULES.loginIp, byIp, …), validateBody(LoginSchema), async (req, res) => {
  applyDecision(res, await limiter.consume(RATE_RULES.loginAccount, input.email, 0), …, { headers: false });
  try {
    sendSession(res, await auth.login(input, …));
  } catch (err) {
    if (err instanceof AppError && err.status === 401) await limiter.consume(RATE_RULES.loginAccount, input.email, 1);
    throw err;
  }
});
```

Tests: five wrong passwords from **five different IPs** lock the account, even against the right password. Eight
*successful* sign-ins in a row are fine. Other accounts are unaffected.

An attacker *can* still pause a victim's account by guessing wrong five times. That's inherent to per-account
limits, which is why the pause is short (a token back every 3 minutes) and the message says when to retry.
Real products add a "suspicious sign-in" email and step-up checks (CAPTCHA) instead of longer locks.

### 3.5 Telling the client

```
HTTP/1.1 429 Too Many Requests
RateLimit-Limit: 5
RateLimit-Remaining: 0
Retry-After: 180
{"error":{"code":"RATE_LIMITED","message":"Too many failed sign-in attempts for this account. Try again in 3 minutes.","details":{"retryAfterSeconds":180}}}
```

The `RateLimit-*` headers (IETF draft) appear on allowed responses too, so well-behaved clients can slow down
*before* they hit the wall. A test caught that the cost-0 account check was overwriting the IP rule's headers
(clients saw `Limit: 5` on every sign-in); peeks now set headers only when they're the one saying no.

The screenshot at the top first read "Try again in **180 seconds**". People don't count in hundreds of seconds, so
waits now read "3 minutes" (`humanWait`, rounded **up** so retrying on time works).

### 3.6 Fail open, quickly

What should happen to sign-in when Redis is down? Two choices:
- **Fail closed**: refuse everything. Safe, but nobody can sign in during an outage.
- **Fail open** ✅: allow and log. Available, but unprotected for the outage's duration.

We chose availability (a bank might not). There's a subtlety, though. Our Redis client is created with
`maxRetriesPerRequest: null`, which BullMQ requires: commands **wait forever** for the connection to come back.
"Fail open" with no timeout therefore means **every sign-in hangs**. So the limiter races its command against
250 ms:

```ts
const [allowed, remaining, retryAfterMs] = await Promise.race([call, timeout(250)]);
// catch → log 'Rate limiter unavailable; allowing request' → allow
```

The test points a limiter at a dead port and asserts it **allows within 500 ms**.

### 3.7 Whose IP is it?

Behind a load balancer, every request comes from the balancer's IP, so per-IP limits would lump all users together.
The real client is in `X-Forwarded-For`, but anyone can **send** that header. `app.set('trust proxy', N)` tells
Express to trust exactly the last N hops, which are the proxies *we* run. `TRUST_PROXY_HOPS` defaults to 0 (no
proxy). Setting it higher than the real number of proxies lets clients choose their own IP and walk around every
per-IP limit.

### 3.8 Where each check runs

The webhook limiter runs **before** `express.raw` reads the body and before the HMAC check:

```ts
router.post('/:triggerId', perTrigger, express.raw({ limit: '256kb' }), …)
```

Rejecting a flood must be cheaper than serving it. The test sends 60 unsigned requests: **50 get 401** (signature
check), **10 get 429** without any signature work.

### 3.9 A limit that blocked ourselves

Registration started at **5 per hour per IP**. The end-to-end test, run a few times in an hour from one machine,
**couldn't sign up**. That is exactly what an office or campus behind one NAT address would experience. Now it's
20 per hour. A real farm needs many IPs anyway, and that's where email verification and CAPTCHAs take over.

---

## 4. Retention

### 4.1 Why

Each task writes about three events (`queued`, `started`, `succeeded`). A user with 1,000 runs a day of a 10-task
workflow adds **30,000 `run_events` rows a day, about 11 million a year**, kept for a UI nobody opens after a
week. Tables that only grow make every index, vacuum and backup slower.

`RUN_RETENTION_DAYS` (default 30) bounds it. Deleting a `workflow_runs` row cascades to `task_runs`,
`task_attempts` and `run_events` (their foreign keys are `ON DELETE CASCADE`). The test checks that no orphans remain.

### 4.2 In batches (`modules/maintenance/retention.ts`)

One `DELETE … WHERE finished_at < cutoff` would delete millions of rows in **one transaction**. It holds its locks
the whole time, blocks vacuum from cleaning up behind it, and writes a burst of WAL that replicas must replay
(replication lag). Instead:

```sql
DELETE FROM workflow_runs
 WHERE id IN (SELECT id FROM workflow_runs
               WHERE status IN ('succeeded', 'failed', 'cancelled')
                 AND finished_at < $cutoff
               ORDER BY finished_at
               LIMIT 500)
```

Each batch is its own short transaction, with a 50 ms pause before the next, and a sweep stops after 100 batches.
A partial index (`workflow_runs_finished_idx … WHERE finished_at IS NOT NULL`) makes "oldest finished runs"
an index scan.

At much larger scale you'd **partition** `run_events` by month and `DROP` old partitions, which is instant with no
row-by-row deletes. It changes the primary key and every query plan, so it's a later step.

### 4.3 The advisory lock: a pool bug caught in review

Every worker runs the sweep, so one at a time should do it. The first draft used session locks:

```ts
await db.execute(sql`SELECT pg_try_advisory_lock(${KEY})`);
try { … } finally { await db.execute(sql`SELECT pg_advisory_unlock(${KEY})`); }
```

That looks right and is subtly broken. `db.execute` borrows **any** connection from the pool. A session lock
belongs to the connection that took it, so the unlock can run on a *different* connection. There it does nothing
(it returns `false`, with only a warning), and the lock stays held **forever** by an idle pooled connection.
Every later sweep, on every worker, would then skip.

The fix is a **transaction-scoped** lock per batch, which `COMMIT` always releases:

```ts
const deleted = await this.db.transaction(async (tx) => {
  const [lock] = (await tx.execute(sql`SELECT pg_try_advisory_xact_lock(${KEY}) AS ok`)).rows;
  if (!lock?.ok) return -1;                            // another worker is sweeping: step aside
  return (await tx.execute(sql`DELETE …`)).rowCount ?? 0;
});
```

(The reconciler, Phase 4, already used the transaction-scoped form for this reason.)

### 4.4 What must *not* be deleted

- **Unfinished runs**, however old. A run paused for resume has `finished_at = NULL` (resume clears it), so it
  never matches. Tested with a run created a year ago and still running.
- **Revoked but unexpired refresh tokens.** Phase 1's reuse detection works by finding a *revoked* token when a
  thief presents it, then revoking the whole family. Delete the revoked token early, and "theft detected" becomes
  a quiet "unknown token". Only **expired** tokens go. The sabotage that also deletes revoked tokens is caught (§8.2).

---

## 5. Liveness and readiness

```ts
app.get('/health', (_req, res) => res.json({ status: 'ok' }));          // liveness: is the PROCESS alive?

app.get('/ready', async (_req, res) => {                                  // readiness: should I get TRAFFIC?
  const [pg, rd] = await Promise.allSettled([timeout(db.execute(sql`select 1`)), timeout(redis.ping())]);
  res.status(both ok ? 200 : 503).json({ status, checks: { postgres, redis } });
});
```

The original `/health` (Phase 3) pinged Postgres. That's wrong for a **liveness** probe. Kubernetes *restarts* containers that
fail liveness, so a 30-second database blip would restart **every API instance at once**. A short outage becomes a
long one, plus a thundering herd of reconnections. Liveness should fail only when restarting would help (a deadlocked
process). Readiness is where dependencies belong: failing it just takes the instance out of the load balancer until
it recovers. Each check has a 1-second timeout, so a hung dependency can't hang the probe.

---

## 6. Code splitting

```
before:  index.js   801.80 kB   (gzip 254.81 kB)        ← the sign-in page downloaded React Flow
after:   index.js   222.78 kB   (gzip  70.39 kB)        ← React, router, query, auth pages
         diagram.js 250.83 kB   (gzip  86.49 kB)        ← React Flow, loaded with the first workflow page
         WorkflowPage 28 kB, RunPage 13 kB, CredentialsPage 8 kB, …
```

```tsx
// apps/web/src/router.tsx
const page = <K extends string>(load: () => Promise<Record<K, React.ComponentType<any>>>, name: K) =>
  lazy(() => load().then((m) => ({ default: m[name] })));     // our pages are named exports

const WorkflowPage = page(() => import('./features/editor/WorkflowPage'), 'WorkflowPage');
```

```tsx
// components/AppShell.tsx: Suspense INSIDE the shell, so the rail stays put while a page's code loads
<main className="shell__main">
  <Suspense fallback={<div className="page muted">Loading…</div>}><Outlet /></Suspense>
</main>
```

Sign-in stays in the main bundle, since it's the first screen most visitors see.

**What the e2e check found.** We added a browser check that the sign-in page requests nothing from React Flow.
It failed: `@xyflow/react/dist/base.css` was imported in `main.tsx`, so the *stylesheet* still loaded everywhere.
The diagram stylesheets now live in `features/diagram/diagram.tsx` and travel in its chunk. They're in the same order
(React Flow's base, then ours), so the cascade is unchanged, as the screenshots confirm. Bundle sizes regress
quietly, which is why a test now guards it.

---

## 7. The load test

### 7.1 Method (`apps/server/load/load-test.ts`)

```
RATE_LIMITS_ENABLED=false npm run start:api      # one user starting 1,000 runs IS a runaway script
npm run start:worker  (× 1, 2 or 4)
npx tsx --env-file=../../.env load/load-test.ts 1000 25           # runs, concurrent submitters
SHAPE=chain npx tsx … load/load-test.ts 1000 25                   # same tasks in a line
```

Each run has 10 tasks. **fanout** = `start → 8 transforms in parallel → join`; **chain** = the same tasks in a line.
Runs are started through the public API. Timings are then read from Postgres timestamps (`created_at`,
`queued_at`, `started_at`, `finished_at`), so measuring adds no load to the system being measured.

### 7.2 Results

Fan-out, 1,000 runs (10,000 tasks), 25 concurrent submitters, `WORKER_CONCURRENCY=10`:

| Workers | Throughput | `POST /runs` p50 / p99 | Run created → finished p50 | Task wait p50 | Task exec p50 |
|---|---|---|---|---|---|
| 1 | 567 tasks/s | 29 / 82 ms | 16.2 s | 6.5 s | 8 ms |
| 2 | 607 tasks/s | 33 / 111 ms | 15.0 s | 5.9 s | 15 ms |
| 4 | 627 tasks/s | 49 / 148 ms | 13.9 s | 5.3 s | 28 ms |

The API side is healthy: `POST /runs` stays under 150 ms at p99 (a 300-run batch was accepted in 0.4 s). The worker side **doesn't
scale**: 4× the workers gives +10% throughput, and each task's execution time grows roughly with the worker count.
More workers just wait longer for something they share.

### 7.3 Finding the bottleneck: three hypotheses, two of them wrong

**Hypothesis 1: the run row lock.** Every task start (`claimTask`) and finish (`completeTask`) does
`SELECT … FROM workflow_runs WHERE id = $1 FOR UPDATE`. That serialises fan-in (Phase 3) and allocates event
sequence numbers in order (Phase 5). Sampling `pg_stat_activity` during the fan-out test supported it:

```
  90  Lock | tuple          select … from "workflow_runs" where id = $1 for update
  42  Lock | transactionid  select … from "workflow_runs" where id = $1 for update
   …  (8 others)
```

**132 of 140 active sessions were waiting for one run's row.** The queue is FIFO, so all 8 branches of a run arrive
together and queue on the same row. *Test:* the same tasks as a **chain**, where only one task per run is ever active,
so there's no contention at all:

| Workers | fanout | chain |
|---|---|---|
| 1 | 567 tasks/s | 668 tasks/s |
| 4 | 627 tasks/s | 706 tasks/s |

Chain is faster, but **it doesn't scale either**. The row lock is real contention, but it isn't the ceiling.

**Hypothesis 2: WAL fsync.** In chain mode the samples moved to commits:

```
  64  LWLock | WALWrite   commit
   9  IO     | WalSync    commit
```

Every task commits twice, and each commit waits for the write-ahead log to reach disk. *Test:*
`ALTER DATABASE … SET synchronous_commit = off` (commit returns before the fsync), rerun, then reset:

| | fanout 1w | fanout 4w | chain 1w | chain 4w |
|---|---|---|---|---|
| fsync on | 567 | 627 | 668 | 706 |
| **fsync off** | 647 | 669 | 726 | 735 |

At most +14%. **Refuted**: the waits were visible but not decisive. (This is why you test hypotheses instead of
fixing whatever `pg_stat_activity` shows first.)

**Hypothesis 3: round trips through a shared path.** With fsync off, the session states told a different story:

```
active               6
idle in transaction 24      ← Postgres waiting for the CLIENT's next statement, mid-transaction
idle                17
```

Postgres was mostly **waiting for us**. Then the single-worker concurrency sweep:

| `WORKER_CONCURRENCY` (1 worker, chain) | Throughput | Task exec p50 |
|---|---|---|
| 2 | 432 tasks/s | 2 ms |
| 10 | 692 tasks/s | 6 ms |
| 40 | 756 tasks/s | 24 ms |

This is **Little's law** (`throughput = concurrency ÷ latency`) with a shared server saturating. Beyond about 10 slots,
latency grows as fast as concurrency, so throughput stays flat near 750 tasks/s no matter how the slots are spread
across processes. The host showed what is shared:

```
342%  com.apple.Virtualization.VirtualMachine   (Docker's Linux VM: Postgres + Redis)
 86%  com.docker.backend                        (Docker Desktop's host↔container port forwarding)
 65–74% each  node (4 workers)                  → not CPU-bound
Redis: 27,700 ops/s ≈ 40 per task (BullMQ's job lifecycle + pub/sub);  Postgres: ~18 statements per task
```

Each task makes about 58 network round trips, **all through one forwarding process** on the Mac. A raw
`SELECT 1` probe from Node tops out at about 53,000 statements/s (40 connections) on that path. Our statements are
bigger and interleaved with Redis traffic, so a ceiling of a few tens of thousands of mixed round trips is
consistent with what we see.

**Conclusion, stated honestly:** on this laptop the ceiling is about **700 tasks/s (70 runs/s)**, and it's set by
round-trip latency through Docker Desktop's networking, not by our code's CPU or by Postgres. That is strongly
indicated but **not proven**. Proof would be the same test with the workers inside the Docker network (or on
Linux, where containers use native networking), which we haven't run. The design-level findings carry over to
production regardless:

1. **Chatty transactions.** ~18 statements per task, while holding the run lock. Folding claim → execute → complete
   into fewer statements (CTEs, `RETURNING`, a stored procedure) shortens lock hold time everywhere.
2. **The hot row.** Fan-out tasks of one run serialise on its row. That's inherent to per-run event ordering. If it
   mattered, events could take sequence numbers from a per-run `SEQUENCE`-like counter outside the row, or tasks
   could complete without the run lock when no fan-in decision is needed.
3. **FIFO makes everyone wait.** Look at run latency: p50 16.2 s, and in the full table p99 is 16.4 s. **Every run
   finished at about the same time.** The queue is breadth-first: the `start` task of all 1,000 runs goes first, then
   all their transforms, and so on. Nobody finishes early. Prioritising tasks of *older* runs (BullMQ job priority =
   run creation order) would give the same throughput with a much lower median run latency. It's not implemented;
   it's debugging exercise 5.

### 7.4 What the load test did *not* test

Long-running HTTP tasks (workers mostly waiting on the network, where higher concurrency helps a lot), SSE
fan-out with many viewers, Postgres on real disks, or multiple API instances. Each is a separate experiment
with a separate bottleneck.

---

## 8. Testing

### 8.1 New tests: 63 server, 2 e2e checks

| File | Count | Proves |
|---|---|---|
| `test/ssrf.test.ts` | 35 | 16 internal forms blocked (incl. mapped IPv6, NAT64, all of 127/8, CGNAT); public allowed; exceptions exact; bad CIDR refused; **5 literal spellings refused before connecting**; hostname → loopback refused; **mixed DNS answer refused**; **every redirect hop checked**; 303/307 semantics; Authorization kept same-origin; loops stopped; metadata task fails once, not retried |
| `test/sandbox.test.ts` | 8 | evaluates; **endless expression killed while the main thread keeps ticking**; pool recovers at full size; memory blow-up kills only the thread; small heaps refused; abort; syntax errors; **in a real run, other tasks finish meanwhile** |
| `test/rate-limit.test.ts` | 14 | **100 concurrent → exactly 10**; refill and Retry-After; cost-0 peek; **fails open within 500 ms**; botnet brute force locked per account; no self-lockout; credential stuffing per IP; headers; human wording; **webhook flood refused before signature work** |
| `test/retention.test.ts` | 6 | old finished runs deleted with all children, recent kept; unfinished never deleted; batches; expired tokens deleted, **revoked unexpired kept**; two concurrent sweepers; `/health` and `/ready` |
| `e2e/smoke.ts` | +2 | sign-in page downloads no editor code; locked account shows the wait |

Totals: **45 shared + 203 server + 39 web = 287**, plus **34 end-to-end checks**. The e2e test passes with rate limits
*on* and the SSRF policy active, twice in a row (so it doesn't trip its own limits).

### 8.2 Sabotage

| # | Sabotage | Caught by |
|---|---|---|
| H1 | remove the IP-literal check | 7 tests: all 5 spellings, the redirect hop, the metadata task |
| H2 | check only the **first** DNS answer | *refuses a name whose DNS answer MIXES public and private addresses* |
| H3 | let fetch follow redirects itself | 3 tests: redirect hops, loops, the credential case |
| H4 | no sandbox timeout | 5 tests time out, including the real-run test |
| H5 | charge **every** sign-in to the account | *botnet brute force* and *no self-lockout* |
| H6 | also delete revoked refresh tokens | *keeps revoked unexpired ones* |

### 8.3 Bugs and gaps found this phase, and what found them

| Finding | Found by |
|---|---|
| A recursive JSONata expression freezes the event loop: 0 timer ticks, so a fleet-wide poison pill | **probe** before designing the sandbox |
| undici never calls the lookup hook for IP literals | **probe** before trusting the hook |
| Thread heaps ≤ 32 MB abort the *whole process* on OOM | the sandbox test **crashed the test runner** (SIGABRT); then a size sweep |
| Session advisory lock + connection pool = unlock on the wrong connection, lock held forever | **code review** of my own draft |
| Fail-open would hang forever (client retries without limit) | reasoning from `maxRetriesPerRequest: null`; then the dead-Redis test |
| The account peek overwrote the IP rule's `RateLimit` headers | the headers test |
| 5 sign-ups/hour/IP blocked our own e2e test (and any office behind NAT) | **end-to-end test** |
| React Flow's CSS still loaded on the sign-in page | the new **end-to-end check** |
| "Try again in 180 seconds" | **screenshot review** |
| The chaos test's child worker couldn't reach its loopback fake API | the chaos test: the default-deny policy working as intended; the test passes the allow-list explicitly now |
| The run row lock serialises fan-out; FIFO delays every run to the end | **load test** + `pg_stat_activity` sampling |

---

## 9. Remaining limitations

1. **No egress firewall or proxy.** SSRF defence is in-process only (§1.8).
2. **Transform threads share the worker's CPU.** A CPU-heavy expression can still slow other tasks for up to its
   2-second limit. Per-user concurrency quotas would bound that.
3. **Per-account lockout can be triggered by others** (§3.4), briefly. No CAPTCHA or suspicious-sign-in emails.
4. **No re-encryption job** after a credential key rotation (from Phase 7).
5. **Retention is global.** Per-workspace plans (7 days free, 90 days paid) would need a per-owner cutoff.
6. **Observability is logs only.** No metrics (Prometheus), traces (OpenTelemetry) or dashboards. The load test had
   to read timestamps out of Postgres because nothing exported queue depth or task latency.
7. **The load-test bottleneck** is identified but not proven on non-Docker infrastructure, and the FIFO latency
   issue is not fixed (§7.3).

---

## 10. Debugging exercises

1. **"Our HTTP task to `https://api.partner.com` fails with *resolves to 10.4.0.12, a private or internal network
   address*."** The partner swears their API is public. What is probably true about where FlowForge runs and how
   that name resolves there (split-horizon DNS)? What's the safe fix?
2. **"Sign-in is failing for everyone with 429."** `TRUST_PROXY_HOPS` is 0 and you deployed behind a load balancer
   yesterday. Explain exactly which key every request is now counted under. Then explain what goes wrong if someone
   "fixes" it by setting `TRUST_PROXY_HOPS=10`.
3. **"Retention stopped deleting anything three weeks ago."** Logs show every sweep returning `skipped: true`. A
   teammate recently replaced `pg_try_advisory_xact_lock` with `pg_try_advisory_lock` "so the lock covers the whole
   sweep". What happened to the lock?
4. **"Workers keep dying with exit code 134 under heavy transforms."** Someone set `TRANSFORM_MAX_MEMORY_MB=32` in
   a config file the schema doesn't read (they edited the sandbox defaults directly). What's 134, and why isn't
   this "the sandbox working"?
5. **"With 1,000 runs queued, the first run took 16 seconds, as long as the last."** Explain using the queue order,
   and sketch how BullMQ priorities (lower number = sooner) keyed on run creation time would change p50 run
   latency without changing throughput.
6. **"After we moved to Kubernetes, a 20-second Postgres failover took the API down for 3 minutes."** The liveness
   probe is `GET /ready`. Walk through what happened.

---

## 11. Self-check

1. Why is validating the URL string not enough to stop SSRF? Name four bypasses.
2. What is DNS rebinding, and why does checking inside the connection's own lookup close the gap?
3. Why do IP-literal URLs need a separate check in our implementation?
4. Why must redirects be followed by hand, and which two pieces of fetch behaviour did we have to re-implement?
5. Why is a blocked address a *non-retryable* task error?
6. How can an async library like JSONata starve timers? Why does that make it a fleet-wide problem rather than one task's?
7. Why a worker-thread pool rather than `vm` with a timeout, or a child process per expression?
8. What did the heap-size sweep show, and what did we do about it?
9. Compare fixed-window, sliding-log and token-bucket limiting.
10. Why is the token bucket a Lua script, and why does it use Redis's clock?
11. Why does the per-account rule count only failures, and how does `cost = 0` make that possible?
12. Fail open or fail closed: which did we choose, why, and why does fail-open need a timeout here?
13. What does `trust proxy` decide, and what happens if it's set too high?
14. Why delete in batches? Why a transaction-scoped advisory lock instead of a session lock?
15. Which refresh tokens must retention keep, and why?
16. Liveness vs readiness: what does each check, and what goes wrong if liveness checks the database?
17. Using Little's law, explain why adding workers didn't raise throughput in the load test.

---

## 12. Interview questions

1. **"Users can configure webhooks or HTTP calls to arbitrary URLs. What could go wrong?"** SSRF: cloud metadata,
   internal services, localhost. Defences: resolve and check at connect time (rebinding), check every redirect,
   cover all IP encodings and IPv6 forms, refuse mixed answers, egress firewall/proxy as a second layer, IMDSv2,
   least-privilege roles. Also cap response size and time.
2. **"Design a rate limiter for a login endpoint across 20 API servers."** Shared store (Redis), atomic
   update (Lua/transactions), token bucket or sliding window, a server-side clock, keys per IP *and* per account,
   count failures for the account key to avoid lockout attacks, `Retry-After`, fail-open vs fail-closed with a
   timeout, correct client-IP extraction behind proxies.
3. **"How would you let users run their own code or expressions safely?"** Pick a language with no ambient
   authority (JSONata, CEL, or WASM), then isolate *resources*: separate isolates/threads/processes with time
   and memory limits, kill on overrun, don't retry deterministic failures, run with no network or secrets. Firecracker/gVisor
   for real code. Measure the limits, because they aren't always what the docs suggest.
4. **"Your service's throughput doesn't increase when you add instances. How do you investigate?"** Find the
   shared resource: database CPU and wait events (`pg_stat_activity`), lock contention, connection pools, network
   paths, queue backends. Form one hypothesis at a time and test it with a controlled change (we refuted two). Use
   Little's law to read latency against concurrency.
5. **"How do you delete 500 million old rows from a live table?"** Batches by an indexed column, short transactions,
   pauses, run off-peak, watch replication lag. Better: partition by time and drop partitions. Mind foreign keys and
   cascades, and things that must not be deleted.
6. **"What's the difference between liveness and readiness probes?"** Liveness means restart me if I'm broken
   (no dependency checks). Readiness means stop sending me traffic (check dependencies, with timeouts).
   Getting them backwards turns a dependency blip into a cascading restart.

---

## 13. The whole project, in one breath

FlowForge is a workflow automation platform: users draw a DAG of HTTP, transform and log tasks, and run it by hand,
on a cron schedule or from a signed webhook.

- **Truth and transport.** Postgres is the source of truth and Redis is only transport. Every state change commits
  first, and a lost or duplicated job is harmless: the reconciler rebuilds lost work, and a conditional `UPDATE`
  makes duplicates no-ops.
- **Execution.** Runs execute with retries and backoff, heartbeats and fencing tokens against zombie workers, failure
  isolation, and resume-from-failure that never re-charges a card.
- **Live updates.** Every change is an ordered event, streamed to the browser over SSE with replay, so a dropped
  connection loses nothing.
- **Exactly-once behaviour.** Idempotency keys, a `SKIP LOCKED` scheduler and HMAC signatures make "exactly once"
  hold under retries and races.
- **Secrets.** Credentials are AES-GCM-encrypted and bound to their row.
- **Hardening.** Every user-controlled thing a worker touches is fenced: URLs by an SSRF policy at connect time,
  expressions by killable threads, endpoints by token buckets.
- **Verification.** 287 tests and a 34-check browser test, each defence proven by sabotage. A load test located the
  real bottleneck after refuting two plausible ones.
