import React from 'react';
import { ArrowDown, ArrowUp, Clock, Wifi } from 'lucide-react';
import { useI18n } from '../i18n';
import { formatBytes, formatUptime } from '../lib/format';
import type { Peer, ServerStatus } from '../types';

interface Props {
  peers: Peer[];
  status: ServerStatus | null;
  /** Until the first load answers, a count of nothing is not a zero. */
  loaded: boolean;
}

export function StatsRow({ peers, status, loaded }: Props) {
  const { t } = useI18n();

  const activeCount = peers.filter((peer) => peer.status === 'enabled').length;
  const onlineCount = peers.filter((peer) => peer.isOnline).length;
  // Today's banked traffic across both protocols, rather than WireGuard's
  // since-boot counters: those cover only half the devices and start over on
  // every deploy, which made the tiles read lower after each release.
  const sent = peers.reduce((total, peer) => total + peer.todayTx, 0);
  const received = peers.reduce((total, peer) => total + peer.todayRx, 0);

  return (
    <section className="stats">
      <Stat icon={<Wifi size={14} />} label={t('stats.devicesOnline')}>
        {loaded ? onlineCount : '—'}
        {loaded && <span className="stat-value-sub"> {t('stats.ofActive', { count: activeCount })}</span>}
      </Stat>

      <Stat icon={<ArrowUp size={14} />} label={t('stats.sent')}>
        {loaded ? formatBytes(sent, t) : '—'}
        {loaded && <span className="stat-value-sub"> {t('stats.today')}</span>}
      </Stat>

      <Stat icon={<ArrowDown size={14} />} label={t('stats.received')}>
        {loaded ? formatBytes(received, t) : '—'}
        {loaded && <span className="stat-value-sub"> {t('stats.today')}</span>}
      </Stat>

      <Stat icon={<Clock size={14} />} label={t('stats.uptime')}>
        {status ? formatUptime(status.uptime, t) : '—'}
      </Stat>
    </section>
  );
}

function Stat({
  icon,
  label,
  children,
}: {
  icon: React.ReactNode;
  label: string;
  children: React.ReactNode;
}) {
  return (
    <div className="stat">
      <div className="stat-label">
        {icon}
        {label}
      </div>
      <div className="stat-value">{children}</div>
    </div>
  );
}
