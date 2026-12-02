import fs from 'node:fs';
import net from 'node:net';

/** Every setting the process reads from its environment, parsed once at start. */
export interface Config {
  port: number;
  production: boolean;
  version: string;
  /** Host name the panel is served on; the panel's own origin is `https://<domain>`. */
  domain: string | null;
  /** Proxy hops in front of the panel whose `X-Forwarded-For` is trusted (Express `trust proxy`). */
  trustProxy: number;
  sessionSecret: string | null;
  local: LocalLoginConfig | null;
  oidc: OidcConfig | null;
  xrayApiAddr: string;
  realitySelf: { host: string; port: string; dest: string } | null;
  decoyHost: string | null;
  decoyPage: string;
  extensionsDir: string | null;
  sentryDsn: string | null;
  /** The host's public addresses clients must not reach through the tunnel (null: the endpoint), and its open ports. */
  host: { addresses: string[] | null; tcp: string[]; udp: string[] };
}

export interface LocalLoginConfig {
  username: string;
  /** From `ADMIN_PASSWORD`; null means "generate one on first start". */
  password: string | null;
}

export interface OidcConfig {
  issuer: string;
  clientId: string;
  clientSecret: string;
  redirectUri: string;
  idTokenAlg: string;
  scopes: string;
  roleClaim: string | null;
  adminValues: string[];
  defaultStatus: 'pending' | 'approved';
  /** Plain-http issuer, accepted only outside production (tests). */
  insecure: boolean;
}

export class ConfigError extends Error {}

const NEUTRAL_PAGE =
  '<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Welcome</title>' +
  '<meta name="viewport" content="width=device-width,initial-scale=1"></head>' +
  '<body style="font:16px/1.5 system-ui,sans-serif;max-width:32rem;margin:20vh auto;padding:0 1rem">' +
  '<h1 style="font-size:1.25rem">Welcome</h1><p>Nothing to see here yet.</p></body></html>\n';

const MIN_ADMIN_PASSWORD = 12;
const MIN_SESSION_SECRET = 32;

const text = (value: string | undefined) => {
  const trimmed = (value ?? '').trim();
  return trimmed === '' ? null : trimmed;
};

function flag(env: NodeJS.ProcessEnv, name: string, fallback: boolean): boolean {
  const value = text(env[name])?.toLowerCase();
  if (value === undefined || value === null) return fallback;
  if (['1', 'true', 'yes', 'on'].includes(value)) return true;
  if (['0', 'false', 'no', 'off'].includes(value)) return false;
  throw new ConfigError(`${name} must be true or false`);
}

function isLoopback(host: string): boolean {
  if (host === 'localhost') return true;
  const kind = net.isIP(host);
  if (kind === 4) return host.startsWith('127.');
  if (kind === 6) return host === '::1';
  return false;
}

// Both land in iptables lines run by a shell, so only exact shapes pass.
function parseHostAddresses(value: string | null): string[] | null {
  if (value === null) return null;
  const list = value.split(',').map((a) => a.trim()).filter(Boolean);
  if (!list.every((a) => net.isIPv4(a))) throw new ConfigError('HOST_ADDRESSES must be a comma-separated list of IPv4 addresses');
  return list;
}

function parseOpenPorts(value: string | null): { tcp: string[]; udp: string[] } {
  if (value === null) return { tcp: ['80', '443'], udp: ['443'] };
  const open = { tcp: [] as string[], udp: [] as string[] };
  for (const item of value.split(',').map((p) => p.trim()).filter(Boolean)) {
    const m = /^(tcp|udp):(\d{1,5})(?:-(\d{1,5}))?$/.exec(item);
    const [low, high] = [Number(m?.[2]), Number(m?.[3] ?? m?.[2])];
    if (!m || low < 1 || high > 65535 || low > high) {
      throw new ConfigError(`HOST_OPEN_PORTS: "${item}" is not tcp:<port>, udp:<port> or <proto>:<low>-<high>`);
    }
    open[m[1] as 'tcp' | 'udp'].push(m[3] ? `${low}-${high}` : String(low));
  }
  // iptables multiport takes 15 ports per rule, a range counting as two.
  for (const proto of ['tcp', 'udp'] as const) {
    if (open[proto].reduce((n, p) => n + (p.includes('-') ? 2 : 1), 0) > 15) {
      throw new ConfigError(`HOST_OPEN_PORTS: at most 15 ${proto} ports (a range counts as two)`);
    }
  }
  return open;
}

function parseApiAddr(value: string): string {
  const at = value.lastIndexOf(':');
  const host = value.slice(0, at).replace(/^\[|\]$/g, '');
  const port = Number(value.slice(at + 1));
  if (at < 1 || !Number.isInteger(port) || port < 1 || port > 65535 || !isLoopback(host)) {
    throw new ConfigError('XRAY_API_ADDR must be a loopback address with a port, like 127.0.0.1:10085');
  }
  return value;
}

function parseOidc(env: NodeJS.ProcessEnv, domain: string | null, production: boolean): OidcConfig | null {
  const issuer = text(env.OIDC_ISSUER);
  const clientId = text(env.OIDC_CLIENT_ID);
  const clientSecret = text(env.OIDC_CLIENT_SECRET);
  const set = [issuer, clientId, clientSecret].filter(Boolean).length;
  if (set === 0) return null;
  if (set !== 3) throw new ConfigError('OIDC_ISSUER, OIDC_CLIENT_ID and OIDC_CLIENT_SECRET go together: set all three or none');
  if (!domain) throw new ConfigError('OIDC sign-in needs DOMAIN (the panel host the provider redirects back to)');

  const redirectUri = text(env.OIDC_REDIRECT_URI) ?? `https://${domain}/api/auth/oidc/callback`;
  let redirect: URL;
  try {
    redirect = new URL(redirectUri);
  } catch {
    throw new ConfigError('OIDC_REDIRECT_URI must be an absolute URL');
  }
  if (redirect.origin !== `https://${domain}` || redirect.search || redirect.hash) {
    throw new ConfigError(`OIDC_REDIRECT_URI must be a path on https://${domain} without a query or fragment`);
  }

  const status = text(env.OIDC_DEFAULT_STATUS) ?? 'pending';
  if (status !== 'pending' && status !== 'approved') throw new ConfigError('OIDC_DEFAULT_STATUS must be pending or approved');

  const insecure = issuer!.startsWith('http://');
  if (insecure && production) throw new ConfigError('OIDC_ISSUER must be https in production');

  return {
    issuer: issuer!, // an exact-match identifier: a trailing slash is part of it
    clientId: clientId!,
    clientSecret: clientSecret!,
    redirectUri: redirect.href,
    idTokenAlg: text(env.OIDC_ID_TOKEN_ALG) ?? 'RS256',
    scopes: text(env.OIDC_SCOPES) ?? 'openid email profile offline_access',
    roleClaim: text(env.OIDC_ROLE_CLAIM),
    adminValues: (text(env.OIDC_ADMIN_VALUES) ?? 'admin').split(',').map((v) => v.trim()).filter(Boolean),
    defaultStatus: status,
    insecure,
  };
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const production = env.NODE_ENV === 'production';
  const domain = text(env.DOMAIN)?.toLowerCase() ?? null;
  if (domain && !/^[a-z0-9.-]+(:\d{1,5})?$/.test(domain)) throw new ConfigError('DOMAIN must be a bare host name, like vpn.example.com');

  const port = Number(text(env.PORT) ?? 3000);
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new ConfigError('PORT must be a port number');

  const trustProxy = Number(text(env.TRUST_PROXY) ?? 0);
  if (!Number.isInteger(trustProxy) || trustProxy < 0 || trustProxy > 10) throw new ConfigError('TRUST_PROXY must be a number of proxy hops (0-10)');

  const oidc = parseOidc(env, domain, production);
  const sessionSecret = text(env.SESSION_SECRET);
  if (oidc && (!sessionSecret || sessionSecret.length < MIN_SESSION_SECRET)) {
    throw new ConfigError(`SESSION_SECRET of at least ${MIN_SESSION_SECRET} characters is required with OIDC sign-in`);
  }

  let local: LocalLoginConfig | null = null;
  if (flag(env, 'LOCAL_LOGIN', true)) {
    const username = text(env.ADMIN_USERNAME) ?? 'admin';
    if (!/^[A-Za-z0-9._-]{1,32}$/.test(username)) throw new ConfigError('ADMIN_USERNAME may hold letters, digits, dot, dash and underscore (1-32)');
    const password = env.ADMIN_PASSWORD ? env.ADMIN_PASSWORD : null;
    if (password !== null && password.length < MIN_ADMIN_PASSWORD) {
      throw new ConfigError(`ADMIN_PASSWORD must be at least ${MIN_ADMIN_PASSWORD} characters`);
    }
    local = { username, password };
  }
  if (!local && !oidc) {
    throw new ConfigError('No way to sign in: LOCAL_LOGIN is off and OIDC is not configured (OIDC_ISSUER, OIDC_CLIENT_ID, OIDC_CLIENT_SECRET)');
  }

  const selfHost = text(env.REALITY_SELF_HOST)?.toLowerCase() ?? null;
  const decoyFile = text(env.DECOY_PAGE_FILE);
  let decoyPage = NEUTRAL_PAGE;
  if (decoyFile) {
    try {
      decoyPage = fs.readFileSync(decoyFile, 'utf8');
    } catch {
      throw new ConfigError(`DECOY_PAGE_FILE cannot be read: ${decoyFile}`);
    }
  }

  return {
    port,
    production,
    version: text(env.APP_VERSION) ?? 'dev',
    domain,
    trustProxy,
    sessionSecret,
    local,
    oidc,
    xrayApiAddr: parseApiAddr(text(env.XRAY_API_ADDR) ?? '127.0.0.1:10085'),
    realitySelf: selfHost
      ? { host: selfHost, port: text(env.REALITY_SELF_PORT) ?? '8443', dest: text(env.REALITY_SELF_DEST) ?? `${selfHost}:443` }
      : null,
    decoyHost: selfHost,
    decoyPage,
    extensionsDir: text(env.EXTENSIONS_DIR),
    sentryDsn: text(env.SENTRY_DSN),
    host: { addresses: parseHostAddresses(text(env.HOST_ADDRESSES)), ...parseOpenPorts(text(env.HOST_OPEN_PORTS)) },
  };
}
