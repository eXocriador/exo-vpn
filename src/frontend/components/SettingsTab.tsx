import React from 'react';
import { useI18n } from '../i18n';
import { formatBytes, formatUptime } from '../lib/format';
import type { ServerSettings, ServerStatus } from '../types';
import { Alert, Spinner } from './ui';

interface Props {
  settings: ServerSettings;
  status: ServerStatus | null;
  saving: boolean;
  error: string | null;
  notice: string | null;
  onChange: (next: ServerSettings) => void;
  onSubmit: (event: React.FormEvent) => void;
}

export function SettingsTab({ settings, status, saving, error, notice, onChange, onSubmit }: Props) {
  const { t } = useI18n();

  const set = (key: keyof ServerSettings) => (event: React.ChangeEvent<HTMLInputElement>) =>
    onChange({ ...settings, [key]: event.target.value });

  const ramTotal = status?.ramTotal ?? 0;
  const memUsed = ramTotal - (status?.ramFree ?? 0);
  const memPercent = ramTotal ? (memUsed / ramTotal) * 100 : 0;

  return (
    <section className="fade-in">
      <div className="section-head">
        <div>
          <h2 className="section-title">{t('settings.title')}</h2>
          <p className="section-sub">{t('settings.subtitle')}</p>
        </div>
      </div>

      {(error || notice) && (
        <div style={{ marginBottom: 16 }}>
          {error && <Alert tone="error">{error}</Alert>}
          {notice && <Alert tone="success">{notice}</Alert>}
        </div>
      )}

      <form onSubmit={onSubmit}>
        <div className="panels">
          <div className="panel">
            <h3 className="panel-title">{t('settings.networkTitle')}</h3>
            <p className="panel-sub">{t('settings.networkSub')}</p>

            <Field label={t('settings.endpoint')} hint={t('settings.endpointHint')}>
              <input className="input mono" value={settings.endpoint ?? ''} onChange={set('endpoint')} required />
            </Field>

            <Field label={t('settings.port')}>
              <input
                className="input mono"
                inputMode="numeric"
                value={settings.port ?? ''}
                onChange={set('port')}
                required
              />
            </Field>

            <Field label={t('settings.iface')} hint={t('settings.ifaceHint')}>
              <input
                className="input mono"
                value={settings.network_interface ?? ''}
                onChange={set('network_interface')}
                required
              />
            </Field>
          </div>

          <div className="panel">
            <h3 className="panel-title">{t('settings.routingTitle')}</h3>
            <p className="panel-sub">{t('settings.routingSub')}</p>

            <Field label={t('settings.subnet')}>
              <input className="input mono" value={settings.address ?? ''} onChange={set('address')} required />
            </Field>

            <Field label={t('settings.dns')} hint={t('settings.dnsHint')}>
              <input className="input mono" value={settings.dns ?? ''} onChange={set('dns')} required />
            </Field>

            <Field label={t('settings.quota')} hint={t('settings.quotaHint')}>
              <input
                className="input mono"
                type="number"
                min={1}
                max={253}
                value={settings.max_peers_per_user ?? ''}
                onChange={set('max_peers_per_user')}
                required
              />
            </Field>
          </div>
        </div>

        <div className="panels" style={{ marginTop: 16 }}>
          <div className="panel">
            <h3 className="panel-title">{t('settings.realityTitle')}</h3>
            <p className="panel-sub">{t('settings.realitySub')}</p>

            <Field label={t('settings.realityPort')} hint={t('settings.realityPortHint')}>
              <input
                className="input mono"
                inputMode="numeric"
                value={settings.xray_port ?? ''}
                onChange={set('xray_port')}
                required
              />
            </Field>

            <Field label={t('settings.realityDest')} hint={t('settings.realityDestHint')}>
              <input className="input mono" value={settings.xray_dest ?? ''} onChange={set('xray_dest')} required />
            </Field>

            <Field label={t('settings.realitySni')} hint={t('settings.realitySniHint')}>
              <input className="input mono" value={settings.xray_sni ?? ''} onChange={set('xray_sni')} required />
            </Field>
          </div>

          <div className="panel">
            <h3 className="panel-title">{t('settings.realityKeysTitle')}</h3>
            <p className="panel-sub">{t('settings.realityKeysSub')}</p>

            <Field label={t('settings.realityShortId')} hint={t('settings.realityShortIdHint')}>
              <input
                className="input mono"
                value={settings.xray_short_id ?? ''}
                onChange={set('xray_short_id')}
                spellCheck={false}
              />
            </Field>

            <Field label={t('settings.realityPbk')} hint={t('settings.realityPbkHint')}>
              <input
                className="input mono"
                value={settings.xray_public_key ?? ''}
                readOnly
                spellCheck={false}
              />
            </Field>

            <Alert tone="info">{t('settings.realityWarning')}</Alert>
          </div>
        </div>

        <div className="form-actions">
          <button type="submit" className="btn btn-primary" disabled={saving}>
            {saving && <Spinner size={15} />}
            {saving ? t('settings.saving') : t('settings.save')}
          </button>
        </div>
      </form>

      {status && (
        <div className="panels" style={{ marginTop: 16 }}>
          <div className="panel">
            <h3 className="panel-title">{t('system.title')}</h3>
            <p className="panel-sub">{t('system.sub')}</p>

            <dl>
              <div className="kv">
                <dt>{t('system.load')}</dt>
                <dd className="mono">{(status.cpuLoad ?? 0).toFixed(2)}</dd>
              </div>
              <div className="kv" style={{ display: 'block' }}>
                <div style={{ display: 'flex', justifyContent: 'space-between', gap: 16 }}>
                  <dt style={{ color: 'var(--text-muted)' }}>{t('system.memory')}</dt>
                  <dd className="mono">
                    {formatBytes(memUsed, t)} / {formatBytes(ramTotal, t)}
                  </dd>
                </div>
                <div className="meter">
                  <div
                    className={`meter-fill${memPercent > 90 ? ' is-danger' : memPercent > 75 ? ' is-warn' : ''}`}
                    style={{ width: `${Math.min(memPercent, 100)}%` }}
                  />
                </div>
              </div>
              <div className="kv">
                <dt>{t('system.uptime')}</dt>
                <dd>{formatUptime(status.uptime, t)}</dd>
              </div>
            </dl>
          </div>

          <div className="panel">
            <h3 className="panel-title">{t('system.storageTitle')}</h3>
            <p className="panel-sub">{t('system.storageSub')}</p>

            <dl>
              <div className="kv">
                <dt>{t('system.configPath')}</dt>
                <dd className="mono">{status.configPath ?? '—'}</dd>
              </div>
              <div className="kv">
                <dt>{t('system.users')}</dt>
                <dd className="mono">{status.usersCount ?? '—'}</dd>
              </div>
              <div className="kv">
                <dt>{t('system.devices')}</dt>
                <dd className="mono">{status.peersCount}</dd>
              </div>
            </dl>
          </div>
        </div>
      )}
    </section>
  );
}

function Field({
  label,
  hint,
  children,
}: {
  label: string;
  hint?: string;
  children: React.ReactNode;
}) {
  // A wrapping <label> associates the control without needing generated ids.
  return (
    <label className="field">
      <span className="label">{label}</span>
      {children}
      {hint && <span className="hint">{hint}</span>}
    </label>
  );
}
