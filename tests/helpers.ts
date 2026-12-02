import { spawn, type ChildProcess } from 'node:child_process';
import crypto from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { openDb } from './sqlite';

/**
 * Boots a real instance of the backend against a throwaway database.
 *
 * These are integration tests on purpose. Almost everything worth protecting
 * here -- that a ban takes effect on the next request, that two concurrent
 * creates cannot collide, that a settings write reaches the right plane --
 * lives in the interaction between the routes, the database and the two
 * managers, not inside any one function. Mocking that out would leave the
 * tests passing while the node broke.
 *
 * Without `wg` and `xray` on PATH both managers fall into their mock mode, so
 * nothing here touches a real interface or spawns a proxy.
 */

const ROOT = path.join(__dirname, '..');

export const SESSION_COOKIE = '__Host-exo_vpn';

export interface Instance {
  baseUrl: string;
  /** What the server accepts as Origin on a state-changing request. */
  origin: string;
  /** The SQLite file this instance is running against. */
  dbPath: string;
  stop(): Promise<void>;
  /** Everything the server has written to stdout/stderr so far. */
  log(): string;
}

async function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const probe = net.createServer();
    probe.once('error', reject);
    probe.listen(0, '127.0.0.1', () => {
      const address = probe.address();
      if (typeof address === 'string' || address === null) {
        probe.close(() => reject(new Error('could not resolve a free port')));
        return;
      }
      const { port } = address;
      probe.close(() => resolve(port));
    });
  });
}

export async function startServer(env: Record<string, string> = {}): Promise<Instance> {
  const port = await freePort();
  const dir = mkdtempSync(path.join(os.tmpdir(), 'exo-vpn-test-'));
  const dbDir = path.join(dir, 'db');

  // The built output, not the sources: `npm test` builds first, so the tests
  // exercise exactly what gets deployed. Running tsx here would also mean
  // nesting npx inside npx, which hangs.
  const child: ChildProcess = spawn(
    process.execPath,
    [path.join(ROOT, 'dist/backend/index.js')],
    {
      cwd: ROOT,
      env: {
        ...process.env,
        PORT: String(port),
        DB_DIR: dbDir,
        WG_CONF_DIR: path.join(dir, 'wg'),
        XRAY_CONF_DIR: path.join(dir, 'xray'),
        SESSION_SECRET: 'test-session-secret-not-a-real-key-0123456789',
        // Not 'production': a plain-http test issuer is refused there.
        NODE_ENV: 'test',
        ...env
      },
      stdio: ['ignore', 'pipe', 'pipe']
    }
  );

  let output = '';
  child.stdout?.on('data', (d) => (output += d));
  child.stderr?.on('data', (d) => (output += d));

  const baseUrl = `http://127.0.0.1:${port}`;

  // The server opens its socket only after migrations and both planes settle,
  // so polling the socket is the honest readiness signal.
  const deadline = Date.now() + 30_000;
  for (;;) {
    if (child.exitCode !== null) {
      throw new Error(`server exited early (code ${child.exitCode}):\n${output}`);
    }
    try {
      const res = await fetch(`${baseUrl}/api/auth/me`);
      if (res.status === 401) break;
    } catch {
      // not listening yet
    }
    if (Date.now() > deadline) throw new Error(`server did not start:\n${output}`);
    await new Promise((r) => setTimeout(r, 150));
  }

  return {
    baseUrl,
    origin: env.DOMAIN ? `https://${env.DOMAIN}` : baseUrl,
    dbPath: path.join(dbDir, 'wg_manager.sqlite'),
    log: () => output,
    async stop() {
      await new Promise<void>((resolve) => {
        if (child.exitCode !== null) return resolve();
        child.once('exit', () => resolve());
        child.kill('SIGKILL');
      });
      rmSync(dir, { recursive: true, force: true });
    }
  };
}

export interface Response<T = any> {
  status: number;
  body: T;
}

/** Thin request helper: never throws on a non-2xx, so tests can assert on it. */
export async function call<T = any>(
  instance: Instance,
  method: string,
  path: string,
  options: { token?: string; body?: unknown; origin?: string | null } = {}
): Promise<Response<T>> {
  const headers: Record<string, string> = {};
  if (options.token) headers.Cookie = `${SESSION_COOKIE}=${options.token}`;
  const origin = options.origin === undefined ? instance.origin : options.origin;
  if (origin !== null) headers.Origin = origin;
  if (options.body !== undefined) headers['Content-Type'] = 'application/json';

  const res = await fetch(`${instance.baseUrl}${path}`, {
    method,
    headers,
    body: options.body === undefined ? undefined : JSON.stringify(options.body)
  });

  const text = await res.text();
  let body: any = text;
  try {
    body = JSON.parse(text);
  } catch {
    // Config downloads come back as plain text.
  }
  return { status: res.status, body };
}

let handle = 0;

export async function withDb<T>(instance: Instance, work: (run: (sql: string, params?: unknown[]) => Promise<void>, get: <R>(sql: string, params?: unknown[]) => Promise<R>) => Promise<T>): Promise<T> {
  const db = openDb(instance.dbPath);
  try {
    return await work(async (sql, params) => db.run(sql, params), async (sql, params) => db.get(sql, params));
  } finally {
    db.close();
  }
}

/**
 * Creates an account and a session straight in the instance's database; `token` is the session cookie value.
 * Sign-in itself is covered end to end elsewhere (local form, tests/issuer.ts for OIDC); here the row stands in
 * for its result. The first account registered this way on a fresh database is an admin.
 */
export async function register(
  instance: Instance,
  username = `user${++handle}`,
  role?: 'admin' | 'user'
): Promise<{ token: string; id: string; username: string }> {
  const id = crypto.randomUUID();
  const token = crypto.randomBytes(32).toString('base64url');
  const now = Math.floor(Date.now() / 1000);
  await withDb(instance, async (run, get) => {
    const resolved = role ?? ((await get<{ n: number }>("SELECT count(*) AS n FROM users WHERE auth != 'local'")).n === 0 ? 'admin' : 'user');
    await run(
      "INSERT INTO users (id, username, password_hash, role, status, email) VALUES (?, ?, '!', ?, 'approved', ?)",
      [id, username, resolved, `${username}@example.test`]
    );
    await run(
      `INSERT INTO sessions (id, token_hash, user_id, created_at, expires_at, checked_at, next_check_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
      [crypto.randomUUID(), crypto.createHash('sha256').update(token).digest('hex'), id, now, now + 3600, now, now + 3600]
    );
  });
  return { token, id, username };
}

/**
 * A fresh instance whose first account -- the node owner, and therefore the
 * only admin -- is already registered.
 *
 * "First account owns the node" is a real product rule, which makes an
 * instance shared across tests a trap: the second test's "admin" is a plain
 * user, and every admin assertion after it fails for a reason that has nothing
 * to do with what is being tested. A server per describe block costs a few
 * seconds and removes the whole class of confusion.
 */
export async function startWithAdmin(
  env: Record<string, string> = {}
): Promise<{ app: Instance; admin: { token: string; id: string; username: string } }> {
  const app = await startServer(env);
  const admin = await register(app, 'owner');
  return { app, admin };
}
