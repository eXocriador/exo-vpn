import crypto from 'node:crypto';
import http from 'node:http';

/** A stand-in OIDC provider: discovery, JWKS, token (code and refresh grants), EdDSA keys and a `level` claim. */
export interface FakeIssuer {
  url: string;
  sub: string;
  email: string;
  /** The `level` claim of the next token (mapped to a role by OIDC_ROLE_CLAIM). */
  level: 'owner' | 'admin' | 'member';
  /** Answer the next refresh grants with `invalid_grant` (access revoked). */
  refuse: boolean;
  /** The nonce of the authorize request the test is completing. */
  nonce: string | null;
  refreshCalls: number;
  /** A spent refresh token presented again. */
  reuses: number;
  sign(payload: Record<string, unknown>, typ?: string): string;
  stop(): Promise<void>;
}

export async function startIssuer(clientId = 'exo-vpn'): Promise<FakeIssuer> {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
  const jwk = { ...publicKey.export({ format: 'jwk' }), kid: 'k1', alg: 'EdDSA', use: 'sig' };
  let current: string | null = null;

  const sign = (payload: Record<string, unknown>, typ = 'JWT') => {
    const part = (v: unknown) => Buffer.from(JSON.stringify(v)).toString('base64url');
    const data = `${part({ alg: 'EdDSA', kid: 'k1', typ })}.${part(payload)}`;
    return `${data}.${crypto.sign(null, Buffer.from(data), privateKey).toString('base64url')}`;
  };

  const issuer: FakeIssuer = {
    url: '',
    sub: crypto.randomUUID(),
    email: 'person@example.com',
    level: 'owner',
    refuse: false,
    nonce: null,
    refreshCalls: 0,
    reuses: 0,
    sign,
    stop: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };

  const tokens = (nonce: string | null) => {
    const now = Math.floor(Date.now() / 1000);
    current = crypto.randomBytes(16).toString('hex');
    return {
      token_type: 'Bearer',
      access_token: 'access',
      expires_in: 300,
      scope: 'openid email profile offline_access',
      refresh_token: current,
      id_token: sign({
        iss: issuer.url,
        aud: clientId,
        sub: issuer.sub,
        email: issuer.email,
        email_verified: true,
        name: 'Person',
        level: issuer.level,
        iat: now,
        exp: now + 300,
        ...(nonce ? { nonce } : {}),
      }),
    };
  };

  const server = http.createServer((req, res) => {
    const send = (status: number, body: unknown) => {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(body));
    };
    let raw = '';
    req.on('data', (d) => (raw += d));
    req.on('end', () => {
      const path = new URL(req.url ?? '/', issuer.url).pathname;
      if (path === '/.well-known/openid-configuration') {
        return send(200, {
          issuer: issuer.url,
          authorization_endpoint: `${issuer.url}/oidc/authorize`,
          token_endpoint: `${issuer.url}/oidc/token`,
          jwks_uri: `${issuer.url}/oidc/jwks`,
          response_types_supported: ['code'],
          subject_types_supported: ['public'],
          id_token_signing_alg_values_supported: ['EdDSA'],
          code_challenge_methods_supported: ['S256'],
          token_endpoint_auth_methods_supported: ['client_secret_post'],
        });
      }
      if (path === '/oidc/jwks') return send(200, { keys: [jwk] });
      if (path === '/oidc/token' && req.method === 'POST') {
        const form = new URLSearchParams(raw);
        if (form.get('client_id') !== clientId || !form.get('client_secret')) return send(401, { error: 'invalid_client' });
        if (form.get('grant_type') === 'authorization_code') return send(200, tokens(issuer.nonce));
        if (form.get('grant_type') === 'refresh_token') {
          issuer.refreshCalls += 1;
          if (form.get('refresh_token') !== current) {
            issuer.reuses += 1;
            return send(400, { error: 'invalid_grant' });
          }
          if (issuer.refuse) return send(400, { error: 'invalid_grant' });
          return send(200, tokens(null));
        }
        return send(400, { error: 'unsupported_grant_type' });
      }
      send(404, { error: 'not_found' });
    });
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('issuer did not bind');
  issuer.url = `http://127.0.0.1:${address.port}`;
  return issuer;
}
