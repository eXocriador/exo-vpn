# syntax=docker/dockerfile:1

# Every base is pinned by digest; Dependabot proposes the bumps.

# Production dependencies only; the runtime copies them from here.
# --ignore-scripts: no dependency needs its install script (esbuild's postinstall only re-checks the binary its
# platform package already ships; fsevents is macOS-only), so none runs.
FROM node:26-trixie-slim@sha256:a74d637856659a6f5bb7e8e815a0c9c0be1901711ae0d0279c1e8a53e8d0c27e AS deps
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts --no-audit --no-fund

# The tests run the real server in mock mode (no wg or xray on PATH), so this stage needs nothing but node.
FROM node:26-trixie-slim@sha256:a74d637856659a6f5bb7e8e815a0c9c0be1901711ae0d0279c1e8a53e8d0c27e AS builder
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --ignore-scripts --no-audit --no-fund
COPY . .
RUN npm run lint && npm run typecheck && npm test && npm run build

# Xray is a static Go binary: lifting it out of the upstream image is enough. Pinned, because a REALITY node is no
# place to discover a protocol change by accident.
FROM teddysun/xray:26.12.22@sha256:f34084936b83dd51476dde7f011edf0e769f331ec9faf1c065bfa8ea23860d1b AS xray

FROM node:26-trixie-slim@sha256:a74d637856659a6f5bb7e8e815a0c9c0be1901711ae0d0279c1e8a53e8d0c27e AS runtime
# OS fixes newer than the base digest, then the data-plane tools.
RUN apt-get update \
 && apt-get upgrade -y --no-install-recommends \
 && apt-get install -y --no-install-recommends wireguard-tools iptables iproute2 procps \
 && rm -rf /var/lib/apt/lists/*

COPY --from=xray /usr/bin/xray /usr/bin/xray
COPY --from=xray /usr/share/xray /usr/share/xray

# The process is `node` alone: npm, npx, corepack and yarn only add scanner findings.
RUN rm -rf /usr/local/lib/node_modules /opt/yarn-* \
 && rm -f /usr/local/bin/npm /usr/local/bin/npx /usr/local/bin/corepack /usr/local/bin/yarn /usr/local/bin/yarnpkg

WORKDIR /app
ARG APP_VERSION=dev
ENV NODE_ENV=production \
    PORT=3000 \
    APP_VERSION=${APP_VERSION} \
    DB_DIR=/var/lib/exo-vpn \
    WG_CONF_DIR=/etc/wireguard \
    XRAY_CONF_DIR=/etc/xray

COPY package.json package-lock.json LICENSE ./
COPY --from=deps /app/node_modules ./node_modules
COPY --from=builder /app/dist ./dist
RUN mkdir -p /var/lib/exo-vpn /etc/wireguard /etc/xray && chmod 700 /var/lib/exo-vpn /etc/wireguard /etc/xray

# Root inside the container, with only CAP_NET_ADMIN granted by compose: wg-quick refuses to run as any other user,
# and iptables, tc and the WireGuard link all need CAP_NET_ADMIN in the process that calls them. See SECURITY.md.
EXPOSE 3000 51820/udp 8443/tcp

# /health/live, not /health/ready: a dead wg0 or Xray must not restart the process that serves the panel used to
# fix them. The slim image has neither curl nor wget, but has node.
HEALTHCHECK --interval=30s --timeout=5s --start-period=30s --start-interval=2s --retries=5 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:'+(process.env.PORT||3000)+'/health/live').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"]

CMD ["node", "dist/backend/index.js"]
