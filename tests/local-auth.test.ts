import { after, before, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import {
  COOKIE, adminToken, boot, bootRefused, cookieValue, dbAll, http_, localLogin, me, oidcEnv, passwordFromOutput,
  startProvider, type Node
} from './nodes';

const ROOT = path.join(__dirname, '..');
const PW = 'correct-horse-battery-1';

describe('first start with a generated admin password', () => {
  let app: Node;
  let password: string | null;
  before(async () => {
    app = await boot();
    password = passwordFromOutput(app.log());
  });
  after(async () => { await app.stop(); });

  test('stdout carries a one-time banner with the admin username and a 24-character password', { timeout: 90000 }, () => {
    assert.match(app.log(), /\badmin\b/, 'the banner does not name the admin user');
    assert.ok(password, `no 24-character password on a line mentioning "password":\n${app.log()}`);
  });

  test('the DB holds only the scrypt hash of it, nowhere in clear', { timeout: 90000 }, async () => {
    const rows = await dbAll<{ password_hash: string; username: string; auth: string }>(
      app, "SELECT username, password_hash, auth FROM users WHERE auth = 'local'"
    );
    assert.equal(rows.length, 1, 'exactly one local admin row');
    assert.equal(rows[0]!.username, 'admin');
    assert.match(rows[0]!.password_hash, /^scrypt\$15\$8\$1\$[A-Za-z0-9_-]+\$[A-Za-z0-9_-]+$/);
    assert.ok(password);
    for (const f of readdirSync(app.dbDir)) {
      assert.ok(!readFileSync(path.join(app.dbDir, f)).includes(password!), `${f} contains the clear password`);
    }
  });

  test('signing in with the generated password gives a session', { timeout: 90000 }, async () => {
    assert.ok(password);
    const r = await localLogin(app, 'admin', password!);
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.ok(r.token);
    const who = await me(app, r.token!);
    assert.equal(who.status, 200);
    assert.equal(who.body.user.role, 'admin');
  });

  test('a second start prints no password and the same one still works', { timeout: 90000 }, async () => {
    assert.ok(password);
    await app.restart();
    assert.equal(passwordFromOutput(app.log()), null, `second start printed a password:\n${app.log()}`);
    assert.ok(!app.log().includes(password!), 'second start printed the first password');
    const r = await localLogin(app, 'admin', password!);
    assert.equal(r.status, 200);
  });
});

describe('ADMIN_PASSWORD', () => {
  let app: Node;
  before(async () => { app = await boot({ ADMIN_PASSWORD: 'first-value-X-123456' }); });
  after(async () => { await app.stop(); });

  test('admin/X signs in; after a restart with Y, X is refused, Y works, and sessions made with X are gone', { timeout: 90000 }, async () => {
    const x = await localLogin(app, 'admin', 'first-value-X-123456');
    assert.equal(x.status, 200, JSON.stringify(x.body));
    assert.equal((await me(app, x.token!)).status, 200);

    await app.restart({ ADMIN_PASSWORD: 'second-value-Y-654321' });

    assert.equal((await localLogin(app, 'admin', 'first-value-X-123456')).status, 401);
    const y = await localLogin(app, 'admin', 'second-value-Y-654321');
    assert.equal(y.status, 200);
    assert.equal((await me(app, x.token!)).status, 401, 'a session made with the old password survived');
    assert.equal((await me(app, y.token!)).status, 200);
  });

  test('a restart with the same value changes nothing: sessions stay', { timeout: 90000 }, async () => {
    const before1 = await localLogin(app, 'admin', 'second-value-Y-654321');
    await app.restart();
    assert.equal((await me(app, before1.token!)).status, 200, 'an unchanged ADMIN_PASSWORD ended the sessions');
  });

  test('no banner is printed when ADMIN_PASSWORD is set', { timeout: 90000 }, () => {
    assert.equal(passwordFromOutput(app.log()), null);
    assert.ok(!app.log().includes('second-value-Y-654321'));
  });
});

describe('sign-in rate limit and uniform failure', () => {
  test('a wrong password and an unknown user answer 401 with the same body, naming nothing', { timeout: 90000 }, async () => {
    const app = await boot({ ADMIN_PASSWORD: PW });
    try {
      const wrong = await localLogin(app, 'admin', 'not-the-password-1');
      const unknown = await localLogin(app, 'nobody-by-this-name', 'not-the-password-1');
      assert.equal(wrong.status, 401);
      assert.equal(unknown.status, 401);
      assert.deepEqual(unknown.body, wrong.body);
      assert.doesNotMatch(JSON.stringify(unknown.body), /nobody-by-this-name|no such|not found|unknown user|does not exist/i);
    } finally {
      await app.stop();
    }
  });

  test('an unknown user costs a scrypt run like a wrong password (no timing oracle)', { timeout: 90000 }, async () => {
    const app = await boot({ ADMIN_PASSWORD: PW, TRUST_PROXY: '1' });
    try {
      let n = 0;
      const time = async (user: string) => {
        const t = process.hrtime.bigint();
        // Each attempt from its own address, so the sign-in limit never answers in place of the password check.
        const r = await localLogin(app, user, 'not-the-password-1', { headers: { 'X-Forwarded-For': `198.51.100.${++n}` } });
        assert.equal(r.status, 401);
        return Number(process.hrtime.bigint() - t) / 1e6;
      };
      // Interleaved and the fastest of five each, so load on a shared build host hits both sides alike.
      const knownRuns: number[] = [];
      const unknownRuns: number[] = [];
      for (let i = 0; i < 5; i++) {
        knownRuns.push(await time('admin'));
        unknownRuns.push(await time(`ghost-${i}`));
      }
      const known = Math.min(...knownRuns);
      const unknown = Math.min(...unknownRuns);
      assert.ok(known > 15, `a scrypt N=2^15 check took only ${known.toFixed(1)} ms`);
      assert.ok(unknown > known * 0.4, `unknown user ${unknown.toFixed(1)} ms vs known ${known.toFixed(1)} ms: no scrypt ran`);
    } finally {
      await app.stop();
    }
  });

  test('the sixth attempt after five failures answers 429 with Retry-After and retryAfter, even with the right password', { timeout: 90000 }, async () => {
    const app = await boot({ ADMIN_PASSWORD: PW });
    try {
      for (let i = 1; i <= 5; i++) {
        const r = await localLogin(app, i % 2 ? 'admin' : 'someone', 'not-the-password-1');
        assert.equal(r.status, 401, `failure ${i}`);
      }
      const sixth = await localLogin(app, 'admin', 'not-the-password-1');
      assert.equal(sixth.status, 429);
      const header = Number(sixth.headers.get('retry-after'));
      assert.ok(Number.isInteger(header) && header > 0 && header <= 900, `Retry-After: ${sixth.headers.get('retry-after')}`);
      assert.equal(typeof sixth.body.retryAfter, 'number');
      assert.ok(sixth.body.retryAfter > 0 && sixth.body.retryAfter <= 900);
      assert.equal(typeof sixth.body.message, 'string');

      const right = await localLogin(app, 'admin', PW);
      assert.equal(right.status, 429, 'the right password got through the limit');
      assert.equal(right.token, null);
      assert.equal(cookieValue(right.setCookie), null);

      const ghost = await localLogin(app, 'ghost', 'x'.repeat(14));
      assert.equal(ghost.status, 429);
      assert.equal(ghost.body.message, right.body.message, '429 body differs between a real and a made-up user');
    } finally {
      await app.stop();
    }
  });

  test('a success clears the IP count', { timeout: 90000 }, async () => {
    const app = await boot({ ADMIN_PASSWORD: PW });
    try {
      for (let i = 0; i < 4; i++) assert.equal((await localLogin(app, 'admin', 'not-the-password-1')).status, 401);
      assert.equal((await localLogin(app, 'admin', PW)).status, 200);
      for (let i = 1; i <= 5; i++) assert.equal((await localLogin(app, 'admin', 'not-the-password-1')).status, 401, `failure ${i} after the success`);
      assert.equal((await localLogin(app, 'admin', 'not-the-password-1')).status, 429);
    } finally {
      await app.stop();
    }
  });

  test('with TRUST_PROXY=0 a forged X-Forwarded-For counts against the socket address', { timeout: 90000 }, async () => {
    const app = await boot({ ADMIN_PASSWORD: PW, TRUST_PROXY: '0' });
    try {
      for (let i = 1; i <= 5; i++) {
        const r = await localLogin(app, 'admin', 'not-the-password-1', { headers: { 'X-Forwarded-For': `203.0.113.${i}` } });
        assert.equal(r.status, 401);
      }
      const dodge = await localLogin(app, 'admin', PW, { headers: { 'X-Forwarded-For': '203.0.113.99' } });
      assert.equal(dodge.status, 429, 'a spoofed X-Forwarded-For dodged the limit');
    } finally {
      await app.stop();
    }
  });

  test('TRUST_PROXY defaults to 0 (spoofing does not dodge the limit unset either)', { timeout: 90000 }, async () => {
    const app = await boot({ ADMIN_PASSWORD: PW });
    try {
      for (let i = 1; i <= 5; i++) {
        await localLogin(app, 'admin', 'not-the-password-1', { headers: { 'X-Forwarded-For': `198.51.100.${i}` } });
      }
      const dodge = await localLogin(app, 'admin', PW, { headers: { 'X-Forwarded-For': '198.51.100.77' } });
      assert.equal(dodge.status, 429);
    } finally {
      await app.stop();
    }
  });

  test('with TRUST_PROXY=1 the limit counts against the forwarded address', { timeout: 90000 }, async () => {
    const app = await boot({ ADMIN_PASSWORD: PW, TRUST_PROXY: '1' });
    try {
      const as = (ip: string) => ({ 'X-Forwarded-For': ip });
      for (let i = 1; i <= 5; i++) {
        assert.equal((await localLogin(app, 'admin', 'not-the-password-1', { headers: as('198.51.100.7') })).status, 401);
      }
      assert.equal((await localLogin(app, 'admin', PW, { headers: as('198.51.100.7') })).status, 429, 'the limited client got through');
      const other = await localLogin(app, 'admin', PW, { headers: as('198.51.100.8') });
      assert.equal(other.status, 200, 'another client was limited for the first one\'s failures');
    } finally {
      await app.stop();
    }
  });
});

describe('the local sign-in answer', () => {
  let app: Node;
  before(async () => { app = await boot({ ADMIN_PASSWORD: PW }); });
  after(async () => { await app.stop(); });

  test('sets __Host-exo_vpn HttpOnly; Secure; SameSite=Lax; Path=/ and the body has no hash or password', { timeout: 90000 }, async () => {
    const r = await localLogin(app, 'admin', PW);
    assert.equal(r.status, 200);
    const cookie = r.setCookie.find((c) => c.startsWith(`${COOKIE}=`));
    assert.ok(cookie, 'no session cookie');
    for (const flag of ['HttpOnly', 'Secure', 'SameSite=Lax', 'Path=/']) assert.ok(cookie!.includes(flag), `${flag} missing in ${cookie}`);
    assert.doesNotMatch(cookie!, /Domain=/i);
    const text = JSON.stringify(r.body);
    assert.ok(!text.includes(PW), 'the password is in the body');
    assert.doesNotMatch(text, /scrypt|password_hash|passwordHash/i);
    assert.equal(r.body.user.username, 'admin');
  });

  test('a sign-in POST with a missing or foreign Origin answers 403 even with the right password', { timeout: 90000 }, async () => {
    for (const origin of [null, 'https://evil.example', 'null']) {
      const r = await localLogin(app, 'admin', PW, { origin });
      assert.equal(r.status, 403, String(origin));
      assert.equal(r.token, null);
    }
  });
});

describe('configuration that refuses to start', () => {
  test('LOCAL_LOGIN=false: /api/auth/config says local:false and POST /api/auth/local is 404', { timeout: 90000 }, async () => {
    const provider = await startProvider();
    const app = await boot(oidcEnv(provider, { LOCAL_LOGIN: 'false' }));
    try {
      const config = await http_(app, 'GET', '/api/auth/config');
      assert.equal(config.status, 200);
      assert.equal(config.body.local, false);
      assert.equal(config.body.oidc, true);
      const r = await localLogin(app, 'admin', PW);
      assert.equal(r.status, 404);
      const rows = await dbAll(app, "SELECT id FROM users WHERE auth = 'local'");
      assert.equal(rows.length, 0, 'a local admin row exists with local login off');
      assert.equal(passwordFromOutput(app.log()), null, 'a banner was printed with local login off');
    } finally {
      await app.stop();
      await provider.stop();
    }
  });

  test('/api/auth/config with local login only says { local: true, oidc: false }', { timeout: 90000 }, async () => {
    const app = await boot({ ADMIN_PASSWORD: PW });
    try {
      const config = await http_(app, 'GET', '/api/auth/config');
      assert.deepEqual({ local: config.body.local, oidc: config.body.oidc }, { local: true, oidc: false });
    } finally {
      await app.stop();
    }
  });

  test('LOCAL_LOGIN=false without OIDC exits non-zero naming both settings', { timeout: 90000 }, async () => {
    const r = await bootRefused({ LOCAL_LOGIN: 'false' });
    assert.ok(r.code !== null && r.code !== 0, `exit code ${r.code}: the node started with no way to sign in`);
    assert.match(r.output, /LOCAL_LOGIN/);
    assert.match(r.output, /OIDC/);
  });

  test('one or two of the three OIDC client settings exit non-zero naming the setting', { timeout: 90000 }, async () => {
    const cases: Record<string, string>[] = [
      { OIDC_ISSUER: 'https://idp.example.test' },
      { OIDC_CLIENT_ID: 'x' },
      { OIDC_ISSUER: 'https://idp.example.test', OIDC_CLIENT_ID: 'x' },
      { OIDC_CLIENT_ID: 'x', OIDC_CLIENT_SECRET: 'y' },
      { OIDC_ISSUER: 'https://idp.example.test', OIDC_CLIENT_SECRET: 'y' }
    ];
    for (const env of cases) {
      const r = await bootRefused({ ...env, DOMAIN: 'panel.example.test', ADMIN_PASSWORD: PW });
      assert.ok(r.code !== null && r.code !== 0, `${Object.keys(env)} started (exit ${r.code})`);
      assert.match(r.output, /OIDC_(ISSUER|CLIENT_ID|CLIENT_SECRET)/, Object.keys(env).join(','));
    }
  });

  test('OIDC without DOMAIN or without a 32-character SESSION_SECRET exits non-zero', { timeout: 90000 }, async () => {
    const provider = await startProvider();
    try {
      const noDomain = await bootRefused({ OIDC_ISSUER: provider.url, OIDC_CLIENT_ID: 'a', OIDC_CLIENT_SECRET: 'b' });
      assert.ok(noDomain.code !== null && noDomain.code !== 0, 'OIDC started without DOMAIN');
      assert.match(noDomain.output, /DOMAIN/);
      const shortSecret = await bootRefused(oidcEnv(provider, { SESSION_SECRET: 'too-short-secret' }));
      assert.ok(shortSecret.code !== null && shortSecret.code !== 0, 'OIDC started with a short SESSION_SECRET');
      assert.match(shortSecret.output, /SESSION_SECRET/);
    } finally {
      await provider.stop();
    }
  });

  test('an ADMIN_PASSWORD shorter than 12 exits non-zero naming it; 12 is enough', { timeout: 90000 }, async () => {
    const short = await bootRefused({ ADMIN_PASSWORD: 'elevenchars' });
    assert.ok(short.code !== null && short.code !== 0, `11 characters accepted (exit ${short.code})`);
    assert.match(short.output, /ADMIN_PASSWORD/);
    const app = await boot({ ADMIN_PASSWORD: 'twelve-chars' });
    try {
      assert.equal((await localLogin(app, 'admin', 'twelve-chars')).status, 200);
    } finally {
      await app.stop();
    }
  });
});

describe('reset-admin-password', () => {
  const run = (app: Node, extra: Record<string, string | undefined> = {}) => {
    const env: NodeJS.ProcessEnv = { ...app.env };
    delete env.ADMIN_PASSWORD;
    for (const [k, v] of Object.entries(extra)) {
      if (v === undefined) delete env[k];
      else env[k] = v;
    }
    return spawnSync(process.execPath, [path.join(ROOT, 'dist/backend/reset-admin-password.js')], { cwd: ROOT, env, encoding: 'utf-8', timeout: 60_000 });
  };

  test('prints a new password, the old one is refused, existing sessions are gone, an audit row is written', { timeout: 90000 }, async () => {
    const app = await boot({ ADMIN_PASSWORD: PW });
    try {
      const one = await localLogin(app, 'admin', PW);
      const two = await localLogin(app, 'admin', PW);
      assert.equal((await me(app, one.token!)).status, 200);

      const before1 = await dbAll(app, 'SELECT id FROM audit_log');
      const result = run(app);
      assert.equal(result.status, 0, result.stdout + result.stderr);
      const fresh = passwordFromOutput(result.stdout + result.stderr);
      assert.ok(fresh, `no new password printed:\n${result.stdout}${result.stderr}`);
      assert.notEqual(fresh, PW);

      assert.equal((await localLogin(app, 'admin', PW)).status, 401, 'the old password still works');
      const next = await localLogin(app, 'admin', fresh!);
      assert.equal(next.status, 200, 'the new password does not work');
      assert.equal((await me(app, one.token!)).status, 401, 'a session survived the reset');
      assert.equal((await me(app, two.token!)).status, 401, 'a session survived the reset');
      assert.equal((await me(app, next.token!)).status, 200);

      const rows = await dbAll<{ action: string; actor_id: string | null; at: number }>(app, 'SELECT * FROM audit_log ORDER BY id');
      assert.ok(rows.length > before1.length);
      assert.ok(rows.some((r) => /password/i.test(r.action)), `no password-reset row: ${rows.map((r) => r.action)}`);
    } finally {
      await app.stop();
    }
  });

  test('with LOCAL_LOGIN=false the script says so and exits 1', { timeout: 90000 }, async () => {
    const provider = await startProvider();
    const app = await boot(oidcEnv(provider, { LOCAL_LOGIN: 'false' }));
    try {
      const result = run(app);
      assert.equal(result.status, 1, result.stdout + result.stderr);
      assert.match(result.stdout + result.stderr, /LOCAL_LOGIN/);
    } finally {
      await app.stop();
      await provider.stop();
    }
  });
});

describe('sign-out', () => {
  let app: Node;
  before(async () => { app = await boot({ ADMIN_PASSWORD: PW }); });
  after(async () => { await app.stop(); });

  test('POST /api/auth/logout clears the cookie and the old cookie value answers 401', { timeout: 90000 }, async () => {
    const { token } = await adminToken(app, PW);
    assert.equal((await me(app, token)).status, 200);
    const out = await http_(app, 'POST', '/api/auth/logout', { token });
    assert.equal(out.status, 200);
    const cleared = out.setCookie.find((c) => c.startsWith(`${COOKIE}=`));
    assert.ok(cleared, 'the cookie was not touched');
    assert.match(cleared!, /^__Host-exo_vpn=;/);
    assert.match(cleared!, /Max-Age=0|Expires=Thu, 01 Jan 1970/i);
    assert.equal((await me(app, token)).status, 401, 'the old cookie value still works');
  });
});
