import crypto from 'node:crypto';
import { promisify } from 'node:util';
import db from '../db';
import { audit } from '../audit';
import { endUserSessions } from './session';

const scrypt = promisify(crypto.scrypt) as (password: string, salt: Buffer, keylen: number, options: crypto.ScryptOptions) => Promise<Buffer>;

const LOG_N = 15;
const R = 8;
const P = 1;
const KEY_LEN = 64;
// 128 * N * r bytes for N = 2^15, r = 8 is 32 MiB; Node's default ceiling is exactly that, so give it headroom.
const MAX_MEM = 64 * 1024 * 1024;

export async function hashPassword(password: string): Promise<string> {
  const salt = crypto.randomBytes(32);
  const key = await scrypt(password, salt, KEY_LEN, { N: 2 ** LOG_N, r: R, p: P, maxmem: MAX_MEM });
  return `scrypt$${LOG_N}$${R}$${P}$${salt.toString('base64url')}$${key.toString('base64url')}`;
}

export async function verifyPassword(password: string, encoded: string): Promise<boolean> {
  const parts = encoded.split('$');
  if (parts.length !== 6 || parts[0] !== 'scrypt') return false;
  const [logN, r, p] = parts.slice(1, 4).map(Number);
  if (!Number.isInteger(logN) || logN < 10 || logN > 20 || r !== R || p !== P) return false;
  const salt = Buffer.from(parts[4], 'base64url');
  const expected = Buffer.from(parts[5], 'base64url');
  if (expected.length !== KEY_LEN) return false;
  const key = await scrypt(password, salt, KEY_LEN, { N: 2 ** logN, r, p, maxmem: MAX_MEM });
  return crypto.timingSafeEqual(key, expected);
}

// Spent on an unknown username so that answer takes as long as a wrong password.
let decoy: Promise<string> | null = null;

export interface LocalAccount {
  id: string;
  username: string;
  password_hash: string;
}

const findLocal = () => db.get<LocalAccount>("SELECT id, username, password_hash FROM users WHERE auth = 'local'");

/** The local admin when `username` and `password` match it, else null. */
export async function checkLocalLogin(username: string, password: string): Promise<LocalAccount | null> {
  const account = await findLocal();
  if (!account || account.username !== username) {
    decoy ??= hashPassword(crypto.randomBytes(16).toString('hex'));
    await verifyPassword(password, await decoy);
    return null;
  }
  return (await verifyPassword(password, account.password_hash)) ? account : null;
}

/** The one place the local password changes: stores the new hash and ends every session of that account. */
export async function setAdminPassword(accountId: string, password: string, actorId: string | null): Promise<void> {
  await db.run('UPDATE users SET password_hash = ? WHERE id = ?', [await hashPassword(password), accountId]);
  await endUserSessions(accountId);
  await audit({ actorId, action: 'auth.local.password', target: accountId });
}

export function generatePassword(): string {
  // 24 characters (~140 bits) without look-alike symbols, rejection-sampled so every symbol is equally likely.
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789';
  let out = '';
  while (out.length < 24) {
    for (const byte of crypto.randomBytes(32)) {
      if (byte < 256 - (256 % alphabet.length) && out.length < 24) out += alphabet[byte % alphabet.length];
    }
  }
  return out;
}

function banner(username: string, password: string): string {
  const lines = [
    'The local admin account was created. Its password is shown this once:',
    `  username: ${username}`,
    `  password: ${password}`,
    'Store it in a password manager. To set a new one later: ADMIN_PASSWORD, or',
    '  node dist/backend/reset-admin-password.js',
  ];
  const width = Math.max(...lines.map((l) => l.length)) + 2;
  const rule = `+${'-'.repeat(width)}+`;
  return [rule, ...lines.map((l) => `| ${l.padEnd(width - 1)}|`), rule].join('\n');
}

/**
 * Makes sure the local admin exists and matches the configuration: created on first start (with `ADMIN_PASSWORD`, or
 * a generated password printed once), renamed when `ADMIN_USERNAME` changes, re-hashed when `ADMIN_PASSWORD` no
 * longer verifies against the stored hash.
 */
export async function ensureLocalAdmin(config: { username: string; password: string | null }): Promise<void> {
  const taken = await db.get<{ id: string; auth: string }>('SELECT id, auth FROM users WHERE username = ?', [config.username]);
  if (taken && taken.auth !== 'local') {
    throw new Error(`ADMIN_USERNAME "${config.username}" is already used by another account; choose another name`);
  }

  const account = await findLocal();
  if (!account) {
    const password = config.password ?? generatePassword();
    await db.run(
      "INSERT INTO users (id, username, password_hash, role, status, auth) VALUES (?, ?, ?, 'admin', 'approved', 'local')",
      [crypto.randomUUID(), config.username, await hashPassword(password)],
    );
    if (!config.password) console.log(banner(config.username, password));
    else console.log(`Local admin "${config.username}" created with the password from ADMIN_PASSWORD.`);
    return;
  }

  if (account.username !== config.username) {
    await db.run('UPDATE users SET username = ? WHERE id = ?', [config.username, account.id]);
  }
  // The local admin is always an approved admin: nothing in the panel may demote or ban the only way in.
  await db.run("UPDATE users SET role = 'admin', status = 'approved' WHERE id = ?", [account.id]);
  if (config.password && !(await verifyPassword(config.password, account.password_hash))) {
    await setAdminPassword(account.id, config.password, null);
    console.log('Local admin password changed from ADMIN_PASSWORD; its sessions were ended.');
  }
}
