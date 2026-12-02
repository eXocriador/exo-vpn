import { after, before, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { openDb } from './sqlite';
import { call, register, startWithAdmin, type Instance } from './helpers';

/**
 * Traffic accounting, from the outside.
 *
 * The collector itself has nothing to read here: without `wg` and `xray` on
 * PATH both planes are in mock mode, and mock WireGuard answers with fresh
 * random numbers every call, which would be worse than no history at all. So
 * these tests write the history the collector would have banked straight into
 * the table and check what the API makes of it -- the aggregation, the window
 * and the ownership rules, which is where the logic actually is.
 */

/** UTC, the same basis the collector and SQLite's date('now') use. */
function dayAgo(days: number): string {
  return new Date(Date.now() - days * 86_400_000).toISOString().slice(0, 10);
}

async function bank(dbPath: string, rows: { peerId: string; day: string; rx: number; tx: number }[]): Promise<void> {
  const database = openDb(dbPath);
  try {
    for (const row of rows) {
      database.run('INSERT OR REPLACE INTO peer_traffic (peer_id, day, rx, tx) VALUES (?, ?, ?, ?)', [row.peerId, row.day, row.rx, row.tx]);
    }
  } finally {
    database.close();
  }
}

async function countTrafficRows(dbPath: string, peerId: string): Promise<number> {
  const database = openDb(dbPath);
  try {
    return database.get<{ c: number }>('SELECT count(*) AS c FROM peer_traffic WHERE peer_id = ?', [peerId]).c;
  } finally {
    database.close();
  }
}

async function createPeer(app: Instance, token: string, name: string, protocol: string) {
  const res = await call(app, 'POST', '/api/peers', { token, body: { name, protocol } });
  assert.equal(res.status, 201, `could not create ${protocol} peer: ${JSON.stringify(res.body)}`);
  return res.body.id as string;
}

async function listed(app: Instance, token: string, peerId: string) {
  const res = await call(app, 'GET', '/api/peers', { token });
  assert.equal(res.status, 200);
  const peer = res.body.find((p: any) => p.id === peerId);
  assert.ok(peer, `peer ${peerId} is not in the listing`);
  return peer;
}

describe('traffic totals on the peer listing', () => {
  let app: Instance;
  let admin: { token: string; id: string };
  before(async () => { ({ app, admin } = await startWithAdmin()); });
  after(async () => { await app.stop(); });

  test('a device with no history reports zero, both protocols', async () => {
    for (const protocol of ['wg', 'vless']) {
      const id = await createPeer(app, admin.token, `fresh-${protocol}`, protocol);
      const peer = await listed(app, admin.token, id);
      assert.deepEqual(
        { todayRx: peer.todayRx, todayTx: peer.todayTx, monthRx: peer.monthRx, monthTx: peer.monthTx },
        { todayRx: 0, todayTx: 0, monthRx: 0, monthTx: 0 },
        `${protocol} peer did not start at zero`
      );
    }
  });

  test('today is today and the month is the trailing 30 days', async () => {
    const id = await createPeer(app, admin.token, 'busy', 'wg');
    await bank(app.dbPath, [
      { peerId: id, day: dayAgo(0), rx: 1000, tx: 2000 },
      { peerId: id, day: dayAgo(5), rx: 300, tx: 400 },
      { peerId: id, day: dayAgo(29), rx: 70, tx: 80 },
      // Just outside the window, and it has to stay outside.
      { peerId: id, day: dayAgo(30), rx: 999_999, tx: 999_999 },
      { peerId: id, day: dayAgo(120), rx: 999_999, tx: 999_999 }
    ]);

    const peer = await listed(app, admin.token, id);
    assert.equal(peer.todayRx, 1000);
    assert.equal(peer.todayTx, 2000);
    assert.equal(peer.monthRx, 1000 + 300 + 70);
    assert.equal(peer.monthTx, 2000 + 400 + 80);
  });

  test('a VLESS device reports the same fields as a WireGuard one', async () => {
    const id = await createPeer(app, admin.token, 'phone', 'vless');
    await bank(app.dbPath, [{ peerId: id, day: dayAgo(1), rx: 4096, tx: 8192 }]);

    const peer = await listed(app, admin.token, id);
    assert.equal(peer.todayRx, 0, 'yesterday leaked into today');
    assert.equal(peer.monthRx, 4096);
    assert.equal(peer.monthTx, 8192);
  });

  test('one device’s history stays on that device', async () => {
    const mine = await createPeer(app, admin.token, 'mine', 'wg');
    const other = await createPeer(app, admin.token, 'other', 'wg');
    await bank(app.dbPath, [{ peerId: mine, day: dayAgo(0), rx: 512, tx: 512 }]);

    assert.equal((await listed(app, admin.token, other)).todayRx, 0);
    assert.equal((await listed(app, admin.token, mine)).todayRx, 512);
  });

  test('deleting a device takes its history with it', async () => {
    const id = await createPeer(app, admin.token, 'doomed', 'wg');
    await bank(app.dbPath, [{ peerId: id, day: dayAgo(0), rx: 64, tx: 64 }]);
    assert.equal(await countTrafficRows(app.dbPath, id), 1);

    const deleted = await call(app, 'DELETE', `/api/peers/${id}`, { token: admin.token });
    assert.equal(deleted.status, 200);
    assert.equal(
      await countTrafficRows(app.dbPath, id),
      0,
      'traffic rows outlived the peer they belong to'
    );
  });
});

describe('traffic totals are scoped to the owner', () => {
  let app: Instance;
  let admin: { token: string; id: string };
  before(async () => { ({ app, admin } = await startWithAdmin()); });
  after(async () => { await app.stop(); });

  test('a user sees their own totals and not anybody else’s', async () => {
    const guest = await register(app, 'guest');
    const theirs = await createPeer(app, guest.token, 'guest-laptop', 'wg');
    const mine = await createPeer(app, admin.token, 'owner-laptop', 'wg');

    await bank(app.dbPath, [
      { peerId: theirs, day: dayAgo(0), rx: 111, tx: 222 },
      { peerId: mine, day: dayAgo(0), rx: 333, tx: 444 }
    ]);

    const guestList = await call(app, 'GET', '/api/peers', { token: guest.token });
    assert.equal(guestList.body.length, 1);
    assert.equal(guestList.body[0].todayRx, 111);
    assert.equal(guestList.body[0].todayTx, 222);

    // The admin listing carries every peer, each with its own numbers.
    const adminList = await call(app, 'GET', '/api/peers', { token: admin.token });
    const byId = new Map(adminList.body.map((p: any) => [p.id, p]));
    assert.equal((byId.get(theirs) as any).todayRx, 111);
    assert.equal((byId.get(mine) as any).todayRx, 333);
  });
});
