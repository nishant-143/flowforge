import { Router, type CookieOptions, type Response } from 'express';
import { authenticate, requireAuth } from '../../middleware/authenticate.js';
import { validateBody } from '../../middleware/validate.js';
import type { TokenService } from '../../lib/tokens.js';
import type { AuthService, Session } from './auth.service.js';
import { LoginSchema, RegisterSchema, type LoginInput, type RegisterInput } from './auth.schemas.js';

export const REFRESH_COOKIE = 'ff_refresh';

export function authRouter(auth: AuthService, tokens: TokenService, opts: { secureCookies: boolean }): Router {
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

  router.post('/register', validateBody(RegisterSchema), async (req, res) => {
    sendSession(res, await auth.register(req.body as RegisterInput, { userAgent: req.get('user-agent') }), 201);
  });

  router.post('/login', validateBody(LoginSchema), async (req, res) => {
    sendSession(res, await auth.login(req.body as LoginInput, { userAgent: req.get('user-agent') }));
  });

  router.post('/refresh', async (req, res) => {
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
