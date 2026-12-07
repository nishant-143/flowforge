import type { RequestHandler, Request } from 'express';
import { unauthorized } from '../lib/errors.js';
import type { AccessTokenClaims, TokenService } from '../lib/tokens.js';

declare global {
  // eslint-disable-next-line @typescript-eslint/no-namespace
  namespace Express {
    interface Request {
      auth?: AccessTokenClaims;
    }
  }
}

/** Requires `Authorization: Bearer <access token>`. Stateless: no DB hit, just a signature check. */
export const authenticate =
  (tokens: TokenService): RequestHandler =>
  async (req, _res, next) => {
    const header = req.headers.authorization;
    if (!header?.startsWith('Bearer ')) throw unauthorized();
    req.auth = await tokens.verifyAccessToken(header.slice('Bearer '.length).trim());
    next();
  };

/** For handlers behind `authenticate`: returns the claims or fails loudly if wiring is wrong. */
export function requireAuth(req: Request): AccessTokenClaims {
  if (!req.auth) throw unauthorized();
  return req.auth;
}
