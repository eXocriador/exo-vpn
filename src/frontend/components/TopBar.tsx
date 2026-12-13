import { LogOut, RefreshCw } from 'lucide-react';
import { useI18n } from '../i18n';
import type { UserProfile } from '../types';
import { ThemeMenu } from './ThemeMenu';
import { Brand, LangSwitch } from './ui';
import { Tooltip } from '../ui/tooltip';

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
          <Tooltip text={user.username}>
            <span className="topbar-user-name">
              {user.username}
            </span>
          </Tooltip>
          <span className="badge">{t(user.role === 'admin' ? 'role.admin' : 'role.user')}</span>
        </div>
        <LangSwitch />
        <ThemeMenu />
        <Tooltip text={t('action.refresh')}>
          <button
            type="button"
            className="btn btn-ghost btn-sm"
            onClick={onRefresh}
            disabled={refreshing}
            aria-label={t('action.refresh')}
          >
            <RefreshCw size={15} className={refreshing ? 'spin' : undefined} />
            <span className="topbar-label">{t('action.refresh')}</span>
          </button>
        </Tooltip>
        <Tooltip text={t('action.signOut')}>
          <button
            type="button"
            className="btn btn-ghost btn-sm"
            onClick={onSignOut}
            aria-label={t('action.signOut')}
          >
            <LogOut size={15} />
            <span className="topbar-label">{t('action.signOut')}</span>
          </button>
        </Tooltip>
      </div>
    </header>
  );
}
