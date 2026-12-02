import { Plus, Smartphone } from 'lucide-react';
import { useI18n } from '../i18n';
import type { LagLevel, Peer, UserProfile } from '../types';
import { DeviceCard } from './DeviceCard';

interface Props {
  peers: Peer[];
  user: UserProfile;
  loaded: boolean;
  onCreate: () => void;
  onShowConfig: (peer: Peer) => void;
  onToggle: (peer: Peer) => void;
  onLag: (peer: Peer, level: LagLevel) => void;
  onDelete: (peer: Peer) => void;
}

export function DevicesTab({ peers, user, loaded, onCreate, onShowConfig, onToggle, onLag, onDelete }: Props) {
  const { t } = useI18n();
  const isAdmin = user.role === 'admin';
  // The empty state carries its own call to action; two would compete.
  const isEmpty = loaded && peers.length === 0;

  return (
    <section className="fade-in">
      <div className="section-head">
        <div>
          <h2 className="section-title">{t(isAdmin ? 'devices.titleAdmin' : 'devices.title')}</h2>
          <p className="section-sub">{t('devices.subtitle')}</p>
        </div>
        {!isEmpty && (
          <button type="button" className="btn btn-primary" onClick={onCreate}>
            <Plus size={15} />
            {t('devices.add')}
          </button>
        )}
      </div>

      {!loaded ? (
        <div className="devices" aria-busy="true">
          {[0, 1, 2].map((index) => (
            <div key={index} className="skeleton skeleton-card" />
          ))}
        </div>
      ) : peers.length === 0 ? (
        <div className="empty">
          <div className="empty-icon">
            <Smartphone size={20} />
          </div>
          <h3 className="empty-title">{t('devices.emptyTitle')}</h3>
          <p className="empty-text">{t('devices.emptyText')}</p>
          <button type="button" className="btn btn-primary" onClick={onCreate}>
            <Plus size={15} />
            {t('devices.emptyCta')}
          </button>
        </div>
      ) : (
        <div className="devices">
          {peers.map((peer) => (
            <DeviceCard
              key={peer.id}
              peer={peer}
              showOwner={isAdmin}
              canUnlock={isAdmin}
              onShowConfig={onShowConfig}
              onToggle={onToggle}
              onLag={isAdmin ? onLag : undefined}
              onDelete={onDelete}
            />
          ))}
        </div>
      )}
    </section>
  );
}
