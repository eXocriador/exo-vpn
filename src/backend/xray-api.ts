import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const execFileAsync = promisify(execFile);

/** One VLESS client: `email` is Xray's handle for it (what `rmu` deletes by, what stats are keyed on) = the peer's row id. */
export interface DesiredClient {
  id: string;
  email: string;
  flow: string;
}

// A handle ends up as a positional argument: one starting with a dash would be read as a flag.
const SAFE_HANDLE = /^[A-Za-z0-9._][A-Za-z0-9._-]*$/;

/**
 * Xray's gRPC control plane through its CLI. Arguments go as an array, so nothing reaches a shell. The CLI exits 0 even
 * when the RPC fails and reports the failure on stdout, so callers judge the output, not the exit code.
 */
export class XrayApi {
  constructor(private readonly addr: () => string) {}

  private async run(args: string[]): Promise<string> {
    const { stdout } = await execFileAsync('xray', ['api', ...args], { timeout: 10000 });
    return stdout;
  }

  private static reported(verb: 'Added' | 'Removed', out: string): number {
    const match = new RegExp(`${verb} (\\d+) user`).exec(out);
    return match ? Number(match[1]) : -1;
  }

  /** Clients the running Xray accepts on an inbound, keyed by email. A dead API answers prose, so parsing throws. */
  async liveClients(tag: string): Promise<Map<string, string>> {
    const parsed = JSON.parse(await this.run(['inbounduser', `--server=${this.addr()}`, `-tag=${tag}`]));
    const live = new Map<string, string>();
    // An inbound with no users answers `{}`, not an empty list.
    for (const user of parsed.users ?? []) {
      if (user?.email && user?.account?.id) live.set(String(user.email), String(user.account.id));
    }
    return live;
  }

  /**
   * Brings one inbound of the running Xray in line with `desired` without restarting it, so every other client's
   * session survives. `inbound` is the full inbound object the additions are spliced into (`adu` reads a file).
   */
  async applyDiff(tag: string, desired: DesiredClient[], inbound: (clients: DesiredClient[]) => object): Promise<{ added: number; removed: number }> {
    const live = await this.liveClients(tag);
    const want = new Map(desired.map((c) => [c.email, c.id]));
    // A client whose UUID changed is dropped and re-added: the API cannot rewrite an account in place.
    const toRemove = [...live.keys()].filter((email) => want.get(email) !== live.get(email));
    const toAdd = desired.filter((c) => live.get(c.email) !== c.id);
    for (const email of [...toRemove, ...toAdd.map((c) => c.email)]) {
      if (!SAFE_HANDLE.test(email)) throw new Error('Refusing to pass an unsafe client handle to the Xray API');
    }

    if (toRemove.length > 0) {
      const out = await this.run(['rmu', `--server=${this.addr()}`, `-tag=${tag}`, ...toRemove]);
      const removed = XrayApi.reported('Removed', out);
      if (removed !== toRemove.length) throw new Error(`Xray API removed ${removed} of ${toRemove.length} client(s)`);
    }
    if (toAdd.length > 0) {
      // Holds client UUIDs: a private directory, removed afterwards.
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'xray-adu-'));
      const scratch = path.join(dir, `${crypto.randomBytes(6).toString('hex')}.json`);
      fs.writeFileSync(scratch, JSON.stringify({ inbounds: [inbound(toAdd)] }), { mode: 0o600 });
      try {
        const out = await this.run(['adu', `--server=${this.addr()}`, scratch]);
        const added = XrayApi.reported('Added', out);
        if (added !== toAdd.length) throw new Error(`Xray API added ${added} of ${toAdd.length} client(s)`);
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    }
    return { added: toAdd.length, removed: toRemove.length };
  }

  /**
   * Per-user byte counters, keyed by email (the peer id). With `reset` the API returns and zeroes them in one call, so
   * the result is the traffic since the previous read. Xray omits `value` for a zero counter and answers `{}` when
   * nothing matches.
   */
  async userStats(reset: boolean): Promise<Map<string, { rx: number; tx: number }>> {
    const args = ['statsquery', `--server=${this.addr()}`, '-pattern', 'user>>>'];
    if (reset) args.push('-reset');
    const parsed = JSON.parse(await this.run(args));
    const totals = new Map<string, { rx: number; tx: number }>();
    for (const entry of parsed.stat ?? []) {
      // user>>>{email}>>>traffic>>>{uplink|downlink}
      const parts = String(entry?.name ?? '').split('>>>');
      if (parts.length !== 4 || parts[0] !== 'user' || parts[2] !== 'traffic') continue;
      const value = Number(entry?.value ?? 0);
      if (!parts[1] || !Number.isFinite(value) || value <= 0) continue;
      const bucket = totals.get(parts[1]) ?? { rx: 0, tx: 0 };
      // Uplink is what the client sent, which is what WireGuard calls rx.
      if (parts[3] === 'uplink') bucket.rx += value;
      else if (parts[3] === 'downlink') bucket.tx += value;
      else continue;
      totals.set(parts[1], bucket);
    }
    return totals;
  }
}
