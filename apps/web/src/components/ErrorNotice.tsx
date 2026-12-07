import { ApiError } from '../api/client';

/** Errors say what happened and what to do — in the interface's voice, without apologising. */
export function errorMessage(error: unknown): string {
  if (error instanceof ApiError) {
    if (error.status === 404) return 'This item does not exist, or it belongs to another account.';
    if (error.status >= 500) return 'The server could not finish this request. Try again in a moment.';
    return error.message;
  }
  if (error instanceof TypeError) return 'Could not reach the server. Check your connection and try again.';
  return error instanceof Error ? error.message : String(error);
}

export function ErrorNotice({ error, onRetry }: { error: unknown; onRetry?: () => void }) {
  return (
    <div className="notice notice--error" role="alert">
      <span>{errorMessage(error)}</span>
      {onRetry && (
        <button className="button button--small" onClick={onRetry}>
          Try again
        </button>
      )}
    </div>
  );
}
