import { after, before, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { call, startWithAdmin, withDb, type Instance } from './helpers';

// The instance's scratch root is two levels above its database file.
const rootOf = (app: Instance) => path.dirname(path.dirname(app.dbPath));
const readXray = (app: Instance) => JSON.parse(readFileSync(path.join(rootOf(app), 'xray/config.json'), 'utf-8'));

describe('both data planes refuse the same egress', () => {
  let app: Instance;
  before(async () => { ({ app } = await startWithAdmin()); });
  after(async () => { await app.stop(); });

  test('wg0.conf filters SMTP 25, private ranges and BitTorrent before it forwards', () => {
    const conf = readFileSync(path.join(rootOf(app), 'wg/wg0.conf'), 'utf-8');
    const postUp = conf.split('\n').filter((l) => l.startsWith('PostUp = '));
    const jump = postUp.findIndex((l) => l.includes('-I FORWARD 1 -i wg0 -j EXO-EGRESS'));
    const accept = postUp.findIndex((l) => l.includes('-A FORWARD -i wg0 -j ACCEPT'));
    assert.ok(jump >= 0 && jump < accept, 'the egress chain is not hooked ahead of the forward ACCEPT');
    assert.match(conf, /-p tcp --dport 25 -j REJECT/);
    assert.doesNotMatch(conf, /--dport (465|587)\b/, 'mail submission ports must stay open');
    assert.match(conf, /-d [^ ]*172\.16\.0\.0\/12[^ ]* -j REJECT/);
    assert.match(conf, /--dport 6881:6889 -j DROP/);
    assert.match(conf, /--string 'BitTorrent protocol' -j DROP/);
    assert.match(conf, /PostDown = iptables -X EXO-EGRESS/);
    assert.ok(!postUp.some((l) => l.includes('#')), 'wg-quick cuts a line at #');
  });

  test('Xray routes the same traffic to the blackhole', () => {
    const routing = readXray(app).routing;
    assert.equal(routing.domainStrategy, 'IPIfNonMatch');
    const blocked = routing.rules.filter((r: any) => r.outboundTag === 'blocked');
    assert.ok(blocked.some((r: any) => r.protocol?.includes('bittorrent')));
    assert.ok(blocked.some((r: any) => r.network === 'tcp' && r.port === '25'));
    assert.ok(blocked.some((r: any) => r.ip?.includes('127.0.0.0/8') && r.ip?.includes('10.0.0.0/8')));
    assert.ok(blocked.some((r: any) => String(r.port).includes('6881-6889')));
  });
});

describe('self-steal, and an older inbound kept while clients move', () => {
  const SELF = { REALITY_SELF_HOST: 'edge.example.test', REALITY_SELF_PORT: '8444' };
  let app: Instance;
  let token: string;
  let peerId: string;

  before(async () => {
    ({ app, admin: { token } } = await startWithAdmin(SELF));
    // The previous REALITY inbound, as an operator keeps it while installed links move over.
    await withDb(app, async (run) => {
      for (const [key, value] of [['xray_legacy_port', '8443'], ['xray_legacy_dest', 'www.microsoft.com:443'], ['xray_legacy_sni', 'www.microsoft.com']]) {
        await run('INSERT INTO settings (key, value) VALUES (?, ?)', [key, value]);
      }
    });
    const peer = await call(app, 'POST', '/api/peers', { token, body: { name: 'phone', protocol: 'vless' } });
    assert.equal(peer.status, 201);
    peerId = peer.body.id;
  });
  after(async () => {
    await app.stop();
  });

  test('the config carries both inbounds with the same clients', () => {
    const inbounds = readXray(app).inbounds;
    const main = inbounds.find((i: any) => i.tag === 'vless-in');
    const legacy = inbounds.find((i: any) => i.tag === 'vless-legacy');
    assert.equal(main.port, 8444);
    assert.equal(main.streamSettings.realitySettings.dest, 'edge.example.test:443');
    assert.deepEqual(main.streamSettings.realitySettings.serverNames, ['edge.example.test']);
    assert.equal(legacy.port, 8443);
    assert.deepEqual(legacy.streamSettings.realitySettings.serverNames, ['www.microsoft.com']);
    assert.deepEqual(
      main.settings.clients.map((c: any) => c.id),
      legacy.settings.clients.map((c: any) => c.id)
    );
    assert.equal(main.settings.clients.length, 1);
  });

  test('the link the panel hands out is the main one', async () => {
    const res = await call(app, 'GET', `/api/peers/${peerId}/config`, { token });
    assert.equal(res.status, 200);
    assert.match(String(res.body), /:8444\?/);
    assert.match(String(res.body), /sni=edge\.example\.test/);
  });

  test('the old port cannot be taken by the main inbound', async () => {
    const res = await call(app, 'PUT', '/api/settings', { token, body: { xray_port: '8443' } });
    assert.equal(res.status, 400);
  });

  test('the self-steal host gets a plain page, never the panel', async () => {
    const get = (p: string) =>
      new Promise<{ status: number; body: string }>((resolve, reject) => {
        const url = new URL(app.baseUrl);
        http
          .get({ host: url.hostname, port: url.port, path: p, headers: { Host: 'edge.example.test' } }, (res) => {
            let body = '';
            res.on('data', (d) => (body += d));
            res.on('end', () => resolve({ status: res.statusCode ?? 0, body }));
          })
          .on('error', reject);
      });
    const root = await get('/');
    assert.equal(root.status, 200);
    assert.match(root.body, /<title>Welcome<\/title>/);
    assert.equal((await get('/api/auth/me')).status, 404);
    assert.equal((await get('/health/ready')).status, 404);
  });
});
