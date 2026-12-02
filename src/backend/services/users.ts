import db from '../db';
import lag from '../lag';
import { syncAllPlanes } from './peers';

/**
 * Removes an account and its devices and revokes them on both planes at once. Idempotent: the sync also runs when the
 * row is already gone, so a retry after a failed sync still takes the keys out of the live config.
 */
export async function eraseUser(userId: string): Promise<void> {
  const peers = await db.all<{ id: string }>('SELECT id FROM peers WHERE user_id = ?', [userId]);
  for (const peer of peers) await lag.forget(peer.id);
  // peer_traffic and sessions cascade.
  await db.run('DELETE FROM peers WHERE user_id = ?', [userId]);
  await db.run('DELETE FROM users WHERE id = ?', [userId]);
  await syncAllPlanes();
}

/** What the node holds about an account. No private or preshared key, no Xray UUID, no password hash, no session. */
export async function exportUser(userId: string): Promise<Record<string, unknown> | null> {
  const user = await db.get<Record<string, unknown>>(
    'SELECT id, username, role, status, email, created_at FROM users WHERE id = ?',
    [userId],
  );
  if (!user) return null;
  const peers = await db.all(
    'SELECT id, name, protocol, public_key, ip_address, status, created_at FROM peers WHERE user_id = ? ORDER BY created_at',
    [userId],
  );
  const traffic = await db.all(
    'SELECT t.peer_id, t.day, t.rx, t.tx FROM peer_traffic t JOIN peers p ON p.id = t.peer_id WHERE p.user_id = ? ORDER BY t.day',
    [userId],
  );
  return { user, peers, traffic };
}

/**
 * Rejected or pending accounts lose their devices on both planes (both filter on the owner's status); approving one
 * brings back each device as it was, so a device its owner or an admin turned off stays off.
 */
export async function setUserStatus(userId: string, status: 'pending' | 'approved' | 'rejected'): Promise<void> {
  await db.run('UPDATE users SET status = ? WHERE id = ?', [status, userId]);
  if (status !== 'approved') {
    const peers = await db.all<{ id: string }>('SELECT id FROM peers WHERE user_id = ?', [userId]);
    for (const peer of peers) await lag.forget(peer.id);
  }
  await syncAllPlanes();
}
