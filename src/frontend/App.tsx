import React, { useCallback, useEffect, useRef, useState } from 'react';
import { useI18n } from './i18n';
import { ApiError, UnauthorizedError, api } from './lib/api';
import type {
  AccountStatus,
  LagLevel,
  Peer,
  Protocol,
  ServerSettings,
  ServerStatus,
  TabKey,
  UserProfile,
} from './types';
import { ConfigDialog } from './components/ConfigDialog';
import { DevicesTab } from './components/DevicesTab';
import { SignIn } from './components/SignIn';
import { NewDeviceDialog } from './components/NewDeviceDialog';
import { PendingScreen } from './components/PendingScreen';
import { SettingsTab } from './components/SettingsTab';
import { StatsRow } from './components/StatsRow';
import { TopBar } from './components/TopBar';
import { UsersTab } from './components/UsersTab';
import { Brand, ConfirmDialog, Spinner, type ConfirmRequest } from './components/ui';

const REFRESH_INTERVAL_MS = 10_000;

export default function App() {
  const { t, tServer } = useI18n();

  // The session is an HttpOnly cookie; the OIDC callback reports only a refusal, in the fragment.
  const [ssoError] = useState<string | null>(() => {
    const failure = new URLSearchParams(window.location.hash.slice(1)).get('auth_error');
    if (failure) window.history.replaceState(null, '', window.location.pathname);
    return failure;
  });
  // `undefined` — the session is not resolved yet; `null` — signed out.
  const [user, setUser] = useState<UserProfile | null | undefined>(undefined);

  const [activeTab, setActiveTab] = useState<TabKey>('devices');
  const [peers, setPeers] = useState<Peer[]>([]);
  const [users, setUsers] = useState<UserProfile[]>([]);
  const [serverStatus, setServerStatus] = useState<ServerStatus | null>(null);
  const [settings, setSettings] = useState<ServerSettings>({});

  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [dataLoaded, setDataLoaded] = useState(false);

  const [createOpen, setCreateOpen] = useState(false);
  const [configPeer, setConfigPeer] = useState<Peer | null>(null);
  const [qrCode, setQrCode] = useState<string | null>(null);
  const [configText, setConfigText] = useState<string | null>(null);
  const [confirmRequest, setConfirmRequest] = useState<ConfirmRequest | null>(null);

  const dropSession = useCallback(() => {
    setUser(null);
    setPeers([]);
    setUsers([]);
    setServerStatus(null);
    setSettings({});
    setDataLoaded(false);
    setActiveTab('devices');
  }, []);

  const signOut = useCallback(() => {
    api.post('/api/auth/logout', {}).catch(() => {
      /* The cookie may already be gone; the panel signs out either way. */
    });
    dropSession();
  }, [dropSession]);

  /** Central error funnel: a dead session signs the user out, everything else surfaces. */
  const reportError = useCallback(
    (err: unknown) => {
      if (err instanceof UnauthorizedError) {
        dropSession();
        return;
      }
      if (err instanceof ApiError) {
        if (err.status === 0) {
          setError(t('error.network'));
          return;
        }
        // The quota reply carries the number, so it reads as a real limit
        // rather than a bare refusal.
        if (err.message === 'Device limit reached') {
          setError(t('error.deviceLimit', { limit: Number(err.body.limit) || 0 }));
          return;
        }
        setError(tServer(err.message));
        return;
      }
      setError(t('error.generic'));
    },
    [dropSession, t, tServer]
  );

  /* ----------------------------------------------------------- data loads -- */

  const loadPeers = useCallback(async () => {
    setPeers(await api.get<Peer[]>('/api/peers'));
  }, []);

  const loadUsers = useCallback(async () => {
    setUsers(await api.get<UserProfile[]>('/api/admin/users'));
  }, []);

  const loadStatus = useCallback(async () => {
    setServerStatus(await api.get<ServerStatus>('/api/status'));
  }, []);

  const loadSettings = useCallback(async () => {
    setSettings(await api.get<ServerSettings>('/api/settings'));
  }, []);

  const loadAll = useCallback(async () => {
    if (!user) return;
    setRefreshing(true);
    try {
      await Promise.all([
        loadPeers(),
        loadStatus(),
        user.role === 'admin' ? loadUsers() : Promise.resolve(),
        user.role === 'admin' ? loadSettings() : Promise.resolve(),
      ]);
      setDataLoaded(true);
    } catch (err) {
      reportError(err);
    } finally {
      setRefreshing(false);
    }
  }, [user, loadPeers, loadStatus, loadUsers, loadSettings, reportError]);

  /* ------------------------------------------------------------ lifecycle -- */

  // Resolve the session cookie into a profile on boot.
  useEffect(() => {
    let cancelled = false;

    api
      .get<{ user: UserProfile }>('/api/auth/me')
      .then((data) => {
        if (!cancelled) setUser(data.user);
      })
      .catch(() => {
        if (!cancelled) setUser(null);
      });

    return () => {
      cancelled = true;
    };
  }, []);

  const approved = user?.status === 'approved';

  useEffect(() => {
    if (!approved) return;
    void loadAll();
  }, [approved, loadAll]);

  // Quiet background poll — refreshes live counters without a loading state.
  const pollRef = useRef<() => void>(() => {});
  pollRef.current = () => {
    Promise.all([loadPeers(), loadStatus()]).catch(() => {
      /* A dropped poll is not worth an error banner; the next tick retries. */
    });
  };

  useEffect(() => {
    if (!approved) return;
    const id = setInterval(() => pollRef.current(), REFRESH_INTERVAL_MS);
    return () => clearInterval(id);
  }, [approved]);

  // Messages are scoped to whatever the user is doing now.
  useEffect(() => {
    setError(null);
    setNotice(null);
  }, [activeTab]);

  /* -------------------------------------------------------------- peers -- */

  const openConfig = async (peer: Peer) => {
    setConfigPeer(peer);
    setQrCode(null);
    setConfigText(null);
    try {
      const [qr, text] = await Promise.all([
        api.get<{ qrCode: string }>(`/api/peers/${peer.id}/qrcode`),
        api.getText(`/api/peers/${peer.id}/config`),
      ]);
      setQrCode(qr.qrCode);
      setConfigText(text);
    } catch (err) {
      setConfigPeer(null);
      reportError(err);
    }
  };

  const handleCreatePeer = async (name: string, protocol: Protocol) => {
    setError(null);
    setBusy(true);
    try {
      const created = await api.post<Peer>('/api/peers', { name, protocol });
      setCreateOpen(false);
      await loadPeers();
      // Drop straight into the config so the device can be set up right away.
      void openConfig(created);
    } catch (err) {
      reportError(err);
    } finally {
      setBusy(false);
    }
  };

  const handleTogglePeer = async (peer: Peer) => {
    try {
      await api.put(`/api/peers/${peer.id}`, {
        status: peer.status === 'enabled' ? 'disabled' : 'enabled',
      });
      await loadPeers();
    } catch (err) {
      reportError(err);
    }
  };

  // Optimistic: the click lands mid-call, the segment must answer at once.
  const handleLagPeer = async (peer: Peer, level: LagLevel) => {
    setPeers((list) => list.map((p) => (p.id === peer.id ? { ...p, lag: level } : p)));
    try {
      await api.put(`/api/peers/${peer.id}/lag`, { level });
    } catch (err) {
      reportError(err);
    }
    await loadPeers();
  };

  const handleDeletePeer = (peer: Peer) => {
    setConfirmRequest({
      title: t('device.deleteTitle'),
      message: t('device.deleteConfirm', { name: peer.name }),
      confirmLabel: t('action.delete'),
      onConfirm: async () => {
        try {
          await api.del(`/api/peers/${peer.id}`);
          await loadPeers();
        } catch (err) {
          reportError(err);
        }
      },
    });
  };

  /* -------------------------------------------------------------- users -- */

  const handleUserStatus = async (userId: string, status: AccountStatus) => {
    try {
      await api.put(`/api/admin/users/${userId}`, { status });
      await Promise.all([loadUsers(), loadPeers()]);
    } catch (err) {
      reportError(err);
    }
  };

  const handleDeleteUser = (target: UserProfile) => {
    setConfirmRequest({
      title: t('users.deleteTitle'),
      message: t('users.deleteConfirm', { name: target.username }),
      confirmLabel: t('action.delete'),
      onConfirm: async () => {
        try {
          await api.del(`/api/admin/users/${target.id}`);
          await Promise.all([loadUsers(), loadPeers()]);
        } catch (err) {
          reportError(err);
        }
      },
    });
  };

  /* ----------------------------------------------------------- settings -- */

  const handleSaveSettings = async (event: React.FormEvent) => {
    event.preventDefault();
    setError(null);
    setNotice(null);
    setBusy(true);
    try {
      const data = await api.put<{ message: string }>('/api/settings', settings);
      setNotice(tServer(data.message));
      await loadSettings();
    } catch (err) {
      reportError(err);
    } finally {
      setBusy(false);
    }
  };

  /* ------------------------------------------------------------- render -- */

  if (user === undefined) {
    return (
      <div className="center-note">
        <Brand large />
        <span style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
          <Spinner size={15} />
          {t('auth.authorizing')}
        </span>
      </div>
    );
  }

  if (user === null) {
    return <SignIn ssoError={ssoError} onSignedIn={setUser} />;
  }

  if (user.status !== 'approved') {
    return <PendingScreen username={user.username} onSignOut={signOut} />;
  }

  const isAdmin = user.role === 'admin';
  const pendingUsers = users.filter((candidate) => candidate.status === 'pending').length;

  return (
    <div className="shell">
      <TopBar user={user} refreshing={refreshing} onRefresh={loadAll} onSignOut={signOut} />

      <main className="page">
        <StatsRow peers={peers} status={serverStatus} />

        <div className="tabs" role="tablist">
          <Tab id="devices" active={activeTab} onSelect={setActiveTab} label={t('tab.devices')} />
          {isAdmin && (
            <>
              <Tab
                id="users"
                active={activeTab}
                onSelect={setActiveTab}
                label={t('tab.users')}
                count={pendingUsers}
              />
              <Tab id="settings" active={activeTab} onSelect={setActiveTab} label={t('tab.settings')} />
            </>
          )}
        </div>

        {activeTab === 'devices' && (
          <DevicesTab
            peers={peers}
            user={user}
            loaded={dataLoaded}
            onCreate={() => setCreateOpen(true)}
            onShowConfig={openConfig}
            onToggle={handleTogglePeer}
            onLag={handleLagPeer}
            onDelete={handleDeletePeer}
          />
        )}

        {activeTab === 'users' && isAdmin && (
          <UsersTab
            users={users}
            currentUser={user}
            onSetStatus={handleUserStatus}
            onDelete={handleDeleteUser}
          />
        )}

        {activeTab === 'settings' && isAdmin && (
          <SettingsTab
            settings={settings}
            status={serverStatus}
            saving={busy}
            error={error}
            notice={notice}
            onChange={setSettings}
            onSubmit={handleSaveSettings}
          />
        )}
      </main>

      <NewDeviceDialog
        open={createOpen}
        loading={busy}
        error={createOpen ? error : null}
        onClose={() => setCreateOpen(false)}
        onCreate={handleCreatePeer}
      />

      <ConfigDialog
        peer={configPeer}
        qrCode={qrCode}
        configText={configText}
        onClose={() => setConfigPeer(null)}
      />

      <ConfirmDialog request={confirmRequest} onClose={() => setConfirmRequest(null)} />
    </div>
  );
}

function Tab({
  id,
  active,
  label,
  count,
  onSelect,
}: {
  id: TabKey;
  active: TabKey;
  label: string;
  count?: number;
  onSelect: (tab: TabKey) => void;
}) {
  return (
    <button
      type="button"
      role="tab"
      className="tab"
      aria-selected={active === id}
      onClick={() => onSelect(id)}
    >
      {label}
      {Boolean(count) && <span className="tab-count">{count}</span>}
    </button>
  );
}
