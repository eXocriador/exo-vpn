import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { boot, bootRefused, http_ } from './nodes';

const PW = 'ext-admin-password-123456';
const tmp = () => mkdtempSync(path.join(os.tmpdir(), 'exo-vpn-ext-'));
const put = (dir: string, name: string, src: string) => writeFileSync(path.join(dir, name), src);

describe('extensions', () => {
  test('a valid *.mjs is registered in name order, awaited, and its routes answer with no session and no Origin', { timeout: 90000 }, async () => {
    const dir = tmp();
    // written out of order on purpose: the load order is the file name order
    put(dir, '20-second.mjs', `
      export function register({ app }) {
        (globalThis.__order ??= []).push('second');
        app.post('/ext/echo', (req, res) => res.json({ ok: true }));
        app.get('/api/auth/config', (req, res) => res.json({ shadowed: true }));
      }`);
    put(dir, '10-first.mjs', `
      export async function register({ app, api }) {
        await new Promise((r) => setTimeout(r, 300));
        (globalThis.__order ??= []).push('first');
        app.get('/ext/order', (req, res) => res.json({ order: globalThis.__order }));
        app.get('/api/ext-probe', (req, res) => res.json({ ok: true }));
        app.get('/ext/api', async (req, res) => res.json({
          keys: Object.keys(api).sort(),
          siteUrl: typeof api.siteUrl,
          log: typeof api.log,
          users: Object.keys(api.users ?? {}).sort(),
          peers: Object.keys(api.peers ?? {}).sort(),
          settings: Object.keys(api.settings ?? {}).sort(),
          verify: api.oidc && typeof api.oidc.verify === 'function' ? (await api.oidc.verify('x.y.z', { typ: 'JWT', maxAgeS: 60 })) ?? null : null,
        }));
      }`);
    put(dir, 'notes.txt', 'not an extension');
    put(dir, 'ignored.js', 'this is not valid javascript {{{');
    const app = await boot({ ADMIN_PASSWORD: PW, EXTENSIONS_DIR: dir });
    try {
      const order = await fetch(`${app.baseUrl}/ext/order`);
      assert.equal(order.status, 200, app.log());
      assert.deepEqual((await order.json()).order, ['first', 'second']);

      assert.equal((await fetch(`${app.baseUrl}/api/ext-probe`)).status, 200, 'an extension route needed a session');
      const post = await fetch(`${app.baseUrl}/ext/echo`, { method: 'POST' });
      assert.equal(post.status, 200, 'an extension POST needed an Origin');

      const shadowed = await fetch(`${app.baseUrl}/api/auth/config`);
      assert.deepEqual(await shadowed.json(), { shadowed: true }, 'extensions run after the panel routes');

      const surface = await (await fetch(`${app.baseUrl}/ext/api`)).json();
      assert.equal(surface.siteUrl, 'string');
      assert.equal(surface.log, 'function');
      assert.deepEqual(surface.users, ['byOidcSub', 'erase', 'export']);
      assert.deepEqual(surface.peers, ['clientConfig', 'count', 'create', 'list', 'stats', 'traffic']);
      assert.deepEqual(surface.settings, ['maxPeersPerUser']);
      assert.equal(surface.verify, null, 'oidc.verify did not give null with OIDC off');

      // the panel's own gate is untouched for everything else
      assert.equal((await http_(app, 'GET', '/api/peers')).status, 401);
    } finally {
      await app.stop();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('a missing directory logs a warning and the start continues', { timeout: 90000 }, async () => {
    const missing = path.join(tmp(), 'nope');
    const app = await boot({ ADMIN_PASSWORD: PW, EXTENSIONS_DIR: missing });
    try {
      assert.match(app.log(), /warn/i);
      assert.ok(app.log().includes(missing) || app.log().includes('EXTENSIONS_DIR'), 'the warning does not name the directory');
      assert.equal((await http_(app, 'GET', '/api/auth/config')).status, 200);
    } finally {
      await app.stop();
    }
  });

  test('an empty directory is fine', { timeout: 90000 }, async () => {
    const dir = tmp();
    mkdirSync(path.join(dir, 'sub'));
    const app = await boot({ ADMIN_PASSWORD: PW, EXTENSIONS_DIR: dir });
    await app.stop();
    rmSync(dir, { recursive: true, force: true });
  });

  test('a file without register stops the start, naming the file', { timeout: 90000 }, async () => {
    const dir = tmp();
    put(dir, 'ok.mjs', 'export function register() {}');
    put(dir, 'no-register.mjs', 'export const x = 1;');
    const r = await bootRefused({ ADMIN_PASSWORD: PW, EXTENSIONS_DIR: dir });
    rmSync(dir, { recursive: true, force: true });
    assert.ok(r.code !== null && r.code !== 0, `started (exit ${r.code})`);
    assert.match(r.output, /no-register\.mjs/);
  });

  test('a register that throws, sync or async, stops the start naming the file', { timeout: 90000 }, async () => {
    for (const [name, src] of [
      ['boom-sync.mjs', 'export function register() { throw new Error("boom"); }'],
      ['boom-async.mjs', 'export async function register() { await null; throw new Error("boom"); }'],
      ['boom-import.mjs', 'throw new Error("boom at import");']
    ]) {
      const dir = tmp();
      put(dir, name!, src!);
      const r = await bootRefused({ ADMIN_PASSWORD: PW, EXTENSIONS_DIR: dir });
      rmSync(dir, { recursive: true, force: true });
      assert.ok(r.code !== null && r.code !== 0, `${name} started (exit ${r.code})`);
      assert.match(r.output, new RegExp(name!.replace('.', '\\.')));
    }
  });
});
