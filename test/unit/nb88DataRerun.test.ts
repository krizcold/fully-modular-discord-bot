import { beforeEach, describe, expect, it, vi } from 'vitest';

// NB88: a refusal inside an update function throws, so the flush's rerun on a newer copy another node saved
// (configureRowFlush through rerunUpdate) is refused, and never commits the document unchanged after the run was told
// the record was added.

const state = vi.hoisted(() => ({ files: new Map<string, unknown>(), fns: new Map<string, (c: unknown) => unknown>() }));
const copy = (v: unknown) => (v === undefined ? undefined : JSON.parse(JSON.stringify(v)));

vi.mock('../../src/bot/internalSetup/utils/dataManager', async importOriginal => ({
  ...(await importOriginal<object>()),
  loadGlobalModuleData: (file: string, _m: string, fallback: unknown) => copy(state.files.get(`global/${file}`)) ?? fallback,
  updateGlobalModuleData: (file: string, _m: string, fallback: unknown, fn: (c: unknown) => unknown) => {
    state.fns.set(`global/${file}`, fn);
    state.files.set(`global/${file}`, copy(fn(copy(state.files.get(`global/${file}`)) ?? fallback)));
    return { outcome: 'saved' };
  },
  loadModuleData: (file: string, guild: string, _m: string, fallback: unknown) => copy(state.files.get(`${guild}/${file}`)) ?? fallback,
  updateModuleData: (file: string, guild: string, _m: string, fallback: unknown, fn: (c: unknown) => unknown) => {
    state.fns.set(`${guild}/${file}`, fn);
    state.files.set(`${guild}/${file}`, copy(fn(copy(state.files.get(`${guild}/${file}`)) ?? fallback)));
    return { outcome: 'saved' };
  },
}));

vi.mock('../../src/utils/envLoader', async importOriginal => ({ ...(await importOriginal<object>()), resolveDataBackend: () => 'file' }));
vi.mock('../../src/bot/modules/plugin-runtime/runtime/runLog', () => ({ recordRun: () => undefined }));

import { rerunUpdate } from '../../src/bot/internalSetup/utils/dataManager';
import { LIMITS } from '../../src/bot/modules/plugin-runtime/engine/limits';
import { addRecord, addRecordUnless } from '../../src/bot/modules/plugin-runtime/runtime/store';
import { planRun } from '../../src/bot/modules/plugin-runtime/runtime/timers';

const G = '900000000000000001';
const rec = (id: number, values: Record<string, string | number> = { idea: `i${id}` }) => ({ id, createdAt: '2026-12-20T00:00:00.000Z', by: '1', values });
const list = (n: number) => ({ lists: { ideas: { next: n + 1, items: Array.from({ length: n }, (_, i) => rec(i + 1)) } } });
/** Reruns the last update of the file on a newer copy, as the flush does; true when the rerun was refused. */
const refusedOn = (key: string, newer: unknown) => !rerunUpdate(key, state.fns.get(key)!, copy(newer)).ok;

beforeEach(() => {
  state.files.clear();
  state.fns.clear();
});

describe('Add to a list on a flush rerun', () => {
  it('refuses when another node filled the list', () => {
    state.files.set('global/records-p.json', list(0));
    expect(addRecord('p', null, 'ideas', '1', { idea: 'new' }).id).toBe(1);
    expect(refusedOn('global/records-p.json', { lists: { ideas: { next: 1, items: Array.from({ length: LIMITS.recordsMax }, (_, i) => rec(i + 2)) } } })).toBe(true);
  });

  it('refuses when another node added a record first, so the reported number would be wrong', () => {
    expect(addRecord('p', null, 'ideas', '1', { idea: 'new' }).id).toBe(1);
    expect(refusedOn('global/records-p.json', list(1))).toBe(true);
  });

  it('stores the same record when nothing else changed', () => {
    const added = addRecord('p', null, 'ideas', '1', { idea: 'new' });
    const again = rerunUpdate('global/records-p.json', state.fns.get('global/records-p.json')!, list(0));
    expect(again.ok && (again.value as any).lists.ideas.items).toEqual([added]);
  });

  it('refuses a full list in plain words on the first run', () => {
    state.files.set('global/records-p.json', list(LIMITS.recordsMax));
    expect(() => addRecord('p', null, 'ideas', '1', { idea: 'new' })).toThrow(`list "ideas" is full (${LIMITS.recordsMax} records); remove some first`);
  });
});

describe('Add only when nothing matches, on a flush rerun', () => {
  const clash = (r: { values: Record<string, string | number> }) => r.values.idea === 'tea';

  it('refuses when another node added a matching record after this one was added', () => {
    expect('added' in addRecordUnless('p', null, 'ideas', '1', { idea: 'tea' }, clash)).toBe(true);
    expect(refusedOn('global/records-p.json', { lists: { ideas: { next: 2, items: [rec(1, { idea: 'tea' })] } } })).toBe(true);
  });

  it('refuses when the matching record is gone, since the run already took its Already there path', () => {
    state.files.set('global/records-p.json', { lists: { ideas: { next: 2, items: [rec(1, { idea: 'tea' })] } } });
    expect('existing' in addRecordUnless('p', null, 'ideas', '1', { idea: 'tea' }, clash)).toBe(true);
    expect(refusedOn('global/records-p.json', list(0))).toBe(true);
  });

  it('refuses when another node filled the list', () => {
    expect('added' in addRecordUnless('p', null, 'ideas', '1', { idea: 'tea' }, clash)).toBe(true);
    expect(refusedOn('global/records-p.json', { lists: { ideas: { next: 1, items: Array.from({ length: LIMITS.recordsMax }, (_, i) => rec(i + 2)) } } })).toBe(true);
  });
});

describe('Plan a run on a rerun', () => {
  it('refuses when the plugin reached its planned run limit', () => {
    planRun(G, 'p', { timerId: 'end', at: 2000, value: '', userId: '1', channelId: '' }, 1000);
    const full = { next: 999, every: {}, runs: Array.from({ length: LIMITS.plannedRunsMax }, (_, i) => ({ timerId: 'end', at: 5000 + i, value: '', userId: '1', channelId: '', id: i + 1, pluginId: 'p', planned: 1000 })) };
    expect(refusedOn(`${G}/timers.json`, full)).toBe(true);
  });
});
