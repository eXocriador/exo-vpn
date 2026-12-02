import { after, before, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import path from 'node:path';
import { adminToken, boot, dbAll, dbRun, http_, localLogin, seedUser, type Node } from './nodes';

const PW = 'authz-admin-pw-123456';

describe('every /api route is behind a session unless it is on the public list', () => {
  let app: Node;
  before(async () => { app = await boot({ ADMIN_PASSWORD: PW }); });
  after(async () => { await app.stop(); });

  const GATED: Array<[string, string, unknown?]> = [
    ['GET', '/api/auth/me'],
    ['GET', '/api/peers'],
    ['POST', '/api/peers', { name: 'ghost', protocol: 'wg' }],
    ['GET', '/api/peers/x/config'],
    ['GET', '/api/peers/x/qrcode'],
    ['PUT', '/api/peers/x', { status: 'disabled' }],
    ['DELETE', '/api/peers/x'],
    ['PUT', '/api/peers/x/lag', { level: 'light' }],
    ['GET', '/api/settings'],
    ['PUT', '/api/settings', { dns: '9.9.9.9' }],
    ['GET', '/api/admin/users'],
    ['PUT', '/api/admin/users/x', { status: 'rejected' }],
    ['DELETE', '/api/admin/users/x']
  ];

  test('the known routes answer 401 without a session', { timeout: 90000 }, async () => {
    for (const [method, url, body] of GATED) {
      const r = await http_(app, method, url, { body });
      assert.equal(r.status, 401, `${method} ${url}`);
    }
  });

  test('the public list answers without a session', { timeout: 90000 }, async () => {
    assert.equal((await http_(app, 'GET', '/api/auth/config')).status, 200);
    // wrong credentials, not a missing session
    assert.equal((await localLogin(app, 'admin', 'definitely-wrong-1')).status, 401);
  });

  // The route table lives in the process; from outside it is read from the built output: every string-literal
  // route path registered on an app/router. A route outside the public list must not answer without a session.
  test('no route registered in the build answers without a session unless it is on the public list', { timeout: 90000 }, async () => {
    const dist = path.join(__dirname, '..', 'dist', 'backend');
    const files: string[] = [];
    const walk = (d: string) => {
      for (const e of readdirSync(d)) {
        const p = path.join(d, e);
        if (statSync(p).isDirectory()) walk(p);
        else if (p.endsWith('.js')) files.push(p);
      }
    };
    walk(dist);
    const found = new Map<string, string>();
    const re = /\.(get|post|put|patch|delete)\(\s*(['"`])(\/[^'"`\s]*)\2/g;
    for (const f of files) {
      const src = readFileSync(f, 'utf-8');
      for (const m of src.matchAll(re)) {
        const full = m[3]!.startsWith('/api/') || m[3] === '/api' ? m[3]! : `/api${m[3]}`;
        found.set(`${m[1]!.toUpperCase()} ${full.replace(/:[A-Za-z_]+/g, 'x')}`, m[1]!.toUpperCase());
      }
    }
    const isPublic = (p: string) =>
      p === '/api/auth/config' || p === '/api/auth/local' || p === '/api/auth/logout' || p.startsWith('/api/auth/oidc/');
    const leaks: string[] = [];
    for (const key of found.keys()) {
      const [method, url] = key.split(' ') as [string, string];
      if (isPublic(url) || url.includes('*')) continue;
      const r = await http_(app, method, url, { body: method === 'GET' || method === 'DELETE' ? undefined : {} });
      if (![401, 404, 405].includes(r.status)) leaks.push(`${key} -> ${r.status}`);
    }
    assert.deepEqual(leaks, [], 'routes reachable without a session that are not on the public list');
  });
});

describe('plain users and the admin-only routes', () => {
  let app: Node;
  let admin: { token: string; id: string };
  before(async () => {
    app = await boot({ ADMIN_PASSWORD: PW });
    admin = await adminToken(app, PW);
  });
  after(async () => { await app.stop(); });

  test('a plain user gets 403 on /api/admin/*, GET|PUT /api/settings and PUT /api/peers/:id/lag, own device too', { timeout: 90000 }, async () => {
    const plain = await seedUser(app);
    const other = await seedUser(app);
    const own = await http_(app, 'POST', '/api/peers', { token: plain.token, body: { name: 'my-phone', protocol: 'wg' } });
    assert.equal(own.status, 201);
    const theirs = await http_(app, 'POST', '/api/peers', { token: other.token, body: { name: 'their-phone', protocol: 'wg' } });

    const attempts: Array<[string, string, unknown?]> = [
      ['GET', '/api/admin/users'],
      ['PUT', `/api/admin/users/${other.id}`, { status: 'rejected' }],
      ['DELETE', `/api/admin/users/${other.id}`],
      ['GET', '/api/settings'],
      ['PUT', '/api/settings', { dns: '9.9.9.9' }],
      ['PUT', `/api/peers/${own.body.id}/lag`, { level: 'light' }],
      ['PUT', `/api/peers/${theirs.body.id}/lag`, { level: 'light' }]
    ];
    for (const [method, url, body] of attempts) {
      const r = await http_(app, method, url, { token: plain.token, body });
      assert.equal(r.status, 403, `${method} ${url}`);
    }
    const after1 = await http_(app, 'GET', '/api/peers', { token: plain.token });
    assert.equal(after1.body.find((p: any) => p.id === own.body.id).lag, 'off', 'a plain user changed lag');
  });

  test('the admin still can', { timeout: 90000 }, async () => {
    const dev = await http_(app, 'POST', '/api/peers', { token: admin.token, body: { name: 'admin-phone', protocol: 'wg' } });
    assert.equal((await http_(app, 'PUT', `/api/peers/${dev.body.id}/lag`, { token: admin.token, body: { level: 'light' } })).status, 200);
    assert.equal((await http_(app, 'GET', '/api/admin/users', { token: admin.token })).status, 200);
    assert.equal((await http_(app, 'GET', '/api/settings', { token: admin.token })).status, 200);
  });
});

describe('ownership of peers', () => {
  let app: Node;
  let admin: { token: string; id: string };
  before(async () => {
    app = await boot({ ADMIN_PASSWORD: PW });
    admin = await adminToken(app, PW);
  });
  after(async () => { await app.stop(); });

  const mk = async (token: string, protocol: 'wg' | 'vless') =>
    (await http_(app, 'POST', '/api/peers', { token, body: { name: `dev-${protocol}`, protocol } })).body.id as string;
  const routes = (id: string): Array<[string, string, unknown?]> => [
    ['GET', `/api/peers/${id}/config`],
    ['GET', `/api/peers/${id}/qrcode`],
    ['PUT', `/api/peers/${id}`, { status: 'disabled' }],
    ['DELETE', `/api/peers/${id}`]
  ];

  test("another user gets 403 or 404 on GET config, GET qrcode, PUT and DELETE of someone's peer", { timeout: 90000 }, async () => {
    const owner = await seedUser(app);
    const stranger = await seedUser(app);
    for (const protocol of ['wg', 'vless'] as const) {
      const id = await mk(owner.token, protocol);
      for (const [method, url, body] of routes(id)) {
        const r = await http_(app, method, url, { token: stranger.token, body });
        assert.ok([403, 404].includes(r.status), `${method} ${url} -> ${r.status}`);
      }
      const mine = await http_(app, 'GET', '/api/peers', { token: owner.token });
      const row = mine.body.find((p: any) => p.id === id);
      assert.ok(row, 'the stranger deleted it');
      assert.equal(row.status, 'enabled', 'the stranger disabled it');
    }
  });

  test('an admin gets 200 on any peer', { timeout: 90000 }, async () => {
    const owner = await seedUser(app);
    for (const protocol of ['wg', 'vless'] as const) {
      const id = await mk(owner.token, protocol);
      const [cfg, qr, put, del] = routes(id);
      assert.equal((await http_(app, cfg![0], cfg![1], { token: admin.token })).status, 200);
      assert.equal((await http_(app, qr![0], qr![1], { token: admin.token })).status, 200);
      assert.equal((await http_(app, put![0], put![1], { token: admin.token, body: put![2] })).status, 200);
      assert.ok([200, 204].includes((await http_(app, del![0], del![1], { token: admin.token })).status));
    }
  });

  test('a pending or rejected account gets 403 on its own peers', { timeout: 90000 }, async () => {
    for (const status of ['pending', 'rejected']) {
      const user = await seedUser(app);
      const id = await mk(user.token, 'wg');
      await dbRun(app, 'UPDATE users SET status = ? WHERE id = ?', [status, user.id]);
      for (const [method, url, body] of routes(id)) {
        const r = await http_(app, method, url, { token: user.token, body });
        assert.equal(r.status, 403, `${status}: ${method} ${url}`);
      }
      const rows = await dbAll(app, 'SELECT id FROM peers WHERE id = ?', [id]);
      assert.equal(rows.length, 1, `${status} account deleted its peer`);
    }
  });
});

describe('audit log', () => {
  let app: Node;
  let admin: { token: string; id: string };
  before(async () => {
    app = await boot({ ADMIN_PASSWORD: PW });
    admin = await adminToken(app, PW);
  });
  after(async () => { await app.stop(); });

  const rows = () => dbAll<{ id: number; at: number; actor_id: string | null; action: string; target: string | null; detail: string | null }>(app, 'SELECT * FROM audit_log ORDER BY id');
  const jsonLines = () =>
    app.log().split('\n').flatMap((l) => {
      try {
        const v = JSON.parse(l);
        return v && typeof v === 'object' ? [{ line: l, v }] : [];
      } catch {
        return [];
      }
    });

  test('an admin lag change writes an audit_log row (time, actor, peer.lag, peer id, level) and one JSON line', { timeout: 90000 }, async () => {
    const dev = await http_(app, 'POST', '/api/peers', { token: admin.token, body: { name: 'lagged', protocol: 'wg' } });
    const id = dev.body.id as string;
    const before1 = (await rows()).length;
    const jsonBefore = jsonLines().filter((l) => l.line.includes('peer.lag')).length;
    assert.equal((await http_(app, 'PUT', `/api/peers/${id}/lag`, { token: admin.token, body: { level: 'heavy' } })).status, 200);

    const all = await rows();
    const row = all.slice(before1).find((r) => r.action === 'peer.lag');
    assert.ok(row, `no peer.lag row: ${JSON.stringify(all.slice(before1))}`);
    assert.equal(row!.actor_id, admin.id);
    assert.equal(row!.target, id);
    assert.match(String(row!.detail), /heavy/);
    const seconds = Math.abs(Date.now() / 1000 - row!.at);
    const millis = Math.abs(Date.now() - row!.at);
    assert.ok(seconds < 120 || millis < 120_000, `at is not a current time: ${row!.at}`);

    const lines = jsonLines().filter((l) => l.line.includes('peer.lag') && l.line.includes(id) && l.line.includes('heavy'));
    assert.equal(lines.length - jsonBefore, 1, 'exactly one JSON log line for the change');
  });

  test('a refused lag change by a plain user writes no row', { timeout: 90000 }, async () => {
    const plain = await seedUser(app);
    const dev = await http_(app, 'POST', '/api/peers', { token: plain.token, body: { name: 'mine', protocol: 'wg' } });
    const n = (await rows()).length;
    assert.equal((await http_(app, 'PUT', `/api/peers/${dev.body.id}/lag`, { token: plain.token, body: { level: 'light' } })).status, 403);
    assert.equal((await rows()).length, n);
  });

  test('a user status change, a user delete and a settings change each write a row by the admin', { timeout: 90000 }, async () => {
    const victim = await seedUser(app);

    let n = (await rows()).length;
    assert.equal((await http_(app, 'PUT', `/api/admin/users/${victim.id}`, { token: admin.token, body: { status: 'rejected' } })).status, 200);
    let added = (await rows()).slice(n);
    assert.ok(added.some((r) => r.actor_id === admin.id && r.target === victim.id), `status change: ${JSON.stringify(added)}`);

    n = (await rows()).length;
    assert.ok([200, 204].includes((await http_(app, 'DELETE', `/api/admin/users/${victim.id}`, { token: admin.token })).status));
    added = (await rows()).slice(n);
    assert.ok(added.some((r) => r.actor_id === admin.id && r.target === victim.id), `user delete: ${JSON.stringify(added)}`);

    n = (await rows()).length;
    assert.equal((await http_(app, 'PUT', '/api/settings', { token: admin.token, body: { dns: '9.9.4.4' } })).status, 200);
    added = (await rows()).slice(n);
    assert.ok(added.length >= 1 && added.every((r) => r.actor_id === admin.id), `settings change: ${JSON.stringify(added)}`);
    assert.ok(!JSON.stringify(added).match(/private/i), 'a key reached the audit row');
  });

  test('a local sign-in success writes a row for the admin', { timeout: 90000 }, async () => {
    const n = (await rows()).length;
    assert.equal((await localLogin(app, 'admin', PW)).status, 200);
    const added = (await rows()).slice(n);
    assert.ok(added.some((r) => r.actor_id === admin.id), `sign-in success: ${JSON.stringify(added)}`);
  });

  // A row per failure would let anyone grow the table.
  test('a failed sign-in is a JSON log line, not a table row', { timeout: 90000 }, async () => {
    const n = (await rows()).length;
    const lines = jsonLines().length;
    assert.equal((await localLogin(app, 'admin', 'wrong-password-123')).status, 401);
    assert.equal((await rows()).length, n, 'a failed sign-in grew the audit table');
    assert.ok(jsonLines().length > lines, 'a failed sign-in left no JSON log line');
  });

  test('rows older than 180 days are deleted at start, newer ones kept', { timeout: 90000 }, async () => {
    const sample = (await rows()).find((r) => r.action === 'peer.lag')!;
    const ms = sample.at > 1e11;
    const day = ms ? 86_400_000 : 86_400;
    const now = ms ? Date.now() : Math.floor(Date.now() / 1000);
    await dbRun(app, "INSERT INTO audit_log (at, actor_id, action, target, detail) VALUES (?, 'x', 'test.old', 't', 'old')", [now - 181 * day]);
    await dbRun(app, "INSERT INTO audit_log (at, actor_id, action, target, detail) VALUES (?, 'x', 'test.recent', 't', 'recent')", [now - 170 * day]);
    await app.restart();
    const left = (await rows()).map((r) => r.action);
    assert.ok(!left.includes('test.old'), 'a 181-day-old row survived the start');
    assert.ok(left.includes('test.recent'), 'a 170-day-old row was deleted');
  });
});
