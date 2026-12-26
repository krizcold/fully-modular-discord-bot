// Panels Panel Component - Main container for panel system

const BOT_STOPPED_TEXT = '⚠️ Bot is not running. Please start the bot from the Dashboard tab to use panels.';

// What to tell of a button, a menu choice or a pop-up that threw
function pressFailureText(err, done) {
  if (err.message.includes('Rate limit')) return 'Please wait a moment before trying again.';
  return changeFailure(err, done, 'Go back to the list and open the panel again to see its state.').text;
}

function PanelsPanel() {
  const { useState, useEffect, useRef } = React;

  const [list, setList] = useState(null); // { guildId, panels }: the last list that was read, and whose it is
  const latestList = useRef(null); // The newest list read: a late answer of an older one is dropped
  const [selectedPanel, setSelectedPanel] = useState(null);
  const [selectedPanelInfo, setSelectedPanelInfo] = useState(null); // Track panel metadata including requiresChannel
  const [panelData, setPanelData] = useState(null);
  // Refs: a live update can come while a request of the shown panel waits for its answer
  const shownPanel = useRef(null);
  shownPanel.current = panelData;
  const underPopUp = useRef(null); // The panel an open pop-up covers
  const [loading, setLoading] = useState(true);
  const [executing, setExecuting] = useState(false);
  const [error, setError] = useState(null);
  const [listError, setListError] = useState(null);
  const [serversError, setServersError] = useState(null);
  const [categoryFilter, setCategoryFilter] = useState('All');
  const [guildContext, setGuildContext] = useState('main'); // 'system', 'test', 'main'
  const [guildContextOptions, setGuildContextOptions] = useState([]);
  // Channel selection for channel-required panels
  const [selectedChannel, setSelectedChannel] = useState(null);
  const [availableChannels, setAvailableChannels] = useState([]);
  const [loadingChannels, setLoadingChannels] = useState(false);
  const [channelsUnread, setChannelsUnread] = useState(null);
  const latestChannels = useRef(null); // The newest channel list asked for: a late answer of an older one is dropped
  // NB15: the machine that ran the shown panel, a note shown in its place, and whether the view is live
  const [servedBy, setServedBy] = useState(null);
  const [note, setNote] = useState(null);
  const [liveStatus, setLiveStatus] = useState(null);

  useEffect(() => {
    loadGuildContextOptions();
  }, []);

  // The list follows the context: a server another machine runs lists the panels that machine runs
  useEffect(() => {
    loadPanels();
  }, [guildContext, guildContextOptions]);

  function readAgain() {
    if (serversError) loadGuildContextOptions();
    loadPanels();
  }

  useEffect(() => {
    if (!listError && !serversError) return undefined;
    return api.onSignIn(({ ended }) => { if (!ended) readAgain(); });
  }, [listError, serversError, guildContext, guildContextOptions]);

  const currentGuildId = () => guildContextOptions.find(o => o.value === guildContext)?.guildId || null;
  const panels = list && list.guildId === currentGuildId() ? list.panels : null;

  // A panel answer: the panel, or its note when the panel cannot be shown here, and the machine that ran it
  function showAnswer(res) {
    setPanelData(res.panel || null);
    setNote(res.panel ? null : res.note || null);
    setServedBy(res.servedBy || null);
  }

  // An answer for the presser alone: the panel under the pop-up, or the shown one, stays and gets the message
  function keepPanel(notification) {
    const under = underPopUp.current;
    underPopUp.current = null;
    setPanelData(shown => ({ ...(shown?.modal && under ? under : shown), notification }));
  }

  // Without its message, which a cancel would show a second time
  const withoutMessage = panel => panel && { ...panel, notification: undefined };

  // A panel that closed itself: its message, and the list
  function closedItself(panel) {
    if (!panel?.returnToPanelList) return false;
    if (panel.notification) showNotification(panel.notification);
    goBack();
    return true;
  }

  // A panel another machine runs stays up to date: a watch call now and every 60 s while it is shown
  useEffect(() => {
    const guildId = currentGuildId();
    if (!selectedPanel || !servedBy || !guildId) {
      setLiveStatus(null);
      return undefined;
    }
    let stopped = false;
    const watch = async () => {
      try {
        const res = await api.post('/panels/watch', { guildId, panelId: selectedPanel, servedBy });
        if (!stopped && res.success) setLiveStatus({ live: res.live, reason: res.reason, checking: res.checking === true });
      } catch (err) {
        if (!stopped) setLiveStatus({ live: false, reason: 'the latest change could not be fetched' });
      }
    };
    watch();
    const timer = setInterval(watch, 60000);
    return () => { stopped = true; clearInterval(timer); };
  }, [selectedPanel, servedBy, guildContext, guildContextOptions]);

  useEffect(() => {
    if (typeof wsClient === 'undefined') return undefined;
    const unsubscribe = wsClient.on('panel:live_status', (data) => {
      if (data.panelId === selectedPanel && data.guildId === currentGuildId()) setLiveStatus({ live: data.live, reason: data.reason, checking: data.checking === true });
    });
    return () => unsubscribe();
  }, [selectedPanel, guildContext, guildContextOptions]);

  // Subscribe to real-time panel updates via WebSocket
  useEffect(() => {
    if (typeof wsClient === 'undefined') return;

    const unsubscribe = wsClient.on('panel:updated', (data) => {
      // Only update if this panel is currently being viewed
      if (selectedPanel === data.panelId) {
        // Check guild context matches
        const currentContext = guildContextOptions.find(o => o.value === guildContext);
        const currentGuildId = currentContext?.guildId || null;

        if (data.guildId === currentGuildId || data.guildId === null) {
          if (shownPanel.current?.modal) underPopUp.current = withoutMessage(data.panel);
          else setPanelData(data.panel);
          if (data.servedBy) setServedBy(data.servedBy);
        }
      }
    });

    return () => unsubscribe();
  }, [selectedPanel, guildContext, guildContextOptions]);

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
          label: '🌐 System Panels',
          guildId: null
        });

        // Test guild context
        if (testGuildId) {
          options.push({
            value: 'test',
            label: `🧪 Test Guild (${testGuildId})`,
            guildId: testGuildId
          });
        }

        // Main guild context (only if different from test guild)
        if (mainGuildId && mainGuildId !== testGuildId) {
          options.push({
            value: 'main',
            label: `🏛️ Main Guild (${mainGuildId})`,
            guildId: mainGuildId
          });
        }

        setGuildContextOptions(options);
        setServersError(null);

        // Set default context to system panels (first option)
        if (options.length > 0) {
          setGuildContext('system');
        }
      }
    } catch (err) {
      console.error('Failed to load guild context options:', err);
      setServersError(err.message);
    }
  }

  async function loadPanels() {
    const stamp = {};
    latestList.current = stamp;
    try {
      setLoading(true);
      setError(null);
      setListError(null);
      const listGuildId = currentGuildId();
      const res = await api.get(listGuildId ? `/panels/list?guildId=${listGuildId}` : '/panels/list');

      if (latestList.current !== stamp) return;
      if (res.success) {
        setList({ guildId: listGuildId, panels: res.panels || [] });
      } else {
        setListError(res.error || 'Failed to load panels');
      }
    } catch (err) {
      if (latestList.current === stamp) setListError(err.message.includes('not running') ? BOT_STOPPED_TEXT : err.message);
    } finally {
      if (latestList.current === stamp) setLoading(false);
    }
  }

  // Load channels for a guild (for channel-required panels)
  async function loadChannels(guildId) {
    const stamp = {};
    latestChannels.current = stamp;
    let channels = [];
    let unread = null;
    setLoadingChannels(true);
    try {
      const res = await api.get(`/panels/channels?guildId=${guildId}`);
      if (res.success) channels = res.channels || [];
      else unread = res.error || 'Failed to get channels';
    } catch (err) {
      unread = err.message;
    }
    if (latestChannels.current !== stamp) return;
    setAvailableChannels(channels);
    setChannelsUnread(unread);
    setLoadingChannels(false);
  }

  async function executePanel(panelId, channelIdOverride = null) {
    try {
      setExecuting(true);
      setError(null);

      // Get guild ID from current context
      const currentContext = guildContextOptions.find(o => o.value === guildContext);
      const guildId = currentContext?.guildId || null;

      // Find panel info to check if it requires a channel
      const panelInfo = (panels || []).find(p => p.id === panelId);
      setSelectedPanelInfo(panelInfo);

      // If panel requires channel, load channels for the selector
      if (panelInfo?.requiresChannel && !channelIdOverride) {
        // Load channels for this guild (for the selector dropdown)
        if (guildId) {
          await loadChannels(guildId);
        }
        setSelectedChannel(null); // Reset channel selection
        // Continue to load the panel - it will render with disabled buttons
      }

      // Use the channel ID from override or selected channel
      const channelId = channelIdOverride || selectedChannel;

      const res = await api.post('/panels/execute', {
        panelId,
        guildId: guildId, // Pass guild context
        channelId: channelId // Pass channel context
      });

      if (res.success) {
        if (closedItself(res.panel)) return;
        setSelectedPanel(panelId);
        showAnswer(res);
      } else {
        setError(res.error || 'Failed to execute panel');
      }
    } catch (err) {
      // Detect common error types and provide helpful messages
      if (err.message.includes('not running')) {
        setError(BOT_STOPPED_TEXT);
      } else if (err.message.includes('Rate limit')) {
        setError('Please wait a moment before trying again.');
      } else {
        setError(err.message);
      }
    } finally {
      setExecuting(false);
    }
  }

  // Execute panel after channel is selected
  function handleChannelSelect(channelId) {
    setSelectedChannel(channelId);
    if (selectedPanel && channelId) {
      executePanel(selectedPanel, channelId);
    }
  }

  async function handleButton(buttonId) {
    if (!selectedPanel) return;

    try {
      setExecuting(true);
      setError(null);

      // Get guild ID from current context
      const currentContext = guildContextOptions.find(o => o.value === guildContext);
      const guildId = currentContext?.guildId || null;

      const res = await api.post('/panels/button', {
        panelId: selectedPanel,
        buttonId,
        guildId: guildId, // Pass guild context
        channelId: selectedChannel // Pass channel context
      });

      if (res.success) {
        if (closedItself(res.panel)) return;
        if (res.panel?.panelUnchanged) {
          keepPanel(res.panel.notification);
          return;
        }
        // If the response contains a modal, save current panel state for cancel restoration
        underPopUp.current = res.panel?.modal ? withoutMessage(shownPanel.current) : null;
        showAnswer(res);
      } else {
        setError(res.error || 'Failed to handle button');
      }
    } catch (err) {
      setError(pressFailureText(err, 'the button press arrived'));
    } finally {
      setExecuting(false);
    }
  }

  async function handleDropdown(values, dropdownId) {
    if (!selectedPanel) return;

    try {
      setExecuting(true);
      setError(null);

      // Get guild ID from current context
      const currentContext = guildContextOptions.find(o => o.value === guildContext);
      const guildId = currentContext?.guildId || null;

      const res = await api.post('/panels/dropdown', {
        panelId: selectedPanel,
        values,
        dropdownId, // Include dropdown customId for proper routing
        guildId: guildId, // Pass guild context
        channelId: selectedChannel // Pass channel context
      });

      if (res.success) {
        if (closedItself(res.panel)) return;
        if (res.panel?.panelUnchanged) {
          keepPanel(res.panel.notification);
          return;
        }
        underPopUp.current = res.panel?.modal ? withoutMessage(shownPanel.current) : null;
        showAnswer(res);
      } else {
        setError(res.error || 'Failed to handle dropdown');
      }
    } catch (err) {
      setError(pressFailureText(err, 'the choice arrived'));
    } finally {
      setExecuting(false);
    }
  }

  async function handleModal(modalId, fields) {
    if (!selectedPanel) return;

    try {
      setExecuting(true);
      setError(null);

      // Get guild ID from current context
      const currentContext = guildContextOptions.find(o => o.value === guildContext);
      const guildId = currentContext?.guildId || null;

      const res = await api.post('/panels/modal', {
        panelId: selectedPanel,
        modalId,
        fields,
        guildId: guildId, // Pass guild context
        channelId: selectedChannel // Pass channel context
      });

      if (res.success) {
        if (closedItself(res.panel)) return;
        if (res.panel?.panelUnchanged) {
          keepPanel(res.panel.notification);
          return;
        }
        // Check if this is a success message (title starts with ✅)
        if (res.panel?.embeds?.[0]?.title?.startsWith('✅') ||
            res.panel?.embeds?.[0]?.title?.startsWith('Config Saved')) {

          // Show success message as a temporary notification
          const message = res.panel.embeds[0].description || 'Configuration saved successfully';
          showNotification({ type: 'success', message });

          // Return to the previous panel view after a short delay
          setTimeout(() => {
            // Re-execute the panel to return to config view
            executePanel(selectedPanel);
          }, 500);

        } else {
          // Normal panel response - show it
          showAnswer(res);
        }
      } else {
        setError(res.error || 'Failed to handle modal');
      }
    } catch (err) {
      setError(pressFailureText(err, 'the form arrived'));
    } finally {
      setExecuting(false);
    }
  }

  // Show a temporary notification
  function showNotification({ type, title, message }) {
    const { background, borderColor, color = 'white' } = PANEL_MESSAGE_STYLES[type] || PANEL_MESSAGE_STYLES.error;
    // Create notification element
    const notification = document.createElement('div');
    notification.style.cssText = `
      position: fixed;
      top: 20px;
      right: 20px;
      padding: 15px 20px;
      background: ${background};
      border: 2px solid ${borderColor};
      color: ${color};
      border-radius: 8px;
      box-shadow: 0 4px 6px rgba(0,0,0,0.3);
      z-index: 10000;
      animation: slideIn 0.3s ease;
      max-width: 400px;
    `;
    const line = (text, css) => {
      const el = document.createElement('div');
      el.style.cssText = css;
      el.textContent = text;
      notification.appendChild(el);
    };
    if (title) line(title, 'font-weight: bold; margin-bottom: 4px;');
    line(message, '');

    // Add animation styles
    const style = document.createElement('style');
    style.textContent = `
      @keyframes slideIn {
        from { transform: translateX(400px); opacity: 0; }
        to { transform: translateX(0); opacity: 1; }
      }
      @keyframes slideOut {
        from { transform: translateX(0); opacity: 1; }
        to { transform: translateX(400px); opacity: 0; }
      }
    `;
    document.head.appendChild(style);

    document.body.appendChild(notification);

    // Remove notification after 3 seconds
    setTimeout(() => {
      notification.style.animation = 'slideOut 0.3s ease';
      setTimeout(() => {
        document.body.removeChild(notification);
        document.head.removeChild(style);
      }, 300);
    }, 3000);
  }

  function goBack() {
    setSelectedPanel(null);
    setSelectedPanelInfo(null);
    setPanelData(null);
    setServedBy(null);
    setNote(null);
    setLiveStatus(null);
    underPopUp.current = null;
    setSelectedChannel(null);
    setAvailableChannels([]);
    setChannelsUnread(null);
    setLoadingChannels(false);
    latestChannels.current = null;
  }

  // Handle modal cancel - restore pre-modal panel state
  function handleModalCancel() {
    if (underPopUp.current) {
      setPanelData(underPopUp.current);
      underPopUp.current = null;
    } else {
      // Fallback to refreshing the panel if no pre-modal state
      executePanel(selectedPanel);
    }
  }

  // An open panel stays: its pop-up may hold typed text
  if (loading && !selectedPanel) {
    return <div className="loading">Loading panels...</div>;
  }

  // Channel selector component for channel-required panels
  const renderChannelSelector = () => {
    if (!selectedPanelInfo?.requiresChannel) return null;

    const currentContext = guildContextOptions.find(o => o.value === guildContext);
    const hasGuildContext = currentContext && currentContext.guildId !== null;
    const needsChannel = !selectedChannel;

    return (
      <div style={{
        background: needsChannel ? '#2d3748' : '#1a365d',
        border: needsChannel ? '2px solid #ed8936' : '1px solid #2b6cb0',
        borderRadius: '8px',
        padding: '15px',
        marginBottom: '15px'
      }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: '10px', marginBottom: needsChannel ? '10px' : '0' }}>
          <span>📍</span>
          <span style={{ color: '#e2e8f0', fontWeight: '500' }}>Target Channel:</span>

          {!hasGuildContext ? (
            <span style={{ color: '#feb2b2' }}>Select a guild context first</span>
          ) : loadingChannels ? (
            <span style={{ color: '#a0aec0' }}>Loading...</span>
          ) : channelsUnread ? (
            <ReadFailed text={`The channels could not be read: ${channelsUnread}`} onRetry={() => loadChannels(currentContext.guildId)} />
          ) : availableChannels.length === 0 ? (
            <span style={{ color: '#faf089' }}>No text channels found</span>
          ) : (
            <select
              value={selectedChannel || ''}
              onChange={(e) => handleChannelSelect(e.target.value)}
              disabled={executing}
              style={{
                flex: 1,
                maxWidth: '300px',
                padding: '8px 12px',
                background: '#1a202c',
                color: '#e2e8f0',
                border: '1px solid #4a5568',
                borderRadius: '4px',
                fontSize: '0.95rem'
              }}
            >
              <option value="">-- Select a channel --</option>
              {availableChannels.map(ch => (
                <option key={ch.id} value={ch.id}>
                  #{ch.name} {ch.parentName ? `(${ch.parentName})` : ''}
                </option>
              ))}
            </select>
          )}
        </div>

        {needsChannel && hasGuildContext && availableChannels.length > 0 && (
          <p style={{ color: '#ed8936', margin: 0, fontSize: '0.85rem' }}>
            ⚠️ Select a channel to enable panel interactions
          </p>
        )}
      </div>
    );
  };

  // A panel that ran but cannot be shown here: its note in place of the panel
  if (selectedPanel && !panelData && note) {
    return (
      <div className="panel">
        <p className="panel-note">{note}</p>
        <button onClick={goBack}>Back to Panels</button>
      </div>
    );
  }

  // If viewing a panel, show PanelViewer
  if (selectedPanel && panelData) {
    // Determine if interactions should be disabled (channel-required panel without channel selected)
    const interactionsDisabled = selectedPanelInfo?.requiresChannel && !selectedChannel;

    return (
      <div className="panel">
        {/* Channel selector for channel-required panels */}
        {renderChannelSelector()}

        <PanelViewer
          panelData={panelData}
          onButton={handleButton}
          onDropdown={handleDropdown}
          onModal={handleModal}
          onBack={goBack}
          onRefresh={() => executePanel(selectedPanel, selectedChannel)}
          onModalCancel={handleModalCancel}
          executing={executing}
          error={error}
          disabled={interactionsDisabled}
          guildId={guildContextOptions.find(o => o.value === guildContext)?.guildId}
        />
        {servedBy && <p className="panel-served-by">This server runs on {servedBy}.</p>}
        {servedBy && liveStatus && liveStatus.checking && (
          <p className="panel-live-checking">Checking whether changes made on {servedBy} are shown here by themselves.</p>
        )}
        {servedBy && liveStatus && !liveStatus.live && !liveStatus.checking && (
          <p className="panel-out-of-date">This panel may be out of date: changes made on {servedBy} are not shown here by themselves right now ({liveStatus.reason}). It updates when you use it.</p>
        )}
      </div>
    );
  }

  // Otherwise show panel list
  return (
    <PanelList
      panels={panels || []}
      isRead={!!panels}
      categoryFilter={categoryFilter}
      onCategoryChange={setCategoryFilter}
      onSelectPanel={executePanel}
      executing={executing}
      error={error}
      listError={listError}
      serversError={serversError}
      onReadAgain={readAgain}
      guildContext={guildContext}
      guildContextOptions={guildContextOptions}
      onGuildContextChange={(context) => { setGuildContext(context); setCategoryFilter('All'); }}
    />
  );
}

// Panel List Component - Shows available panels
function PanelList({ panels, isRead, categoryFilter, onCategoryChange, onSelectPanel, executing, error, listError, serversError, onReadAgain, guildContext, guildContextOptions, onGuildContextChange }) {
  // Separate panels by scope
  const systemPanels = panels.filter(p => p.scope === 'system');
  const guildPanels = panels.filter(p => p.scope === 'guild' || !p.scope);

  // Check if a guild context is selected (not 'system' which has null guildId)
  const currentContextOption = guildContextOptions.find(o => o.value === guildContext);
  const hasGuildContext = currentContextOption && currentContextOption.guildId !== null;

  const guildCategories = ['All', ...new Set(guildPanels.map(p => p.category).filter(Boolean))];

  // Only the server section shows the filter
  const filteredGuildPanels = categoryFilter === 'All'
    ? guildPanels
    : guildPanels.filter(p => p.category === categoryFilter);

  return (
    <div className="panel">
      <h2>Administration Panels</h2>
      <p style={{ marginBottom: '20px', color: '#999' }}>
        Manage bot settings through system-wide and guild-specific panels.
      </p>

      {/* Guild Context Selector - Always show if options are available */}
      {guildContextOptions && guildContextOptions.length > 0 && (
        <div style={{ marginBottom: '25px', background: '#2a2a2a', padding: '15px', borderRadius: '8px', border: '1px solid #444' }}>
          <label style={{ display: 'block', marginBottom: '10px', color: '#fff', fontWeight: '600', fontSize: '0.95rem' }}>
            📍 Panel Context
          </label>
          <p style={{ fontSize: '0.85rem', color: '#999', marginBottom: '10px' }}>
            Select which guild context to use for panel execution. System panels ignore this setting.
          </p>
          <select
            value={guildContext}
            onChange={(e) => onGuildContextChange(e.target.value)}
            disabled={executing}
            style={{
              padding: '10px 12px',
              background: '#1a1a1a',
              border: '1px solid #555',
              borderRadius: '6px',
              color: '#e0e0e0',
              fontSize: '0.95rem',
              cursor: executing ? 'not-allowed' : 'pointer',
              width: '100%',
              fontWeight: '500'
            }}
          >
            {guildContextOptions.map(option => (
              <option key={option.value} value={option.value}>
                {option.label}
              </option>
            ))}
          </select>
        </div>
      )}

      {(listError || serversError) && (
        <div className="error-message" style={{ marginBottom: '20px' }}>
          {listError || `The bot's servers could not be read, so only the system panels are listed: ${serversError}`}{' '}
          <button className="button secondary" onClick={onReadAgain} disabled={executing}>Try again</button>
        </div>
      )}
      {error && <div className="error-message" style={{ marginBottom: '20px' }}>{error}</div>}

      {/* System Panels Section - Only show when System context is selected */}
      {systemPanels.length > 0 && !hasGuildContext && (
        <div style={{ marginBottom: '40px' }}>
          <div style={{
            display: 'flex',
            alignItems: 'center',
            marginBottom: '20px',
            paddingBottom: '10px',
            borderBottom: '2px solid #5865F2'
          }}>
            <h3 style={{
              margin: 0,
              fontSize: '1.3rem',
              color: '#fff',
              fontWeight: '600'
            }}>
              ⚙️ System Panels
            </h3>
            <span style={{
              marginLeft: '15px',
              padding: '3px 10px',
              background: 'linear-gradient(135deg, #5865F2, #4752C4)',
              borderRadius: '12px',
              fontSize: '0.8rem',
              fontWeight: '500',
              color: '#fff'
            }}>
              Devs Only
            </span>
          </div>

          <p style={{ color: '#999', marginBottom: '15px', fontSize: '0.95rem' }}>
            Bot-wide configuration and management. These settings affect all guilds.
          </p>

          <div className="panel-list">
            {systemPanels.map(panel => (
              <button
                key={panel.id}
                className="button"
                onClick={() => onSelectPanel(panel.id)}
                disabled={executing}
                style={{
                  display: 'block',
                  width: '100%',
                  marginBottom: '10px',
                  padding: '12px',
                  textAlign: 'left',
                  background: 'linear-gradient(135deg, #2c2f33 0%, #2a2d35 100%)',
                  border: '1px solid #5865F2',
                  borderRadius: '8px',
                  cursor: executing ? 'not-allowed' : 'pointer',
                  opacity: executing ? 0.55 : 1,
                  transition: 'all 0.2s ease'
                }}
                onMouseEnter={(e) => {
                  e.currentTarget.style.transform = 'translateX(5px)';
                  e.currentTarget.style.borderColor = '#7983F5';
                }}
                onMouseLeave={(e) => {
                  e.currentTarget.style.transform = 'translateX(0)';
                  e.currentTarget.style.borderColor = '#5865F2';
                }}
              >
                <strong style={{ color: '#fff' }}>{panel.name || panel.id}</strong>
                {panel.description && (
                  <div style={{ fontSize: '0.9em', color: '#aaa', marginTop: '4px' }}>
                    {panel.description}
                  </div>
                )}
              </button>
            ))}
          </div>
        </div>
      )}

      {/* Guild Panels Section - Only show if a guild context is selected */}
      {guildPanels.length > 0 && hasGuildContext && (
        <div>
          <div style={{
            display: 'flex',
            alignItems: 'center',
            marginBottom: '20px',
            paddingBottom: '10px',
            borderBottom: '2px solid #3ba55d'
          }}>
            <h3 style={{
              margin: 0,
              fontSize: '1.3rem',
              color: '#fff',
              fontWeight: '600'
            }}>
              🏛️ Guild Panels
            </h3>
            <span style={{
              marginLeft: '15px',
              padding: '3px 10px',
              background: 'linear-gradient(135deg, #3ba55d, #2d7d46)',
              borderRadius: '12px',
              fontSize: '0.8rem',
              fontWeight: '500',
              color: '#fff'
            }}>
              Per-Guild Settings
            </span>
          </div>

          <p style={{ color: '#999', marginBottom: '15px', fontSize: '0.95rem' }}>
            Guild-specific configuration. These settings only affect the selected guild.
          </p>

          {/* Category Filter */}
          {guildCategories.length > 1 && (
            <div style={{ marginBottom: '20px' }}>
              <label style={{ marginRight: '10px' }}>Filter by category:</label>
              <select
                value={categoryFilter}
                onChange={(e) => onCategoryChange(e.target.value)}
                style={{
                  padding: '8px',
                  borderRadius: '4px',
                  backgroundColor: '#40444b',
                  color: '#fff',
                  border: '1px solid #202225'
                }}
              >
                {guildCategories.map(cat => (
                  <option key={cat} value={cat}>{cat}</option>
                ))}
              </select>
            </div>
          )}

          <div className="panel-list">
            {filteredGuildPanels.map(panel => (
              <button
                key={panel.id}
                className="button"
                onClick={() => onSelectPanel(panel.id)}
                disabled={executing}
                style={{
                  display: 'block',
                  width: '100%',
                  marginBottom: '10px',
                  padding: '12px',
                  textAlign: 'left',
                  backgroundColor: '#2c2f33',
                  border: '1px solid #3ba55d',
                  borderRadius: '8px',
                  cursor: executing ? 'not-allowed' : 'pointer',
                  opacity: executing ? 0.55 : 1,
                  transition: 'all 0.2s ease'
                }}
                onMouseEnter={(e) => {
                  e.currentTarget.style.transform = 'translateX(5px)';
                  e.currentTarget.style.borderColor = '#48c774';
                }}
                onMouseLeave={(e) => {
                  e.currentTarget.style.transform = 'translateX(0)';
                  e.currentTarget.style.borderColor = '#3ba55d';
                }}
              >
                <strong style={{ color: '#fff' }}>{panel.name || panel.id}</strong>
                {panel.description && (
                  <div style={{ fontSize: '0.9em', color: '#aaa', marginTop: '4px' }}>
                    {panel.description}
                  </div>
                )}
              </button>
            ))}
          </div>
        </div>
      )}

      {/* No panels message */}
      {isRead && panels.length === 0 && !listError && (
        <div style={{ color: '#888', marginTop: '20px', textAlign: 'center' }}>
          No panels available.
        </div>
      )}
    </div>
  );
}
