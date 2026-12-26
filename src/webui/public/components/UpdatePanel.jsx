// Main Update Panel Component - Modularized
function UpdatePanel({ api, wsClient }) {
  const [status, setStatus] = React.useState(null);
  const [backups, setBackups] = React.useState(null);
  // Why the last read of each failed.
  const [statusUnread, setStatusUnread] = React.useState(null);
  const [backupsUnread, setBackupsUnread] = React.useState(null);
  const [activeSection, setActiveSection] = React.useState('status');

  /**
   * Load update status and backups
   */
  const loadData = React.useCallback(async () => {
    try {
      const statusRes = await api.get('/update/status');
      if (!statusRes.success) throw new Error(statusRes.error || 'no reason given');
      setStatus(statusRes);
      setStatusUnread(null);
    } catch (error) {
      setStatusUnread(error.message);
    }
    try {
      const backupsRes = await api.get('/update/backups');
      if (!backupsRes.success) throw new Error(backupsRes.error || 'no reason given');
      setBackups(backupsRes.backups || []);
      setBackupsUnread(null);
    } catch (error) {
      setBackupsUnread(error.message);
    }
  }, [api]);

  // Load data on mount
  React.useEffect(() => {
    loadData();
  }, [loadData]);

  return (
    <div className="card update-panel">
      <h2>🔧 Update Management</h2>

      <div className="section-tabs">
        <button
          className={`tab ${activeSection === 'status' ? 'active' : ''}`}
          onClick={() => setActiveSection('status')}
        >
          📊 Status
        </button>
        <button
          className={`tab ${activeSection === 'backups' ? 'active' : ''}`}
          onClick={() => setActiveSection('backups')}
        >
          💾 Backups{backups && !backupsUnread ? ` (${backups.length})` : ''}
        </button>
      </div>

      <div className="section-content">
        {activeSection === 'status' && (
          <UpdateStatus
            api={api}
            status={status}
            unread={statusUnread}
            onRefresh={loadData}
          />
        )}

        {activeSection === 'backups' && (
          <UpdateBackups
            api={api}
            backups={backups}
            unread={backupsUnread}
            onRefresh={loadData}
          />
        )}
      </div>
    </div>
  );
}