import { Router, type NextFunction, type Request, type Response } from 'express';
import qrcode from 'qrcode';
import db from '../db';
import wg from '../wireguard';
import traffic from '../traffic';
import lag, { LAG_LEVELS, type LagLevel } from '../lag';
import { audit } from '../audit';
import type { Guards } from '../auth/middleware';
import { clientPayload, createPeer, deletePeer, setPeerStatus, type PeerRow } from '../services/peers';
import { failed } from './errors';

declare global {
  namespace Express {
    interface Request {
      peer?: PeerRow;
    }
  }
}

const CREATE_ERRORS = {
  name: [400, 'A device name of 2 to 48 characters, without control characters, is required'],
  protocol: [400, 'Protocol must be either wg or vless'],
  limit: [403, 'Device limit reached'],
  subnet_full: [503, 'The VPN subnet is full'],
} as const;

/** The one gate for every per-device route: the device exists and belongs to the caller, or the caller is an admin. */
async function requirePeerAccess(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const peer = await db.get<PeerRow>('SELECT * FROM peers WHERE id = ?', [req.params.id]);
    if (!peer) {
      res.status(404).json({ message: 'VPN configuration not found' });
      return;
    }
    if (req.user!.role !== 'admin' && peer.user_id !== req.user!.id) {
      res.status(403).json({ message: 'Access denied' });
      return;
    }
    req.peer = peer;
    next();
  } catch (error) {
    failed(res, error, 'Failed to read the VPN configuration');
  }
}

export function peerRoutes(guards: Guards): Router {
  const router = Router();
  const member = [guards.authenticate, guards.requireApproved];
  const own = [...member, requirePeerAccess];

  router.get('/api/peers', ...member, async (req, res) => {
    try {
      const admin = req.user!.role === 'admin';
      const peers = admin
        ? await db.all<PeerRow & { owner_name: string; owner_status: string }>(
            'SELECT p.*, u.username AS owner_name, u.status AS owner_status FROM peers p JOIN users u ON p.user_id = u.id ORDER BY p.created_at DESC',
          )
        : await db.all<PeerRow & { owner_name?: string; owner_status?: string }>('SELECT * FROM peers WHERE user_id = ? ORDER BY created_at DESC', [req.user!.id]);

      const live = await wg.getPeerStats();
      // Banked history plus what has moved since the last collection, so a device busy for a minute does not read zero.
      const banked = await traffic.stored(peers.map((p) => p.id));
      const pending = await traffic.uncollected(peers, live);
      const fiveMinutesAgo = Math.floor(Date.now() / 1000) - 300;

      res.json(
        peers.map((peer) => {
          // Handshakes and since-boot counters are WireGuard's; VLESS traffic comes from the history alone.
          const stats = peer.protocol === 'vless' || !peer.public_key ? undefined : live[peer.public_key];
          const latestHandshake = stats?.latestHandshake || 0;
          const history = banked.get(peer.id);
          const extra = pending.get(peer.id) ?? { rx: 0, tx: 0 };
          return {
            id: peer.id,
            name: peer.name,
            protocol: peer.protocol || 'wg',
            ipAddress: peer.ip_address,
            publicKey: peer.public_key,
            // An account that is not approved has no device on either plane, whatever each device's own switch says.
            status: peer.owner_status && peer.owner_status !== 'approved' ? 'disabled' : peer.status,
            locked: Boolean(peer.locked),
            ownerName: peer.owner_name || 'me',
            createdAt: peer.created_at,
            endpoint: stats?.endpoint || '',
            latestHandshake,
            transferRx: stats?.transferRx || 0,
            transferTx: stats?.transferTx || 0,
            todayRx: (history?.today.rx || 0) + extra.rx,
            todayTx: (history?.today.tx || 0) + extra.tx,
            monthRx: (history?.month.rx || 0) + extra.rx,
            monthTx: (history?.month.tx || 0) + extra.tx,
            isOnline: latestHandshake > fiveMinutesAgo,
            lag: lag.level(peer.id),
          };
        }),
      );
    } catch (error) {
      failed(res, error, 'Failed to retrieve VPN configurations');
    }
  });

  router.post('/api/peers', ...member, async (req, res) => {
    try {
      const created = await createPeer(req.user!, req.body?.name, req.body?.protocol ?? 'wg');
      if (!created.ok) {
        const [status, message] = CREATE_ERRORS[created.error];
        return res.status(status).json({ message, ...(created.limit ? { limit: created.limit } : {}) });
      }
      const { ok: _ok, ...peer } = created;
      res.status(201).json(peer);
    } catch (error) {
      failed(res, error, 'Failed to create VPN configuration');
    }
  });

  router.put('/api/peers/:id', ...own, async (req, res) => {
    try {
      const { status } = req.body ?? {};
      if (status !== 'enabled' && status !== 'disabled') {
        return res.status(400).json({ message: 'Invalid status. Must be enabled or disabled' });
      }
      const peer = req.peer!;
      const admin = req.user!.role === 'admin';
      if (!admin && status === 'enabled' && peer.locked) {
        return res.status(403).json({ message: 'An admin disabled this device' });
      }
      // An admin turning off someone else's device locks it; enabling, or the owner's own choice, leaves it unlocked.
      const locked = status === 'disabled' && (admin ? peer.user_id !== req.user!.id : Boolean(peer.locked));
      await setPeerStatus(peer, status, locked);
      if (admin && peer.user_id !== req.user!.id) {
        await audit({ actorId: req.user!.id, action: 'peer.status', target: peer.id, detail: { status } });
      }
      res.json({ message: `VPN configuration ${status} successfully` });
    } catch (error) {
      failed(res, error, 'Failed to update VPN configuration');
    }
  });

  // Operator test tool: impairs one WireGuard device's upstream (lag.ts). Admin-only, every change audited.
  router.put('/api/peers/:id/lag', ...member, guards.requireAdmin, requirePeerAccess, async (req, res) => {
    try {
      const level = req.body?.level as LagLevel;
      if (!LAG_LEVELS.includes(level)) {
        return res.status(400).json({ message: `Level must be one of ${LAG_LEVELS.join(', ')}` });
      }
      const peer = req.peer!;
      // VLESS rides TCP: lost packets are resent, so netem there gives stalls, not choppy audio.
      if (peer.protocol !== 'wg' || !peer.ip_address) return res.status(400).json({ message: 'Lag works only on WireGuard devices' });
      if (level !== 'off' && peer.status !== 'enabled') return res.status(400).json({ message: 'The device is disabled' });

      await lag.set(peer.id, peer.ip_address, level);
      await audit({ actorId: req.user!.id, action: 'peer.lag', target: peer.id, detail: { level } });
      res.json({ level });
    } catch (error) {
      failed(res, error, 'Failed to set lag');
    }
  });

  router.delete('/api/peers/:id', ...own, async (req, res) => {
    try {
      await deletePeer(req.peer!);
      res.json({ message: 'VPN configuration deleted successfully' });
    } catch (error) {
      failed(res, error, 'Failed to delete VPN configuration');
    }
  });

  router.get('/api/peers/:id/config', ...own, async (req, res) => {
    try {
      const peer = req.peer!;
      const payload = await clientPayload(peer);
      res.setHeader('Cache-Control', 'no-store');
      res.type('text/plain');
      // VLESS clients import a single URI, so it is served inline for copy-paste instead of as a download.
      if (peer.protocol === 'wg') {
        // Header values reject control characters and quotes break the parameter, so the name becomes a slug.
        const filename = peer.name.replace(/[^A-Za-z0-9._-]+/g, '_').slice(0, 48) || 'wireguard';
        res.setHeader('Content-Disposition', `attachment; filename="${filename}.conf"`);
      }
      res.send(payload);
    } catch (error) {
      failed(res, error, 'Failed to generate config text');
    }
  });

  router.get('/api/peers/:id/qrcode', ...own, async (req, res) => {
    try {
      const qrCode = await qrcode.toDataURL(await clientPayload(req.peer!), { errorCorrectionLevel: 'M', margin: 2 });
      res.setHeader('Cache-Control', 'no-store');
      res.json({ qrCode });
    } catch (error) {
      failed(res, error, 'Failed to generate QR Code');
    }
  });

  return router;
}
