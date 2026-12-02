import express, { Router, type NextFunction, type Request, type Response } from 'express';
import fs from 'node:fs';
import path from 'node:path';
import type { Config } from './config';
import health from './health';
import type { Telemetry } from './telemetry';
import { createGuards } from './auth/middleware';
import { BACKCHANNEL_PATH, type OidcClient } from './auth/oidc';
import { extensionApi, loadExtensions } from './extensions';
import { authRoutes } from './routes/auth';
import { setTelemetry } from './routes/errors';
import { peerRoutes } from './routes/peers';
import { settingsRoutes } from './routes/settings';
import { userRoutes } from './routes/users';

const UNSAFE = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);
const PLAIN = 'text/plain; charset=utf-8';
const ROBOTS = 'User-agent: *\nDisallow: /\n';
// QR codes are data: images; React's style props go through the CSSOM, which CSP does not govern.
const CSP = [
  "default-src 'self'", "script-src 'self'", "style-src 'self'", "img-src 'self' data:", "font-src 'self'",
  "connect-src 'self'", "object-src 'none'", "base-uri 'none'", "frame-ancestors 'none'", "form-action 'self'",
].join('; ');
const DECOY_CSP = "default-src 'none'; style-src 'unsafe-inline'; img-src 'self'; frame-ancestors 'none'";

function securityHeaders(config: Config) {
  return (req: Request, res: Response, next: NextFunction) => {
    const onDecoy = config.decoyHost !== null && req.hostname.toLowerCase() === config.decoyHost;
    res.setHeader('Content-Security-Policy', onDecoy ? DECOY_CSP : CSP);
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Referrer-Policy', 'same-origin');
    res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=(), payment=(), usb=()');
    if (config.domain) res.setHeader('Strict-Transport-Security', 'max-age=31536000');
    next();
  };
}

/** The REALITY self-steal host gets a plain page and never the panel: it exists only to answer probes. */
function decoy(config: Config) {
  return (req: Request, res: Response, next: NextFunction) => {
    if (!config.decoyHost || req.hostname.toLowerCase() !== config.decoyHost) return next();
    if (req.path === '/robots.txt') return void res.type(PLAIN).send(ROBOTS);
    if (req.method !== 'GET' && req.method !== 'HEAD') return void res.status(405).end();
    if (req.path !== '/') return void res.status(404).type(PLAIN).send('Not found\n');
    res.setHeader('Cache-Control', 'public, max-age=3600');
    res.type('html').send(config.decoyPage);
  };
}

/** CSRF: a state-changing request must carry the panel's own Origin. SameSite=Lax on the cookie is the second layer. */
function sameOrigin(config: Config) {
  return (req: Request, res: Response, next: NextFunction) => {
    if (!UNSAFE.has(req.method) || req.path === BACKCHANNEL_PATH) return next();
    const expected = config.domain ? `https://${config.domain}` : `${req.protocol}://${req.get('host')}`;
    if (req.get('origin') !== expected) return void res.status(403).json({ message: 'Cross-origin request refused' });
    next();
  };
}

export async function createApp(config: Config, telemetry: Telemetry, oidc: OidcClient | null): Promise<express.Express> {
  setTelemetry(telemetry);
  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', config.trustProxy);
  app.use(securityHeaders(config));
  app.use(express.json({ limit: '64kb' }));
  app.use(decoy(config));

  if (config.extensionsDir) {
    const siteUrl = config.domain ? `https://${config.domain}` : `http://localhost:${config.port}`;
    const extensions = Router();
    await loadExtensions(config.extensionsDir, extensions, extensionApi(siteUrl, oidc ? { verify: oidc.verify } : null));
    app.use(extensions);
  }

  app.use(sameOrigin(config));
  if (oidc) app.use(oidc.router);

  const guards = createGuards(oidc?.recheck ?? null, telemetry);
  app.use(authRoutes(config, guards));
  app.use(userRoutes(guards));
  app.use(peerRoutes(guards));
  // Ports something in this container already answers on: handing one to Xray makes it exit and respawn forever.
  app.use(settingsRoutes(guards, [config.port, Number(config.xrayApiAddr.split(':').pop())]));

  // Health before static files and any fallback, else a dead node answers 200.
  app.use(health);
  app.get('/robots.txt', (_req, res) => void res.type(PLAIN).send(ROBOTS));
  // An unmatched /api path is a client bug: a JSON 404, not the page shell.
  app.use('/api', (_req, res) => void res.status(404).json({ message: 'Not found' }));

  const publicDir = path.join(__dirname, '../public');
  if (fs.existsSync(publicDir)) {
    app.use(express.static(publicDir));
    app.get('/favicon.ico', (_req, res) => res.sendFile(path.join(publicDir, 'icon.svg')));
  }

  // No client-side router, so an unknown path is a 404 rather than the page shell.
  app.use((_req, res) => void res.status(404).type(PLAIN).send('Not found\n'));

  // Express 5 routes rejected async handlers here too.
  app.use((err: unknown, _req: Request, res: Response, next: NextFunction) => {
    if (res.headersSent) return next(err);
    const status = (err as { status?: unknown } | null)?.status;
    if (typeof status === 'number' && status >= 400 && status < 500) return void res.status(status).json({ message: 'Bad request' });
    telemetry.captureException(err, { event: 'express.unhandled' });
    console.error('Unhandled request error:', err instanceof Error ? err.message : err);
    res.status(500).json({ message: 'Internal server error' });
  });

  return app;
}
