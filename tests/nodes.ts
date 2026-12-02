import { spawn, type ChildProcess } from 'node:child_process';
import crypto from 'node:crypto';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { mkdtempSync, rmSync } from 'node:fs';
import { openDb } from './sqlite';

/**
 * Nodes with an exact environment, and a configurable fake OIDC provider (RS256 or EdDSA, any claims, odd
 * endpoint paths, refresh failures, back-channel logout tokens). The provider is the only mock: it is the edge
 * this project does not own. Everything the server reads from its environment is cleared first, so nothing leaks
 * in from the shell that runs the tests.
 */

const ROOT = path.join(__dirname, '..');
export const COOKIE = '__Host-exo_vpn';
export const PANEL_DOMAIN = 'panel.example.test';

// Env names the server reads; the parent's values must never leak into a test instance.
const OWN_ENV = [
  'ADMIN_USERNAME', 'ADMIN_PASSWORD', 'LOCAL_LOGIN', 'TRUST_PROXY', 'DOMAIN', 'SESSION_SECRET',
  'OIDC_ISSUER', 'OIDC_CLIENT_ID', 'OIDC_CLIENT_SECRET', 'OIDC_REDIRECT_URI', 'OIDC_ID_TOKEN_ALG',
  'OIDC_ROLE_CLAIM', 'OIDC_ADMIN_VALUES', 'OIDC_DEFAULT_STATUS', 'OIDC_SCOPES', 'EXTENSIONS_DIR', 'DECOY_PAGE_FILE', 'REALITY_SELF_HOST', 'REALITY_SELF_PORT',
  'XRAY_API_ADDR', 'DB_DIR', 'WG_CONF_DIR', 'XRAY_CONF_DIR', 'PORT', 'HOST_ADDRESSES', 'HOST_OPEN_PORTS', 'WG_HOST'
];

export type Env = Record<string, string | undefined>;

export interface Node {
  baseUrl: string;
  /** What the server accepts as Origin on a state-changing request. */
  origin: string;
  dir: string;
  dbDir: string;
  wgDir: string;
  xrayDir: string;
  dbPath: string;
  /** stdout+stderr of the current process only. */
  log(): string;
  /** The env this node was started with (no secrets of the parent). */
  env: Env;
  stop(): Promise<void>;
  /** Kill the process and start it again on the same directories. */
  restart(over?: Env): Promise<void>;
}

async function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const probe = net.createServer();
    probe.once('error', reject);
    probe.listen(0, '127.0.0.1', () => {
      const a = probe.address();
      if (!a || typeof a === 'string') return probe.close(() => reject(new Error('no port')));
      probe.close(() => resolve(a.port));
    });
  });
}

function buildEnv(dir: string, port: number, over: Env): Env {
  const env: Env = { ...process.env };
  for (const k of OWN_ENV) delete env[k];
  Object.assign(env, {
    PORT: String(port),
    DB_DIR: path.join(dir, 'db'),
    WG_CONF_DIR: path.join(dir, 'wg'),
    XRAY_CONF_DIR: path.join(dir, 'xray'),
    SESSION_SECRET: 'test-session-secret-0123456789abcdef',
    NODE_ENV: 'test'
  });
  for (const [k, v] of Object.entries(over)) {
    if (v === undefined) delete env[k];
    else env[k] = v;
  }
  return env;
}

function spawnNode(env: Env, umask?: string): { child: ChildProcess; out: { text: string } } {
  const script = path.join(ROOT, 'dist/backend/index.js');
  const child = umask
    ? spawn('sh', ['-c', `umask ${umask}; exec "$0" "$@"`, process.execPath, script], { cwd: ROOT, env: env as NodeJS.ProcessEnv, stdio: ['ignore', 'pipe', 'pipe'] })
    : spawn(process.execPath, [script], { cwd: ROOT, env: env as NodeJS.ProcessEnv, stdio: ['ignore', 'pipe', 'pipe'] });
  const out = { text: '' };
  child.stdout?.on('data', (d) => (out.text += d));
  child.stderr?.on('data', (d) => (out.text += d));
  return { child, out };
}

async function waitReady(child: ChildProcess, out: { text: string }, baseUrl: string): Promise<void> {
  const deadline = Date.now() + 30_000;
  for (;;) {
    if (child.exitCode !== null) throw new Error(`server exited early (code ${child.exitCode}):\n${out.text}`);
    try {
      const res = await fetch(`${baseUrl}/health/live`);
      if (res.status === 200) return;
    } catch {
      // not listening yet
    }
    if (Date.now() > deadline) throw new Error(`server did not start:\n${out.text}`);
    await new Promise((r) => setTimeout(r, 120));
  }
}

const exited = (child: ChildProcess) =>
  new Promise<void>((resolve) => {
    if (child.exitCode !== null || child.signalCode !== null) return resolve();
    child.once('exit', () => resolve());
  });

/** Boots the built backend on a throwaway directory. Local login is on by default (ADMIN_PASSWORD unset: generated). */
export async function boot(over: Env = {}, opts: { umask?: string; dir?: string } = {}): Promise<Node> {
  const dir = opts.dir ?? mkdtempSync(path.join(os.tmpdir(), 'exo-vpn-node-'));
  let port = await freePort();
  let env = buildEnv(dir, port, over);
  let current = spawnNode(env, opts.umask);

  const node: Node = {
    baseUrl: `http://127.0.0.1:${port}`,
    origin: '',
    dir,
    dbDir: path.join(dir, 'db'),
    wgDir: path.join(dir, 'wg'),
    xrayDir: path.join(dir, 'xray'),
    dbPath: path.join(dir, 'db', 'wg_manager.sqlite'),
    env,
    log: () => current.out.text,
    async stop() {
      if (current.child.exitCode === null) current.child.kill('SIGKILL');
      await exited(current.child);
      rmSync(dir, { recursive: true, force: true });
    },
    async restart(extra: Env = {}) {
      if (current.child.exitCode === null) current.child.kill('SIGKILL');
      await exited(current.child);
      over = { ...over, ...extra };
      port = await freePort();
      env = buildEnv(dir, port, over);
      node.env = env;
      current = spawnNode(env, opts.umask);
      node.baseUrl = `http://127.0.0.1:${port}`;
      node.origin = env.DOMAIN ? `https://${env.DOMAIN}` : node.baseUrl;
      await waitReady(current.child, current.out, node.baseUrl);
    }
  };
  node.origin = env.DOMAIN ? `https://${env.DOMAIN}` : node.baseUrl;
  try {
    await waitReady(current.child, current.out, node.baseUrl);
  } catch (err) {
    current.child.kill('SIGKILL');
    await exited(current.child);
    rmSync(dir, { recursive: true, force: true });
    throw err;
  }
  return node;
}

/** Starts the server expecting it to refuse; returns its exit code (null: it started and had to be killed). */
export async function bootRefused(over: Env = {}): Promise<{ code: number | null; output: string }> {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'exo-vpn-node-refuse-'));
  const port = await freePort();
  const env = buildEnv(dir, port, over);
  const { child, out } = spawnNode(env);
  const baseUrl = `http://127.0.0.1:${port}`;
  const deadline = Date.now() + 12_000;
  let started = false;
  while (child.exitCode === null && Date.now() < deadline) {
    try {
      const res = await fetch(`${baseUrl}/health/live`);
      if (res.status === 200) {
        started = true;
        break;
      }
    } catch {
      // not yet
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  const code = child.exitCode;
  if (child.exitCode === null) child.kill('SIGKILL');
  await exited(child);
  rmSync(dir, { recursive: true, force: true });
  return { code: started ? null : code, output: out.text };
}

export const sha256 = (s: string) => crypto.createHash('sha256').update(s).digest('hex');

// -- database ------------------------------------------------------------------------------------

export async function dbAll<T = any>(node: Node, sql: string, params: unknown[] = []): Promise<T[]> {
  const db = openDb(node.dbPath);
  try {
    return db.all<T>(sql, params);
  } finally {
    db.close();
  }
}

export async function dbRun(node: Node, sql: string, params: unknown[] = []): Promise<void> {
  const db = openDb(node.dbPath);
  try {
    db.run(sql, params);
  } finally {
    db.close();
  }
}

let handle = 0;

/** A plain approved account with a session, inserted straight into the DB (sign-in itself is covered elsewhere). */
export async function seedUser(
  node: Node,
  opts: { username?: string; role?: 'admin' | 'user'; status?: string; email?: string } = {}
): Promise<{ id: string; token: string; username: string }> {
  const id = crypto.randomUUID();
  const username = opts.username ?? `pguser${++handle}-${crypto.randomBytes(3).toString('hex')}`;
  const token = crypto.randomBytes(32).toString('base64url');
  const now = Math.floor(Date.now() / 1000);
  await dbRun(
    node,
    "INSERT INTO users (id, username, password_hash, role, status, email, auth) VALUES (?, ?, '!', ?, ?, ?, 'oidc')",
    [id, username, opts.role ?? 'user', opts.status ?? 'approved', opts.email ?? `${username}@example.test`]
  );
  await dbRun(
    node,
    'INSERT INTO sessions (id, token_hash, user_id, created_at, expires_at, checked_at, next_check_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
    [crypto.randomUUID(), sha256(token), id, now, now + 3600, now, now + 3600]
  );
  return { id, token, username };
}

/** Makes the session for `token` due for a provider re-check on its next request. */
export const dueNow = (node: Node, token: string) =>
  dbRun(node, 'UPDATE sessions SET next_check_at = 0 WHERE token_hash = ?', [sha256(token)]);

export async function sessionUserId(node: Node, token: string): Promise<string | null> {
  const rows = await dbAll<{ user_id: string }>(node, 'SELECT user_id FROM sessions WHERE token_hash = ?', [sha256(token)]);
  return rows[0]?.user_id ?? null;
}

// -- HTTP ----------------------------------------------------------------------------------------

export interface Reply<T = any> {
  status: number;
  body: T;
  headers: Headers;
  setCookie: string[];
}

export async function http_(
  node: Node,
  method: string,
  url: string,
  opts: { token?: string; body?: unknown; origin?: string | null; headers?: Record<string, string> } = {}
): Promise<Reply> {
  const headers: Record<string, string> = { ...(opts.headers ?? {}) };
  if (opts.token) headers.Cookie = `${COOKIE}=${opts.token}`;
  const origin = opts.origin === undefined ? node.origin : opts.origin;
  if (origin !== null) headers.Origin = origin;
  if (opts.body !== undefined) headers['Content-Type'] = 'application/json';
  const res = await fetch(`${node.baseUrl}${url}`, {
    method,
    headers,
    redirect: 'manual',
    body: opts.body === undefined ? undefined : JSON.stringify(opts.body)
  });
  const text = await res.text();
  let body: any = text;
  try {
    body = JSON.parse(text);
  } catch {
    // plain text (configs)
  }
  return { status: res.status, body, headers: res.headers, setCookie: res.headers.getSetCookie() };
}

export const api = http_;

export function cookieValue(setCookie: string[], name = COOKIE): string | null {
  for (const c of setCookie) {
    if (c.startsWith(`${name}=`)) {
      const v = c.split(';')[0]!.slice(name.length + 1);
      return v === '' ? null : v;
    }
  }
  return null;
}

export const me = (node: Node, token: string) => http_(node, 'GET', '/api/auth/me', { token });

export async function localLogin(
  node: Node,
  username: string,
  password: string,
  opts: { origin?: string | null; headers?: Record<string, string> } = {}
): Promise<Reply & { token: string | null }> {
  const r = await http_(node, 'POST', '/api/auth/local', { body: { username, password }, origin: opts.origin, headers: opts.headers });
  return { ...r, token: cookieValue(r.setCookie) };
}

/** Signs in as the local admin with a known password and returns the session token; throws if it does not work. */
export async function adminToken(node: Node, password: string, username = 'admin'): Promise<{ token: string; id: string }> {
  const r = await localLogin(node, username, password);
  if (r.status !== 200 || !r.token) throw new Error(`local sign-in failed (${r.status}): ${JSON.stringify(r.body)}\n${node.log()}`);
  const user = (await me(node, r.token)).body?.user ?? r.body?.user;
  return { token: r.token, id: user?.id ?? (await sessionUserId(node, r.token))! };
}

/** GET with an arbitrary Host header (fetch will not set one). */
export function rawRequest(
  node: Node,
  p: string,
  opts: { host?: string; method?: string } = {}
): Promise<{ status: number; body: string; headers: http.IncomingHttpHeaders }> {
  return new Promise((resolve, reject) => {
    const url = new URL(node.baseUrl);
    const req = http.request(
      { host: url.hostname, port: url.port, path: p, method: opts.method ?? 'GET', headers: opts.host ? { Host: opts.host } : {} },
      (res) => {
        let body = '';
        res.on('data', (d) => (body += d));
        res.on('end', () => resolve({ status: res.statusCode ?? 0, body, headers: res.headers }));
      }
    );
    req.on('error', reject);
    req.end();
  });
}

/**
 * The generated password of a first-start banner (or of the reset script): the 24-character token on a
 * line that mentions "password". The banner layout is the implementer's; this is the assumption.
 */
export function passwordFromOutput(out: string): string | null {
  const strip = (t: string) => t.replace(/^[|║│┃*#"'`<[(]+|[|║│┃*#"'`>\])]+$/g, '');
  const seen: string[] = [];
  for (const line of out.split('\n')) {
    if (!/password/i.test(line)) continue;
    for (const raw of line.split(/\s+/)) {
      const t = strip(raw);
      if (t.length === 24 && !/^[a-z]+$/i.test(t)) seen.push(t);
    }
  }
  return seen[seen.length - 1] ?? null;
}

// -- fake OIDC provider --------------------------------------------------------------------------

export interface Provider {
  url: string;
  clientId: string;
  clientSecret: string;
  alg: 'RS256' | 'EdDSA';
  sub: string;
  email: string;
  emailVerified: boolean;
  /** Extra id-token claims, e.g. { level: 'owner' }. */
  claims: Record<string, unknown>;
  /** How the next refresh grants are answered. */
  refresh: 'ok' | 'invalid_grant';
  /** Drop every connection (provider unreachable). */
  down: boolean;
  /** Set from the authorize redirect by oidcSignIn. */
  nonce: string | null;
  challenge: string | null;
  /** When set, the token endpoint insists on this redirect_uri. */
  expectRedirect: string | null;
  refreshCalls: number;
  /** Sign a back-channel logout token. `forge` signs with a key the server never saw (same kid). */
  logoutToken(over?: Record<string, unknown>, opts?: { forge?: boolean; typ?: string }): string;
  stop(): Promise<void>;
}

const b64 = (v: unknown) => Buffer.from(JSON.stringify(v)).toString('base64url');

export async function startProvider(
  opts: { alg?: 'RS256' | 'EdDSA'; clientId?: string; clientSecret?: string; trailingSlash?: boolean } = {}
): Promise<Provider> {
  const alg = opts.alg ?? 'RS256';
  const clientId = opts.clientId ?? 'exo-vpn-test';
  const clientSecret = opts.clientSecret ?? 'not-a-real-client-secret';
  const gen = () =>
    alg === 'RS256' ? crypto.generateKeyPairSync('rsa', { modulusLength: 2048 }) : crypto.generateKeyPairSync('ed25519');
  const real = gen();
  const rogue = gen();
  const jwk = { ...real.publicKey.export({ format: 'jwk' }), kid: 'k1', alg, use: 'sig' };

  const signWith = (key: crypto.KeyObject, payload: Record<string, unknown>, typ = 'JWT') => {
    const data = `${b64({ alg, kid: 'k1', typ })}.${b64(payload)}`;
    const sig = alg === 'RS256' ? crypto.sign('sha256', Buffer.from(data), key) : crypto.sign(null, Buffer.from(data), key);
    return `${data}.${sig.toString('base64url')}`;
  };

  const valid = new Set<string>();
  // Some providers (Auth0) publish their issuer with a trailing slash; it is part of the identifier.
  const issuer = () => p.url + (opts.trailingSlash ? '/' : '');
  const p: Provider = {
    url: '',
    clientId,
    clientSecret,
    alg,
    sub: crypto.randomUUID(),
    email: `person-${crypto.randomBytes(3).toString('hex')}@example.test`,
    emailVerified: true,
    claims: {},
    refresh: 'ok',
    down: false,
    nonce: null,
    challenge: null,
    expectRedirect: null,
    refreshCalls: 0,
    logoutToken(over = {}, o: { forge?: boolean; typ?: string } = {}) {
      const now = Math.floor(Date.now() / 1000);
      const payload: Record<string, unknown> = {
        iss: issuer(),
        aud: clientId,
        sub: p.sub,
        iat: now,
        exp: now + 120,
        jti: crypto.randomUUID(),
        events: { 'http://schemas.openid.net/event/backchannel-logout': {} },
        ...over
      };
      for (const k of Object.keys(payload)) if (payload[k] === undefined) delete payload[k];
      return signWith(o.forge ? rogue.privateKey : real.privateKey, payload, o.typ ?? 'logout+jwt');
    },
    stop: () => new Promise<void>((resolve) => { server.closeAllConnections(); server.close(() => resolve()); })
  };

  const tokens = (nonce: string | null) => {
    const now = Math.floor(Date.now() / 1000);
    const refresh = crypto.randomBytes(16).toString('hex');
    valid.add(refresh);
    return {
      token_type: 'Bearer',
      access_token: 'access',
      expires_in: 300,
      scope: 'openid email profile offline_access',
      refresh_token: refresh,
      id_token: signWith(real.privateKey, {
        iss: issuer(),
        aud: clientId,
        sub: p.sub,
        email: p.email,
        email_verified: p.emailVerified,
        name: 'Person',
        iat: now,
        exp: now + 300,
        ...p.claims,
        ...(nonce ? { nonce } : {})
      })
    };
  };

  const server = http.createServer((req, res) => {
    if (p.down) return void req.socket.destroy();
    const send = (status: number, body: unknown) => {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(body));
    };
    let raw = '';
    req.on('data', (d) => (raw += d));
    req.on('end', () => {
      const pathname = new URL(req.url ?? '/', p.url).pathname;
      if (pathname === '/.well-known/openid-configuration') {
        // Deliberately not /oidc/*: the panel must follow discovery, not guess paths.
        return send(200, {
          issuer: issuer(),
          authorization_endpoint: `${p.url}/connect/authorize`,
          token_endpoint: `${p.url}/connect/token`,
          jwks_uri: `${p.url}/connect/keys`,
          response_types_supported: ['code'],
          subject_types_supported: ['public'],
          id_token_signing_alg_values_supported: [alg],
          code_challenge_methods_supported: ['S256'],
          token_endpoint_auth_methods_supported: ['client_secret_post', 'client_secret_basic'],
          backchannel_logout_supported: true
        });
      }
      if (pathname === '/connect/keys') return send(200, { keys: [jwk] });
      if (pathname === '/connect/token' && req.method === 'POST') {
        const form = new URLSearchParams(raw);
        let id = form.get('client_id');
        let secret = form.get('client_secret');
        const basic = req.headers.authorization?.match(/^Basic (.+)$/i);
        if (basic) {
          const [i, s] = Buffer.from(basic[1]!, 'base64').toString().split(':');
          id = decodeURIComponent(i ?? '');
          secret = decodeURIComponent(s ?? '');
        }
        if (id !== clientId || secret !== clientSecret) return send(401, { error: 'invalid_client' });
        const grant = form.get('grant_type');
        if (grant === 'authorization_code') {
          if (p.expectRedirect && form.get('redirect_uri') !== p.expectRedirect) return send(400, { error: 'invalid_grant', error_description: 'redirect_uri' });
          if (p.challenge) {
            const verifier = form.get('code_verifier') ?? '';
            const want = crypto.createHash('sha256').update(verifier).digest('base64url');
            if (want !== p.challenge) return send(400, { error: 'invalid_grant', error_description: 'pkce' });
          }
          return send(200, tokens(p.nonce));
        }
        if (grant === 'refresh_token') {
          p.refreshCalls += 1;
          const t = form.get('refresh_token') ?? '';
          if (p.refresh === 'invalid_grant' || !valid.has(t)) return send(400, { error: 'invalid_grant' });
          valid.delete(t);
          return send(200, tokens(null));
        }
        return send(400, { error: 'unsupported_grant_type' });
      }
      send(404, { error: 'not_found' });
    });
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  // A failed boot must not leave this listener holding the test process open.
  server.unref();
  const a = server.address();
  if (!a || typeof a === 'string') throw new Error('provider did not bind');
  p.url = `http://127.0.0.1:${a.port}`;
  return p;
}

export function oidcEnv(p: Provider, over: Env = {}): Env {
  return {
    OIDC_ISSUER: p.url,
    OIDC_CLIENT_ID: p.clientId,
    OIDC_CLIENT_SECRET: p.clientSecret,
    DOMAIN: PANEL_DOMAIN,
    ...over
  };
}

/** start -> (provider) -> callback. Returns what the browser would see. */
export async function oidcSignIn(
  node: Node,
  p: Provider,
  opts: { callbackPath?: string; state?: string; cookies?: string } = {}
): Promise<{
  authorize: URL;
  startStatus: number;
  status: number;
  location: string;
  setCookie: string[];
  token: string | null;
}> {
  const start = await fetch(`${node.baseUrl}/api/auth/oidc/start`, { redirect: 'manual' });
  const authorize = new URL(start.headers.get('location') ?? 'http://invalid.invalid/');
  p.nonce = authorize.searchParams.get('nonce');
  p.challenge = authorize.searchParams.get('code_challenge');
  if (!p.expectRedirect) p.expectRedirect = authorize.searchParams.get('redirect_uri');
  const flow = start.headers.getSetCookie().map((c) => c.split(';')[0]).join('; ');
  const redirectUri = authorize.searchParams.get('redirect_uri') ?? `${node.origin}/api/auth/oidc/callback`;
  const callbackPath = opts.callbackPath ?? new URL(redirectUri).pathname;
  const state = opts.state ?? authorize.searchParams.get('state') ?? '';
  const back = await fetch(`${node.baseUrl}${callbackPath}?code=c&state=${encodeURIComponent(state)}`, {
    redirect: 'manual',
    headers: { Cookie: opts.cookies ?? flow }
  });
  const setCookie = back.headers.getSetCookie();
  return {
    authorize,
    startStatus: start.status,
    status: back.status,
    location: back.headers.get('location') ?? '',
    setCookie,
    token: cookieValue(setCookie)
  };
}

export async function postLogout(node: Node, logoutToken: string): Promise<number> {
  const res = await fetch(`${node.baseUrl}/api/auth/oidc/backchannel-logout`, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ logout_token: logoutToken })
  });
  await res.text();
  return res.status;
}
