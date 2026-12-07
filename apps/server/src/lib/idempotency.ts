import { createHash } from 'node:crypto';
import type { Request } from 'express';
import { badRequest } from './errors.js';

/**
 * Idempotency-Key (IETF draft "The Idempotency-Key HTTP Header Field", popularised by Stripe):
 * the CLIENT generates a unique key per logical operation (usually a UUID) and sends the same key on
 * every retry of that operation. The server stores the key with the result of the first attempt and
 * answers retries with that result instead of doing the work again.
 *
 * Without it, "the response got lost, so I retried" turns into two orders, two charges, two runs.
 */
const KEY = /^[\x21-\x7e]{1,255}$/; // printable ASCII, no spaces: keys end up in logs and unique indexes

export function readIdempotencyKey(req: Request): string | null {
  const key = req.get('idempotency-key');
  if (key === undefined) return null;
  if (!KEY.test(key)) throw badRequest('Idempotency-Key must be 1–255 printable ASCII characters without spaces');
  return key;
}

/** Hash of a JSON value that ignores object key order: {"a":1,"b":2} and {"b":2,"a":1} are the same request. */
export function hashJson(value: unknown): string {
  return createHash('sha256').update(stableStringify(value)).digest('hex');
}

export function hashBytes(bytes: Buffer | string): string {
  return createHash('sha256').update(bytes).digest('hex');
}

export function stableStringify(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`;
  if (value && typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${stableStringify(v)}`).join(',')}}`;
  }
  return JSON.stringify(value) ?? 'null';
}
