import React from 'react';
import { AlertTriangle, RefreshCw, Trash2 } from 'lucide-react';
import { FALLBACK_COPY as COPY, detectLang } from '../i18n';
import { clearStored } from '../lib/storage';
import { Brand } from './ui';

/**
 * Last line of defence for a render that throws.
 *
 * This sits outside I18nProvider so that a fault in the provider itself is
 * still caught, which means it cannot use the translation context. It reads
 * the stored language directly and uses the plain FALLBACK_COPY strings --
 * a fallback that needs the app to be working is not a fallback.
 */

interface State {
  error: Error | null;
}

export class ErrorBoundary extends React.Component<{ children: React.ReactNode }, State> {
  state: State = { error: null };

  static getDerivedStateFromError(error: Error): State {
    return { error };
  }

  componentDidCatch(error: Error, info: React.ErrorInfo) {
    // Nothing collects these centrally, so the console is where an operator
    // looks. Keeping the component stack makes that worth reading.
    console.error('Unhandled error in the panel:', error, info.componentStack);
  }

  private reload = () => window.location.reload();

  // A stale token or a malformed cached value is a common way to get stuck in
  // a fault that survives a reload, so offer the bigger hammer too.
  private reset = () => {
    clearStored();
    window.location.reload();
  };

  render() {
    const { error } = this.state;
    if (!error) return this.props.children;

    const copy = COPY[detectLang()];

    return (
      <div className="auth">
        <div className="auth-card auth-card-wide fade-in">
          <div style={{ marginBottom: 24 }}>
            <Brand large />
          </div>

          <div
            className="empty-icon"
            style={{ marginBottom: 18, color: 'var(--danger)', background: 'var(--danger-soft)' }}
          >
            <AlertTriangle size={20} />
          </div>

          <h1 className="auth-title">{copy.title}</h1>
          <p className="auth-sub" style={{ marginTop: 8, lineHeight: 1.6 }}>
            {copy.body}
          </p>

          <button type="button" className="btn btn-primary btn-block" style={{ marginTop: 26 }} onClick={this.reload}>
            <RefreshCw size={15} />
            {copy.reload}
          </button>

          <button type="button" className="btn btn-block" style={{ marginTop: 10 }} onClick={this.reset}>
            <Trash2 size={15} />
            {copy.reset}
          </button>

          <details style={{ marginTop: 22, textAlign: 'left' }}>
            <summary className="hint" style={{ cursor: 'pointer' }}>
              {copy.details}
            </summary>
            <pre
              className="mono"
              style={{
                marginTop: 10,
                padding: 12,
                overflowX: 'auto',
                fontSize: 12,
                lineHeight: 1.5,
                background: 'var(--bg-inset)',
                border: '1px solid var(--border)',
                borderRadius: 'var(--r-sm)',
                color: 'var(--text-muted)',
              }}
            >
              {error.message || String(error)}
            </pre>
          </details>
        </div>
      </div>
    );
  }
}
