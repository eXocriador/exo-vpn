import { after, before, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { SESSION_COOKIE, call, register, startWithAdmin, type Instance } from './helpers';

describe('creating devices', () => {
  let app: Instance;
  let admin: { token: string; id: string };
  before(async () => { ({ app, admin } = await startWithAdmin()); });
  after(async () => { await app.stop(); });

  test('a WireGuard peer gets keys and an address', async () => {
    const res = await call(app, 'POST', '/api/peers', {
      token: admin.token,
      body: { name: 'laptop', protocol: 'wg' }
    });
    assert.equal(res.status, 201);
    assert.match(res.body.ipAddress, /^10\.8\.0\.\d+$/);
    assert.ok(res.body.publicKey, 'no public key returned');
  });

  test('a VLESS peer gets a UUID and no address', async () => {
    const res = await call(app, 'POST', '/api/peers', {
      token: admin.token,
      body: { name: 'phone', protocol: 'vless' }
    });
    assert.equal(res.status, 201);
    assert.match(res.body.uuid, /^[0-9a-f-]{36}$/);
    assert.equal(res.body.ipAddress, undefined);
  });

  test('the protocol has to be one of the two', async () => {
    const res = await call(app, 'POST', '/api/peers', {
      token: admin.token,
      body: { name: 'weird', protocol: 'openvpn' }
    });
    assert.equal(res.status, 400);
  });

  test('the name is bounded and trimmed', async () => {
    for (const name of ['x', '', 'y'.repeat(49), 42, undefined]) {
      const res = await call(app, 'POST', '/api/peers', {
        token: admin.token,
        body: { name, protocol: 'wg' }
      });
      assert.equal(res.status, 400, `accepted name ${JSON.stringify(name)}`);
    }

    const padded = await call(app, 'POST', '/api/peers', {
      token: admin.token,
      body: { name: '  spaced  ', protocol: 'wg' }
    });
    assert.equal(padded.status, 201);

    const listed = await call(app, 'GET', '/api/peers', { token: admin.token });
    assert.ok(
      listed.body.some((p: any) => p.name === 'spaced'),
      'the name was stored untrimmed'
    );
  });
});

describe('concurrent creation', () => {
  let app: Instance;
  let admin: { token: string; id: string };
  before(async () => { ({ app, admin } = await startWithAdmin()); });
  after(async () => { await app.stop(); });

  test('twenty at once get twenty distinct addresses', async () => {
    // Allocation that reads the free list and inserts afterwards hands simultaneous requests the same address.
    const results = await Promise.all(
      Array.from({ length: 20 }, (_, i) =>
        call(app, 'POST', '/api/peers', {
          token: admin.token,
          body: { name: `device-${i}`, protocol: 'wg' }
        })
      )
    );

    const failed = results.filter((r) => r.status !== 201);
    assert.equal(failed.length, 0, `${failed.length} of 20 failed: ${JSON.stringify(failed[0]?.body)}`);

    const addresses = results.map((r) => r.body.ipAddress);
    assert.equal(new Set(addresses).size, 20, `duplicate addresses handed out: ${addresses.join(', ')}`);
  });
});

describe('the device quota', () => {
  let app: Instance;
  let admin: { token: string; id: string };
  before(async () => { ({ app, admin } = await startWithAdmin()); });
  after(async () => { await app.stop(); });

  test('holds a plain user to three and says so', async () => {
    const user = await register(app, 'quota-user');

    for (let i = 0; i < 3; i++) {
      const res = await call(app, 'POST', '/api/peers', {
        token: user.token,
        body: { name: `device-${i}`, protocol: 'wg' }
      });
      assert.equal(res.status, 201, `device ${i + 1} of 3 was refused`);
    }

    const overflow = await call(app, 'POST', '/api/peers', {
      token: user.token,
      body: { name: 'one-too-many', protocol: 'wg' }
    });
    assert.equal(overflow.status, 403);
    assert.equal(overflow.body.limit, 3, 'the response does not carry the limit the panel shows');
  });

  test('does not apply to admins', async () => {
    for (let i = 0; i < 5; i++) {
      const res = await call(app, 'POST', '/api/peers', {
        token: admin.token,
        body: { name: `admin-device-${i}`, protocol: 'wg' }
      });
      assert.equal(res.status, 201, `admin was capped at ${i} devices`);
    }
  });

  test('follows the value an admin sets', async () => {
    await call(app, 'PUT', '/api/settings', {
      token: admin.token,
      body: { max_peers_per_user: '1' }
    });

    const user = await register(app, 'quota-one');
    const first = await call(app, 'POST', '/api/peers', {
      token: user.token,
      body: { name: 'only-one', protocol: 'wg' }
    });
    assert.equal(first.status, 201);

    const second = await call(app, 'POST', '/api/peers', {
      token: user.token,
      body: { name: 'second', protocol: 'wg' }
    });
    assert.equal(second.status, 403);
  });
});

describe('one user cannot touch another user\'s device', () => {
  let app: Instance;
  let admin: { token: string; id: string };
  before(async () => { ({ app, admin } = await startWithAdmin()); });
  after(async () => { await app.stop(); });

  test('not to read, configure, disable or delete it', async () => {
    const owner = await register(app, 'peer-owner');
    const stranger = await register(app, 'peer-stranger');

    const created = await call(app, 'POST', '/api/peers', {
      token: owner.token,
      body: { name: 'private-device', protocol: 'wg' }
    });
    const id = created.body.id;

    // A config download is the one that matters most: it carries the private key.
    for (const [method, path] of [
      ['GET', `/api/peers/${id}/config`],
      ['GET', `/api/peers/${id}/qrcode`],
      ['PUT', `/api/peers/${id}`],
      ['DELETE', `/api/peers/${id}`]
    ] as const) {
      const res = await call(app, method, path, {
        token: stranger.token,
        body: method === 'PUT' ? { status: 'disabled' } : undefined
      });
      assert.equal(res.status, 403, `${method} ${path} was allowed`);
    }

    const list = await call(app, 'GET', '/api/peers', { token: stranger.token });
    assert.equal(list.body.length, 0, "another user's devices showed up in the listing");
  });

  test('but an admin can', async () => {
    const owner = await register(app, 'peer-owner-2');
    const created = await call(app, 'POST', '/api/peers', {
      token: owner.token,
      body: { name: 'admin-visible', protocol: 'wg' }
    });

    const res = await call(app, 'GET', `/api/peers/${created.body.id}/config`, {
      token: admin.token
    });
    assert.equal(res.status, 200);
  });
});

describe('configuration output', () => {
  let app: Instance;
  let admin: { token: string; id: string };
  before(async () => { ({ app, admin } = await startWithAdmin()); });
  after(async () => { await app.stop(); });

  test('a WireGuard config carries the key, address and DNS', async () => {
    const created = await call(app, 'POST', '/api/peers', {
      token: admin.token,
      body: { name: 'config-device', protocol: 'wg' }
    });

    const res = await call(app, 'GET', `/api/peers/${created.body.id}/config`, {
      token: admin.token
    });
    assert.equal(res.status, 200);
    assert.match(res.body, /\[Interface\]/);
    assert.match(res.body, /PrivateKey = /);
    assert.match(res.body, /\[Peer\]/);
    assert.match(res.body, new RegExp(`Address = ${created.body.ipAddress}/32`));
  });

  test('a VLESS config is a vless:// URI', async () => {
    const created = await call(app, 'POST', '/api/peers', {
      token: admin.token,
      body: { name: 'vless-device', protocol: 'vless' }
    });

    const res = await call(app, 'GET', `/api/peers/${created.body.id}/config`, {
      token: admin.token
    });
    assert.equal(res.status, 200);
    assert.match(res.body, /^vless:\/\//);
    assert.match(res.body, /security=reality/);
    assert.ok(res.body.includes(created.body.uuid), 'the URI does not carry the client UUID');
  });

  test('a hostile device name cannot break out of the download header', async () => {
    // The name reaches Content-Disposition. Quotes end the parameter and
    // control characters make Node reject the header outright.
    const created = await call(app, 'POST', '/api/peers', {
      token: admin.token,
      body: { name: 'evil"; drop=1; x="', protocol: 'wg' }
    });
    assert.equal(created.status, 201);

    const res = await fetch(`${app.baseUrl}/api/peers/${created.body.id}/config`, {
      headers: { Cookie: `${SESSION_COOKIE}=${admin.token}` }
    });
    assert.equal(res.status, 200);
    const disposition = res.headers.get('content-disposition') ?? '';
    assert.equal(
      (disposition.match(/"/g) ?? []).length,
      2,
      `the name escaped its quotes: ${disposition}`
    );
  });

  test('a QR code comes back as a data URI', async () => {
    const created = await call(app, 'POST', '/api/peers', {
      token: admin.token,
      body: { name: 'qr-device', protocol: 'wg' }
    });
    const res = await call(app, 'GET', `/api/peers/${created.body.id}/qrcode`, {
      token: admin.token
    });
    assert.equal(res.status, 200);
    assert.match(res.body.qrCode, /^data:image\/png;base64,/);
  });
});

describe('disabling and deleting', () => {
  let app: Instance;
  let admin: { token: string; id: string };
  before(async () => { ({ app, admin } = await startWithAdmin()); });
  after(async () => { await app.stop(); });

  test('a device can be disabled and enabled again', async () => {
    const created = await call(app, 'POST', '/api/peers', {
      token: admin.token,
      body: { name: 'toggle-device', protocol: 'wg' }
    });

    await call(app, 'PUT', `/api/peers/${created.body.id}`, {
      token: admin.token,
      body: { status: 'disabled' }
    });
    let list = await call(app, 'GET', '/api/peers', { token: admin.token });
    assert.equal(list.body.find((p: any) => p.id === created.body.id).status, 'disabled');

    await call(app, 'PUT', `/api/peers/${created.body.id}`, {
      token: admin.token,
      body: { status: 'enabled' }
    });
    list = await call(app, 'GET', '/api/peers', { token: admin.token });
    assert.equal(list.body.find((p: any) => p.id === created.body.id).status, 'enabled');
  });

  test('an unknown status is refused', async () => {
    const created = await call(app, 'POST', '/api/peers', {
      token: admin.token,
      body: { name: 'status-device', protocol: 'wg' }
    });
    const res = await call(app, 'PUT', `/api/peers/${created.body.id}`, {
      token: admin.token,
      body: { status: 'destroyed' }
    });
    assert.equal(res.status, 400);
  });

  test('a deleted device frees its address for the next one', async () => {
    const first = await call(app, 'POST', '/api/peers', {
      token: admin.token,
      body: { name: 'recycle-a', protocol: 'wg' }
    });
    await call(app, 'DELETE', `/api/peers/${first.body.id}`, { token: admin.token });

    const second = await call(app, 'POST', '/api/peers', {
      token: admin.token,
      body: { name: 'recycle-b', protocol: 'wg' }
    });
    assert.equal(second.body.ipAddress, first.body.ipAddress);
  });

  test('banning a user disables their devices, unbanning brings them back', async () => {
    const user = await register(app, 'ban-devices');
    const device = await call(app, 'POST', '/api/peers', {
      token: user.token,
      body: { name: 'banned-device', protocol: 'wg' }
    });

    await call(app, 'PUT', `/api/admin/users/${user.id}`, {
      token: admin.token,
      body: { status: 'rejected' }
    });
    let seen = await call(app, 'GET', '/api/peers', { token: admin.token });
    assert.equal(seen.body.find((p: any) => p.id === device.body.id).status, 'disabled');

    await call(app, 'PUT', `/api/admin/users/${user.id}`, {
      token: admin.token,
      body: { status: 'approved' }
    });
    seen = await call(app, 'GET', '/api/peers', { token: admin.token });
    assert.equal(seen.body.find((p: any) => p.id === device.body.id).status, 'enabled');
  });
});

describe('call lag', () => {
  let app: Instance;
  let admin: { token: string; id: string };
  before(async () => { ({ app, admin } = await startWithAdmin()); });
  after(async () => { await app.stop(); });

  const create = async (token: string, protocol = 'wg') =>
    (await call(app, 'POST', '/api/peers', { token, body: { name: `dev-${protocol}`, protocol } })).body.id as string;
  const lagOf = async (token: string, id: string) =>
    (await call(app, 'GET', '/api/peers', { token })).body.find((p: any) => p.id === id).lag;

  test('a WireGuard device starts off, takes a level and goes back', async () => {
    const id = await create(admin.token);
    assert.equal(await lagOf(admin.token, id), 'off');
    const set = await call(app, 'PUT', `/api/peers/${id}/lag`, { token: admin.token, body: { level: 'heavy' } });
    assert.equal(set.status, 200);
    assert.equal(await lagOf(admin.token, id), 'heavy');
    await call(app, 'PUT', `/api/peers/${id}/lag`, { token: admin.token, body: { level: 'off' } });
    assert.equal(await lagOf(admin.token, id), 'off');
  });

  test('unknown levels and VLESS devices are refused', async () => {
    const wgId = await create(admin.token);
    const bad = await call(app, 'PUT', `/api/peers/${wgId}/lag`, { token: admin.token, body: { level: 'max; reboot' } });
    assert.equal(bad.status, 400);
    const vlessId = await create(admin.token, 'vless');
    const vless = await call(app, 'PUT', `/api/peers/${vlessId}/lag`, { token: admin.token, body: { level: 'light' } });
    assert.equal(vless.status, 400);
  });

  test('another user cannot lag someone else\'s device', async () => {
    const id = await create(admin.token);
    const other = await register(app);
    const res = await call(app, 'PUT', `/api/peers/${id}/lag`, { token: other.token, body: { level: 'light' } });
    assert.equal(res.status, 403);
  });

  test('disabling a device clears its lag', async () => {
    const id = await create(admin.token);
    await call(app, 'PUT', `/api/peers/${id}/lag`, { token: admin.token, body: { level: 'broken' } });
    await call(app, 'PUT', `/api/peers/${id}`, { token: admin.token, body: { status: 'disabled' } });
    assert.equal(await lagOf(admin.token, id), 'off');
  });
});
