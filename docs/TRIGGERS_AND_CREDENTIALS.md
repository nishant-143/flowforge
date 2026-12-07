# Phase 7: Triggers, idempotency and credentials

> Read after `FRONTEND.md`. Code paths are under `apps/server/src/` unless another path is given.
> Screenshots were taken by the end-to-end test against the real stack.

![The Triggers tab: an active weekday schedule, and a webhook whose secret is being shown for the only time](screenshots/p7-triggers.png)

---

## 0. What this phase builds

Until now a person had to press **Run**. Automation means workflows start on their own: when another
system sends an event (**webhook**), or at a time (**schedule**). They also need to sign in to the APIs
they call, which means storing **secrets**. These three features share one theme: they are the parts
where an automation platform is most often attacked, or most often runs something twice.

| Feature | The hard problem | Our answer |
|---|---|---|
| Idempotency keys | "The response got lost, so I retried" → two runs, two charges | `UNIQUE(workflow_id, idempotency_key)` + `INSERT … ON CONFLICT DO NOTHING` |
| Credentials | Secrets in a database are read by backups, dumps and SQL injection | AES-256-GCM, bound to their row; write-only API; decrypted only in the worker |
| Webhooks | A public URL anyone can POST to | HMAC signature over the raw body + timestamp; replays deduplicated |
| Schedules | N workers, and each must fire a schedule exactly once | `FOR UPDATE SKIP LOCKED` + atomic "create run, advance time" + idempotency key |

New code:

```
packages/shared/src/schedule.ts            cron + time zone rules, next fire times (used by API AND editor)
packages/shared/src/credentials.ts         credential input schema (used by API AND editor)
apps/server/src/lib/secret-box.ts          AES-256-GCM seal/open, key ring, rotation
apps/server/src/lib/idempotency.ts         Idempotency-Key header, canonical request hash
apps/server/src/modules/credentials/       service (encrypt, ownership, delete lock) + routes
apps/server/src/modules/triggers/          signature.ts, triggers.service.ts, triggers.routes.ts, scheduler.ts
apps/server/drizzle/0005_triggers_credentials.sql
apps/web/src/features/credentials/         Credentials page
apps/web/src/features/triggers/            Triggers tab
apps/web/src/features/editor/CredentialField.tsx
```

---

## 1. Idempotency keys: making "start a run" safe to retry

### 1.1 The problem

```
Client                        Server
  │ POST /workflows/w/runs  →   creates run R1, commits
  │                         ✕   response lost (timeout, Wi-Fi drop, proxy reset)
  │ (did it work? no idea)
  │ POST /workflows/w/runs  →   creates run R2         ← the order ships twice
```

The client can't tell "the request never arrived" from "the response never arrived". Retrying is the
only way to make progress, and retrying a non-idempotent operation duplicates it. Every webhook sender
retries (they deliver at least once), and so do browsers, mobile apps and load balancers.

### 1.2 The protocol

The **client** generates a key for each *logical* operation and sends the same key on every retry of it.
Stripe popularised this, and the IETF is standardising the header as `Idempotency-Key`:

```http
POST /api/workflows/7f…/runs
Idempotency-Key: 5b0e8b0c-55d4-4c4f-8f1f-3d1c4b1f2a90

{ "input": { "orderId": "A1042" } }
```

| Situation | Response |
|---|---|
| New key | `202 Accepted`, new run |
| Same key, same request | `200 OK`, **the same run**, header `Idempotent-Replayed: true` |
| Same key, *different* request | `422 IDEMPOTENCY_KEY_REUSED`, with the original run's id |
| No key | Always a new run (backwards compatible) |

### 1.3 Implementation: one statement decides

```ts
// modules/execution/orchestrator.ts — insertRun()
const [run] = await tx
  .insert(workflowRuns)
  .values({ …, idempotencyKey: params.idempotencyKey ?? null, requestHash: params.requestHash ?? null })
  .onConflictDoNothing({ target: [workflowRuns.workflowId, workflowRuns.idempotencyKey] })
  .returning();

if (!run) {
  const [existing] = await tx.select().from(workflowRuns)
    .where(and(eq(workflowRuns.workflowId, params.workflowId), eq(workflowRuns.idempotencyKey, params.idempotencyKey!)));
  if (existing!.requestHash !== (params.requestHash ?? null)) throw new IdempotencyKeyReusedError(existing!.id);
  return { run: existing!, created: false, effects: NO_EFFECTS };
}
```

Backed by `CREATE UNIQUE INDEX workflow_runs_idempotency_unique ON workflow_runs (workflow_id, idempotency_key)`.

**Why not "SELECT; if missing, INSERT"?** Because that's two statements, and two concurrent requests can
both run the SELECT before either INSERTs:

```
A: SELECT … key='k'  → none            B: SELECT … key='k'  → none
A: INSERT run R1                       B: INSERT run R2          ← two runs
```

`INSERT … ON CONFLICT DO NOTHING` makes the check and the insert **one atomic operation**, arbitrated by
the unique index. If B arrives while A's transaction is still open, B's insert **waits** on the index
entry A is writing. When A commits, B's insert does nothing, and B's SELECT (a new statement, so a new
READ COMMITTED snapshot) sees R1. Test: *20 concurrent requests with one key create exactly one run*.
Replacing `ON CONFLICT` with a plain insert fails four tests (sabotage T8).

**NULL keys never collide.** In a Postgres unique index, `NULL ≠ NULL`, so requests without a key insert
freely with no partial index needed. (Postgres 15+ has `NULLS NOT DISTINCT` if you ever want the opposite.)

### 1.4 The request hash: catching client bugs

A key reused for a *different* request (`{"orderId": 1}`, then `{"orderId": 2}`) is almost always a client
bug, such as a key generated once per page load instead of once per action. Returning the first run would silently
drop the second order, so the server refuses with 422. To compare requests we store a hash:

```ts
// lib/idempotency.ts — key order must not matter: {"a":1,"b":2} and {"b":2,"a":1} are the same request
export function stableStringify(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`;
  if (value && typeof value === 'object') {
    const entries = Object.entries(value).filter(([, v]) => v !== undefined).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${stableStringify(v)}`).join(',')}}`;
  }
  return JSON.stringify(value) ?? 'null';
}
```

### 1.5 Namespaces

One unique index serves three sources, so keys are prefixed:

| Source | Stored key |
|---|---|
| API / Run button | `api:<client key>` |
| Webhook | `webhook:key:<Idempotency-Key>` or `webhook:sig:<signature>` (§4.5) |
| Schedule | `schedule:<trigger id>:<fire time ISO>` (§5) |

Without prefixes, a webhook sender that happened to use the key `abc` would collide with a person who used `abc` in the API.

### 1.6 In the browser: one key per *intended* run

```tsx
// apps/web/src/features/editor/WorkflowPage.tsx — RunDialog
// One Idempotency-Key per intended run: pressing Start twice, or retrying after a lost response, can't
// start two runs. Editing the input makes it a different run, so it gets a new key.
const [key, setKey] = useState(() => crypto.randomUUID());
…
onChange={(e) => (setText(e.target.value), setKey(crypto.randomUUID()))}
```

A key generated per click would be useless (every retry would look new), and a key fixed per page would
make the server answer 422 to a second, different run. Per intended operation is the rule.

### 1.7 What we don't do (and Stripe does)

Stripe stores the **response** with the key and replays it byte for byte, and expires keys after 24 hours.
Our "response" is the run itself, which lives as long as the run does, so we return it as it is *now*
(possibly further along). That's the right semantics for "start a run": the caller wants *the* run, not a
snapshot of the moment it was created.

---

## 2. Encryption at rest: `SecretBox`

### 2.1 What it protects against, and what it doesn't

| Threat | Protected? |
|---|---|
| A database backup or dump leaks (S3 bucket left public, laptop stolen) | ✅ only ciphertext |
| Read-only SQL injection, or an analyst with read access to production | ✅ |
| Someone with **write** access swaps ciphertexts between rows | ✅ AAD (§2.4) |
| An attacker who has the encryption key **and** the database | ❌ (that is what keys are) |
| A compromised worker process | ❌ it must decrypt to call APIs |

Encryption at rest **moves** the problem from "protect the database" to "protect a 32-byte key", which is
much easier: the key lives in an environment variable or secrets manager, never in the database or its backups.

### 2.2 AES-256-GCM in one paragraph

GCM ("Galois/Counter Mode") is two things glued together. **CTR mode** turns AES into a stream cipher:
encrypt the counter blocks `IV‖1, IV‖2, …` and XOR the result with the plaintext. **GHASH** computes a
polynomial MAC over the ciphertext and the AAD, producing a 16-byte **authentication tag**. Decryption
recomputes the tag and refuses to return anything if it differs. The result is **authenticated encryption**:
an attacker can neither read nor *modify* the value unnoticed. Plain AES-CBC without a MAC is malleable: flipping
bits in the ciphertext flips predictable bits in the plaintext, and padding-oracle attacks recover it entirely.

### 2.3 The code

```ts
// lib/secret-box.ts
seal(plaintext: string, aad: string): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', this.keys.get(this.currentId)!, iv);
  cipher.setAAD(Buffer.from(aad, 'utf8'));
  const ciphertext = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  return ['v1', this.currentId, b64(iv), b64(ciphertext), b64(cipher.getAuthTag())].join('.');
}
```

Stored as one self-describing string: `v1.<keyId>.<iv>.<ciphertext>.<tag>`.

- **`v1`**: the format version, so the scheme can change without guessing.
- **`keyId`**: the first 8 hex characters of SHA-256(key). It says *which* key sealed the value (§2.5). It's a
  fingerprint, not the key: you can't reverse a hash into a 256-bit random key.
- **IV**: 12 random bytes, **new for every encryption**. With GCM, reusing an IV under the same key is
  catastrophic: XORing the two ciphertexts cancels the keystream, leaving the XOR of the two plaintexts, and it
  leaks the GHASH key, which allows tag forgery. Random 96-bit IVs are safe up to about 2³² encryptions per key
  (the NIST limit), far beyond a credentials table. Test: *the same secret never encrypts to the same bytes*.

### 2.4 AAD: binding a secret to its row

"Additional authenticated data" isn't encrypted, but it **is** covered by the tag. We pass:

```ts
const aadFor = (id: string, ownerId: string) => `credential:${id}:${ownerId}`;
```

Without AAD, an attacker with write access to the table (but no key) could copy the ciphertext of
*your* credential into a row of a workflow they control, and the worker would happily decrypt it and send
your Stripe key to their server. With AAD, that ciphertext only opens as `credential:<your id>:<you>`, so the
swap fails authentication. That's also why credential ids are **generated by the application**
(`randomUUID()`) rather than by the database: the id must be known *before* encrypting.

Webhook secrets use `webhook:<trigger id>`.

The sabotage was instructive. Removing AAD from **decryption only** failed every test, which proves
nothing about AAD (it just breaks decryption). Removing it from **both sides** made exactly one test fail: *the
row swap*. That's the test that actually guards the property.

### 2.5 Key rotation

```bash
CREDENTIALS_ENCRYPTION_KEY=<new key>
CREDENTIALS_PREVIOUS_KEYS=<old key>,<older key>
```

`SecretBox` keeps a **key ring**: the current key seals, and every key in the ring can open (looked up by
`keyId`). `needsRotation(sealed)` reports values sealed with an old key, so a background job can re-seal them;
once none remain, the old key can be removed. If someone removes an old key too early, the error **names
the missing key id** rather than saying "decryption failed".

**Envelope encryption** (what AWS KMS, GCP KMS and Vault do) is the next step: each row gets its own random
*data key*, which is itself encrypted by a *key-encryption key* held in a KMS that never releases it. Rotation
then re-encrypts only the small data keys, and every decryption is audit-logged by the KMS. We use the
single-key version because it shows the same ideas with no cloud dependency.

### 2.6 Startup: fail fast

```ts
// config/env.ts
CREDENTIALS_ENCRYPTION_KEY: z.string().refine((k) => Buffer.from(k, 'base64').length === 32, 'must be 32 bytes, base64-encoded (openssl rand -base64 32)'),
```

Starting without a key would mean either refusing every credential at runtime or storing plaintext. Both are worse
than refusing to start. (The Phase 4 chaos test spawns a real `worker.ts`; it failed after this change until
the test passed the key along. That was the fail-fast behaviour doing its job.)

---

## 3. Credentials

![The credentials register: name, type and a hint; no secret anywhere](screenshots/p7-credentials.png)

### 3.1 A write-only API

| Endpoint | Returns the secret? |
|---|---|
| `POST /api/credentials` | no |
| `GET /api/credentials` | no |
| `PUT /api/credentials/:id` (replace) | no |
| `DELETE /api/credentials/:id` | — |

**Not even to its owner.** A stolen session (XSS, a token in a log) must not be enough to export every API key
the user ever stored. GitHub Actions secrets, Vercel environment variables and Stripe's dashboard all behave this way.
To change a secret, you **replace** it. The id stays the same, so every workflow that uses it picks up the new
secret on its next run, with no edits. Test: *replacing a secret takes effect on the next run without editing the workflow*.

The `hint` (`…4242`, `X-API-Key …abcd`, or a username) lets people tell credentials apart. Secrets shorter
than 16 characters get **no** hint: the last 4 characters of a 6-character password would be most of it.

### 3.2 Three shapes (`packages/shared/src/credentials.ts`)

| Type | Becomes |
|---|---|
| `bearer` | `Authorization: Bearer <token>` |
| `header` | `<headerName>: <value>` (e.g. `X-API-Key`) |
| `basic` | `Authorization: Basic base64(username:password)` |

The schema lives in `shared`, so the dialog validates with **the same rules and messages** as the API. Header
names are restricted to RFC 9110 token characters. That blocks `X-Key\r\nX-Evil: 1`, a **header injection**
(CRLF), and refuses `Host`, `Content-Length` and the like. A basic-auth username may not contain `:`, because
`user:pass` is split at the first colon (RFC 7617).

![Replacing a credential: the secret field is always empty](screenshots/p7-credential-replace.png)

### 3.3 Authorization: checked twice

```ts
// credentials.service.ts — called inside the save-definition (and create-workflow) transaction
const found = await tx.select({ id: credentials.id }).from(credentials)
  .where(and(eq(credentials.ownerId, ownerId), inArray(credentials.id, ids)))
  .for('share');
```

A task stores only a credential **id**. Without the `ownerId` condition, anyone who learned a credential's UUID
(from a shared screenshot, a log, a support ticket) could save a workflow that sends *your* credential to
*their* server. That's an **IDOR** (insecure direct object reference), number one on the OWASP API Top 10.

The first version checked only in `saveDefinition`, and **creating** a workflow with a definition took a different
path. The IDOR test caught it on its first run. The check is now in both places, and the worker checks again
when it decrypts (`resolve(run.ownerId, id)`), in case an old version references a credential that has since
changed hands or been deleted.

### 3.4 A race, closed with lock modes

"Delete a credential" and "save a workflow that uses it" at the same moment:

```
T1 delete: is it in use? no             T2 save: does it exist? yes
T1: DELETE, COMMIT                      T2: INSERT version referencing it, COMMIT   ← dangling reference
```

Both checks passed because each looked before the other wrote. Row locks fix this:

- **delete** takes `SELECT … FOR UPDATE` on the credential row, *then* checks usage;
- **save** takes `SELECT … FOR SHARE` on every credential it references.

`FOR SHARE` and `FOR UPDATE` conflict, so whichever comes second **waits** for the first to commit, and then sees
its result. If the save went first, the delete's usage query (run after the lock) sees the new version and answers
`409 CREDENTIAL_IN_USE` with the workflow names. If the delete went first, the save's `FOR SHARE` returns no row, and the save
fails with "Credential not found". This is the same "lock, then check" pattern as the run row lock in Phase 3, using
a weaker lock on the side that only needs the row to *keep existing*.

### 3.5 In the worker: apply, don't leak

```ts
// executors/http.ts
for (const [k, v] of Object.entries(config.headers ?? {})) headers.set(k, String(v));
// Credential headers go on LAST so a header typed into the task can't silently replace them.
if (task.config.credentialId) {
  const credential = await ctx.getCredential(task.config.credentialId);
  const applied = credentialHeader(credential);
  headers.set(applied.name, applied.value);
  secrets.push(...applied.secrets);
}
```

Three leaks to plug:

**1. Templates.** Credentials are never part of the template context (`{{ input }}`, `{{ tasks }}`), so a task
can't write `{{ credentials.x }}` into a URL or body. The only route out is the header.

**2. Echoes.** Some servers reflect requests: debug endpoints, httpbin, error pages that dump headers. The
response becomes the task's **output**, which is stored in Postgres, shown in the UI and passed to downstream
tasks. So every string form of the secret is scrubbed from the output and the error details:

```ts
export function redact<T>(value: T, secrets: readonly string[]): T {
  const active = secrets.filter((s) => s.length > 0);
  const clean = (s: string) => active.reduce((acc, secret) => acc.split(secret).join('[redacted]'), s);
  …walk strings (and object keys) recursively…
}
```

For basic auth, both the password **and** the base64 `user:pass` blob are scrubbed, because that's what a server echoes.
Test: the fake API echoes `Authorization`, the output says `Bearer [redacted]`, and a scan of **all** stored task
outputs and run events finds no trace of the token. GitHub Actions does the same thing to logs ("secret masking").

**3. Redirects.** `fetch` drops `Authorization` when a redirect crosses origins, but **not** custom headers like
`X-API-Key`. A `302` to another host would hand it the key. With a credential attached, we use
`redirect: 'manual'` and fail with a message that says to use the final URL. Test: the landing page never sees the key.

**When the credential is gone** (deleted after the workflow was saved), the task fails **once**, with a
non-retryable error: *"The credential this task uses was deleted. Choose another credential and save the
workflow."* Retrying three times with backoff wouldn't bring it back.

---

## 4. Webhooks

### 4.1 Authenticating a machine

A webhook URL is public. Anyone who learns it can POST to it, so we need to know the request came from the
intended sender and wasn't modified. The options:

| Scheme | Weakness |
|---|---|
| Secret in the URL (`/hooks/<long random>`) | URLs end up in proxy logs, browser history and screenshots; one leak means forgery forever; no integrity |
| Basic auth / bearer token | The secret travels with every request; no protection of the body |
| **HMAC signature** (Stripe, GitHub, Shopify, Slack) | The secret never travels; the body is covered; timestamps limit replays |
| Mutual TLS | Strong, but painful for most senders to set up |

### 4.2 The scheme (`modules/triggers/signature.ts`)

```
FlowForge-Signature: t=1765432100,v1=5257a869e7ecebeda32affa62cdca3fa51cad7e77a0e56ff536d0ce8e108d8bd

v1 = hex( HMAC-SHA256( secret, "<t>.<raw request body>" ) )
```

- **HMAC**: only someone with the secret can produce `v1`, and changing **one byte** of the body changes it.
  Test: *a body changed after signing is rejected*.
- **The timestamp is inside the MAC**, so an attacker can't take an old captured request and update its `t`.
  Requests more than `WEBHOOK_TOLERANCE_SECONDS` (300) away from the server's clock are refused, in both
  directions. Tests: *ten minutes old*, *from the future*.
- **`v1=` versioned, repeatable**: the scheme can evolve, and during a rotation a sender can send two signatures.
- **Secret format `whsec_…`**: a recognisable prefix lets GitHub's secret scanning spot one pushed to a public repo.

### 4.3 Sign the bytes, not the JSON

```ts
// app.ts — BEFORE express.json()
app.use('/api/hooks', webhookReceiverRouter(triggerService));
app.use(express.json({ limit: '1mb' }));

// triggers.routes.ts
router.post('/:triggerId', express.raw({ type: () => true, limit: '256kb' }), …)
```

The MAC is over the exact bytes received. `express.json()` would consume the stream and leave only a parsed
object, and re-serialising that (`JSON.stringify`) can differ from what was sent: key order, whitespace, `1.0`
vs `1`, Unicode escapes. A genuine request would then fail verification. **Verify first, parse second.** This is
the most common webhook bug in real code bases.

### 4.4 Constant-time comparison

```ts
const match = candidates.find((c) => timingSafeEqual(Buffer.from(c, 'hex'), expected));
```

`a === b` on strings returns at the first differing byte, so a response that takes slightly longer means "your first N
bytes were right". Over many requests an attacker can measure this and build a valid MAC byte by byte. That's a
**timing attack**. `timingSafeEqual` always compares every byte. (It requires equal lengths; we only accept exactly
64 hex characters, so lengths always match.)

### 4.5 Replays and retries: dedupe for free

```ts
// triggers.service.ts
const idempotencyKey = hook.idempotencyKey ? `webhook:key:${hook.idempotencyKey}` : `webhook:sig:${verified.signature}`;
```

Two kinds of duplicate arrive at a webhook:

1. **The sender's retry**: our 202 was lost, so it sends the delivery again, usually *re-signed with a new
   timestamp*. The sender's own delivery id in `Idempotency-Key` deduplicates it.
2. **A replay**: an attacker (or a buggy proxy) resends a captured request *unchanged*, within the 5-minute
   window. Its signature is identical, because the signature covers `t` and the body. Using the signature as the
   fallback idempotency key turns a replay into `200 Idempotent-Replayed` pointing at the original run, with no
   extra table and no expiry job. Removing this line makes *a replayed request does not start a second run* fail (sabotage T6).

`requestHash` is the SHA-256 of the **raw body**, not of the parsed input, because a retry's `receivedAt` differs.

### 4.6 What the receiver reveals

- An unknown **and** a disabled webhook both return the **same** 404, so a scanner can't tell "exists but off" from
  "never existed". Test: the two response bodies are equal.
- A valid delivery returns only `{ runId }`. The sender proved it knows the secret; it didn't sign in as the
  user, so it gets no window into run data.
- Signature failures say *why* (missing, malformed, expired, mismatch). That helps the developer setting up the
  sender, and reveals nothing about the secret.

### 4.7 The input contract: a bug the browser test found

The first version stored `input = { body, headers, receivedAt }`. Every unit test passed, because they were
written for that shape. Then the end-to-end test sent a webhook to the existing *Order fulfilment* workflow, whose
first task reads `{{ input.orderId }}`. The run failed: *"{{ input.orderId }}" resolved to undefined*. The same
workflow behaved differently depending on **how it was started**.

**The input contract belongs to the workflow, not to the trigger.** Now:

```ts
const body = parseBody(hook);
const input = body !== null && typeof body === 'object' && !Array.isArray(body) ? body : { body };
```

A JSON object body **is** the input, exactly like the Run dialog's input. Facts *about the request* (safe headers,
receive time) go into the `run.created` event, which the event log shows as "Run created by a webhook … (sent
by node)". `Authorization`, `Cookie` and the signature are never copied anywhere.

![A run started by the webhook: "Started by Webhook", and the order id from the request body flowing through](screenshots/p7-run-webhook.png)

### 4.8 Managing it

`POST /api/workflows/:id/triggers/webhook` creates the webhook, or replaces its secret, and that response is
**the only time the secret is ever returned** (with `Cache-Control: no-store`). The UI shows it in an amber
block ("Copy the signing secret now"). After a reload it's gone for good, which the e2e test checks by searching
the page HTML. Replacing the secret takes effect immediately. A production system might accept the old secret for
a grace period (Stripe allows up to 24 hours), which the `v1=` list format already supports.

To sign by hand with `curl` and `openssl`:

```bash
SECRET='whsec_…'; URL='http://localhost:5173/api/hooks/<id>'
BODY='{"orderId":"A1042"}'; T=$(date +%s)
SIG=$(printf '%s.%s' "$T" "$BODY" | openssl dgst -sha256 -hmac "$SECRET" -hex | sed 's/^.* //')
curl -i "$URL" -H 'Content-Type: application/json' -H "FlowForge-Signature: t=$T,v1=$SIG" \
     -H 'Idempotency-Key: order-A1042' -d "$BODY"
# Run it twice: 202, then 200 with Idempotent-Replayed: true and the same runId.
```

---

## 5. The scheduler: distributed cron without double fires

### 5.1 Cron, time zones and daylight saving (`packages/shared/src/schedule.ts`)

A schedule is a 5-field cron pattern plus an **IANA time zone**:

```
┌ minute (0–59)
│ ┌ hour (0–23)
│ │ ┌ day of month (1–31)
│ │ │ ┌ month (1–12)
│ │ │ │ ┌ day of week (0–6, Sunday = 0)
0 9 * * 1-5     "09:00 on weekdays"
```

Why a zone name and not a UTC offset: "09:00 in Berlin" is 08:00 UTC in winter and 07:00 UTC in summer. A fixed
offset drifts by an hour twice a year. The library (`croner`) handles the two awkward days, and tests pin them down:

| Day | What happens to "02:30" / "01:30" |
|---|---|
| **Spring forward** (Berlin, 28 Mar 2027: 02:00 → 03:00) | 02:30 doesn't exist; it fires at 03:00, once |
| **Fall back** (New York, 7 Nov 2027: 02:00 → 01:00) | 01:30 happens twice; it fires once |

`scheduleProblem()` turns bad input into plain words, on the field that's wrong: five fields only (no seconds,
which also caps how often a schedule can fire), a real time zone, and a pattern that can match at all
(`0 0 30 2 *`, 30 February, parses fine and **never runs**: croner returns `null`).

**The same function runs in the browser.** The Triggers tab previews "Next runs: Tue 8 Dec, 09:00 …" with the
exact code the scheduler uses to fire, so the preview and the reality can't disagree.

### 5.2 The table is the queue

```sql
workflow_triggers(…, cron, timezone, enabled, next_run_at, last_fired_at, last_error)
CREATE INDEX workflow_triggers_due_idx ON workflow_triggers (next_run_at) WHERE enabled AND type = 'schedule';
```

"Is anything due?" is `next_run_at <= now`, an index range scan. The **partial** index contains only active
schedules, so its size doesn't grow with the number of webhooks or paused schedules.

### 5.3 One tick, one transaction (`modules/triggers/scheduler.ts`)

```ts
const due = await tx
  .select({ trigger: workflowTriggers, archivedAt: workflows.archivedAt, version: workflowVersions })
  .from(workflowTriggers)
  .innerJoin(workflows, …).leftJoin(workflowVersions, …)
  .where(and(eq(workflowTriggers.type, 'schedule'), eq(workflowTriggers.enabled, true), lte(workflowTriggers.nextRunAt, now)))
  .orderBy(asc(workflowTriggers.nextRunAt))
  .limit(batchSize)
  .for('update', { of: workflowTriggers, skipLocked: true });

for (const { trigger, archivedAt, version } of due) {
  const scheduledFor = trigger.nextRunAt!;
  … await tx.transaction((sp) => this.orchestrator.insertRun(sp, {
        …, input: { scheduledFor: scheduledFor.toISOString() },
        trigger: 'schedule', triggerId: trigger.id,
        idempotencyKey: `schedule:${trigger.id}:${scheduledFor.toISOString()}` }));
  await tx.update(workflowTriggers)
    .set({ nextRunAt: nextRun(trigger.cron!, trigger.timezone!, now), lastFiredAt: now, lastError })
    .where(eq(workflowTriggers.id, trigger.id));
}
// after COMMIT: publishCreated() for each run → enqueue root tasks + publish events
```

Every worker process runs this loop (like the reconciler). Three guards keep a fire time from producing two runs:

**Guard 1: `FOR UPDATE SKIP LOCKED`.** `FOR UPDATE` locks the rows it returns. `SKIP LOCKED` means "if another
transaction holds a row's lock, don't wait; pretend it isn't there". Two schedulers ticking at once take
*different* rows and never block each other. It's the standard way to build a work queue on Postgres; job queues
such as Que, Oban, graphile-worker and pg-boss are built on it.

**Guard 2: atomicity.** Creating the run and advancing `next_run_at` commit **together**. Once the run exists, the
schedule is no longer due. A crash before COMMIT undoes both, and the next tick fires it again, once. A crash
**after** COMMIT but before enqueueing leaves the root tasks `queued` with no job, and the **Phase 4 reconciler**
re-enqueues stuck queued tasks. No scheduler-specific recovery was needed: the outbox-style design from
Phases 3–5 already covers it.

**Guard 3: the idempotency key** `schedule:<trigger>:<fire time>`. Even if a bug bypassed the lock, a second run
for the same fire time would conflict on the unique index.

**The experiment** (sabotage T7):

| Removed | 8 schedulers at the same instant |
|---|---|
| nothing | 1 run ✅ |
| the row lock only | **still 1 run** ✅: the key catches it |
| the key only | **still 1 run** ✅: the lock catches it. (The separate *"bypassed the lock"* test does fail here, as intended: it simulates a lock bug, and only the key can stop that.) |
| **both** | ❌ more than one run, and two tests fail |

Each guard is sufficient on its own. That's what *defence in depth* means, and an experiment demonstrates it better
than a comment does.

Why `SKIP LOCKED` if the row lock alone already gives correctness? Without `SKIP LOCKED`, the second scheduler
**waits** for the first to commit, then Postgres re-checks the `WHERE` on the updated row (`next_run_at` is now in
the future) and skips it. That's correct, but schedulers queue up behind each other. `SKIP LOCKED` keeps them all busy
on different rows.

### 5.4 Misfires: what happens after downtime

The workers were down from 08:59 to 15:20, and an hourly schedule missed six fire times. Options:

| Policy | Result |
|---|---|
| Fire every missed time | 6 identical runs at once; after a long outage, hundreds |
| Skip silently | The 09:00 report never happens and nobody knows |
| **Fire once, then resume the cadence** ✅ | One run for 09:00, then `next_run_at = 16:00` |

```ts
nextRunAt: nextRun(trigger.cron!, trigger.timezone!, now)   // next time after NOW, not after scheduledFor
```

The run's input carries `scheduledFor: "…09:00…"`, so a workflow can tell it's running late. (Quartz calls
this a "misfire instruction"; Kubernetes CronJob has `startingDeadlineSeconds` for the same decision.) Changing
`now` to `scheduledFor` in that line would fire every missed hour, one per tick, and the test fails (sabotage T9).

Pausing works the same way: resuming computes `next_run_at` from now, so a schedule paused for a week doesn't
fire seven times when resumed.

### 5.5 Skips are visible

An archived workflow, or one with no saved definition, can't run. The scheduler still advances `next_run_at`
(otherwise it would retry every tick forever) and records `last_error` ("Skipped: the workflow is archived."), which
the Triggers tab shows. Each run insert happens in a **savepoint** (`tx.transaction` inside a transaction), so one bad
schedule doesn't roll back the rest of the batch.

### 5.6 Testing time without waiting for it

```ts
let clock = new Date('2027-01-04T08:59:00Z');
const scheduler = () => createScheduler(() => clock);   // injected clock
at('2027-01-04T09:00:02Z');
expect(await scheduler().tick()).toEqual({ fired: 1, skipped: 0 });
```

The scheduler compares `next_run_at` with the **injected** time, passed as a query parameter, never with SQL
`now()`. Tests move the clock instead of sleeping. Ten scheduler tests run in under a second.

### 5.7 Why not …

- **`setInterval` / `node-cron` in each process**: every process fires every schedule (N workers, N runs), and
  schedules live in code, not in user-editable data.
- **BullMQ repeatable jobs (job schedulers)**: workable, but the schedule would live in Redis while the workflow
  lives in Postgres. "Save schedule" would then span two stores with no transaction between them, and a Redis
  data loss would silently delete every schedule. Keeping Postgres as the single source of truth is the golden rule.
- **`pg_cron`**: runs SQL inside the database, a different tool for a different job, and not available on every
  managed Postgres.

---

## 6. The frontend

- **Credentials page** (`features/credentials/CredentialsPage.tsx`): a register (the same table style as
  workflows, no cards), with the shared Zod schema validating before the request is sent. Secret inputs are
  `type="password"` with `autocomplete="new-password"`, so the browser doesn't offer to save an API key as the
  user's FlowForge password.
- **Credential picker** in the HTTP task (`CredentialField.tsx`): stores only the id, explains what it adds
  ("Adds Authorization: Bearer … to the request."), and if the referenced credential was deleted it says so
  instead of silently showing "None". The Headers hint now says to put secrets in a credential, because headers
  are saved as plain text in the definition.
- **Triggers tab** (`features/triggers/TriggersTab.tsx`): schedule presets, a live preview of the next three runs in
  the chosen zone, plain-language cron errors, and a webhook with its show-once secret and a signing example. The
  example reads the secret from an environment variable, so screen-sharing the page doesn't leak it.

**A layout bug the screenshot review found.** The workflow page is exactly one viewport tall (the diagram fills
it). The Triggers tab is longer than that, so it overflowed the page, and the sticky rail stopped halfway down the
screen. A sticky element only sticks within its containing block, and the grid row was still one viewport tall. Tab
content now scrolls *inside* the page (`.workflow__scroll { flex: 1; min-height: 0; overflow-y: auto }`). The Runs
tab with a long history would have had the same bug.

---

## 7. Testing

### 7.1 New tests: 60

| File | Count | Proves |
|---|---|---|
| `shared/test/schedule.test.ts` | 10 | time zones; DST both ways; strictly-after; plain-language errors on the right field; credential schema (header injection, colon in username) |
| `server/test/secret-box.test.ts` | 7 | round trip; fresh IV; any bit flip detected; **row swap refused (AAD)**; rotation; unknown key named; key length |
| `server/test/credentials.test.ts` | 12 | never returned; ciphertext only in DB; hint rules; ownership; unique names; bearer/header/basic sent; **echo redacted everywhere**; task header can't override; **no redirect with a credential**; **IDOR on save**; in-use delete refused; rotation without editing; deleted → one non-retried failure |
| `server/test/idempotency.test.ts` | 6 | replay returns same run; key order irrelevant; **20 concurrent → 1 run**; reuse with different input → 422; scoping; key format |
| `server/test/webhooks.test.ts` | 15 | body → input; request facts in the event, never Authorization; secret shown once; 5 rejection reasons; tampered body; **replay deduped**; sender retry deduped; rotation; disabled = unknown 404; text bodies, bad JSON; owner only |
| `server/test/scheduler.test.ts` | 10 | fires when due, not before; **8 concurrent schedulers → 1 run**; misfire policy; key as last line of defence; pause/resume; skip recorded; batches; validation; no definition; preview in zone |

Totals: **45 shared + 140 server + 39 web = 224**, and the end-to-end browser test now makes **32 checks**,
including credential → task → real request header, schedule preview, webhook signing, forgery refused, retry
deduped, secret gone after reload, and "Started by Webhook".

### 7.2 Sabotage

| # | Sabotage | Caught by |
|---|---|---|
| T1 | remove AAD (both sides) | *ciphertext copied into another row does not open* |
| T2 | drop `ownerId` from the save-time check | *IDOR: you cannot save a workflow that references someone else's credential* |
| T3 | disable redaction | *an echoed secret is redacted from the output* |
| T4 | follow redirects with a credential | *does not follow redirects with a credential attached* |
| T5 | skip the timestamp check | *ten minutes old*, *from the future* |
| T6 | no signature-derived dedupe | *a replayed request does not start a second run* |
| T7 | remove lock / key / both | only **both** fails (§5.3) |
| T8 | plain INSERT instead of `ON CONFLICT` | 4 idempotency tests |
| T9 | compute the next fire time from `scheduledFor` | *fires ONCE for the missed time* |

### 7.3 Bugs found this phase, and what found them

| Bug | Found by |
|---|---|
| Creating a workflow *with* a definition skipped the credential ownership check (IDOR) | the IDOR test, first run |
| Webhook runs failed on workflows written for manual input (`input.body` nesting) | **end-to-end test**, against the existing demo workflow |
| Sticky rail stopped halfway down long tabs | **screenshot review** |
| Status text dropped below its lamp (an anonymous flex item) | **screenshot review** |
| Test-only: TRUNCATE deadlocked with a still-running worker (`40P01`) | the test suite; fixed in `test/helpers.ts` with a retry, and explained there |
| Chaos test's child worker refused to start without the new key | the chaos test (fail-fast working as intended) |

---

## 8. Remaining limitations (Phase 8 material)

1. **SSRF.** An HTTP task can still call `http://169.254.169.254/` (cloud metadata) or internal services, with or
   without a credential attached. Phase 8 resolves DNS and blocks private ranges.
2. **No rate limiting** on the webhook receiver. A flood of *validly signed* requests still creates runs. Phase 8 adds
   per-trigger rate limits.
3. **No automated re-encryption job** after key rotation (`needsRotation` exists; nothing calls it on a timer yet).
4. **No secret grace period** on webhook rotation.
5. **One webhook and one schedule per workflow** (`UNIQUE(workflow_id, type)`). Multiple would need names in the UI.
6. **Bundle size.** The web build is about 800 kB (React Flow included). Route-level code splitting (`React.lazy`) would
   keep the editor out of the sign-in page's download.

---

## 9. Debugging exercises

1. **"Every Monday our report runs at 10:00, not 09:00, since last week."** The schedule says `0 9 * * 1` and
   `UTC`. What changed last week, and what is the fix the user should make?
2. **"Our payment webhook started two runs for one order."** The sender's logs show two deliveries 40 seconds apart
   with different `t=` values. Which mechanism should have deduplicated them, and what's missing from the sender's
   requests?
3. **"All webhooks fail with 'The signature does not match' after we added a body-parsing middleware."** Explain
   precisely why, and where in `app.ts` the middleware must go.
4. **"After rotating CREDENTIALS_ENCRYPTION_KEY every HTTP task fails."** What does the task error say, which
   environment variable is missing, and how would you finish the rotation safely?
5. **Two runs for one fire time.** A teammate "optimised" the scheduler to SELECT due schedules first, then create
   runs in separate transactions per schedule, and removed the idempotency key because "the lock handles it". Show
   the interleaving that now produces two runs.
6. **A secret in a task output.** A user reports seeing their API key in a task's output. The credential is a custom
   header, and the server returned it **base64-encoded** inside a JSON field. Why didn't redaction catch it, and what
   does that tell you about the limits of output redaction?

---

## 10. Self-check

1. Why is "SELECT, then INSERT if missing" not idempotent under concurrency, and what makes `ON CONFLICT DO NOTHING` different?
2. What do the request hash and the 422 protect against?
3. Why must the client generate the idempotency key, and when should it generate a new one?
4. What does GCM's authentication tag cover, and what does AAD add on top of it?
5. Why is reusing an IV with AES-GCM catastrophic, and how does `SecretBox` avoid it?
6. Why are credential ids generated by the application instead of the database?
7. Explain the delete-versus-save race on credentials and how `FOR SHARE` and `FOR UPDATE` resolve it.
8. Name three ways a secret could leak from an HTTP task, and the defence for each.
9. Why must a webhook signature be verified over the raw body, before JSON parsing?
10. How does the signature double as replay protection, and why does the timestamp need to be inside the MAC?
11. What do `FOR UPDATE` and `SKIP LOCKED` each contribute to the scheduler?
12. What happens if a worker crashes after the scheduler's COMMIT but before enqueueing?
13. What is a misfire policy, and which one did we choose?

---

## 11. Interview questions

1. **"Design an API endpoint that charges a card exactly once, even when clients retry."** Idempotency keys
   generated by the client; a unique constraint with insert-on-conflict as the arbiter; store a request
   fingerprint and refuse mismatches; replay the stored result; scope and expire keys; and explain why
   "exactly once" is really *at-least-once delivery + idempotent processing*.
2. **"How would you store third-party API keys for your users?"** Encrypt with an AEAD cipher (AES-GCM),
   bind the ciphertext to its row with AAD, keep the key outside the database (env, KMS), use envelope encryption
   and a rotation plan, a write-only API, decrypt only where needed, redact, and audit.
3. **"How do you secure a webhook endpoint?"** HMAC over the raw body plus a timestamp; constant-time
   comparison; a tolerance window; dedupe replays and retries; return minimal information; rate-limit; allow
   secret rotation with an overlap.
4. **"You run 20 instances of a service. How do you run a cron job exactly once?"** A leader election or a
   distributed lock (Redis `SET NX PX`, Postgres advisory lock), or a database-backed schedule claimed with
   `FOR UPDATE SKIP LOCKED` and advanced atomically with the work it creates, plus an idempotency key per fire
   time. Discuss misfires, clock skew, time zones and DST.
5. **"What is a timing attack, and where would you find one in a web backend?"** Comparing secrets, MACs or
   tokens with early-exit equality; fix with constant-time comparison. Also, response-time differences between "user
   exists" and "wrong password" (we hash a dummy password for unknown users in Phase 1 for the same reason).
6. **"What is IDOR, and how do you prevent it systematically?"** Accessing objects by id without an ownership
   check. Scope every query by owner; check references at write time *and* use time; return 404 rather than 403 so
   ids can't be enumerated; test it explicitly with a second user.
