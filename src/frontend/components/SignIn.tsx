import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react';
import { KeyRound, LogIn, RotateCw } from 'lucide-react';
import { useI18n } from '../i18n';
import { ApiError, api } from '../lib/api';
import type { UserProfile } from '../types';
import { ThemeMenu } from './ThemeMenu';
import { Alert, Brand, LangSwitch, Spinner } from './ui';

interface AuthConfig {
  local: boolean;
  oidc: boolean;
}

interface Props {
  /** An error code the OIDC callback put in the URL fragment. */
  ssoError: string | null;
  onSignedIn: (user: UserProfile) => void;
}

const SSO_ERRORS = ['unavailable', 'denied', 'expired', 'failed', 'disabled'];

/** What a visitor without a session sees: only the ways in this node has turned on. */
export function SignIn({ ssoError, onSignedIn }: Props) {
  const { t } = useI18n();
  const [config, setConfig] = useState<AuthConfig | null | 'failed'>(null);
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [busy, setBusy] = useState(false);
  const passwordRef = useRef<HTMLInputElement>(null);
  // The message key, not its text, so a language switch re-renders it.
  const [error, setError] = useState<{ key: string; minutes?: number } | null>(
    ssoError ? { key: `auth.ssoError.${SSO_ERRORS.includes(ssoError) ? ssoError : 'failed'}` } : null,
  );

  const loadConfig = useCallback(() => {
    setConfig(null);
    api.get<AuthConfig>('/api/auth/config').then(setConfig, () => setConfig('failed'));
  }, []);

  useEffect(loadConfig, [loadConfig]);

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    setBusy(true);
    setError(null);
    try {
      const { user } = await api.post<{ user: UserProfile }>('/api/auth/local', { username: username.trim(), password });
      onSignedIn(user);
    } catch (err) {
      if (err instanceof ApiError && err.status === 429) {
        const minutes = Math.max(1, Math.ceil(Number(err.body.retryAfter) / 60) || 15);
        setError({ key: 'auth.rateLimited', minutes });
      } else if (err instanceof ApiError && err.status === 401) {
        setError({ key: 'auth.wrongCredentials' });
      } else if (err instanceof ApiError && err.status === 0) {
        setError({ key: 'error.network' });
      } else {
        setError({ key: 'error.generic' });
      }
      setPassword('');
    } finally {
      setBusy(false);
      // After a refusal the next thing to type is the password again.
      requestAnimationFrame(() => passwordRef.current?.focus());
    }
  };

  return (
    <div className="auth">
      <div className="auth-card fade-in">
        <div className="auth-head">
          <h1 className="visually-hidden">{t('auth.signInTitle')}</h1>
          <Brand large />
          <p className="auth-sub signin-tagline">{t('auth.signInSub')}</p>
          <p className="mono signin-host">{window.location.host}</p>
        </div>

        {error && <Alert tone="error">{t(error.key as 'error.generic', { minutes: error.minutes ?? 0 })}</Alert>}

        {config === null && (
          <p className="signin-loading" role="status">
            <Spinner size={15} />
            {t('auth.loadingMethods')}
          </p>
        )}

        {config === 'failed' && (
          <div className="signin-stack">
            <Alert tone="error">{t('auth.configFailed')}</Alert>
            <button type="button" className="btn btn-block" onClick={loadConfig}>
              <RotateCw size={15} />
              {t('action.retry')}
            </button>
          </div>
        )}

        {config && config !== 'failed' && (
          <div className="signin-stack">
            {config.local && (
              <form className="signin-form" onSubmit={submit}>
                <label className="field">
                  <span className="label">{t('auth.username')}</span>
                  <input
                    className="input"
                    name="username"
                    autoComplete="username"
                    autoCapitalize="none"
                    spellCheck={false}
                    value={username}
                    onChange={(e) => setUsername(e.target.value)}
                    required
                    maxLength={64}
                  />
                </label>
                <label className="field">
                  <span className="label">{t('auth.password')}</span>
                  <input
                    className="input"
                    ref={passwordRef}
                    type="password"
                    name="password"
                    aria-invalid={error?.key === 'auth.wrongCredentials' || undefined}
                    autoComplete="current-password"
                    value={password}
                    onChange={(e) => setPassword(e.target.value)}
                    required
                    maxLength={1024}
                  />
                </label>
                <button type="submit" className="btn btn-primary btn-block" disabled={busy}>
                  {busy ? <Spinner size={15} /> : <LogIn size={15} />}
                  {t('auth.signIn')}
                </button>
              </form>
            )}

            {config.local && config.oidc && <div className="signin-or">{t('auth.or')}</div>}

            {config.oidc && (
              <button
                type="button"
                className={config.local ? 'btn btn-block' : 'btn btn-primary btn-block'}
                onClick={() => window.location.assign('/api/auth/oidc/start')}
              >
                <KeyRound size={15} />
                {t('auth.signInSso')}
              </button>
            )}
          </div>
        )}
      </div>

      <div className="auth-prefs">
        <LangSwitch />
        <ThemeMenu />
      </div>
    </div>
  );
}
