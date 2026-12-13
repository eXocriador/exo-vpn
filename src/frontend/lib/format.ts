import type { Translate } from '../i18n';

export function formatBytes(bytes: number, t: Translate): string {
  const units = t('bytes.units').split(',');
  if (!bytes || bytes < 1) return `0 ${units[0]}`;
  const exp = Math.min(Math.floor(Math.log(bytes) / Math.log(1024)), units.length - 1);
  const value = bytes / 1024 ** exp;
  // Whole numbers for bytes, one decimal once we are into KB and beyond.
  const digits = exp === 0 ? 0 : value >= 100 ? 0 : 1;
  return `${value.toFixed(digits)} ${units[exp]}`;
}

export function formatUptime(seconds: number, t: Translate): string {
  const days = Math.floor(seconds / 86400);
  const hours = Math.floor((seconds % 86400) / 3600);
  const minutes = Math.floor((seconds % 3600) / 60);
  const sep = t('unit.sep');
  const parts: string[] = [];
  if (days) parts.push(`${days}${sep}${t('unit.days')}`);
  if (days || hours) parts.push(`${hours}${sep}${t('unit.hours')}`);
  parts.push(`${minutes}${sep}${t('unit.minutes')}`);
  return parts.join(' ');
}

/** Relative time for a unix timestamp in seconds; 0 means "no handshake yet". */
export function formatRelative(timestamp: number, t: Translate): string {
  if (!timestamp) return t('time.never');
  const diff = Math.floor(Date.now() / 1000) - timestamp;
  if (diff < 10) return t('time.justNow');
  if (diff < 60) return t('time.secondsAgo', { n: diff });
  if (diff < 3600) return t('time.minutesAgo', { n: Math.floor(diff / 60) });
  if (diff < 86400) return t('time.hoursAgo', { n: Math.floor(diff / 3600) });
  return t('time.daysAgo', { n: Math.floor(diff / 86400) });
}

/** `13.12.2026`, the house date in both languages; anything unreadable is `—`. */
export function formatDate(value: string | undefined): string {
  if (!value) return '—';
  const date = new Date(value.includes('T') ? value : value.replace(' ', 'T') + 'Z');
  if (Number.isNaN(date.getTime())) return '—';
  const two = (n: number) => String(n).padStart(2, '0');
  return `${two(date.getDate())}.${two(date.getMonth() + 1)}.${date.getFullYear()}`;
}

/** Safe filename for the downloaded WireGuard config. */
export function configFileName(name: string): string {
  const slug = name.trim().replace(/[^\p{L}\p{N}._-]+/gu, '_').replace(/^_+|_+$/g, '');
  return `${slug || 'device'}.conf`;
}
