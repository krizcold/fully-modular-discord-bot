// The build the server serves now, read from build-info.js; null when the file names none. Throws while the server is down.
async function readServedBuild() {
  const res = await fetch('/build-info.js?_=' + Date.now(), { cache: 'no-store' });
  if (!res.ok) throw new Error('build-info.js HTTP ' + res.status);
  const text = await res.text();
  const start = text.indexOf('{');
  if (start < 0) return null;
  try {
    const build = JSON.parse(text.slice(start, text.lastIndexOf('}') + 1));
    return build && build.buildId ? build : null;
  } catch (_) {
    return null;
  }
}

// The Update tab's message and running watch live here, so a tab switch (unmount) does not lose the outcome.
const updateWatch = { message: null, stop: null, starts: 0, listeners: new Set() };

function publishUpdateMessage(message) {
  updateWatch.message = message;
  updateWatch.listeners.forEach(listener => listener(message));
}

// After an update request: asks the bot every 5 s where the update stands, and shows the manager's text at its end.
// A swap restarts the server this page talks to, so a failed call is not an end; 5 minutes without an answer are.
function watchUpdate(api, { updateId, since, pressedAt }, note) {
  if (updateWatch.stop) updateWatch.stop();
  updateWatch.starts++;
  const url = () => {
    const query = new URLSearchParams({
      ...(updateId ? { id: updateId } : {}),
      ...(since ? { since: String(since) } : {}),
      ...(pressedAt ? { ago: String(Date.now() - pressedAt) } : {}),
    }).toString();
    return '/update/progress' + (query ? '?' + query : '');
  };
  let answeredAt = Date.now();
  let unusable = null;
  let timer = null;
  let stopped = false;
  let shownText = null;
  const show = (type, text, reload) => {
    if (text === shownText) return;
    shownText = text;
    publishUpdateMessage({ type, text, note, ...(reload ? { reload } : {}) });
  };
  const read = async () => {
    const progress = await Promise.race([
      api.get(url()).catch(error => (error.signIn ? { signInEnded: true } : null)),
      new Promise(resolve => setTimeout(() => resolve(null), 20000)),
    ]);
    if (stopped) return;
    if (progress && progress.signInEnded) {
      answeredAt = Date.now();
      show('info', "This page can't read how the update goes: your sign-in ended. Sign in again in a new tab, and this page shows it.");
      timer = setTimeout(read, 5000);
      return;
    }
    if (progress && progress.answered) unusable = progress.cause;
    if (progress && progress.success && progress.state !== 'no-answer') {
      answeredAt = Date.now();
      unusable = null;
      if (progress.state === 'running') {
        show('info', progress.text);
      } else {
        if (progress.text) show(progress.result === 'updated' ? 'success' : 'error', progress.text);
        updateWatch.stop = null;
        return;
      }
    } else if (Date.now() - answeredAt >= 5 * 60 * 1000) {
      const cause = unusable
        ? `the manager gave no usable answer for 5 minutes (${unusable}).`
        : `${progress ? 'the manager' : 'the bot'} has not answered for 5 minutes.`;
      show('error', `Can't confirm how the update ended: ${cause}`, !progress);
      updateWatch.stop = null;
      return;
    } else if (!progress) {
      show('info', 'The bot does not answer right now. This page keeps asking how the update went.');
    }
    timer = setTimeout(read, 5000);
  };
  timer = setTimeout(read, 5000);
  updateWatch.stop = () => { stopped = true; clearTimeout(timer); };
}

// Update Status Component: Three-button layout (System / Modules / Everything)
function UpdateStatus({ api, status, unread, onRefresh }) {
  const [loading, setLoading] = React.useState(false);
  const [checkResult, setCheckResult] = React.useState(null);
  const [actionMessage, setShownMessage] = React.useState(() => updateWatch.message);
  const setActionMessage = publishUpdateMessage;
  const [progressUnread, setProgressUnread] = React.useState(null); // why the first read of a running update failed

  const readProgress = () => {
    if (updateWatch.stop) return setProgressUnread(null);
    // An answer that comes after a watch started is older than what the watch tells.
    const starts = updateWatch.starts;
    api.get('/update/progress').then(progress => {
      if (!progress.success) throw new Error(progress.error || 'no reason given');
      if (progress.state === 'no-answer') throw new Error(progress.cause);
      setProgressUnread(null);
      if (progress.state !== 'running' || updateWatch.starts !== starts) return;
      publishUpdateMessage({ type: 'info', text: progress.text });
      watchUpdate(api, {});
    }).catch(error => { if (updateWatch.starts === starts) setProgressUnread(error.message); });
  };

  React.useEffect(() => {
    updateWatch.listeners.add(setShownMessage);
    setShownMessage(updateWatch.message);
    readProgress();
    return () => { updateWatch.listeners.delete(setShownMessage); };
  }, []);

  const clearCrashHistory = async () => {
    if (!confirm('Are you sure you want to clear crash history? This will also disable safe mode.')) {
      return;
    }
    setLoading(true);
    try {
      const res = await api.post('/update/clear-crash-history');
      if (res.success) {
        alert('Crash history cleared');
        onRefresh();
      }
    } catch (error) {
      alert(changeFailure(error, 'the crash history was cleared', 'Press Refresh Status to see the crash count.', 'Failed to clear crash history: ').text);
    } finally {
      setLoading(false);
    }
  };

  const checkForUpdates = async () => {
    setLoading(true);
    setActionMessage(null);
    try {
      const result = await api.post('/update/check-all');
      if (result.baseCode && result.modules) {
        setCheckResult(result);
      } else {
        setActionMessage({ type: 'error', text: result.error || 'Failed to check for updates' });
      }
    } catch (error) {
      setActionMessage({ type: 'error', text: 'Failed to check for updates: ' + error.message });
    } finally {
      setLoading(false);
    }
  };

  const requestSystemUpdate = async (note) => {
    const pressedAt = Date.now();
    let result;
    try {
      result = await api.post('/update/trigger');
    } catch (error) {
      if (!answerLost(error)) throw error;
      result = { outcome: 'unknown', pressedAt, error: "Can't confirm whether the update started: the bot did not answer." };
    }
    setActionMessage(result.success
      ? { type: 'info', text: result.message, note }
      : { type: 'error', text: result.error || 'Failed to trigger system update', note });
    if (result.outcome === 'accepted' || result.outcome === 'unknown') {
      setProgressUnread(null);
      watchUpdate(api, result, note);
    }
  };

  const triggerSystemUpdate = async () => {
    if (!confirm('This will pull the latest code and restart the bot. Continue?')) return;
    setLoading(true);
    setActionMessage(null);
    try {
      await requestSystemUpdate();
    } catch (error) {
      setActionMessage({ type: 'error', text: 'Failed to trigger system update: ' + error.message });
    } finally {
      setLoading(false);
    }
  };

  const triggerModuleUpdate = async () => {
    setLoading(true);
    setActionMessage(moduleUpdateCount > 1
      ? { type: 'info', text: `Updating ${moduleUpdateCount} modules. Their new files are stored first and compiled together, then each module is loaded in turn.` }
      : null);
    try {
      // Combined: download module files + hot-reload in one call
      const result = await api.post('/update/modules-and-reload');
      if (result.success) {
        const downloaded = result.download?.totalUpdated || 0;
        const reloaded = result.reload?.reloaded?.length || 0;
        setActionMessage({ type: 'success', text: `Updated ${downloaded} module(s), hot-reloaded ${reloaded}. ${result.note || 'No restart needed.'}` });
      } else {
        setActionMessage({ type: 'error', text: result.message || result.error || 'Failed to update modules' });
      }
      if (result.download) {
        const recheck = await api.post('/update/check-all').catch(() => null);
        if (recheck?.success) setCheckResult(recheck);
      }
    } catch (error) {
      setActionMessage({ type: 'error', text: changeFailure(error, 'the modules were updated', 'Press Check for Updates to see which updates are left.', 'Failed to update modules: ').text });
    } finally {
      setLoading(false);
    }
  };

  const triggerUpdateEverything = async () => {
    if (!confirm('This will update modules and then restart the bot with new system code. Continue?')) return;
    setLoading(true);
    setActionMessage(moduleUpdateCount > 1
      ? { type: 'info', text: `Updating ${moduleUpdateCount} modules. The system update is requested after them.` }
      : null);
    try {
      // Update modules first (download only; no hot-reload since we're restarting anyway)
      const modules = await api.post('/update/modules');
      // Then trigger system update (restart; modules will load fresh on boot)
      const modulesText = modules.message || modules.error;
      try {
        await requestSystemUpdate(modulesText);
      } catch (error) {
        setActionMessage({ type: 'error', text: 'The system update did not start: ' + error.message, note: modulesText });
      }
    } catch (error) {
      setActionMessage({ type: 'error', text: changeFailure(error, 'the modules were updated', 'The system update was not started. Press Check for Updates to see which updates are left.', 'Failed: ').text });
    } finally {
      setLoading(false);
    }
  };

  const formatTimestamp = (timestamp) => {
    const date = new Date(timestamp);
    return date.toLocaleString();
  };

  const hasSystemUpdate = checkResult?.baseCode?.hasUpdates === true;
  const moduleUpdateCount = checkResult?.modules?.updatesAvailable || 0;
  const hasModuleUpdates = moduleUpdateCount > 0;
  const modulesWithUpdates = checkResult?.modules?.updates?.filter(u => u.hasUpdate) || [];
  const baseChecked = checkResult?.baseCode?.checked === true;
  const moduleErrors = checkResult?.modules?.errors || [];
  const modulesChecked = checkResult?.modules?.checked === true && moduleErrors.length === 0;
  const managed = checkResult?.updaterType === 'managed';
  const systemBadge = !baseChecked
    ? 'Could not check'
    : hasSystemUpdate
      ? (checkResult.baseCode.commitsBehind ? `${checkResult.baseCode.commitsBehind} commits behind` : 'Update available')
      : 'Up to date';
  const moduleBadge = hasModuleUpdates
    ? `${checkResult.modules.updatesAvailable} update(s)`
    : !modulesChecked
      ? 'Could not check'
      : checkResult?.modules?.totalInstalled === 0 ? 'None installed' : 'Up to date';

  return (
    <div className="status-section">
      {/* Action message */}
      {actionMessage && (
        <div className={`action-message action-message-${actionMessage.type}`}>
          <span>{actionMessage.text}</span>
          {actionMessage.reload && (
            <button className="btn btn-secondary" style={{ marginLeft: '10px' }} onClick={() => window.location.reload()}>Reload</button>
          )}
          {actionMessage.note && <div>{actionMessage.note}</div>}
        </div>
      )}

      {/* Check + Refresh buttons */}
      <div className="update-actions">
        <button className="btn btn-primary" onClick={checkForUpdates} disabled={loading}
          style={disabledButtonStyle(loading)}>
          {loading ? 'Checking…' : 'Check for Updates'}
        </button>
        <button className="btn btn-secondary" onClick={onRefresh} disabled={loading}
          style={disabledButtonStyle(loading)}>
          {loading ? 'Refreshing…' : 'Refresh Status'}
        </button>
      </div>

      {unread && <ReadFailed text={`The update status could not be read: ${unread}`} onRetry={onRefresh} />}
      {progressUnread && !updateWatch.stop && <ReadFailed text={`Can't confirm whether an update is running: ${progressUnread}`} onRetry={readProgress} />}

      {/* Status grid */}
      {!status ? (unread ? null : <div>Loading status...</div>) : (
        <div className="status-grid">
          <div className="status-item">
            <strong>Bot Status:</strong>
            <span className={status.bot?.running ? 'status-running' : 'status-stopped'}>
              {status.bot?.running ? 'Running' : 'Stopped'}
            </span>
          </div>
          <div className="status-item">
            <strong>Safe Mode:</strong>
            <span className={status.safety?.safeMode ? 'status-warning' : 'status-ok'}>
              {status.safety?.safeMode ? 'Enabled' : 'Disabled'}
            </span>
          </div>
          <div className="status-item">
            <strong>Crash Count:</strong>
            <span>{status.safety?.crashHistory?.length || 0}</span>
          </div>
        </div>
      )}

      {/* Combined update check results */}
      {checkResult && (
        <div className="update-check-results">
          <h3>Update Status</h3>

          {/* System section */}
          <div className={`update-section ${hasSystemUpdate || !baseChecked ? 'has-updates' : 'up-to-date'}`}>
            <div className="update-section-header">
              <strong>System (Base Code)</strong>
              <span className={`update-badge ${hasSystemUpdate || !baseChecked ? 'badge-warning' : 'badge-ok'}`}>
                {systemBadge}
              </span>
            </div>
            {!baseChecked && <p className="update-note">Could not check: {checkResult.baseCode.error || 'no reason given'}</p>}
            {hasSystemUpdate && <p className="update-note">{managed ? 'Requires restart' : 'Applied by hand on a self-hosted bot: press Update System for the steps'}</p>}
          </div>

          {/* Modules section */}
          <div className={`update-section ${hasModuleUpdates || !modulesChecked ? 'has-updates' : 'up-to-date'}`}>
            <div className="update-section-header">
              <strong>Modules</strong>
              <span className={`update-badge ${hasModuleUpdates || !modulesChecked ? 'badge-warning' : 'badge-ok'}`}>
                {moduleBadge}
              </span>
            </div>
            {!checkResult.modules.checked && moduleErrors.length === 0 && <p className="update-note">Could not check modules</p>}
            {moduleErrors.map(e => (
              <p key={e.moduleName} className="update-note">
                {e.moduleName === '*' ? `Could not check modules: ${e.error}` : `Could not check ${e.moduleName}: ${e.error}`}
              </p>
            ))}
            {modulesWithUpdates.length > 0 && (
              <ul className="module-update-list">
                {modulesWithUpdates.map(mod => (
                  <li key={mod.moduleName}>
                    <span className="module-name">{mod.moduleName}</span>
                    <span className="module-versions">{mod.change || `${mod.installedVersion} → ${mod.availableVersion}`}</span>
                  </li>
                ))}
              </ul>
            )}
            {hasModuleUpdates && <p className="update-note">Hot-reload (no restart needed)</p>}
          </div>

          <p className="custom-modules-note">Custom modules (modulesDev/) are never affected by updates.</p>

          {/* Update action buttons */}
          <div className="update-action-buttons">
            <button
              className="btn btn-primary"
              onClick={triggerSystemUpdate}
              disabled={loading || !hasSystemUpdate}
              title={hasSystemUpdate ? (managed ? 'Ask the Bot Manager to rebuild and restart the bot' : 'Show the steps that apply the update by hand') : 'No system update available'}
            >
              Update System
            </button>
            <button
              className="btn btn-success"
              onClick={triggerModuleUpdate}
              disabled={loading || !hasModuleUpdates}
              title={hasModuleUpdates ? 'Update modules (no restart)' : 'No module updates available'}
            >
              Update Modules
            </button>
            <button
              className="btn btn-secondary"
              onClick={triggerUpdateEverything}
              disabled={loading || !(hasSystemUpdate && hasModuleUpdates)}
              title={hasSystemUpdate && hasModuleUpdates ? (managed ? 'Update modules then restart with new system code' : 'Update modules now; the system update is applied by hand (press Update System for the steps)') : 'Both system and module updates required'}
            >
              Update Everything
            </button>
          </div>
        </div>
      )}

      {/* Crash history */}
      {status?.safety?.crashHistory?.length > 0 && (
        <div className="crash-history">
          <h3>Recent Crashes</h3>
          <div className="crash-list">
            {status.safety.crashHistory.slice(-5).map((crash, i) => (
              <div key={i} className="crash-item">
                <span>{formatTimestamp(crash.timestamp)}</span>
                {crash.exitCode !== null && crash.exitCode !== undefined && <span>Exit Code: {crash.exitCode}</span>}
                {crash.signal && <span>Signal: {crash.signal}</span>}
              </div>
            ))}
          </div>
          <button
            className="btn btn-danger btn-sm"
            onClick={clearCrashHistory}
            disabled={loading}
          >
            Clear Crash History
          </button>
        </div>
      )}

      <style dangerouslySetInnerHTML={{__html: `
        .action-message {
          padding: 0.75rem 1rem;
          border-radius: 6px;
          margin-bottom: 1rem;
          font-size: 0.9rem;
        }
        .action-message-success {
          background: rgba(46, 204, 113, 0.15);
          border: 1px solid rgba(46, 204, 113, 0.3);
          color: #2ecc71;
        }
        .action-message-info {
          background: rgba(52, 152, 219, 0.15);
          border: 1px solid rgba(52, 152, 219, 0.3);
          color: #3498db;
        }
        .action-message-error {
          background: rgba(231, 76, 60, 0.15);
          border: 1px solid rgba(231, 76, 60, 0.3);
          color: #e74c3c;
        }
        .update-check-results {
          margin-top: 1rem;
        }
        .update-check-results h3 {
          margin: 0 0 0.75rem 0;
          color: #fff;
          font-size: 1rem;
        }
        .update-section {
          background: #1a1a1a;
          border-radius: 6px;
          padding: 0.75rem 1rem;
          margin-bottom: 0.5rem;
          border-left: 3px solid #444;
        }
        .update-section.has-updates {
          border-left-color: #e67e22;
        }
        .update-section.up-to-date {
          border-left-color: #2ecc71;
        }
        .update-section-header {
          display: flex;
          justify-content: space-between;
          align-items: center;
        }
        .update-badge {
          font-size: 0.8rem;
          padding: 0.15rem 0.5rem;
          border-radius: 10px;
        }
        .badge-warning {
          background: rgba(230, 126, 34, 0.2);
          color: #e67e22;
        }
        .badge-ok {
          background: rgba(46, 204, 113, 0.2);
          color: #2ecc71;
        }
        .update-note {
          margin: 0.25rem 0 0 0;
          font-size: 0.78rem;
          color: #888;
        }
        .module-update-list {
          list-style: none;
          padding: 0;
          margin: 0.5rem 0 0 0;
        }
        .module-update-list li {
          display: flex;
          justify-content: space-between;
          padding: 0.25rem 0;
          font-size: 0.85rem;
          color: #ccc;
        }
        .module-name {
          font-weight: 500;
        }
        .module-versions {
          color: #888;
          font-family: monospace;
          font-size: 0.8rem;
        }
        .custom-modules-note {
          font-size: 0.78rem;
          color: #666;
          margin: 0.5rem 0 1rem 0;
          font-style: italic;
        }
        .update-action-buttons {
          display: flex;
          gap: 0.5rem;
          flex-wrap: wrap;
        }
        .update-action-buttons .btn {
          flex: 1;
          min-width: 120px;
        }
        .btn-success {
          background: #2ecc71;
          color: #fff;
          border: none;
          padding: 0.5rem 1rem;
          border-radius: 4px;
          cursor: pointer;
        }
        .btn-success:hover:not(:disabled) {
          background: #27ae60;
        }
        .btn-success:disabled {
          opacity: 0.5;
          cursor: not-allowed;
        }
      `}} />
    </div>
  );
}
