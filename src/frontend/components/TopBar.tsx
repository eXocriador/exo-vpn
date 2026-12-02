import { LogOut, RefreshCw } from 'lucide-react';
import { useI18n } from '../i18n';
import type { UserProfile } from '../types';
import { ThemeMenu } from './ThemeMenu';
import { Brand, LangSwitch } from './ui';

interface Props {
  user: UserProfile;
  refreshing: boolean;
  onRefresh: () => void;
  onSignOut: () => void;
}

export function TopBar({ user, refreshing, onRefresh, onSignOut }: Props) {
  const { t } = useI18n();

  return (
    <header className="topbar">
      <Brand />

      <div className="topbar-actions">
        <div className="topbar-user">
          <span className="topbar-user-name" title={user.username}>
            {user.username}
          </span>
          <span className="badge">{t(user.role === 'admin' ? 'role.admin' : 'role.user')}</span>
        </div>
        <LangSwitch />
        <ThemeMenu />
        <button
          type="button"
          className="btn btn-ghost btn-sm"
          onClick={onRefresh}
          disabled={refreshing}
          title={t('action.refresh')}
          aria-label={t('action.refresh')}
        >
          <RefreshCw size={15} className={refreshing ? 'spin' : undefined} />
          <span className="topbar-label">{t('action.refresh')}</span>
        </button>
        <button
          type="button"
          className="btn btn-ghost btn-sm"
          onClick={onSignOut}
          title={t('action.signOut')}
          aria-label={t('action.signOut')}
        >
          <LogOut size={15} />
          <span className="topbar-label">{t('action.signOut')}</span>
        </button>
      </div>
    </header>
  );
}
