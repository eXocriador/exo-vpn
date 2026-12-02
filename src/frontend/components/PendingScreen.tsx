import { Clock, LogOut } from 'lucide-react';
import { useI18n } from '../i18n';
import { ThemeMenu } from './ThemeMenu';
import { Brand, LangSwitch } from './ui';

export function PendingScreen({ username, onSignOut }: { username: string; onSignOut: () => void }) {
  const { t } = useI18n();

  return (
    <div className="auth">
      <div className="auth-card auth-card-wide fade-in">
        <div style={{ marginBottom: 24 }}>
          <Brand large />
        </div>

        <div className="empty-icon" style={{ marginBottom: 18, color: 'var(--warn)', background: 'var(--warn-soft)' }}>
          <Clock size={20} />
        </div>

        <h1 className="auth-title">{t('pending.title')}</h1>
        <p className="auth-sub" style={{ marginTop: 8, lineHeight: 1.6 }}>
          {t('pending.body', { username })}
        </p>
        <p className="hint" style={{ marginTop: 14 }}>
          {t('pending.hint')}
        </p>

        <button type="button" className="btn btn-block" style={{ marginTop: 26 }} onClick={onSignOut}>
          <LogOut size={15} />
          {t('action.signOut')}
        </button>
      </div>

      <div className="auth-prefs">
        <LangSwitch />
        <ThemeMenu />
      </div>
    </div>
  );
}
