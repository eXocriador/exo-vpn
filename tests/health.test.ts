import { after, before, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { call, startServer, type Instance } from './helpers';

/**
 * A catch-all SPA shell once answered 200 on both probes; the last test fails
 * first if that fallback returns.
 */
describe('health probes', () => {
  let app: Instance;
  before(async () => { app = await startServer(); });
  after(async () => { await app.stop(); });

  test('/health/live answers without dependencies or a session', async () => {
    const res = await call(app, 'GET', '/health/live');
    assert.equal(res.status, 200);
    assert.equal(res.body.status, 'ok');
    assert.deepEqual(res.body.checks, {});
    assert.ok(typeof res.body.version === 'string');
  });

  test('/health/ready names each plane separately', async () => {
    const res = await call(app, 'GET', '/health/ready');
    assert.equal(res.status, 200);
    // No wg/xray binaries: mock mode, which outside production is `skip`, not `fail`.
    assert.deepEqual(res.body.checks, { db: 'ok', wg: 'skip', xray: 'skip' });
    assert.equal(res.body.status, 'ok');
  });

  test('an unknown path is a 404, not the page shell', async () => {
    for (const path of ['/no-such-path', '/assets/not-a-real-bundle.js', '/health/nope']) {
      const res = await call(app, 'GET', path);
      assert.equal(res.status, 404, `${path} answered ${res.status}`);
    }
  });

  test('/robots.txt is text/plain and closes the site to indexing', async () => {
    const res = await fetch(`${app.baseUrl}/robots.txt`);
    assert.equal(res.status, 200);
    assert.match(res.headers.get('content-type') ?? '', /^text\/plain/);
    assert.match(await res.text(), /^Disallow: \/$/m);
  });

  // dist/public is there only after `vite build`; the image's test stage runs before it, the live probe covers that case.
  test('/favicon.ico serves the icon once the frontend is built', { skip: !existsSync(join(process.cwd(), 'dist/public/icon.svg')) }, async () => {
    const res = await fetch(`${app.baseUrl}/favicon.ico`);
    assert.equal(res.status, 200);
    assert.match(res.headers.get('content-type') ?? '', /^image\/svg\+xml/);
  });
});
