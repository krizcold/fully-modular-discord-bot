// Update Backups Component
function UpdateBackups({ api, backups, unread, onRefresh }) {
  const [loading, setLoading] = React.useState(false);

  const createBackup = async () => {
    const description = prompt('Enter backup description (optional):');
    if (description === null) return;
    setLoading(true);
    try {
      const res = await api.post('/update/backup', { description });
      if (res.success) {
        alert('Backup created successfully');
        onRefresh();
      }
    } catch (error) {
      alert(changeFailure(error, 'the backup was created', 'Press Refresh to see whether it is listed.', 'Failed to create backup: ').text);
    } finally {
      setLoading(false);
    }
  };

  const restoreBackup = async (timestamp) => {
    if (!confirm('Are you sure you want to restore from this backup? Current source will be replaced and the bot stopped. Afterwards the bot\'s container must be restarted, which builds the bot from the restored files.')) {
      return;
    }
    setLoading(true);
    try {
      const res = await api.post(`/update/rollback/${timestamp}`);
      if (res.success) {
        alert(res.message);
        onRefresh();
      }
    } catch (error) {
      alert(changeFailure(error, 'the backup was restored', "A restore stops the bot and can take a few minutes. Press Refresh Status under Status: if Bot Status says Stopped, press Start Bot on the Dashboard, and its answer says whether the bot's container must be restarted for the restored files. If it still says Running after a few minutes, nothing was restored, unless the bot's container was restarted since.", 'Failed to restore backup: ').text);
      if (answerLost(error)) onRefresh();
    } finally {
      setLoading(false);
    }
  };

  const deleteBackup = async (timestamp) => {
    if (!confirm('Are you sure you want to delete this backup?')) {
      return;
    }
    setLoading(true);
    try {
      const res = await api.delete(`/update/backup/${timestamp}`);
      if (res.success) {
        onRefresh();
      }
    } catch (error) {
      alert(changeFailure(error, 'the backup was deleted', 'Press Refresh to see whether it is still listed.', 'Failed to delete backup: ').text);
    } finally {
      setLoading(false);
    }
  };

  const formatBytes = (bytes) => {
    if (!bytes) return '0 B';
    const k = 1024;
    const sizes = ['B', 'KB', 'MB', 'GB'];
    const i = Math.floor(Math.log(bytes) / Math.log(k));
    return `${(bytes / Math.pow(k, i)).toFixed(2)} ${sizes[i]}`;
  };

  const formatTimestamp = (timestamp) => {
    const date = new Date(timestamp);
    return date.toLocaleString();
  };

  return (
    <div className="backups-section">
      <div className="backups-header">
        <button
          className="btn btn-primary"
          onClick={createBackup}
          disabled={loading}
        >
          ➕ Create Backup
        </button>
        <button
          className="btn btn-sm"
          onClick={onRefresh}
          disabled={loading}
        >
          🔄 Refresh
        </button>
        {loading && <span className="loading-indicator">Loading...</span>}
      </div>

      {unread && <ReadFailed text={`The backups could not be read: ${unread}`} onRetry={onRefresh} />}

      <div className="backups-list">
        {!backups ? (
          unread ? null : <div className="no-backups">Loading backups...</div>
        ) : backups.length === 0 ? (
          <div className="no-backups">No backups available</div>
        ) : (
          backups.map(backup => (
            <div key={backup.timestamp} className="backup-item">
              <div className="backup-info">
                <div className="backup-header">
                  <strong>{backup.description}</strong>
                  <span className={`backup-type ${backup.type}`}>
                    {backup.type === 'automatic' ? '🤖 Auto' : '👤 Manual'}
                  </span>
                </div>
                <div className="backup-details">
                  <span>📅 {formatTimestamp(backup.timestamp)}</span>
                  <span>📦 Version: {backup.version}</span>
                  <span>💾 Size: {formatBytes(backup.size)}</span>
                  {backup.updateMode && <span>🔄 Mode: {backup.updateMode}</span>}
                </div>
              </div>
              <div className="backup-actions">
                <button
                  className="btn btn-sm btn-warning"
                  onClick={() => restoreBackup(backup.timestamp)}
                  disabled={loading}
                >
                  ↩️ Restore
                </button>
                <button
                  className="btn btn-sm btn-danger"
                  onClick={() => deleteBackup(backup.timestamp)}
                  disabled={loading}
                >
                  🗑️ Delete
                </button>
              </div>
            </div>
          ))
        )}
      </div>
    </div>
  );
}