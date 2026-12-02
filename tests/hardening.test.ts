import { after, before, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  adminToken, boot, dbAll, dueNow, http_, localLogin, me, oidcEnv, oidcSignIn, postLogout, seedUser, sha256,
  startProvider, type Node, type Provider
} from './nodes';

const PW = 'correct-horse-battery-1';
const DIST = path.join(__dirname, '..', 'dist', 'backend');

describe('the live route table', () => {
  let app: Node;
  before(async () => { app = await boot({ ADMIN_PASSWORD: PW }); });
  after(async () => { await app.stop(); });

  test('every /api route the app registers answers 401 without a session unless it is on the public list', { timeout: 90000 }, async () => {
    // The app is built in a child with the node's own environment and its router stack is walked, nested routers too.
    const script = `
      const { loadConfig } = require(${JSON.stringify(path.join(DIST, 'config.js'))});
      const { createApp } = require(${JSON.stringify(path.join(DIST, 'app.js'))});
      const { setupTelemetry } = require(${JSON.stringify(path.join(DIST, 'telemetry.js'))});
      (async () => {
        const app = await createApp(loadConfig(), setupTelemetry({ dsn: undefined, version: 'test' }), null);
        const routes = [];
        const walk = (stack) => { for (const layer of stack) {
          if (layer.route) for (const m of Object.keys(layer.route.methods)) routes.push([m.toUpperCase(), layer.route.path]);
          else if (layer.handle && Array.isArray(layer.handle.stack)) walk(layer.handle.stack);
        } };
        walk(app.router.stack);
        process.stdout.write('\\n@@routes ' + JSON.stringify(routes));
        process.exit(0);
      })();`;
    const out = execFileSync(process.execPath, ['-e', script], { env: app.env as NodeJS.ProcessEnv, encoding: 'utf-8' });
    const routes = JSON.parse(out.slice(out.lastIndexOf('@@routes ') + 9)) as [string, string][];
    const api = routes.filter(([, p]) => typeof p === 'string' && p.startsWith('/api/'));
    assert.ok(api.length >= 13, `only ${api.length} /api routes found: ${JSON.stringify(routes)}`);
    const PUBLIC = new Set(['GET /api/auth/config', 'POST /api/auth/local', 'POST /api/auth/logout']);
    const leaks: string[] = [];
    for (const [method, route] of api) {
      if (PUBLIC.has(`${method} ${route}`)) continue;
      const url = route.replace(/:[A-Za-z_]+/g, '00000000-0000-4000-8000-000000000000');
      const r = await http_(app, method, url, { body: method === 'GET' || method === 'DELETE' ? undefined : {} });
      if (r.status !== 401) leaks.push(`${method} ${route} -> ${r.status}`);
    }
    assert.deepEqual(leaks, []);
  });
});

describe('sign-in attempts are limited however they arrive', () => {
  let app: Node;
  before(async () => { app = await boot({ ADMIN_PASSWORD: PW, TRUST_PROXY: '1' }); });
  after(async () => { await app.stop(); });

  test('20 parallel wrong passwords from one address get at most 5 answers of 401', { timeout: 90000 }, async () => {
    const headers = { 'X-Forwarded-For': '203.0.113.7' };
    const replies = await Promise.all(Array.from({ length: 20 }, () => localLogin(app, 'admin', 'wrong-password-123', { headers })));
    const codes = replies.map((r) => r.status);
    assert.ok(codes.filter((c) => c === 401).length <= 5, codes.join(','));
    assert.equal(codes.filter((c) => c === 429).length + codes.filter((c) => c === 401).length, 20, codes.join(','));
  });

  test('IPv6 clients are counted by their /64', { timeout: 90000 }, async () => {
    for (let i = 1; i <= 5; i++) {
      const r = await localLogin(app, 'admin', 'wrong-password-123', { headers: { 'X-Forwarded-For': `2001:db8:0:5::${i}` } });
      assert.equal(r.status, 401);
    }
    const same = await localLogin(app, 'admin', PW, { headers: { 'X-Forwarded-For': '2001:db8:0:5:ffff:1:2:3' } });
    assert.equal(same.status, 429, 'another address in the same /64 is not limited');
    const other = await localLogin(app, 'admin', PW, { headers: { 'X-Forwarded-For': '2001:db8:0:6::1' } });
    assert.equal(other.status, 200, 'an address in another /64 is limited too');
  });
});

describe('turning a sign-in method off ends its sessions', () => {
  let app: Node;
  let provider: Provider;
  before(async () => {
    provider = await startProvider();
    app = await boot(oidcEnv(provider, { ADMIN_PASSWORD: PW }));
  });
  after(async () => { await app.stop(); await provider.stop(); });

  test('local sessions end with LOCAL_LOGIN=false, OIDC sessions end when OIDC is removed', { timeout: 120000 }, async () => {
    const local = await adminToken(app, PW);
    const person = await seedUser(app);
    await app.restart({ LOCAL_LOGIN: 'false' });
    assert.equal((await me(app, local.token)).status, 401, 'the local session outlived LOCAL_LOGIN=false');
    assert.equal((await me(app, person.token)).status, 200, 'an OIDC session ended although OIDC stayed on');
    await app.restart({ LOCAL_LOGIN: undefined, OIDC_ISSUER: undefined, OIDC_CLIENT_ID: undefined, OIDC_CLIENT_SECRET: undefined });
    assert.equal((await me(app, person.token)).status, 401, 'the OIDC session outlived OIDC being turned off');
  });
});

describe('a provider whose issuer ends with a slash', () => {
  let app: Node;
  let provider: Provider;
  before(async () => {
    provider = await startProvider({ trailingSlash: true });
    app = await boot(oidcEnv(provider, { OIDC_ISSUER: `${provider.url}/`, OIDC_DEFAULT_STATUS: 'approved' }));
  });
  after(async () => { await app.stop(); await provider.stop(); });

  test('the session survives its re-check and a back-channel logout ends it', { timeout: 90000 }, async () => {
    const signIn = await oidcSignIn(app, provider);
    assert.ok(signIn.token, `no session: ${signIn.location}\n${app.log()}`);
    await dueNow(app, signIn.token!);
    assert.equal((await me(app, signIn.token!)).status, 200, 'the re-check refused the provider\'s own issuer');
    assert.equal(await postLogout(app, provider.logoutToken()), 200);
    assert.equal((await me(app, signIn.token!)).status, 401);
  });
});

describe('the dns setting', () => {
  let app: Node;
  before(async () => { app = await boot({ ADMIN_PASSWORD: PW }); });
  after(async () => { await app.stop(); });

  test('a newline inside the list is refused, spaces around commas are not', { timeout: 90000 }, async () => {
    const { token } = await adminToken(app, PW);
    assert.equal((await http_(app, 'PUT', '/api/settings', { token, body: { dns: '1.1.1.1\n,8.8.8.8' } })).status, 400);
    assert.equal((await http_(app, 'PUT', '/api/settings', { token, body: { dns: '1.1.1.1 , 8.8.8.8' } })).status, 200);
  });
});

describe('erasing a person', () => {
  let app: Node;
  before(async () => { app = await boot({ ADMIN_PASSWORD: PW }); });
  after(async () => { await app.stop(); });

  test('takes their devices out of wg0.conf and Xray\'s config', { timeout: 90000 }, async () => {
    const admin = await adminToken(app, PW);
    const person = await seedUser(app);
    for (const protocol of ['wg', 'vless']) {
      const made = await http_(app, 'POST', '/api/peers', { token: person.token, body: { name: `${protocol}-phone`, protocol } });
      assert.equal(made.status, 201, JSON.stringify(made.body));
    }
    const [keys] = await dbAll<{ pub: string; uuid: string }>(
      app,
      "SELECT max(public_key) pub, max(xray_uuid) uuid FROM peers WHERE user_id = ?",
      [person.id]
    );
    const wg = () => readFileSync(path.join(app.wgDir, 'wg0.conf'), 'utf-8');
    const xray = () => readFileSync(path.join(app.xrayDir, 'config.json'), 'utf-8');
    assert.ok(wg().includes(keys!.pub) && xray().includes(keys!.uuid), 'the devices never reached the planes');
    assert.equal((await http_(app, 'DELETE', `/api/admin/users/${person.id}`, { token: admin.token })).status, 200);
    assert.ok(!wg().includes(keys!.pub), 'the WireGuard peer is still in wg0.conf');
    assert.ok(!xray().includes(keys!.uuid), 'the VLESS client is still in config.json');
  });
});

describe('a database created by the version before generic OIDC', () => {
  let app: Node;
  let provider: Provider;
  const token = 'old-session-token-0123456789';
  before(async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'exo-vpn-old-'));
    mkdirSync(path.join(dir, 'db'));
    const old = new DatabaseSync(path.join(dir, 'db', 'wg_manager.sqlite'));
    const now = Math.floor(Date.now() / 1000);
    old.exec(`
      CREATE TABLE users (id TEXT PRIMARY KEY, username TEXT UNIQUE NOT NULL, password_hash TEXT NOT NULL,
        role TEXT NOT NULL CHECK(role IN ('admin','user')), status TEXT NOT NULL CHECK(status IN ('pending','approved','rejected')),
        created_at TEXT DEFAULT CURRENT_TIMESTAMP, email TEXT, exo_sub TEXT, sessions_valid_after INTEGER NOT NULL DEFAULT 0);
      CREATE UNIQUE INDEX ux_users_exo_sub ON users (exo_sub) WHERE exo_sub IS NOT NULL;
      CREATE UNIQUE INDEX ux_users_email ON users (lower(email)) WHERE email IS NOT NULL;
      CREATE TABLE sessions (id TEXT PRIMARY KEY, token_hash TEXT UNIQUE NOT NULL, user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        refresh_token TEXT, created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL, checked_at INTEGER NOT NULL, next_check_at INTEGER NOT NULL);
      INSERT INTO users (id, username, password_hash, role, status, email, exo_sub)
        VALUES ('u1', 'owner', '$2b$10$abcdefghijklmnopqrstuuABCDEFGHIJKLMNOPQRSTUVWXYZ01234', 'admin', 'approved', NULL, 'sub-1');
    `);
    old.prepare('INSERT INTO sessions VALUES (?, ?, ?, NULL, ?, ?, ?, ?)').run('s1', sha256(token), 'u1', now, now + 3600, now, now + 3600);
    old.close();
    provider = await startProvider();
    app = await boot(oidcEnv(provider), { dir });
  });
  after(async () => { await app.stop(); await provider.stop(); });

  test('keeps the subject, the session and the role, and drops the unused password hash', { timeout: 90000 }, async () => {
    const [row] = await dbAll(app, 'SELECT oidc_sub, auth, role, password_hash FROM users WHERE id = ?', ['u1']);
    assert.deepEqual({ ...row }, { oidc_sub: 'sub-1', auth: 'oidc', role: 'admin', password_hash: '!' });
    const indexes = (await dbAll<{ name: string }>(app, "SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'users'")).map((r) => r.name);
    assert.ok(indexes.includes('ux_users_oidc_sub') && !indexes.includes('ux_users_exo_sub'), indexes.join(','));
    const who = await me(app, token);
    assert.equal(who.status, 200, JSON.stringify(who.body));
    assert.equal(who.body.user.role, 'admin');
  });
});
