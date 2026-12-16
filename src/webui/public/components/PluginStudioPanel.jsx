/**
 * Plugin Studio - build no-code plugins that the plugin-runtime module runs.
 *
 * The forms are drawn from the catalog the bot sends (plugins:catalog), so a new
 * trigger or block type needs no change here.
 */
var { useState, useEffect, useRef } = React;

const PS_CONTENT_TYPE = 'application/x-plugin+json';
const PS_BUTTON_STYLES = ['primary', 'secondary', 'success', 'danger', 'link'];
const PS_OPTION_TYPES = ['string', 'integer', 'number', 'boolean', 'user', 'channel', 'role'];

async function psSend(endpoint, body) {
  const res = await fetch(`/api/plugins${endpoint}`, {
    method: 'POST',
    headers: { 'Content-Type': PS_CONTENT_TYPE },
    body: JSON.stringify(body),
  });
  let json;
  try {
    json = await res.json();
  } catch (e) {
    throw new Error(`Server returned non-JSON response (${res.status})`);
  }
  return json;
}

function psClone(value) {
  return JSON.parse(JSON.stringify(value));
}

function psNextId(prefix, taken) {
  let n = 1;
  while (taken.includes(`${prefix}-${n}`)) n++;
  return `${prefix}-${n}`;
}

function psFieldVisible(field, value) {
  if (!field.showWhen) return true;
  return field.showWhen.in.includes(String(value?.[field.showWhen.key] ?? ''));
}

function PsField({ field, value, onChange, ctx }) {
  const v = value?.[field.key];
  const set = next => onChange({ ...value, [field.key]: next });
  const label = (
    <label title={field.help || ''}>
      {field.label}
      {field.help && <span style={{ opacity: 0.6, fontWeight: 'normal' }}> ({field.help})</span>}
    </label>
  );

  switch (field.kind) {
    case 'text':
      return <div className="form-group">{label}<input type="text" value={v ?? ''} placeholder={field.placeholder || ''} onChange={e => set(e.target.value)} /></div>;
    case 'textarea':
      return <div className="form-group">{label}<textarea rows={3} value={v ?? ''} placeholder={field.placeholder || ''} onChange={e => set(e.target.value)} /></div>;
    case 'number':
      return <div className="form-group">{label}<input type="number" value={v ?? ''} onChange={e => set(e.target.value === '' ? '' : Number(e.target.value))} /></div>;
    case 'boolean':
      return (
        <div className="form-group">
          <label><input type="checkbox" checked={!!v} onChange={e => set(e.target.checked)} /> {field.label}</label>
          {field.help && <div style={{ opacity: 0.6, fontSize: '0.85em' }}>{field.help}</div>}
        </div>
      );
    case 'select':
      return (
        <div className="form-group">{label}
          <select value={v ?? ''} onChange={e => set(e.target.value)}>
            {(field.choices || []).map(c => <option key={c.value} value={c.value}>{c.label}</option>)}
          </select>
        </div>
      );
    case 'variable':
      return (
        <div className="form-group">{label}
          <select value={v ?? ''} onChange={e => set(e.target.value)}>
            <option value="">Pick a variable</option>
            {ctx.plugin.variables.map(vr => <option key={vr.name} value={vr.name}>{vr.name} ({vr.scope})</option>)}
          </select>
        </div>
      );
    case 'choices':
      return (
        <div className="form-group">{label}
          <textarea rows={3} value={(v || []).join('\n')} placeholder="One choice per line" onChange={e => set(e.target.value.split('\n'))} />
        </div>
      );
    case 'embed':
      return <PsEmbed label={field.label} value={v} onChange={set} />;
    case 'buttons':
      return <PsButtons label={field.label} help={field.help} value={v || []} onChange={set} />;
    case 'options':
      return <PsOptions label={field.label} help={field.help} value={v || []} onChange={set} />;
    case 'blocks':
      return (
        <div className="form-group">
          {label}
          <PsBlockList blocks={v || []} onChange={set} ctx={ctx} />
        </div>
      );
    default:
      return null;
  }
}

function PsEmbed({ label, value, onChange }) {
  if (!value) {
    return <div className="form-group"><button className="btn btn-secondary btn-sm" onClick={() => onChange({ title: '', description: '', color: '#5865F2' })}>Add {label.toLowerCase()}</button></div>;
  }
  const set = (key, v) => onChange({ ...value, [key]: v });
  return (
    <div className="card" style={{ padding: '8px', marginBottom: '8px' }}>
      <div className="form-row">
        <div className="form-group"><label>Embed title</label><input type="text" value={value.title || ''} onChange={e => set('title', e.target.value)} /></div>
        <div className="form-group"><label>Color</label><input type="text" value={value.color || ''} placeholder="#5865F2" onChange={e => set('color', e.target.value)} /></div>
      </div>
      <div className="form-group"><label>Embed text</label><textarea rows={3} value={value.description || ''} onChange={e => set('description', e.target.value)} /></div>
      <div className="form-row">
        <div className="form-group"><label>Footer</label><input type="text" value={value.footer || ''} onChange={e => set('footer', e.target.value)} /></div>
        <div className="form-group"><label>Image link</label><input type="text" value={value.imageUrl || ''} onChange={e => set('imageUrl', e.target.value)} /></div>
      </div>
      <button className="btn btn-danger btn-sm" onClick={() => onChange(undefined)}>Remove embed</button>
    </div>
  );
}

function PsButtons({ label, help, value, onChange }) {
  const setAt = (i, patch) => onChange(value.map((b, j) => (j === i ? { ...b, ...patch } : b)));
  return (
    <div className="form-group">
      <label>{label}{help && <span style={{ opacity: 0.6, fontWeight: 'normal' }}> ({help})</span>}</label>
      {value.map((b, i) => (
        <div className="form-row" key={i}>
          <input type="text" value={b.label || ''} placeholder="Label" onChange={e => setAt(i, { label: e.target.value })} />
          <select value={b.style || 'primary'} onChange={e => setAt(i, { style: e.target.value })}>
            {PS_BUTTON_STYLES.map(s => <option key={s} value={s}>{s}</option>)}
          </select>
          {b.style === 'link'
            ? <input type="text" value={b.url || ''} placeholder="https://..." onChange={e => setAt(i, { url: e.target.value, buttonId: undefined })} />
            : <input type="text" value={b.buttonId || ''} placeholder="Button id" onChange={e => setAt(i, { buttonId: e.target.value, url: undefined })} />}
          <button className="btn btn-danger btn-sm" onClick={() => onChange(value.filter((_, j) => j !== i))}>Remove</button>
        </div>
      ))}
      <button className="btn btn-secondary btn-sm" onClick={() => onChange([...value, { label: 'Click me', style: 'primary', buttonId: '' }])}>Add button</button>
    </div>
  );
}

function PsOptions({ label, help, value, onChange }) {
  const setAt = (i, patch) => onChange(value.map((o, j) => (j === i ? { ...o, ...patch } : o)));
  return (
    <div className="form-group">
      <label>{label}{help && <span style={{ opacity: 0.6, fontWeight: 'normal' }}> ({help})</span>}</label>
      {value.map((o, i) => (
        <div className="form-row" key={i}>
          <input type="text" value={o.name || ''} placeholder="name" onChange={e => setAt(i, { name: e.target.value.toLowerCase() })} />
          <input type="text" value={o.description || ''} placeholder="Description" onChange={e => setAt(i, { description: e.target.value })} />
          <select value={o.type || 'string'} onChange={e => setAt(i, { type: e.target.value })}>
            {PS_OPTION_TYPES.map(t => <option key={t} value={t}>{t}</option>)}
          </select>
          <label><input type="checkbox" checked={!!o.required} onChange={e => setAt(i, { required: e.target.checked })} /> Required</label>
          <button className="btn btn-danger btn-sm" onClick={() => onChange(value.filter((_, j) => j !== i))}>Remove</button>
        </div>
      ))}
      <button className="btn btn-secondary btn-sm" onClick={() => onChange([...value, { name: '', description: '', type: 'string', required: false }])}>Add option</button>
    </div>
  );
}

function PsBlockList({ blocks, onChange, ctx }) {
  const [adding, setAdding] = useState('');
  const groups = {};
  for (const entry of ctx.catalog.blocks) (groups[entry.group || 'Other'] = groups[entry.group || 'Other'] || []).push(entry);

  const move = (i, d) => {
    const j = i + d;
    if (j < 0 || j >= blocks.length) return;
    const next = blocks.slice();
    [next[i], next[j]] = [next[j], next[i]];
    onChange(next);
  };

  return (
    <div style={{ borderLeft: '3px solid var(--border-color, #444)', paddingLeft: '8px' }}>
      {blocks.length === 0 && <div style={{ opacity: 0.6 }}>No actions yet.</div>}
      {blocks.map((block, i) => {
        const entry = ctx.catalog.blocks.find(b => b.type === block.type);
        return (
          <div className="card" key={i} style={{ padding: '8px', marginBottom: '6px' }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '4px' }}>
              <strong title={entry?.description || ''}>{i + 1}. {entry?.label || block.type}</strong>
              <span>
                <button className="btn btn-secondary btn-sm" onClick={() => move(i, -1)} disabled={i === 0}>Up</button>{' '}
                <button className="btn btn-secondary btn-sm" onClick={() => move(i, 1)} disabled={i === blocks.length - 1}>Down</button>{' '}
                <button className="btn btn-danger btn-sm" onClick={() => onChange(blocks.filter((_, j) => j !== i))}>Remove</button>
              </span>
            </div>
            {entry
              ? entry.fields.filter(f => psFieldVisible(f, block)).map(f => (
                <PsField key={f.key} field={f} value={block} ctx={ctx} onChange={next => onChange(blocks.map((b, j) => (j === i ? next : b)))} />
              ))
              : <div style={{ color: 'var(--danger, #e55)' }}>This bot does not know the block type "{block.type}".</div>}
          </div>
        );
      })}
      <div className="form-row">
        <select value={adding} onChange={e => setAdding(e.target.value)}>
          <option value="">Add an action...</option>
          {Object.keys(groups).map(g => (
            <optgroup key={g} label={g}>
              {groups[g].map(b => <option key={b.type} value={b.type}>{b.label}</option>)}
            </optgroup>
          ))}
        </select>
        <button className="btn btn-primary btn-sm" disabled={!adding} onClick={() => {
          const entry = ctx.catalog.blocks.find(b => b.type === adding);
          onChange([...blocks, { type: adding, ...psClone(entry.defaults) }]);
          setAdding('');
        }}>Add</button>
      </div>
    </div>
  );
}

function PsTrigger({ trigger, onChange, onRemove, ctx }) {
  const entry = ctx.catalog.triggers.find(t => t.type === trigger.type);
  const [open, setOpen] = useState(true);
  const title = trigger.type === 'slashCommand' ? `/${trigger.name || '...'}`
    : trigger.type === 'button' ? `Button "${trigger.buttonId || '...'}"`
    : trigger.type === 'message' ? `Message ${trigger.mode || ''} "${trigger.text || '...'}"`
    : entry?.label || trigger.type;
  return (
    <div className="panel" style={{ marginBottom: '10px' }}>
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
        <strong style={{ cursor: 'pointer' }} onClick={() => setOpen(!open)}>{open ? 'v' : '>'} {entry?.label}: {title}</strong>
        <button className="btn btn-danger btn-sm" onClick={onRemove}>Remove trigger</button>
      </div>
      {open && (
        <div style={{ marginTop: '8px' }}>
          {entry && <div style={{ opacity: 0.7, marginBottom: '6px' }}>{entry.description}</div>}
          {entry && entry.fields.filter(f => psFieldVisible(f, trigger)).map(f => (
            <PsField key={f.key} field={f} value={trigger} ctx={ctx} onChange={onChange} />
          ))}
          <div className="form-group">
            <label>Actions</label>
            <PsBlockList blocks={trigger.actions || []} ctx={ctx} onChange={actions => onChange({ ...trigger, actions })} />
          </div>
        </div>
      )}
    </div>
  );
}

function PsVariables({ variables, onChange }) {
  const setAt = (i, patch) => onChange(variables.map((v, j) => (j === i ? { ...v, ...patch } : v)));
  return (
    <div className="panel" style={{ marginBottom: '10px' }}>
      <strong>Saved variables</strong>
      <div style={{ opacity: 0.7, marginBottom: '6px' }}>Values the bot remembers between runs. Read one with {'{var.name}'}.</div>
      {variables.map((v, i) => (
        <div className="form-row" key={i}>
          <input type="text" value={v.name} placeholder="name" onChange={e => setAt(i, { name: e.target.value })} />
          <select value={v.scope} onChange={e => setAt(i, { scope: e.target.value })}>
            <option value="user">One per user</option>
            <option value="guild">One per server</option>
            <option value="global">One for the whole bot</option>
          </select>
          <input type="text" value={String(v.default ?? '')} placeholder="Starting value" onChange={e => setAt(i, { default: e.target.value })} />
          <button className="btn btn-danger btn-sm" onClick={() => onChange(variables.filter((_, j) => j !== i))}>Remove</button>
        </div>
      ))}
      <button className="btn btn-secondary btn-sm" onClick={() => onChange([...variables, { name: '', scope: 'user', default: 0 }])}>Add variable</button>
    </div>
  );
}

function PsIssues({ result }) {
  if (!result) return null;
  const errors = result.errors || [];
  const warnings = result.warnings || [];
  if (errors.length === 0 && warnings.length === 0) return <div className="panel" style={{ color: 'var(--success, #4c4)' }}>No problems found.</div>;
  return (
    <div className="panel">
      {errors.map((e, i) => <div key={'e' + i} style={{ color: 'var(--danger, #e55)' }}>Error at {e.path}: {e.message}</div>)}
      {warnings.map((w, i) => <div key={'w' + i} style={{ color: 'var(--warning, #db4)' }}>Warning at {w.path}: {w.message}</div>)}
    </div>
  );
}

function PsRuns({ pluginId }) {
  const [runs, setRuns] = useState(null);
  async function load() {
    try {
      const res = await api.get(`/plugins/${pluginId}/runs`);
      setRuns(res.runs || []);
    } catch (err) {
      showToast('Could not load runs: ' + err.message, 'error');
    }
  }
  useEffect(() => { load(); }, [pluginId]);
  return (
    <div className="panel">
      <div style={{ display: 'flex', justifyContent: 'space-between' }}>
        <strong>Recent runs on this bot process</strong>
        <button className="btn btn-secondary btn-sm" onClick={load}>Refresh</button>
      </div>
      {runs === null && <div className="loading">Loading...</div>}
      {runs && runs.length === 0 && <div style={{ opacity: 0.6 }}>Nothing has run yet.</div>}
      {runs && runs.map((r, i) => (
        <div key={i} className="card" style={{ padding: '6px', marginTop: '4px' }}>
          <div style={{ color: r.ok ? 'inherit' : 'var(--danger, #e55)' }}>
            {new Date(r.at).toLocaleString()} - {r.triggerId} ({r.triggerType}) - {r.ok ? 'ok' : 'failed'} - {r.steps} steps, {r.ms} ms
          </div>
          {r.error && <div>{r.error}</div>}
          {r.log && r.log.length > 0 && <pre style={{ margin: 0, whiteSpace: 'pre-wrap' }}>{r.log.join('\n')}</pre>}
        </div>
      ))}
    </div>
  );
}

function PsEditor({ initial, isNew, catalog, onSaved, onDeleted, onClose }) {
  const [plugin, setPlugin] = useState(() => psClone(initial));
  const [dirty, setDirty] = useState(isNew);
  const [issues, setIssues] = useState(null);
  const [busy, setBusy] = useState(false);
  const [view, setView] = useState('build');
  const [jsonText, setJsonText] = useState('');
  const [addingTrigger, setAddingTrigger] = useState('');

  const update = next => { setPlugin(next); setDirty(true); };
  const ctx = { catalog, plugin };

  async function validate() {
    try {
      const res = await psSend('/validate', { plugin });
      setIssues(res);
    } catch (err) {
      showToast('Could not check the plugin: ' + err.message, 'error');
    }
  }

  async function save() {
    setBusy(true);
    try {
      const res = await psSend('/save', { plugin, isNew });
      if (res.success) {
        setPlugin(res.plugin);
        setDirty(false);
        setIssues({ errors: [], warnings: res.warnings || [] });
        showToast(`Saved ${res.plugin.name}`, 'success');
        onSaved(res.plugin, res.unpublished || []);
      } else {
        setIssues({ errors: res.errors || [{ path: 'plugin', message: res.error }], warnings: res.warnings || [] });
        showToast(res.error || 'Save failed', 'error');
      }
    } catch (err) {
      showToast('Save failed: ' + err.message, 'error');
    } finally {
      setBusy(false);
    }
  }

  async function remove() {
    if (!confirm(`Delete the plugin "${plugin.name}"? Its saved variables stay on disk.`)) return;
    try {
      const res = await api.delete(`/plugins/${plugin.id}`);
      if (res.success) {
        showToast('Plugin deleted. Publish commands to remove its slash commands from Discord.', 'success');
        onDeleted(plugin.id, res.unpublished || []);
      } else showToast(res.error || 'Delete failed', 'error');
    } catch (err) {
      showToast('Delete failed: ' + err.message, 'error');
    }
  }

  function exportJson() {
    const blob = new Blob([JSON.stringify(plugin, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `${plugin.id || 'plugin'}.plugin.json`;
    a.click();
    URL.revokeObjectURL(url);
  }

  function showJson() {
    setJsonText(JSON.stringify(plugin, null, 2));
    setView('json');
  }

  function applyJson() {
    try {
      const parsed = JSON.parse(jsonText);
      update({ ...parsed, id: isNew ? parsed.id : plugin.id });
      setView('build');
    } catch (err) {
      showToast('That is not valid JSON: ' + err.message, 'error');
    }
  }

  return (
    <div>
      <div className="panel" style={{ display: 'flex', gap: '6px', flexWrap: 'wrap', alignItems: 'center' }}>
        <button className="btn btn-secondary btn-sm" onClick={onClose}>Back to list</button>
        <button className={`btn btn-sm ${view === 'build' ? 'btn-primary' : 'btn-secondary'}`} onClick={() => setView('build')}>Build</button>
        <button className={`btn btn-sm ${view === 'json' ? 'btn-primary' : 'btn-secondary'}`} onClick={showJson}>JSON</button>
        {!isNew && <button className={`btn btn-sm ${view === 'runs' ? 'btn-primary' : 'btn-secondary'}`} onClick={() => setView('runs')}>Runs</button>}
        <span style={{ flex: 1 }} />
        <button className="btn btn-secondary btn-sm" onClick={validate}>Check</button>
        <button className="btn btn-secondary btn-sm" onClick={exportJson}>Export</button>
        {!isNew && <button className="btn btn-danger btn-sm" onClick={remove}>Delete</button>}
        <button className="btn btn-success btn-sm" onClick={save} disabled={busy}>{busy ? 'Saving...' : dirty ? 'Save' : 'Saved'}</button>
      </div>

      <PsIssues result={issues} />

      {view === 'json' && (
        <div className="panel">
          <textarea rows={24} style={{ width: '100%', fontFamily: 'monospace' }} value={jsonText} onChange={e => setJsonText(e.target.value)} />
          <button className="btn btn-primary btn-sm" onClick={applyJson}>Use this JSON</button>
        </div>
      )}

      {view === 'runs' && <PsRuns pluginId={plugin.id} />}

      {view === 'build' && (
        <>
          <div className="panel">
            <div className="form-row">
              <div className="form-group"><label>Name</label><input type="text" value={plugin.name} onChange={e => update({ ...plugin, name: e.target.value })} /></div>
              <div className="form-group">
                <label>Id (lowercase and dashes, cannot change later)</label>
                <input type="text" value={plugin.id} disabled={!isNew} onChange={e => update({ ...plugin, id: e.target.value.toLowerCase() })} />
              </div>
            </div>
            <div className="form-group"><label>Description</label><input type="text" value={plugin.description} onChange={e => update({ ...plugin, description: e.target.value })} /></div>
            <label><input type="checkbox" checked={plugin.enabled} onChange={e => update({ ...plugin, enabled: e.target.checked })} /> Turned on</label>
          </div>

          <PsVariables variables={plugin.variables} onChange={variables => update({ ...plugin, variables })} />

          {plugin.triggers.map((t, i) => (
            <PsTrigger
              key={t.id}
              trigger={t}
              ctx={ctx}
              onChange={next => update({ ...plugin, triggers: plugin.triggers.map((x, j) => (j === i ? next : x)) })}
              onRemove={() => update({ ...plugin, triggers: plugin.triggers.filter((_, j) => j !== i) })}
            />
          ))}

          <div className="panel form-row">
            <select value={addingTrigger} onChange={e => setAddingTrigger(e.target.value)}>
              <option value="">Add a trigger...</option>
              {catalog.triggers.map(t => <option key={t.type} value={t.type}>{t.label}</option>)}
            </select>
            <button className="btn btn-primary btn-sm" disabled={!addingTrigger} onClick={() => {
              const entry = catalog.triggers.find(t => t.type === addingTrigger);
              const id = psNextId(addingTrigger.toLowerCase(), plugin.triggers.map(t => t.id));
              update({ ...plugin, triggers: [...plugin.triggers, { id, type: addingTrigger, ...psClone(entry.defaults) }] });
              setAddingTrigger('');
            }}>Add trigger</button>
          </div>

          <details className="panel">
            <summary>Placeholders you can use in any text</summary>
            {catalog.placeholders.map(p => <div key={p.token}><code>{p.token}</code> {p.meaning}</div>)}
          </details>
        </>
      )}
    </div>
  );
}

function PluginStudioPanel() {
  const [catalog, setCatalog] = useState(null);
  const [plugins, setPlugins] = useState([]);
  const [unpublished, setUnpublished] = useState([]);
  const [intents, setIntents] = useState(null);
  const [testGuild, setTestGuild] = useState(true);
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(true);
  const [editing, setEditing] = useState(null);
  const [publishing, setPublishing] = useState(false);
  const [template, setTemplate] = useState('blank');
  const [importText, setImportText] = useState(null);
  const loadedOnce = useRef(false);

  async function load() {
    try {
      if (!loadedOnce.current) setLoading(true);
      const [cat, list] = await Promise.all([api.get('/plugins/catalog'), api.get('/plugins')]);
      setCatalog(cat.catalog);
      setTestGuild(!!cat.testGuild);
      setPlugins(list.plugins || []);
      setUnpublished(list.unpublished || []);
      setIntents(list.intents || cat.intents || null);
      setError('');
    } catch (err) {
      setError(err.status === 503
        ? 'Start the bot to build plugins. Plugin Studio talks to the running bot.'
        : err.body?.error || err.message);
    } finally {
      setLoading(false);
      loadedOnce.current = true;
    }
  }

  useEffect(() => { load(); }, []);
  useEffect(() => {
    const unsubs = [wsClient.on('bot:startup', () => load()), wsClient.on('bot:shutdown', () => load())];
    return () => unsubs.forEach(u => u && u());
  }, []);

  async function open(id) {
    try {
      const res = await api.get(`/plugins/${id}`);
      if (res.success) setEditing({ plugin: res.plugin, isNew: false });
      else showToast(res.error || 'Could not open the plugin', 'error');
    } catch (err) {
      showToast('Could not open the plugin: ' + err.message, 'error');
    }
  }

  function startNew() {
    const t = catalog.templates.find(x => x.key === template) || catalog.templates[0];
    setEditing({ plugin: psClone(t.plugin), isNew: true });
  }

  function startImport() {
    try {
      const parsed = JSON.parse(importText);
      setEditing({ plugin: parsed, isNew: true });
      setImportText(null);
    } catch (err) {
      showToast('That is not valid JSON: ' + err.message, 'error');
    }
  }

  async function publish() {
    setPublishing(true);
    try {
      const res = await api.post('/plugins/publish');
      if (res.success) {
        const parts = [`${res.registered.length} command(s) on Discord`];
        if (res.removed.length) parts.push(`removed ${res.removed.map(n => '/' + n).join(', ')}`);
        showToast('Published: ' + parts.join(', '), 'success');
        (res.skipped || []).forEach(s => showToast(s, 'warning'));
      } else showToast(res.error || 'Publish failed', 'error');
      load();
    } catch (err) {
      showToast('Publish failed: ' + err.message, 'error');
    } finally {
      setPublishing(false);
    }
  }

  if (loading) return <div className="loading">Loading Plugin Studio...</div>;
  if (error) return <div className="panel"><h2>Plugin Studio</h2><p>{error}</p><button className="btn btn-secondary" onClick={load}>Try again</button></div>;
  if (!catalog) return null;

  if (editing) {
    return (
      <PsEditor
        key={editing.plugin.id || 'new'}
        initial={editing.plugin}
        isNew={editing.isNew}
        catalog={catalog}
        onClose={() => { setEditing(null); load(); }}
        onSaved={(p, changes) => { setEditing({ plugin: p, isNew: false }); setUnpublished(changes); }}
        onDeleted={(id, changes) => { setEditing(null); setUnpublished(changes); load(); }}
      />
    );
  }

  return (
    <div>
      <div className="panel">
        <h2>Plugin Studio</h2>
        <p style={{ opacity: 0.8 }}>
          Build bot features without code. Saved changes to a plugin's actions take effect right away.
          New, renamed or removed slash commands need Publish commands.
        </p>
        {!testGuild && <p style={{ color: 'var(--warning, #db4)' }}>GUILD_ID is not set, so test-server commands cannot be published.</p>}
        {intents && !intents.messageContent && (
          <p style={{ color: 'var(--warning, #db4)' }}>
            The bot does not have the Message Content intent, so message triggers only see messages that mention the bot.
          </p>
        )}
        {intents && !intents.guildMembers && (
          <p style={{ color: 'var(--warning, #db4)' }}>The bot does not have the Server Members intent, so member join triggers will not run.</p>
        )}
        <div className="form-row">
          <select value={template} onChange={e => setTemplate(e.target.value)}>
            {catalog.templates.map(t => <option key={t.key} value={t.key}>{t.label}</option>)}
          </select>
          <button className="btn btn-primary" onClick={startNew}>New plugin</button>
          <button className="btn btn-secondary" onClick={() => setImportText('')}>Import JSON</button>
          <button className={`btn ${unpublished.length ? 'btn-warning' : 'btn-secondary'}`} onClick={publish} disabled={publishing}>
            {publishing ? 'Publishing...' : 'Publish commands'}
          </button>
        </div>
        {unpublished.length > 0 && (
          <div style={{ marginTop: '6px' }}>
            Not on Discord yet: {unpublished.join('; ')}
          </div>
        )}
      </div>

      {importText !== null && (
        <div className="panel">
          <textarea rows={12} style={{ width: '100%', fontFamily: 'monospace' }} placeholder="Paste an exported plugin" value={importText} onChange={e => setImportText(e.target.value)} />
          <button className="btn btn-primary btn-sm" onClick={startImport}>Open in editor</button>{' '}
          <button className="btn btn-secondary btn-sm" onClick={() => setImportText(null)}>Cancel</button>
        </div>
      )}

      <div className="panel">
        {plugins.length === 0 && <div style={{ opacity: 0.6 }}>No plugins yet. Pick a template and press New plugin.</div>}
        {plugins.map(p => (
          <div className="card" key={p.id} style={{ padding: '8px', marginBottom: '6px', display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
            <div>
              <strong>{p.name}</strong> <span style={{ opacity: 0.6 }}>{p.id}</span>{!p.enabled && <span style={{ opacity: 0.6 }}> (off)</span>}
              <div style={{ opacity: 0.8 }}>{p.description}</div>
              <div style={{ opacity: 0.6, fontSize: '0.85em' }}>
                {p.triggers} trigger(s){p.commands.length ? ', commands: ' + p.commands.map(c => '/' + c).join(' ') : ''}
              </div>
            </div>
            <button className="btn btn-secondary btn-sm" onClick={() => open(p.id)}>Edit</button>
          </div>
        ))}
      </div>
    </div>
  );
}
