// NB5 decision 23: where the Bot Manager's messages for the owner go, a channel or the owner's DMs.
function OwnerMessagesSection() {
  const [view, setView] = React.useState(null);
  const [value, setValue] = React.useState('');
  const [saving, setSaving] = React.useState(false);
  // Whether the field has held the stored setting: before that an empty field says nothing about it.
  const known = React.useRef(false);
  const unread = React.useRef(false);

  async function load(stored = false) {
    let answer;
    try {
      answer = await api.get('/setup/owner-channel');
    } catch (error) {
      answer = { readable: false, reason: error.message, unanswered: true };
    }
    unread.current = !answer.readable;
    if (answer.readable) {
      const channelId = answer.channelId || '';
      if (stored) setValue(channelId);
      else if (!known.current) setValue(typed => (typed.trim() === '' ? channelId : typed));
      known.current = true;
    }
    setView(answer);
  }

  React.useEffect(() => {
    load();
    return api.onSignIn(({ ended }) => { if (!ended && unread.current) load(); });
  }, []);

  const trimmed = value.trim();
  const locked = saving || (trimmed === '' && !known.current);

  async function save() {
    if (locked) return;
    setSaving(true);
    let saved = false;
    try {
      const answer = await api.put('/setup/owner-channel', { channelId: trimmed === '' ? null : trimmed }, 'save');
      saved = true;
      known.current = true;
      showToast(answer.note, 'success');
    } catch (error) {
      if (typeof error.status === 'number') showToast(error.message, 'error', { sticky: true });
      else showToast(`Can't confirm whether the setting was saved: ${error.message}`, 'warning', { sticky: true });
    } finally {
      setSaving(false);
      load(saved);
    }
  }

  const refusal = view && view.readable && view.lastRefusal ? view.lastRefusal : null;
  return (
    <div className="card">
      <h2>Owner messages</h2>
      <div className="form-group">
        <label>Owner messages channel</label>
        <input
          type="text"
          value={value}
          onChange={e => setValue(e.target.value)}
          placeholder="123456789012345678"
          disabled={saving}
        />
        <small>Channel ID where the bot posts the Bot Manager's messages for the bot's owner and a copy of each switch notice. Leave it empty to send them to the owner's DMs. Switch notices always go to the owner's DMs as well.</small>
        {view && !view.readable ? (
          <small style={{ display: 'block', color: '#ed4245', marginTop: '6px' }}>
            {`Can't read where owner messages go: ${view.reason.replace(/\.$/, '')}.`}
            {known.current ? '' : ' Until it is read, an empty field cannot be saved.'}
            {view.unanswered ? '' : " The messages go to the owner's DMs meanwhile."}{' '}
            <button type="button" className="btn btn-secondary btn-sm" onClick={() => load()}>Read again</button>
          </small>
        ) : null}
        {refusal ? (
          <small style={{ display: 'block', color: '#ed4245', marginTop: '6px' }}>
            {`The last message to channel ${view.channelId} was refused on ${new Date(refusal.at).toLocaleString()}: ${refusal.text}`}
          </small>
        ) : null}
      </div>
      <button type="button" className="btn btn-primary" onClick={save} disabled={locked} style={disabledButtonStyle(locked)}>
        {saving ? 'Saving…' : 'Save'}
      </button>
    </div>
  );
}
