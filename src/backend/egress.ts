import dns from 'node:dns/promises';
import net from 'node:net';

/**
 * What VPN clients may not reach from this server's IP, shared by both data planes so WireGuard and
 * Xray refuse the same things (spam and torrents get a hosting account closed; the private ranges are the
 * host and its container networks).
 *
 * - SMTP on TCP 25: direct-to-MX mail from a VPS address is spam to every provider. 465 and 587
 *   (authenticated submission) stay open.
 * - Private, loopback, CGNAT, link-local, multicast and reserved ranges: the Docker networks and the host behind them.
 * - The host's own public address, except the ports it serves to the internet anyway (`HOST_OPEN_PORTS`): what a
 *   firewall in front of the host hides must not open up to everyone holding a VPN config.
 * - BitTorrent: the usual ports, plus the plaintext handshake and DHT markers. Encrypted BitTorrent
 *   on random ports cannot be told apart by a port or string filter.
 */

export const BLOCKED_TCP_PORTS = ['25'];

export const BITTORRENT_PORTS = ['6881:6889', '6969'];

export const PRIVATE_V4 = [
  '0.0.0.0/8',
  '10.0.0.0/8',
  '100.64.0.0/10',
  '127.0.0.0/8',
  '169.254.0.0/16',
  '172.16.0.0/12',
  '192.168.0.0/16',
  '224.0.0.0/4',
  '240.0.0.0/4'
];

export const PRIVATE_V6 = ['::1/128', 'fc00::/7', 'fe80::/10'];

// Payload markers, each at the start of the packet's data: the BitTorrent handshake (TCP and uTP)
// and a DHT query. `--to` keeps the search to the first bytes of each packet.
const BITTORRENT_STRINGS = ['BitTorrent protocol', 'd1:ad2:id20:'];

export const EGRESS_CHAIN = 'EXO-EGRESS';

/** The host's public IPv4 addresses and the ports on them that clients may still reach (`low-high` for a range). */
export interface HostPolicy {
  addresses: string[];
  tcp: string[];
  udp: string[];
}

let hostConfig: { addresses: string[] | null; tcp: string[]; udp: string[] } = { addresses: null, tcp: ['80', '443'], udp: ['443'] };

export function configureHost(config: typeof hostConfig): void {
  hostConfig = config;
}

/** `HOST_ADDRESSES` when set, else the endpoint clients dial (resolved when it is a name). */
export async function hostPolicy(endpoint: string | undefined): Promise<HostPolicy> {
  let addresses = hostConfig.addresses;
  if (!addresses) {
    const host = (endpoint ?? '').trim().replace(/^\[|\]$/g, '');
    if (net.isIPv4(host)) addresses = [host];
    else if (host && !net.isIP(host)) {
      try {
        addresses = (await dns.lookup(host, { all: true, family: 4 })).map((a) => a.address);
      } catch (error) {
        console.warn(`Egress: could not resolve ${host}, the host's own address is not filtered:`, error instanceof Error ? error.message : error);
        addresses = [];
      }
    } else addresses = [];
  }
  return { addresses: [...new Set(addresses)].filter((a) => net.isIPv4(a)), tcp: hostConfig.tcp, udp: hostConfig.udp };
}

function hostLines(c: string, host: HostPolicy): string[] {
  if (host.addresses.length === 0) return [];
  const d = host.addresses.join(',');
  const ports = (list: string[]) => list.map((p) => p.replace('-', ':')).join(',');
  const lines: string[] = [];
  if (host.tcp.length) lines.push(`iptables -A ${c} -d ${d} -p tcp -m multiport --dports ${ports(host.tcp)} -j RETURN`);
  if (host.udp.length) lines.push(`iptables -A ${c} -d ${d} -p udp -m multiport --dports ${ports(host.udp)} -j RETURN`);
  lines.push(`iptables -A ${c} -d ${d} -j REJECT --reject-with icmp-net-prohibited`);
  return lines;
}

/**
 * PostUp lines for wg0.conf. Idempotent: a second `up` without a `down` flushes and refills the
 * chain instead of stacking duplicates. REJECT for TCP so a client fails fast instead of hanging.
 * IPv6 is not filtered because wg0 carries none (the peers' AllowedIPs are IPv4 /32 only).
 */
export function egressPostUp(iface: string, host: HostPolicy): string[] {
  const c = EGRESS_CHAIN;
  const lines = [
    `iptables -N ${c} 2>/dev/null || iptables -F ${c}`,
    ...hostLines(c, host),
    `iptables -A ${c} -d ${PRIVATE_V4.join(',')} -j REJECT --reject-with icmp-net-prohibited`
  ];
  for (const port of BLOCKED_TCP_PORTS) {
    lines.push(`iptables -A ${c} -p tcp --dport ${port} -j REJECT --reject-with tcp-reset`);
  }
  for (const port of BITTORRENT_PORTS) {
    lines.push(`iptables -A ${c} -p tcp --dport ${port} -j DROP`);
    lines.push(`iptables -A ${c} -p udp --dport ${port} -j DROP`);
  }
  for (const marker of BITTORRENT_STRINGS) {
    lines.push(`iptables -A ${c} -m string --algo bm --to 120 --string '${marker}' -j DROP`);
  }
  lines.push(`iptables -D FORWARD -i ${iface} -j ${c} 2>/dev/null || true`);
  lines.push(`iptables -I FORWARD 1 -i ${iface} -j ${c}`);
  // Nothing in this container (the panel, Xray's API, its inbounds) answers on the tunnel side; ICMP still does.
  for (const line of inputRules(iface)) {
    lines.push(`iptables -D ${line} 2>/dev/null || true`);
    lines.push(`iptables -I ${line}`);
  }
  return lines;
}

function inputRules(iface: string): string[] {
  return [
    `INPUT -i ${iface} -p udp -j REJECT --reject-with icmp-port-unreachable`,
    `INPUT -i ${iface} -p tcp -j REJECT --reject-with tcp-reset`,
  ];
}

export function egressPostDown(iface: string): string[] {
  const c = EGRESS_CHAIN;
  return [
    ...inputRules(iface).map((line) => `iptables -D ${line} 2>/dev/null || true`),
    `iptables -D FORWARD -i ${iface} -j ${c} 2>/dev/null || true`,
    `iptables -F ${c} 2>/dev/null || true`,
    `iptables -X ${c} 2>/dev/null || true`
  ];
}

/** The same policy as Xray routing rules, ahead of the default `direct` outbound. */
export function xrayEgressRules(host: HostPolicy) {
  const btPorts = BITTORRENT_PORTS.map((p) => p.replace(':', '-')).join(',');
  const hostRules = host.addresses.length === 0 ? [] : [
    ...(['tcp', 'udp'] as const).filter((n) => host[n].length).map((network) => ({
      type: 'field', ip: host.addresses, network, port: host[network].join(','), outboundTag: 'direct',
    })),
    { type: 'field', ip: host.addresses, outboundTag: 'blocked' },
  ];
  return [
    // Matches while sniffing is on: destOverride only picks which sniffed protocols rewrite the destination and
    // refuses 'bittorrent' (`unknown protocol: bittorrent`); a plaintext handshake still reaches `blocked`.
    { type: 'field', protocol: ['bittorrent'], outboundTag: 'blocked' },
    { type: 'field', network: 'tcp', port: BLOCKED_TCP_PORTS.join(','), outboundTag: 'blocked' },
    { type: 'field', port: btPorts, outboundTag: 'blocked' },
    ...hostRules,
    { type: 'field', ip: [...PRIVATE_V4, ...PRIVATE_V6], outboundTag: 'blocked' }
  ];
}

/**
 * Freedom's dial-time check, on the address actually dialled: a domain that resolved to a public address during
 * routing and to a private one or this host at dial time (DNS rebinding) is still refused.
 */
export function xrayFinalRules(host: HostPolicy) {
  const allow = host.addresses.length === 0 ? [] : (['tcp', 'udp'] as const).filter((n) => host[n].length).map((network) => ({
    action: 'allow', network, port: host[network].join(','), ip: host.addresses,
  }));
  return [...allow, { action: 'block', ip: [...PRIVATE_V4, ...PRIVATE_V6, ...host.addresses] }];
}
