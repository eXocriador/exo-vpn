# exo-vpn

[![ci](https://github.com/eXocriador/exo-vpn/actions/workflows/ci.yml/badge.svg)](https://github.com/eXocriador/exo-vpn/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

A self-hosted VPN node with a web panel. One container runs two data planes — **WireGuard** for the usual case and
**Xray VLESS + REALITY** for networks where WireGuard is blocked — and the panel that hands out devices on both.
Every account can hold devices of both kinds side by side; each device has its own key and is revoked on its own.

![The panel: devices of both protocols](docs/screenshot.png)

## Why another panel

| | exo-vpn | [wg-easy](https://github.com/wg-easy/wg-easy) | [3x-ui](https://github.com/MHSanaei/3x-ui) | [Marzban](https://github.com/Gozargah/Marzban) | [Hiddify Manager](https://github.com/hiddify/Hiddify-Manager) |
|---|---|---|---|---|---|
| WireGuard | yes | yes | as an Xray inbound | via Xray | yes |
| VLESS + REALITY | yes | no | yes, and many more protocols | yes, and many more | yes, and many more |
| Accounts that create their own devices | yes, with a quota | admin only | admin only | admin only | admin only |
| Sign-in | local admin, optional OIDC SSO | password | password | password | password |
| Scope | one node, two protocols | one node, one protocol | one node, every Xray protocol | many nodes, subscriptions | many nodes, everything |

Pick exo-vpn if you want exactly WireGuard plus a REALITY fallback for yourself and a few people, with each person
managing their own devices under a quota, an egress policy that keeps the server's IP clean (no SMTP spam, no
torrents, no reaching your private networks), and a small codebase you can read in an evening. Pick 3x-ui, Marzban
or Hiddify if you sell access, run many nodes or need every protocol Xray has.

## Quick start (fresh VPS)

You need a Linux host (kernel 5.6+, which has WireGuard built in) with Docker and Compose, a domain name whose A
record points at the host, and ports 80/tcp, 443/tcp, 51820/udp and 8443/tcp open.

```bash
git clone https://github.com/eXocriador/exo-vpn.git && cd exo-vpn
cp .env.example .env        # set DOMAIN=vpn.your-domain.example
docker compose up -d --build
docker compose logs vpn | grep -A3 'password is shown'
```

Open `https://<DOMAIN>`, sign in as `admin` with the printed password, and add a device: scan the WireGuard QR code
with the WireGuard app, or import the `vless://` link into Hiddify, v2rayNG, Streisand or Happ. The first start asks
`api.ipify.org` once for the server's public address; set `WG_HOST` to skip that.

Lost the password? `docker compose exec vpn node dist/backend/reset-admin-password.js` prints a new one (or set
`ADMIN_PASSWORD` in `.env` and restart). Keep the `caddy_data` volume: recreating it makes Caddy ask Let's Encrypt for
a new certificate, and repeated fresh starts hit its rate limits.

## How it fits together

```
Caddy :443 ──TLS──> :3000  panel (Express + React)  ─┬─> wg0.conf     ─> wg-quick / wg syncconf
                                                    └─> config.json  ─> Xray (gRPC API on 127.0.0.1)
:51820/udp ──> WireGuard          :8443/tcp ──> VLESS + REALITY
```

- **WireGuard** gets a rewritten `wg0.conf` followed by `wg syncconf`, which applies peers without disturbing
  established tunnels.
- **Xray** gets clients added and removed over its gRPC API, so a device edit leaves every other session connected.
  Changing the REALITY block itself (port, target, SNI, short id) restarts Xray.
- **SQLite** holds accounts, devices, keys, settings, sessions and daily traffic. Both config files are rebuilt from
  it; neither is meant to be edited by hand.

### REALITY target and self-steal

By default REALITY borrows the TLS handshake of a large public site (`www.microsoft.com:443`): probes of port 8443
see that site. A cleaner setup is **self-steal**: a second host name of yours, with a real certificate, answers the
probes instead. Point `edge.your-domain.example` at the server, add it to the `Caddyfile` next to the panel's block:

```
edge.your-domain.example {
	reverse_proxy vpn:3000
}
```

and set `REALITY_SELF_HOST=edge.your-domain.example` and `REALITY_SELF_DEST=caddy:443` before the first start. That
host gets a neutral page, never the panel; the built-in one is the same on every install, so give it your own HTML
in `DECOY_PAGE_FILE`, mounted read-only into the `vpn` service, for example
`- ./decoy.html:/etc/exo-vpn/decoy.html:ro` under its `volumes:` and `DECOY_PAGE_FILE=/etc/exo-vpn/decoy.html` in
`.env`. A file that cannot be read stops the start. On an existing node, edit the target and SNI in the panel's
settings instead.

## Configuration

All settings are environment variables (`.env`); a bad value stops the start with a message naming it.

| Variable | Default | Meaning |
|---|---|---|
| `DOMAIN` | — | Host name of the panel; the panel's origin is `https://<DOMAIN>` |
| `ADMIN_USERNAME` | `admin` | The local admin |
| `ADMIN_PASSWORD` | generated | At least 12 characters. Unset: generated once and printed in the log. Changing it and restarting rotates it and ends the admin's sessions |
| `LOCAL_LOGIN` | `true` | `false` turns local sign-in off; then OIDC must be configured |
| `OIDC_ISSUER`, `OIDC_CLIENT_ID`, `OIDC_CLIENT_SECRET` | — | Optional single sign-on with any OpenID Connect provider (Keycloak, Authentik, Zitadel, Authelia…); all three or none |
| `SESSION_SECRET` | — | Required with OIDC, 32+ characters: seals refresh tokens and the sign-in flow cookie |
| `OIDC_REDIRECT_URI` | `https://<DOMAIN>/api/auth/oidc/callback` | Must match the client's registered redirect URI; the callback is served at its path |
| `OIDC_DEFAULT_STATUS` | `pending` | New OIDC accounts wait for an admin's approval, or `approved` |
| `OIDC_ROLE_CLAIM`, `OIDC_ADMIN_VALUES` | unset, `admin` | A claim (string or array) whose value makes an account admin; unset = every OIDC account is a plain user |
| `OIDC_ID_TOKEN_ALG` | `RS256` | The provider's ID token signing algorithm |
| `OIDC_SCOPES` | `openid email profile offline_access` | The provider must issue a refresh token: sessions are re-checked with it every 10 minutes |
| `TRUST_PROXY` | `0` | Proxy hops whose `X-Forwarded-For` is trusted (compose sets `1` for Caddy) |
| `WG_HOST` | public IPv4 | Address clients dial, seeded into the settings on first start |
| `REALITY_SELF_HOST`, `REALITY_SELF_PORT`, `REALITY_SELF_DEST` | —, `8443`, `<host>:443` | Self-steal, see above |
| `DECOY_PAGE_FILE` | built-in page | HTML for visitors of `REALITY_SELF_HOST`: a path inside the container, so mount the file (below) |
| `HOST_ADDRESSES` | the endpoint clients dial | This host's public IPv4 addresses, comma-separated; clients may not reach them through the tunnel |
| `HOST_OPEN_PORTS` | `tcp:80,tcp:443,udp:443` | Ports on those addresses clients may still reach, e.g. `tcp:22,udp:49160-49359` (up to 15 per protocol, a range counts as two) |
| `EXTENSIONS_DIR` | — | Trusted `*.mjs` extensions, see below |
| `SENTRY_DSN` | — | Error reports, scrubbed of bodies, cookies and auth headers |
| `PORT`, `DB_DIR`, `WG_CONF_DIR`, `WG_INTERFACE`, `XRAY_CONF_DIR`, `XRAY_API_ADDR` | `3000`, `/var/lib/exo-vpn`, `/etc/wireguard`, `wg0`, `/etc/xray`, `127.0.0.1:10085` | Paths and ports inside the container; `XRAY_API_ADDR` must be loopback |

The WireGuard subnet, DNS, endpoint, ports, REALITY target and the per-account device quota are edited in the
panel's settings tab. The REALITY port there and the port published by compose must change together.

With OIDC, register a confidential client with the redirect URI above and, if your provider supports it, the
back-channel logout URI `https://<DOMAIN>/api/auth/oidc/backchannel-logout`. An existing account is linked to an
OIDC identity only by an email the provider marks verified; the local admin is never linked.

## Security model

The short version (details and known limits in [SECURITY.md](SECURITY.md)):

- **Accounts.** One local admin (scrypt, a per-IP limit of 5 failed attempts per 15 minutes) and, optionally, OIDC
  accounts. Sessions are server-side rows behind an `HttpOnly`, `Secure`, `SameSite=Lax`, `__Host-` cookie; every
  state-changing request must carry the panel's own `Origin`. Every request re-reads the account, so a ban applies
  at once; OIDC sessions are re-checked with the provider every 10 minutes.
- **Who sees what.** Plain users see and manage only their own devices, within a quota. Admins approve accounts,
  edit settings and see every device. A device's private key and VLESS UUID go only to its owner (or an admin).
- **Egress.** Both planes refuse SMTP on port 25, BitTorrent (ports and plaintext handshakes), private, loopback,
  CGNAT, link-local, multicast and reserved ranges — the container networks behind the host — and the host's own
  public address except the ports it serves to the internet anyway (`HOST_OPEN_PORTS`). Nothing in the container
  answers on the tunnel side.
- **Container.** Root inside the container with one capability, `CAP_NET_ADMIN` (wg-quick, iptables and tc need
  it), `no-new-privileges`, no `/dev/net/tun`. Xray's API listens on loopback only.
- **Audit.** Admin actions and local sign-ins land in the `audit_log` table and as JSON lines in the log.

## Operator tools

**Lag simulator.** On a WireGuard device an admin can switch on a simulated bad connection (`light`, `heavy`,
`broken`): bursty loss and jitter on the device's upstream UDP (not DNS or QUIC), so a call through the VPN sounds
choppy while pages still load. It exists to test how apps behave on a poor link. Admin-only, every change audited,
held in memory: a restart clears it.

**Extensions.** `EXTENSIONS_DIR` names a directory of `*.mjs` files loaded at start, each exporting
`register({ app, api })`. `app` is an Express router mounted before the panel's session and `Origin` checks, so an
extension authenticates its own routes; `api` (typed as `ExtensionApi` in `src/backend/extensions.ts`) reads
accounts and devices and creates devices through the same rules as the panel. Extensions run with the panel's
privileges: only mount code you trust. A missing directory is a warning; a file that fails to load stops the start.

```js
// extensions/hello.mjs
export function register({ app, api }) {
  app.get('/ext/hello', async (_req, res) => res.json({ quota: await api.settings.maxPeersPerUser() }));
}
```

## Health

| Path | Answers |
|---|---|
| `/health/live` | The process is up. No dependencies; the container healthcheck uses it. |
| `/health/ready` | `db`, `wg`, `xray`: the SQLite file, the WireGuard link, Xray's API. `503` if any fails. |

## Development

```bash
npm ci
npm run dev        # backend on :3000, Vite on :5173
npm run lint && npm run typecheck && npm test
```

Without `wg` and `xray` on PATH both managers run in a mock mode that generates plausible keys and skips system
calls, so the panel and the whole API work on a laptop. The tests boot the real server on a throwaway database and
drive it over HTTP. See [CONTRIBUTING.md](CONTRIBUTING.md) and [AGENTS.md](AGENTS.md).

## License

[MIT](LICENSE) © eXocriador. Xray-core (in the image) is MPL-2.0; WireGuard tools are GPL-2.0.
