export type Role = 'admin' | 'user';
export type AccountStatus = 'pending' | 'approved' | 'rejected';
export type Protocol = 'wg' | 'vless';
export type PeerStatus = 'enabled' | 'disabled';
export type LagLevel = 'off' | 'light' | 'heavy' | 'broken';

export interface UserProfile {
  id: string;
  username: string;
  role: Role;
  status: AccountStatus;
  /** Only present on the admin user listing, not on /auth/me. */
  created_at?: string;
}

export interface Peer {
  id: string;
  name: string;
  protocol: Protocol;
  ipAddress: string;
  publicKey: string;
  status: PeerStatus;
  /** An admin turned it off; only an admin turns it on again. */
  locked: boolean;
  ownerName: string;
  createdAt: string;
  endpoint: string;
  latestHandshake: number;
  /** WireGuard only, and only since the interface last came up. */
  transferRx: number;
  transferTx: number;
  /** Banked history, both protocols. Bytes, UTC days. */
  todayRx: number;
  todayTx: number;
  /** Trailing 30 days, today included. */
  monthRx: number;
  monthTx: number;
  isOnline: boolean;
  /** Simulated call lag, WireGuard only; in server memory, so 'off' after a restart. */
  lag: LagLevel;
}

export interface ServerStatus {
  uptime: number;
  /** The host's figures are admin-only (the settings tab); a plain user gets uptime and their own count. */
  ramTotal?: number;
  ramFree?: number;
  /** 1-minute load average from the host, not a 0..1 percentage. */
  cpuLoad?: number;
  peersCount: number;
  usersCount?: number;
  /** Admin-only, and reported by the server rather than assumed. */
  configPath?: string;
}

export interface ServerSettings {
  address?: string;
  port?: string;
  dns?: string;
  endpoint?: string;
  network_interface?: string;
  max_peers_per_user?: string;
  /** VLESS + REALITY. The private key never leaves the server. */
  xray_port?: string;
  xray_dest?: string;
  xray_sni?: string;
  xray_short_id?: string;
  /** Read-only here: it is derived from the private key, not chosen. */
  xray_public_key?: string;
}

export type TabKey = 'devices' | 'users' | 'settings';
