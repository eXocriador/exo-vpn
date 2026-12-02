# Security

## Reporting a vulnerability

Please report vulnerabilities privately through GitHub's **Report a vulnerability** button on the repository's
Security tab, not in a public issue. Include the version (the `version` field of `/health/live`), what an attacker
needs, and how to reproduce. Expect an acknowledgement within a week.

## What it protects and from whom

| Actor | Can | Cannot |
|---|---|---|
| Anyone on the internet | reach the panel's sign-in screen, `/health/*`, the VPN ports | sign in without credentials; guess the admin password faster than 5 tries per 15 min per address; tell a REALITY port from the site it borrows without the REALITY key |
| A signed-in plain user | create devices up to the quota, download its own configs, disable or delete its own devices | see or touch another account's devices; turn on a device an admin turned off; see the host's load or other accounts' counts; change settings; use the lag simulator; approve accounts |
| A VPN client (any device) | reach the internet through the server | send SMTP on port 25, use BitTorrent ports or plaintext handshakes, reach private, loopback, CGNAT, link-local, multicast or reserved addresses (the container networks), reach the host's own public address beyond `HOST_OPEN_PORTS`, connect to anything in the container on the tunnel side |
| An admin | everything in the panel, including every device's config | read the server's private keys through the API (the settings endpoint returns an allow-list) |
| The OIDC provider (when configured) | decide who signs in, and with which role when a role claim is configured | sign in as the local admin |
| Extensions (`EXTENSIONS_DIR`) | everything the panel process can do | — they are trusted code; mount only what you wrote or reviewed |

## Guarantees and where they are enforced

- **Sessions.** Random 256-bit tokens, stored hashed, behind an `HttpOnly`, `Secure`, `SameSite=Lax`, `__Host-` cookie.
  Every request re-reads the account, so a ban, a deletion or a role change applies at once. Local sessions last 7
  days; OIDC sessions are re-checked with a refresh grant every 10 minutes and refused 12 hours after the last good
  check; a provider's back-channel logout ends them. (`src/backend/auth/session.ts`)
- **CSRF.** State-changing requests must carry the panel's own `Origin`. (`src/backend/app.ts`)
- **Local admin.** scrypt (N=2^15, r=8, p=1), constant-time comparison, the same work for an unknown username, a per-IP
  limit of 5 failures per 15 minutes; a generated password has ~140 bits. (`src/backend/auth/local.ts`,
  `ratelimit.ts`)
- **Key material.** Private and preshared keys and VLESS UUIDs are returned only inside the owner's own config or QR
  code (or to an admin); never logged; `wg0.conf` and `config.json` are written 0600, and the process runs under
  `umask 077`. Refresh tokens at rest are sealed with AES-256-GCM bound to their session.
- **No shell injection.** Settings that end up in `wg0.conf` (whose `PostUp` lines run in a shell) are matched against
  strict patterns; every external command runs through `execFile` with an argument array; device names never enter
  `wg0.conf` or Xray's config. (`src/backend/routes/settings.ts`, `wireguard.ts`, `xray-api.ts`)
- **Egress.** WireGuard: an iptables chain first in `FORWARD`, and an `INPUT` reject for TCP and UDP from the tunnel.
  Xray: routing rules to a blackhole, plus `finalRules` on the outbound that re-check the address actually dialled,
  so a domain that re-resolves to a private address (DNS rebinding) is still refused. (`src/backend/egress.ts`,
  `xray.ts`)
- **Xray's API** listens on loopback only; the configuration refuses anything else.
- **Container.** Root inside the container with `cap_drop: ALL` plus `CAP_NET_ADMIN`, `no-new-privileges`, no
  `/dev/net/tun`. Root is needed because `wg-quick` refuses any other user and iptables, tc and the WireGuard link
  all need `CAP_NET_ADMIN` in the calling process.
- **Headers.** A strict Content-Security-Policy (`script-src 'self'`, `frame-ancestors 'none'`), `X-Frame-Options`,
  `nosniff`, a referrer policy and HSTS when a domain is set.
- **Errors.** A 5xx answer never carries the error text; Sentry events are scrubbed of bodies, cookies and auth
  headers.

## Known limits

- **Encrypted BitTorrent** on random ports cannot be told apart from other traffic by a port or string filter.
- **IPv6** inside the tunnel is not offered: peers get IPv4 addresses only, so the egress filter covers IPv4 on the
  WireGuard side. Xray's rules cover both families.
- **Rate limiting** lives in memory: a restart resets it, and an attacker with many addresses gets 5 tries per address
  per 15 minutes. A long random password is the real defence; the generated one is.
- **`TRUST_PROXY`** must match your setup. With it set higher than the number of proxies in front, a client can forge
  `X-Forwarded-For` and spread its attempts over invented addresses.
- **The REALITY decoy.** Without self-steal, probes of the REALITY port see the borrowed site's certificate, which a
  determined censor can correlate with your server's address. Self-steal (a host of yours) avoids that. The built-in
  page is the same on every install of this project, so it can mark the host: set `DECOY_PAGE_FILE` to a page of your own.
- **Device owners' names are visible to admins only**: an admin's device list shows owner names; plain users see only
  their own devices.
- **The audit log** is a table without a UI; failed sign-ins are log lines only, so an attacker cannot grow the table.
- **Root in the container.** A full compromise of the panel process gives `CAP_NET_ADMIN` in the container's network
  namespace (not the host's) and the data volumes.
- **Extensions** run with the panel's privileges and before its session checks.
