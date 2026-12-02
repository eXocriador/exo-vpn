/**
 * Failed sign-ins per client address, in memory: a fixed window opens at the first failure; after `max` failures
 * every attempt in that window is refused before the password is checked. A restart forgets everything.
 */
export interface Limiter {
  /**
   * Seconds until the address may try again, or 0: then the attempt is already counted as a failure, so parallel
   * requests cannot all pass before the first slow password check ends. A success calls `clear`.
   */
  attempt(key: string): number;
  clear(key: string): void;
}

/** The limiter's key for a client address: IPv4 as is, IPv6 by its /64 (one host holds a whole /64). */
export function limitKey(ip: string): string {
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(ip);
  if (mapped) return mapped[1];
  if (!ip.includes(':')) return ip;
  const bare = ip.split('%')[0];
  const [head, tail] = bare.split('::');
  const left = head ? head.split(':') : [];
  const right = tail === undefined ? [] : tail ? tail.split(':') : [];
  const groups = tail === undefined ? left : [...left, ...Array(Math.max(0, 8 - left.length - right.length)).fill('0'), ...right];
  return `${groups.slice(0, 4).map((g) => (parseInt(g, 16) || 0).toString(16)).join(':')}::/64`;
}

export function createLimiter(options: { max: number; windowS: number; capacity: number; now?: () => number }): Limiter {
  const now = options.now ?? (() => Date.now());
  const entries = new Map<string, { since: number; failures: number }>();

  const live = (key: string) => {
    const entry = entries.get(key);
    if (entry && now() - entry.since >= options.windowS * 1000) {
      entries.delete(key);
      return undefined;
    }
    return entry;
  };

  return {
    attempt(key) {
      const entry = live(key);
      if (entry && entry.failures >= options.max) {
        return Math.max(1, Math.ceil((entry.since + options.windowS * 1000 - now()) / 1000));
      }
      if (entry) {
        entry.failures += 1;
        return 0;
      }
      // Map order is insertion order: the first key is the oldest window.
      if (entries.size >= options.capacity) {
        for (const [old, value] of entries) {
          if (now() - value.since >= options.windowS * 1000 || entries.size >= options.capacity) entries.delete(old);
          if (entries.size < options.capacity) break;
        }
      }
      entries.set(key, { since: now(), failures: 1 });
      return 0;
    },
    clear(key) {
      entries.delete(key);
    },
  };
}
