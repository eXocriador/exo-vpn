import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { boot, bootRefused, type Node } from './nodes';

const PW = 'egress-admin-pw-123456';
const xray = (app: Node) => JSON.parse(readFileSync(path.join(app.xrayDir, 'config.json'), 'utf-8'));
const wg = (app: Node) => readFileSync(path.join(app.wgDir, 'wg0.conf'), 'utf-8');

describe('the Xray API is loopback', () => {
  test('a non-loopback XRAY_API_ADDR exits non-zero naming the setting', { timeout: 90000 }, async () => {
    for (const addr of ['0.0.0.0:10085', '10.0.0.5:10085', 'example.com:10085', '[::]:10085', ':10085', '192.168.1.2:10085']) {
      const r = await bootRefused({ XRAY_API_ADDR: addr, ADMIN_PASSWORD: PW });
      assert.ok(r.code !== null && r.code !== 0, `${addr} started (exit ${r.code})`);
      assert.match(r.output, /XRAY_API_ADDR/, addr);
    }
  });

  test('loopback addresses start and the generated api.listen is loopback', { timeout: 90000 }, async () => {
    for (const addr of ['127.0.0.1:10085', '[::1]:10085']) {
      const app = await boot({ XRAY_API_ADDR: addr, ADMIN_PASSWORD: PW });
      try {
        const listen = String(xray(app).api.listen);
        assert.match(listen, /^(127\.\d+\.\d+\.\d+|\[::1\]|::1):/, `${addr} -> ${listen}`);
      } finally {
        await app.stop();
      }
    }
  });

  test('the default is loopback too', { timeout: 90000 }, async () => {
    const app = await boot({ ADMIN_PASSWORD: PW });
    try {
      assert.match(String(xray(app).api.listen), /^(127\.\d+\.\d+\.\d+|\[::1\]|::1):/);
    } finally {
      await app.stop();
    }
  });
});

describe('egress rules in both planes', () => {
  test('Xray routing blocks private ranges, SMTP 25 and BitTorrent; the freedom outbound carries finalRules for the private ranges', { timeout: 90000 }, async () => {
    const app = await boot({ ADMIN_PASSWORD: PW });
    try {
      const cfg = xray(app);
      const blocked = cfg.routing.rules.filter((r: any) => r.outboundTag === 'blocked');
      assert.ok(blocked.some((r: any) => r.ip?.includes('127.0.0.0/8') && r.ip?.includes('10.0.0.0/8')), 'private ranges');
      assert.ok(blocked.some((r: any) => r.network === 'tcp' && String(r.port) === '25'), 'SMTP 25');
      assert.ok(blocked.some((r: any) => r.protocol?.includes('bittorrent')), 'BitTorrent');

      const freedom = cfg.outbounds.find((o: any) => o.protocol === 'freedom');
      assert.ok(freedom, 'no freedom outbound');
      const text = JSON.stringify(freedom);
      assert.match(text, /finalRules/, 'the freedom outbound has no finalRules');
      assert.match(text, /block/, 'finalRules do not block');
      assert.ok(
        (text.includes('127.0.0.0/8') && text.includes('10.0.0.0/8') && text.includes('172.16.0.0/12') && text.includes('192.168.0.0/16')) ||
          text.includes('geoip:private'),
        `finalRules do not name the private ranges: ${text}`
      );
    } finally {
      await app.stop();
    }
  });

  test('WireGuard PostUp refuses every TCP and UDP packet from the tunnel to the container and keeps the FORWARD egress chain', { timeout: 90000 }, async () => {
    const app = await boot({ ADMIN_PASSWORD: PW });
    try {
      const conf = wg(app);
      const postUp = conf.split('\n').filter((l) => l.startsWith('PostUp = '));
      for (const proto of ['tcp', 'udp']) {
        const rule = postUp.find((l) => /-[AI] INPUT\b/.test(l) && /-i wg0\b/.test(l) && new RegExp(`-p ${proto}\\b`).test(l) && /-j (DROP|REJECT)\b/.test(l));
        assert.ok(rule, `no INPUT rule refusing ${proto} from wg0`);
        assert.doesNotMatch(rule!, /--dports?\b|--sport/, `${proto} INPUT rule is limited to ports: ${rule}`);
      }
      assert.ok(!postUp.some((l) => /INPUT/.test(l) && /--dport 3000\b/.test(l)), 'the old port-3000-only rule is still there');

      const jump = postUp.findIndex((l) => l.includes('-I FORWARD 1 -i wg0 -j EXO-EGRESS'));
      const accept = postUp.findIndex((l) => l.includes('-A FORWARD -i wg0 -j ACCEPT'));
      assert.ok(jump >= 0 && jump < accept, 'the egress chain is not hooked ahead of the forward ACCEPT');
      assert.match(conf, /-p tcp --dport 25 -j REJECT/);
      assert.match(conf, /PostDown = iptables -X EXO-EGRESS/);
    } finally {
      await app.stop();
    }
  });
});
