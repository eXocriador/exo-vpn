import { execFile } from 'child_process';
import { promisify } from 'util';
import db from './db';
import wg from './wireguard';

const run = promisify(execFile);

/**
 * Simulated bad connection for one WireGuard device: a call through the VPN
 * sounds choppy to the other side, while browsing stays normal.
 *
 * Only the upstream (what the device sends) is impaired, and only UDP that is
 * not DNS or QUIC: call media (WebRTC) is UDP, pages are TCP or QUIC. Packets
 * from the device are marked in mangle PREROUTING on wg0; the mark survives
 * MASQUERADE, and on the egress interface a prio qdisc sends marked packets to
 * a netem band. Bandwidth caps would not do: WebRTC adapts to them and voice
 * fits in 10 kbit/s; bursty loss plus jitter is what breaks speech.
 *
 * State lives in memory only, so a restart or deploy always clears it.
 */

export const LAG_LEVELS = ['off', 'light', 'heavy', 'broken'] as const;
export type LagLevel = (typeof LAG_LEVELS)[number];

// Gilbert loss model "p r": p — good→bad chance, r — bad→good chance. Loss is
// p/(p+r), bursts last 1/r packets (one packet is ~20 ms of voice).
const NETEM: Record<Exclude<LagLevel, 'off'>, string[]> = {
  light: ['delay', '150ms', '80ms', 'loss', 'gemodel', '2%', '40%'],   // ~5 % loss, 50 ms gaps
  heavy: ['delay', '300ms', '150ms', 'loss', 'gemodel', '6%', '25%'],  // ~20 %, 80 ms gaps
  broken: ['delay', '600ms', '300ms', 'loss', 'gemodel', '15%', '20%'], // ~40 %, 100 ms gaps
};
// prio bands 1..3 keep the kernel's default priomap; 4..6 are the levels.
const BAND: Record<Exclude<LagLevel, 'off'>, number> = { light: 4, heavy: 5, broken: 6 };
const MARK_BASE = 0x4c0;
const CHAIN = 'EXO-LAG';
const PRIOMAP = '1 2 2 2 1 2 0 0 1 1 1 1 1 1 1 1'.split(' ');

class LagManager {
  private levels = new Map<string, { level: LagLevel; ip: string }>();
  private qdiscIface: string | null = null;
  private queue: Promise<void> = Promise.resolve();

  level(peerId: string): LagLevel {
    return this.levels.get(peerId)?.level ?? 'off';
  }

  /** Serialised: two clicks in a row must not interleave iptables rebuilds. */
  set(peerId: string, ip: string, level: LagLevel): Promise<void> {
    if (level === 'off') this.levels.delete(peerId);
    else this.levels.set(peerId, { level, ip });
    const next = this.queue.then(() => this.apply());
    this.queue = next.catch(() => {});
    return next;
  }

  /** A deleted or disabled device must not keep its rule. */
  forget(peerId: string): Promise<void> {
    if (!this.levels.has(peerId)) return Promise.resolve();
    return this.set(peerId, '', 'off');
  }

  private async iface(): Promise<string> {
    const row = await db.get<{ value: string }>("SELECT value FROM settings WHERE key = 'network_interface'");
    return row?.value || 'eth0';
  }

  private async ensureQdisc(dev: string) {
    if (this.qdiscIface === dev) return;
    await run('tc', ['qdisc', 'replace', 'dev', dev, 'root', 'handle', '1:', 'prio', 'bands', '6', 'priomap', ...PRIOMAP]);
    for (const [level, band] of Object.entries(BAND) as [Exclude<LagLevel, 'off'>, number][]) {
      await run('tc', ['qdisc', 'replace', 'dev', dev, 'parent', `1:${band}`, 'handle', `${band}0:`, 'netem', 'limit', '1000', ...NETEM[level]]);
      await run('tc', ['filter', 'replace', 'dev', dev, 'parent', '1:', 'protocol', 'ip', 'prio', '1',
        'handle', `0x${(MARK_BASE + band).toString(16)}`, 'fw', 'flowid', `1:${band}`]);
    }
    this.qdiscIface = dev;
  }

  private async iptables(...args: string[]) {
    await run('iptables', ['-w', '-t', 'mangle', ...args]);
  }

  private async apply() {
    if (wg.mockMode) return;
    const dev = await this.iface();
    if (this.levels.size > 0) await this.ensureQdisc(dev);

    // The chain is rebuilt whole from the map: idempotent, nothing to diff.
    await this.iptables('-N', CHAIN).catch(() => {});
    await this.iptables('-F', CHAIN);
    for (const { level, ip } of this.levels.values()) {
      if (level === 'off') continue;
      const mark = `0x${(MARK_BASE + BAND[level]).toString(16)}`;
      await this.iptables('-A', CHAIN, '-s', `${ip}/32`, '-p', 'udp', '-m', 'multiport', '!', '--dports', '53,443',
        '-j', 'MARK', '--set-mark', mark);
    }
    const jump = ['PREROUTING', '-i', wg.interfaceName, '-j', CHAIN];
    const hooked = await this.iptables('-C', ...jump).then(() => true, () => false);
    if (!hooked) await this.iptables('-A', ...jump);

    // Nothing lagged: put the interface back to its default qdisc.
    if (this.levels.size === 0 && this.qdiscIface) {
      await run('tc', ['qdisc', 'del', 'dev', this.qdiscIface, 'root']).catch(() => {});
      this.qdiscIface = null;
    }
  }
}

const lag = new LagManager();
export default lag;
