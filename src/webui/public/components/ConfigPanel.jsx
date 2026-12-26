// A file's row key: data files are module-qualified, since two modules may
// each hold an x.json; config ids are unique.
function configFileKey(file) {
  return file.category === 'data' && file.moduleName ? `${file.moduleName}/${file.id}` : file.id;
}

function ConfigPanel() {
  const { useState, useEffect, useRef } = React;

  const [configFiles, setConfigFiles] = useState([]);
  const [selectedFile, setSelectedFile] = useState('config.json');
  const [selectedFileType, setSelectedFileType] = useState('config'); // 'config' or 'data'
  const [config, setConfig] = useState(null);
  const [configText, setConfigText] = useState('');
  const [backups, setBackups] = useState(null);
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  function setError(msg) { if (msg) showToast(msg, 'error'); }
  function setSuccess(msg) { if (msg) showToast(msg, 'success'); }
  const [jsonError, setJsonError] = useState(null);
  const [initialized, setInitialized] = useState(true);
  const [initMessage, setInitMessage] = useState('');
  const [guildContext, setGuildContext] = useState('system');
  const [guildContextOptions, setGuildContextOptions] = useState([]);
  const [booting, setBooting] = useState(true);
  const [listing, setListing] = useState(false);
  // The list load the file list came from ({ ctx, seq }), and the load the
  // editor content came from ({ fileKey, guildId, ctx, seq }): a Save or
  // Restore writes only to the file and guild its content was loaded from.
  const [filesStamp, setFilesStamp] = useState(null);
  const [loaded, setLoaded] = useState(null);
  const [loadFailed, setLoadFailed] = useState(null);
  // Why the last read of each failed: the file list, the open file, its backups, the servers, the deleted data.
  const [listFailed, setListFailed] = useState(null);
  const [backupsUnread, setBackupsUnread] = useState(null);
  const [serversUnread, setServersUnread] = useState(null);
  const [graveyardUnread, setGraveyardUnread] = useState(null);
  const seqRef = useRef(0);
  const latestList = useRef(null);
  const latestLoad = useRef(null);
  const latestBackups = useRef(null);
  // The selected guild's graveyard entries ("Deleted data"), and the read they came from.
  const [graveyard, setGraveyard] = useState({ guildId: null, entries: [] });
  const latestGraveyard = useRef(null);
  // The selection as of the last render, for answers that arrive later.
  const selRef = useRef({});
  selRef.current = { file: selectedFile, ctx: guildContext, type: selectedFileType };

  const guildIdOf = ctx => guildContextOptions.find(o => o.value === ctx)?.guildId || null;
  const findFile = (files, key) => files.find(f => configFileKey(f) === key);

  useEffect(() => {
    loadGuildContextOptions();
  }, []);

  // Not on guildContextOptions: servers read later must not take an open file, and what was typed in it, off the page.
  useEffect(() => {
    if (!booting) {
      // The previous context's list says nothing about this one.
      clearEditor();
      setConfigFiles([]);
      loadConfigFiles(guildContext);
    }
  }, [guildContext, booting]);

  // A new file list (a context switch, or the re-read after a save) or a new
  // selection reloads the selected file and its backups.
  useEffect(() => {
    if (!filesStamp || filesStamp.ctx !== guildContext) return;
    if (selectedFile) {
      loadConfig(selectedFile);
      loadBackups(selectedFile);
    }
  }, [selectedFile, filesStamp]);

  const dataGuildId = selectedFileType === 'data' ? guildIdOf(guildContext) : null;
  useEffect(() => {
    if (dataGuildId) loadGraveyard(dataGuildId);
    else {
      latestGraveyard.current = null;
      setGraveyard({ guildId: null, entries: [] });
      setGraveyardUnread(null);
    }
  }, [dataGuildId]);

  async function loadGraveyard(guildId) {
    const seq = ++seqRef.current;
    latestGraveyard.current = seq;
    setGraveyard(g => (g.guildId === guildId ? g : { guildId, entries: [] }));
    setGraveyardUnread(null);
    try {
      const res = await api.get(`/data/graveyard?guildId=${encodeURIComponent(guildId)}`);
      if (latestGraveyard.current !== seq) return;
      if (!res.success) throw new Error(res.error || 'no reason given');
      setGraveyard({ guildId, entries: Array.isArray(res.entries) ? res.entries : [] });
    } catch (err) {
      if (latestGraveyard.current !== seq) return;
      setGraveyard({ guildId, entries: [] });
      setGraveyardUnread(err.message);
    }
  }

  function clearEditor() {
    latestLoad.current = null;
    latestBackups.current = null;
    setLoaded(null);
    setConfig(null);
    setConfigText('');
    setJsonError(null);
    setBackups(null);
    setBackupsUnread(null);
    setLoading(false);
    setLoadFailed(null);
  }

  async function loadGuildContextOptions() {
    try {
      const res = await api.get('/site');
      if (res.guildIds) {
        const testGuildId = res.guildIds.GUILD_ID;
        const mainGuildId = res.guildIds.MAIN_GUILD_ID;

        const options = [];

        // System context (no guild)
        options.push({
          value: 'system',
          label: 'System Config',
          guildId: null
        });

        // Test guild
        if (testGuildId) {
          options.push({
            value: 'test',
            label: `Test Guild [${testGuildId}]`,
            guildId: testGuildId
          });
        }

        // Main guild (only if different from test)
        if (mainGuildId && mainGuildId !== testGuildId) {
          options.push({
            value: 'main',
            label: `Main Guild [${mainGuildId}]`,
            guildId: mainGuildId
          });
        }

        setGuildContextOptions(options);
        setServersUnread(null);

        // Default to system context
        setGuildContext('system');
        setBooting(false);
        return;
      }
      setServersUnread(res.error || 'no reason given');
    } catch (err) {
      setServersUnread(err.message);
    }
    // The guild ids are unknown: the system context still works.
    setGuildContextOptions([{ value: 'system', label: 'System Config', guildId: null }]);
    setGuildContext('system');
    setBooting(false);
  }

  // Each load takes a stamp and lands only while it is the latest of its kind,
  // so a late answer never replaces a newer one or lands under another file.
  async function loadConfigFiles(ctx) {
    const stamp = { ctx, seq: ++seqRef.current };
    latestList.current = stamp;
    setListing(true);
    setListFailed(null);
    // A failed list shows no file at all, so nothing stale stays on screen to save or delete.
    const failed = message => {
      setConfigFiles([]);
      clearEditor();
      setListFailed(message);
    };
    try {
      const guildId = guildIdOf(ctx);
      const res = await api.get(`/config/list${guildId ? `?guildId=${guildId}` : ''}`);
      if (latestList.current !== stamp) return null;
      if (res.success) {
        setConfigFiles(res.files);
        const selected = selRef.current.file;
        if (!selected || !findFile(res.files, selected)) {
          const first = res.files.find(f => f.category === selRef.current.type);
          setSelectedFile(first ? configFileKey(first) : null);
          if (!first) clearEditor();
        }
        setFilesStamp(stamp);
        return res.files;
      }
      failed(res.error || 'Failed to load config files');
    } catch (err) {
      if (latestList.current === stamp) failed(err.message);
    } finally {
      if (latestList.current === stamp) setListing(false);
    }
    return null;
  }

  async function loadConfig(fileKey) {
    const guildId = guildIdOf(guildContext);
    const stamp = { fileKey, guildId, ctx: guildContext, seq: ++seqRef.current };
    latestLoad.current = stamp;
    setLoaded(null);
    setConfig(null);
    setConfigText('');
    setJsonError(null);
    setLoadFailed(null);
    setLoading(true);
    try {
      const selectedInfo = findFile(configFiles, fileKey);
      const isDataFile = selectedInfo?.category === 'data';

      // Use different endpoint based on file type
      const endpoint = isDataFile
        ? `/config/data/get?file=${encodeURIComponent(fileKey)}${guildId ? `&guildId=${guildId}` : ''}`
        : `/config/get?file=${encodeURIComponent(fileKey)}${guildId ? `&guildId=${guildId}` : ''}`;

      const res = await api.get(endpoint);
      if (latestLoad.current !== stamp) return;

      if (res.success) {
        const content = isDataFile ? res.data : res.config;
        setConfig(content);
        setConfigText(JSON.stringify(content, null, 2));
        setInitialized(isDataFile ? res.exists !== false : res.initialized !== false);
        setInitMessage(res.message || '');
        if (res.notice) showToast(res.notice, 'warning');
        setLoaded(isDataFile ? { ...stamp, sha: res.sha } : { ...stamp, version: res.version });
      } else {
        setLoadFailed(res.error || 'no reason given');
      }
    } catch (err) {
      if (latestLoad.current !== stamp) return;
      setLoadFailed(err.message);
    } finally {
      if (latestLoad.current === stamp) setLoading(false);
    }
  }

  async function loadBackups(fileKey) {
    const guildId = guildIdOf(guildContext);
    const stamp = { fileKey, guildId, seq: ++seqRef.current };
    latestBackups.current = stamp;
    setBackups(null);
    setBackupsUnread(null);
    try {
      const category = findFile(configFiles, fileKey)?.category === 'data' ? 'data' : 'config';
      const res = await api.get(`/config/backups?file=${encodeURIComponent(fileKey)}${guildId ? `&guildId=${guildId}` : ''}&category=${category}`);
      if (latestBackups.current !== stamp) return;
      if (!res.success) throw new Error(res.error || 'no reason given');
      setBackups(res.backups);
    } catch (err) {
      if (latestBackups.current === stamp) setBackupsUnread(err.message);
    }
  }

  function handleConfigChange(text) {
    setConfigText(text);

    // Validate JSON
    try {
      JSON.parse(text);
      setJsonError(null);
    } catch (e) {
      setJsonError(e.message);
    }
  }

  // The loaded content's stamp when it belongs to the current selection, else null.
  function stampForSelection() {
    if (!loaded || loading || saving || listing) return null;
    if (loaded.fileKey !== selectedFile || loaded.ctx !== guildContext || loaded.guildId !== guildIdOf(guildContext)) return null;
    return loaded;
  }

  async function handleSave() {
    if (jsonError) {
      setError('Cannot save: JSON is invalid');
      return;
    }
    const stamp = stampForSelection();
    if (!stamp) {
      setError('Nothing was saved: the editor does not hold content loaded for this file and guild yet; wait for it to load, then save.');
      return;
    }

    try {
      setSaving(true);
      setError(null);
      setSuccess(null);

      const parsedConfig = JSON.parse(configText);
      const selectedInfo = findFile(configFiles, stamp.fileKey);
      const guildId = stamp.guildId;
      const isDataFile = selectedInfo?.category === 'data';

      // A guild's overrides are derived by the server from what it inherits; data files save as-is.
      let dataToSave = parsedConfig;
      if (!isDataFile && !guildId && selectedInfo?.moduleName && selectedInfo?.schema) {
        dataToSave = {};

        // Only include values that differ from schema defaults
        for (const [key, value] of Object.entries(parsedConfig)) {
          const defaultValue = selectedInfo.default?.[key];
          if (JSON.stringify(value) !== JSON.stringify(defaultValue)) {
            dataToSave[key] = value;
          }
        }

        // If all values are defaults, save empty object
        if (Object.keys(dataToSave).length === 0) {
          dataToSave = {};
        }
      }

      // Use different endpoint and payload based on file type
      const endpoint = isDataFile ? '/config/data/update' : '/config/update';
      const payload = isDataFile
        ? { file: stamp.fileKey, data: dataToSave, guildId, loadedSha: stamp.sha }
        : { file: stamp.fileKey, config: dataToSave, guildId, version: stamp.version, effective: !!guildId };

      const res = await api.post(endpoint, payload, 'save');

      if (res.success) {
        let message;
        if (isDataFile) {
          message = 'Data file saved successfully.';
        } else if (guildId && typeof res.storedKeys === 'number') {
          message = res.storedKeys === 0
            ? 'Guild config saved: no overrides stored, every value is inherited.'
            : `Guild config saved: ${res.storedKeys} override${res.storedKeys === 1 ? '' : 's'} stored.`;
        } else if (selectedInfo?.moduleName) {
          message = 'Module config saved (only overrides stored).';
        } else {
          message = 'Config saved successfully.';
        }
        const backupNote = res.backupCreated ? ' Backup created.' : '';
        setSuccess(res.pending ? `${isDataFile ? 'Data file' : 'Config'} accepted: ${res.message}${backupNote}` : message + backupNote);
        setInitialized(true);
        setInitMessage('');
        // The list re-read reloads the file and its backups as the server now holds them.
        await loadConfigFiles(stamp.ctx);
      } else {
        setError(res.error || 'Failed to save file');
      }
    } catch (err) {
      showChangeFailure(err, 'the file was saved', 'Open Config in a new tab to see what the file holds.');
    } finally {
      setSaving(false);
    }
  }

  async function handleRestore(filename) {
    const stamp = stampForSelection();
    if (!stamp) {
      setError('Nothing was restored: the file is not loaded for this guild yet; wait for it to load, then restore.');
      return;
    }
    if (!confirm(`Restore config from backup "${filename}"?`)) return;

    try {
      setSaving(true);
      setError(null);
      setSuccess(null);

      const res = await api.post('/config/restore', {
        file: stamp.fileKey,
        filename,
        guildId: stamp.guildId,
        category: findFile(configFiles, stamp.fileKey)?.category === 'data' ? 'data' : 'config'
      });

      if (res.success) {
        const backupNote = res.backupCreated ? ' The replaced version was backed up.' : '';
        setSuccess(res.pending ? `Restore accepted: ${res.message}${backupNote}` : `Config restored successfully.${backupNote}`);
        await loadConfigFiles(stamp.ctx);
      } else {
        setError(res.error || 'Failed to restore config');
      }
    } catch (err) {
      showChangeFailure(err, 'the backup was restored', 'Open Config in a new tab to see what the file holds.');
    } finally {
      setSaving(false);
    }
  }

  async function refreshAfterDelete() {
    // A file no longer listed gives way to the first of its kind.
    await loadConfigFiles(guildContext);
  }

  async function handleDeleteFile() {
    // Only the file and guild the editor loaded, as for a Save.
    const stamp = stampForSelection();
    if (!stamp || !stamp.guildId) {
      setError('Nothing was deleted: the file is not loaded for this guild yet; wait for it to load, then delete.');
      return;
    }
    const guildId = stamp.guildId;

    const selectedInfo = findFile(configFiles, stamp.fileKey);
    if (!confirm(`Delete data file "${selectedInfo?.name || stamp.fileKey}" for guild ${guildId}?`)) return;

    try {
      setSaving(true);
      const res = await api.post('/config/data/delete', { file: stamp.fileKey, guildId });
      if (res.success) {
        setSuccess(res.pending ? `Delete accepted: ${res.message}` : 'Data file deleted');
        await refreshAfterDelete();
      } else {
        setError(res.error || 'Failed to delete data file');
      }
    } catch (err) {
      showChangeFailure(err, 'the data file was deleted', 'Open Config in a new tab to see whether it is still there.');
    } finally {
      setSaving(false);
    }
  }

  async function handleDeleteGuildData() {
    const currentContext = guildContextOptions.find(o => o.value === guildContext);
    const guildId = currentContext?.guildId || null;
    if (!guildId) return;

    if (!confirm(`Delete ALL data for guild ${guildId}? This removes every data file stored for this guild. Deleted data is kept restorable for the graveyard's keep time (14 days by default) before it is permanently removed.`)) return;

    try {
      setSaving(true);
      const res = await api.post('/config/data/delete-guild', { guildId });
      if (res.success) {
        if (res.pending) setSuccess(`Delete accepted: ${res.message}`);
        else if (res.warning) showToast(`All data for this guild was deleted. ${res.warning}`, 'warning', { sticky: true });
        else setSuccess('All data for this guild was deleted');
        await Promise.all([loadGraveyard(guildId), refreshAfterDelete()]);
      } else {
        setError(res.error || 'Failed to delete guild data');
      }
    } catch (err) {
      showChangeFailure(err, "this guild's data was deleted", 'Open Config in a new tab: under Data Files of this guild, Deleted data lists what was deleted.');
    } finally {
      setSaving(false);
    }
  }

  // A plain restore first; the bot's live check under its row lock decides whether the guild has data to replace.
  async function handleRestoreEntry(guildId, entry) {
    const date = new Date(entry.retiredAt).toLocaleString();
    if (!confirm(`Restore the data of guild ${guildId} deleted on ${date}?`)) return;
    const listed = graveyard.guildId === guildId ? graveyard.entries.map(e => e.retiredAt).filter(ms => typeof ms === 'number') : [];
    const newest = listed.length > 0 ? Math.max(...listed) : undefined;
    let replace = false;
    try {
      setSaving(true);
      let step = await postRestore({ guildId, retiredAt: entry.retiredAt });
      if (step.next === 'confirm-replace') {
        if (!confirm(`Guild ${guildId} has data saved since that delete. Replace it with the data deleted on ${date}? The current data moves to this list as a new entry, kept for the graveyard's keep time (14 days by default); nothing is merged.`)) {
          showToast('Nothing was restored', 'info');
          return;
        }
        replace = true;
        step = await postRestore({ guildId, retiredAt: entry.retiredAt, replace: true });
      }
      if (step.next === 'done') {
        const done = restoreDoneText(entry.retiredAt, step.body);
        if (step.body.warning) showToast(`${done} ${step.body.warning}`, 'warning', { sticky: true });
        else setSuccess(done);
        await Promise.all([loadGraveyard(guildId), refreshAfterDelete()]);
      } else if (step.next === 'no-answer') {
        showToast(restoreNoAnswerText(guildId, entry.retiredAt, newest, replace, step.message), 'warning', { sticky: true });
        await Promise.all([loadGraveyard(guildId), refreshAfterDelete()]);
      } else if (step.next === 'error') {
        setError(step.message);
      }
    } finally {
      setSaving(false);
    }
  }

  async function postRestore(body) {
    try {
      const res = await api.post('/data/graveyard/restore', body);
      return { next: restoreNextStep(200, res), body: res, message: res.error };
    } catch (err) {
      return { next: restoreNextStep(answerLost(err) ? undefined : err.status, err.body), body: err.body, message: err.message };
    }
  }

  if (booting) {
    return <FirstLoadPlaceholder label="Loading config…" />;
  }

  const busy = loading || saving || listing;
  const selectedFileInfo = findFile(configFiles, selectedFile);
  // Backups and Restore only for a file whose content loaded for this selection.
  const showBackups = !loadFailed && !!loaded && loaded.fileKey === selectedFile && loaded.ctx === guildContext;
  const currentGuildId = guildContextOptions.find(o => o.value === guildContext)?.guildId || null;

  return (
    <div>
      <div className="card">
        <h2>⚙️ Config Editor</h2>
        <p style={{marginBottom: '15px', color: '#999'}}>
          Edit bot configuration files. Changes are automatically backed up.
        </p>

        {!initialized && initMessage && (
          <div style={{
            background: '#FAA61A',
            color: '#1a1a1a',
            padding: '12px',
            borderRadius: '5px',
            marginBottom: '15px',
            fontWeight: '600'
          }}>
            ℹ️ {initMessage}
          </div>
        )}

        {serversUnread && (
          <ReadFailed text={`The bot's servers could not be read, so only the system files can be opened here: ${serversUnread}`} onRetry={loadGuildContextOptions} />
        )}

        {/* Guild Context Selector */}
        {guildContextOptions.length > 1 && (
          <div className="form-group" style={{marginBottom: '20px'}}>
            <label>Guild Context</label>
            <select
              value={guildContext}
              onChange={e => setGuildContext(e.target.value)}
              disabled={busy}
              style={{
                width: '100%',
                padding: '10px',
                background: '#1a1a1a',
                border: '2px solid #5865F2',
                borderRadius: '5px',
                color: '#e0e0e0',
                fontSize: '1rem',
                cursor: 'pointer'
              }}
            >
              {guildContextOptions.map(opt => (
                <option key={opt.value} value={opt.value}>
                  {opt.label}
                </option>
              ))}
            </select>
          </div>
        )}

        {/* File Type Selector */}
        <div className="tabs" style={{ marginBottom: '10px' }}>
          <button
            className={`tab ${selectedFileType === 'config' ? 'active' : ''}`}
            disabled={busy}
            onClick={() => {
              setSelectedFileType('config');
              const configFile = configFiles.find(f => f.category === 'config');
              if (configFile) {
                setSelectedFile(configFileKey(configFile));
              } else {
                setSelectedFile(null);
                clearEditor();
                // A list that failed to load says so below; it never says the context has no files.
                if (!listFailed) setError('No config files available for this context');
              }
            }}
          >
            Config Files
          </button>
          <button
            className={`tab ${selectedFileType === 'data' ? 'active' : ''}`}
            disabled={busy}
            onClick={() => {
              setSelectedFileType('data');
              const dataFile = configFiles.find(f => f.category === 'data');
              if (dataFile) {
                setSelectedFile(configFileKey(dataFile));
              } else {
                setSelectedFile(null);
                clearEditor();
                if (!listFailed) setError('No data files available for this context');
              }
            }}
          >
            Data Files
          </button>
        </div>

        {/* Single Filtered Dropdown */}
        <div className="form-group" style={{marginBottom: '20px'}}>
          <label>{selectedFileType === 'config' ? 'Config Files' : 'Data Files'}</label>
          <select
            value={selectedFile || ''}
            onChange={e => setSelectedFile(e.target.value)}
            disabled={busy}
            style={{
              width: '100%',
              padding: '10px',
              background: '#1a1a1a',
              border: selectedFileType === 'data' ? '2px solid #3498DB' : '2px solid #5865F2',
              borderRadius: '5px',
              color: '#e0e0e0',
              fontSize: '1rem',
              cursor: 'pointer'
            }}
          >
            {configFiles.filter(f => f.category === selectedFileType).map(file => (
              <option key={configFileKey(file)} value={configFileKey(file)}>
                {file.name} {file.exists ? '✓' : '✗'}
              </option>
            ))}
          </select>
          {listFailed && (
            <ReadFailed
              text={`The file list for this context could not be loaded, so no file is shown for it: ${listFailed}`}
              label="Load the file list again"
              busy={busy}
              onRetry={() => loadConfigFiles(guildContext)}
            />
          )}
          {loadFailed && (
            <ReadFailed text={`The file could not be loaded: ${loadFailed}`} busy={busy} onRetry={() => { loadConfig(selectedFile); loadBackups(selectedFile); }} />
          )}
        </div>

        {selectedFileInfo && (
          <div style={{
            marginBottom: '15px',
            padding: '10px',
            background: '#1a1a1a',
            borderRadius: '4px',
            borderLeft: selectedFileInfo.category === 'data'
              ? '3px solid #3498DB'
              : selectedFileInfo.moduleName
              ? '3px solid #FAA61A'
              : '3px solid #5865F2'
          }}>
            <div style={{color: '#e0e0e0', fontSize: '0.95rem', marginBottom: '4px'}}>
              <strong>{selectedFileInfo.name}</strong>
              <span style={{
                marginLeft: '10px',
                padding: '2px 8px',
                background: selectedFileInfo.category === 'data' ? '#3498DB' : '#5865F2',
                color: '#fff',
                borderRadius: '3px',
                fontSize: '0.8rem',
                fontWeight: 'bold'
              }}>
                {selectedFileInfo.category === 'data' ? 'DATA' : 'CONFIG'}
              </span>
              {selectedFileInfo.moduleName && (
                <span style={{
                  marginLeft: '5px',
                  padding: '2px 8px',
                  background: '#FAA61A',
                  color: '#1a1a1a',
                  borderRadius: '3px',
                  fontSize: '0.8rem',
                  fontWeight: 'bold'
                }}>
                  Module: {selectedFileInfo.moduleName}
                </span>
              )}
            </div>
            <div style={{color: '#999', fontSize: '0.85rem'}}>
              {selectedFileInfo.description}
            </div>
            {selectedFileInfo.category === 'config' && !selectedFileInfo.exists && selectedFileInfo.schema && (
              <div style={{
                color: '#FAA61A',
                fontSize: '0.85rem',
                marginTop: '6px',
                fontStyle: 'italic'
              }}>
                📋 Using schema defaults - Save to create override file
              </div>
            )}
            {selectedFileInfo.category === 'data' && !selectedFileInfo.exists && selectedFileInfo.template && (
              <div style={{
                color: '#3498DB',
                fontSize: '0.85rem',
                marginTop: '6px',
                fontStyle: 'italic'
              }}>
                📋 Using template defaults - Save to create data file
              </div>
            )}
            <div style={{color: '#666', fontSize: '0.8rem', marginTop: '4px', fontFamily: 'monospace'}}>
              {selectedFileInfo.path}
            </div>
          </div>
        )}

        <div className="form-group">
          <label>Configuration (JSON)</label>
          <textarea
            value={configText}
            onChange={e => handleConfigChange(e.target.value)}
            readOnly={busy || !!loadFailed || !!listFailed}
            style={{
              width: '100%',
              minHeight: '400px',
              padding: '12px',
              background: '#1a1a1a',
              border: jsonError ? '2px solid #F04747' : '1px solid #444',
              borderRadius: '5px',
              color: '#e0e0e0',
              fontFamily: "'Courier New', Courier, monospace",
              fontSize: '0.9rem',
              resize: 'vertical'
            }}
          />
          {jsonError && (
            <small style={{color: '#F04747', display: 'block', marginTop: '5px'}}>
              ⚠️ JSON Error: {jsonError}
            </small>
          )}
        </div>

        <div style={{display: 'flex', gap: '10px', flexWrap: 'wrap'}}>
          <button
            onClick={handleSave}
            className="btn btn-primary"
            disabled={busy || !!jsonError || !showBackups}
            style={disabledButtonStyle(busy || !!jsonError || !showBackups)}
          >
            {saving ? 'Saving…' : '💾 Save Config'}
          </button>
          {currentGuildId && showBackups && selectedFileInfo?.category === 'data' && selectedFileInfo?.exists && (
            <button
              onClick={handleDeleteFile}
              className="btn btn-danger"
              disabled={busy}
              style={disabledButtonStyle(busy)}
            >
              🗑️ Delete File
            </button>
          )}
        </div>

        {currentGuildId && selectedFileType === 'data' && (
          <div style={{marginTop: '20px', paddingTop: '15px', borderTop: '1px solid #333'}}>
            <button
              onClick={handleDeleteGuildData}
              className="btn btn-danger"
              disabled={busy}
              style={disabledButtonStyle(busy)}
            >
              🗑️ Delete all data for this guild
            </button>
            <div style={{color: '#999', fontSize: '0.85rem', marginTop: '6px'}}>
              Removes every data file for this guild. Deleted data stays restorable for the graveyard's keep time (14 days by default).
            </div>
            {graveyardUnread && (
              <ReadFailed text={`The deleted data of this guild could not be read: ${graveyardUnread}`} onRetry={() => loadGraveyard(currentGuildId)} />
            )}
            {graveyard.guildId === currentGuildId && graveyard.entries.length > 0 && (
              <div style={{marginTop: '15px'}}>
                <h4 style={{marginBottom: '8px'}}>Deleted data</h4>
                <div style={{display: 'flex', flexDirection: 'column', gap: '8px'}}>
                  {graveyard.entries.map(entry => (
                    <div key={`${entry.backend}-${entry.retiredAt}`} style={{
                      display: 'flex',
                      justifyContent: 'space-between',
                      alignItems: 'center',
                      padding: '10px',
                      background: '#1a1a1a',
                      borderRadius: '4px',
                      border: '1px solid #333'
                    }}>
                      <div style={{color: '#999', fontSize: '0.85rem'}}>
                        {new Date(entry.retiredAt).toLocaleString()} • {entry.reason}
                        {typeof entry.rows === 'number' ? ` • ${entry.rows} row(s)` : ''}
                      </div>
                      <button
                        onClick={() => handleRestoreEntry(currentGuildId, entry)}
                        className="btn btn-warning"
                        style={{marginRight: 0}}
                        disabled={busy}
                      >
                        Restore
                      </button>
                    </div>
                  ))}
                </div>
              </div>
            )}
          </div>
        )}
      </div>

      <div className="card">
        <h3>📦 Backups</h3>
        <p style={{marginBottom: '15px', color: '#999', fontSize: '0.9rem'}}>
          Backups are created automatically when saving. Last 10 backups are kept.
        </p>

        {!showBackups ? (
          <div style={{color: '#999', fontSize: '0.9rem'}}>{busy ? 'Loading…' : 'Backups show once the file has loaded.'}</div>
        ) : backupsUnread ? (
          <ReadFailed text={`The backups could not be read: ${backupsUnread}`} onRetry={() => loadBackups(selectedFile)} />
        ) : !backups ? (
          <div style={{color: '#999', fontSize: '0.9rem'}}>Loading…</div>
        ) : backups.length === 0 ? (
          <div style={{color: '#999', fontSize: '0.9rem'}}>No backups available</div>
        ) : (
          <div style={{display: 'flex', flexDirection: 'column', gap: '8px'}}>
            {backups.map(backup => (
              <div key={backup.filename} style={{
                display: 'flex',
                justifyContent: 'space-between',
                alignItems: 'center',
                padding: '10px',
                background: '#1a1a1a',
                borderRadius: '4px',
                border: '1px solid #333'
              }}>
                <div>
                  <div style={{color: '#e0e0e0', fontSize: '0.9rem'}}>{backup.filename}</div>
                  <div style={{color: '#999', fontSize: '0.8rem'}}>
                    {new Date(backup.timestamp).toLocaleString()} • {(backup.size / 1024).toFixed(1)} KB
                    {backup.beforeRestore ? ' • saved before a restore' : ''}
                    {backup.damaged ? ' • damaged (not valid JSON), cannot be restored' : ''}
                    {backup.unreadable ? ' • could not be read just now, so it was not checked' : ''}
                    {backup.legacy ? ' • older backup, kept outside the last-10 rotation' : ''}
                    {backup.shared ? (backup.unchecked
                      ? ' • named by the file name alone, and which file it belongs to cannot be checked here, so it cannot be restored here'
                      : ' • named by the file name alone, which another file also has, so it cannot be restored here') : ''}
                  </div>
                </div>
                {!backup.damaged && !backup.shared && (
                  <button
                    onClick={() => handleRestore(backup.filename)}
                    className="btn btn-warning"
                    style={{marginRight: 0}}
                    disabled={busy}
                  >
                    Restore
                  </button>
                )}
              </div>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}
