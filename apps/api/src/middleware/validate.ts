import type { RequestHandler } from 'express';
import type { z } from 'zod';
import { badRequest } from '../lib/errors.js';

/**
 * Parse (not just check) the body: after this middleware, req.body is the schema's OUTPUT —
 * trimmed, lower-cased, defaults applied, unknown keys stripped.
 */
export const validateBody =
  (schema: z.ZodType): RequestHandler =>
  (req, _res, next) => {
    const result = schema.safeParse(req.body);
    if (!result.success) {
      throw badRequest(
        'Request validation failed',
        result.error.issues.map((i) => ({ path: i.path.join('.'), message: i.message })),
      );
    }
    req.body = result.data;
    next();
  };
