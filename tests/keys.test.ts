import { after, before, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import path from 'node:path';
import { COOKIE, adminToken, boot, http_, seedUser, type Node } from './nodes';

const PW = 'keys-admin-password-123';
const wgConf = (app: Node) => readFileSync(path.join(app.wgDir, 'wg0.conf'), 'utf-8');
const xrayText = (app: Node) => readFileSync(path.join(app.xrayDir, 'config.json'), 'utf-8');
const mode = (p: string) => statSync(p).mode & 0o777;

async function getText(app: Node, url: string, token: string) {
  const res = await fetch(`${app.baseUrl}${url}`, { headers: { Cookie: `${COOKIE}=${token}` } });
  return { status: res.status, text: await res.text(), headers: res.headers };
}

describe('key material stays out of the settings payload and the logs', () => {
  let app: Node;
  let admin: { token: string; id: string };
  before(async () => {
    app = await boot({ ADMIN_PASSWORD: PW });
    admin = await adminToken(app, PW);
  });
  after(async () => { await app.stop(); });

  test('GET /api/settings never contains private_key or xray_private_key (or their values)', { timeout: 90000 }, async () => {
    const r = await http_(app, 'GET', '/api/settings', { token: admin.token });
    assert.equal(r.status, 200);
    const keys = Object.keys(r.body);
    assert.ok(!keys.includes('private_key') && !keys.includes('xray_private_key'));
    assert.ok(!keys.some((k) => /private|secret|preshared/i.test(k)), keys.join(','));
    const secrets = [...wgConf(app).matchAll(/^PrivateKey\s*=\s*(\S+)/gm)].map((m) => m[1]!);
    secrets.push(...[...xrayText(app).matchAll(/"privateKey"\s*:\s*"([^"]+)"/g)].map((m) => m[1]!));
    assert.ok(secrets.length >= 1, 'no server private key found in the generated configs to look for');
    for (const s of secrets) assert.ok(!JSON.stringify(r.body).includes(s), 'a server private key is in the settings payload');
  });

  test('a run that creates peers and fetches configs and QR codes logs no key, UUID, token or password', { timeout: 90000 }, async () => {
    const user = await seedUser(app);
    const secrets = new Set<string>([PW, admin.token, user.token]);
    for (const token of [admin.token, user.token]) {
      for (const protocol of ['wg', 'vless'] as const) {
        const made = await http_(app, 'POST', '/api/peers', { token, body: { name: `${protocol}-dev`, protocol } });
        assert.equal(made.status, 201);
        if (made.body.uuid) secrets.add(made.body.uuid);
        const cfg = await getText(app, `/api/peers/${made.body.id}/config`, token);
        assert.equal(cfg.status, 200);
        for (const m of cfg.text.matchAll(/^(?:PrivateKey|PresharedKey)\s*=\s*(\S+)/gm)) secrets.add(m[1]!);
        for (const m of cfg.text.matchAll(/vless:\/\/([0-9a-f-]{36})@/g)) secrets.add(m[1]!);
        assert.equal((await http_(app, 'GET', `/api/peers/${made.body.id}/qrcode`, { token })).status, 200);
      }
    }
    // the server's own keys, and a few error paths that tend to log request data
    for (const m of wgConf(app).matchAll(/^(?:PrivateKey|PresharedKey)\s*=\s*(\S+)/gm)) secrets.add(m[1]!);
    for (const m of xrayText(app).matchAll(/"(?:privateKey|id)"\s*:\s*"([^"]+)"/g)) secrets.add(m[1]!);
    await http_(app, 'POST', '/api/peers', { token: admin.token, body: { name: 'x', protocol: 'nope' } });
    await http_(app, 'GET', '/api/peers/does-not-exist/config', { token: admin.token });
    await http_(app, 'PUT', '/api/settings', { token: admin.token, body: { dns: 'bad;dns' } });
    await http_(app, 'POST', '/api/auth/local', { body: { username: 'admin', password: 'wrong-password-123' } });
    secrets.add('wrong-password-123');

    const long = [...secrets].filter((s) => s.length >= 20 || s === PW);
    assert.ok(long.length >= 8, `only ${long.length} secrets collected, the test is not looking at enough`);
    const log = app.log();
    for (const s of long) assert.ok(!log.includes(s), `a secret of length ${s.length} (${s.slice(0, 4)}...) is in the log`);
  });
});

describe('files are private', () => {
  let app: Node;
  let admin: { token: string; id: string };
  before(async () => {
    // umask 022 on the parent: the process must set its own.
    app = await boot({ ADMIN_PASSWORD: PW }, { umask: '022' });
    admin = await adminToken(app, PW);
  });
  after(async () => { await app.stop(); });

  const confFiles = (app: Node) => [path.join(app.wgDir, 'wg0.conf'), path.join(app.xrayDir, 'config.json')];

  test('wg0.conf and config.json are 0600 after the start and after every sync', { timeout: 90000 }, async () => {
    for (const f of confFiles(app)) assert.equal(mode(f), 0o600, `${f} after start`);
    await http_(app, 'POST', '/api/peers', { token: admin.token, body: { name: 'sync-wg', protocol: 'wg' } });
    await http_(app, 'POST', '/api/peers', { token: admin.token, body: { name: 'sync-vless', protocol: 'vless' } });
    for (const f of confFiles(app)) assert.equal(mode(f), 0o600, `${f} after peer create`);
    assert.equal((await http_(app, 'PUT', '/api/settings', { token: admin.token, body: { dns: '9.9.4.4', xray_sni: 'www.bing.com', xray_dest: 'www.bing.com:443' } })).status, 200);
    for (const f of confFiles(app)) assert.equal(mode(f), 0o600, `${f} after settings change`);
  });

  test('nothing the process created in its data dir is group- or world-readable', { timeout: 90000 }, () => {
    const files: string[] = [];
    const walk = (d: string) => {
      for (const e of readdirSync(d)) {
        const p = path.join(d, e);
        if (statSync(p).isDirectory()) walk(p);
        else files.push(p);
      }
    };
    walk(app.dbDir);
    assert.ok(files.length >= 1);
    for (const f of files) assert.equal(mode(f) & 0o077, 0, `${f} is ${mode(f).toString(8)}`);
    assert.ok(existsSync(path.join(app.dbDir, 'wg_manager.sqlite')));
  });
});

describe('peer names never reach the config files', () => {
  let app: Node;
  let admin: { token: string; id: string };
  before(async () => {
    app = await boot({ ADMIN_PASSWORD: PW });
    admin = await adminToken(app, PW);
  });
  after(async () => { await app.stop(); });

  const sections = (text: string) =>
    text.split(/^\[/m).slice(1).map((s) => '[' + s.trim()).reduce<Record<string, string[]>>((acc, s) => {
      const head = s.split('\n')[0]!;
      (acc[head] ??= []).push(s);
      return acc;
    }, {});

  test('a name with a newline, CR, NUL or another control character answers 400 and creates nothing', { timeout: 90000 }, async () => {
    const before1 = (await http_(app, 'GET', '/api/peers', { token: admin.token })).body.length;
    const bad = ['\n', '\r', '\0', '\t', '\u0007', '\u001b', '\u007f', '\u0085', '\u009f', '\u2028', '\u2029'];
    for (const c of bad) {
      for (const protocol of ['wg', 'vless']) {
        const name = `ab${c}cd`;
        const r = await http_(app, 'POST', '/api/peers', { token: admin.token, body: { name, protocol } });
        assert.equal(r.status, 400, `accepted ${JSON.stringify(name)} (${protocol})`);
      }
    }
    const injected = await http_(app, 'POST', '/api/peers', { token: admin.token, body: { name: 'x\nPostUp = id', protocol: 'wg' } });
    assert.equal(injected.status, 400);
    assert.equal((await http_(app, 'GET', '/api/peers', { token: admin.token })).body.length, before1);
  });

  test('bounds: 2 and 48 characters are accepted, 1 and 49 are not', { timeout: 90000 }, async () => {
    for (const [name, ok] of [['ab', true], ['a'.repeat(48), true], ['a', false], ['a'.repeat(49), false], ['  a  ', false]] as const) {
      const r = await http_(app, 'POST', '/api/peers', { token: admin.token, body: { name, protocol: 'wg' } });
      assert.equal(r.status, ok ? 201 : 400, JSON.stringify(name));
    }
  });

  test('quotes, backslash, #, brackets, =, % and emoji are accepted and leave both configs well-formed', { timeout: 90000 }, async () => {
    const wgBefore = sections(wgConf(app));
    const xrayBefore = JSON.parse(xrayText(app));
    const names = ['q"uote name', 'back\\slash', 'hash#tag', '[bracket]', 'eq=ual', 'per%cent', 'phone 📱', 'all"\\#[]=%😀'];
    const vless: Array<{ id: string; name: string }> = [];
    for (const name of names) {
      const w = await http_(app, 'POST', '/api/peers', { token: admin.token, body: { name, protocol: 'wg' } });
      assert.equal(w.status, 201, JSON.stringify(name));
      const v = await http_(app, 'POST', '/api/peers', { token: admin.token, body: { name, protocol: 'vless' } });
      assert.equal(v.status, 201, JSON.stringify(name));
      vless.push({ id: v.body.id, name });
    }

    const list = (await http_(app, 'GET', '/api/peers', { token: admin.token })).body as any[];
    const enabledWg = list.filter((p) => p.protocol === 'wg' && p.status === 'enabled').length;
    const enabledVless = list.filter((p) => p.protocol === 'vless' && p.status === 'enabled').length;

    const conf = wgConf(app);
    const wgAfter = sections(conf);
    assert.equal(wgAfter['[Interface]']?.length, 1);
    assert.deepEqual(wgAfter['[Interface]'], wgBefore['[Interface]'], 'the [Interface] section changed');
    assert.equal(wgAfter['[Peer]']?.length ?? 0, enabledWg, 'one [Peer] per enabled WireGuard peer');
    for (const line of conf.split('\n')) {
      assert.match(line, /^(\s*$|\[(Interface|Peer)\]$|#.*$|[A-Za-z]+ = .*$)/, `a line that is not valid wg0.conf: ${JSON.stringify(line)}`);
    }

    const text = xrayText(app);
    const xray = JSON.parse(text);
    assert.deepEqual(xray.inbounds.map((i: any) => i.tag), xrayBefore.inbounds.map((i: any) => i.tag));
    const main = xray.inbounds.find((i: any) => i.tag === 'vless-in');
    assert.equal(main.settings.clients.length, enabledVless);
    const ids = new Set(list.map((p) => p.id));
    for (const c of main.settings.clients) assert.ok(ids.has(c.email), `a client email that is not a peer id: ${c.email}`);

    for (const name of names) {
      assert.ok(!conf.includes(name), `the name ${JSON.stringify(name)} is in wg0.conf`);
      assert.ok(!text.includes(JSON.stringify(name).slice(1, -1)), `the name ${JSON.stringify(name)} is in config.json`);
    }

    for (const { id, name } of vless) {
      const cfg = await getText(app, `/api/peers/${id}/config`, admin.token);
      assert.equal(cfg.status, 200);
      const uri = cfg.text.trim().split('\n').find((l) => l.startsWith('vless://'));
      assert.ok(uri, 'no vless URI');
      const hash = uri!.indexOf('#');
      assert.ok(hash > 0, 'no fragment');
      assert.equal(decodeURIComponent(uri!.slice(hash + 1)), name);
      assert.doesNotMatch(uri!.slice(hash + 1), /[\s"\\]/, 'the fragment is not percent-encoded');
    }
  });

  test('the download file name is a slug', { timeout: 90000 }, async () => {
    const made = await http_(app, 'POST', '/api/peers', { token: admin.token, body: { name: 'q"uo\\te #1 📱', protocol: 'wg' } });
    const cfg = await getText(app, `/api/peers/${made.body.id}/config`, admin.token);
    const disposition = cfg.headers.get('content-disposition') ?? '';
    assert.match(disposition, /attachment/);
    const file = disposition.match(/filename="?([^";]+)"?/)?.[1] ?? '';
    assert.match(file, /^[A-Za-z0-9._-]+$/, disposition);
  });
});

describe('settings values with shell metacharacters', () => {
  let app: Node;
  let admin: { token: string; id: string };
  before(async () => {
    app = await boot({ ADMIN_PASSWORD: PW });
    admin = await adminToken(app, PW);
  });
  after(async () => { await app.stop(); });

  const RULE_FIELDS = ['network_interface', 'address', 'dns', 'endpoint', 'port', 'xray_dest', 'xray_sni', 'xray_short_id', 'xray_port'];
  const PAYLOADS = ['eth0;id', 'a$(id)b', 'a`id`b', 'a\nPostUp = id', 'a && b', 'a | b', "a'b", 'a"b'];

  test('every rule field answers 400 for each payload and nothing is written', { timeout: 90000 }, async () => {
    const before1 = (await http_(app, 'GET', '/api/settings', { token: admin.token })).body;
    const wg = wgConf(app);
    const xr = xrayText(app);
    for (const field of RULE_FIELDS) {
      for (const payload of PAYLOADS) {
        const r = await http_(app, 'PUT', '/api/settings', { token: admin.token, body: { [field]: payload } });
        assert.equal(r.status, 400, `${field} accepted ${JSON.stringify(payload)}`);
      }
    }
    assert.deepEqual((await http_(app, 'GET', '/api/settings', { token: admin.token })).body, before1);
    assert.equal(wgConf(app), wg);
    assert.equal(xrayText(app), xr);
  });

  test('no setting the panel returns can be set to a metacharacter value (read-only ones are ignored, not written)', { timeout: 90000 }, async () => {
    const before1 = (await http_(app, 'GET', '/api/settings', { token: admin.token })).body;
    for (const key of Object.keys(before1)) {
      for (const payload of PAYLOADS) {
        const r = await http_(app, 'PUT', '/api/settings', { token: admin.token, body: { [key]: payload } });
        assert.ok(r.status >= 400 || r.status === 200, `${key}: ${r.status}`);
        const now = (await http_(app, 'GET', '/api/settings', { token: admin.token })).body;
        assert.deepEqual(now, before1, `${key}=${JSON.stringify(payload)} (HTTP ${r.status}) changed the settings`);
      }
    }
  });

  test('a body with one good and one bad value writes neither', { timeout: 90000 }, async () => {
    const before1 = (await http_(app, 'GET', '/api/settings', { token: admin.token })).body;
    const r = await http_(app, 'PUT', '/api/settings', { token: admin.token, body: { dns: '9.9.9.9', network_interface: 'eth0; id' } });
    assert.equal(r.status, 400);
    assert.deepEqual((await http_(app, 'GET', '/api/settings', { token: admin.token })).body, before1);
  });
});
