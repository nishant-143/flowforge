# FlowForge — Authentication & Authorization Deep Dive

> All paths below are relative to `apps/server/src/`.

## 0. Two different questions

| Question | Name | Where it happens |
|---|---|---|
| **Who are you?** | **Authentication** | `lib/tokens.ts` + `middleware/authenticate.ts` |
| **What may you touch?** | **Authorization** | `owner_id` filter in `modules/workflows/workflows.service.ts` |

Tokens solve only the first question. A token proves "this request comes from user `1e15e595…`".
Whether that user may open workflow X is a separate check (§4).

---

## 1. What a JWT really is

A real access token issued by our server:

```
eyJhbGciOiJIUzI1NiJ9 . eyJlbWFpbCI6ImRlbW9AZXhh...  . d2uvJqGD_88YM_wp7zoZ9KNiu5HAmHQULBsRTJzKU9c
└──── header ───────┘   └──────── payload ────────┘   └──────────── signature ──────────────┘
```

Header and payload are just **base64url-encoded JSON** — anyone can decode them:

```jsonc
// header
{ "alg": "HS256" }

// payload ("claims")
{
  "email": "demo@example.com",
  "sub": "1e15e595-6510-44ec-b229-9090e88412f4",   // subject  = the user's id
  "iss": "flowforge-api",                          // issuer   = who created it
  "aud": "flowforge",                              // audience = who it is meant for
  "iat": 1796616842,                               // issued at (unix seconds)
  "exp": 1796617742                                // expires  = iat + 900 s (15 min)
}
```

> ⚠️ **A JWT is signed, not encrypted.** Never put secrets in the payload.

### The signature — why nobody can forge one

HS256 = **HMAC-SHA256**:

```
signature = HMAC_SHA256( key  = JWT_ACCESS_SECRET,
                         data = base64(header) + "." + base64(payload) )
```

HMAC is a hash mixed with a secret key. Only our server knows `JWT_ACCESS_SECRET`, so only our server
can compute a valid signature. If an attacker edits `"sub"` to another user's id, the server recomputes
the HMAC over the edited payload, it no longer matches the attached signature → rejected.

**Key property: the server trusts the claims without looking anything up in the database.**

### In our code — `lib/tokens.ts`

Creating (`TokenService.signAccessToken`):
```ts
return new SignJWT({ email: claims.email })       // custom claim
  .setProtectedHeader({ alg: 'HS256' })
  .setSubject(claims.userId)                      // sub
  .setIssuer(ISSUER)                              // iss
  .setAudience(AUDIENCE)                          // aud
  .setIssuedAt()                                  // iat
  .setExpirationTime(`${this.accessTtlSeconds}s`) // exp
  .sign(this.key);                                // HMAC with the secret
```

Verifying (`TokenService.verifyAccessToken`):
```ts
const { payload } = await jwtVerify(token, this.key, {
  issuer: ISSUER, audience: AUDIENCE, algorithms: ['HS256'],
});
```
`jwtVerify` (library `jose`) checks, in order:
1. **Signature** valid → otherwise forged/tampered.
2. **`exp`** in the future → otherwise `JWTExpired`, which we map to code `TOKEN_EXPIRED`.
3. **`iss` / `aud`** match → a token minted by another service sharing the secret isn't accepted here.
4. **Algorithm is HS256.** The header *claims* an algorithm, and the attacker controls the header. A
   famous attack sets `"alg": "none"` with no signature, and naive libraries accepted it. Pinning
   `algorithms: ['HS256']` closes that (proved by the "alg: none" test in `test/auth.test.ts`).

---

## 2. Why two tokens?

A JWT's strength is its weakness: **since the server never checks a database, it can't cancel a token.**
A stolen JWT works until `exp`.

- Long-lived JWT (30 days): convenient, but a stolen token works for 30 days ❌
- Short-lived JWT (15 min): safe, but users re-login every 15 minutes ❌

Standard solution — **two tokens with opposite properties**:

| | **Access token** | **Refresh token** |
|---|---|---|
| Format | JWT (signed claims) | 32 random bytes, meaningless on their own |
| Verified by | signature math, **no DB** | **DB lookup** of its hash |
| Revocable? | ❌ | ✅ set `revoked_at` |
| Lifetime | 15 minutes | 30 days |
| Sent with | every API call (`Authorization: Bearer …`) | only `POST /api/auth/refresh` |
| Stored in browser | JavaScript memory | `httpOnly` cookie |
| Purpose | prove identity to the API | obtain new access tokens |

Result: 30-day sessions that can be killed instantly. (Revoke the refresh token; the current access
token dies by itself within 15 minutes.)

Generating (`lib/tokens.ts`):
```ts
export const generateRefreshToken = () => randomBytes(32).toString('base64url');
// e.g. "UMbbk6JtdCI7_S0nbiNrOR9ULJF1mFh5reKMycbLstk"  — 256 bits of randomness
```

Storing:
```ts
export const hashRefreshToken = (token) => createHash('sha256').update(token).digest('hex');
```
The database stores only the SHA-256 hash. A stolen backup can't be used to log in: the cookie must
contain the original, and SHA-256 can't be reversed.

> **Why is fast SHA-256 OK here but passwords need slow argon2?** Hashing defends against *guessing*.
> Passwords like `summer2024` can be guessed from lists of billions, so each guess must be expensive.
> A refresh token has 2²⁵⁶ possibilities — unguessable even with a fast hash.

---

## 3. The full lifecycle

```
 Browser                              API                                   Postgres
   │ ① POST /api/auth/login             │                                       │
   │   {email,password} ───────────────▶│ verify argon2 hash ──────────────────▶│ users
   │                                    │ create refresh token (family F) ─────▶│ refresh_tokens
   │◀── 200 {user, accessToken}         │                                       │
   │    Set-Cookie: ff_refresh=R1       │                                       │
   │                                    │                                       │
   │ ② GET /api/workflows               │                                       │
   │   Authorization: Bearer <JWT> ────▶│ verify signature (NO DB)              │
   │◀── 200 [...]                       │ query with owner_id = sub ───────────▶│
   │                                    │                                       │
   │   … 15 minutes pass …              │                                       │
   │ ③ GET /api/workflows (old JWT) ───▶│ exp passed                            │
   │◀── 401 TOKEN_EXPIRED               │                                       │
   │                                    │                                       │
   │ ④ POST /api/auth/refresh           │                                       │
   │   Cookie: ff_refresh=R1 ──────────▶│ revoke R1, create R2 (same family F) ▶│
   │◀── 200 {accessToken: new JWT}      │                                       │
   │    Set-Cookie: ff_refresh=R2       │                                       │
   │ ⑤ retry ② with the new JWT         │                                       │
   │                                    │                                       │
   │ ⑥ POST /api/auth/logout (R2) ─────▶│ revoke all of family F ──────────────▶│
```

### ① Login — `modules/auth/auth.routes.ts` → `AuthService.login()`

Route:
```ts
router.post('/login', validateBody(LoginSchema), async (req, res) => {
  sendSession(res, await auth.login(req.body, { userAgent: req.get('user-agent') }));
});
```
`validateBody(LoginSchema)` (`middleware/validate.ts`) runs first and normalises the email
(`" Alice@X.com"` → `"alice@x.com"`, schema in `modules/auth/auth.schemas.ts`).

Service (`modules/auth/auth.service.ts`):
```ts
const user = await this.db.query.users.findFirst({ where: eq(users.email, input.email) });
if (!user) {
  await burnPasswordCheck(input.password);
  throw unauthorized('Invalid email or password', 'INVALID_CREDENTIALS');
}
if (!(await verifyPassword(user.passwordHash, input.password))) {
  throw unauthorized('Invalid email or password', 'INVALID_CREDENTIALS');
}
return this.issueSession(user, randomUUID(), meta);  // randomUUID() = NEW family
```
Two hidden security details:
1. **Same message for both failures** — otherwise attackers learn which emails have accounts.
2. **`burnPasswordCheck`** — a real argon2 check takes ~50 ms. If unknown emails returned instantly,
   attackers could tell them apart by **timing**. So we run a dummy argon2 check to take the same time.

`issueSession()` creates the tokens:
```ts
const refreshToken = generateRefreshToken();                 // R1 (raw)
await executor.insert(refreshTokens).values({
  userId: user.id,
  familyId,                                                  // F
  tokenHash: hashRefreshToken(refreshToken),                 // only the hash is stored
  expiresAt: /* now + 30 days */,
});
const accessToken = await this.tokens.signAccessToken({ userId: user.id, email: user.email });
```

Back in the route, `sendSession()` decides where each token goes:
```ts
res.cookie(REFRESH_COOKIE, session.refreshToken, { ...cookieOptions, expires: ... });
res.status(status).json({ user: session.user, accessToken: session.accessToken });
```

Each cookie option blocks a specific attack:

| Option | Effect | Attack it stops |
|---|---|---|
| `httpOnly: true` | JavaScript (`document.cookie`) can't read it | **XSS** — injected script can't steal the 30-day token |
| `sameSite: 'strict'` | Not sent with requests initiated by other sites | **CSRF** — `evil.com` can't trigger a refresh as you |
| `path: '/api/auth'` | Only sent to `/api/auth/*` | Limits exposure; normal API calls never carry it |
| `secure` (prod) | HTTPS only | Network sniffing |

### ② Calling a protected endpoint — `middleware/authenticate.ts`

```ts
export const authenticate = (tokens) => async (req, _res, next) => {
  const header = req.headers.authorization;
  if (!header?.startsWith('Bearer ')) throw unauthorized();
  req.auth = await tokens.verifyAccessToken(header.slice('Bearer '.length).trim());
  next();
};
```
1. Header must exist with the `Bearer ` prefix.
2. Verify signature, expiry, issuer, audience, algorithm (§1).
3. Success → attach `{ userId, email }` to `req.auth`.
4. Failure → `verifyAccessToken` throws a 401 `AppError` → Express 5 forwards it to `errorHandler` →
   the route handler never runs.

`declare global { namespace Express { interface Request { auth?: … } } }` teaches TypeScript that
`req.auth` exists (module augmentation). `requireAuth(req)` is a safety helper: if someone forgets to
mount `authenticate` on a router, it fails with 401 instead of crashing on `undefined`.

**No database query happened.** That's the stateless benefit: any of 10 API instances can verify the
token with only the shared secret.

### ③ The access token expires

After 15 minutes `jwtVerify` throws `JWTExpired` → `401 { code: 'TOKEN_EXPIRED' }`. The distinct code
lets the frontend react correctly:
- `TOKEN_EXPIRED` → silently call `/refresh`, then retry the original request. The user notices nothing.
- `INVALID_TOKEN` → send the user to the login page.

### ④ Refresh — `AuthService.refresh()`

```sql
UPDATE refresh_tokens
SET revoked_at = now()
WHERE token_hash = hash(R1) AND revoked_at IS NULL AND expires_at > now()
RETURNING *;
```
One statement **finds** the token, **checks** it is valid and **consumes** it. Each refresh token works
**exactly once** — this is **rotation**. Then, in the same transaction:
```ts
const session = await this.issueSession(user, claimed.familyId, meta, tx);  // R2, same family F
await tx.update(refreshTokens).set({ replacedById: session.refreshTokenId }) // link R1 → R2
```

After a few refreshes the table looks like:
```
id  family  token_hash  revoked_at   replaced_by
r1  F       hash(R1)    10:15        r2
r2  F       hash(R2)    10:30        r3
r3  F       hash(R3)    NULL         NULL     ← the only valid one
```

#### Why rotate? Stolen-token detection

An attacker steals R1. The real user refreshes (R1 → R2, R1 revoked). Later the attacker presents R1:
```ts
const existing = await this.db.query.refreshTokens.findFirst({ where: eq(refreshTokens.tokenHash, tokenHash) });
if (existing?.revokedAt) {
  await this.revokeFamily(existing.familyId);   // kills R2 too
  throw unauthorized('Refresh token reuse detected; session revoked', 'TOKEN_REUSED');
}
```
A revoked token being reused means two parties hold copies of one session. We can't tell who is the
attacker, so we kill the **whole family**. Both are logged out; the real user logs in again; the
attacker's copy is dead. It works in the other order too: if the attacker refreshes first, the real
user's next refresh is the "reuse" and kills the attacker's new token.

This reuse check runs **outside** the transaction on purpose: throwing inside it would roll back the
revocation.

**Why families?** Revoking family F logs out only this browser. The same user's phone has its own
family from its own login and keeps working (test: "reuse in one session does not log the user out of
other sessions").

**Concurrency:** if 5 requests present R1 simultaneously, Postgres row-locks the row for the first
UPDATE; the others wait, then re-check the `WHERE` clause against the committed row, see `revoked_at`
set, and update 0 rows. Exactly one wins (test: "concurrent refreshes with the same token").

**Trade-off:** two tabs refreshing at the same instant look like reuse → user logged out. The frontend
(phase 6) prevents this by sharing one in-flight refresh across all callers.

### ⑥ Logout

```ts
await auth.logout(req.cookies?.[REFRESH_COOKIE]);   // revokeFamily(F)
res.clearCookie(REFRESH_COOKIE, cookieOptions);
res.status(204).end();
```
Honest limitation: the access token stays *technically valid* for ≤ 15 minutes after logout. The
frontend discards it, but a stolen copy would still work until `exp`. That is the price of stateless
JWTs; instant revocation needs a denylist check (a DB/Redis lookup) on every request.

---

## 4. Authorization — from token to "may I see this workflow?"

```
GET /api/workflows/abc-123     Authorization: Bearer <JWT with sub = alice-id>

authenticate.ts     → req.auth = { userId: 'alice-id', ... }        "you are Alice"
workflows.routes.ts → service.get(requireAuth(req).userId, 'abc-123')
workflows.service.ts:
    SELECT ... FROM workflows
    WHERE id = 'abc-123' AND owner_id = 'alice-id'                    "only if it's yours"
    → no row → 404
```

The user id **always comes from the verified token — never from the body or URL**. Accepting
`?ownerId=…` from the client would let anyone claim to be anyone. The JWT signature is what makes
`sub` trustworthy; that's the bridge between authentication and authorization.

Another user's workflow returns **404, not 403**, so attackers can't even confirm an id exists.
Forgetting the `owner_id` filter in a single query is an **IDOR** vulnerability; `test/workflows.test.ts`
probes every endpoint as a second user to catch that.

---

## 5. The `lib/` folder

`lib/` = small reusable tools that know nothing about specific features. `modules/` = features
(auth, workflows) built from those tools.

### `lib/errors.ts` — one error format everywhere
```ts
export class AppError extends Error {
  constructor(readonly status: number, readonly code: string, message: string, readonly details?: unknown)
}
export const unauthorized = (message = 'Authentication required', code = 'UNAUTHORIZED') => new AppError(401, code, message);
```
- Services just `throw unauthorized(...)`; they never touch `res`.
- `middleware/error-handler.ts` catches everything: `AppError` → `{ error: { code, message, details } }`
  with its status; anything else → logged, generic 500 (stack traces never leak).
- `code` is for programs (frontend checks `TOKEN_EXPIRED`); `message` is for humans.
- `isPgError(err, '23505')` detects unique-constraint violations (duplicate email → 409 `EMAIL_TAKEN`).
  It looks at `err.cause` because Drizzle wraps the original `pg` error.

### `lib/password.ts` — password hashing
```ts
hashPassword(pw)         → "$argon2id$v=19$m=65536,t=3,p=4$<salt>$<hash>"
verifyPassword(hash, pw) → true / false
burnPasswordCheck(pw)    → same cost as verify, result ignored (timing defence)
```
- **argon2id** is slow *and* uses 64 MiB per hash (`m=65536`), so GPUs can't run thousands of guesses
  in parallel cheaply.
- **A random salt** per hash: identical passwords → different hashes; precomputed tables are useless.
- **Parameters live inside the string**, so cost can be raised later and old hashes still verify.

### `lib/tokens.ts` — all token logic (§1–2)
`TokenService` is a class because it holds configuration (secret, TTL); `app.ts` creates it once and
injects it. Refresh-token helpers are plain functions because they need no configuration.

### `lib/http.ts` — HTTP helpers
| Function | Purpose |
|---|---|
| `uuidParam(req, 'id')` | Validates `:id` before SQL; bad UUID → 404 instead of a Postgres 500 |
| `positiveIntParam` | Same for `:version` |
| `parseQuery(schema, req)` | Validates query strings (Express 5's `req.query` is read-only, so it returns the value) |
| `setEtag` / `requireIfMatch` | Optimistic-concurrency headers (`ETag`, `If-Match` → 428 / 412) |

### Wiring — `app.ts`
```ts
const tokens = new TokenService(env.JWT_ACCESS_SECRET, env.ACCESS_TOKEN_TTL_SECONDS);
const auth = new AuthService(db, tokens, env.REFRESH_TOKEN_TTL_DAYS);
...
app.use(cookieParser());                                  // fills req.cookies
app.use('/api/auth', authRouter(auth, tokens, {...}));
app.use('/api/workflows', workflowsRouter(workflowService, tokens));
app.use(errorHandler);                                    // last: catches everything
```
Nothing constructs its own dependencies — they're passed in. That's why tests can call `createApp()`
with a test database and a known secret.

---

## 6. Try it yourself

With the API running (`npm run dev:api -w @flowforge/server`):

```bash
# 1. Login, saving the cookie to a file
curl -s -c /tmp/ff.txt -X POST localhost:4000/api/auth/login \
  -H 'Content-Type: application/json' \
  -d '{"email":"demo@example.com","password":"supersecret1"}' | tee /tmp/login.json

# 2. Decode the JWT payload yourself — no secret needed (proves it's not encrypted)
cut -d. -f2 <<< "$(node -p "require('/tmp/login.json').accessToken")" | base64 -d 2>/dev/null; echo

# 3. Call a protected endpoint
TOKEN=$(node -p "require('/tmp/login.json').accessToken")
curl -s localhost:4000/api/auth/me -H "Authorization: Bearer $TOKEN"

# 4. Tamper: change one signature character → 401
curl -s localhost:4000/api/auth/me -H "Authorization: Bearer ${TOKEN%?}X"

# 5. Refresh using the cookie and watch the rows change
curl -s -b /tmp/ff.txt -c /tmp/ff.txt -X POST localhost:4000/api/auth/refresh > /dev/null
docker compose exec postgres psql -U flowforge -c \
  "select left(token_hash,10) hash, family_id, revoked_at is not null revoked, replaced_by_id is not null rotated from refresh_tokens order by created_at;"
```

## 7. Self-check

1. An attacker edits `sub` in a JWT. Which line rejects it, and why?
2. Why not put the access token in an `httpOnly` cookie too? (Think CSRF on *every* API call vs. one path-restricted endpoint.)
3. A user logs out on their laptop. Is their phone still logged in? Why?
4. The database leaks. What can an attacker do with `password_hash`? With `token_hash`?
5. Why does `authenticate` need no database, while `refresh()` must use one?
