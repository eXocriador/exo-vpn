import { Router } from 'express';
import type { Config } from '../config';
import { audit, auditLine } from '../audit';
import { checkLocalLogin } from '../auth/local';
import type { Guards } from '../auth/middleware';
import { createLimiter, limitKey } from '../auth/ratelimit';
import { LOCAL_SESSION_S, SESSION_COOKIE, clearSession, cookie, createSession, endSession } from '../auth/session';

const MAX_FAILURES = 5;
const WINDOW_S = 15 * 60;

export function authRoutes(config: Config, guards: Guards): Router {
  const router = Router();

  router.get('/api/auth/config', (_req, res) => {
    res.json({ local: config.local !== null, oidc: config.oidc !== null });
  });

  if (config.local) {
    const limiter = createLimiter({ max: MAX_FAILURES, windowS: WINDOW_S, capacity: 10_000 });

    router.post('/api/auth/local', async (req, res) => {
      res.setHeader('Cache-Control', 'no-store');
      const ip = req.ip ?? 'unknown';
      const wait = limiter.attempt(limitKey(ip));
      if (wait > 0) {
        res.setHeader('Retry-After', String(wait));
        return res.status(429).json({ message: 'Too many failed sign-ins. Try again later.', retryAfter: wait });
      }
      const { username, password } = req.body ?? {};
      const account =
        typeof username === 'string' && typeof password === 'string' && username.length <= 64 && password.length <= 1024
          ? await checkLocalLogin(username, password)
          : null;
      if (!account) {
        auditLine({ actorId: null, action: 'auth.local.failure', detail: { ip } });
        return res.status(401).json({ message: 'Wrong username or password' });
      }
      limiter.clear(limitKey(ip));
      await endSession(req);
      const token = await createSession(account.id, { lifetimeS: LOCAL_SESSION_S });
      await audit({ actorId: account.id, action: 'auth.local.success', detail: { ip } });
      res.setHeader('Set-Cookie', cookie(SESSION_COOKIE, token, LOCAL_SESSION_S));
      res.json({ user: { id: account.id, username: account.username, role: 'admin', status: 'approved', auth: 'local' } });
    });
  }

  router.post('/api/auth/logout', async (req, res) => {
    try {
      await endSession(req);
    } finally {
      res.setHeader('Set-Cookie', clearSession);
      res.json({ ok: true });
    }
  });

  router.get('/api/auth/me', guards.authenticate, (req, res) => {
    res.json({ user: req.user });
  });

  return router;
}
