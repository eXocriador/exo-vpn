import crypto from 'node:crypto';
import express, { Router, type Response } from 'express';
import type * as Oidc from 'openid-client' with { 'resolution-mode': 'import' };
import type * as Jose from 'jose' with { 'resolution-mode': 'import' };
import db from '../db';
import type { OidcConfig } from '../config';
import {
  CHECK_S, OIDC_SESSION_S, SESSION_COOKIE, cookie, createSession, endSession, endUserSessions, readCookie, seal, unseal,
  type Recheck, type Role,
} from './session';

const FLOW_COOKIE = '__Host-exo_vpn_flow';
const FLOW_S = 10 * 60;
const FLOW_CONTEXT = 'oidc-flow';
export const START_PATH = '/api/auth/oidc/start';
export const BACKCHANNEL_PATH = '/api/auth/oidc/backchannel-logout';
const BACKCHANNEL_EVENT = 'http://schemas.openid.net/event/backchannel-logout';
const LOGOUT_MAX_AGE_S = 120;
const TIMEOUT_MS = 3000;

// openid-client and jose are ESM-only while this build is CommonJS, so they load through dynamic import().
const openid = (): Promise<typeof Oidc> => import('openid-client');
const joseLib = (): Promise<typeof Jose> => import('jose');

/** Errors that mean "this token is not valid", as opposed to "the keys could not be fetched". */
const REJECTED = new Set([
  'ERR_JWS_SIGNATURE_VERIFICATION_FAILED', 'ERR_JWT_CLAIM_VALIDATION_FAILED', 'ERR_JWT_EXPIRED', 'ERR_JWS_INVALID',
  'ERR_JWT_INVALID', 'ERR_JWKS_NO_MATCHING_KEY', 'ERR_JOSE_ALG_NOT_ALLOWED', 'ERR_JOSE_NOT_SUPPORTED',
  'ERR_JWKS_MULTIPLE_MATCHING_KEYS',
]);

export type ErrorSink = (error: unknown, event: string) => void;

export interface OidcPerson {
  sub: string;
  email: string | null;
  emailVerified: boolean;
  name: string | null;
  role: Role;
  defaultStatus: 'pending' | 'approved';
}

interface AccountRow {
  id: string;
  username: string;
  role: Role;
  status: 'pending' | 'approved' | 'rejected';
}

/** The role a provider's claims give: `admin` when the configured claim holds one of the admin values. */
export function roleFrom(config: Pick<OidcConfig, 'roleClaim' | 'adminValues'>, claims: Record<string, unknown>): Role {
  if (!config.roleClaim) return 'user';
  const value = claims[config.roleClaim];
  const values = Array.isArray(value) ? value : [value];
  return values.some((v) => typeof v === 'string' && config.adminValues.includes(v)) ? 'admin' : 'user';
}

async function freeUsername(seed: string): Promise<string> {
  const base = (seed.replace(/[^\p{L}\p{N}._-]+/gu, '').slice(0, 28) || 'user').toLowerCase();
  for (let n = 0; n < 50; n += 1) {
    const candidate = n === 0 ? base : `${base}${n + 1}`;
    if (!(await db.get('SELECT 1 FROM users WHERE username = ?', [candidate]))) return candidate;
  }
  return `${base}-${crypto.randomBytes(3).toString('hex')}`;
}

/**
 * The account for a provider identity. Existing OIDC rows link by `sub`, else by email only when the provider says
 * it is verified, so an unverified address cannot take an account over. The local admin is never matched.
 */
export async function accountFor(person: OidcPerson): Promise<AccountRow> {
  const cols = 'id, username, role, status';
  let row = await db.get<AccountRow>(`SELECT ${cols} FROM users WHERE oidc_sub = ? AND auth = 'oidc'`, [person.sub]);

  if (!row && person.email && person.emailVerified) {
    const byMail = await db.get<AccountRow>(
      `SELECT ${cols} FROM users WHERE lower(email) = lower(?) AND auth = 'oidc' AND oidc_sub IS NULL`,
      [person.email],
    );
    if (byMail) {
      const linked = await db.run("UPDATE users SET oidc_sub = ? WHERE id = ? AND oidc_sub IS NULL AND auth = 'oidc'", [person.sub, byMail.id]);
      if (linked.changes === 1) row = byMail;
    }
  }

  if (row) {
    if (row.role !== person.role) await db.run('UPDATE users SET role = ? WHERE id = ?', [person.role, row.id]);
    return { ...row, role: person.role };
  }

  const id = crypto.randomUUID();
  const username = await freeUsername(person.name || person.email?.split('@')[0] || 'user');
  // '!' is no valid password hash: an OIDC account can never sign in locally.
  const email = person.email && person.emailVerified ? person.email.toLowerCase() : null;
  const taken = email ? await db.get('SELECT 1 FROM users WHERE lower(email) = ?', [email]) : undefined;
  await db.run(
    "INSERT INTO users (id, username, password_hash, role, status, email, oidc_sub, auth) VALUES (?, ?, '!', ?, ?, ?, ?, 'oidc')",
    [id, username, person.role, person.defaultStatus, taken ? null : email, person.sub],
  );
  return { id, username, role: person.role, status: person.defaultStatus };
}

export interface OidcClient {
  router: Router;
  recheck: Recheck;
  /** Verifies a JWT signed by the provider's keys for this client; null when invalid, throws when keys are unreachable. */
  verify(token: string, options?: { typ?: string; maxAgeS?: number }): Promise<Record<string, unknown> | null>;
}

export function createOidc(config: OidcConfig, secret: string, onError: ErrorSink, fetcher: typeof fetch = fetch): OidcClient {
  let discovered: Promise<Oidc.Configuration> | null = null;
  // Lazy, so the panel starts while the provider is down; a failed discovery is retried on the next use.
  const configuration = () => {
    discovered ??= openid()
      .then((oidc) => {
        // client_secret_basic is the spec default; post only when the provider lists post and not basic.
        const auth: Oidc.ClientAuth = (as, client, body, headers) => {
          const methods = as.token_endpoint_auth_methods_supported;
          const post = Array.isArray(methods) && methods.includes('client_secret_post') && !methods.includes('client_secret_basic');
          return (post ? oidc.ClientSecretPost(config.clientSecret) : oidc.ClientSecretBasic(config.clientSecret))(as, client, body, headers);
        };
        return oidc.discovery(
          new URL(config.issuer),
          config.clientId,
          { id_token_signed_response_alg: config.idTokenAlg },
          auth,
          config.insecure ? { execute: [oidc.allowInsecureRequests] } : undefined,
        );
      })
      .catch((error) => {
        discovered = null;
        throw error;
      });
    return discovered;
  };

  let keys: Promise<ReturnType<typeof Jose.createRemoteJWKSet>> | null = null;
  const keySet = () => {
    keys ??= Promise.all([joseLib(), configuration()])
      .then(([jose, conf]) => {
        const uri = conf.serverMetadata().jwks_uri;
        if (!uri) throw new Error('the provider publishes no jwks_uri');
        return jose.createRemoteJWKSet(new URL(uri), { timeoutDuration: TIMEOUT_MS });
      })
      .catch((error) => {
        keys = null;
        throw error;
      });
    return keys;
  };

  async function verify(token: string, options: { typ?: string; maxAgeS?: number } = {}) {
    const jose = await joseLib();
    // A malformed token is refused before the provider is asked for its keys.
    try {
      jose.decodeProtectedHeader(token);
    } catch {
      return null;
    }
    const jwks = await keySet();
    const issuer = (await configuration()).serverMetadata().issuer;
    try {
      const { payload } = await jose.jwtVerify(token, jwks, {
        issuer,
        audience: config.clientId,
        algorithms: [config.idTokenAlg],
        typ: options.typ,
        maxTokenAge: options.maxAgeS,
        clockTolerance: 30,
      });
      return payload as Record<string, unknown>;
    } catch (error) {
      if (REJECTED.has((error as { code?: string }).code ?? '')) return null;
      throw error;
    }
  }

  // Manual refresh grant: a provider outage (5xx, HTML error page, timeout) must keep the session, and only an
  // explicit `invalid_grant` ends it.
  const recheck: Recheck = async (row, at) => {
    const refresh = row.refresh_token ? unseal(secret, row.id, row.refresh_token) : null;
    if (!refresh || !row.oidc_sub) {
      await db.run('DELETE FROM sessions WHERE id = ?', [row.id]);
      return 'ended';
    }
    let status: number;
    let body: Record<string, unknown> | null;
    try {
      const metadata = (await configuration()).serverMetadata();
      const methods = metadata.token_endpoint_auth_methods_supported;
      const post = Array.isArray(methods) && methods.includes('client_secret_post') && !methods.includes('client_secret_basic');
      const form = new URLSearchParams({ grant_type: 'refresh_token', refresh_token: refresh });
      const headers: Record<string, string> = { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' };
      if (post) {
        form.set('client_id', config.clientId);
        form.set('client_secret', config.clientSecret);
      } else {
        const pair = `${encodeURIComponent(config.clientId)}:${encodeURIComponent(config.clientSecret)}`;
        headers.authorization = `Basic ${Buffer.from(pair).toString('base64')}`;
      }
      const response = await fetcher(metadata.token_endpoint ?? `${config.issuer.replace(/\/+$/, '')}/token`, {
        method: 'POST', headers, body: form, signal: AbortSignal.timeout(TIMEOUT_MS),
      });
      status = response.status;
      body = (await response.json().catch(() => null)) as Record<string, unknown> | null;
    } catch {
      return 'kept';
    }
    if (status === 400 && body?.error === 'invalid_grant') {
      await endUserSessions(row.user_id);
      return 'ended';
    }
    if (status !== 200 || !body) return 'kept';
    // Providers that rotate refresh tokens spend the old one now: store the new one before anything else can fail.
    if (typeof body.refresh_token === 'string' && body.refresh_token) {
      await db.run('UPDATE sessions SET refresh_token = ? WHERE id = ?', [seal(secret, row.id, body.refresh_token), row.id]);
    }

    let role: Role | null = null;
    if (typeof body.id_token === 'string') {
      let claims: Record<string, unknown> | null;
      try {
        claims = await verify(body.id_token);
      } catch (error) {
        onError(error, 'oidc re-check: keys unreadable');
        return 'kept';
      }
      if (!claims || claims.sub !== row.oidc_sub) {
        await endUserSessions(row.user_id);
        return 'ended';
      }
      role = roleFrom(config, claims);
    }
    await db.run('UPDATE sessions SET checked_at = ?, next_check_at = ? WHERE id = ?', [at, at + CHECK_S, row.id]);
    if (role) await db.run('UPDATE users SET role = ? WHERE id = ?', [role, row.user_id]);
    return 'ok';
  };

  const router = Router();
  const callbackPath = new URL(config.redirectUri).pathname;
  const flowCookie = (value: string, maxAge: number) => cookie(FLOW_COOKIE, value, maxAge);
  const back = (res: Response, code: string) => res.redirect(302, `/#auth_error=${code}`);

  router.get(START_PATH, async (_req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    try {
      const oidc = await openid();
      const conf = await configuration();
      const verifier = oidc.randomPKCECodeVerifier();
      const state = oidc.randomState();
      const nonce = oidc.randomNonce();
      const url = oidc.buildAuthorizationUrl(conf, {
        redirect_uri: config.redirectUri,
        scope: config.scopes,
        code_challenge: await oidc.calculatePKCECodeChallenge(verifier),
        code_challenge_method: 'S256',
        state,
        nonce,
      });
      const flow = seal(secret, FLOW_CONTEXT, JSON.stringify({ verifier, state, nonce, exp: Date.now() + FLOW_S * 1000 }));
      res.setHeader('Set-Cookie', flowCookie(flow, FLOW_S));
      res.redirect(302, url.href);
    } catch (error) {
      onError(error, 'oidc sign-in start failed');
      back(res, 'unavailable');
    }
  });

  router.get(callbackPath, async (req, res) => {
    const cookies = [flowCookie('', 0)];
    res.setHeader('Set-Cookie', cookies);
    res.setHeader('Cache-Control', 'no-store');
    if (typeof req.query.error === 'string') return back(res, 'denied');
    try {
      const raw = readCookie(req, FLOW_COOKIE);
      const opened = raw ? unseal(secret, FLOW_CONTEXT, raw) : null;
      const flow = opened ? (JSON.parse(opened) as { verifier: string; state: string; nonce: string; exp: number }) : null;
      if (!flow || flow.exp < Date.now()) return back(res, 'expired');
      const oidc = await openid();
      const conf = await configuration();
      const current = new URL(config.redirectUri);
      current.search = new URL(req.originalUrl, 'http://placeholder').search;
      const tokens = await oidc.authorizationCodeGrant(conf, current, {
        pkceCodeVerifier: flow.verifier,
        expectedState: flow.state,
        expectedNonce: flow.nonce,
        idTokenExpected: true,
      });
      const claims = tokens.claims();
      if (!claims || typeof claims.sub !== 'string' || !tokens.refresh_token) return back(res, 'failed');

      const account = await accountFor({
        sub: claims.sub,
        email: typeof claims.email === 'string' ? claims.email : null,
        emailVerified: claims.email_verified === true,
        name: typeof claims.name === 'string' ? claims.name : typeof claims.preferred_username === 'string' ? claims.preferred_username : null,
        role: roleFrom(config, claims),
        defaultStatus: config.defaultStatus,
      });
      if (account.status === 'rejected') return back(res, 'disabled');

      await endSession(req);
      const session = await createSession(account.id, { lifetimeS: OIDC_SESSION_S, refresh: { secret, token: tokens.refresh_token } });
      res.setHeader('Set-Cookie', [...cookies, cookie(SESSION_COOKIE, session, OIDC_SESSION_S)]);
      res.redirect(302, '/');
    } catch (error) {
      onError(error, 'oidc sign-in callback failed');
      back(res, 'failed');
    }
  });

  // OpenID Connect Back-Channel Logout 1.0: the provider ends this person's sessions server to server.
  router.post(BACKCHANNEL_PATH, express.urlencoded({ extended: false, limit: '8kb' }), async (req, res) => {
    const token = typeof req.body?.logout_token === 'string' ? req.body.logout_token : null;
    let sub: string | null = null;
    try {
      const payload = token ? await verify(token, { typ: 'logout+jwt', maxAgeS: LOGOUT_MAX_AGE_S }) : null;
      const events = payload?.events as Record<string, unknown> | undefined;
      if (payload && events && typeof events === 'object' && BACKCHANNEL_EVENT in events && !('nonce' in payload)
        && typeof payload.sub === 'string' && payload.sub) sub = payload.sub;
    } catch (error) {
      onError(error, 'oidc back-channel logout: keys unreadable');
      return res.status(503).json({ message: 'Provider keys unavailable' });
    }
    if (!sub) return res.status(400).json({ message: 'Invalid logout token' });
    await db.run("UPDATE users SET sessions_valid_after = ? WHERE oidc_sub = ? AND auth = 'oidc'", [Math.floor(Date.now() / 1000), sub]);
    await db.run("DELETE FROM sessions WHERE user_id IN (SELECT id FROM users WHERE oidc_sub = ? AND auth = 'oidc')", [sub]);
    res.status(200).json({ ok: true });
  });

  return { router, recheck, verify };
}
