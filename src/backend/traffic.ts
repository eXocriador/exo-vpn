import db from './db';
import wg from './wireguard';
import xray from './xray';
import { messageOf } from './errors';

export interface Totals {
  rx: number;
  tx: number;
}

export interface PeerTraffic {
  today: Totals;
  month: Totals;
}

export interface TrafficPeerRow {
  id: string;
  protocol?: string | null;
  public_key?: string | null;
  wg_last_rx?: number | null;
  wg_last_tx?: number | null;
}

interface LiveCounters {
  transferRx: number;
  transferTx: number;
}

const WINDOW_DAYS = 30;

function positiveInt(raw: string | undefined, fallback: number): number {
  const parsed = Number.parseInt(raw ?? '', 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

const COLLECT_INTERVAL_MS = positiveInt(process.env.TRAFFIC_INTERVAL_MS, 5 * 60 * 1000);

// Cache uncollected Xray stats briefly across concurrent UI polls to avoid spawning `xray api` per request.
const PEEK_TTL_MS = 5 * 1000;

export function dayKey(now: Date = new Date()): string {
  return now.toISOString().slice(0, 10);
}

function bump(into: Map<string, Totals>, peerId: string, delta: Totals): void {
  const bucket = into.get(peerId) ?? { rx: 0, tx: 0 };
  bucket.rx += delta.rx;
  bucket.tx += delta.tx;
  into.set(peerId, bucket);
}

// A counter lower than the stored reading means the WireGuard interface was rebuilt, so all current bytes are new.
export function counterDelta(current: number, last: number): number {
  if (!Number.isFinite(current) || current < 0) return 0;
  return current >= last ? current - last : current;
}

class TrafficCollector {
  private timer: NodeJS.Timeout | null = null;
  private collecting = false;
  private peek: { at: number; totals: Map<string, Totals> } | null = null;

  public start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => void this.tick(), COLLECT_INTERVAL_MS);
    this.timer.unref();
    void this.tick();
    console.log(`Traffic accounting started (every ${Math.round(COLLECT_INTERVAL_MS / 1000)}s).`);
  }

  public stop(): void {
    if (!this.timer) return;
    clearInterval(this.timer);
    this.timer = null;
  }

  private async tick(): Promise<void> {
    try {
      await this.collect();
    } catch (err) {
      console.error('Traffic collection failed:', messageOf(err));
    }
  }

  // Non-reentrant because `xray api statsquery -reset` zeroes counters on read.
  public async collect(): Promise<void> {
    if (this.collecting) return;
    this.collecting = true;
    try {
      const peers = await db.all<TrafficPeerRow>(
        'SELECT id, protocol, public_key, wg_last_rx, wg_last_tx FROM peers'
      );
      const deltas = new Map<string, Totals>();

      // Skip in mock mode where getPeerStats() returns random numbers instead of monotonic counters.
      if (!wg.mockMode) {
        const live = await wg.getPeerStats();
        for (const peer of peers) {
          if (peer.protocol === 'vless' || !peer.public_key) continue;
          const stats: LiveCounters | undefined = live[peer.public_key];
          if (!stats) continue;

          const lastRx = peer.wg_last_rx ?? 0;
          const lastTx = peer.wg_last_tx ?? 0;
          if (stats.transferRx === lastRx && stats.transferTx === lastTx) continue;

          bump(deltas, peer.id, {
            rx: counterDelta(stats.transferRx, lastRx),
            tx: counterDelta(stats.transferTx, lastTx),
          });
          await db.run('UPDATE peers SET wg_last_rx = ?, wg_last_tx = ? WHERE id = ?', [
            stats.transferRx,
            stats.transferTx,
            peer.id,
          ]);
        }
      }

      const known = new Set(peers.map((p) => p.id));
      try {
        for (const [peerId, totals] of await xray.readUserStats(true)) {
          if (!known.has(peerId)) continue;
          bump(deltas, peerId, totals);
        }
      } catch (err) {
        console.warn('Could not read Xray traffic counters:', messageOf(err));
      }

      const day = dayKey();
      for (const [peerId, totals] of deltas) {
        if (totals.rx <= 0 && totals.tx <= 0) continue;
        await db.run(
          `INSERT INTO peer_traffic (peer_id, day, rx, tx) VALUES (?, ?, ?, ?)
           ON CONFLICT(peer_id, day) DO UPDATE SET
             rx = peer_traffic.rx + excluded.rx,
             tx = peer_traffic.tx + excluded.tx`,
          [peerId, day, totals.rx, totals.tx]
        );
      }

      this.peek = null;
    } finally {
      this.collecting = false;
    }
  }

  public async stored(peerIds: string[]): Promise<Map<string, PeerTraffic>> {
    const totals = new Map<string, PeerTraffic>();
    if (peerIds.length === 0) return totals;

    const placeholders = peerIds.map(() => '?').join(', ');
    const rows = await db.all<{
      peer_id: string;
      today_rx: number;
      today_tx: number;
      month_rx: number;
      month_tx: number;
    }>(
      `SELECT peer_id,
              SUM(CASE WHEN day = date('now') THEN rx ELSE 0 END) AS today_rx,
              SUM(CASE WHEN day = date('now') THEN tx ELSE 0 END) AS today_tx,
              SUM(rx) AS month_rx,
              SUM(tx) AS month_tx
       FROM peer_traffic
       WHERE peer_id IN (${placeholders})
         AND day >= date('now', '-${WINDOW_DAYS - 1} days')
       GROUP BY peer_id`,
      peerIds
    );

    for (const row of rows) {
      totals.set(row.peer_id, {
        today: { rx: row.today_rx || 0, tx: row.today_tx || 0 },
        month: { rx: row.month_rx || 0, tx: row.month_tx || 0 },
      });
    }
    return totals;
  }

  // Bytes moved since the last collection tick so newly active peers do not read zero between ticks.
  public async uncollected(
    peers: TrafficPeerRow[],
    liveStats: Record<string, LiveCounters>
  ): Promise<Map<string, Totals>> {
    const totals = new Map<string, Totals>();

    if (!wg.mockMode) {
      for (const peer of peers) {
        if (peer.protocol === 'vless' || !peer.public_key) continue;
        const stats = liveStats[peer.public_key];
        if (!stats) continue;
        bump(totals, peer.id, {
          rx: counterDelta(stats.transferRx, peer.wg_last_rx ?? 0),
          tx: counterDelta(stats.transferTx, peer.wg_last_tx ?? 0),
        });
      }
    }

    const hasVless = peers.some((p) => p.protocol === 'vless');
    if (hasVless) {
      const known = new Set(peers.map((p) => p.id));
      for (const [peerId, moved] of await this.peekVless()) {
        if (known.has(peerId)) bump(totals, peerId, moved);
      }
    }

    return totals;
  }

  private async peekVless(): Promise<Map<string, Totals>> {
    const now = Date.now();
    if (this.peek && now - this.peek.at < PEEK_TTL_MS) return this.peek.totals;

    try {
      const totals = await xray.readUserStats(false);
      this.peek = { at: now, totals };
      return totals;
    } catch (err) {
      console.warn('Could not read pending Xray traffic:', messageOf(err));
      const empty = new Map<string, Totals>();
      this.peek = { at: now, totals: empty };
      return empty;
    }
  }
}

export const traffic = new TrafficCollector();
export default traffic;
