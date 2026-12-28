import { beforeEach, describe, expect, it, vi } from 'vitest';

// NB88 data-1, data-8, data-9, data-10 and the enabledAt record of data-11: the plugin store against an in-memory data
// layer whose confirmation the test picks.

const state = vi.hoisted(() => ({
  files: new Map<string, unknown>(),
  confirm: 'ok' as string,
  /** Runs before each update of plugins.json, as another process saving in between would. */
  beforeUpdate: null as null | (() => void),
  /** A newer plugins.json another node saved; the flush reruns the last update on it, as configureRowFlush does. */
  newer: null as unknown,
  lastFn: null as null | ((c: unknown) => unknown),
}));

const copy = (v: unknown) => (v === undefined ? undefined : JSON.parse(JSON.stringify(v)));

vi.mock('../../src/bot/internalSetup/utils/dataManager', async importOriginal => {
  const actual = await importOriginal<any>();
  return {
  ...actual,
  saveMark: () => ({}),
  confirmSaved: async () => {
    if (state.newer === null || !state.lastFn) return state.confirm;
    const rerun = actual.rerunUpdate('plugins.json', state.lastFn, copy(state.newer));
    if (!rerun.ok) {
      state.files.set('global/plugins.json', copy(state.newer));
      return 'refused';
    }
    state.files.set('global/plugins.json', copy(rerun.value));
    return 'ok';
  },
  loadGlobalModuleData: (file: string, _m: string, fallback: unknown) => copy(state.files.get(`global/${file}`)) ?? fallback,
  updateGlobalModuleData: (file: string, _m: string, fallback: unknown, fn: (c: unknown) => unknown) => {
    if (file === 'plugins.json') {
      state.beforeUpdate?.();
      state.lastFn = fn;
    }
    state.files.set(`global/${file}`, copy(fn(copy(state.files.get(`global/${file}`)) ?? fallback)));
    return { outcome: 'saved' };
  },
  loadModuleData: (file: string, guild: string, _m: string, fallback: unknown) => copy(state.files.get(`${guild}/${file}`)) ?? fallback,
  updateModuleData: (file: string, guild: string, _m: string, fallback: unknown, fn: (c: unknown) => unknown) => {
    state.files.set(`${guild}/${file}`, copy(fn(copy(state.files.get(`${guild}/${file}`)) ?? fallback)));
    return { outcome: 'saved' };
  },
  };
});

import { LIMITS, storedBytes } from '../../src/bot/modules/plugin-runtime/engine/limits';
import { PluginDef, VariableDef } from '../../src/bot/modules/plugin-runtime/engine/types';
import { setDraft } from '../../src/bot/modules/plugin-runtime/runtime/drafts';
import {
  addRecord, changeVar, getPlugin, invalidateCache, listRecords, pluginEnabledAt, pluginListRead, putPlugin, removePlugin,
} from '../../src/bot/modules/plugin-runtime/runtime/store';

const G = '900000000000000001';
const plugin = (id: string, extra: Partial<PluginDef> = {}) =>
  ({ formatVersion: 1, id, name: id, description: '', enabled: true, variables: [], triggers: [], createdAt: '2026-12-20T00:00:00.000Z', updatedAt: '2026-12-20T00:00:00.000Z', ...extra }) as unknown as PluginDef;

beforeEach(() => {
  state.files.clear();
  state.confirm = 'ok';
  state.beforeUpdate = null;
  state.newer = null;
  state.lastFn = null;
  invalidateCache();
});

describe('data-1: a save the bot has not confirmed', () => {
  it('answers pending, not plain ok, for a save and a delete', async () => {
    state.confirm = 'pending';
    expect(await putPlugin(plugin('a'))).toEqual({ ok: true, pending: true });
    expect(await removePlugin('a')).toEqual({ ok: true, pending: true });
    state.confirm = 'ok';
    expect(await putPlugin(plugin('a'))).toEqual({ ok: true });
  });
});

describe('whether the plugin list was read', () => {
  it('reads the stored list when nothing has read it yet, and answers false while there is none', () => {
    expect(pluginListRead()).toBe(false);
    invalidateCache();
    state.files.set('global/plugins.json', { plugins: {} });
    expect(pluginListRead()).toBe(true);
  });
});

describe('data-10: a new plugin whose id another process took', () => {
  it('refuses inside the save, against the stored list, and keeps the stored plugin', async () => {
    state.beforeUpdate = () => {
      const doc = (copy(state.files.get('global/plugins.json')) ?? { plugins: {} }) as { plugins: Record<string, unknown> };
      doc.plugins.tickets = plugin('tickets', { name: 'From node B' });
      state.files.set('global/plugins.json', doc);
    };
    const answer = await putPlugin(plugin('tickets', { name: 'From node A' }), { isNew: true });
    expect(answer).toEqual({ ok: false, error: 'A plugin with that id already exists.' });
    state.beforeUpdate = null;
    invalidateCache();
    expect(getPlugin('tickets')?.name).toBe('From node B');
  });

  it('refuses on the flush rerun when another node saved the id after this save was taken', async () => {
    state.newer = { plugins: { tickets: plugin('tickets', { name: 'From node B' }) } };
    const answer = await putPlugin(plugin('tickets', { name: 'From node A' }), { isNew: true });
    expect(answer.ok).toBe(false);
    expect(state.files.get('global/plugins.json')).toEqual({ plugins: { tickets: plugin('tickets', { name: 'From node B' }) } });
  });

  it('refuses on the flush rerun when another node filled the plugin limit', async () => {
    const full = Object.fromEntries(Array.from({ length: LIMITS.pluginsMax }, (_, i) => [`p${i}`, plugin(`p${i}`)]));
    state.newer = { plugins: full };
    const answer = await putPlugin(plugin('one-more'));
    expect(answer.ok).toBe(false);
  });

  it('answers the limit as a refusal on the first run', async () => {
    const full = Object.fromEntries(Array.from({ length: LIMITS.pluginsMax }, (_, i) => [`p${i}`, plugin(`p${i}`)]));
    state.files.set('global/plugins.json', { plugins: full });
    expect(await putPlugin(plugin('one-more'))).toEqual({ ok: false, error: `At most ${LIMITS.pluginsMax} plugins.` });
  });

  it('keeps the stored createdAt on a later save', async () => {
    await putPlugin(plugin('k', { createdAt: '2026-01-01T00:00:00.000Z' }));
    await putPlugin(plugin('k', { createdAt: '2026-12-31T00:00:00.000Z' }));
    invalidateCache();
    expect(getPlugin('k')?.createdAt).toBe('2026-01-01T00:00:00.000Z');
  });
});

describe('data-11: when a plugin was turned on', () => {
  it('records the time a plugin is turned on and keeps it while it stays on', async () => {
    await putPlugin(plugin('e', { enabled: false }), { now: 1000 });
    expect(pluginEnabledAt('e')).toBeUndefined();
    await putPlugin(plugin('e'), { now: 2000 });
    invalidateCache();
    expect(pluginEnabledAt('e')).toBe(2000);
    await putPlugin(plugin('e'), { now: 3000 });
    invalidateCache();
    expect(pluginEnabledAt('e')).toBe(2000);
  });
});

describe('data-8: saved values', () => {
  const text: VariableDef = { name: 'last', type: 'string', scope: 'user', default: '' } as unknown as VariableDef;
  const counter: VariableDef = { name: 'n', type: 'number', scope: 'guild', default: 0 } as unknown as VariableDef;

  it('cuts a text value to the documented length', async () => {
    expect(await changeVar('p', text, G, '111', () => 'x'.repeat(5000))).toBe('x'.repeat(LIMITS.variableTextMax));
  });

  it('refuses a change that grows a full file in plain words, and still takes one that does not grow it', async () => {
    const users: Record<string, Record<string, string>> = {};
    const value = 'y'.repeat(LIMITS.variableTextMax);
    for (let i = 0; storedBytes({ guild: { n: 5 }, users }) <= LIMITS.storeBytesMax; i++) users[`u${i}`] = { last: value };
    state.files.set(`${G}/vars-p.json`, { guild: { n: 5 }, users });
    await expect(changeVar('p', text, G, 'newcomer', () => value)).rejects.toThrow(/saved values in this server are full/);
    expect(await changeVar('p', counter, G, '111', n => Number(n) - 1)).toBe(4);
  });

  it('fails a global value whose shared save the data layer refused, and goes on for a pending one', async () => {
    const shared: VariableDef = { name: 'total', type: 'number', scope: 'global', default: 0 } as unknown as VariableDef;
    state.confirm = 'refused';
    await expect(changeVar('p', shared, G, '111', n => Number(n) + 1)).rejects.toThrow('variable "total" was not saved (refused)');
    state.confirm = 'unavailable';
    await expect(changeVar('p', shared, G, '111', n => Number(n) + 1)).rejects.toThrow("can't confirm it was saved");
    state.confirm = 'pending';
    expect(await changeVar('p', shared, G, '111', n => Number(n) + 1)).toBe(3);
    state.confirm = 'refused';
    expect(await changeVar('p', counter, G, '111', n => Number(n) + 1)).toBe(1);
  });
});

describe('data-9: saved lists', () => {
  it('refuses an add once the lists of a plugin pass the size limit, before the data layer cap', () => {
    const big = 'z'.repeat(LIMITS.recordValueMax);
    const values = Object.fromEntries(Array.from({ length: LIMITS.collectionFieldsMax }, (_, i) => [`f${i}`, big]));
    const items = [];
    for (let i = 1; storedBytes({ lists: { a: { next: i, items } } }) <= LIMITS.storeBytesMax; i++) items.push({ id: i, createdAt: '2026-12-20T00:00:00.000Z', by: '1', values });
    expect(items.length).toBeLessThan(LIMITS.recordsMax);
    state.files.set(`${G}/records-p.json`, { lists: { a: { next: items.length + 1, items } } });
    expect(() => addRecord('p', G, 'b', '1', values)).toThrow(/saved lists of this plugin in this server are full/);
    expect(listRecords('p', G, 'b')).toEqual([]);
    expect(storedBytes(state.files.get(`${G}/records-p.json`))).toBeLessThan(4 * 1024 * 1024);
  });
});

describe('data-9: drafts', () => {
  it('drops the oldest drafts to stay under the size limit', () => {
    const answers = Object.fromEntries(Array.from({ length: 5 }, (_, i) => [`q${i}`, 'w'.repeat(LIMITS.formAnswerMax)]));
    const now = 1_797_600_000_000;
    const drafts = Object.fromEntries(Array.from({ length: 249 }, (_, i) => [`f/u${i}`, { at: now + i, answers }]));
    state.files.set(`${G}/drafts-p.json`, { drafts });
    setDraft('p', G, 'f', 'u249', answers as never, now + 249);
    const doc = state.files.get(`${G}/drafts-p.json`) as { drafts: Record<string, unknown> };
    expect(storedBytes(doc)).toBeLessThanOrEqual(LIMITS.storeBytesMax);
    expect(doc.drafts['f/u249']).toBeDefined();
    expect(doc.drafts['f/u0']).toBeUndefined();
  });
});
