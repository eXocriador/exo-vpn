import { Trash2 } from 'lucide-react';
import { useI18n } from '../i18n';
import { formatDate } from '../lib/format';
import type { AccountStatus, UserProfile } from '../types';
import { StatusPill } from './ui';
import { Tooltip } from '../ui/tooltip';

interface Props {
  users: UserProfile[];
  currentUser: UserProfile;
  onSetStatus: (userId: string, status: AccountStatus) => void;
  onDelete: (user: UserProfile) => void;
}

const STATUS_TONE = {
  approved: 'online',
  pending: 'offline',
  rejected: 'rejected',
} as const;

export function UsersTab({ users, currentUser, onSetStatus, onDelete }: Props) {
  const { t } = useI18n();

  return (
    <section className="fade-in">
      <div className="section-head">
        <div>
          <h2 className="section-title">{t('users.title')}</h2>
          <p className="section-sub">{t('users.subtitle')}</p>
        </div>
      </div>

      <div className="table-wrap">
        <table className="table">
          <thead>
            <tr>
              <th>{t('users.colUser')}</th>
              <th>{t('users.colRole')}</th>
              <th>{t('users.colStatus')}</th>
              <th>{t('users.colCreated')}</th>
              <th aria-label={t('users.colActions')} />
            </tr>
          </thead>
          <tbody>
            {users.map((user) => {
              const isSelf = user.id === currentUser.id;
              return (
                <tr key={user.id}>
                  <td>
                    <span style={{ fontWeight: 500 }}>{user.username}</span>
                    {isSelf && (
                      <span className="badge badge-accent" style={{ marginLeft: 8 }}>
                        {t('users.you')}
                      </span>
                    )}
                  </td>

                  <td data-label={t('users.colRole')}>{t(user.role === 'admin' ? 'role.admin' : 'role.user')}</td>

                  <td data-label={t('users.colStatus')}>
                    <StatusPill tone={STATUS_TONE[user.status]} label={t(`status.${user.status}`)} />
                  </td>

                  <td className="muted tnum" data-label={t('users.colCreated')}>
                    {formatDate(user.created_at)}
                  </td>

                  <td>
                    <div className="table-actions">
                      {!isSelf && user.status === 'pending' && (
                        <>
                          <button
                            type="button"
                            className="btn btn-primary btn-sm"
                            onClick={() => onSetStatus(user.id, 'approved')}
                          >
                            {t('users.approve')}
                          </button>
                          <button
                            type="button"
                            className="btn btn-sm"
                            onClick={() => onSetStatus(user.id, 'rejected')}
                          >
                            {t('users.reject')}
                          </button>
                        </>
                      )}

                      {!isSelf && user.status === 'approved' && (
                        <button
                          type="button"
                          className="btn btn-sm"
                          onClick={() => onSetStatus(user.id, 'rejected')}
                        >
                          {t('users.revoke')}
                        </button>
                      )}

                      {!isSelf && user.status === 'rejected' && (
                        <button
                          type="button"
                          className="btn btn-sm"
                          onClick={() => onSetStatus(user.id, 'approved')}
                        >
                          {t('users.reapprove')}
                        </button>
                      )}

                      {!isSelf && (
                        <Tooltip text={t('users.deleteTitle')}>
                          <button
                            type="button"
                            className="btn btn-sm btn-icon btn-danger"
                            onClick={() => onDelete(user)}
                            aria-label={t('users.deleteTitle')}
                          >
                            <Trash2 size={14} />
                          </button>
                        </Tooltip>
                      )}
                    </div>
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    </section>
  );
}
