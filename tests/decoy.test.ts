import { after, before, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { boot, bootRefused, rawRequest, type Node } from './nodes';

const HOST = 'edge.example.test';
const SELF = { REALITY_SELF_HOST: HOST, REALITY_SELF_PORT: '8444', ADMIN_PASSWORD: 'decoy-admin-pw-123456' };

describe('the built-in decoy page', () => {
  let app: Node;
  before(async () => { app = await boot(SELF); });
  after(async () => { await app.stop(); });

  test('the self-steal host gets a neutral page: title Welcome, no product name, no domain', { timeout: 90000 }, async () => {
    const r = await rawRequest(app, '/', { host: HOST });
    assert.equal(r.status, 200);
    assert.match(String(r.headers['content-type']), /text\/html/);
    assert.match(r.body, /<title>\s*Welcome\s*<\/title>/i);
    assert.doesNotMatch(r.body, /exo|vpn|wireguard|panel|reality|xray/i);
    assert.ok(!r.body.includes(HOST));
    assert.doesNotMatch(r.body, /example\.test|exo-vpn/i);
  });

  test('any other path on that host is 404 and POST is 405', { timeout: 90000 }, async () => {
    for (const p of ['/x', '/index.html', '/health/live', '/health/ready', '/assets/index.js', '/.well-known/exo-theme.json']) {
      assert.equal((await rawRequest(app, p, { host: HOST })).status, 404, p);
    }
    assert.equal((await rawRequest(app, '/', { host: HOST, method: 'POST' })).status, 405);
  });

  test('/api/* never reaches the panel on that host', { timeout: 90000 }, async () => {
    for (const p of ['/api/auth/me', '/api/auth/config', '/api/peers', '/api/settings']) {
      const r = await rawRequest(app, p, { host: HOST });
      assert.equal(r.status, 404, p);
      assert.doesNotMatch(r.body, /message|user|peers|local/i, p);
    }
    assert.equal((await rawRequest(app, '/api/auth/config', { host: HOST, method: 'POST' })).status, 405);
  });

  test('the panel still answers on its own host name', { timeout: 90000 }, async () => {
    const r = await rawRequest(app, '/api/auth/config', { host: '127.0.0.1' });
    assert.equal(r.status, 200);
    assert.equal((await rawRequest(app, '/health/live', { host: '127.0.0.1' })).status, 200);
  });
});

describe('DECOY_PAGE_FILE', () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'exo-vpn-decoy-'));
  const file = path.join(dir, 'page.html');
  const content = '<!doctype html><title>Static edge</title><p>decoy-marker-8f3a21</p>';
  let app: Node;
  before(async () => {
    writeFileSync(file, content);
    app = await boot({ ...SELF, DECOY_PAGE_FILE: file });
  });
  after(async () => {
    await app.stop();
    rmSync(dir, { recursive: true, force: true });
  });

  test('the file content is served instead of the built-in page', { timeout: 90000 }, async () => {
    const r = await rawRequest(app, '/', { host: HOST });
    assert.equal(r.status, 200);
    assert.equal(r.body, content);
  });

  test('other paths stay 404, POST 405, /api/* 404', { timeout: 90000 }, async () => {
    assert.equal((await rawRequest(app, '/other', { host: HOST })).status, 404);
    assert.equal((await rawRequest(app, '/', { host: HOST, method: 'POST' })).status, 405);
    assert.equal((await rawRequest(app, '/api/auth/me', { host: HOST })).status, 404);
  });

  test('a DECOY_PAGE_FILE that cannot be read refuses the start, naming it', { timeout: 90000 }, async () => {
    const r = await bootRefused({ ...SELF, DECOY_PAGE_FILE: path.join(dir, 'missing.html') });
    assert.ok(r.code !== null && r.code !== 0, `started with a missing decoy file (exit ${r.code})`);
    assert.match(r.output, /DECOY_PAGE_FILE/);
    const asDir = await bootRefused({ ...SELF, DECOY_PAGE_FILE: dir });
    assert.ok(asDir.code !== null && asDir.code !== 0, 'started with a directory as the decoy file');
  });
});
