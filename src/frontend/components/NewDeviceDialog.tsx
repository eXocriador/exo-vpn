import { useEffect, useState } from 'react';
import { useI18n } from '../i18n';
import type { Protocol } from '../types';
import { Alert, Modal, Spinner } from './ui';

interface Props {
  open: boolean;
  loading: boolean;
  error: string | null;
  onClose: () => void;
  onCreate: (name: string, protocol: Protocol) => void;
}

export function NewDeviceDialog({ open, loading, error, onClose, onCreate }: Props) {
  const { t } = useI18n();
  const [name, setName] = useState('');
  const [protocol, setProtocol] = useState<Protocol>('wg');

  // Reset for the next device once the dialog is dismissed.
  useEffect(() => {
    if (!open) {
      setName('');
      setProtocol('wg');
    }
  }, [open]);

  return (
    <Modal
      open={open}
      onClose={onClose}
      title={t('newDevice.title')}
      onSubmit={(event) => {
        event.preventDefault();
        if (name.trim()) onCreate(name.trim(), protocol);
      }}
      footer={
        <>
          <button type="button" className="btn" onClick={onClose}>
            {t('action.cancel')}
          </button>
          <button type="submit" className="btn btn-primary" disabled={loading || !name.trim()}>
            {loading && <Spinner size={15} />}
            {t('newDevice.submit')}
          </button>
        </>
      }
    >
      {error && (
        <div style={{ marginBottom: 16 }}>
          <Alert tone="error">{error}</Alert>
        </div>
      )}

      <label className="field">
        <span className="label">{t('newDevice.name')}</span>
        <input
          className="input"
          value={name}
          onChange={(event) => setName(event.target.value)}
          placeholder={t('newDevice.namePlaceholder')}
          // The dialog opens for this one field: focus goes where the person types next.
          // oxlint-disable-next-line jsx-a11y/no-autofocus
          autoFocus
          required
        />
      </label>

      <div className="field" style={{ marginTop: 16 }}>
        <span className="label">{t('newDevice.protocol')}</span>
        <div className="segmented" role="group" aria-label={t('newDevice.protocol')}>
          <button
            type="button"
            className="segmented-item"
            aria-pressed={protocol === 'wg'}
            onClick={() => setProtocol('wg')}
          >
            WireGuard
          </button>
          <button
            type="button"
            className="segmented-item"
            aria-pressed={protocol === 'vless'}
            onClick={() => setProtocol('vless')}
          >
            VLESS · REALITY
          </button>
        </div>
        <span className="hint">{t(protocol === 'wg' ? 'newDevice.hintWg' : 'newDevice.hintVless')}</span>
      </div>
    </Modal>
  );
}
