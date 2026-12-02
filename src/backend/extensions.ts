import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import type { Router } from 'express';
import db from './db';
import wg from './wireguard';
import traffic, { type PeerTraffic } from './traffic';
import { clientPayload, countPeers, createPeer, maxPeersPerUser, syncAllPlanes, type CreatedPeer, type PeerRow } from './services/peers';
import { eraseUser, exportUser } from './services/users';

/**
 * What an extension receives. Extensions are trusted code running with the panel's privileges; their routes come
 * before the panel's session and Origin checks, so each route must authenticate its callers itself.
 */
export interface ExtensionApi {
  /** The panel's public origin, like https://vpn.example.com (http://localhost:<port> without DOMAIN). */
  siteUrl: string;
  log(message: string): void;
  users: {
    byOidcSub(sub: string): Promise<{ id: string; username: string; role: 'admin' | 'user'; status: string } | undefined>;
    /** Deletes the account and its devices and revokes them on both planes. Idempotent. */
    erase(userId: string): Promise<void>;
    /** The account, its devices and daily traffic, without any key, UUID, hash or session. */
    export(userId: string): Promise<Record<string, unknown> | null>;
  };
  peers: {
    list(userId: string): Promise<PeerRow[]>;
    count(userId: string): Promise<number>;
    /** Same rules as the panel: name check and device quota (admins exempt). */
    create(owner: { id: string; role: 'admin' | 'user' }, name: string, protocol: 'wg' | 'vless'): Promise<CreatedPeer>;
    /** Live WireGuard counters keyed by public key. */
    stats(): ReturnType<typeof wg.getPeerStats>;
    traffic(peerIds: string[]): Promise<Map<string, PeerTraffic>>;
    /** The wg-quick file or vless:// URI for a device: private material, for its owner only. */
    clientConfig(peer: PeerRow): Promise<string>;
  };
  settings: { maxPeersPerUser(): Promise<number> };
  /** Rewrites wg0.conf and Xray's config from the database and applies both. */
  planes: { sync(): Promise<void> };
  /** Verifies a JWT signed by the OIDC provider for this client; null without OIDC. */
  oidc: { verify(token: string, options?: { typ?: string; maxAgeS?: number }): Promise<Record<string, unknown> | null> } | null;
}

export interface Extension {
  register(context: { app: Router; api: ExtensionApi }): unknown;
}

export function extensionApi(siteUrl: string, oidc: ExtensionApi['oidc']): ExtensionApi {
  return {
    siteUrl,
    log: (message) => console.log(`[extension] ${message}`),
    users: {
      byOidcSub: (sub) => db.get("SELECT id, username, role, status FROM users WHERE oidc_sub = ? AND auth = 'oidc'", [sub]),
      erase: eraseUser,
      export: exportUser,
    },
    peers: {
      list: (userId) => db.all<PeerRow>('SELECT * FROM peers WHERE user_id = ? ORDER BY created_at DESC', [userId]),
      count: countPeers,
      create: createPeer,
      stats: () => wg.getPeerStats(),
      traffic: (ids) => traffic.stored(ids),
      clientConfig: clientPayload,
    },
    settings: { maxPeersPerUser },
    planes: { sync: syncAllPlanes },
    oidc,
  };
}

/**
 * Loads every `*.mjs` in `dir`, in name order, and awaits its `register`. A missing directory is a warning (a run
 * without the volume still starts); a file that fails or exports no `register` stops the start.
 */
export async function loadExtensions(dir: string, app: Router, api: ExtensionApi): Promise<string[]> {
  if (!fs.existsSync(dir)) {
    console.warn(`Warning: EXTENSIONS_DIR ${dir} does not exist; starting without extensions.`);
    return [];
  }
  const files = fs.readdirSync(dir).filter((name) => name.endsWith('.mjs')).sort();
  for (const name of files) {
    const file = path.join(dir, name);
    try {
      const module = (await import(pathToFileURL(file).href)) as Partial<Extension>;
      if (typeof module.register !== 'function') throw new Error('it exports no register function');
      await module.register({ app, api });
    } catch (error) {
      throw new Error(`Extension ${file} failed to load: ${error instanceof Error ? error.message : String(error)}`);
    }
    console.log(`Extension loaded: ${name}`);
  }
  return files;
}
