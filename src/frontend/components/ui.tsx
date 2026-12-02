import React, { useEffect, useRef } from 'react';
import { AlertCircle, CheckCircle2, Info, Loader2, X } from 'lucide-react';
import { useI18n } from '../i18n';

/* ------------------------------------------------------------------ brand -- */

export function Brand({ large = false }: { large?: boolean }) {
  return (
    <span className={large ? 'brand brand-lg' : 'brand'}>
      <span className="brand-mark" aria-hidden="true">
        <ShieldGlyph size={large ? 19 : 15} />
      </span>
      EXO-VPN
    </span>
  );
}

function ShieldGlyph({ size }: { size: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" aria-hidden="true">
      <path
        d="M12 2.5 4.5 5.6v6.1c0 4.6 3.2 8.9 7.5 10 4.3-1.1 7.5-5.4 7.5-10V5.6L12 2.5Z"
        stroke="currentColor"
        strokeWidth="1.8"
        strokeLinejoin="round"
      />
      <path
        d="m8.8 12 2.2 2.2 4.2-4.4"
        stroke="currentColor"
        strokeWidth="1.8"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

/* ------------------------------------------------------------- lang switch -- */

export function LangSwitch() {
  const { lang, setLang } = useI18n();
  return (
    <div className="segmented segmented-sm" role="group" aria-label="Language">
      {(['uk', 'en'] as const).map((code) => (
        <button
          key={code}
          type="button"
          className="segmented-item"
          aria-pressed={lang === code}
          onClick={() => setLang(code)}
        >
          {code === 'uk' ? 'UA' : 'EN'}
        </button>
      ))}
    </div>
  );
}

/* ------------------------------------------------------------------ alert -- */

type AlertTone = 'error' | 'success' | 'info';

const ALERT_ICON = {
  error: AlertCircle,
  success: CheckCircle2,
  info: Info,
} as const;

export function Alert({ tone, children }: { tone: AlertTone; children: React.ReactNode }) {
  const Icon = ALERT_ICON[tone];
  return (
    <div className={`alert alert-${tone}`} role={tone === 'error' ? 'alert' : 'status'}>
      <Icon size={16} />
      <span>{children}</span>
    </div>
  );
}

/* ----------------------------------------------------------------- status -- */

export function StatusPill({
  tone,
  label,
}: {
  tone: 'online' | 'offline' | 'neutral' | 'disabled' | 'rejected';
  label: string;
}) {
  return <span className={`status status-${tone}`}>{label}</span>;
}

/* ---------------------------------------------------------------- spinner -- */

export function Spinner({ size = 16 }: { size?: number }) {
  return <Loader2 size={size} className="spin" aria-hidden="true" />;
}

/* ------------------------------------------------------------------ modal -- */

interface ModalProps {
  open: boolean;
  onClose: () => void;
  title: React.ReactNode;
  children: React.ReactNode;
  footer?: React.ReactNode;
  wide?: boolean;
  /** Wraps body + footer so Enter submits — used by the create-device form. */
  onSubmit?: (event: React.FormEvent) => void;
}

/**
 * Native <dialog> driven by an `open` prop. Centralises light-dismiss and Esc
 * so no screen has to poke at a dialog ref itself.
 */
export function Modal({ open, onClose, title, children, footer, wide, onSubmit }: ModalProps) {
  const ref = useRef<HTMLDialogElement>(null);

  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    if (open && !el.open) el.showModal();
    if (!open && el.open) el.close();
  }, [open]);

  useEffect(() => {
    const el = ref.current;
    if (!el) return;

    const handleCancel = (event: Event) => {
      event.preventDefault();
      onClose();
    };
    // The dialog element only receives clicks on its own box; anything inside
    // the header/body/footer targets a child, so this is the backdrop.
    const handleClick = (event: MouseEvent) => {
      if (event.target === el) onClose();
    };

    el.addEventListener('cancel', handleCancel);
    el.addEventListener('click', handleClick);
    return () => {
      el.removeEventListener('cancel', handleCancel);
      el.removeEventListener('click', handleClick);
    };
  }, [onClose]);

  const body = (
    <>
      <div className="dialog-body">{children}</div>
      {footer && <div className="dialog-foot">{footer}</div>}
    </>
  );

  return (
    <dialog ref={ref} className={wide ? 'dialog-wide' : undefined} aria-label={typeof title === 'string' ? title : undefined}>
      <div className="dialog-head">
        <h2 className="dialog-title">{title}</h2>
        <button type="button" className="btn btn-ghost btn-sm btn-icon" onClick={onClose} aria-label="Close">
          <X size={16} />
        </button>
      </div>
      {onSubmit ? <form onSubmit={onSubmit}>{body}</form> : body}
    </dialog>
  );
}

/* ---------------------------------------------------------------- confirm -- */

export interface ConfirmRequest {
  title: string;
  message: string;
  confirmLabel: string;
  onConfirm: () => void;
}

export function ConfirmDialog({
  request,
  onClose,
}: {
  request: ConfirmRequest | null;
  onClose: () => void;
}) {
  const { t } = useI18n();
  // Keep the last request around so the text does not vanish mid close-animation.
  const lastRef = useRef<ConfirmRequest | null>(null);
  if (request) lastRef.current = request;
  const shown = request ?? lastRef.current;

  return (
    <Modal
      open={Boolean(request)}
      onClose={onClose}
      title={shown?.title ?? ''}
      footer={
        <>
          <button type="button" className="btn" onClick={onClose}>
            {t('action.cancel')}
          </button>
          <button
            type="button"
            className="btn btn-danger btn-danger-solid"
            onClick={() => {
              shown?.onConfirm();
              onClose();
            }}
          >
            {shown?.confirmLabel}
          </button>
        </>
      }
    >
      <p className="muted" style={{ fontSize: 13.5, lineHeight: 1.6 }}>
        {shown?.message}
      </p>
    </Modal>
  );
}
