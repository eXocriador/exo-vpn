import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import db from './db';
import { hostPolicy, xrayEgressRules, xrayFinalRules, type HostPolicy } from './egress';

// PKCS#8 header of a raw 32-byte X25519 private key; REALITY keys are those bytes in unpadded base64url.
const X25519_PKCS8_PREFIX = Buffer.from('302e020100300506032b656e04220420', 'hex');
import { XrayApi, type DesiredClient } from './xray-api';

const XRAY_CONF_DIR = process.env.XRAY_CONF_DIR || '/etc/xray';
const XRAY_CONF_PATH = path.join(XRAY_CONF_DIR, 'config.json');

// The inbound the panel hands links for.
const INBOUND_TAG = 'vless-in';
/**
 * An older REALITY inbound kept beside the main one while clients move off it (another port, target or SNI). It exists
 * while the settings table holds `xray_legacy_port`; deleting the three `xray_legacy_*` rows retires it at the next sync.
 */
export const LEGACY_INBOUND_TAG = 'vless-legacy';

// Without self-steal, REALITY borrows a large public site's TLS handshake. Self-steal (REALITY_SELF_HOST) is preferred.
const BORROWED_HOST = 'www.microsoft.com';

interface InboundSpec {
  tag: string;
  port: string;
  dest: string;
  sni: string;
}

interface RealitySettings {
  port: string;
  privateKey: string;
  publicKey: string;
  shortId: string;
  dest: string;
  sni: string;
  endpoint: string;
  legacy: { port: string; dest: string; sni: string } | null;
}

export interface XrayOptions {
  apiAddr: string;
  /** Self-steal: REALITY forwards unauthenticated handshakes to a host of yours with a real certificate. */
  self: { host: string; port: string; dest: string } | null;
}

function binaryPresent(): boolean {
  try {
    execFileSync('xray', ['version'], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

class XrayManager {
  private readonly isMockMode: boolean;
  private proc: ChildProcess | null = null;
  private stopping = false;
  private options: XrayOptions = { apiAddr: '127.0.0.1:10085', self: null };
  private readonly api = new XrayApi(() => this.options.apiAddr);
  // Inbound-level settings as Xray last read them: the API can add and remove users but cannot re-key REALITY or move
  // the listener, so a change here forces a restart.
  private appliedFingerprint: string | null = null;

  constructor() {
    this.isMockMode = !binaryPresent();
    console.log(this.isMockMode ? 'Xray binary not found: VLESS runs in mock mode.' : 'Xray binary found.');
    fs.mkdirSync(XRAY_CONF_DIR, { recursive: true });
  }

  public configure(options: XrayOptions): void {
    this.options = options;
  }

  public get mockMode(): boolean {
    return this.isMockMode;
  }

  private get defaults() {
    const self = this.options.self;
    return {
      dest: self ? self.dest : `${BORROWED_HOST}:443`,
      sni: self ? self.host : BORROWED_HOST,
      port: self ? self.port : '8443',
    };
  }

  /** For /health/ready: peer changes go through the API, so a dead API means listed devices REALITY won't admit. */
  public async apiReachable(): Promise<void> {
    for (const inbound of XrayManager.inbounds(await this.getSettings())) await this.api.liveClients(inbound.tag);
  }

  // Clients need the public half (`pbk`), so it is stored too. Derived in-process: a private key on a command line is
  // visible to anything that can list processes.
  private derivePublicKey(privateKey: string): string {
    if (this.isMockMode) return `mock_pbk_${crypto.randomBytes(8).toString('hex')}`;
    const der = Buffer.concat([X25519_PKCS8_PREFIX, Buffer.from(privateKey, 'base64url')]);
    const jwk = crypto.createPublicKey(crypto.createPrivateKey({ key: der, format: 'der', type: 'pkcs8' })).export({ format: 'jwk' });
    return jwk.x!;
  }

  private static parseKeys(out: string): { privateKey: string; publicKey: string } {
    let privateKey = '';
    let publicKey = '';
    for (const line of out.split('\n')) {
      const value = line.split(':').slice(1).join(':').trim();
      if (/^\s*PrivateKey/i.test(line)) privateKey = value;
      else if (/^\s*(PublicKey|Password)/i.test(line)) publicKey = value;
    }
    if (!publicKey) throw new Error('Could not parse the output of xray x25519');
    return { privateKey, publicKey };
  }

  private generateKeypair(): { privateKey: string; publicKey: string } {
    if (this.isMockMode) {
      const rnd = crypto.randomBytes(8).toString('hex');
      return { privateKey: `mock_priv_${rnd}`, publicKey: `mock_pub_${rnd}` };
    }
    const keys = XrayManager.parseKeys(execFileSync('xray', ['x25519']).toString());
    if (!keys.privateKey) throw new Error('Could not parse the output of xray x25519');
    return keys;
  }

  /**
   * Seeds the REALITY block of the settings table once. An operator-written config.json already on disk is adopted
   * (keys, short id, target, port) rather than replaced, so clients configured before the panel took over keep working.
   */
  public async initSettings(): Promise<void> {
    const existing = await db.get<{ value: string }>("SELECT value FROM settings WHERE key = 'xray_private_key'");
    if (existing?.value) return;

    const defaults = this.defaults;
    let entries: Record<string, string> | null = null;
    if (fs.existsSync(XRAY_CONF_PATH)) {
      try {
        const raw = JSON.parse(fs.readFileSync(XRAY_CONF_PATH, 'utf-8'));
        const inbound = (raw.inbounds || []).find((i: { protocol?: string }) => i.protocol === 'vless');
        const reality = inbound?.streamSettings?.realitySettings;
        if (reality?.privateKey) {
          entries = {
            xray_port: String(inbound.port || defaults.port),
            xray_private_key: reality.privateKey,
            xray_public_key: this.derivePublicKey(reality.privateKey),
            xray_short_id: (reality.shortIds || [])[0] || '',
            xray_dest: reality.dest || defaults.dest,
            xray_sni: (reality.serverNames || [])[0] || defaults.sni,
          };
          console.log('Adopted the REALITY keys of the existing config.json.');
        }
      } catch (error) {
        console.warn('Could not read the existing Xray config; generating fresh keys:', error instanceof Error ? error.message : error);
      }
    }
    if (!entries) {
      const pair = this.generateKeypair();
      entries = {
        xray_port: defaults.port,
        xray_private_key: pair.privateKey,
        xray_public_key: pair.publicKey,
        xray_short_id: crypto.randomBytes(8).toString('hex'),
        xray_dest: defaults.dest,
        xray_sni: defaults.sni,
      };
      console.log('Generated a fresh REALITY keypair.');
    }
    for (const [key, value] of Object.entries(entries)) {
      await db.run('INSERT OR IGNORE INTO settings (key, value) VALUES (?, ?)', [key, value]);
    }
  }

  /**
   * Imports the clients of an operator-written config.json into the peers table (owned by the first admin), so taking
   * over an existing Xray keeps installed links working. Runs only while no VLESS peer exists.
   */
  public async adoptLegacyClients(ownerId: string): Promise<number> {
    const existing = await db.get<{ count: number }>("SELECT count(*) AS count FROM peers WHERE protocol = 'vless'");
    if ((existing?.count ?? 0) > 0 || !fs.existsSync(XRAY_CONF_PATH)) return 0;

    let clients: { id?: string; email?: string }[] = [];
    try {
      const raw = JSON.parse(fs.readFileSync(XRAY_CONF_PATH, 'utf-8'));
      clients = (raw.inbounds || []).find((i: { protocol?: string }) => i.protocol === 'vless')?.settings?.clients || [];
    } catch (error) {
      console.warn('Could not parse the existing Xray config for adoption:', error instanceof Error ? error.message : error);
      return 0;
    }
    let adopted = 0;
    for (const client of clients) {
      if (!client?.id) continue;
      const name = String(client.email || `imported-${client.id.slice(0, 8)}`).slice(0, 48);
      await db.run("INSERT OR IGNORE INTO peers (id, user_id, name, protocol, xray_uuid) VALUES (?, ?, ?, 'vless', ?)", [
        crypto.randomUUID(), ownerId, name, client.id,
      ]);
      adopted++;
    }
    if (adopted > 0) console.log(`Adopted ${adopted} existing Xray client(s) into the panel.`);
    return adopted;
  }

  public async getSettings(): Promise<RealitySettings> {
    await this.initSettings();
    const rows = await db.all<{ key: string; value: string }>("SELECT key, value FROM settings WHERE key LIKE 'xray_%' OR key = 'endpoint'");
    const s: Record<string, string> = {};
    for (const row of rows) s[row.key] = row.value;
    const defaults = this.defaults;
    return {
      port: s.xray_port || defaults.port,
      privateKey: s.xray_private_key || '',
      publicKey: s.xray_public_key || '',
      shortId: s.xray_short_id || '',
      dest: s.xray_dest || defaults.dest,
      sni: s.xray_sni || defaults.sni,
      // Same box as WireGuard, same public address.
      endpoint: s.endpoint || '127.0.0.1',
      legacy: s.xray_legacy_port
        ? { port: s.xray_legacy_port, dest: s.xray_legacy_dest || `${BORROWED_HOST}:443`, sni: s.xray_legacy_sni || BORROWED_HOST }
        : null,
    };
  }

  private static inbounds(s: RealitySettings): InboundSpec[] {
    const list: InboundSpec[] = [{ tag: INBOUND_TAG, port: s.port, dest: s.dest, sni: s.sni }];
    if (s.legacy) list.push({ tag: LEGACY_INBOUND_TAG, ...s.legacy });
    return list;
  }

  /** The VLESS clients the database says may connect. */
  private async desiredClients(): Promise<DesiredClient[]> {
    const rows = await db.all<{ id: string; xray_uuid: string }>(`
      SELECT p.id, p.xray_uuid FROM peers p JOIN users u ON p.user_id = u.id
      WHERE u.status = 'approved' AND p.status = 'enabled' AND p.protocol = 'vless' AND p.xray_uuid IS NOT NULL
    `);
    return rows.map((r) => ({ id: r.xray_uuid, email: r.id, flow: 'xtls-rprx-vision' }));
  }

  private buildInbound(s: RealitySettings, inbound: InboundSpec, clients: DesiredClient[]) {
    return {
      tag: inbound.tag,
      port: Number(inbound.port),
      protocol: 'vless',
      settings: { clients, decryption: 'none' },
      streamSettings: {
        network: 'tcp',
        security: 'reality',
        realitySettings: {
          show: false,
          dest: inbound.dest,
          xver: 0,
          serverNames: [inbound.sni],
          privateKey: s.privateKey,
          shortIds: [s.shortId],
        },
      },
      sniffing: { enabled: true, destOverride: ['http', 'tls', 'quic'] },
    };
  }

  public buildConfig(s: RealitySettings, clients: DesiredClient[], host: HostPolicy) {
    return {
      log: { loglevel: 'warning' },
      // The control plane that lets peer edits avoid a restart. Loopback only (checked when the config is loaded).
      api: { tag: 'api', listen: this.options.apiAddr, services: ['HandlerService', 'StatsService'] },
      // `stats` turns the store on; the level-0 policy flags say which per-user counters are written.
      stats: {},
      policy: {
        levels: { '0': { statsUserUplink: true, statsUserDownlink: true } },
        system: { statsInboundUplink: true, statsInboundDownlink: true, statsOutboundUplink: true, statsOutboundDownlink: true },
      },
      inbounds: XrayManager.inbounds(s).map((inbound) => this.buildInbound(s, inbound, clients)),
      outbounds: [
        {
          protocol: 'freedom',
          tag: 'direct',
          settings: { finalRules: xrayFinalRules(host) },
        },
        { protocol: 'blackhole', tag: 'blocked' },
      ],
      // The same refusals as WireGuard's egress chain (egress.ts). IPIfNonMatch resolves a domain before the IP rules.
      routing: { domainStrategy: 'IPIfNonMatch', rules: xrayEgressRules(host) },
    };
  }

  /**
   * Writes config.json (what a cold start reads) and brings the running Xray in line: adding or removing a client goes
   * over the API and leaves every other session connected; an inbound change (keys, port, target) restarts the process.
   */
  public async syncConfigFile(): Promise<void> {
    const s = await this.getSettings();
    const clients = await this.desiredClients();
    const host = await hostPolicy(s.endpoint);
    // Holds the REALITY private key; chmod as well, since `mode` applies only when the file is created.
    fs.writeFileSync(XRAY_CONF_PATH, JSON.stringify(this.buildConfig(s, clients, host), null, 2), { mode: 0o600 });
    fs.chmodSync(XRAY_CONF_PATH, 0o600);
    console.log(`Xray config written (${clients.length} client(s)).`);
    if (this.isMockMode) return;

    const fingerprint = JSON.stringify([s.port, s.dest, s.sni, s.shortId, s.privateKey, s.legacy, this.options.apiAddr, host]);
    if (!this.proc || fingerprint !== this.appliedFingerprint) {
      console.log(`Restarting Xray (${this.proc ? 'inbound settings changed' : 'process not running'}).`);
      this.appliedFingerprint = fingerprint;
      await this.restart();
      return;
    }
    try {
      for (const inbound of XrayManager.inbounds(s)) {
        const { added, removed } = await this.api.applyDiff(inbound.tag, clients, (subset) => this.buildInbound(s, inbound, subset));
        if (added || removed) console.log(`Xray ${inbound.tag} updated live: ${added} added, ${removed} removed.`);
      }
    } catch (error) {
      // The API is the fast path, not the only one: a second of dropped sessions beats clients that no longer match.
      console.warn(`Live Xray update failed (${error instanceof Error ? error.message : error}); restarting instead.`);
      await this.restart();
    }
  }

  public async start(): Promise<void> {
    if (this.isMockMode || this.proc) return;
    this.stopping = false;
    const proc = spawn('xray', ['-c', XRAY_CONF_PATH], { stdio: ['ignore', 'pipe', 'pipe'] });
    this.proc = proc;
    proc.stdout?.on('data', (d) => process.stdout.write(`[xray] ${d}`));
    proc.stderr?.on('data', (d) => process.stderr.write(`[xray] ${d}`));
    proc.on('exit', (code, signal) => {
      this.proc = null;
      if (this.stopping) return;
      // Most often a malformed config: retry on a delay rather than in a tight loop.
      console.error(`Xray exited unexpectedly (code=${code} signal=${signal}); restarting in 5 s.`);
      setTimeout(() => void this.start().catch(() => {}), 5000);
    });
    console.log('Xray started.');
  }

  public async stop(): Promise<void> {
    if (this.isMockMode || !this.proc) return;
    this.stopping = true;
    const proc = this.proc;
    await new Promise<void>((resolve) => {
      const timer = setTimeout(() => {
        proc.kill('SIGKILL');
        resolve();
      }, 5000);
      proc.once('exit', () => {
        clearTimeout(timer);
        resolve();
      });
      proc.kill('SIGTERM');
    });
    this.proc = null;
  }

  public async restart(): Promise<void> {
    await this.stop();
    await this.start();
  }

  /** Per-user byte counters keyed by peer id; see XrayApi.userStats. */
  public async readUserStats(reset: boolean): Promise<Map<string, { rx: number; tx: number }>> {
    if (this.isMockMode) return new Map();
    return this.api.userStats(reset);
  }

  /** The vless:// URI that Hiddify, v2rayNG, Streisand, Happ and others import. */
  public async buildClientUri(peer: { xray_uuid: string; name: string }): Promise<string> {
    const s = await this.getSettings();
    const params = new URLSearchParams({
      type: 'tcp',
      security: 'reality',
      encryption: 'none',
      flow: 'xtls-rprx-vision',
      sni: s.sni,
      fp: 'chrome',
      pbk: s.publicKey,
      sid: s.shortId,
    });
    return `vless://${peer.xray_uuid}@${s.endpoint}:${s.port}?${params.toString()}#${encodeURIComponent(peer.name)}`;
  }
}

export const xray = new XrayManager();
export default xray;
