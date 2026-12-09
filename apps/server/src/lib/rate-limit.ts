import type { Request, RequestHandler, Response } from 'express';
import type { Redis } from 'ioredis';
import type { Logger } from 'pino';
import { AppError } from './errors.js';

/**
 * TOKEN BUCKET, stored in Redis so every API instance shares one count per key.
 *
 *   A bucket holds up to `capacity` tokens and refills at `refillPerSecond`. Each request takes one.
 *   Empty bucket → 429 with Retry-After = time until one token is back.
 *
 * Compared with the alternatives:
 *   fixed window  ("10 per minute", reset at :00)  allows 20 in 2 s across a boundary; simple
 *   sliding log   (a timestamp per request)        exact, but memory grows with the limit
 *   token bucket  ✅                               allows bursts up to `capacity`, smooth average,
 *                                                  O(1) memory: two numbers per key
 *
 * The whole read-refill-take-write is ONE Lua script: Redis runs scripts atomically, so two API
 * instances can't both read "1 token left" and both take it. The clock is Redis's TIME, not each API
 * server's: instances with skewed clocks would otherwise refill the same bucket at different rates.
 */
const TOKEN_BUCKET = `
local capacity = tonumber(ARGV[1])
local per_ms = tonumber(ARGV[2])
local cost = tonumber(ARGV[3])
local t = redis.call('TIME')
local now = tonumber(t[1]) * 1000 + math.floor(tonumber(t[2]) / 1000)
local state = redis.call('HMGET', KEYS[1], 'tokens', 'ts')
local tokens = tonumber(state[1]) or capacity
local ts = tonumber(state[2]) or now
tokens = math.min(capacity, tokens + math.max(0, now - ts) * per_ms)
local need = math.max(cost, 1)
local allowed = 0
local retry_ms = 0
if tokens >= need then
  allowed = 1
  tokens = tokens - cost
else
  retry_ms = math.ceil((need - tokens) / per_ms)
end
redis.call('HSET', KEYS[1], 'tokens', tostring(tokens), 'ts', now)
-- An untouched bucket is full again after capacity/rate: let Redis forget it then.
redis.call('PEXPIRE', KEYS[1], math.ceil(capacity / per_ms) + 1000)
return { allowed, math.floor(tokens), retry_ms }
`;

export interface RateRule {
  /** Part of the Redis key and of log lines. */
  name: string;
  capacity: number;
  refillPerSecond: number;
}

export interface RateDecision {
  allowed: boolean;
  remaining: number;
  retryAfterMs: number;
  limit: number;
}

type RedisWithBucket = Redis & { tokenBucket(key: string, capacity: number, perMs: number, cost: number): Promise<[number, number, number]> };

export class RateLimiter {
  private readonly redis: RedisWithBucket;

  constructor(
    redis: Redis,
    private readonly prefix: string,
    private readonly logger: Logger,
    private readonly opts: { enabled: boolean; timeoutMs?: number } = { enabled: true },
  ) {
    // defineCommand: EVALSHA (the script is sent once, then referenced by its hash), with EVAL as fallback.
    if (!('tokenBucket' in redis)) redis.defineCommand('tokenBucket', { numberOfKeys: 1, lua: TOKEN_BUCKET });
    this.redis = redis as RedisWithBucket;
  }

  /**
   * cost 1 = take a token. cost 0 = only ask "is there one?" (used to check the per-account login limit
   * before trying the password, and charge it only when the password was wrong).
   */
  async consume(rule: RateRule, key: string, cost = 1): Promise<RateDecision> {
    const open: RateDecision = { allowed: true, remaining: rule.capacity, retryAfterMs: 0, limit: rule.capacity };
    if (!this.opts.enabled) return open;
    const call = this.redis.tokenBucket(`${this.prefix}:rl:${rule.name}:${key}`, rule.capacity, rule.refillPerSecond / 1000, cost);
    try {
      // FAIL OPEN: our Redis client waits forever while disconnected (BullMQ needs that), so without this
      // timeout a Redis outage would freeze every login. We choose availability over protection here: a few
      // seconds without rate limits beats nobody being able to sign in. (A bank might choose the opposite.)
      const [allowed, remaining, retryAfterMs] = await Promise.race([
        call,
        new Promise<never>((_, reject) => setTimeout(() => reject(new Error('rate limiter timeout')), this.opts.timeoutMs ?? 250).unref()),
      ]);
      return { allowed: allowed === 1, remaining, retryAfterMs, limit: rule.capacity };
    } catch (err) {
      call.catch(() => undefined);
      this.logger.warn({ err, rule: rule.name }, 'Rate limiter unavailable; allowing request');
      return open;
    }
  }
}

/** IETF draft RateLimit headers + Retry-After, then a 429 the UI can show as-is. */
export function applyDecision(res: Response, d: RateDecision, what: string, opts: { headers?: boolean } = {}): void {
  // A request can pass several rules. Headers describe the one being charged; a cost-0 check only takes them
  // over when it is the one saying no (otherwise clients would see the limit of a rule that took nothing).
  if (opts.headers !== false || !d.allowed) {
    res.setHeader('RateLimit-Limit', String(d.limit));
    res.setHeader('RateLimit-Remaining', String(Math.max(0, d.remaining)));
  }
  if (d.allowed) return;
  const seconds = Math.max(1, Math.ceil(d.retryAfterMs / 1000));
  res.setHeader('Retry-After', String(seconds));
  throw new AppError(429, 'RATE_LIMITED', `Too many ${what}. Try again in ${humanWait(seconds)}.`, { retryAfterSeconds: seconds });
}

/** "45 seconds", "3 minutes": people read minutes, not 180 seconds. Rounded UP, so retrying on time works. */
export function humanWait(seconds: number): string {
  if (seconds < 60) return seconds === 1 ? '1 second' : `${seconds} seconds`;
  const minutes = Math.ceil(seconds / 60);
  return minutes === 1 ? '1 minute' : `${minutes} minutes`;
}

/** Middleware form for the simple cases: one rule, a key derived from the request. */
export function rateLimit(limiter: RateLimiter, rule: RateRule, key: (req: Request) => string, what: string): RequestHandler {
  return async (req, res, next) => {
    applyDecision(res, await limiter.consume(rule, key(req)), what);
    next();
  };
}
