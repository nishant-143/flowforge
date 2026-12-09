import { Redis } from 'ioredis';
import { pino } from 'pino';
import { describe, expect, it } from 'vitest';
import { humanWait, RateLimiter } from '../src/lib/rate-limit.js';
import { createUser, setupTestApp } from './helpers.js';
import { logTask } from './run-helpers.js';

// Limits ON, and one proxy hop trusted so each test can be "a different client" via X-Forwarded-For.
const { request, redis, env } = setupTestApp({ RATE_LIMITS_ENABLED: 'true', TRUST_PROXY_HOPS: '1' });
let ipCounter = 0;
const newClient = () => `203.0.113.${++ipCounter}`;

const login = (ip: string, email: string, password: string) =>
  request().post('/api/auth/login').set('X-Forwarded-For', ip).send({ email, password });

describe('token bucket in Redis', () => {
  const limiter = new RateLimiter(redis, `${env.EVENTS_CHANNEL_PREFIX}-unit`, pino({ level: 'silent' }));

  it('is atomic: 100 concurrent requests against a bucket of 10 → exactly 10 allowed', async () => {
    const rule = { name: 'atomic', capacity: 10, refillPerSecond: 0.001 };
    const results = await Promise.all(Array.from({ length: 100 }, () => limiter.consume(rule, 'k')));
    expect(results.filter((r) => r.allowed)).toHaveLength(10);
  });

  it('refills over time, and says how long to wait', async () => {
    const rule = { name: 'refill', capacity: 2, refillPerSecond: 20 };
    await limiter.consume(rule, 'k');
    await limiter.consume(rule, 'k');
    const denied = await limiter.consume(rule, 'k');
    expect(denied).toMatchObject({ allowed: false });
    expect(denied.retryAfterMs).toBeGreaterThan(0);
    expect(denied.retryAfterMs).toBeLessThanOrEqual(50);
    await new Promise((r) => setTimeout(r, 120));
    expect((await limiter.consume(rule, 'k')).allowed).toBe(true);
  });

  it('cost 0 checks without taking a token', async () => {
    const rule = { name: 'peek', capacity: 1, refillPerSecond: 0.001 };
    for (let i = 0; i < 5; i++) expect((await limiter.consume(rule, 'k', 0)).allowed).toBe(true);
    expect((await limiter.consume(rule, 'k')).allowed).toBe(true);
    expect((await limiter.consume(rule, 'k', 0)).allowed).toBe(false);
  });

  it('fails OPEN, quickly, when Redis is unreachable', async () => {
    const dead = new Redis('redis://127.0.0.1:1', { maxRetriesPerRequest: null, lazyConnect: false, retryStrategy: () => 1000 });
    dead.on('error', () => undefined);
    const started = performance.now();
    const decision = await new RateLimiter(dead, 'x', pino({ level: 'silent' }), { enabled: true, timeoutMs: 100 }).consume({ name: 'n', capacity: 1, refillPerSecond: 1 }, 'k');
    expect(decision.allowed).toBe(true);
    expect(performance.now() - started).toBeLessThan(500);
    dead.disconnect();
  });
});

describe('sign-in limits', () => {
  it('locks an account after 5 WRONG passwords, even from different networks (botnet brute force)', async () => {
    await createUser(request, 'victim@example.com');
    for (let i = 0; i < 5; i++) expect((await login(newClient(), 'victim@example.com', 'wrong-password')).status).toBe(401);
    const blocked = await login(newClient(), 'victim@example.com', 'password123'); // even the right password
    expect(blocked.status).toBe(429);
    expect(blocked.body.error).toMatchObject({ code: 'RATE_LIMITED', message: 'Too many failed sign-in attempts for this account. Try again in 3 minutes.' });
    expect(Number(blocked.headers['retry-after'])).toBeGreaterThan(0);
    // Other accounts are unaffected.
    await createUser(request, 'bystander@example.com');
    expect((await login(newClient(), 'bystander@example.com', 'password123')).status).toBe(200);
  });

  it('successful sign-ins do not use up the account budget (no self-lockout)', async () => {
    await createUser(request, 'regular@example.com');
    for (let i = 0; i < 8; i++) expect((await login(newClient(), 'regular@example.com', 'password123')).status).toBe(200);
  });

  it('limits one network trying many accounts (credential stuffing)', async () => {
    const ip = newClient();
    const statuses: number[] = [];
    for (let i = 0; i < 22; i++) statuses.push((await login(ip, `user${i}@example.com`, 'whatever123')).status);
    expect(statuses.slice(0, 20).every((s) => s === 401)).toBe(true);
    expect(statuses.slice(20)).toEqual([429, 429]);
  });

  it('sends RateLimit headers on allowed responses too', async () => {
    const res = await login(newClient(), 'nobody@example.com', 'whatever123');
    expect(res.headers['ratelimit-limit']).toBe('20');
    expect(Number(res.headers['ratelimit-remaining'])).toBe(19);
  });
});

it.each([
  [1, '1 second'],
  [59, '59 seconds'],
  [60, '1 minute'],
  [61, '2 minutes'],
  [180, '3 minutes'],
])('waits are worded for people: %i s → %s', (s, text) => expect(humanWait(s)).toBe(text));

describe('webhook flood', () => {
  it('is refused per webhook BEFORE any signature work: burst of 50, then 429', async () => {
    const alice = await createUser(request, 'alice@example.com');
    const wf = await request().post('/api/workflows').set('Authorization', alice).send({ name: 'wf', definition: { tasks: [logTask('a')] } });
    const hook = await request().post(`/api/workflows/${wf.body.workflow.id}/triggers/webhook`).set('Authorization', alice);
    const statuses = await Promise.all(Array.from({ length: 60 }, () => request().post(hook.body.webhook.path).send('{}').then((r) => r.status)));
    expect(statuses.filter((s) => s === 401)).toHaveLength(50); // unsigned: rejected by the signature check
    expect(statuses.filter((s) => s === 429)).toHaveLength(10); // over the limit: rejected before it
  });
});
