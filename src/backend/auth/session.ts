import crypto from 'node:crypto';
import type { Request } from 'express';
import db from '../db';

// Host-only: `__Host-` forbids Domain and needs Secure and Path=/, so no sibling subdomain can set or read it.
export const SESSION_COOKIE = '__Host-exo_vpn';
export const OIDC_SESSION_S = 30 * 86400;
export const LOCAL_SESSION_S = 7 * 86400;
export const CHECK_S = 10 * 60;
const RETRY_S = 60;
// Past this without a successful provider re-check an OIDC session is not honoured: the provider's verdict is unknown.
const SUSPEND_S = 12 * 3600;

export type Role = 'admin' | 'user';

export const nowS = () => Math.floor(Date.now() / 1000);
export const sha256 = (value: string) => crypto.createHash('sha256').update(value).digest('hex');

export const cookie = (name: string, value: string, maxAge: number) =>
  `${name}=${value}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=${maxAge}`;
export const clearSession = cookie(SESSION_COOKIE, '', 0);

export function readCookie(req: Request, name: string): string | null {
  for (const part of (req.headers.cookie ?? '').split(';')) {
    const at = part.indexOf('=');
    if (at > 0 && part.slice(0, at).trim() === name) {
      try {
        return decodeURIComponent(part.slice(at + 1).trim());
      } catch {
        return null;
      }
    }
  }
  return null;
}

// The derivation string is part of the stored data: changing it makes every sealed refresh token unreadable.
const sealKey = (secret: string) => crypto.createHash('sha256').update(`exo-vpn refresh\0${secret}`).digest();

/** AES-256-GCM, bound to `context` (a session id, or the flow cookie's purpose) so a value cannot be replayed elsewhere. */
export function seal(secret: string, context: string, value: string): string {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', sealKey(secret), iv).setAAD(Buffer.from(context));
  const body = Buffer.concat([cipher.update(value, 'utf8'), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), body]).toString('base64url');
}

export function unseal(secret: string, context: string, sealed: string): string | null {
  try {
    const raw = Buffer.from(sealed, 'base64url');
    const decipher = crypto.createDecipheriv('aes-256-gcm', sealKey(secret), raw.subarray(0, 12), { authTagLength: 16 }).setAAD(Buffer.from(context));
    decipher.setAuthTag(raw.subarray(12, 28));
    return Buffer.concat([decipher.update(raw.subarray(28)), decipher.final()]).toString('utf8');
  } catch {
    return null;
  }
}

export interface SessionRow {
  id: string;
  user_id: string;
  oidc_sub: string | null;
  auth: 'local' | 'oidc';
  refresh_token: string | null;
  created_at: number;
  expires_at: number;
  checked_at: number;
  next_check_at: number;
  sessions_valid_after: number;
}

/** `ok` — re-checked now; `kept` — provider unreachable, the row stands; `ended` — the provider refused. */
export type Recheck = (row: SessionRow, at: number) => Promise<'ok' | 'kept' | 'ended'>;

/** Returns the cookie value; only its hash is stored. */
export async function createSession(
  userId: string,
  options: { lifetimeS: number; refresh?: { secret: string; token: string } },
): Promise<string> {
  const id = crypto.randomUUID();
  const token = crypto.randomBytes(32).toString('base64url');
  const at = nowS();
  const refresh = options.refresh ? seal(options.refresh.secret, id, options.refresh.token) : null;
  await db.run(
    `INSERT INTO sessions (id, token_hash, user_id, refresh_token, created_at, expires_at, checked_at, next_check_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    [id, sha256(token), userId, refresh, at, at + options.lifetimeS, at, at + CHECK_S],
  );
  return token;
}

export async function endSession(req: Request): Promise<void> {
  const token = readCookie(req, SESSION_COOKIE);
  if (token) await db.run('DELETE FROM sessions WHERE token_hash = ?', [sha256(token)]);
}

export const endUserSessions = (userId: string) => db.run('DELETE FROM sessions WHERE user_id = ?', [userId]);

/** Turning a sign-in method off locks its holders out: their sessions end at start. */
export async function endDisabledSessions(enabled: { local: boolean; oidc: boolean }) {
  for (const auth of ['local', 'oidc'] as const) {
    if (!enabled[auth]) await db.run('DELETE FROM sessions WHERE user_id IN (SELECT id FROM users WHERE auth = ?)', [auth]);
  }
}

/** The user id behind the request's session cookie, re-checked with the OIDC provider when due; `null` — signed out. */
export async function sessionUser(req: Request, recheck: Recheck | null): Promise<string | null> {
  const token = readCookie(req, SESSION_COOKIE);
  if (!token) return null;
  const row = await db.get<SessionRow>(
    `SELECT s.id, s.user_id, u.oidc_sub, u.auth, s.refresh_token, s.created_at, s.expires_at, s.checked_at,
            s.next_check_at, u.sessions_valid_after
       FROM sessions s JOIN users u ON u.id = s.user_id WHERE s.token_hash = ?`,
    [sha256(token)],
  );
  if (!row) return null;
  const at = nowS();
  if (row.expires_at <= at || row.created_at < row.sessions_valid_after) {
    await db.run('DELETE FROM sessions WHERE id = ?', [row.id]);
    return null;
  }
  if (row.auth === 'local' || !recheck) return row.user_id;
  if (row.next_check_at <= at) {
    // Providers rotate refresh tokens and may treat a reuse as theft, so only one request may spend it.
    const claimed = await db.run('UPDATE sessions SET next_check_at = ? WHERE id = ? AND next_check_at <= ?', [at + RETRY_S, row.id, at]);
    if (claimed.changes === 1) {
      const verdict = await recheck(row, at);
      if (verdict === 'ended') return null;
      if (verdict === 'ok') row.checked_at = at;
    }
  }
  return at - row.checked_at > SUSPEND_S ? null : row.user_id;
}
