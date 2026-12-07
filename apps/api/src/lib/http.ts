import type { Request, Response } from 'express';
import { z } from 'zod';
import { badRequest, notFound, preconditionRequired } from './errors.js';

/**
 * Validate URL params BEFORE they reach SQL. `/workflows/not-a-uuid` would otherwise make Postgres
 * throw "invalid input syntax for type uuid" (code 22P02) → an unhandled 500. A malformed id can't
 * exist, so the honest answer is 404.
 */
export function uuidParam(req: Request, name: string): string {
  const parsed = z.uuid().safeParse(req.params[name]);
  if (!parsed.success) throw notFound();
  return parsed.data;
}

export function positiveIntParam(req: Request, name: string): number {
  const parsed = z.coerce.number().int().positive().max(2_147_483_647).safeParse(req.params[name]);
  if (!parsed.success) throw notFound();
  return parsed.data;
}

/** Express 5 makes req.query a read-only getter, so we return the parsed value instead of replacing it. */
export function parseQuery<T extends z.ZodType>(schema: T, req: Request): z.infer<T> {
  const result = schema.safeParse(req.query);
  if (!result.success) {
    throw badRequest('Invalid query parameters', result.error.issues.map((i) => ({ path: i.path.join('.'), message: i.message })));
  }
  return result.data;
}

/**
 * ETags are HTTP's built-in optimistic-concurrency mechanism:
 *   GET  → response header  ETag: "7"
 *   PUT  → request header   If-Match: "7"   ("apply only if it's still revision 7")
 *   stale → 412 Precondition Failed;  missing → 428 Precondition Required
 * Bonus: GET with If-None-Match: "7" → 304 Not Modified (Express handles this automatically).
 */
export const etagFor = (revision: number) => `"${revision}"`;

export function setEtag(res: Response, revision: number): void {
  res.setHeader('ETag', etagFor(revision));
}

export function requireIfMatch(req: Request): number {
  const header = req.get('if-match');
  if (!header) throw preconditionRequired();
  const match = /^(?:W\/)?"(\d+)"$/.exec(header.trim());
  if (!match) throw badRequest('If-Match must be an ETag such as "3"');
  return Number(match[1]);
}
