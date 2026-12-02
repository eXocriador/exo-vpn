import { Router } from 'express';
import os from 'node:os';
import db from '../db';
import wg from '../wireguard';
import xray from '../xray';
import { audit } from '../audit';
import type { Guards } from '../auth/middleware';
import { maxPeersPerUser } from '../services/peers';
import { failed } from './errors';

/**
 * What the settings endpoint may hand back. The settings table also holds the WireGuard and REALITY private keys;
 * naming what may leave stays correct when a third secret is added. `xray_public_key` is the `pbk` of every vless URI.
 */
export const PUBLIC_SETTING_KEYS = [
  'address', 'port', 'dns', 'endpoint', 'network_interface',
  'xray_port', 'xray_dest', 'xray_sni', 'xray_short_id', 'xray_public_key',
] as const;

/**
 * Everything in the network group is interpolated into wg0.conf, whose PostUp lines wg-quick hands to a shell, so each
 * field is matched against the shape WireGuard accepts before it is stored. The Xray fields land in config.json: a bad
 * value there stops Xray rather than running a command, and is refused all the same.
 */
export const SETTING_RULES: Record<string, { pattern: RegExp; message: string }> = {
  address: {
    pattern: /^(25[0-5]|2[0-4]\d|1?\d?\d)(\.(25[0-5]|2[0-4]\d|1?\d?\d)){3}\/(1[6-9]|2[0-9]|30)$/,
    message: 'Subnet must look like 10.8.0.1/24, with a prefix from /16 to /30',
  },
  // A host name, an IPv4 address or a bracketed IPv6 address: wg-quick reads `Endpoint = host:port`.
  endpoint: { pattern: /^([A-Za-z0-9.-]{1,253}|\[[0-9A-Fa-f:.]{2,45}\])$/, message: 'Endpoint must be a host name, an IPv4 address or [IPv6]' },
  dns: { pattern: /^[0-9a-fA-F.:]{1,45}([ \t]*,[ \t]*[0-9a-fA-F.:]{1,45})*$/, message: 'DNS must be a comma-separated list of IP addresses' },
  network_interface: { pattern: /^[A-Za-z0-9._-]{1,15}$/, message: 'Network interface name is not valid' },
  xray_dest: { pattern: /^[A-Za-z0-9.-]{1,253}:\d{1,5}$/, message: 'REALITY target must look like www.example.com:443' },
  xray_sni: { pattern: /^[A-Za-z0-9.-]{1,253}$/, message: 'REALITY SNI must be a host name' },
  // Xray parses the short ID as hex pairs; empty is legal and means "accept any short ID".
  xray_short_id: { pattern: /^([0-9a-fA-F]{2}){0,8}$/, message: 'REALITY short ID must be up to 16 hex characters, in pairs' },
};

const NETWORK_KEYS = ['address', 'port', 'dns', 'endpoint', 'network_interface'];
const XRAY_KEYS = ['xray_port', 'xray_dest', 'xray_sni', 'xray_short_id'];

function parsePort(value: unknown): number | null {
  const parsed = Number(String(value).trim());
  return Number.isInteger(parsed) && parsed >= 1 && parsed <= 65535 ? parsed : null;
}

async function store(key: string, value: string): Promise<void> {
  await db.run('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value', [key, value]);
}

export function settingsRoutes(guards: Guards, reservedPorts: number[]): Router {
  const router = Router();
  const member = [guards.authenticate, guards.requireApproved];
  const admin = [...member, guards.requireAdmin];
  const reserved = new Set(reservedPorts);

  router.get('/api/settings', ...admin, async (_req, res) => {
    try {
      const stored = await wg.getServerSettings();
      const settings: Record<string, string> = {};
      for (const key of PUBLIC_SETTING_KEYS) if (stored[key] !== undefined) settings[key] = stored[key];
      settings.max_peers_per_user = String(await maxPeersPerUser());
      res.json(settings);
    } catch (error) {
      failed(res, error, 'Failed to retrieve server settings');
    }
  });

  router.put('/api/settings', ...admin, async (req, res) => {
    try {
      const body: Record<string, unknown> = req.body ?? {};
      for (const [key, rule] of Object.entries(SETTING_RULES)) {
        if (body[key] !== undefined && !rule.pattern.test(String(body[key]).trim())) {
          return res.status(400).json({ message: rule.message });
        }
      }
      if (body.port !== undefined && parsePort(body.port) === null) return res.status(400).json({ message: 'Port must be between 1 and 65535' });
      // The pattern only bounds the digit count, so 99999 gets this far.
      if (body.xray_dest !== undefined && parsePort(String(body.xray_dest).trim().split(':').pop()) === null) {
        return res.status(400).json({ message: SETTING_RULES.xray_dest.message });
      }
      if (body.xray_port !== undefined) {
        const port = parsePort(body.xray_port);
        if (port === null) return res.status(400).json({ message: 'Port must be between 1 and 65535' });
        const legacy = (await xray.getSettings()).legacy;
        if (reserved.has(port) || (legacy && Number(legacy.port) === port)) {
          return res.status(400).json({ message: 'That port is already in use by this server' });
        }
      }
      let quota: number | null = null;
      if (body.max_peers_per_user !== undefined) {
        quota = Number(String(body.max_peers_per_user).trim());
        if (!Number.isInteger(quota) || quota < 1 || quota > 253) return res.status(400).json({ message: 'Device limit must be between 1 and 253' });
      }

      // The panel submits the whole object on every save, so only a value that differs from the stored one counts as a
      // change: a DNS edit must not restart Xray and drop every live VLESS session.
      const before = await wg.getServerSettings();
      const changed = (key: string) => body[key] !== undefined && String(body[key]).trim() !== (before[key] ?? '');
      const touched = [...NETWORK_KEYS, ...XRAY_KEYS].filter(changed);

      if (quota !== null) await store('max_peers_per_user', String(quota));
      for (const key of touched) {
        const value = String(body[key]).trim();
        // An empty short ID is meaningful; every other field keeps its stored value when sent empty.
        if (value === '' && key !== 'xray_short_id') continue;
        await store(key, value);
      }

      if (touched.some((key) => NETWORK_KEYS.includes(key))) await wg.syncConfigFile();
      // Re-keying REALITY or moving its listener is beyond Xray's API, so this restarts Xray; the panel says so.
      if (touched.some((key) => XRAY_KEYS.includes(key))) await xray.syncConfigFile();

      if (touched.length > 0 || quota !== null) {
        await audit({ actorId: req.user!.id, action: 'settings.update', detail: { fields: quota !== null ? [...touched, 'max_peers_per_user'] : touched } });
      }
      res.json({ message: 'Server settings updated and applied successfully' });
    } catch (error) {
      failed(res, error, 'Failed to update server settings');
    }
  });

  router.get('/api/status', ...member, async (req, res) => {
    try {
      const admin = req.user!.role === 'admin';
      // A plain user sees the uptime tile and their own device count; the host's load and totals are an admin's.
      if (!admin) {
        const own = await db.get<{ count: number }>('SELECT count(*) AS count FROM peers WHERE user_id = ?', [req.user!.id]);
        return res.json({ uptime: os.uptime(), peersCount: own?.count || 0 });
      }
      const peers = await db.get<{ count: number }>('SELECT count(*) AS count FROM peers');
      const users = await db.get<{ count: number }>('SELECT count(*) AS count FROM users');
      res.json({
        uptime: os.uptime(),
        ramTotal: os.totalmem(),
        ramFree: os.freemem(),
        cpuLoad: os.loadavg()[0],
        peersCount: peers?.count || 0,
        usersCount: users?.count || 0,
        configPath: wg.configPath,
      });
    } catch (error) {
      failed(res, error, 'Failed to retrieve status');
    }
  });

  return router;
}
