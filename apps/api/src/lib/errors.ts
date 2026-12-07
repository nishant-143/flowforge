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

/** Postgres error code for unique_violation. Full list: https://www.postgresql.org/docs/current/errcodes-appendix.html */
export const PG_UNIQUE_VIOLATION = '23505';

export function isPgError(err: unknown, code: string): err is { code: string; constraint?: string } {
  // Drizzle wraps driver errors; the original pg error is on `cause`.
  const candidate = (err as { cause?: unknown })?.cause ?? err;
  return typeof candidate === 'object' && candidate !== null && (candidate as { code?: unknown }).code === code;
}
