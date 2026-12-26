var { useState, useEffect, useRef } = React;

// Top-level tabs that map 1:1 to a URL path. Order drives the tab strip; the first one opens by itself.
const APP_TABS = ['appstore', 'dashboard', 'panels', 'config', 'logs', 'usage', 'update', 'devmodules'];
const APP_TAB_LABELS = {
  appstore: 'App Store',
  dashboard: 'Dashboard',
  panels: 'Panels',
  config: 'Config',
  logs: 'Logs',
  usage: 'Usage',
  update: 'Update',
  devmodules: 'Dev Modules',
};

function tabFromPath(pathname) {
  // Pathname like "/config" -> "config". Empty and unknown paths open the first tab.
  const first = (pathname || '/').split('/').filter(Boolean)[0];
  return APP_TABS.includes(first) ? first : APP_TABS[0];
}

function pushTabUrl(tab) {
  // pushState updates the address bar without reloading. Preserve the
  // existing query string and hash fragment so navigation state survives.
  const url = `/${tab}${window.location.search}${window.location.hash}`;
  if (window.location.pathname !== `/${tab}`) {
    window.history.pushState({}, '', url);
  }
}

// What stands in place of the page until /api/site has answered once: the sign-in, or why the page could not load.
function AppFirstScreen({ error, onRetry }) {
  const signInText = error.signIn ? (error.body && error.body.error) || 'Sign in with Discord to use this page.' : null;
  return (
    <div className="card" style={{ maxWidth: '480px', margin: '60px auto', textAlign: 'center' }}>
      <h2>Discord Bot System Settings</h2>
      <p style={{ margin: '15px 0' }}>{signInText || `The page could not be loaded: ${error.message}`}</p>
      {signInText
        ? <a className="btn btn-primary" style={{ display: 'inline-block', textDecoration: 'none' }} href="/auth/discord">Sign in with Discord</a>
        : <button className="btn btn-primary" onClick={onRetry}>Try again</button>}
    </div>
  );
}

const CONTAINER_WAIT_MS = 3 * 60 * 1000;

// The header's line on the sign-in: who, until when, and Sign out; under it, that the live connection is down.
function AppSignIn({ signIn, liveDown, onSignOut }) {
  const { site, opener, ended } = signIn;
  const small = { padding: '2px 8px', fontSize: '0.75rem' };
  if (ended) {
    return (
      <div style={{ color: '#e0a040', fontSize: '0.75rem', marginTop: '6px' }}>
        {'Not signed in. '}
        <a href="/auth/discord" target="_blank" rel="noopener noreferrer" style={{ color: '#5865F2' }}>Sign in again in a new tab</a>
      </div>
    );
  }
  const until = new Date(site.endsAt);
  return (
    <div style={{ color: '#999', fontSize: '0.75rem', marginTop: '6px' }}>
      <span title={until.toLocaleString()}>{`Signed in as ${site.user.name} until ${until.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })} `}</span>
      {site.user.id !== opener.id && <span style={{ color: '#e0a040' }}>{`(this page was opened by ${opener.name}) `}</span>}
      <button className="btn btn-secondary" style={small} onClick={onSignOut}>Sign out</button>
      {liveDown && (
        <div style={{ color: '#e0a040', marginTop: '4px' }}>No live connection: the status and the logs may be out of date. Trying again.</div>
      )}
    </div>
  );
}

// Main App Component
function App() {
  const [activeTab, setActiveTabState] = useState(() => tabFromPath(window.location.pathname));
  const [status, setStatus] = useState(null);
  // { site, opener, ended } of utils/api.js. Once set it stays: an ended sign-in never takes the page away.
  const [signIn, setSignIn] = useState(null);
  const [firstError, setFirstError] = useState(null);
  const signInRef = useRef(null);
  const [logs, setLogs] = useState([]);
  const [loading, setLoading] = useState(false);
  const [containerRestarting, setContainerRestarting] = useState(false);
  const [newerBuild, setNewerBuild] = useState(null);
  const [liveDown, setLiveDown] = useState(false);
  // The header badge's alert: the newer of the bot status's and the Data backups section's last read.
  const [backupAlert, setBackupAlert] = useState(null);

  // Wrapper so every tab change (button clicks, programmatic switches)
  // updates the URL alongside the React state.
  const setActiveTab = (tab) => {
    setActiveTabState(tab);
    pushTabUrl(tab);
  };

  // Browser back/forward: re-derive active tab from the URL the browser
  // just restored. Doesn't pushState (would create a loop).
  useEffect(() => {
    const onPopState = () => setActiveTabState(tabFromPath(window.location.pathname));
    window.addEventListener('popstate', onPopState);
    return () => window.removeEventListener('popstate', onPopState);
  }, []);

  // Load initial data and set up WebSocket subscriptions
  useEffect(() => {
    const unsubscribeSignIn = api.onSignIn(news => {
      if (!news.site) return;
      const before = signInRef.current;
      signInRef.current = news;
      setSignIn(news);
      if (!news.ended && (!before || before.ended || before.site.csrfToken !== news.site.csrfToken)) wsClient.resume();
    });

    // Load initial data
    loadData();

    // Subscribe to WebSocket events for real-time updates
    const unsubscribeStatus = wsClient.on('bot:status', (data) => {
      console.log('[WebSocket] Bot status update:', data);
      setStatus(data);
    });

    const unsubscribeLog = wsClient.on('bot:log', (data) => {
      console.log('[WebSocket] New log:', data.line);
      setLogs((prevLogs) => {
        const newLogs = [...prevLogs, data.line];
        // Keep last 50 logs to match polling behavior
        return newLogs.slice(-50);
      });
    });

    const unsubscribeStartup = wsClient.on('bot:startup', (data) => {
      console.log('[WebSocket] Bot started:', data);
      setStatus(data);
      showToast('Bot started successfully!', 'success');
    });

    const unsubscribeShutdown = wsClient.on('bot:shutdown', (data) => {
      console.log('[WebSocket] Bot shutdown:', data);
      loadData(); // Reload to get updated status
    });

    const unsubscribeCrash = wsClient.on('bot:crash', (data) => {
      console.log('[WebSocket] Bot crashed:', data);
      showToast('Bot has crashed! Check logs for details.', 'error');
      loadData(); // Reload to get crash status
    });

    const unsubscribeConnection = wsClient.on('_connection', (data) => {
      console.log('[WebSocket] Connection status:', data.connected);
      setLiveDown(!data.connected);
      if (data.signInEnded) api.site().catch(() => {});
      if (data.connected) {
        // Clear stale messages and reload data when WebSocket reconnects
        loadData();
        readServedBuild()
          .then(build => setNewerBuild(build && build.buildId !== window.BOT_BUILD?.buildId ? build : null))
          .catch(() => {});
      }
    });

    // A tab that sends no request learns the end here when the live connection does not tell it.
    const endCheck = setInterval(() => {
      const now = signInRef.current;
      if (now && !now.ended && Date.now() >= now.site.endsAt) api.site().catch(() => {});
    }, 60000);

    // Cleanup subscriptions on unmount
    return () => {
      clearInterval(endCheck);
      unsubscribeSignIn();
      unsubscribeStatus();
      unsubscribeLog();
      unsubscribeStartup();
      unsubscribeShutdown();
      unsubscribeCrash();
      unsubscribeConnection();
    };
  }, []);

  useEffect(() => {
    setBackupAlert(status && status.backups ? status.backups.alert : null);
  }, [status]);

  async function loadData() {
    try {
      await api.site();
    } catch (err) {
      setFirstError(err);
      if (signInRef.current) showToast(err.message, 'error');
      return;
    }
    try {
      const [statusRes, logsRes] = await Promise.all([
        api.get('/bot/status'),
        api.get('/bot/logs?limit=50')
      ]);

      setStatus(statusRes.status);
      setLogs(logsRes.logs.current);
    } catch (err) {
      showToast(err.message, 'error');
    }
  }

  async function signOut() {
    if (!confirm('Sign out? What is not saved on this page is lost.')) return;
    try {
      await api.signOut();
    } catch (err) {
      if (!(err.signIn && err.body && err.body.code === 'signin')) {
        showToast(typeof err.status === 'number' ? err.message : `Can't confirm whether you were signed out: ${err.message}`, 'error');
        return;
      }
    }
    window.location.assign('/');
  }

  async function startBot() {
    try {
      setLoading(true);
      const res = await api.post('/bot/start');
      const waiting = res.success ? botDataFilesText(res) : null;
      if (waiting) {
        showToast(`The bot process started and is not running yet. ${waiting}.`, 'warning', { sticky: true });
        await loadData();
      } else if (res.success) {
        showToast('Bot started successfully!', 'success');
        await loadData();
      } else {
        showToast(res.error || 'Failed to start bot', 'error');
      }
    } catch (err) {
      showChangeFailure(err, 'the bot was started', 'Reload the page: its header says whether the bot is online.');
    } finally {
      setLoading(false);
    }
  }

  async function restartBot(skipConfirmation = false) {
    if (!skipConfirmation && !confirm('Restart the bot?')) return;
    try {
      setLoading(true);
      const res = await api.post('/bot/restart');
      if (!res.success) {
        showToast(res.error || 'Failed to restart bot', 'error');
      }
      // Don't call loadData() here; let WebSocket bot:startup event
      // drive the status update so BotControlPanel's restarting state works.
    } catch (err) {
      showChangeFailure(err, 'the bot was restarted', "Look at the bot's uptime on the Dashboard: a restart begins it anew.");
    } finally {
      setLoading(false);
    }
  }

  // The old process answers until it has stopped: only a new startedAt means that the restart happened.
  function waitForContainer(startedBefore) {
    showToast('Container restarting... page will reload when ready.', 'info', 15000);
    let triesLeft = CONTAINER_WAIT_MS / 3000;
    let oldAnswers = false;
    let done = false;
    const giveUp = text => {
      if (done) return;
      done = true;
      clearInterval(poll);
      setContainerRestarting(false);
      showToast(text, 'warning', { sticky: true });
    };
    const poll = setInterval(async () => {
      if (triesLeft-- === 0) {
        giveUp(`Can't confirm that the container restarted: after 3 minutes ${oldAnswers ? 'the site is still the one from before the request' : 'the site does not answer'}. Reload the page to see its state.`);
        return;
      }
      try {
        const { startedAt } = await api.get('/site');
        oldAnswers = startedAt === startedBefore;
        if (done || oldAnswers) return;
        done = true;
        clearInterval(poll);
        window.location.reload();
      } catch (err) {
        oldAnswers = false;
        if (err.signIn) giveUp("The restart was asked for, but this page can't read how it went: your sign-in ended. Sign in again in a new tab.");
      }
    }, 3000);
  }

  async function shutdownBot(emergency = false) {
    const msg = emergency
      ? 'This will restart the entire container (bot + Web-UI). You will briefly lose access. Are you sure?'
      : 'Are you sure you want to stop the bot? Web-UI will remain accessible.';
    if (!confirm(msg)) return;
    let startedBefore = null;
    try {
      setLoading(true);
      if (emergency) {
        setContainerRestarting(true);
        try {
          startedBefore = (await api.site()).startedAt;
        } catch (err) {
          // The request itself says in its own words that the sign-in ended.
          if (!err.signIn) {
            setContainerRestarting(false);
            showToast(`The container was not restarted, because the site could not be read first: ${err.message}`, 'error');
            return;
          }
          startedBefore = signInRef.current.site.startedAt;
        }
      }
      const res = await api.post('/bot/shutdown', { emergency });
      if (emergency) {
        waitForContainer(startedBefore);
      } else {
        showToast(res.message, 'success');
        await loadData();
      }
    } catch (err) {
      // An answer is a refusal: only a request whose answer was lost may have restarted the container.
      if (emergency && typeof err.status !== 'number') {
        waitForContainer(startedBefore);
      } else if (emergency) {
        setContainerRestarting(false);
        showToast(err.message, 'error');
      } else {
        showChangeFailure(err, 'the bot was stopped', 'Reload the page: its header says whether the bot is still online.');
      }
    } finally {
      setLoading(false);
    }
  }

  if (!signIn) {
    return firstError
      ? <AppFirstScreen error={firstError} onRetry={() => { setFirstError(null); loadData(); }} />
      : <div className="loading">Loading...</div>;
  }

  const configured = signIn.site.configured;

  return (
    <div>
      <div className="header">
        <span
          style={{ minWidth: '140px', paddingLeft: '20px', color: '#666', fontSize: '0.75rem', fontFamily: 'monospace', userSelect: 'text' }}
          title={window.BOT_BUILD ? `branch: ${window.BOT_BUILD.branch}\nbuild: ${window.BOT_BUILD.buildDate}\ncommit: ${window.BOT_BUILD.commit}` : 'running in dev mode'}
        >
          {window.BOT_BUILD ? `v${window.BOT_BUILD.version} · ${window.BOT_BUILD.commitShort}` : 'Development'}
          {newerBuild && (
            <span style={{ display: 'block', color: '#e0a040' }}>
              {`Now serving v${newerBuild.version} · ${newerBuild.commitShort}`}{' '}
              <button className="btn btn-secondary" style={{ padding: '2px 8px', fontSize: '0.75rem' }} onClick={() => window.location.reload()}>Reload</button>
            </span>
          )}
        </span>
        <h1 style={{ margin: '0', padding: '20px 0', color: '#a0a0a0', flex: 1, textAlign: 'center' }}>Discord Bot System Settings</h1>
        <span style={{ minWidth: '140px', paddingRight: '20px', textAlign: 'right' }}>
          {status && (
            <span className={`status-badge ${status.running ? 'running' : status.crashed ? 'crashed' : 'stopped'}`}>
              {status.running ? '● Online' : status.crashed ? '⚠ Crashed' : '○ Offline'}
            </span>
          )}
          {backupAlert && (
            <span className="status-badge crashed" style={{ marginLeft: '8px' }} title={backupAlert.text}>
              {backupAlert.case === 'test-failed' ? 'Backup test failed' : 'Backup failed'}
            </span>
          )}
          <AppSignIn signIn={signIn} liveDown={liveDown} onSignOut={signOut} />
        </span>
      </div>

      <div className="tabs">
        {APP_TABS.map(tab => (
          <button
            key={tab}
            className={`tab ${activeTab === tab ? 'active' : ''}`}
            onClick={() => setActiveTab(tab)}
          >
            {APP_TAB_LABELS[tab]}
          </button>
        ))}
      </div>

      <div className="tab-content">
        {activeTab === 'dashboard' && (
          <>
            {status && (
              <BotControlPanel
                status={status}
                onStart={startBot}
                onRestart={restartBot}
                onShutdown={shutdownBot}
                loading={loading}
                configured={configured}
                containerRestarting={containerRestarting}
              />
            )}
            <DataBackupsPanel api={api} onBackupAlert={setBackupAlert} />
            <OwnerMessagesSection />
          </>
        )}

        {activeTab === 'panels' && <PanelsPanel />}

        {activeTab === 'config' && <ConfigPanel />}

        {activeTab === 'logs' && <LogsPanel api={api} wsClient={wsClient} />}

        {activeTab === 'usage' && <UsagePanel api={api} wsClient={wsClient} />}

        {activeTab === 'update' && <UpdatePanel api={api} wsClient={wsClient} />}

        {activeTab === 'appstore' && <AppStorePanel status={status} configured={configured} onStartBot={startBot} onRestartBot={() => restartBot()} />}

        {activeTab === 'devmodules' && <PsDevWorkspace />}
      </div>
    </div>
  );
}

// Render
ReactDOM.render(<App />, document.getElementById('root'));
