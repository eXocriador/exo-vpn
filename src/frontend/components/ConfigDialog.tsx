import { useState } from 'react';
import { Check, Copy, Download, Eye, EyeOff } from 'lucide-react';
import { useI18n } from '../i18n';
import { configFileName } from '../lib/format';
import type { Peer } from '../types';
import { Modal, Spinner } from './ui';

interface Props {
  peer: Peer | null;
  qrCode: string | null;
  configText: string | null;
  onClose: () => void;
}

const maskKeys = (text: string) => text.replace(/^(\s*(?:PrivateKey|PresharedKey)\s*=\s*).+$/gm, '$1••••••••••••••••••••••••••••••••••••••••••••');

export function ConfigDialog({ peer, qrCode, configText, onClose }: Props) {
  const { t } = useI18n();
  const [copied, setCopied] = useState(false);
  const [revealed, setRevealed] = useState(false);

  const isVless = peer?.protocol === 'vless';
  // The panel is shown on shared screens: a WireGuard key stays dots until asked for. Copy and Download keep the real file.
  const hidden = Boolean(configText) && !isVless && !revealed;
  const preview = hidden ? maskKeys(configText!) : configText;

  const copy = async () => {
    if (!configText) return;
    try {
      await navigator.clipboard.writeText(configText);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch {
      /* Clipboard blocked (insecure origin) — the text is selectable anyway. */
    }
  };

  const close = () => {
    setCopied(false);
    setRevealed(false);
    onClose();
  };

  return (
    <Modal
      open={Boolean(peer)}
      onClose={close}
      wide
      title={t('config.title', { name: peer?.name ?? '' })}
      footer={
        <>
          <button type="button" className="btn" onClick={copy} disabled={!configText}>
            {copied ? <Check size={15} /> : <Copy size={15} />}
            {t(copied ? 'action.copied' : 'action.copy')}
          </button>

          {/* A VLESS client is set up from the URI itself; there is no file to save. */}
          {peer && configText && !isVless && (
            <a
              className="btn btn-primary"
              href={`/api/peers/${peer.id}/config`}
              download={configFileName(peer.name)}
            >
              <Download size={15} />
              {t('action.download')}
            </a>
          )}
        </>
      }
    >
      <p className="hint" style={{ textAlign: 'center', marginBottom: 14 }}>
        {t(isVless ? 'config.scanVless' : 'config.scanWg')}
      </p>

      <div className={qrCode ? 'qr-frame' : 'qr-frame is-loading'}>
        {qrCode ? (
          <img src={qrCode} alt="" />
        ) : (
          <span style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 13 }}>
            <Spinner size={15} />
            {t('config.generatingQr')}
          </span>
        )}
      </div>

      <p className="hint" style={{ margin: '22px 0 8px' }}>
        {t(isVless ? 'config.textVless' : 'config.textWg')}
      </p>

      <div className="code-block">
        {configText ? (
          <pre>{preview}</pre>
        ) : (
          <div className="code-block-empty">{t('config.loadingText')}</div>
        )}
      </div>

      {configText && !isVless && (
        <button type="button" className="btn btn-ghost btn-sm" style={{ marginTop: 8 }} aria-pressed={revealed} onClick={() => setRevealed((v) => !v)}>
          {revealed ? <EyeOff size={15} /> : <Eye size={15} />}
          {t(revealed ? 'config.hideKey' : 'config.showKey')}
        </button>
      )}
    </Modal>
  );
}
