import { SignJWT } from 'jose';
import { describe, expect, it } from 'vitest';
import { refreshTokens, users } from '../src/db/schema.js';
import { refreshCookieFrom, setupTestApp } from './helpers.js';

const { request, db, env } = setupTestApp();

const alice = { email: 'alice@example.com', password: 'correct horse battery', name: 'Alice' };

async function register(body = alice) {
  const res = await request().post('/api/auth/register').send(body);
  expect(res.status).toBe(201);
  return { res, accessToken: res.body.accessToken as string, refreshToken: refreshCookieFrom(res)! };
}

const refreshWith = (token: string) => request().post('/api/auth/refresh').set('Cookie', `ff_refresh=${token}`);

describe('POST /api/auth/register', () => {
  it('creates a user, returns an access token and sets a hardened refresh cookie', async () => {
    const { res, accessToken, refreshToken } = await register();
    expect(res.body.user).toMatchObject({ email: alice.email, name: 'Alice' });
    expect(res.body.user).not.toHaveProperty('passwordHash');
    expect(accessToken.split('.')).toHaveLength(3); // header.payload.signature
    expect(refreshToken).toMatch(/^[A-Za-z0-9_-]{43}$/); // 32 bytes base64url
    expect(res.body).not.toHaveProperty('refreshToken'); // only in the cookie

    const cookie = (res.headers['set-cookie'] as unknown as string[])[0]!;
    expect(cookie).toContain('HttpOnly');
    expect(cookie).toContain('SameSite=Strict');
    expect(cookie).toContain('Path=/api/auth');
  });

  it('stores an argon2id hash, never the password, and only a hash of the refresh token', async () => {
    const { refreshToken } = await register();
    const [user] = await db.select().from(users);
    expect(user!.passwordHash).toMatch(/^\$argon2id\$/);
    expect(user!.passwordHash).not.toContain(alice.password);
    const [token] = await db.select().from(refreshTokens);
    expect(token!.tokenHash).not.toBe(refreshToken);
    expect(token!.tokenHash).toMatch(/^[a-f0-9]{64}$/);
  });

  it('normalises email so case/whitespace variants are the same account', async () => {
    await register();
    const res = await request()
      .post('/api/auth/register')
      .send({ ...alice, email: '  ALICE@Example.COM ' });
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('EMAIL_TAKEN');
  });

  it('concurrent registrations with the same email: exactly one wins (unique constraint, not check-then-insert)', async () => {
    const results = await Promise.all(Array.from({ length: 5 }, () => request().post('/api/auth/register').send(alice)));
    const statuses = results.map((r) => r.status).sort();
    expect(statuses).toEqual([201, 409, 409, 409, 409]);
    expect(await db.$count(users)).toBe(1);
  });

  it('rejects invalid input with field-level details', async () => {
    const res = await request().post('/api/auth/register').send({ email: 'nope', password: 'short', name: '' });
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('VALIDATION_ERROR');
    expect(res.body.error.details.map((d: { path: string }) => d.path).sort()).toEqual(['email', 'name', 'password']);
  });

  it('rejects malformed JSON with 400, not 500', async () => {
    const res = await request().post('/api/auth/register').set('Content-Type', 'application/json').send('{"email":');
    expect(res.status).toBe(400);
  });
});

describe('POST /api/auth/login', () => {
  it('logs in with correct credentials', async () => {
    await register();
    const res = await request().post('/api/auth/login').send({ email: 'Alice@example.com', password: alice.password });
    expect(res.status).toBe(200);
    expect(res.body.accessToken).toBeTypeOf('string');
    expect(refreshCookieFrom(res)).toBeDefined();
  });

  it('gives an identical response for wrong password and unknown email (no account enumeration)', async () => {
    await register();
    const wrongPassword = await request().post('/api/auth/login').send({ email: alice.email, password: 'wrong-password' });
    const unknownEmail = await request().post('/api/auth/login').send({ email: 'bob@example.com', password: 'whatever1' });
    expect(wrongPassword.status).toBe(401);
    expect(unknownEmail.status).toBe(401);
    expect(wrongPassword.body).toEqual(unknownEmail.body);
  });

  it('each login is an independent session (new token family)', async () => {
    await register();
    const a = await request().post('/api/auth/login').send(alice);
    const b = await request().post('/api/auth/login').send(alice);
    const families = await db.selectDistinct({ f: refreshTokens.familyId }).from(refreshTokens);
    expect(families).toHaveLength(3); // register + 2 logins
    expect(refreshCookieFrom(a)).not.toBe(refreshCookieFrom(b));
  });
});

describe('GET /api/auth/me (access token verification)', () => {
  const secret = new TextEncoder().encode(env.JWT_ACCESS_SECRET);

  it('returns the current user for a valid token', async () => {
    const { accessToken } = await register();
    const res = await request().get('/api/auth/me').set('Authorization', `Bearer ${accessToken}`);
    expect(res.status).toBe(200);
    expect(res.body.user.email).toBe(alice.email);
  });

  it.each([
    ['missing header', undefined, 'UNAUTHORIZED'],
    ['garbage token', 'Bearer not.a.jwt', 'INVALID_TOKEN'],
  ])('rejects %s', async (_label, header, code) => {
    const req = request().get('/api/auth/me');
    if (header) req.set('Authorization', header);
    const res = await req;
    expect(res.status).toBe(401);
    expect(res.body.error.code).toBe(code);
  });

  it('rejects an expired token with a distinct code (so the client knows to refresh)', async () => {
    const { res: reg } = await register();
    const expired = await new SignJWT({ email: alice.email })
      .setProtectedHeader({ alg: 'HS256' })
      .setSubject(reg.body.user.id)
      .setIssuer('flowforge-api')
      .setAudience('flowforge')
      .setExpirationTime(Math.floor(Date.now() / 1000) - 60)
      .sign(secret);
    const res = await request().get('/api/auth/me').set('Authorization', `Bearer ${expired}`);
    expect(res.status).toBe(401);
    expect(res.body.error.code).toBe('TOKEN_EXPIRED');
  });

  it('rejects a token signed with a different secret (forgery)', async () => {
    const forged = await new SignJWT({ email: 'attacker@example.com' })
      .setProtectedHeader({ alg: 'HS256' })
      .setSubject('00000000-0000-0000-0000-000000000000')
      .setIssuer('flowforge-api')
      .setAudience('flowforge')
      .setExpirationTime('5m')
      .sign(new TextEncoder().encode('attacker-controlled-secret-32-chars!!'));
    const res = await request().get('/api/auth/me').set('Authorization', `Bearer ${forged}`);
    expect(res.status).toBe(401);
  });

  it('rejects an unsigned "alg: none" token', async () => {
    const b64 = (o: object) => Buffer.from(JSON.stringify(o)).toString('base64url');
    const unsigned = `${b64({ alg: 'none', typ: 'JWT' })}.${b64({ sub: 'x', email: 'x', iss: 'flowforge-api', aud: 'flowforge' })}.`;
    const res = await request().get('/api/auth/me').set('Authorization', `Bearer ${unsigned}`);
    expect(res.status).toBe(401);
  });
});

describe('POST /api/auth/refresh (rotation + reuse detection)', () => {
  it('rotates: returns a new refresh token and revokes the old one', async () => {
    const { refreshToken: t1 } = await register();
    const res = await refreshWith(t1);
    expect(res.status).toBe(200);
    const t2 = refreshCookieFrom(res)!;
    expect(t2).toBeDefined();
    expect(t2).not.toBe(t1);

    const me = await request().get('/api/auth/me').set('Authorization', `Bearer ${res.body.accessToken}`);
    expect(me.status).toBe(200);

    const rows = await db.select().from(refreshTokens);
    const old = rows.find((r) => r.revokedAt !== null)!;
    const fresh = rows.find((r) => r.revokedAt === null)!;
    expect(old.replacedById).toBe(fresh.id); // audit trail of the chain
    expect(old.familyId).toBe(fresh.familyId);
  });

  it('detects reuse of a rotated token and revokes the whole family', async () => {
    const { refreshToken: t1 } = await register();
    const t2 = refreshCookieFrom(await refreshWith(t1))!;

    // Attacker (or a stale tab) replays T1
    const replay = await refreshWith(t1);
    expect(replay.status).toBe(401);
    expect(replay.body.error.code).toBe('TOKEN_REUSED');

    // Consequence: T2, the legitimately-issued successor, is now dead too
    const afterwards = await refreshWith(t2);
    expect(afterwards.status).toBe(401);
  });

  it('reuse in one session does not log the user out of other sessions', async () => {
    const { refreshToken: laptop } = await register();
    const phone = refreshCookieFrom(await request().post('/api/auth/login').send(alice))!;
    await refreshWith(laptop);
    await refreshWith(laptop); // reuse → laptop family revoked
    expect((await refreshWith(phone)).status).toBe(200);
  });

  it('concurrent refreshes with the same token: exactly one succeeds', async () => {
    const { refreshToken } = await register();
    const results = await Promise.all(Array.from({ length: 5 }, () => refreshWith(refreshToken)));
    const ok = results.filter((r) => r.status === 200);
    expect(ok).toHaveLength(1);
    // Exactly one new token was ever minted: 1 original + 1 rotated
    expect(await db.$count(refreshTokens)).toBe(2);
  });

  it('rejects expired refresh tokens without treating them as reuse', async () => {
    const { refreshToken } = await register();
    await db.update(refreshTokens).set({ expiresAt: new Date(Date.now() - 1000) });
    const res = await refreshWith(refreshToken);
    expect(res.status).toBe(401);
    expect(res.body.error.code).toBe('INVALID_REFRESH_TOKEN');
  });

  it('rejects missing or unknown tokens and clears the cookie', async () => {
    expect((await request().post('/api/auth/refresh')).status).toBe(401);
    const res = await refreshWith('made-up-token');
    expect(res.status).toBe(401);
    expect((res.headers['set-cookie'] as unknown as string[])[0]).toMatch(/^ff_refresh=;/);
  });
});

describe('POST /api/auth/logout', () => {
  it('revokes the session so the refresh token stops working; is idempotent', async () => {
    const { refreshToken } = await register();
    const res = await request().post('/api/auth/logout').set('Cookie', `ff_refresh=${refreshToken}`);
    expect(res.status).toBe(204);
    expect((await refreshWith(refreshToken)).status).toBe(401);
    const rows = await db.select().from(refreshTokens);
    expect(rows.every((r) => r.revokedAt !== null)).toBe(true);
    expect((await request().post('/api/auth/logout')).status).toBe(204);
  });
});

describe('infrastructure', () => {
  it('health check touches the database', async () => {
    expect((await request().get('/health')).body).toEqual({ status: 'ok' });
  });

  it('unknown routes return the standard error shape', async () => {
    const res = await request().get('/api/nope');
    expect(res.status).toBe(404);
    expect(res.body.error.code).toBe('NOT_FOUND');
  });
});
