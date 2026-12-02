import crypto from 'node:crypto';
import { execFile, execFileSync } from 'node:child_process';
import { promisify } from 'node:util';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import https from 'node:https';
import db from './db';
import { egressPostUp, egressPostDown, hostPolicy } from './egress';
import { messageOf } from './errors';

const execFileAsync = promisify(execFile);

// The interface name reaches iptables lines that wg-quick runs through a shell, so it is held to the kernel's own shape.
const WG_INTERFACE = /^[A-Za-z0-9_.-]{1,15}$/.test(process.env.WG_INTERFACE ?? '') ? process.env.WG_INTERFACE! : 'wg0';
const WG_CONF_DIR = process.env.WG_CONF_DIR || path.join(__dirname, '../../data');
const WG_CONF_PATH = path.join(WG_CONF_DIR, `${WG_INTERFACE}.conf`);

interface PeerStats {
  publicKey: string;
  endpoint: string;
  allowedIps: string;
  latestHandshake: number;
  transferRx: number;
  transferTx: number;
}

class WireGuardManager {
  private isMockMode: boolean = false;

  constructor() {
    this.detectEnvironment();
  }

  private detectEnvironment() {
    try {
      execFileSync('wg', ['--version'], { stdio: 'ignore' });
      this.isMockMode = false;
      console.log('WireGuard tools found.');
    } catch {
      this.isMockMode = true;
      console.log('WireGuard tools not found: running in mock mode.');
    }
    fs.mkdirSync(WG_CONF_DIR, { recursive: true });
  }

  /** Where this instance actually writes wg0.conf, honouring WG_CONF_DIR. */
  public get configPath(): string {
    return WG_CONF_PATH;
  }

  public get interfaceName(): string {
    return WG_INTERFACE;
  }

  /**
   * For /health/ready. Covers both failures: `wg-quick down` removes the device
   * (`ip link show` fails); an admin-down device stays but loses the UP flag.
   */
  public async interfaceUp(): Promise<boolean> {
    if (this.isMockMode) return false;
    try {
      const { stdout } = await execFileAsync('ip', ['link', 'show', WG_INTERFACE], { timeout: 5000 });
      return /[<,]UP[,>]/.test(stdout);
    } catch {
      return false;
    }
  }

  /**
   * True when there is no `wg` on this machine.
   *
   * Callers that only want real numbers have to ask: getPeerStats() answers a
   * mock-mode call with fresh random values every time, which is fine for
   * eyeballing the panel in development and useless as a counter.
   */
  public get mockMode(): boolean {
    return this.isMockMode;
  }

  public generateKeys(): { privateKey: string; publicKey: string; presharedKey: string } {
    if (this.isMockMode) {
      const mockKey = () => crypto.randomBytes(12).toString('hex');
      const privateKey = `mock_priv_${mockKey()}=`;
      const publicKey = `mock_pub_${mockKey()}=`;
      const presharedKey = `mock_psk_${mockKey()}=`;
      return { privateKey, publicKey, presharedKey };
    }

    try {
      const privateKey = execFileSync('wg', ['genkey']).toString().trim();
      // The private key goes in on stdin, never on a command line that a process list or an error message could show.
      const publicKey = execFileSync('wg', ['pubkey'], { input: `${privateKey}\n` }).toString().trim();
      const presharedKey = execFileSync('wg', ['genpsk']).toString().trim();
      return { privateKey, publicKey, presharedKey };
    } catch {
      throw new Error('Failed to generate WireGuard keys with the wg binary');
    }
  }

  /** The address clients dial: WG_HOST when set, else the public IPv4 an outside service sees. */
  public async getPublicIp(): Promise<string> {
    if (process.env.WG_HOST) return process.env.WG_HOST;
    // Mock mode means there is no WireGuard here to reach anyway, so calling
    // out to ipify buys nothing and costs a network round trip on every first
    // boot -- which, on a machine with no route out, is a multi-second stall
    // before the panel starts listening.
    if (this.isMockMode) return '127.0.0.1';

    return new Promise((resolve) => {
      https.get('https://api.ipify.org', (res) => {
        let data = '';
        res.on('data', (chunk) => { data += chunk; });
        res.on('end', () => {
          resolve(data.trim() || '127.0.0.1');
        });
      }).on('error', (err) => {
        console.warn('Failed to fetch public IP, defaulting to 127.0.0.1:', err.message);
        resolve('127.0.0.1');
      });
    });
  }

  public detectNetworkInterface(): string {
    if (this.isMockMode) return 'eth0';
    try {
      const route = execFileSync('ip', ['-o', 'route', 'show', 'default']).toString();
      const iface = /\bdev\s+(\S+)/.exec(route)?.[1] ?? '';
      return /^[A-Za-z0-9._-]{1,15}$/.test(iface) ? iface : 'eth0';
    } catch {
      return 'eth0';
    }
  }

  public async initServerSettings() {
    // Guard on a key this function actually owns. Counting rows would also
    // match unrelated settings written by other code paths, and silently skip
    // seeding the server keys on a fresh database.
    const existing = await db.get<{ value: string }>(
      "SELECT value FROM settings WHERE key = 'private_key'"
    );
    if (existing) {
      return;
    }

    console.log('Initializing WireGuard server configuration in database...');
    const keysSet = this.generateKeys();
    const publicIp = await this.getPublicIp();
    const netIface = this.detectNetworkInterface();

    await db.run('INSERT OR IGNORE INTO settings (key, value) VALUES (?, ?)', ['private_key', keysSet.privateKey]);
    await db.run('INSERT OR IGNORE INTO settings (key, value) VALUES (?, ?)', ['public_key', keysSet.publicKey]);
    await db.run('INSERT OR IGNORE INTO settings (key, value) VALUES (?, ?)', ['address', '10.8.0.1/24']);
    await db.run('INSERT OR IGNORE INTO settings (key, value) VALUES (?, ?)', ['port', '51820']);
    await db.run('INSERT OR IGNORE INTO settings (key, value) VALUES (?, ?)', ['dns', '1.1.1.1, 8.8.8.8']);
    await db.run('INSERT OR IGNORE INTO settings (key, value) VALUES (?, ?)', ['endpoint', `${publicIp}`]);
    await db.run('INSERT OR IGNORE INTO settings (key, value) VALUES (?, ?)', ['network_interface', netIface]);
  }

  public async getServerSettings(): Promise<Record<string, string>> {
    await this.initServerSettings();
    const rows = await db.all<{ key: string; value: string }>('SELECT key, value FROM settings');
    const settings: Record<string, string> = {};
    for (const row of rows) {
      settings[row.key] = row.value;
    }
    return settings;
  }

  public async syncConfigFile(): Promise<void> {
    const settings = await this.getServerSettings();

    // The protocol filter is load-bearing: a VLESS peer carries no WireGuard keys, and `PublicKey = null` makes
    // wg-quick refuse the whole file and tear the interface down.
    const activePeers = await db.all<{
      public_key: string;
      preshared_key: string;
      ip_address: string;
    }>(`
      SELECT p.public_key, p.preshared_key, p.ip_address
      FROM peers p
      JOIN users u ON p.user_id = u.id
      WHERE u.status = 'approved' AND p.status = 'enabled'
        AND p.protocol = 'wg'
        AND p.public_key IS NOT NULL
        AND p.ip_address IS NOT NULL
    `);

    let conf = `# Generated from the panel database; manual edits are overwritten.\n\n`;

    conf += `[Interface]\n`;
    conf += `PrivateKey = ${settings.private_key}\n`;
    conf += `Address = ${settings.address}\n`;
    conf += `ListenPort = ${settings.port}\n`;

    // Egress filter first, then forwarding and NAT. wg-quick runs these on every `up`, and `wg syncconf`
    // never touches them, so the rules live exactly as long as the interface.
    const iface = settings.network_interface || 'eth0';
    for (const line of egressPostUp(WG_INTERFACE, await hostPolicy(settings.endpoint))) conf += `PostUp = ${line}\n`;
    conf += `PostUp = iptables -A FORWARD -i ${WG_INTERFACE} -j ACCEPT; iptables -t nat -A POSTROUTING -o ${iface} -j MASQUERADE\n`;
    for (const line of egressPostDown(WG_INTERFACE)) conf += `PostDown = ${line}\n`;
    conf += `PostDown = iptables -D FORWARD -i ${WG_INTERFACE} -j ACCEPT; iptables -t nat -D POSTROUTING -o ${iface} -j MASQUERADE\n\n`;

    for (const peer of activePeers) {
      conf += `[Peer]\n`;
      conf += `# Peer IP: ${peer.ip_address}\n`;
      conf += `PublicKey = ${peer.public_key}\n`;
      conf += `PresharedKey = ${peer.preshared_key}\n`;
      conf += `AllowedIPs = ${peer.ip_address}/32\n\n`;
    }

    // 0600: holds the server private key; wider modes also make wg-quick log
    // "`wg0.conf' is world accessible" on every up.
    fs.writeFileSync(WG_CONF_PATH, conf, { mode: 0o600 });
    // `mode` applies only when the file is created.
    fs.chmodSync(WG_CONF_PATH, 0o600);
    console.log(`Successfully generated config file at ${WG_CONF_PATH}`);

    await this.applySync();
  }

  private async applySync(): Promise<void> {
    if (this.isMockMode) {
      console.log('[Mock] Applied wg syncconf in kernel.');
      return;
    }

    try {
      execFileSync('ip', ['link', 'show', WG_INTERFACE], { stdio: 'ignore' });
    } catch {
      console.log(`Interface ${WG_INTERFACE} not found in kernel, bringing up via wg-quick...`);
      await this.bringUpInterface();
      return;
    }

    // The interface exists: hand `wg syncconf` the file without wg-quick's own lines, which keeps live tunnels up.
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wg-sync-'));
    const tempPath = path.join(dir, `${WG_INTERFACE}.conf`);
    try {
      fs.writeFileSync(tempPath, execFileSync('wg-quick', ['strip', WG_CONF_PATH]), { mode: 0o600 });
      execFileSync('wg', ['syncconf', WG_INTERFACE, tempPath]);
      console.log('WireGuard peers synced live.');
    } catch (err) {
      console.error('Failed to sync WireGuard config live:', messageOf(err));
      try {
        await this.bringDownInterface();
        await this.bringUpInterface();
      } catch (restartErr) {
        console.error('Failed to restart WireGuard interface:', messageOf(restartErr));
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }

  public async bringUpInterface(): Promise<void> {
    if (this.isMockMode) {
      console.log('[Mock] WireGuard interface is UP.');
      return;
    }

    return new Promise((resolve, reject) => {
      execFile('wg-quick', ['up', WG_INTERFACE], (err) => {
        if (err) {
          if (err.message.includes('already exists') || err.message.includes('File exists')) {
            console.log(`Interface ${WG_INTERFACE} is already active.`);
            resolve();
          } else {
            console.error(`Failed to bring up interface ${WG_INTERFACE}:`, err.message);
            reject(err);
          }
        } else {
          console.log(`Successfully brought up interface ${WG_INTERFACE}.`);
          resolve();
        }
      });
    });
  }

  public async bringDownInterface(): Promise<void> {
    if (this.isMockMode) {
      console.log('[Mock] WireGuard interface is DOWN.');
      return;
    }

    return new Promise((resolve, reject) => {
      execFile('wg-quick', ['down', WG_INTERFACE], (err) => {
        if (err) {
          console.error(`Failed to bring down interface ${WG_INTERFACE}:`, err.message);
          reject(err);
        } else {
          console.log(`Successfully brought down interface ${WG_INTERFACE}.`);
          resolve();
        }
      });
    });
  }

  public async getPeerStats(): Promise<Record<string, PeerStats>> {
    const stats: Record<string, PeerStats> = {};

    if (this.isMockMode) {
      const mockPeers = await db.all<{ public_key: string; ip_address: string }>('SELECT public_key, ip_address FROM peers');
      for (const p of mockPeers) {
        const active = Math.random() > 0.3;
        stats[p.public_key] = {
          publicKey: p.public_key,
          endpoint: active ? '203.0.113.7:53120' : '(none)',
          allowedIps: `${p.ip_address}/32`,
          latestHandshake: active ? Math.floor(Date.now() / 1000) - Math.floor(Math.random() * 300) : 0,
          transferRx: active ? Math.floor(Math.random() * 500000000) : 0,
          transferTx: active ? Math.floor(Math.random() * 2000000000) : 0,
        };
      }
      return stats;
    }

    return new Promise((resolve) => {
      // Output format (tab-separated):
      //   Line 1 (interface): private_key  public_key  listen_port  fwmark
      //   Line 2+ (peers):    public_key  preshared_key  endpoint  allowed_ips  latest_handshake  transfer_rx  transfer_tx  persistent_keepalive
      execFile('wg', ['show', WG_INTERFACE, 'dump'], { maxBuffer: 16 * 1024 * 1024 }, (err, stdout) => {
        if (err) {
          console.error('Failed to run wg show dump:', err.message);
          return resolve(stats);
        }

        const lines = stdout.trim().split('\n');
        for (let i = 1; i < lines.length; i++) {
          const parts = lines[i].split('\t');
          if (parts.length >= 7) {
            const [pubKey, , endpoint, allowedIps, handshake, rx, tx] = parts;
            stats[pubKey] = {
              publicKey: pubKey,
              endpoint: endpoint === '(none)' ? '' : endpoint,
              allowedIps,
              latestHandshake: parseInt(handshake, 10) || 0,
              transferRx: parseInt(rx, 10) || 0,
              transferTx: parseInt(tx, 10) || 0,
            };
          }
        }
        resolve(stats);
      });
    });
  }

  /**
   * Inserts a WireGuard peer holding the lowest free address in the subnet.
   *
   * Picking the address and claiming it has to be one statement. Reading the
   * free list and inserting afterwards leaves an await between the two, and
   * two POSTs arriving together both saw the same gap: the second insert hit
   * the UNIQUE constraint on ip_address and the caller got a 500. Here the
   * candidate addresses are generated inside the INSERT, so SQLite settles it.
   *
   * Returns the address that was claimed, or null when the subnet is full.
   */
  public async insertPeerWithAddress(peer: {
    id: string;
    userId: string;
    name: string;
    privateKey: string;
    publicKey: string;
    presharedKey: string;
  }): Promise<string | null> {
    const settings = await this.getServerSettings();
    const { first, last, server } = hostRange(settings.address || '10.8.0.1/24');

    // The NOT NULL filter in the subquery is load-bearing: VLESS peers store a
    // null address, and `x NOT IN (subquery containing NULL)` is never true, so
    // without it every candidate would be rejected and no peer could be made.
    const result = await db.run(
      `
      WITH RECURSIVE host(n) AS (
        SELECT ?
        UNION ALL
        SELECT n + 1 FROM host WHERE n < ?
      ),
      candidate(ip) AS (
        SELECT ((n >> 24) & 255) || '.' || ((n >> 16) & 255) || '.' || ((n >> 8) & 255) || '.' || (n & 255)
        FROM host WHERE n <> ?
      )
      INSERT INTO peers
        (id, user_id, name, protocol, private_key, public_key, preshared_key, ip_address)
      SELECT ?, ?, ?, 'wg', ?, ?, ?, ip
      FROM candidate
      WHERE ip NOT IN (
        SELECT ip_address FROM peers WHERE ip_address IS NOT NULL
      )
      LIMIT 1
      `,
      [first, last, server, peer.id, peer.userId, peer.name, peer.privateKey, peer.publicKey, peer.presharedKey]
    );

    if (result.changes === 0) return null;

    const row = await db.get<{ ip_address: string }>(
      'SELECT ip_address FROM peers WHERE id = ?',
      [peer.id]
    );
    return row?.ip_address ?? null;
  }

  public async buildClientConfig(peer: {
    private_key: string;
    preshared_key: string;
    ip_address: string;
  }): Promise<string> {
    const settings = await this.getServerSettings();

    let conf = `# WireGuard VPN Client Config\n\n`;
    conf += `[Interface]\n`;
    conf += `PrivateKey = ${peer.private_key}\n`;
    conf += `Address = ${peer.ip_address}/32\n`;
    if (settings.dns) {
      conf += `DNS = ${settings.dns}\n`;
    }
    conf += `\n`;
    conf += `[Peer]\n`;
    conf += `PublicKey = ${settings.public_key}\n`;
    conf += `PresharedKey = ${peer.preshared_key}\n`;
    conf += `Endpoint = ${settings.endpoint}:${settings.port || '51820'}\n`;
    conf += `AllowedIPs = 0.0.0.0/0, ::/0\n`;
    conf += `PersistentKeepalive = 25\n`;

    return conf;
  }
}

export const wg = new WireGuardManager();
export default wg;

/** The usable host addresses of the server's subnet as integers, and the server's own, which is never handed out. */
function hostRange(block: string): { first: number; last: number; server: number } {
  const [ip, bits] = block.split('/');
  const server = ip!.split('.').reduce((n, octet) => n * 256 + Number(octet), 0);
  const size = 2 ** (32 - Number(bits));
  const network = server - (server % size);
  return { first: network + 1, last: network + size - 2, server };
}
