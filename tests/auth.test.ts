import { after, before, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { SESSION_COOKIE, call, register, startServer, startWithAdmin, withDb, type Instance } from './helpers';
import { startIssuer, type FakeIssuer } from './issuer';

// A provider whose registered redirect URI has its own path, an EdDSA ID token and a `level` claim for the role.
const PROD_SHAPE = {
  LOCAL_LOGIN: 'false',
  OIDC_REDIRECT_URI: 'https://panel.example.test/api/account/callback/exo',
  OIDC_ID_TOKEN_ALG: 'EdDSA',
  OIDC_ROLE_CLAIM: 'level',
  OIDC_ADMIN_VALUES: 'owner,admin',
  OIDC_DEFAULT_STATUS: 'approved',
};

describe('OIDC sign-in with the provider down', () => {
  let app: Instance;
  before(async () => {
    // An issuer nobody listens on: discovery fails, which is exactly the "provider is down" path.
    app = await startServer({
      OIDC_ISSUER: 'http://127.0.0.1:9',
      OIDC_CLIENT_ID: 'exo-vpn',
      OIDC_CLIENT_SECRET: 'not-a-real-secret',
      ...PROD_SHAPE,
      DOMAIN: 'panel.example.test'
    });
  });
  after(async () => { await app.stop(); });

  test('there is no registration, and no local sign-in when it is turned off', async () => {
    for (const route of ['/api/auth/register', '/api/auth/login', '/api/auth/local']) {
      const res = await call(app, 'POST', route, { body: { username: 'someone', password: 'test-password' } });
      assert.equal(res.status, 404, route);
    }
  });

  test('the panel says which door it has', async () => {
    const res = await call(app, 'GET', '/api/auth/config');
    assert.deepEqual(res.body, { local: false, oidc: true });
  });

  test('sign-in with the provider down comes back to the panel with an error, not a stack trace', async () => {
    const res = await fetch(`${app.baseUrl}/api/auth/oidc/start`, { redirect: 'manual' });
    assert.equal(res.status, 302);
    assert.equal(res.headers.get('location'), '/#auth_error=unavailable');
  });

  test('a callback without the pending sign-in is refused', async () => {
    const res = await fetch(`${app.baseUrl}/api/account/callback/exo?code=x&state=y`, { redirect: 'manual' });
    assert.equal(res.status, 302);
    assert.equal(res.headers.get('location'), '/#auth_error=expired');
  });

  test('a back-channel logout the provider did not sign is refused', async () => {
    for (const body of ['logout_token=garbage', 'logout_token=a.b.c', '']) {
      const res = await fetch(`${app.baseUrl}/api/auth/oidc/backchannel-logout`, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body
      });
      assert.equal(res.status, 400, body);
    }
  });

  test('sessions started before the provider ended them stop working', async () => {
    const victim = await register(app, 'logged-out');
    assert.equal((await call(app, 'GET', '/api/auth/me', { token: victim.token })).status, 200);

    await withDb(app, (run) =>
      run('UPDATE users SET sessions_valid_after = ? WHERE id = ?', [Math.floor(Date.now() / 1000) + 60, victim.id])
    );

    assert.equal((await call(app, 'GET', '/api/auth/me', { token: victim.token })).status, 401);
  });

});

describe('the session lives in a host-only cookie and the role comes from a claim', () => {
  let app: Instance;
  let issuer: FakeIssuer;
  before(async () => {
    issuer = await startIssuer();
    app = await startServer({
      OIDC_ISSUER: issuer.url,
      OIDC_CLIENT_ID: 'exo-vpn',
      OIDC_CLIENT_SECRET: 'not-a-real-secret',
      ...PROD_SHAPE,
      DOMAIN: 'panel.example.test'
    });
  });
  after(async () => {
    await app.stop();
    await issuer.stop();
  });

  /** Runs start → (provider) → callback and returns the session cookie value. */
  async function signIn(): Promise<{ token: string; setCookie: string; location: string }> {
    const start = await fetch(`${app.baseUrl}/api/auth/oidc/start`, { redirect: 'manual' });
    assert.equal(start.status, 302);
    const authorize = new URL(start.headers.get('location')!);
    assert.match(authorize.searchParams.get('scope') ?? '', /\boffline_access\b/);
    issuer.nonce = authorize.searchParams.get('nonce');
    const flow = start.headers.getSetCookie()[0]!.split(';')[0]!;
    assert.match(flow, /^__Host-exo_vpn_flow=/);

    const back = await fetch(
      `${app.baseUrl}/api/account/callback/exo?code=c&state=${authorize.searchParams.get('state')}`,
      { redirect: 'manual', headers: { Cookie: flow } }
    );
    assert.equal(back.status, 302, app.log());
    const location = back.headers.get('location') ?? '';
    const setCookie = back.headers.getSetCookie().find((c) => c.startsWith(`${SESSION_COOKIE}=`)) ?? '';
    const token = setCookie.split(';')[0]!.slice(SESSION_COOKIE.length + 1);
    return { token, setCookie, location };
  }

  const dueNow = () => withDb(app, (run) => run('UPDATE sessions SET next_check_at = 0'));
  const me = (token: string) => call(app, 'GET', '/api/auth/me', { token });

  test('the callback sets an HttpOnly, Secure, Lax, host-only cookie and no token reaches the URL', async () => {
    issuer.level = 'owner';
    const { token, setCookie, location } = await signIn();
    assert.equal(location, '/');
    assert.doesNotMatch(location, /exo_token/);
    assert.ok(token.length >= 40);
    for (const flag of ['Path=/', 'HttpOnly', 'Secure', 'SameSite=Lax']) assert.ok(setCookie.includes(flag), flag);
    assert.doesNotMatch(setCookie, /Domain=/i);
    assert.equal((await me(token)).status, 200);
  });

  test('owner and admin levels map to admin, member to user, at every sign-in', async () => {
    issuer.level = 'owner';
    assert.equal((await me((await signIn()).token)).body.user.role, 'admin');
    issuer.level = 'member';
    assert.equal((await me((await signIn()).token)).body.user.role, 'user');
    issuer.level = 'admin';
    assert.equal((await me((await signIn()).token)).body.user.role, 'admin');
  });

  test('a re-check takes the new level from the provider', async () => {
    issuer.level = 'admin';
    const { token } = await signIn();
    assert.equal((await me(token)).body.user.role, 'admin');

    issuer.level = 'member';
    await dueNow();
    assert.equal((await me(token)).body.user.role, 'user');
    assert.equal((await call(app, 'GET', '/api/admin/users', { token })).status, 403);
  });

  test('parallel requests spend the refresh token once', async () => {
    issuer.level = 'owner';
    const { token } = await signIn();
    const reuses = issuer.reuses;
    const calls = issuer.refreshCalls;
    await dueNow();
    const answers = await Promise.all([me(token), me(token), me(token)]);
    assert.deepEqual(answers.map((a) => a.status), [200, 200, 200]);
    assert.equal(issuer.refreshCalls - calls, 1);
    assert.equal(issuer.reuses, reuses);
  });

  test('the provider refusing the refresh ends the session', async () => {
    issuer.level = 'owner';
    const { token } = await signIn();
    issuer.refuse = true;
    try {
      await dueNow();
      assert.equal((await me(token)).status, 401);
    } finally {
      issuer.refuse = false;
    }
  });

  test('a signed back-channel logout ends the sessions', async () => {
    issuer.level = 'owner';
    const { token } = await signIn();
    const logout = issuer.sign({
      iss: issuer.url,
      aud: 'exo-vpn',
      sub: issuer.sub,
      iat: Math.floor(Date.now() / 1000),
      jti: 'j1',
      events: { 'http://schemas.openid.net/event/backchannel-logout': {} }
    }, 'logout+jwt');
    const res = await fetch(`${app.baseUrl}/api/auth/oidc/backchannel-logout`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: `logout_token=${logout}`
    });
    assert.equal(res.status, 200);
    assert.equal((await me(token)).status, 401);
  });

  test('signing out drops the session and clears the cookie', async () => {
    const { token } = await signIn();
    const res = await fetch(`${app.baseUrl}/api/auth/logout`, {
      method: 'POST',
      headers: { Cookie: `${SESSION_COOKIE}=${token}`, Origin: app.origin }
    });
    assert.equal(res.status, 200);
    assert.match(res.headers.getSetCookie().join('\n'), new RegExp(`${SESSION_COOKIE}=;.*Max-Age=0`));
    assert.equal((await me(token)).status, 401);
  });
});

describe('sessions carry no authority of their own', () => {
  let app: Instance;
  let admin: { token: string; id: string };
  before(async () => { ({ app, admin } = await startWithAdmin()); });
  after(async () => { await app.stop(); });

  test('a ban takes effect on the next request, not when the session expires', async () => {
    const victim = await register(app, 'ban-victim');

    const before = await call(app, 'GET', '/api/peers', { token: victim.token });
    assert.equal(before.status, 200);

    const banned = await call(app, 'PUT', `/api/admin/users/${victim.id}`, {
      token: admin.token,
      body: { status: 'rejected' }
    });
    assert.equal(banned.status, 200);

    const after = await call(app, 'GET', '/api/peers', { token: victim.token });
    assert.equal(after.status, 403, 'a rejected account could still read its peers');
  });

  test('a role change on the row applies on the next request', async () => {
    const second = await register(app, 'demote-target', 'admin');
    assert.equal((await call(app, 'GET', '/api/admin/users', { token: second.token })).status, 200);

    await withDb(app, (run) => run("UPDATE users SET role = 'user' WHERE id = ?", [second.id]));
    assert.equal((await call(app, 'GET', '/api/admin/users', { token: second.token })).status, 403);
  });

  test('a deleted account cannot keep using its session', async () => {
    const doomed = await register(app, 'delete-target');

    await call(app, 'DELETE', `/api/admin/users/${doomed.id}`, { token: admin.token });

    const res = await call(app, 'GET', '/api/auth/me', { token: doomed.token });
    assert.equal(res.status, 401);
  });

  test('a forged or absent session is refused, and a bearer header is not a session', async () => {
    assert.equal((await call(app, 'GET', '/api/peers')).status, 401);
    assert.equal((await call(app, 'GET', '/api/peers', { token: 'not-a-session' })).status, 401);
    const bearer = await fetch(`${app.baseUrl}/api/peers`, { headers: { Authorization: `Bearer ${admin.token}` } });
    assert.equal(bearer.status, 401);
  });

  test('a state-changing request with a foreign or missing Origin is refused', async () => {
    for (const origin of ['https://evil.example', 'null', null]) {
      const res = await call(app, 'POST', '/api/peers', { token: admin.token, origin, body: { name: 'csrf', protocol: 'wg' } });
      assert.equal(res.status, 403, String(origin));
    }
    assert.equal((await call(app, 'GET', '/api/peers', { token: admin.token, origin: null })).status, 200);
  });
});

describe('admin routes', () => {
  let app: Instance;
  let admin: { token: string; id: string };
  before(async () => { ({ app, admin } = await startWithAdmin()); });
  after(async () => { await app.stop(); });

  test('a plain user cannot reach them', async () => {
    const plain = await register(app, 'gate-plain');

    assert.equal((await call(app, 'GET', '/api/admin/users', { token: plain.token })).status, 403);
    assert.equal((await call(app, 'GET', '/api/settings', { token: plain.token })).status, 403);
  });

  test('an admin cannot lock themselves out', async () => {
    const disable = await call(app, 'PUT', `/api/admin/users/${admin.id}`, {
      token: admin.token,
      body: { status: 'rejected' }
    });
    assert.equal(disable.status, 400);

    const remove = await call(app, 'DELETE', `/api/admin/users/${admin.id}`, {
      token: admin.token
    });
    assert.equal(remove.status, 400);
  });

  test('roles are not set here, and a status outside the allowed set is refused', async () => {
    const target = await register(app, 'enum-target');

    for (const body of [{ role: 'admin' }, { role: 'user' }, { status: 'banned' }, { role: '' }]) {
      const res = await call(app, 'PUT', `/api/admin/users/${target.id}`, {
        token: admin.token,
        body
      });
      assert.equal(res.status, 400, `accepted ${JSON.stringify(body)}`);
    }
  });
});

describe('startup', () => {
  test('OIDC without a session secret refuses to start', () => {
    // An actual process launch: the guard is a process exit before the socket opens.
    const root = path.join(__dirname, '..');
    const dir = mkdtempSync(path.join(os.tmpdir(), 'exo-vpn-secret-'));
    const result = spawnSync(process.execPath, [path.join(root, 'dist/backend/index.js')], {
      cwd: root,
      env: {
        ...process.env,
        NODE_ENV: 'production',
        SESSION_SECRET: '',
        OIDC_ISSUER: 'https://id.example.test',
        OIDC_CLIENT_ID: 'exo-vpn',
        OIDC_CLIENT_SECRET: 'not-a-real-secret',
        DOMAIN: 'panel.example.test',
        PORT: '0',
        DB_DIR: path.join(dir, 'db'),
        WG_CONF_DIR: path.join(dir, 'wg'),
        XRAY_CONF_DIR: path.join(dir, 'xray')
      },
      encoding: 'utf-8',
      timeout: 60_000
    });
    rmSync(dir, { recursive: true, force: true });

    assert.equal(result.status, 1, 'started without a secret');
    assert.match(result.stderr + result.stdout, /SESSION_SECRET/);
  });
});

describe('unknown API paths', () => {
  let app: Instance;
  before(async () => { app = await startServer(); });
  after(async () => { await app.stop(); });

  test('answer 404 as JSON rather than falling through to the SPA', async () => {
    const res = await call(app, 'GET', '/api/no-such-route');
    assert.equal(res.status, 404);
    assert.equal(res.body.message, 'Not found');
  });
});
