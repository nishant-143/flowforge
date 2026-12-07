/**
 * Domain errors carry an HTTP status and a stable machine-readable `code`. Services throw them;
 * one error-handling middleware turns them into responses. Routes never hand-craft error JSON,
 * so every error the API returns has the same shape:
 *   { "error": { "code": "EMAIL_TAKEN", "message": "...", "details"?: ... } }
 */
export class AppError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly details?: unknown,
  ) {
    super(message);
    this.name = 'AppError';
  }
}

export const badRequest = (message: string, details?: unknown) => new AppError(400, 'VALIDATION_ERROR', message, details);
export const unauthorized = (message = 'Authentication required', code = 'UNAUTHORIZED') =>
  new AppError(401, code, message);
export const forbidden = (message = 'Forbidden') => new AppError(403, 'FORBIDDEN', message);
export const notFound = (message = 'Not found') => new AppError(404, 'NOT_FOUND', message);
export const conflict = (code: string, message: string) => new AppError(409, code, message);
/** 422: the request is well-formed but can't be processed as asked (e.g. a reused idempotency key). */
export const unprocessable = (code: string, message: string, details?: unknown) => new AppError(422, code, message, details);

/** Postgres error code for unique_violation. Full list: https://www.postgresql.org/docs/current/errcodes-appendix.html */
export const PG_UNIQUE_VIOLATION = '23505';

export function isPgError(err: unknown, code: string): err is { code: string; constraint?: string } {
  // Drizzle wraps driver errors; the original pg error is on `cause`.
  const candidate = (err as { cause?: unknown })?.cause ?? err;
  return typeof candidate === 'object' && candidate !== null && (candidate as { code?: unknown }).code === code;
}

/** 412: the client's If-Match revision is stale — someone else changed the resource first. */
export const preconditionFailed = (currentRevision: number) =>
  new AppError(412, 'REVISION_CONFLICT', 'The workflow was modified by someone else. Reload and retry.', { currentRevision });

/** 428: the client tried to modify without saying which revision it based the change on. */
export const preconditionRequired = () =>
  new AppError(428, 'PRECONDITION_REQUIRED', 'If-Match header with the current ETag is required for this request');
