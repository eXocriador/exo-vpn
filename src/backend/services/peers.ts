import crypto from 'node:crypto';
import db from '../db';
import wg from '../wireguard';
import xray from '../xray';
import lag from '../lag';

export const DEFAULT_MAX_PEERS_PER_USER = 3;
export type Protocol = 'wg' | 'vless';

export interface PeerRow {
  id: string;
  user_id: string;
  name: string;
  protocol: Protocol;
  private_key: string | null;
  public_key: string | null;
  preshared_key: string | null;
  ip_address: string | null;
  xray_uuid: string | null;
  status: 'enabled' | 'disabled';
  /** 1: an admin disabled it, and only an admin enables it again. */
  locked: number;
  created_at: string;
  wg_last_rx: number;
  wg_last_tx: number;
}

/** Device allowance per non-admin account, editable from the settings tab. */
export async function maxPeersPerUser(): Promise<number> {
  const row = await db.get<{ value: string }>("SELECT value FROM settings WHERE key = 'max_peers_per_user'");
  const parsed = Number.parseInt(row?.value ?? '', 10);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : DEFAULT_MAX_PEERS_PER_USER;
}

// C0 and C1 controls, DEL, and the Unicode line and paragraph separators: matching them is the point.
// oxlint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/;

/** A device name as stored, or null when it is not acceptable (2-48 characters after trim, no control characters). */
export function cleanPeerName(value: unknown): string | null {
  if (typeof value !== 'string' || CONTROL.test(value)) return null;
  const name = value.trim();
  return name.length >= 2 && name.length <= 48 ? name : null;
}

export async function countPeers(userId: string): Promise<number> {
  const row = await db.get<{ count: number }>('SELECT count(*) AS count FROM peers WHERE user_id = ?', [userId]);
  return row?.count ?? 0;
}

export type CreatedPeer =
  | { ok: true; id: string; name: string; protocol: 'wg'; ipAddress: string; publicKey: string }
  | { ok: true; id: string; name: string; protocol: 'vless'; uuid: string }
  | { ok: false; error: 'name' | 'protocol' | 'limit' | 'subnet_full'; limit?: number };

/** The one way a device comes to exist: name check, quota (admins exempt), keys, the row, then its data plane. */
export async function createPeer(owner: { id: string; role: 'admin' | 'user' }, rawName: unknown, protocol: unknown): Promise<CreatedPeer> {
  const name = cleanPeerName(rawName);
  if (!name) return { ok: false, error: 'name' };
  if (protocol !== 'wg' && protocol !== 'vless') return { ok: false, error: 'protocol' };

  if (owner.role !== 'admin') {
    const limit = await maxPeersPerUser();
    if ((await countPeers(owner.id)) >= limit) return { ok: false, error: 'limit', limit };
  }

  const id = crypto.randomUUID();
  if (protocol === 'vless') {
    const uuid = crypto.randomUUID();
    await db.run("INSERT INTO peers (id, user_id, name, protocol, xray_uuid) VALUES (?, ?, ?, 'vless', ?)", [id, owner.id, name, uuid]);
    await xray.syncConfigFile();
    return { ok: true, id, name, protocol, uuid };
  }

  const keys = wg.generateKeys();
  // Address allocation and insertion are one statement, so two requests arriving together cannot share an address.
  const ipAddress = await wg.insertPeerWithAddress({ id, userId: owner.id, name, ...keys });
  if (!ipAddress) return { ok: false, error: 'subnet_full' };
  await wg.syncConfigFile();
  return { ok: true, id, name, protocol, ipAddress, publicKey: keys.publicKey };
}

export async function syncPlane(protocol: string): Promise<void> {
  if (protocol === 'vless') await xray.syncConfigFile();
  else await wg.syncConfigFile();
}

/** Account-level changes touch both protocols, and both config files filter on the owner's status. */
export async function syncAllPlanes(): Promise<void> {
  await wg.syncConfigFile();
  await xray.syncConfigFile();
}

export async function setPeerStatus(
  peer: { id: string; protocol: string },
  status: 'enabled' | 'disabled',
  locked: boolean,
): Promise<void> {
  await db.run('UPDATE peers SET status = ?, locked = ? WHERE id = ?', [status, locked ? 1 : 0, peer.id]);
  if (status === 'disabled') await lag.forget(peer.id);
  await syncPlane(peer.protocol);
}

export async function deletePeer(peer: { id: string; protocol: string }): Promise<void> {
  await db.run('DELETE FROM peers WHERE id = ?', [peer.id]);
  await lag.forget(peer.id);
  await syncPlane(peer.protocol);
}

/** The text a client imports: a wg-quick file for WireGuard, a vless:// URI for VLESS. */
export function clientPayload(peer: PeerRow): Promise<string> {
  if (peer.protocol === 'vless') return xray.buildClientUri({ xray_uuid: peer.xray_uuid ?? '', name: peer.name });
  return wg.buildClientConfig({ private_key: peer.private_key ?? '', preshared_key: peer.preshared_key ?? '', ip_address: peer.ip_address ?? '' });
}
