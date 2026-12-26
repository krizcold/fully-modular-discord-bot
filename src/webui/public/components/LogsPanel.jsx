function LogsPanel({ api, wsClient }) {
  const [activeTab, setActiveTab] = React.useState('bot');
  const [logs, setLogs] = React.useState({
    bot: [],
    webui: []
  });
  const [unread, setUnread] = React.useState({ bot: null, webui: null }); // why the last read of each failed
  const [loading, setLoading] = React.useState(false);
  const [autoScroll, setAutoScroll] = React.useState(true);
  const logContainerRef = React.useRef(null);

  const logSources = [
    { id: 'bot', label: 'Bot' },
    { id: 'webui', label: 'Web-UI' }
  ];

  const sanitizeLog = (log) => {
    if (typeof log !== 'string') return '';
    return log
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#x27;')
      .replace(/\//g, '&#x2F;');
  };

  const fetchLogs = React.useCallback(async (source) => {
    setLoading(true);
    try {
      const response = await api.get(source === 'bot' ? '/bot/logs?limit=200' : '/bot/logs/webui?limit=200');
      if (!response.success || !response.logs) throw new Error(response.error || 'no reason given');
      setLogs(prev => ({
        ...prev,
        [source]: (source === 'bot' ? response.logs.current : response.logs) || []
      }));
      setUnread(prev => ({ ...prev, [source]: null }));
    } catch (error) {
      setUnread(prev => ({ ...prev, [source]: error.message }));
    } finally {
      setLoading(false);
    }
  }, [api]);

  const downloadLogs = () => {
    const currentLogs = logs[activeTab] || [];
    const content = currentLogs.join('\n');
    const blob = new Blob([content], { type: 'text/plain' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `${activeTab}-logs-${new Date().toISOString()}.txt`;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    URL.revokeObjectURL(url);
  };

  const clearLogs = async () => {
    try {
      const response = await api.post('/bot/logs/clear');
      if (response.success) {
        setLogs({ bot: [], webui: [] });
      }
    } catch (error) {
      showChangeFailure(error, 'the logs were cleared', 'Press Refresh to see which lines are left.');
    }
  };

  React.useEffect(() => {
    fetchLogs(activeTab);
  }, [activeTab, fetchLogs]);

  React.useEffect(() => {
    if (!wsClient) return;

    const unsubscribe = wsClient.on('bot:log', (data) => {
      setLogs(prev => ({
        ...prev,
        bot: [...prev.bot, data.line].slice(-200)
      }));
    });

    return unsubscribe;
  }, [wsClient]);

  React.useEffect(() => {
    if (autoScroll && logContainerRef.current) {
      logContainerRef.current.scrollTop = logContainerRef.current.scrollHeight;
    }
  }, [logs, activeTab, autoScroll]);

  const currentLogs = logs[activeTab] || [];

  return (
    <div className="card">
      <div className="logs-header">
        <h2>System Logs</h2>
        <div className="logs-controls">
          <label className="auto-scroll-toggle">
            <input
              type="checkbox"
              checked={autoScroll}
              onChange={(e) => setAutoScroll(e.target.checked)}
            />
            Auto-scroll
          </label>
          <button
            className="btn btn-sm"
            onClick={() => fetchLogs(activeTab)}
            disabled={loading}
          >
            Refresh
          </button>
          <button
            className="btn btn-sm"
            onClick={downloadLogs}
            disabled={currentLogs.length === 0}
          >
            Download
          </button>
          <button
            className="btn btn-sm btn-danger"
            onClick={clearLogs}
            disabled={currentLogs.length === 0}
          >
            Clear All
          </button>
        </div>
      </div>

      <div className="tabs" style={{ marginBottom: '10px' }}>
        {logSources.map(source => (
          <button
            key={source.id}
            className={`tab ${activeTab === source.id ? 'active' : ''}`}
            onClick={() => setActiveTab(source.id)}
          >
            {source.label}
            {logs[source.id].length > 0 && ` (${logs[source.id].length})`}
          </button>
        ))}
      </div>

      {!loading && unread[activeTab] && (
        <ReadFailed text={`The logs could not be read: ${unread[activeTab]}`} onRetry={() => fetchLogs(activeTab)} />
      )}

      <div className="logs-container" ref={logContainerRef}>
        {loading ? (
          <div className="logs-empty">Loading logs...</div>
        ) : currentLogs.length === 0 ? (
          <div className="logs-empty">{unread[activeTab] ? '' : 'No logs available'}</div>
        ) : (
          currentLogs.map((log, i) => {
            const sanitized = sanitizeLog(log);
            const level = /^(?:\[[^\]]*\] )?\[(ERROR|WARN)\] /.exec(log)?.[1];
            const isError = level ? level === 'ERROR' : log.includes('Error');
            const isWarning = level ? level === 'WARN' : log.includes('Warning');

            return (
              <div
                key={i}
                className={`log-line ${isError ? 'error' : ''} ${isWarning ? 'warning' : ''}`}
                dangerouslySetInnerHTML={{ __html: sanitized }}
              />
            );
          })
        )}
      </div>

    </div>
  );
}
