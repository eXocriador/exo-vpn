import { after, before, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import {
  PANEL_DOMAIN, boot, cookieValue, dbAll, dbRun, dueNow, http_, localLogin, me, oidcEnv, oidcSignIn, postLogout,
  sessionUserId, sha256, startProvider, type Node, type Provider
} from './nodes';

const ADMIN_PW = 'local-admin-pw-123456';
const freshSub = (p: Provider) => {
  p.sub = crypto.randomUUID();
  p.email = `p-${crypto.randomBytes(3).toString('hex')}@example.test`;
};
const userBySub = async (app: Node, sub: string) =>
  (await dbAll<any>(app, 'SELECT * FROM users WHERE oidc_sub = ?', [sub]))[0];

describe('generic provider, no role claim', () => {
  let provider: Provider;
  let app: Node;
  before(async () => {
    provider = await startProvider({ alg: 'RS256' });
    // The provider sends a `level` claim; with OIDC_ROLE_CLAIM unset it must be ignored.
    provider.claims = { level: 'owner' };
    app = await boot(oidcEnv(provider, { LOCAL_LOGIN: 'false' }));
  });
  after(async () => {
    await app.stop();
    await provider.stop();
  });

  test('/api/auth/config says oidc:true', { timeout: 90000 }, async () => {
    const r = await http_(app, 'GET', '/api/auth/config');
    assert.equal(r.body.oidc, true);
  });

  test('a new person gets a pending user row, the holding screen and 403 on everything else', { timeout: 90000 }, async () => {
    freshSub(provider);
    const r = await oidcSignIn(app, provider);
    assert.equal(r.startStatus, 302);
    assert.equal(r.status, 302, app.log());
    assert.equal(r.location, '/');
    assert.ok(r.token, 'no session for a pending account');

    const row = await userBySub(app, provider.sub);
    assert.ok(row, 'no users row for the sub');
    assert.equal(row.auth, 'oidc');
    assert.equal(row.role, 'user', 'a role came from somewhere with OIDC_ROLE_CLAIM unset');
    assert.equal(row.status, 'pending');

    const who = await me(app, r.token!);
    assert.equal(who.status, 200);
    assert.match(JSON.stringify(who.body), /pending/);
    for (const p of ['/api/peers', '/api/settings', '/api/admin/users']) {
      assert.equal((await http_(app, 'GET', p, { token: r.token! })).status, 403, p);
    }
  });

  test('a rejected account is sent to /#auth_error=disabled without a session', { timeout: 90000 }, async () => {
    freshSub(provider);
    const first = await oidcSignIn(app, provider);
    assert.ok(first.token);
    await dbRun(app, "UPDATE users SET status = 'rejected' WHERE oidc_sub = ?", [provider.sub]);
    const again = await oidcSignIn(app, provider);
    assert.equal(again.status, 302);
    assert.equal(again.location, '/#auth_error=disabled');
    assert.equal(again.token, null);
    assert.equal(cookieValue(again.setCookie), null);
  });
});

describe('OIDC_DEFAULT_STATUS=approved', () => {
  let provider: Provider;
  let app: Node;
  before(async () => {
    provider = await startProvider();
    app = await boot(oidcEnv(provider, { LOCAL_LOGIN: 'false', OIDC_DEFAULT_STATUS: 'approved' }));
  });
  after(async () => {
    await app.stop();
    await provider.stop();
  });

  test('the new account is approved and can use the panel', { timeout: 90000 }, async () => {
    const r = await oidcSignIn(app, provider);
    assert.ok(r.token, app.log());
    const row = await userBySub(app, provider.sub);
    assert.equal(row.status, 'approved');
    assert.equal(row.role, 'user');
    assert.equal((await http_(app, 'GET', '/api/peers', { token: r.token! })).status, 200);
  });
});

describe('role from a claim', () => {
  let provider: Provider;
  let app: Node;
  before(async () => {
    provider = await startProvider();
    app = await boot(
      oidcEnv(provider, { LOCAL_LOGIN: 'false', OIDC_ROLE_CLAIM: 'level', OIDC_ADMIN_VALUES: 'owner,admin', OIDC_DEFAULT_STATUS: 'approved' })
    );
  });
  after(async () => {
    await app.stop();
    await provider.stop();
  });

  const roleOf = async (level: string) => {
    freshSub(provider);
    provider.claims = { level };
    const r = await oidcSignIn(app, provider);
    assert.ok(r.token, app.log());
    return { token: r.token!, role: (await me(app, r.token!)).body.user.role as string };
  };

  test('level owner -> admin, admin -> admin, member -> user', { timeout: 90000 }, async () => {
    const owner = await roleOf('owner');
    assert.equal(owner.role, 'admin');
    assert.equal((await http_(app, 'GET', '/api/admin/users', { token: owner.token })).status, 200);
    assert.equal((await roleOf('admin')).role, 'admin');
    const member = await roleOf('member');
    assert.equal(member.role, 'user');
    assert.equal((await http_(app, 'GET', '/api/admin/users', { token: member.token })).status, 403);
  });

  test('on the next re-check a changed level changes the role, both ways', { timeout: 90000 }, async () => {
    const s = await roleOf('owner');
    assert.equal(s.role, 'admin');
    provider.claims = { level: 'member' };
    await dueNow(app, s.token);
    assert.equal((await me(app, s.token)).body.user.role, 'user');
    assert.equal((await http_(app, 'GET', '/api/admin/users', { token: s.token })).status, 403);
    provider.claims = { level: 'admin' };
    await dueNow(app, s.token);
    assert.equal((await me(app, s.token)).body.user.role, 'admin');
  });
});

describe('OIDC_ADMIN_VALUES defaults to "admin"', () => {
  test('with only OIDC_ROLE_CLAIM set, `admin` is an admin and `owner` is not', { timeout: 90000 }, async () => {
    const provider = await startProvider();
    const app = await boot(oidcEnv(provider, { LOCAL_LOGIN: 'false', OIDC_ROLE_CLAIM: 'level', OIDC_DEFAULT_STATUS: 'approved' }));
    try {
      provider.claims = { level: 'admin' };
      const a = await oidcSignIn(app, provider);
      assert.equal((await me(app, a.token!)).body.user.role, 'admin');
      freshSub(provider);
      provider.claims = { level: 'owner' };
      const o = await oidcSignIn(app, provider);
      assert.equal((await me(app, o.token!)).body.user.role, 'user');
    } finally {
      await app.stop();
      await provider.stop();
    }
  });
});

describe("prod's shape: EdDSA and a registered callback path", () => {
  const REDIRECT = `https://${PANEL_DOMAIN}/api/account/callback/exo`;
  let provider: Provider;
  let app: Node;
  before(async () => {
    provider = await startProvider({ alg: 'EdDSA' });
    provider.claims = { level: 'owner' };
    provider.expectRedirect = REDIRECT;
    app = await boot(
      oidcEnv(provider, {
        LOCAL_LOGIN: 'false',
        OIDC_ID_TOKEN_ALG: 'EdDSA',
        OIDC_ROLE_CLAIM: 'level',
        OIDC_ADMIN_VALUES: 'owner,admin',
        OIDC_DEFAULT_STATUS: 'approved',
        OIDC_REDIRECT_URI: REDIRECT
      })
    );
  });
  after(async () => {
    await app.stop();
    await provider.stop();
  });

  test('the start redirect carries exactly that redirect_uri, PKCE S256, state and nonce, at the discovered endpoint', { timeout: 90000 }, async () => {
    const res = await fetch(`${app.baseUrl}/api/auth/oidc/start`, { redirect: 'manual' });
    assert.equal(res.status, 302);
    const to = new URL(res.headers.get('location')!);
    assert.equal(`${to.origin}${to.pathname}`, `${provider.url}/connect/authorize`);
    assert.equal(to.searchParams.get('redirect_uri'), REDIRECT);
    assert.equal(to.searchParams.get('code_challenge_method'), 'S256');
    assert.match(to.searchParams.get('code_challenge') ?? '', /^[A-Za-z0-9_-]{43}$/);
    assert.ok((to.searchParams.get('state') ?? '').length >= 16);
    assert.ok((to.searchParams.get('nonce') ?? '').length >= 16);
    assert.equal(to.searchParams.get('response_type'), 'code');
    assert.equal(to.searchParams.get('client_id'), provider.clientId);
    assert.match(to.searchParams.get('scope') ?? '', /\bopenid\b/);
    assert.match(to.searchParams.get('scope') ?? '', /\boffline_access\b/);
  });

  test('the provider redirecting to the registered path completes sign-in (PKCE verifier and redirect_uri checked by the provider)', { timeout: 90000 }, async () => {
    const r = await oidcSignIn(app, provider);
    assert.equal(r.status, 302, app.log());
    assert.equal(r.location, '/');
    assert.ok(r.token);
    assert.equal((await me(app, r.token!)).body.user.role, 'admin');
  });

  test('the default callback path is not also served', { timeout: 90000 }, async () => {
    const res = await fetch(`${app.baseUrl}/api/auth/oidc/callback?code=c&state=s`, { redirect: 'manual' });
    assert.equal(res.status, 404);
  });

  test('a wrong state is refused without a session', { timeout: 90000 }, async () => {
    const r = await oidcSignIn(app, provider, { state: 'forged-state-value' });
    assert.match(r.location, /^\/#auth_error=(expired|failed|denied)$/);
    assert.equal(r.token, null);
  });

  test('without the flow cookie the callback is refused without a session', { timeout: 90000 }, async () => {
    const r = await oidcSignIn(app, provider, { cookies: '' });
    assert.match(r.location, /^\/#auth_error=(expired|failed)$/);
    assert.equal(r.token, null);
  });

  test('an id token whose nonce is not the flow\'s is refused without a session', { timeout: 90000 }, async () => {
    const start = await fetch(`${app.baseUrl}/api/auth/oidc/start`, { redirect: 'manual' });
    const to = new URL(start.headers.get('location')!);
    provider.nonce = 'some-other-nonce';
    provider.challenge = to.searchParams.get('code_challenge');
    const flow = start.headers.getSetCookie().map((c) => c.split(';')[0]).join('; ');
    const back = await fetch(`${app.baseUrl}/api/account/callback/exo?code=c&state=${to.searchParams.get('state')}`, {
      redirect: 'manual',
      headers: { Cookie: flow }
    });
    assert.match(back.headers.get('location') ?? '', /^\/#auth_error=/);
    assert.equal(cookieValue(back.headers.getSetCookie()), null);
  });
});

describe('the id token algorithm is pinned', () => {
  test('an EdDSA token is refused when OIDC_ID_TOKEN_ALG is left at its RS256 default', { timeout: 90000 }, async () => {
    const provider = await startProvider({ alg: 'EdDSA' });
    const app = await boot(oidcEnv(provider, { LOCAL_LOGIN: 'false', OIDC_DEFAULT_STATUS: 'approved' }));
    try {
      const r = await oidcSignIn(app, provider);
      assert.match(r.location, /^\/#auth_error=/);
      assert.equal(r.token, null);
      assert.equal(await userBySub(app, provider.sub), undefined);
    } finally {
      await app.stop();
      await provider.stop();
    }
  });
});

describe('back-channel logout', () => {
  let provider: Provider;
  let app: Node;
  before(async () => {
    provider = await startProvider();
    app = await boot(oidcEnv(provider, { LOCAL_LOGIN: 'false', OIDC_DEFAULT_STATUS: 'approved' }));
  });
  after(async () => {
    await app.stop();
    await provider.stop();
  });

  const twoSessions = async () => {
    freshSub(provider);
    const a = await oidcSignIn(app, provider);
    const b = await oidcSignIn(app, provider);
    assert.ok(a.token && b.token, app.log());
    return [a.token!, b.token!];
  };

  test('a valid token ends every session of that sub and no other', { timeout: 90000 }, async () => {
    const [a1, a2] = await twoSessions();
    const [other] = await twoSessions();
    // twoSessions() changed provider.sub; rebuild a token for the first person.
    const firstSub = (await dbAll<{ oidc_sub: string }>(app, 'SELECT u.oidc_sub FROM sessions s JOIN users u ON u.id = s.user_id WHERE s.token_hash = ?', [sha256(a1!)]))[0]!.oidc_sub;
    const status = await postLogout(app, provider.logoutToken({ sub: firstSub }));
    assert.equal(status, 200);
    assert.equal((await me(app, a1!)).status, 401);
    assert.equal((await me(app, a2!)).status, 401);
    assert.equal((await me(app, other!)).status, 200, 'another person was logged out');
  });

  test('forged, expired, wrong-audience, wrong-issuer, nonce-carrying and unsigned tokens answer 400 and end nothing', { timeout: 90000 }, async () => {
    const [t1] = await twoSessions();
    const sub = provider.sub;
    const now = Math.floor(Date.now() / 1000);
    const unsigned = `${Buffer.from(JSON.stringify({ alg: 'none', typ: 'JWT' })).toString('base64url')}.${Buffer.from(
      JSON.stringify({ iss: provider.url, aud: provider.clientId, sub, iat: now, jti: 'j', events: { 'http://schemas.openid.net/event/backchannel-logout': {} } })
    ).toString('base64url')}.`;
    const bad: Record<string, string> = {
      forged: provider.logoutToken({ sub }, { forge: true }),
      expired: provider.logoutToken({ sub, iat: now - 7200, exp: now - 3600 }),
      'wrong audience': provider.logoutToken({ sub, aud: 'someone-else' }),
      'wrong issuer': provider.logoutToken({ sub, iss: 'https://evil.example' }),
      'carries a nonce': provider.logoutToken({ sub, nonce: 'n' }),
      'no logout event': provider.logoutToken({ sub, events: {} }),
      unsigned,
      garbage: 'garbage'
    };
    for (const [name, token] of Object.entries(bad)) {
      assert.equal(await postLogout(app, token), 400, name);
    }
    assert.equal((await me(app, t1!)).status, 200, 'an invalid token ended a session');
  });

  test('no Origin is needed on this path', { timeout: 90000 }, async () => {
    const [t] = await twoSessions();
    const res = await fetch(`${app.baseUrl}/api/auth/oidc/backchannel-logout`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ logout_token: provider.logoutToken({ sub: provider.sub }) })
    });
    assert.equal(res.status, 200);
    assert.equal((await me(app, t!)).status, 401);
  });
});

describe('re-check against the provider', () => {
  let provider: Provider;
  let app: Node;
  before(async () => {
    provider = await startProvider();
    app = await boot(oidcEnv(provider, { LOCAL_LOGIN: 'false', OIDC_DEFAULT_STATUS: 'approved' }));
  });
  after(async () => {
    await app.stop();
    await provider.stop();
  });

  test('invalid_grant ends every session of that person, including ones not yet due', { timeout: 90000 }, async () => {
    freshSub(provider);
    const a = await oidcSignIn(app, provider);
    const b = await oidcSignIn(app, provider);
    assert.ok(a.token && b.token);
    provider.refresh = 'invalid_grant';
    try {
      await dueNow(app, a.token!); // only the first is due
      assert.equal((await me(app, a.token!)).status, 401);
      assert.equal((await me(app, b.token!)).status, 401, 'the second session of the person survived');
    } finally {
      provider.refresh = 'ok';
    }
  });

  test('a healthy re-check keeps the session', { timeout: 90000 }, async () => {
    freshSub(provider);
    const a = await oidcSignIn(app, provider);
    const calls = provider.refreshCalls;
    await dueNow(app, a.token!);
    assert.equal((await me(app, a.token!)).status, 200);
    assert.equal(provider.refreshCalls, calls + 1);
  });

  test('with the provider unreachable the session stays valid until 12 h after the last good re-check', { timeout: 90000 }, async () => {
    freshSub(provider);
    const a = await oidcSignIn(app, provider);
    const hash = sha256(a.token!);
    const now = Math.floor(Date.now() / 1000);
    provider.down = true;
    try {
      await dueNow(app, a.token!);
      assert.equal((await me(app, a.token!)).status, 200, 'dropped at the first failed re-check');

      await dbRun(app, 'UPDATE sessions SET checked_at = ?, next_check_at = 0 WHERE token_hash = ?', [now - 11 * 3600, hash]);
      assert.equal((await me(app, a.token!)).status, 200, 'dropped before 12 h');

      await dbRun(app, 'UPDATE sessions SET checked_at = ?, next_check_at = 0 WHERE token_hash = ?', [now - 13 * 3600, hash]);
      assert.equal((await me(app, a.token!)).status, 401, 'still valid 13 h after the last good re-check');
    } finally {
      provider.down = false;
    }
  });
});

describe('linking by email', () => {
  let provider: Provider;
  let app: Node;
  before(async () => {
    provider = await startProvider();
    app = await boot(oidcEnv(provider, { OIDC_DEFAULT_STATUS: 'approved', ADMIN_PASSWORD: ADMIN_PW }));
  });
  after(async () => {
    await app.stop();
    await provider.stop();
  });

  const seedRow = async (email: string) => {
    const id = crypto.randomUUID();
    await dbRun(
      app,
      "INSERT INTO users (id, username, password_hash, role, status, email, auth) VALUES (?, ?, '!', 'user', 'approved', ?, 'oidc')",
      [id, `existing-${id.slice(0, 6)}`, email]
    );
    return id;
  };

  test('an existing account is linked to the sub when email_verified is true', { timeout: 90000 }, async () => {
    freshSub(provider);
    provider.emailVerified = true;
    const id = await seedRow(provider.email);
    const r = await oidcSignIn(app, provider);
    assert.ok(r.token, app.log());
    const row = (await dbAll<any>(app, 'SELECT * FROM users WHERE id = ?', [id]))[0];
    assert.equal(row.oidc_sub, provider.sub);
    assert.equal(await sessionUserId(app, r.token!), id);
  });

  test('with email_verified false it is not linked and not taken over', { timeout: 90000 }, async () => {
    freshSub(provider);
    provider.emailVerified = false;
    try {
      const id = await seedRow(provider.email);
      const r = await oidcSignIn(app, provider);
      const row = (await dbAll<any>(app, 'SELECT * FROM users WHERE id = ?', [id]))[0];
      assert.equal(row.oidc_sub, null, 'linked on an unverified email');
      if (r.token) assert.notEqual(await sessionUserId(app, r.token), id, 'a session for the existing account');
    } finally {
      provider.emailVerified = true;
    }
  });

  test('the local admin row is never linked or taken over, whatever its email', { timeout: 90000 }, async () => {
    freshSub(provider);
    provider.emailVerified = true;
    await dbRun(app, "UPDATE users SET email = ? WHERE auth = 'local'", [provider.email]);
    const admin = (await dbAll<any>(app, "SELECT * FROM users WHERE auth = 'local'"))[0];
    assert.ok(admin, 'no local admin row');
    const r = await oidcSignIn(app, provider);
    const after1 = (await dbAll<any>(app, 'SELECT * FROM users WHERE id = ?', [admin.id]))[0];
    assert.equal(after1.oidc_sub, null, 'the local admin got an OIDC sub');
    assert.equal(after1.auth, 'local');
    assert.equal(after1.role, 'admin');
    if (r.token) {
      assert.notEqual(await sessionUserId(app, r.token), admin.id, 'OIDC sign-in produced an admin session');
      assert.equal((await me(app, r.token)).body.user.role, 'user');
    }
    // and the local admin still signs in with its password
    assert.equal((await localLogin(app, 'admin', ADMIN_PW)).status, 200);
  });
});
