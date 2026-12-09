import { Router, type CookieOptions, type Response } from 'express';
import { authenticate, requireAuth } from '../../middleware/authenticate.js';
import { validateBody } from '../../middleware/validate.js';
import type { TokenService } from '../../lib/tokens.js';
import { AppError } from '../../lib/errors.js';
import { applyDecision, rateLimit, type RateLimiter } from '../../lib/rate-limit.js';
import { RATE_RULES } from '../../lib/rate-rules.js';
import type { AuthService, Session } from './auth.service.js';
import { LoginSchema, RegisterSchema, type LoginInput, type RegisterInput } from './auth.schemas.js';

export const REFRESH_COOKIE = 'ff_refresh';

export function authRouter(auth: AuthService, tokens: TokenService, limiter: RateLimiter, opts: { secureCookies: boolean }): Router {
  const router = Router();

  const cookieOptions: CookieOptions = {
    httpOnly: true, // page JavaScript can't read it → XSS can't steal it
    secure: opts.secureCookies, // HTTPS only in production
    sameSite: 'strict', // not sent on cross-site requests → CSRF protection
    path: '/api/auth', // only sent to auth endpoints, not every API call
  };

  const sendSession = (res: Response, session: Session, status = 200) => {
    res.cookie(REFRESH_COOKIE, session.refreshToken, { ...cookieOptions, expires: session.refreshTokenExpiresAt });
    // The refresh token is deliberately NOT in the body; the access token is (kept in memory by the SPA).
    res.status(status).json({ user: session.user, accessToken: session.accessToken });
  };

  // req.ip is the client address. Behind a proxy it's only correct with `trust proxy` set to the number of
  // proxies (app.ts): trusting X-Forwarded-For blindly would let anyone pick their own IP per request.
  const byIp = (req: { ip?: string }) => req.ip ?? 'unknown';

  router.post('/register', rateLimit(limiter, RATE_RULES.register, byIp, 'new accounts from this network'), validateBody(RegisterSchema), async (req, res) => {
    sendSession(res, await auth.register(req.body as RegisterInput, { userAgent: req.get('user-agent') }), 201);
  });

  router.post('/login', rateLimit(limiter, RATE_RULES.loginIp, byIp, 'sign-in attempts from this network'), validateBody(LoginSchema), async (req, res) => {
    const input = req.body as LoginInput;
    // Check (cost 0) before trying the password; charge (cost 1) only if it was wrong.
    applyDecision(res, await limiter.consume(RATE_RULES.loginAccount, input.email, 0), 'failed sign-in attempts for this account', { headers: false });
    try {
      sendSession(res, await auth.login(input, { userAgent: req.get('user-agent') }));
    } catch (err) {
      if (err instanceof AppError && err.status === 401) await limiter.consume(RATE_RULES.loginAccount, input.email, 1);
      throw err;
    }
  });

  router.post('/refresh', rateLimit(limiter, RATE_RULES.refresh, byIp, 'session refreshes'), async (req, res) => {
    const token: unknown = req.cookies?.[REFRESH_COOKIE];
    try {
      if (typeof token !== 'string') throw new Error('missing');
      sendSession(res, await auth.refresh(token, { userAgent: req.get('user-agent') }));
    } catch (err) {
      res.clearCookie(REFRESH_COOKIE, cookieOptions); // don't let the browser keep retrying a dead token
      if (err instanceof Error && err.message === 'missing') {
        res.status(401).json({ error: { code: 'INVALID_REFRESH_TOKEN', message: 'No refresh token' } });
        return;
      }
      throw err;
    }
  });

  router.post('/logout', async (req, res) => {
    await auth.logout(req.cookies?.[REFRESH_COOKIE] as string | undefined);
    res.clearCookie(REFRESH_COOKIE, cookieOptions);
    res.status(204).end();
  });

  router.get('/me', authenticate(tokens), async (req, res) => {
    res.json({ user: await auth.getUser(requireAuth(req).userId) });
  });

  return router;
}
