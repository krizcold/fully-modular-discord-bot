// App Store Panel Component - Browse, install, and manage modules
var { useState, useEffect, useRef } = React;

function AppStorePanel({ status, configured, onStartBot, onRestartBot }) {
  const [view, setView] = useState('modules'); // 'modules', 'commands', 'repos', 'detail'
  const [modules, setModules] = useState([]);
  const [installed, setInstalled] = useState({});
  const [moduleFailures, setModuleFailures] = useState([]);
  const [restartWaits, setRestartWaits] = useState(false);
  // Until when a bot that just started may still be loading its modules; 0 when it is not.
  const [settlingUntil, setSettlingUntil] = useState(0);
  // What the bot said of an install that did not load as asked, by module, until it loads.
  const [installNotes, setInstallNotes] = useState({});
  const [repositories, setRepositories] = useState([]);
  const [tiers, setTiers] = useState({});
  const [selectedModule, setSelectedModule] = useState(null);
  const [loading, setLoading] = useState(true);
  const [unread, setUnread] = useState(null); // why the first read failed
  const [categoryFilter, setCategoryFilter] = useState('all');
  const [installJobs, setInstallJobs] = useState({}); // job id -> job
  const [, setOwnJobTick] = useState(0);
  const hasLoadedOnce = useRef(false);
  const jobEvents = useRef(0);

  useEffect(() => {
    loadData();
  }, []);

  useEffect(() => {
    const applyJob = (event, job) => {
      jobEvents.current++;
      setInstallJobs(prev => appStoreApplyJobEvent(prev, event, job));
    };
    const onPending = job => {
      applyJob('pending', job);
      noteInstall(job.moduleName, null);
    };
    const onRemove = job => applyJob('remove', job);
    const onCompleted = job => {
      applyJob('completed', job);
      loadData();
      if (job.kind === 'install') {
        if (job.skipped) return;
        const toast = appStoreInstallToast(job);
        if (job.loaded !== true) noteInstall(job.moduleName, toast.text);
        showToast(toast.text, toast.kind, toast.kind === 'success' ? undefined : { sticky: true });
      } else {
        if (job.skipped) return;
        if (job.message) showToast(job.message, job.unloaded === true ? 'success' : 'warning', job.unloaded === true ? undefined : { sticky: true });
        else if (job.unloaded === false) showToast(`${job.moduleName} uninstalled. Changes apply on next bot start.`, 'info');
        else showToast(`${job.moduleName} uninstalled.`, 'success');
      }
    };
    const onFailed = job => {
      applyJob('failed', job);
      const label = job.kind === 'install' ? 'Install' : 'Uninstall';
      showToast(`${label} failed for ${job.moduleName}: ${job.error || 'unknown error'}`, 'error');
    };

    const unsubs = [];
    for (const kind of ['install', 'uninstall']) {
      unsubs.push(wsClient.on(`appstore:${kind}:queued`, onPending));
      unsubs.push(wsClient.on(`appstore:${kind}:started`, onPending));
      unsubs.push(wsClient.on(`appstore:${kind}:cancelled`, onRemove));
      unsubs.push(wsClient.on(`appstore:${kind}:completed`, onCompleted));
      unsubs.push(wsClient.on(`appstore:${kind}:failed`, onFailed));
    }
    unsubs.push(wsClient.on('bot:startup', () => {
      setInstallNotes({});
      setSettlingUntil(Date.now() + 120000);
      loadData();
    }));
    // The jobs' events of the time without a connection are lost, so the queue is read again.
    let lost = false;
    unsubs.push(wsClient.on('_connection', ({ connected }) => {
      if (!connected) lost = true;
      else if (lost) {
        lost = false;
        loadData(true);
      }
    }));
    return () => unsubs.forEach(u => u && u());
  }, []);

  // A waiting version's row changes when the restarted bot has started it, minutes after 'bot:startup'; the bot loads
  // its modules after it too.
  const settling = settlingUntil > 0;
  // A bot that is still loading does not answer; its 'bot:startup' may have come while this page had no connection.
  const unanswered = !!status?.running && Object.values(installed).some(m => m.loaded === null && !m.filesMissing);
  useEffect(() => {
    if (!restartWaits && !settling && !unanswered) return;
    const t = setInterval(async () => {
      if (settling && Date.now() > settlingUntil) setSettlingUntil(0);
      try {
        const res = await api.get('/appstore/installed');
        showInstalled(res.modules, res);
      } catch { /* keep polling */ }
    }, 10000);
    return () => clearInterval(t);
  }, [restartWaits, settlingUntil, unanswered]);

  function showInstalled(list, res) {
    const installedArr = list || [];
    // Convert installed array to object keyed by module name
    const installedMap = Array.isArray(installedArr)
      ? installedArr.reduce((acc, m) => { acc[m.name] = m; return acc; }, {})
      : installedArr;
    setInstalled(installedMap);
    setInstallNotes(notes => Object.fromEntries(Object.entries(notes).filter(([name]) => installedMap[name]?.loaded !== true)));
    if (Object.values(installedMap).every(m => m.loaded === true || m.filesMissing)) setSettlingUntil(0);
    setModuleFailures(appStoreFailureLines(res.moduleFailures, res.moduleFailuresUnread));
    setRestartWaits(before => (typeof res.moduleFailuresUnread === 'string' ? before : (res.moduleFailures || []).some(f => f.waiting)));
  }

  function noteInstall(moduleName, text) {
    setInstallNotes(({ [moduleName]: _old, ...rest }) => (text ? { ...rest, [moduleName]: text } : rest));
  }

  async function loadData(readQueue = false) {
    try {
      if (!hasLoadedOnce.current) setLoading(true);
      const seen = jobEvents.current;
      const res = await api.get('/appstore/bundle');
      if (!res.success) throw new Error(res.error || 'no reason given');

      setModules(res.modules || []);
      showInstalled(res.installed, res);
      setRepositories(res.repositories || []);
      setTiers(res.tiers || {});

      // Hydrate queue only on first load and after a lost connection. WS events are authoritative otherwise;
      // overwriting with a stale HTTP snapshot would race-flip job states.
      if (!hasLoadedOnce.current || (readQueue && jobEvents.current === seen)) {
        setInstallJobs(appStoreJobsFromQueue(Array.isArray(res.installQueue) ? res.installQueue : []));
      } else if (readQueue) {
        loadData(true);
      }
      hasLoadedOnce.current = true;
      setUnread(null);
    } catch (err) {
      if (hasLoadedOnce.current) setError(err.message);
      else setUnread(err.message);
    } finally {
      setLoading(false);
    }
  }

  function showSuccess(message) {
    showToast(message, 'success');
  }
  function noteOwnJob(id) {
    appStoreOwnJobIds.add(id);
    setOwnJobTick(t => t + 1);
  }
  function setError(message) {
    if (message) showToast(message, 'error');
  }

  // Get unique categories
  const categories = ['all', ...new Set(modules.map(m => m.category || 'misc'))];

  // Filter modules
  const filteredModules = categoryFilter === 'all'
    ? modules
    : modules.filter(m => (m.category || 'misc') === categoryFilter);
  const unlisted = categoryFilter === 'all' ? appStoreUnlisted(installed, modules, repositories) : [];

  if (loading) {
    return <div className="loading">Loading App Store...</div>;
  }
  if (unread) {
    return (
      <div className="panel">
        <h2>App Store</h2>
        <ReadFailed text={`The App Store could not be read: ${unread}`} onRetry={() => loadData()} />
      </div>
    );
  }

  return (
    <div className="panel">
      {/* Navigation */}
      <div style={{ display: 'flex', flexWrap: 'wrap', gap: '10px', marginBottom: '20px' }}>
        <button
          className={`button ${view === 'modules' ? 'primary' : ''}`}
          onClick={() => { setView('modules'); setSelectedModule(null); }}
          style={{
            background: view === 'modules' ? 'linear-gradient(135deg, #5865F2, #4752C4)' : '#40444b',
            border: 'none'
          }}
        >
          Browse Modules
        </button>
        <button
          className={`button ${view === 'commands' ? 'primary' : ''}`}
          onClick={() => setView('commands')}
          style={{
            background: view === 'commands' ? 'linear-gradient(135deg, #5865F2, #4752C4)' : '#40444b',
            border: 'none'
          }}
        >
          Commands
        </button>
        <button
          className={`button ${view === 'repos' ? 'primary' : ''}`}
          onClick={() => setView('repos')}
          style={{
            background: view === 'repos' ? 'linear-gradient(135deg, #5865F2, #4752C4)' : '#40444b',
            border: 'none'
          }}
        >
          Repositories
        </button>
      </div>

      <AppStoreBotState
        status={status}
        configured={configured}
        installed={installed}
        settling={settling}
        onStart={onStartBot}
        onRestart={onRestartBot}
      />

      {moduleFailures.length > 0 && (
        <div style={{
          background: 'rgba(237, 66, 69, 0.15)',
          color: '#ed4245',
          border: '1px solid rgba(237, 66, 69, 0.3)',
          borderRadius: '4px',
          padding: '10px 15px',
          marginBottom: '20px'
        }}>
          {moduleFailures.map(line => <div key={line}>{line}</div>)}
        </div>
      )}

      {/* Module Detail View */}
      {view === 'detail' && selectedModule && (
        <ModuleDetailView
          module={selectedModule}
          installed={installed[selectedModule.name]}
          jobs={appStoreModuleJobs(installJobs, selectedModule.name)}
          ownJobIds={appStoreOwnJobIds}
          onJobQueued={noteOwnJob}
          settling={settling}
          installNote={installNotes[selectedModule.name]}
          showSuccess={showSuccess}
          setError={setError}
        />
      )}

      {/* Modules View */}
      {view === 'modules' && (
        <ModulesView
          modules={filteredModules}
          unlisted={unlisted}
          installed={installed}
          installJobs={installJobs}
          ownJobIds={appStoreOwnJobIds}
          onJobQueued={noteOwnJob}
          categories={categories}
          categoryFilter={categoryFilter}
          onCategoryChange={setCategoryFilter}
          onSelectModule={(m) => { setSelectedModule(m); setView('detail'); }}
          onModuleChanged={() => loadData()}
          repositories={repositories}
          tiers={tiers}
          settling={settling}
          installNotes={installNotes}
        />
      )}

      {/* Commands View */}
      {view === 'commands' && (
        <CommandsView showSuccess={showSuccess} setError={setError} />
      )}

      {/* Repositories View */}
      {view === 'repos' && (
        <RepositoriesView
          repositories={repositories}
          onRefresh={() => loadData()}
          showSuccess={showSuccess}
          setError={setError}
        />
      )}
    </div>
  );
}

const APP_STORE_BOX = { background: '#2a2a2a', borderRadius: '8px', padding: '12px 15px', marginBottom: '20px', display: 'flex', alignItems: 'center', gap: '15px' };

// Whether the bot runs and has loaded what is installed, with the start or restart that takes.
function AppStoreBotState({ status, configured, installed, settling, onStart, onRestart }) {
  if (!status) return null;
  if (!status.running) {
    return (
      <div style={APP_STORE_BOX}>
        <span style={{ flex: 1 }}>
          {configured === false
            ? "The bot is not running, so no module is loaded. Its Discord token and ids are not all set: the bot's owner sets them in the bot manager."
            : 'The bot is not running, so no module is loaded.'}
        </span>
        <button className="btn btn-success btn-sm" onClick={onStart} disabled={configured === false} style={disabledButtonStyle(configured === false)}>Start Bot</button>
      </div>
    );
  }
  const present = Object.values(installed).filter(m => !m.filesMissing && m.loaded !== true);
  if (present.length === 0) return null;
  const names = list => list.map(m => m.name).join(', ');
  if (settling) return <div style={APP_STORE_BOX}>{`The bot has started and is loading its modules. Not loaded yet: ${names(present)}.`}</div>;
  const waiting = present.filter(m => m.loaded === false);
  if (waiting.length === 0) return <div style={APP_STORE_BOX}>Can't confirm which modules are loaded: the bot did not answer.</div>;
  return (
    <div style={APP_STORE_BOX}>
      <span style={{ flex: 1 }}>
        {`Installed, but not loaded: ${names(waiting)}. Restart the bot to load ${waiting.length === 1 ? 'it' : 'them'}. A module that is still listed here after the restart failed to load, and the bot's log says why.`}
      </span>
      <button className="btn btn-primary btn-sm" onClick={onRestart}>Restart Bot</button>
    </div>
  );
}

/** A card's module for each installed one that no repository offers: only what the installed list holds of it. */
function appStoreUnlisted(installed, modules, repositories) {
  const listed = new Set(modules.map(m => m.name));
  return Object.values(installed).filter(m => !listed.has(m.name)).map(m => {
    const repo = repositories.find(r => r.id === m.installedFrom);
    const description = !repo ? 'The repository this module was installed from is no longer in the list, so it cannot be updated or installed again from here.'
      : repo.enabled === false ? `The repository this module was installed from, ${repo.name}, is turned off.`
      : modules.some(l => l.repoId === repo.id) ? `The module list this bot holds of ${repo.name}, the repository it was installed from, does not have this module. Refresh the repository under Repositories to read it again.`
      : `This bot holds no module of ${repo.name}, the repository it was installed from: it was not read yet, could not be read, or is empty. Refresh it under Repositories to read it.`;
    return { name: m.name, version: m.version, description, unlisted: true };
  });
}

/** The state line of a module's own page. */
function appStoreStateText(entry, settling, unlisted) {
  if (!entry) return 'Not installed.';
  if (entry.filesMissing) return unlisted ? 'Installed, but its files are missing.' : 'Installed, but its files are missing. Install it again; its data stays.';
  if (entry.loaded === true) return 'Installed and loaded.';
  if (settling) return 'Installed. The bot has started and has not loaded it yet.';
  if (entry.loaded === false) return 'Installed, but the bot has not loaded it. Restart the bot to load it.';
  return "Installed. Can't confirm whether it is loaded: the bot is not running or did not answer.";
}

// Modules View Component
function ModulesView({ modules, unlisted = [], installed, installJobs, ownJobIds, onJobQueued, categories, categoryFilter, onCategoryChange, onSelectModule, onModuleChanged, repositories, tiers, settling, installNotes = {} }) {
  const installedCount = Object.keys(installed).length;
  const [autoCleanup, setAutoCleanup] = useState(false);
  const [autoUpdate, setAutoUpdate] = useState(false);
  const [cleanupStatus, setCleanupStatus] = useState(null); // { running, success, error } from /appstore/config
  const [configLoaded, setConfigLoaded] = useState(false);
  const [configUnread, setConfigUnread] = useState(null); // why the switches could not be read
  const [moduleUpdates, setModuleUpdates] = useState(null); // { moduleName: ModuleUpdateCheck }
  const [checking, setChecking] = useState(false);
  const [updating, setUpdating] = useState(false);
  const [updatingCount, setUpdatingCount] = useState(0); // the updates offered when Update All was pressed

  useEffect(() => { loadConfig(); }, []);

  async function loadConfig() {
    try {
      const res = await api.get('/appstore/config');
      if (!res.success) throw new Error(res.error || 'no reason given');
      setAutoCleanup(!!res.autoCleanup);
      setAutoUpdate(res.autoUpdate === true);
      // Adopt only an in-flight run on load (survives refresh); stale
      // finished runs from earlier sessions are not worth a badge.
      if (res.cleanup?.running) setCleanupStatus(res.cleanup);
      setConfigLoaded(true);
      setConfigUnread(null);
    } catch (err) {
      setConfigUnread(err.message);
    }
  }

  useEffect(() => {
    if (!cleanupStatus?.running) return;
    const t = setInterval(async () => {
      try {
        const res = await api.get('/appstore/config');
        if (res.success && res.cleanup) setCleanupStatus(res.cleanup);
      } catch { /* keep polling */ }
    }, 2000);
    return () => clearInterval(t);
  }, [cleanupStatus?.running]);

  useEffect(() => {
    if (cleanupStatus && !cleanupStatus.running && cleanupStatus.success && !cleanupStatus.note) {
      const t = setTimeout(() => setCleanupStatus(null), 4000);
      return () => clearTimeout(t);
    }
  }, [cleanupStatus]);

  async function toggleCleanup() {
    const newVal = !autoCleanup;
    setAutoCleanup(newVal);
    try {
      const res = await api.put('/appstore/config', { autoCleanup: newVal });
      if (res.cleanupStarted) setCleanupStatus({ running: true, startedAt: Date.now() });
    } catch (err) {
      await switchFailed(err, 'Auto Cleanup', newVal, 'autoCleanup', setAutoCleanup);
    }
  }

  async function toggleAutoUpdate() {
    const newVal = !autoUpdate;
    setAutoUpdate(newVal);
    try {
      await api.put('/appstore/config', { autoUpdate: newVal });
    } catch (err) {
      await switchFailed(err, 'Auto-Update Modules', newVal, 'autoUpdate', setAutoUpdate);
    }
  }

  // The switch goes where the bot has it: a change whose answer was lost, or was an error, may be stored.
  async function switchFailed(err, label, wanted, key, set) {
    const now = err.signIn ? null : await api.get('/appstore/config').catch(() => null);
    set(now ? now[key] === true : !wanted);
    if (now?.cleanup?.running) setCleanupStatus(now.cleanup);
    if (!answerLost(err)) showToast(err.message, 'error');
    else {
      const shown = now ? 'The switch shows what the bot answered after that.' : 'The switch is back where it was; reload the page to see what is stored.';
      showToast(`Can't confirm whether ${label} was turned ${wanted ? 'on' : 'off'} (${err.message}). ${shown}`, 'warning', { sticky: true });
    }
  }

  async function checkModuleUpdates() {
    setChecking(true);
    try {
      const res = await api.post('/update/check-all');
      if (!res.modules?.updates) {
        showToast(res.error || 'The modules could not be checked for updates.', 'error');
        return;
      }
      const updateMap = {};
      for (const u of res.modules.updates) {
        if (u.hasUpdate) updateMap[u.moduleName] = u;
      }
      setModuleUpdates(updateMap);
      const unchecked = (res.modules.errors || []).map(e => (e.moduleName === '*' ? `Could not check the modules: ${e.error}` : `Could not check ${e.moduleName}: ${e.error}`));
      if (unchecked.length > 0) showToast(unchecked.join('. '), 'warning');
      else if (Object.keys(updateMap).length === 0) showToast('No module updates found.', 'info');
    } catch (err) {
      showToast(`The modules could not be checked for updates: ${err.message}`, 'error');
    } finally {
      setChecking(false);
    }
  }

  async function updateAllModules() {
    setUpdating(true);
    setUpdatingCount(updatesAvailable);
    try {
      const res = await api.post('/update/modules-and-reload');
      const updatedNames = (res.download?.updated || []).map(u => u.moduleName);
      if (updatedNames.length > 0) {
        setModuleUpdates(prev => {
          if (!prev) return prev;
          const next = { ...prev };
          for (const name of updatedNames) delete next[name];
          return next;
        });
        onModuleChanged();
      }
      if (!res.success || res.note) {
        showToast(res.message || res.error || 'Module update failed', 'warning', { sticky: true });
      }
    } catch (err) {
      showToast(changeFailure(err, 'the modules were updated', 'Press Check Updates to see which updates are left.').text, 'error', { sticky: true });
    } finally {
      setUpdating(false);
      setUpdatingCount(0);
    }
  }

  async function updateSingleModule(moduleName) {
    setUpdating(true);
    try {
      const res = await api.post(`/update/module-and-reload/${moduleName}`);
      if (res.success || res.download?.success) {
        setModuleUpdates(prev => {
          if (!prev) return prev;
          const next = { ...prev };
          delete next[moduleName];
          return next;
        });
        onModuleChanged();
      }
      if (!res.success || res.note) {
        showToast(res.message || res.error || 'Module update failed', 'warning', { sticky: true });
      }
    } catch (err) {
      showToast(changeFailure(err, `${moduleName} was updated`, 'Press Check Updates to see whether an update is left.').text, 'error', { sticky: true });
    } finally {
      setUpdating(false);
    }
  }

  const updatesAvailable = moduleUpdates ? Object.keys(moduleUpdates).length : 0;

  return (
    <div>
      <div style={{ display: 'flex', flexWrap: 'wrap', gap: '10px', justifyContent: 'space-between', alignItems: 'center', marginBottom: '20px' }}>
        <div>
          <h2 style={{ margin: 0 }}>App Store</h2>
          <p style={{ color: '#999', margin: '5px 0 0 0' }}>
            {modules.length} modules available | {installedCount} installed
            {updatesAvailable > 0 && <span style={{ color: '#e67e22', fontWeight: 600 }}> | {updatesAvailable} update{updatesAvailable !== 1 ? 's' : ''}</span>}
          </p>
          {updatingCount > 1 && (
            <p style={{ color: '#3498db', margin: '5px 0 0 0' }}>
              {`Updating ${updatingCount} modules. Their new files are stored first and compiled together, then each module is loaded in turn.`}
            </p>
          )}
        </div>

        <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: '15px' }}>
          {/* Config Toggles */}
          {configUnread && <ReadFailed text={`The App Store's switches could not be read: ${configUnread}`} onRetry={loadConfig} />}
          {configLoaded && (
            <>
              <div style={{ display: 'flex', alignItems: 'center', gap: '6px' }} title="When enabled, modules are periodically checked for updates and hot-reloaded automatically.">
                <span style={{ color: '#888', fontSize: '0.78rem' }}>Auto-Update Modules</span>
                <ToggleSwitch checked={autoUpdate} onChange={toggleAutoUpdate} />
              </div>
              <div style={{ display: 'flex', alignItems: 'center', gap: '6px' }} title="When enabled, the bot deletes the commands on Discord that it does not have itself, at each start, when it joins the server set as GUILD_ID, and when you turn this on. Keep disabled if several bots share one Discord application: each would delete the commands that only another one has. A command that an update, a reload or an uninstall of a module removes is deleted from Discord whether this is on or off, also for another bot of the same application that still has it, until that bot registers its commands again.">
                <span style={{ color: '#888', fontSize: '0.78rem' }}>Auto Cleanup</span>
                <ToggleSwitch checked={autoCleanup} onChange={toggleCleanup} />
                {cleanupStatus?.running && (
                  <span style={{ color: '#faa61a', fontSize: '0.75rem' }} title="Removing orphan commands from Discord; rate limits can make this take a while. Safe to leave or refresh this page.">
                    cleanup running...
                  </span>
                )}
                {cleanupStatus?.running && !autoCleanup && (
                  <span style={{ color: '#faa61a', fontSize: '0.75rem' }}>stops before its next deletion</span>
                )}
                {cleanupStatus && !cleanupStatus.running && cleanupStatus.success && cleanupStatus.note && (
                  <span style={{ color: '#faa61a', fontSize: '0.75rem' }} title={cleanupStatus.note}>{cleanupStatus.note}</span>
                )}
                {cleanupStatus && !cleanupStatus.running && cleanupStatus.success && !cleanupStatus.note && (
                  <span style={{ color: '#43b581', fontSize: '0.75rem' }}>cleanup done</span>
                )}
                {cleanupStatus && !cleanupStatus.running && cleanupStatus.error && (
                  <span style={{ color: '#f04747', fontSize: '0.75rem' }} title={cleanupStatus.error}>cleanup failed</span>
                )}
              </div>
            </>
          )}

          {/* Update buttons */}
          <button
            onClick={checkModuleUpdates}
            disabled={checking || updating}
            style={{
              background: '#5865F2', color: '#fff', border: 'none', padding: '5px 12px',
              borderRadius: '6px', fontSize: '0.78rem', cursor: checking ? 'wait' : 'pointer',
              opacity: checking || updating ? 0.6 : 1
            }}
          >{checking ? 'Checking...' : 'Check Updates'}</button>

          {updatesAvailable > 0 && (
            <button
              onClick={updateAllModules}
              disabled={updating}
              style={{
                background: '#2ecc71', color: '#fff', border: 'none', padding: '5px 12px',
                borderRadius: '6px', fontSize: '0.78rem', cursor: updating ? 'wait' : 'pointer',
                opacity: updating ? 0.6 : 1
              }}
            >{updating ? 'Updating...' : `Update All (${updatesAvailable})`}</button>
          )}

          {/* Category Filter */}
          <select
            value={categoryFilter}
            onChange={(e) => onCategoryChange(e.target.value)}
            style={{
              padding: '8px 15px',
              background: '#2a2a2a',
              border: '1px solid #444',
              borderRadius: '6px',
              color: '#e0e0e0',
              fontSize: '0.9rem'
            }}
          >
            {categories.map(cat => (
              <option key={cat} value={cat}>
                {cat === 'all' ? 'All Categories' : cat.charAt(0).toUpperCase() + cat.slice(1)}
              </option>
            ))}
          </select>
        </div>
      </div>

      {repositories.length === 0 ? (
        <div style={{
          textAlign: 'center',
          padding: '40px',
          background: '#2a2a2a',
          borderRadius: '8px',
          border: '1px dashed #555'
        }}>
          <h3 style={{ color: '#888' }}>No Repositories</h3>
          <p style={{ color: '#666' }}>{APP_STORE_REPOS_TEXT}</p>
        </div>
      ) : modules.length === 0 && unlisted.length === 0 ? (
        <div style={{
          textAlign: 'center',
          padding: '40px',
          background: '#2a2a2a',
          borderRadius: '8px'
        }}>
          <p style={{ color: '#888' }}>No modules available. Try refreshing repositories.</p>
        </div>
      ) : null}
      {modules.length + unlisted.length > 0 && (
        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(300px, 1fr))', gap: '15px', marginTop: repositories.length === 0 ? '15px' : 0 }}>
          {[...modules, ...unlisted].map(module => (
            <ModuleCard
              key={module.name}
              module={module}
              installed={!!installed[module.name]}
              installedEntry={installed[module.name] || null}
              jobs={appStoreModuleJobs(installJobs, module.name)}
              ownJobIds={ownJobIds}
              onJobQueued={onJobQueued}
              updateInfo={moduleUpdates?.[module.name] || null}
              onClick={() => onSelectModule(module)}
              onUpdate={() => updateSingleModule(module.name)}
              updating={updating}
              tiers={tiers}
              settling={settling}
              installNote={installNotes[module.name]}
            />
          ))}
        </div>
      )}
    </div>
  );
}

// Toggle switch helper
function ToggleSwitch({ checked, onChange }) {
  return (
    <label style={{ position: 'relative', display: 'inline-block', width: '36px', height: '20px', cursor: 'pointer', flexShrink: 0 }}>
      <input type="checkbox" checked={checked} onChange={onChange} style={{ display: 'none' }} />
      <span style={{
        position: 'absolute', top: 0, left: 0, right: 0, bottom: 0,
        background: checked ? '#3ba55d' : '#555', borderRadius: '10px', transition: '0.2s'
      }}>
        <span style={{
          position: 'absolute', left: checked ? '18px' : '2px', top: '2px',
          width: '16px', height: '16px', background: '#fff', borderRadius: '50%', transition: '0.2s'
        }}></span>
      </span>
    </label>
  );
}

// Module Card Component
function CommandsView({ showSuccess, setError }) {
  const [data, setData] = useState(null);
  const [notLoaded, setNotLoaded] = useState([]); // installed modules the bot has not loaded
  const [unread, setUnread] = useState(null); // what the last read did not give, and why
  const [loading, setLoading] = useState(true);
  const [expanded, setExpanded] = useState(new Set(['_internal']));

  useEffect(() => { loadComponents().finally(() => setLoading(false)); }, []);

  // The modules read, or null when the read failed.
  async function loadComponents() {
    try {
      const res = await api.get('/appstore/components');
      if (!res.success) throw new Error(res.error || 'no reason given');
      setData(res.modules);
      setNotLoaded(res.notLoaded || []);
      setUnread(res.modulesUnread || null);
      return res.modules;
    } catch (err) {
      setUnread(`The components could not be read: ${err.message}`);
      return null;
    }
  }

  async function toggleComponent(moduleName, type, name, currentEnabled) {
    const wanted = !currentEnabled ? 'enabled' : 'disabled';
    try {
      await api.put('/appstore/components', { module: moduleName, type, name, enabled: !currentEnabled });
    } catch (err) {
      const readAgain = answerLost(err) && await loadComponents();
      let look = 'This list could not be read again, so its switch shows the state from before. Press Try again to see what is stored.';
      if (readAgain) {
        look = readAgain.some(m => m.name === moduleName)
          ? 'This list was read again after that: its switch shows what is stored.'
          : `This list was read again after that, but without the parts of ${moduleName}, so it does not show what is stored.`;
      }
      showChangeFailure(err, `${name} was ${wanted}`, look);
      return;
    }
    showSuccess(`${name} ${wanted}`);
    await loadComponents();
    try {
      const answer = await api.get(`/appstore/components/switch?module=${encodeURIComponent(moduleName)}&type=${type}&name=${encodeURIComponent(name)}`);
      if (!answer.success) setError(answer.error);
      else if (answer.message) showSuccess(answer.message);
    } catch (err) {
      setError(`${name} is stored as ${wanted}. Can't confirm whether the running bot took that over: ${err.message}`);
    }
  }

  function toggleExpand(name) {
    setExpanded(prev => {
      const next = new Set(prev);
      if (next.has(name)) next.delete(name); else next.add(name);
      return next;
    });
  }

  if (loading) return <div className="loading">Loading components...</div>;
  const readFailed = unread && <ReadFailed text={unread} onRetry={loadComponents} />;
  if (!data) return readFailed;
  if (data.length === 0) return readFailed || <p style={{ color: '#888' }}>No components found. Components appear here after the bot starts.</p>;

  const totalCommands = data.reduce((sum, m) => sum + m.commands.length, 0);
  const totalEvents = data.reduce((sum, m) => sum + m.events.length, 0);
  const totalPanels = data.reduce((sum, m) => sum + m.panels.length, 0);

  return (
    <div>
      {readFailed}
      <div style={{ marginBottom: '15px', color: '#888', fontSize: '0.85rem' }}>
        {data.length} modules &middot; {totalCommands} commands &middot; {totalEvents} events &middot; {totalPanels} panels
      </div>
      {data.map(mod => {
        const isExpanded = expanded.has(mod.name);
        const componentCount = mod.commands.length + mod.events.length + mod.panels.length;
        if (componentCount === 0) return null;
        const isInternal = mod.name === '_internal';

        return (
          <div key={mod.name} style={{ background: '#2c2f33', borderRadius: '8px', marginBottom: '8px', overflow: 'hidden', border: isInternal ? '1px solid #3a3a3a' : 'none' }}>
            <div
              onClick={() => toggleExpand(mod.name)}
              style={{
                padding: '12px 16px', cursor: 'pointer', display: 'flex', justifyContent: 'space-between', alignItems: 'center',
                borderBottom: isExpanded ? '1px solid #444' : 'none'
              }}
            >
              <div style={{ display: 'flex', alignItems: 'center', gap: '10px' }}>
                <span style={{ color: '#fff', fontWeight: 600 }}>{mod.displayName}</span>
                <span style={{ color: isInternal ? '#5865F2' : '#666', fontSize: '0.75rem', background: isInternal ? 'rgba(88,101,242,0.15)' : 'transparent', padding: isInternal ? '1px 8px' : '0', borderRadius: '8px' }}>
                  {isInternal ? 'CORE' : mod.category}
                </span>
              </div>
              <div style={{ display: 'flex', gap: '10px', alignItems: 'center' }}>
                {mod.commands.length > 0 && <span style={{ color: '#2dd4a8', fontSize: '0.75rem' }}>{mod.commands.length} cmd</span>}
                {mod.events.length > 0 && <span style={{ color: '#5865F2', fontSize: '0.75rem' }}>{mod.events.length} evt</span>}
                {mod.panels.length > 0 && <span style={{ color: '#fbbf24', fontSize: '0.75rem' }}>{mod.panels.length} pnl</span>}
                <span style={{ color: '#666', fontSize: '0.8rem' }}>{isExpanded ? '▾' : '▸'}</span>
              </div>
            </div>

            {isExpanded && (
              <div style={{ padding: '12px 16px' }}>
                {mod.commands.length > 0 && (
                  <div style={{ marginBottom: '12px' }}>
                    <div style={{ color: '#2dd4a8', fontSize: '0.78rem', fontWeight: 600, marginBottom: '8px' }}>Commands</div>
                    {mod.commands.map(cmd => (
                      <div key={cmd.name} style={{ padding: '8px 0', borderBottom: '1px solid #3a3a3a' }}>
                        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                          <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
                            <span style={{ color: '#e0e0e0', fontFamily: 'monospace', fontSize: '0.88rem', fontWeight: 600 }}>/{cmd.name}</span>
                            {cmd.testOnly && <span style={{ color: '#fbbf24', fontSize: '0.68rem', background: 'rgba(251,191,36,0.12)', padding: '1px 6px', borderRadius: '6px' }}>TEST</span>}
                            {cmd.devOnly && <span style={{ color: '#ed4245', fontSize: '0.68rem', background: 'rgba(237,66,69,0.12)', padding: '1px 6px', borderRadius: '6px' }}>DEV</span>}
                          </div>
                          <ToggleSwitch checked={cmd.enabled} onChange={() => toggleComponent(mod.name, 'command', cmd.name, cmd.enabled)} />
                        </div>
                        {cmd.description && <div style={{ color: '#888', fontSize: '0.8rem', marginTop: '3px' }}>{cmd.description}</div>}
                        {cmd.options && cmd.options.length > 0 && (
                          <div style={{ marginTop: '6px', paddingLeft: '12px', borderLeft: '2px solid #3a3a3a' }}>
                            {cmd.options.map(opt => (
                              <div key={opt.name} style={{ display: 'flex', alignItems: 'baseline', gap: '6px', padding: '2px 0', fontSize: '0.78rem' }}>
                                <span style={{ color: '#2dd4a8', fontFamily: 'monospace' }}>{opt.name}</span>
                                <span style={{ color: '#555', fontSize: '0.7rem' }}>{opt.type}</span>
                                {opt.required && <span style={{ color: '#ed4245', fontSize: '0.68rem' }}>required</span>}
                                {opt.description && <span style={{ color: '#666' }}>- {opt.description}</span>}
                              </div>
                            ))}
                          </div>
                        )}
                      </div>
                    ))}
                  </div>
                )}

                {mod.events.length > 0 && (
                  <div style={{ marginBottom: '12px' }}>
                    <div style={{ color: '#5865F2', fontSize: '0.78rem', fontWeight: 600, marginBottom: '8px' }}>Events</div>
                    {mod.events.map(evt => (
                      <div key={evt.name} style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', padding: '8px 0', borderBottom: '1px solid #3a3a3a' }}>
                        <div>
                          <span style={{ color: '#e0e0e0', fontFamily: 'monospace', fontSize: '0.85rem' }}>{evt.name}</span>
                          {evt.handlerCount > 1 && <span style={{ color: '#666', marginLeft: '8px', fontSize: '0.72rem' }}>{evt.handlerCount} handlers</span>}
                          {evt.handlers && <div style={{ color: '#666', fontSize: '0.72rem', marginTop: '2px' }}>{evt.handlers.join(', ')}</div>}
                        </div>
                        <ToggleSwitch checked={evt.enabled} onChange={() => toggleComponent(mod.name, 'event', evt.name, evt.enabled)} />
                      </div>
                    ))}
                  </div>
                )}

                {mod.panels.length > 0 && (
                  <div>
                    <div style={{ color: '#fbbf24', fontSize: '0.78rem', fontWeight: 600, marginBottom: '8px' }}>Panels</div>
                    {mod.panels.map(panel => (
                      <div key={panel.id} style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', padding: '8px 0', borderBottom: '1px solid #3a3a3a' }}>
                        <div>
                          <span style={{ color: '#e0e0e0', fontSize: '0.85rem' }}>{panel.name}</span>
                          <span style={{ color: '#555', marginLeft: '8px', fontSize: '0.7rem', background: 'rgba(255,255,255,0.05)', padding: '1px 6px', borderRadius: '6px' }}>{panel.scope}</span>
                          {panel.description && <div style={{ color: '#666', fontSize: '0.72rem', marginTop: '2px' }}>{panel.description}</div>}
                        </div>
                        <ToggleSwitch checked={panel.enabled} onChange={() => toggleComponent(mod.name, 'panel', panel.id, panel.enabled)} />
                      </div>
                    ))}
                  </div>
                )}
              </div>
            )}
          </div>
        );
      })}
      {notLoaded.map(mod => (
        <div key={mod.name} style={{ background: '#2c2f33', borderRadius: '8px', marginBottom: '8px', padding: '12px 16px', display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '10px', flexWrap: 'wrap' }}>
          <span style={{ color: '#fff', fontWeight: 600 }}>{mod.displayName}</span>
          <span style={{ color: '#888', fontSize: '0.8rem' }}>{mod.filesMissing ? 'Installed, but its files are missing: nothing to switch' : 'Installed, but the bot has not loaded it: nothing to switch'}</span>
        </div>
      ))}
    </div>
  );
}

// Install and uninstall jobs this page queued; a failed uninstall started anywhere else gets no one-click Retry.
const appStoreOwnJobIds = new Set();

// A module can hold several jobs at once (an install running, an uninstall queued behind it), so jobs are keyed by
// id and an event touches only its own job. A newly queued job supersedes the module's failed ones.
function appStoreInstallToast(job) {
  // On a database bot the job carries the bot's own answer for anything but a plain load.
  if (job.message) return { text: job.message, kind: job.loaded === true && !job.partly ? 'success' : 'warning' };
  if (job.loaded !== false) return { text: `${job.moduleName} installed.`, kind: 'success' };
  if (job.loadError) return { text: `${job.moduleName} installed, but the bot did not load it: ${job.loadError}`, kind: 'warning' };
  return { text: `${job.moduleName} installed, but the bot could not confirm it loaded. Check the bot is running, or restart it to load the module.`, kind: 'warning' };
}

// On a database bot: one line per machine where a module's version failed to load or is not loaded yet, until
// a version loads there, or the cause when the machines' statuses could not be read.
function appStoreFailureLines(failures, unread) {
  if (typeof unread === 'string') return [`Can't read which machines failed to load a module (${unread}).`];
  if (!Array.isArray(failures)) return [];
  return failures.map(f => `${f.module} ${f.version} ${f.waiting ? `is not loaded on ${f.machine} yet` : `failed to load on ${f.machine}`}: ${f.error}`);
}

function appStoreApplyJobEvent(jobs, event, job) {
  const next = { ...jobs };
  if (event === 'pending') {
    for (const [id, j] of Object.entries(next)) {
      if (j.moduleName === job.moduleName && j.status === 'failed') delete next[id];
    }
    next[job.id] = job;
  } else if (event === 'failed') {
    next[job.id] = job;
  } else {
    delete next[job.id];
  }
  return next;
}

function appStoreJobsFromQueue(queue) {
  let jobs = {};
  for (const j of queue) {
    jobs = appStoreApplyJobEvent(jobs, 'pending', j);
    if (j.status !== 'queued' && j.status !== 'running' && j.status !== 'failed') jobs = appStoreApplyJobEvent(jobs, 'remove', j);
  }
  return jobs;
}

function appStoreModuleJobs(jobs, moduleName) {
  return Object.values(jobs || {}).filter(j => j.moduleName === moduleName).sort((a, b) => a.enqueuedAt - b.enqueuedAt);
}

function appStoreCurrentJob(moduleJobs) {
  return moduleJobs.find(j => j.status === 'running')
    || moduleJobs.find(j => j.status === 'queued')
    || moduleJobs.filter(j => j.status === 'failed').pop()
    || null;
}

// The server cancels the newest queued job of a kind, so only that job can offer Cancel.
function appStoreCancellable(moduleJobs, job) {
  if (job?.status !== 'queued') return false;
  return !moduleJobs.some(j => j.status === 'queued' && j.kind === job.kind && j.enqueuedAt > job.enqueuedAt);
}

function confirmModuleUninstall(module) {
  return confirm(`Uninstall ${module.displayName || module.name}? This removes the module's files, its saved credentials and its component settings.`);
}

function ModuleCard({ module, installed, installedEntry, jobs = [], ownJobIds, onJobQueued, updateInfo, onClick, onUpdate, updating, tiers, settling, installNote }) {
  const hasUpdate = !!updateInfo;
  const installJob = appStoreCurrentJob(jobs);
  const waitingJobs = jobs.filter(j => j !== installJob && j.status === 'queued');
  const jobKind = installJob?.kind || null;
  const jobStatus = installJob?.status || null;
  const failedElsewhere = jobStatus === 'failed' && jobKind === 'uninstall' && !ownJobIds?.has(installJob.id);
  const filesMissing = installed && installedEntry?.filesMissing === true;
  const needsRestart = installed && installedEntry && installedEntry.loaded === false && !filesMissing;
  const borderColor = hasUpdate ? '#e67e22' : needsRestart || filesMissing ? '#f5af19' : installed ? '#3ba55d' : jobStatus === 'running' ? '#5865F2' : jobStatus === 'queued' ? '#888' : jobStatus === 'failed' ? '#ed4245' : '#444';

  // Tier badge: shown when the module declares a tierRequirement. Resolves
  // the lowest-priority tier whose priority >= minPriority for a friendly
  // "Requires <Tier>+" label; falls back to "Tier <minPriority>+" when no
  // matching tier exists yet (e.g. the host hasn't created a high enough
  // tier for the gate to be satisfiable).
  const tr = module.tierRequirement;
  let tierBadgeLabel = null;
  if (tr && typeof tr.minPriority === 'number') {
    const candidates = Object.values(tiers || {})
      .filter(t => typeof t?.priority === 'number' && t.priority >= tr.minPriority)
      .sort((a, b) => a.priority - b.priority);
    const tierName = candidates[0]?.displayName;
    tierBadgeLabel = tierName ? `Requires ${tierName}+` : `Tier ${tr.minPriority}+`;
  }

  async function handleInstall(e) {
    e.stopPropagation();
    try {
      const res = await api.post(`/appstore/modules/${module.name}/install`, { repoId: module.repoId });
      if (res?.jobId) onJobQueued?.(res.jobId);
    } catch (err) {
      showChangeFailure(err, `${module.name} was queued for install`, 'Open this page in a new tab to see its state.');
    }
  }

  async function handleUninstall(e) {
    e.stopPropagation();
    if (!confirmModuleUninstall(module)) return;
    try {
      const res = await api.delete(`/appstore/modules/${module.name}`);
      if (res?.jobId) onJobQueued?.(res.jobId);
    } catch (err) {
      showChangeFailure(err, `${module.name} was queued for uninstall`, 'Open this page in a new tab to see its state.');
    }
  }

  async function handleCancel(e, kind = jobKind || 'install') {
    e.stopPropagation();
    try {
      await api.delete(`/appstore/modules/${module.name}/${kind}`);
    } catch (err) {
      showChangeFailure(err, `the ${kind} of ${module.name} was cancelled`, 'Open this page in a new tab to see its state.');
    }
  }

  return (
    <div
      onClick={onClick}
      style={{
        background: '#2c2f33',
        border: `${installed || hasUpdate ? '2px' : '1px'} solid ${borderColor}`,
        borderRadius: '10px',
        padding: '15px',
        cursor: 'pointer',
        transition: 'all 0.2s ease'
      }}
      onMouseEnter={(e) => e.currentTarget.style.transform = 'translateY(-2px)'}
      onMouseLeave={(e) => e.currentTarget.style.transform = 'translateY(0)'}
    >
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start' }}>
        <div>
          <h3 style={{ margin: '0 0 5px 0', color: '#fff' }}>
            {module.displayName || module.name}
          </h3>
          <div style={{ display: 'flex', flexWrap: 'wrap', gap: '5px', alignItems: 'center' }}>
            <span style={{
              fontSize: '0.75rem',
              color: '#888',
              background: '#1a1a1a',
              padding: '2px 8px',
              borderRadius: '10px'
            }}>
              {module.category || 'misc'}
            </span>
            {tierBadgeLabel && (
              <span
                title="This module is gated behind a premium tier on guilds that subscribe."
                style={{
                  fontSize: '0.72rem',
                  color: '#f5af19',
                  background: 'rgba(245, 175, 25, 0.12)',
                  border: '1px solid rgba(245, 175, 25, 0.35)',
                  padding: '2px 8px',
                  borderRadius: '10px',
                  fontWeight: 600,
                }}
              >
                ★ {tierBadgeLabel}
              </span>
            )}
          </div>
        </div>
        <div style={{ display: 'flex', flexWrap: 'wrap', justifyContent: 'flex-end', gap: '5px', alignItems: 'center' }}>
          {failedElsewhere && (
            <span
              title={installJob?.error || 'Uninstall failed'}
              style={{
                background: 'rgba(237, 66, 69, 0.15)',
                color: '#ed4245',
                border: '1px solid rgba(237, 66, 69, 0.3)',
                padding: '3px 8px',
                borderRadius: '4px',
                fontSize: '0.7rem'
              }}
            >Uninstall failed (started elsewhere)</span>
          )}
          {installJob && jobStatus === 'queued' ? (
            <>
              <span style={{
                background: 'rgba(136, 136, 136, 0.15)',
                color: '#aaa',
                border: '1px solid rgba(136, 136, 136, 0.3)',
                padding: '3px 8px',
                borderRadius: '4px',
                fontSize: '0.7rem'
              }}>Queued</span>
              {appStoreCancellable(jobs, installJob) && <button
                onClick={handleCancel}
                style={{
                  background: 'rgba(248, 113, 113, 0.15)',
                  color: '#f87171',
                  border: '1px solid rgba(248, 113, 113, 0.3)',
                  padding: '3px 8px',
                  borderRadius: '4px',
                  fontSize: '0.7rem',
                  cursor: 'pointer'
                }}
              >Cancel</button>}
            </>
          ) : installJob && jobStatus === 'running' ? (
            <span style={{
              background: jobKind === 'uninstall' ? 'rgba(237, 66, 69, 0.15)' : 'rgba(88, 101, 242, 0.15)',
              color: jobKind === 'uninstall' ? '#ed4245' : '#5865F2',
              border: jobKind === 'uninstall' ? '1px solid rgba(237, 66, 69, 0.3)' : '1px solid rgba(88, 101, 242, 0.3)',
              padding: '3px 8px',
              borderRadius: '4px',
              fontSize: '0.7rem'
            }}>{jobKind === 'uninstall' ? 'Uninstalling...' : 'Installing...'}</span>
          ) : installJob && jobStatus === 'failed' && !failedElsewhere && !(module.unlisted && jobKind === 'install') ? (
            <button
              onClick={jobKind === 'uninstall' ? handleUninstall : handleInstall}
              title={installJob?.error || (jobKind === 'uninstall' ? 'Uninstall failed' : 'Install failed')}
              style={{
                background: 'rgba(237, 66, 69, 0.15)',
                color: '#ed4245',
                border: '1px solid rgba(237, 66, 69, 0.3)',
                padding: '3px 8px',
                borderRadius: '4px',
                fontSize: '0.7rem',
                cursor: 'pointer'
              }}
            >{jobKind === 'uninstall' ? 'Retry uninstall' : 'Retry install'}</button>
          ) : installed ? (
            <>
              {filesMissing ? (
                <span
                  title={appStoreStateText(installedEntry, settling, module.unlisted)}
                  style={{
                    background: '#f5af19',
                    color: '#000',
                    padding: '3px 8px',
                    borderRadius: '4px',
                    fontSize: '0.7rem',
                    fontWeight: 'bold'
                  }}
                >FILES MISSING</span>
              ) : hasUpdate ? (
                <span style={{
                  background: '#e67e22',
                  color: '#fff',
                  padding: '3px 8px',
                  borderRadius: '4px',
                  fontSize: '0.7rem'
                }}>UPDATE</span>
              ) : needsRestart ? (
                <span
                  title={appStoreStateText(installedEntry, settling)}
                  style={{
                    background: '#f5af19',
                    color: '#000',
                    padding: '3px 8px',
                    borderRadius: '4px',
                    fontSize: '0.7rem',
                    fontWeight: 'bold'
                  }}
                >{settling ? 'NOT LOADED YET' : 'NEEDS RESTART'}</span>
              ) : (
                <span style={{
                  background: '#3ba55d',
                  color: '#fff',
                  padding: '3px 8px',
                  borderRadius: '4px',
                  fontSize: '0.7rem'
                }}>INSTALLED</span>
              )}
              {filesMissing && !module.unlisted && (
                <button
                  onClick={handleInstall}
                  style={{
                    background: 'rgba(45, 212, 168, 0.15)',
                    color: '#2dd4a8',
                    border: '1px solid rgba(45, 212, 168, 0.3)',
                    padding: '3px 8px',
                    borderRadius: '4px',
                    fontSize: '0.7rem',
                    cursor: 'pointer'
                  }}
                >Install</button>
              )}
              {hasUpdate && !filesMissing && (
                <button
                  onClick={(e) => { e.stopPropagation(); onUpdate && onUpdate(); }}
                  disabled={updating}
                  style={{
                    background: 'rgba(230, 126, 34, 0.15)',
                    color: '#e67e22',
                    border: '1px solid rgba(230, 126, 34, 0.3)',
                    padding: '3px 8px',
                    borderRadius: '4px',
                    fontSize: '0.7rem',
                    cursor: updating ? 'not-allowed' : 'pointer',
                    opacity: updating ? 0.5 : 1
                  }}
                >{updating ? '...' : 'Update'}</button>
              )}
              <button
                onClick={handleUninstall}
                style={{
                  background: 'rgba(248, 113, 113, 0.15)',
                  color: '#f87171',
                  border: '1px solid rgba(248, 113, 113, 0.3)',
                  padding: '3px 8px',
                  borderRadius: '4px',
                  fontSize: '0.7rem',
                  cursor: 'pointer'
                }}
              >Uninstall</button>
            </>
          ) : (
            <button
              onClick={handleInstall}
              style={{
                background: 'rgba(45, 212, 168, 0.15)',
                color: '#2dd4a8',
                border: '1px solid rgba(45, 212, 168, 0.3)',
                padding: '3px 8px',
                borderRadius: '4px',
                fontSize: '0.7rem',
                cursor: 'pointer'
              }}
            >Install</button>
          )}
          {waitingJobs.map(j => (
            <React.Fragment key={j.id}>
              <span style={{
                background: 'rgba(136, 136, 136, 0.15)',
                color: '#aaa',
                border: '1px solid rgba(136, 136, 136, 0.3)',
                padding: '3px 8px',
                borderRadius: '4px',
                fontSize: '0.7rem'
              }}>{`then ${j.kind} queued`}</span>
              {appStoreCancellable(jobs, j) && <button
                onClick={(e) => handleCancel(e, j.kind)}
                style={{
                  background: 'rgba(248, 113, 113, 0.15)',
                  color: '#f87171',
                  border: '1px solid rgba(248, 113, 113, 0.3)',
                  padding: '3px 8px',
                  borderRadius: '4px',
                  fontSize: '0.7rem',
                  cursor: 'pointer'
                }}
              >Cancel</button>}
            </React.Fragment>
          ))}
        </div>
      </div>

      <p style={{ color: '#aaa', margin: '10px 0', fontSize: '0.9rem', lineHeight: '1.4' }}>
        {module.description || 'No description available'}
      </p>

      {jobStatus === 'failed' && (
        <p style={{ color: '#ed4245', margin: '4px 0 0 0', fontSize: '0.75rem' }}>
          {`${jobKind === 'uninstall' ? 'Uninstall' : 'Install'} failed: ${installJob.error || 'no reason given'}`}
        </p>
      )}
      {installNote && (
        <p style={{ color: '#f5af19', margin: '4px 0 0 0', fontSize: '0.75rem' }}>{installNote}</p>
      )}

      {hasUpdate && (
        <p style={{ color: '#e67e22', margin: '4px 0 0 0', fontSize: '0.75rem' }}>
          {updateInfo.change || `${updateInfo.installedVersion} → ${updateInfo.availableVersion}${updateInfo.installedCommit && updateInfo.availableCommit ? ` (${updateInfo.installedCommit} → ${updateInfo.availableCommit})` : ''}`}
        </p>
      )}

      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginTop: '10px' }}>
        <span style={{ color: '#666', fontSize: '0.8rem' }}>v{module.version || '1.0.0'}</span>
        <span style={{ color: '#666', fontSize: '0.8rem' }}>by {module.author || 'Unknown'}</span>
      </div>
    </div>
  );
}

// Module Detail View Component
function ModuleDetailView({ module, installed, jobs = [], ownJobIds, onJobQueued, settling, installNote, showSuccess, setError }) {
  const [components, setComponents] = useState(null);
  const [componentsUnread, setComponentsUnread] = useState(null);
  const [componentReads, setComponentReads] = useState(0);
  const installJob = appStoreCurrentJob(jobs);
  const waitingJobs = jobs.filter(j => j !== installJob && j.status === 'queued');
  const jobKind = installJob?.kind || null;
  const jobStatus = installJob?.status || null;
  const failedElsewhere = jobStatus === 'failed' && jobKind === 'uninstall' && !ownJobIds?.has(installJob.id);

  // Fetch detailed module info (with components) on mount
  useEffect(() => {
    api.get(`/appstore/modules/${module.name}`)
      .then(res => {
        if (!res.success) throw new Error(res.error || 'no reason given');
        setComponentsUnread(null);
        if (res.module?.components) setComponents(res.module.components);
      })
      // For a module that no repository offers, the bot's 404 is the answer: it holds no listing of it.
      .catch(err => setComponentsUnread(module.unlisted && err.status === 404 ? null : err.message));
  }, [module.name, componentReads]);

  async function handleInstall() {
    try {
      setError(null);
      const res = await api.post(`/appstore/modules/${module.name}/install`, { repoId: module.repoId });
      if (res?.jobId) onJobQueued?.(res.jobId);
      if (res.success) {
        showSuccess(`${module.displayName || module.name} queued for install.`);
      }
    } catch (err) {
      showChangeFailure(err, `${module.name} was queued for install`, 'Open this page in a new tab to see its state.');
    }
  }

  async function handleCancel(kind = jobKind || 'install') {
    try {
      setError(null);
      await api.delete(`/appstore/modules/${module.name}/${kind}`);
    } catch (err) {
      showChangeFailure(err, `the ${kind} of ${module.name} was cancelled`, 'Open this page in a new tab to see its state.');
    }
  }

  async function handleUninstall() {
    if (!confirmModuleUninstall(module)) return;
    try {
      setError(null);
      const res = await api.delete(`/appstore/modules/${module.name}`);
      if (res?.jobId) onJobQueued?.(res.jobId);
      if (res.success) {
        showSuccess(`${module.displayName || module.name} queued for uninstall.`);
      }
    } catch (err) {
      showChangeFailure(err, `${module.name} was queued for uninstall`, 'Open this page in a new tab to see its state.');
    }
  }

  return (
    <div>
      <div style={{ background: '#2c2f33', borderRadius: '10px', padding: '25px' }}>
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', marginBottom: '20px' }}>
          <div>
            <h2 style={{ margin: '0 0 10px 0' }}>{module.displayName || module.name}</h2>
            <div style={{ display: 'flex', gap: '10px', alignItems: 'center' }}>
              <span style={{ color: '#888' }}>v{module.version || '1.0.0'}</span>
              <span style={{ color: '#666' }}>|</span>
              <span style={{ color: '#888' }}>by {module.author || 'Unknown'}</span>
              <span style={{ color: '#666' }}>|</span>
              <span style={{
                background: '#1a1a1a',
                padding: '2px 10px',
                borderRadius: '10px',
                fontSize: '0.85rem',
                color: '#aaa'
              }}>{module.category || 'misc'}</span>
            </div>
          </div>
        </div>

        <p style={{ color: '#ccc', lineHeight: '1.6', marginBottom: '25px' }}>
          {module.description || 'No description available'}
        </p>

        <p style={{ color: '#aaa', marginBottom: '25px' }}>
          {appStoreStateText(installed, settling, module.unlisted)}{installNote ? ` ${installNote}` : ''}
          {jobStatus === 'failed' && (
            <span style={{ display: 'block', color: '#ed4245' }}>
              {`${jobKind === 'uninstall' ? 'Uninstall' : 'Install'} failed: ${installJob.error || 'no reason given'}`}
            </span>
          )}
        </p>

        {componentsUnread && <ReadFailed text={`What this module includes could not be read: ${componentsUnread}`} onRetry={() => setComponentReads(n => n + 1)} />}

        {/* Components Included */}
        {components && (components.commands.length > 0 || components.events.length > 0 || components.panels.length > 0) && (
          <div style={{ marginBottom: '20px', padding: '15px', background: '#1a1a1a', borderRadius: '8px' }}>
            <h4 style={{ margin: '0 0 12px 0', color: '#888' }}>Included Components</h4>
            {components.commands.length > 0 && (
              <div style={{ marginBottom: '12px' }}>
                <span style={{ color: '#2dd4a8', fontSize: '0.8rem', fontWeight: 600 }}>Commands ({components.commands.length})</span>
                <div style={{ marginTop: '6px' }}>
                  {components.commands.map(c => (
                    <div key={typeof c === 'string' ? c : c.name} style={{ padding: '4px 0', borderBottom: '1px solid #2c2f33' }}>
                      <span style={{ color: '#ccc', fontFamily: 'monospace', fontSize: '0.82rem' }}>/{typeof c === 'string' ? c : c.name}</span>
                    </div>
                  ))}
                </div>
              </div>
            )}
            {components.events.length > 0 && (
              <div style={{ marginBottom: '12px' }}>
                <span style={{ color: '#5865F2', fontSize: '0.8rem', fontWeight: 600 }}>Events ({components.events.length})</span>
                <div style={{ marginTop: '6px' }}>
                  {components.events.map(e => (
                    <div key={typeof e === 'string' ? e : e.name} style={{ padding: '4px 0', borderBottom: '1px solid #2c2f33' }}>
                      <span style={{ color: '#ccc', fontSize: '0.82rem' }}>{typeof e === 'string' ? e : e.name}</span>
                    </div>
                  ))}
                </div>
              </div>
            )}
            {components.panels.length > 0 && (
              <div>
                <span style={{ color: '#fbbf24', fontSize: '0.8rem', fontWeight: 600 }}>Panels ({components.panels.length})</span>
                <div style={{ marginTop: '6px' }}>
                  {components.panels.map(p => (
                    <div key={typeof p === 'string' ? p : p.name} style={{ padding: '4px 0', borderBottom: '1px solid #2c2f33' }}>
                      <span style={{ color: '#ccc', fontSize: '0.82rem' }}>{typeof p === 'string' ? p : p.name}</span>
                    </div>
                  ))}
                </div>
              </div>
            )}
          </div>
        )}

        {/* Required Intents/Permissions */}
        {(module.requiredIntents?.length > 0 || module.requiredPermissions?.length > 0) && (
          <div style={{ marginBottom: '20px', padding: '15px', background: '#1a1a1a', borderRadius: '8px' }}>
            <h4 style={{ margin: '0 0 10px 0', color: '#888' }}>Requirements</h4>
            {module.requiredIntents?.length > 0 && (
              <div style={{ marginBottom: '10px' }}>
                <span style={{ color: '#666' }}>Intents: </span>
                <span style={{ color: '#aaa' }}>{module.requiredIntents.join(', ')}</span>
              </div>
            )}
            {module.requiredPermissions?.length > 0 && (
              <div>
                <span style={{ color: '#666' }}>Permissions: </span>
                <span style={{ color: '#aaa' }}>{module.requiredPermissions.join(', ')}</span>
              </div>
            )}
          </div>
        )}

        {/* Action Buttons */}
        <div style={{ display: 'flex', gap: '10px', flexWrap: 'wrap' }}>
          {failedElsewhere && (
            <span className="button" title={installJob?.error || 'Uninstall failed'} style={{ background: '#555', border: 'none', padding: '12px 25px', cursor: 'default' }}>
              Uninstall failed (started elsewhere)
            </span>
          )}
          {installJob && jobStatus === 'queued' ? (
            <>
              <span className="button" style={{ background: '#555', border: 'none', padding: '12px 25px', cursor: 'default' }}>
                Queued
              </span>
              {appStoreCancellable(jobs, installJob) && (
                <button
                  className="button"
                  onClick={() => handleCancel()}
                  style={{ background: '#ed4245', border: 'none', padding: '12px 25px' }}
                >
                  Cancel
                </button>
              )}
            </>
          ) : installJob && jobStatus === 'running' ? (
            <span className="button" style={{ background: jobKind === 'uninstall' ? '#ed4245' : '#5865F2', border: 'none', padding: '12px 25px', cursor: 'default' }}>
              {jobKind === 'uninstall' ? 'Uninstalling...' : 'Installing...'}
            </span>
          ) : installJob && jobStatus === 'failed' && !failedElsewhere && !(module.unlisted && jobKind === 'install') ? (
            <button
              className="button primary"
              onClick={jobKind === 'uninstall' ? handleUninstall : handleInstall}
              title={installJob?.error || (jobKind === 'uninstall' ? 'Uninstall failed' : 'Install failed')}
              style={{ background: '#ed4245', border: 'none', padding: '12px 25px' }}
            >
              {jobKind === 'uninstall' ? 'Retry Uninstall' : 'Retry Install'}
            </button>
          ) : installed ? (
            <>
              {installed.filesMissing && !module.unlisted && (
                <button
                  className="button primary"
                  onClick={handleInstall}
                  style={{
                    background: 'linear-gradient(135deg, #3ba55d, #2d7d46)',
                    border: 'none',
                    padding: '12px 25px'
                  }}
                >
                  Install Module
                </button>
              )}
              <button
                className="button"
                onClick={handleUninstall}
                style={{ background: '#ed4245', border: 'none', padding: '12px 25px' }}
              >
                Uninstall
              </button>
            </>
          ) : module.unlisted ? null : (
            <button
              className="button primary"
              onClick={handleInstall}
              style={{
                background: 'linear-gradient(135deg, #3ba55d, #2d7d46)',
                border: 'none',
                padding: '12px 25px'
              }}
            >
              Install Module
            </button>
          )}
          {waitingJobs.map(j => (
            <React.Fragment key={j.id}>
              <span className="button" style={{ background: '#555', border: 'none', padding: '12px 25px', cursor: 'default' }}>
                {`then ${j.kind} queued`}
              </span>
              {appStoreCancellable(jobs, j) && (
                <button
                  className="button"
                  onClick={() => handleCancel(j.kind)}
                  style={{ background: '#ed4245', border: 'none', padding: '12px 25px' }}
                >
                  Cancel
                </button>
              )}
            </React.Fragment>
          ))}
        </div>

        {module.apiCredentials && (
          <p style={{ color: '#888', marginTop: '20px' }}>
            This module uses keys of its own. The bot's owner sets them in the bot manager, under Bot settings, Module credentials.
          </p>
        )}
      </div>
    </div>
  );
}

const APP_STORE_REPOS_TEXT = "The bot's owner adds and removes repositories in the bot manager, under Bot settings, Module repositories.";

// Repositories View Component
function RepositoriesView({ repositories, onRefresh, showSuccess, setError }) {
  const [refreshing, setRefreshing] = useState({});

  async function handleRefreshRepo(repoId) {
    try {
      setRefreshing({ ...refreshing, [repoId]: true });
      setError(null);
      const res = await api.post(`/appstore/repos/${repoId}/refresh`);
      if (res.success) {
        showSuccess(`Found ${res.modules?.length || 0} modules`);
        onRefresh();
      }
    } catch (err) {
      showChangeFailure(err, 'the repository was refreshed', 'Open this page in a new tab: under Repositories it shows when the repository was last refreshed.');
    } finally {
      setRefreshing({ ...refreshing, [repoId]: false });
    }
  }

  return (
    <div>
      <div style={{ display: 'flex', flexWrap: 'wrap', gap: '10px', justifyContent: 'space-between', alignItems: 'center', marginBottom: '20px' }}>
        <div>
          <h2 style={{ margin: 0 }}>Repositories</h2>
          <p style={{ color: '#999', margin: '5px 0 0 0' }}>
            {APP_STORE_REPOS_TEXT}
          </p>
        </div>
      </div>

      {/* Repository List */}
      {repositories.length === 0 ? (
        <div style={{
          textAlign: 'center',
          padding: '40px',
          background: '#2a2a2a',
          borderRadius: '8px',
          border: '1px dashed #555'
        }}>
          <h3 style={{ color: '#888' }}>No Repositories</h3>
        </div>
      ) : (
        <div style={{ display: 'flex', flexDirection: 'column', gap: '10px' }}>
          {repositories.map(repo => (
            <div
              key={repo.id}
              style={{
                background: '#2c2f33',
                border: repo.enabled ? '1px solid #3ba55d' : '1px solid #555',
                borderRadius: '8px',
                padding: '15px'
              }}
            >
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                <div>
                  <h4 style={{ margin: '0 0 5px 0', color: '#fff' }}>{repo.name}</h4>
                  <p style={{ margin: 0, color: '#888', fontSize: '0.85rem' }}>{repo.url}</p>
                  {repo.lastRefreshed && (
                    <p style={{ margin: '5px 0 0 0', color: '#666', fontSize: '0.8rem' }}>
                      Last refreshed: {new Date(repo.lastRefreshed).toLocaleString()}
                    </p>
                  )}
                </div>
                <div style={{ display: 'flex', gap: '10px' }}>
                  <button
                    className="button"
                    onClick={() => handleRefreshRepo(repo.id)}
                    disabled={refreshing[repo.id]}
                    style={{
                      background: refreshing[repo.id] ? '#555' : '#5865F2',
                      border: 'none',
                      padding: '8px 15px'
                    }}
                  >
                    {refreshing[repo.id] ? 'Refreshing...' : 'Refresh'}
                  </button>
                </div>
              </div>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
