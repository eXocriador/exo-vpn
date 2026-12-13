import React from 'react';
import {
  ArrowDown,
  ArrowUp,
  AudioLines,
  CalendarRange,
  Clock,
  Network,
  Power,
  QrCode,
  Shield,
  Trash2,
} from 'lucide-react';
import { useI18n } from '../i18n';
import { formatBytes, formatRelative } from '../lib/format';
import type { LagLevel, Peer } from '../types';
import { StatusPill } from './ui';
import { Tooltip } from '../ui/tooltip';

const LAG_LEVELS: LagLevel[] = ['off', 'light', 'heavy', 'broken'];

interface Props {
  peer: Peer;
  showOwner: boolean;
  /** Admins may turn on a device an admin locked. */
  canUnlock: boolean;
  onShowConfig: (peer: Peer) => void;
  onToggle: (peer: Peer) => void;
  /** Only for admins: the lag simulator is an operator test tool. */
  onLag?: (peer: Peer, level: LagLevel) => void;
  onDelete: (peer: Peer) => void;
}

export function DeviceCard({ peer, showOwner, canUnlock, onShowConfig, onToggle, onLag, onDelete }: Props) {
  const { t } = useI18n();
  const isVless = peer.protocol === 'vless';
  const isEnabled = peer.status === 'enabled';

  // WireGuard reports handshakes, so it has a real online signal. VLESS has no
  // equivalent -- its counters say how much moved, not whether a session is
  // open right now -- so those cards only report enabled/disabled.
  const statusTone = !isEnabled ? 'disabled' : isVless ? 'neutral' : peer.isOnline ? 'online' : 'offline';
  const statusLabel = !isEnabled
    ? t('status.disabled')
    : isVless
      ? t('status.enabled')
      : t(peer.isOnline ? 'status.online' : 'status.offline');

  return (
    <article className="device">
      <div className="device-head">
        <div style={{ minWidth: 0 }}>
          <h3 className="device-name">{peer.name}</h3>
          <div className="device-meta">
            <span className="badge badge-outline">{isVless ? 'VLESS · REALITY' : 'WireGuard'}</span>
            {showOwner && <span className="device-owner">{peer.ownerName}</span>}
          </div>
        </div>
        <StatusPill tone={statusTone} label={statusLabel} />
      </div>

      <div className="device-facts">
        {isVless ? (
          <>
            <Fact icon={<Network size={11} />} label={t('device.transport')}>
              <span className="mono">VLESS / TCP</span>
            </Fact>
            <Fact icon={<Shield size={11} />} label={t('device.masquerade')}>
              <span className="mono">REALITY</span>
            </Fact>
          </>
        ) : (
          <>
            <Fact icon={<Network size={11} />} label={t('device.virtualIp')}>
              <span className="mono">{peer.ipAddress}</span>
            </Fact>
            <Fact icon={<Clock size={11} />} label={t('device.lastSeen')}>
              {formatRelative(peer.latestHandshake, t)}
            </Fact>
          </>
        )}

        {/* Days, not "since the interface came up": that reading goes back to
            zero on every deploy, and it never existed for VLESS at all. */}
        <Fact icon={<ArrowUp size={11} />} label={t('device.sentToday')}>
          {formatBytes(peer.todayTx, t)}
        </Fact>
        <Fact icon={<ArrowDown size={11} />} label={t('device.receivedToday')}>
          {formatBytes(peer.todayRx, t)}
        </Fact>

        <div style={{ gridColumn: '1 / -1' }}>
          <Fact icon={<CalendarRange size={11} />} label={t('device.month')}>
            <span className="device-month">
              <ArrowUp size={10} />
              {formatBytes(peer.monthTx, t)}
              <span className="muted">·</span>
              <ArrowDown size={10} />
              {formatBytes(peer.monthRx, t)}
            </span>
          </Fact>
        </div>
      </div>

      {onLag && !isVless && isEnabled && (
        <Tooltip text={t('device.lagHint')}>
          <div className="device-lag" data-on={peer.lag !== 'off' || undefined}>
            <div className="fact-label">
              <AudioLines size={11} />
              {t('device.lag')}
            </div>
            <div className="segmented segmented-sm" role="group" aria-label={t('device.lag')}>
              {LAG_LEVELS.map((level) => (
                <button
                  key={level}
                  type="button"
                  className="segmented-item"
                  aria-pressed={peer.lag === level}
                  onClick={() => peer.lag !== level && onLag(peer, level)}
                >
                  {t(`lag.${level}`)}
                </button>
              ))}
            </div>
          </div>
        </Tooltip>
      )}

      <div className="device-actions">
        <button type="button" className="btn btn-sm" onClick={() => onShowConfig(peer)}>
          <QrCode size={14} />
          {t('device.config')}
        </button>
        <Tooltip text={t(!isEnabled && peer.locked && !canUnlock ? 'device.locked' : isEnabled ? 'device.disable' : 'device.enable')}>
          <button
            type="button"
            className="btn btn-sm"
            onClick={() => {
              if (isEnabled || !peer.locked || canUnlock) onToggle(peer);
            }}
            aria-disabled={(!isEnabled && peer.locked && !canUnlock) || undefined}
          >
            <Power size={14} />
            {t(isEnabled ? 'device.disable' : 'device.enable')}
          </button>
        </Tooltip>
        <Tooltip text={t('device.deleteTitle')}>
          <button
            type="button"
            className="btn btn-sm btn-icon btn-danger"
            onClick={() => onDelete(peer)}
            aria-label={t('device.deleteTitle')}
          >
            <Trash2 size={14} />
          </button>
        </Tooltip>
      </div>
    </article>
  );
}

function Fact({
  icon,
  label,
  children,
}: {
  icon: React.ReactNode;
  label: string;
  children: React.ReactNode;
}) {
  return (
    <div>
      <div className="fact-label">
        {icon}
        {label}
      </div>
      <div className="fact-value">{children}</div>
    </div>
  );
}
