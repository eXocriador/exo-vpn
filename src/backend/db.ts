import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import path from 'node:path';
import fs from 'node:fs';

const DB_DIR = process.env.DB_DIR || path.join(__dirname, '../../data');
const DB_PATH = path.join(DB_DIR, 'wg_manager.sqlite');

const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS users (
    id TEXT PRIMARY KEY,
    username TEXT UNIQUE NOT NULL,
    password_hash TEXT NOT NULL,
    role TEXT NOT NULL CHECK(role IN ('admin', 'user')),
    status TEXT NOT NULL CHECK(status IN ('pending', 'approved', 'rejected')),
    created_at TEXT DEFAULT CURRENT_TIMESTAMP,
    email TEXT,
    oidc_sub TEXT,
    sessions_valid_after INTEGER NOT NULL DEFAULT 0,
    auth TEXT NOT NULL DEFAULT 'oidc' CHECK(auth IN ('local', 'oidc'))
  )`,
  // wg_* and xray_* columns are mutually exclusive; `protocol` selects which group is populated.
  `CREATE TABLE IF NOT EXISTS peers (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL,
    name TEXT NOT NULL,
    protocol TEXT NOT NULL DEFAULT 'wg' CHECK(protocol IN ('wg', 'vless')),
    private_key TEXT,
    public_key TEXT,
    preshared_key TEXT,
    ip_address TEXT UNIQUE,
    xray_uuid TEXT UNIQUE,
    status TEXT NOT NULL DEFAULT 'enabled' CHECK(status IN ('enabled', 'disabled')),
    created_at TEXT DEFAULT CURRENT_TIMESTAMP,
    wg_last_rx INTEGER NOT NULL DEFAULT 0,
    wg_last_tx INTEGER NOT NULL DEFAULT 0,
    locked INTEGER NOT NULL DEFAULT 0 CHECK(locked IN (0, 1)),
    FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
  )`,
  // Daily deltas: WireGuard counters reset when the interface is rebuilt and Xray's are read destructively.
  `CREATE TABLE IF NOT EXISTS peer_traffic (
    peer_id TEXT NOT NULL,
    day TEXT NOT NULL,
    rx INTEGER NOT NULL DEFAULT 0,
    tx INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (peer_id, day),
    FOREIGN KEY (peer_id) REFERENCES peers(id) ON DELETE CASCADE
  )`,
  `CREATE TABLE IF NOT EXISTS settings (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
  )`,
  // Server-side sessions behind the HttpOnly cookie; only the token's hash is stored, the refresh token is sealed.
  `CREATE TABLE IF NOT EXISTS sessions (
    id TEXT PRIMARY KEY,
    token_hash TEXT UNIQUE NOT NULL,
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    refresh_token TEXT,
    created_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL,
    checked_at INTEGER NOT NULL,
    next_check_at INTEGER NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS audit_log (
    id INTEGER PRIMARY KEY,
    at INTEGER NOT NULL,
    actor_id TEXT,
    action TEXT NOT NULL,
    target TEXT,
    detail TEXT
  )`,
];

const INDEXES = [
  'CREATE UNIQUE INDEX IF NOT EXISTS ux_users_oidc_sub ON users (oidc_sub) WHERE oidc_sub IS NOT NULL',
  'CREATE UNIQUE INDEX IF NOT EXISTS ux_users_email ON users (lower(email)) WHERE email IS NOT NULL',
  // At most one local account: the node's admin.
  "CREATE UNIQUE INDEX IF NOT EXISTS ux_users_local ON users (auth) WHERE auth = 'local'",
  'CREATE INDEX IF NOT EXISTS ix_sessions_user ON sessions (user_id)',
  'CREATE INDEX IF NOT EXISTS ix_audit_at ON audit_log (at)',
];

const AUDIT_KEEP_S = 180 * 86400;

// node:sqlite is synchronous; the async wrappers keep one calling convention and let a driver swap stay local.
class Database {
  private db: DatabaseSync;

  constructor() {
    fs.mkdirSync(DB_DIR, { recursive: true });
    this.db = new DatabaseSync(DB_PATH);
    this.db.exec('PRAGMA foreign_keys = ON');
    // Another process (an operator's script, a test) may hold the file for a moment.
    this.db.exec('PRAGMA busy_timeout = 5000');
  }

  public get path(): string {
    return DB_PATH;
  }

  /** Creates the schema and brings an older database up to it. Idempotent; runs before the socket opens. */
  public async migrate(): Promise<void> {
    for (const statement of SCHEMA) await this.run(statement);

    // Databases created before generic OIDC: the provider subject column had another name, and `auth` did not exist.
    const columns = new Set((await this.all<{ name: string }>('PRAGMA table_info(users)')).map((c) => c.name));
    if (columns.has('exo_sub') && !columns.has('oidc_sub')) {
      await this.run('DROP INDEX IF EXISTS ux_users_exo_sub');
      await this.run('ALTER TABLE users RENAME COLUMN exo_sub TO oidc_sub');
    }
    const added: [string, string][] = [
      ['email', 'TEXT'],
      ['oidc_sub', 'TEXT'],
      ['sessions_valid_after', 'INTEGER NOT NULL DEFAULT 0'],
      ['auth', "TEXT NOT NULL DEFAULT 'oidc' CHECK(auth IN ('local', 'oidc'))"],
    ];
    for (const [name, type] of added) {
      if (!columns.has(name) && !(name === 'oidc_sub' && columns.has('exo_sub'))) {
        await this.run(`ALTER TABLE users ADD COLUMN ${name} ${type}`);
      }
    }

    // An admin's lock on a device (set when an admin disables someone else's device; only an admin lifts it).
    const peerColumns = new Set((await this.all<{ name: string }>('PRAGMA table_info(peers)')).map((c) => c.name));
    if (!peerColumns.has('locked')) await this.run('ALTER TABLE peers ADD COLUMN locked INTEGER NOT NULL DEFAULT 0 CHECK(locked IN (0, 1))');

    for (const statement of INDEXES) await this.run(statement);
    await this.run("UPDATE users SET password_hash = '!' WHERE auth = 'oidc' AND password_hash <> '!'");
    const now = Math.floor(Date.now() / 1000);
    await this.run('DELETE FROM sessions WHERE expires_at <= ?', [now]);
    await this.run('DELETE FROM audit_log WHERE at < ?', [now - AUDIT_KEEP_S]);
  }

  public async run(sql: string, params: unknown[] = []): Promise<{ lastID: number; changes: number }> {
    const result = this.db.prepare(sql).run(...(params as SQLInputValue[]));
    return { lastID: Number(result.lastInsertRowid), changes: Number(result.changes) };
  }

  public async get<T>(sql: string, params: unknown[] = []): Promise<T | undefined> {
    return this.db.prepare(sql).get(...(params as SQLInputValue[])) as T | undefined;
  }

  public async all<T>(sql: string, params: unknown[] = []): Promise<T[]> {
    return this.db.prepare(sql).all(...(params as SQLInputValue[])) as T[];
  }

  public async close(): Promise<void> {
    this.db.close();
  }
}

export const db = new Database();
export default db;
