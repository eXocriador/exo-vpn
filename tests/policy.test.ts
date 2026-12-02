import { after, before, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { adminToken, boot, bootRefused, dbAll, dbRun, http_, postLogout, seedUser, startProvider, oidcEnv, oidcSignIn, me, type Node } from './nodes';

const PW = 'policy-admin-pw-123456';
const HOST = '203.0.113.9';

const wgConf = (app: Node) => readFileSync(path.join(app.wgDir, 'wg0.conf'), 'utf-8');
const xrayConf = (app: Node) => JSON.parse(readFileSync(path.join(app.xrayDir, 'config.json'), 'utf-8'));

describe("the host's own address", () => {
  let app: Node;
  before(async () => { app = await boot({ ADMIN_PASSWORD: PW, HOST_ADDRESSES: HOST, HOST_OPEN_PORTS: 'tcp:22,tcp:443,udp:49160-49359' }); });
  after(async () => { await app.stop(); });

  test('WireGuard lets clients reach only the open ports on it, and refuses multicast and reserved ranges', { timeout: 90000 }, () => {
    const up = wgConf(app).split('\n').filter((l) => l.startsWith('PostUp = '));
    const host = up.filter((l) => l.includes(`-d ${HOST}`));
    assert.deepEqual(host.map((l) => l.replace(/^PostUp = iptables -A EXO-EGRESS /, '')), [
      `-d ${HOST} -p tcp -m multiport --dports 22,443 -j RETURN`,
      `-d ${HOST} -p udp -m multiport --dports 49160:49359 -j RETURN`,
      `-d ${HOST} -j REJECT --reject-with icmp-net-prohibited`,
    ]);
    const chainStart = up.findIndex((l) => l.includes('-N EXO-EGRESS'));
    assert.ok(up.indexOf(host[0]!) === chainStart + 1, 'the host rules come first in the chain');
    assert.ok(up.some((l) => l.includes('224.0.0.0/4') && l.includes('240.0.0.0/4') && l.includes('REJECT')));
  });

  test('Xray routes the open ports on it directly, blocks the rest, and checks it again at dial time', { timeout: 90000 }, () => {
    const cfg = xrayConf(app);
    const rules = cfg.routing.rules as Array<Record<string, unknown>>;
    const hostRules = rules.filter((r) => Array.isArray(r.ip) && (r.ip as string[]).includes(HOST));
    assert.deepEqual(hostRules.map((r) => [r.network ?? '', r.port ?? '', r.outboundTag]), [
      ['tcp', '22,443', 'direct'],
      ['udp', '49160-49359', 'direct'],
      ['', '', 'blocked'],
    ]);
    assert.ok(rules.findIndex((r) => r === hostRules[0]) > rules.findIndex((r) => r.protocol), 'BitTorrent is matched before the host allow');
    const final = cfg.outbounds.find((o: { tag: string }) => o.tag === 'direct').settings.finalRules;
    assert.deepEqual(final.slice(0, 2).map((r: Record<string, unknown>) => [r.action, r.network, r.port]), [['allow', 'tcp', '22,443'], ['allow', 'udp', '49160-49359']]);
    const block = final.at(-1);
    assert.equal(block.action, 'block');
    for (const ip of [HOST, '224.0.0.0/4', '240.0.0.0/4', '10.0.0.0/8']) assert.ok(block.ip.includes(ip), ip);
  });

  test('a malformed HOST_ADDRESSES or HOST_OPEN_PORTS refuses the start', { timeout: 90000 }, async () => {
    for (const env of [{ HOST_ADDRESSES: '203.0.113.9; id' }, { HOST_OPEN_PORTS: 'tcp:22;id' }, { HOST_OPEN_PORTS: 'tcp:0' }, { HOST_OPEN_PORTS: 'sctp:22' }]) {
      const r = await bootRefused(env);
      assert.ok(r.code !== null && r.code !== 0, `${JSON.stringify(env)} started`);
      assert.match(r.output, /HOST_(ADDRESSES|OPEN_PORTS)/);
    }
  });
});

describe('a device an admin turned off', () => {
  let app: Node;
  let admin: { token: string; id: string };
  before(async () => {
    app = await boot({ ADMIN_PASSWORD: PW });
    admin = await adminToken(app, PW);
  });
  after(async () => { await app.stop(); });

  const make = async (token: string, name: string) => {
    const r = await http_(app, 'POST', '/api/peers', { token, body: { name, protocol: 'wg' } });
    assert.equal(r.status, 201, JSON.stringify(r.body));
    return r.body.id as string;
  };
  const status = (token: string, id: string, value: string) => http_(app, 'PUT', `/api/peers/${id}`, { token, body: { status: value } });
  const row = async (id: string) => (await dbAll<{ status: string; locked: number }>(app, 'SELECT status, locked FROM peers WHERE id = ?', [id]))[0]!;

  test('stays off for its owner until an admin turns it on', { timeout: 90000 }, async () => {
    const person = await seedUser(app);
    const id = await make(person.token, 'phone');
    assert.equal((await status(admin.token, id, 'disabled')).status, 200);
    const refused = await status(person.token, id, 'enabled');
    assert.equal(refused.status, 403);
    assert.equal(refused.body.message, 'An admin disabled this device');
    assert.deepEqual({ ...(await row(id)) }, { status: 'disabled', locked: 1 });
    const listed = (await http_(app, 'GET', '/api/peers', { token: person.token })).body.find((p: { id: string }) => p.id === id);
    assert.equal(listed.locked, true);
    assert.equal((await status(admin.token, id, 'enabled')).status, 200);
    assert.deepEqual({ ...(await row(id)) }, { status: 'enabled', locked: 0 });
    // Unlocked again: the owner's own off and on both work.
    assert.equal((await status(person.token, id, 'disabled')).status, 200);
    assert.equal((await status(person.token, id, 'enabled')).status, 200);
  });

  test('approving the account again brings back each device as it was', { timeout: 90000 }, async () => {
    const person = await seedUser(app);
    const locked = await make(person.token, 'locked-one');
    const ownOff = await make(person.token, 'own-off');
    const on = await make(person.token, 'still-on');
    await status(admin.token, locked, 'disabled');
    await status(person.token, ownOff, 'disabled');
    const [lockedKey, ownOffKey, onKey] = await Promise.all([locked, ownOff, on].map(async (id) =>
      (await dbAll<{ public_key: string }>(app, 'SELECT public_key FROM peers WHERE id = ?', [id]))[0]!.public_key));
    for (const s of ['rejected', 'approved']) {
      assert.equal((await http_(app, 'PUT', `/api/admin/users/${person.id}`, { token: admin.token, body: { status: s } })).status, 200);
    }
    assert.equal((await row(locked)).status, 'disabled');
    assert.equal((await row(ownOff)).status, 'disabled');
    assert.equal((await row(on)).status, 'enabled');
    const conf = wgConf(app);
    assert.ok(conf.includes(onKey) && !conf.includes(lockedKey) && !conf.includes(ownOffKey));
    assert.equal((await status(person.token, locked, 'enabled')).status, 403);
  });

  test('a plain user sees the uptime and their own device count, not the host or other accounts', { timeout: 90000 }, async () => {
    const person = await seedUser(app);
    await make(person.token, 'counted');
    const r = await http_(app, 'GET', '/api/status', { token: person.token });
    assert.equal(r.status, 200);
    assert.deepEqual(Object.keys(r.body).sort(), ['peersCount', 'uptime']);
    assert.equal(r.body.peersCount, 1);
    const full = await http_(app, 'GET', '/api/status', { token: admin.token });
    assert.ok('ramTotal' in full.body && 'usersCount' in full.body && full.body.peersCount > 1);
  });
});

describe('settings shapes that would break the planes', () => {
  let app: Node;
  let token: string;
  before(async () => {
    app = await boot({ ADMIN_PASSWORD: PW });
    ({ token } = await adminToken(app, PW));
  });
  after(async () => { await app.stop(); });

  test('a subnet with an octet over 255 or a prefix outside /16../30, and an unbracketed IPv6 endpoint, are refused', { timeout: 90000 }, async () => {
    for (const body of [{ address: '999.1.1.1/24' }, { address: '10.8.0.1/99' }, { address: '10.8.0.1/8' }, { endpoint: '2001:db8::1' }]) {
      assert.equal((await http_(app, 'PUT', '/api/settings', { token, body })).status, 400, JSON.stringify(body));
    }
    assert.equal((await http_(app, 'PUT', '/api/settings', { token, body: { endpoint: '[2001:db8::1]' } })).status, 200);
  });

  test('addresses come from the whole subnet and nothing outside it is handed out', { timeout: 90000 }, async () => {
    assert.equal((await http_(app, 'PUT', '/api/settings', { token, body: { address: '10.9.0.1/30' } })).status, 200);
    const first = await http_(app, 'POST', '/api/peers', { token, body: { name: 'only-one', protocol: 'wg' } });
    assert.equal(first.status, 201, JSON.stringify(first.body));
    const [{ ip_address }] = await dbAll<{ ip_address: string }>(app, 'SELECT ip_address FROM peers WHERE id = ?', [first.body.id]);
    assert.equal(ip_address, '10.9.0.2');
    const second = await http_(app, 'POST', '/api/peers', { token, body: { name: 'no-room', protocol: 'wg' } });
    assert.equal(second.status, 503, JSON.stringify(second.body));
    await dbRun(app, "DELETE FROM peers WHERE ip_address LIKE '10.9.0.%'");
  });
});

describe('back-channel logout token type', () => {
  test('a validly signed token without typ logout+jwt is refused', { timeout: 90000 }, async () => {
    const provider = await startProvider();
    const app = await boot(oidcEnv(provider, { OIDC_DEFAULT_STATUS: 'approved' }));
    try {
      const signIn = await oidcSignIn(app, provider);
      assert.ok(signIn.token);
      // Signed by the provider's own key with the logout claims, but typed as a plain JWT (an id token, say).
      assert.equal(await postLogout(app, provider.logoutToken({}, { typ: 'JWT' })), 400);
      assert.equal((await me(app, signIn.token!)).status, 200);
      assert.equal(await postLogout(app, provider.logoutToken()), 200);
    } finally {
      await app.stop();
      await provider.stop();
    }
  });
});
