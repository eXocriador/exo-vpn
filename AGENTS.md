# exo-vpn — guide for agents and contributors

Map checked 2026-12-02.

A single-node VPN with a web panel: WireGuard and Xray VLESS + REALITY run in one container next to an Express 5 +
React 19 panel that manages both. SQLite is the source of truth; `wg0.conf` and Xray's `config.json` are generated
from it and never edited by hand. Read `README.md` for what it does and `SECURITY.md` for the threat model; this file
is how to work in the code.

## Code map

| path | what |
|---|---|
| `src/backend/index.ts` | boot only: config, migrations, both data planes, the HTTP server |
| `src/backend/config.ts` | every environment setting, parsed and validated once; a bad one stops the start |
| `src/backend/app.ts` | middleware order: security headers → JSON body → decoy host → extensions → Origin check → routes → health → static → 404 |
| `src/backend/auth/` | `session.ts` (server-side sessions, sealed refresh tokens), `local.ts` (scrypt, the one local admin), `ratelimit.ts`, `oidc.ts` (generic OIDC, re-check, back-channel logout), `middleware.ts` (`authenticate`, `requireApproved`, `requireAdmin`) |
| `src/backend/routes/` | `auth.ts`, `users.ts` (admin), `peers.ts` (devices, config, QR, lag), `settings.ts` (settings, status), `errors.ts` |
| `src/backend/services/` | `peers.ts` (the one way a device is created, synced, deleted), `users.ts` (status, erase, export) |
| `src/backend/wireguard.ts` | keys, address allocation, `wg0.conf`, `wg syncconf`, live counters |
| `src/backend/xray.ts`, `xray-api.ts` | REALITY settings and `config.json`; the live client diff and stats over Xray's API |
| `src/backend/egress.ts` | what clients may not reach (private ranges, the host's own address beyond `HOST_OPEN_PORTS`), as iptables lines, Xray routing rules and freedom's dial-time rules |
| `src/backend/lag.ts` | operator test tool: impairs one WireGuard device's upstream with `tc netem` |
| `src/backend/traffic.ts` | banks daily traffic per device from both planes |
| `src/backend/extensions.ts` | `EXTENSIONS_DIR` loader and the `ExtensionApi` handed to extensions |
| `src/backend/audit.ts` | `audit_log` rows and JSON log lines for admin and sign-in actions |
| `src/backend/reset-admin-password.ts` | CLI: new local admin password, ends its sessions |
| `src/frontend/` | the panel: `App.tsx`, `components/`, `i18n.tsx` (English and Ukrainian), `styles/` (tokens in `tokens.css`) |
| `tests/` | integration tests on the node test runner; `helpers.ts` boots the real built server on a throwaway database, `nodes.ts` boots nodes with any environment; `issuer.ts` and `nodes.ts` hold fake OIDC providers |

## Where new work starts

| new | start from |
|---|---|
| an API route | a route in `src/backend/routes/peers.ts`, its test like `tests/peers.test.ts` |
| a setting stored in the panel | a `SETTING_RULES` entry in `src/backend/routes/settings.ts`, tested in `tests/settings.test.ts` |
| an environment setting | `src/backend/config.ts`, a line in `.env.example` and the README table |
| a panel tab or dialog | `src/frontend/components/SettingsTab.tsx`, strings in `src/frontend/i18n.tsx` (both languages) |
| a network rule | `src/backend/egress.ts` with `tests/egress.test.ts` |
| a schema change | `SCHEMA`/`migrate()` in `src/backend/db.ts`: idempotent, forward-only |
| a colour | a token in `src/frontend/styles/tokens.css`, in both `:root` and `[data-theme="light"]`; `tests/theme.test.ts` checks contrast and parity |

## Commands

- `npm ci`, `npm run dev` (backend on :3000 with watch, Vite on :5173 proxying `/api`)
- `npm run lint` (oxlint, `.oxlintrc.json`), `npm run typecheck` (backend, frontend, tests; all `strict`)
- `npm test` — builds the backend, then `tsx --test tests/*.test.ts`. Without `wg` and `xray` on PATH both managers run
  in mock mode, so the whole API works on a laptop.
- `npm run build` — frontend into `dist/public`, backend into `dist/backend`
- `docker compose up -d --build` — the full node (needs a Linux host with the WireGuard kernel module)

## Conventions

- English everywhere except the Ukrainian dictionary in `i18n.tsx`.
- Comments only where the reason is not obvious from the code: a trap, a constraint from outside.
- A route answers 500 through `failed()` (`routes/errors.ts`): the error text goes to the log and Sentry, never to
  the client.
- Server messages are plain English sentences; the panel translates them through the `srv.*` keys of `i18n.tsx`.
- Tests boot the real server and talk HTTP. Mocks only at the edge (the OIDC provider). Name a test by what a person
  observes.

## Security invariants (do not break)

- Private keys (WireGuard server and peers, REALITY) leave the server only inside the owner's own client config. The
  settings endpoint returns an allow-list (`PUBLIC_SETTING_KEYS`); per-device routes go through `requirePeerAccess`.
- Nothing from a request reaches a shell. Settings that end up in `wg0.conf` (its `PostUp` lines run in a shell) are
  matched by `SETTING_RULES`; every external command runs through `execFile` with an argument array; device names
  never enter `wg0.conf` or Xray's config.
- Every `/api` route is behind `authenticate` unless it is on the short public list that `tests/authz.test.ts`
  checks. State-changing requests need the panel's own `Origin` (CSRF); cookies are `__Host-`, `HttpOnly`, `Secure`,
  `SameSite=Lax`.
- Xray's API listens on loopback only (`config.ts` refuses anything else). Both planes apply the same egress policy;
  Xray also blocks private ranges at dial time (`finalRules`).
- The local admin is one row (`auth = 'local'`, a partial unique index), always an approved admin, never linked to
  an OIDC identity. Its password changes only through `setAdminPassword()`, which ends its sessions.
- A device's address is allocated inside its `INSERT`, never "read, then write".
- `/health/live` never checks the data planes: a restart would not fix them and would take away the panel.

## What not to break

- Existing peers across upgrades: never regenerate server keys, and keep the seal derivation in `auth/session.ts`
  (stored refresh tokens depend on it).
- `migrate()` runs on databases created by older versions; test a change against one.
- An unknown path is a 404, not the page shell; `/health/*` and `/robots.txt` sit above the static files.
- The REALITY port in the panel and the port published by compose must move together.
