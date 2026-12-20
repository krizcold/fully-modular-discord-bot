import { beforeEach, describe, expect, it, vi } from 'vitest';

import { PluginDef, ScheduleTrigger } from '../../src/bot/modules/plugin-runtime/engine/types';
import { LIMITS } from '../../src/bot/modules/plugin-runtime/engine/limits';

// The store of planned runs, rounds and waits, and the shared clock, against an in-memory data layer.

const state = vi.hoisted(() => ({ files: new Map<string, unknown>(), plugins: [] as unknown[] }));

vi.mock('../../src/bot/internalSetup/utils/dataManager', async importOriginal => ({
  ...(await importOriginal<object>()),
  loadModuleData: (file: string, guild: string, _module: string, fallback: unknown) => {
    const v = state.files.get(`${guild}/${file}`);
    return v === undefined ? fallback : JSON.parse(JSON.stringify(v));
  },
  updateModuleData: (file: string, guild: string, _module: string, fallback: unknown, fn: (c: unknown) => unknown) => {
    const v = state.files.get(`${guild}/${file}`);
    state.files.set(`${guild}/${file}`, JSON.parse(JSON.stringify(fn(v === undefined ? fallback : JSON.parse(JSON.stringify(v))))));
    return { outcome: 'saved' };
  },
}));

vi.mock('../../src/utils/envLoader', async importOriginal => ({
  ...(await importOriginal<object>()),
  resolveDataBackend: () => 'file',
}));

vi.mock('../../src/bot/modules/plugin-runtime/runtime/store', () => ({
  MODULE_NAME: 'plugin-runtime',
  listPlugins: () => state.plugins,
  pluginEnabledAt: () => undefined,
  pluginListKnown: () => false,
}));

import {
  cancelRuns, claimRound, dueRuns, finishRun, indexGuild, listPlannedRuns, planRun, readWait, resetTimeIndex, setWait, tick, TimedRunner,
} from '../../src/bot/modules/plugin-runtime/runtime/timers';

const timerPlugin = (id: string) => ({ id, enabled: true, triggers: [{ id: 't', type: 'timer', timerId: 'end', actions: [] }] }) as unknown as PluginDef;

const G = '900000000000000001';
const G2 = '900000000000000002';
const T0 = 1_797_600_000_000;
const request = (timerId: string, at: number, value = '') => ({ timerId, at, value, userId: '444444444444444444', channelId: '333333333333333333' });

function fakeClient(ids: string[]) {
  const guilds = new Map(ids.map(id => [id, { id }]));
  return { guilds: { cache: guilds } } as never;
}

function recorder() {
  const planned: string[] = [];
  const rounds: string[] = [];
  const runner: TimedRunner = {
    planned: async (guild, run) => { planned.push(`${guild.id}:${run.timerId}:${run.value}`); },
    round: async (guild, plugin, trigger) => { rounds.push(`${guild.id}:${plugin.id}/${trigger.id}`); },
  };
  return { runner, planned, rounds };
}

beforeEach(() => {
  state.files.clear();
  state.plugins = [];
  resetTimeIndex();
});

describe('planned runs in the store', () => {
  it('keeps, lists, cancels and hands out due runs soonest first', () => {
    planRun(G, 'p', request('end', T0 + 2000, 'b'), T0);
    planRun(G, 'p', request('end', T0 + 1000, 'a'), T0);
    planRun(G, 'p', request('other', T0 + 5000), T0);
    planRun(G, 'q', request('end', T0 + 1000, 'a'), T0);
    expect(listPlannedRuns(G, 'p').map(r => r.value)).toEqual(['a', 'b', '']);
    expect(cancelRuns(G, 'p', 'end', 'b')).toBe(1);
    expect(cancelRuns(G, 'p', 'end', 'b')).toBe(0);
    const due = dueRuns(G, T0 + 3000, 10);
    expect(due.map(r => `${r.pluginId}:${r.value}`)).toEqual(['p:a', 'q:a']);
    for (const run of due) finishRun(G, run.id);
    expect(listPlannedRuns(G, 'p').map(r => r.timerId)).toEqual(['other']);
    expect(cancelRuns(G, 'p', 'other')).toBe(1);
  });

  it('refuses more planned runs than the limit for one plugin in one server', () => {
    const doc = { next: 1, every: {}, runs: Array.from({ length: LIMITS.plannedRunsMax }, (_, i) => ({ ...request('end', T0 + i), id: i + 1, pluginId: 'p', planned: T0 })) };
    state.files.set(`${G}/timers.json`, doc);
    expect(() => planRun(G, 'p', request('end', T0), T0)).toThrow(`already has ${LIMITS.plannedRunsMax} planned runs`);
    expect(() => planRun(G, 'other', request('end', T0), T0)).not.toThrow();
  });

  it('starts an Every N minutes count on first sight and runs it once each period', () => {
    expect(claimRound(G, 'p/t', 10, T0)).toBe(false);
    expect(claimRound(G, 'p/t', 10, T0 + 5 * 60_000)).toBe(false);
    expect(claimRound(G, 'p/t', 10, T0 + 10 * 60_000)).toBe(true);
    expect(claimRound(G, 'p/t', 10, T0 + 15 * 60_000)).toBe(false);
    resetTimeIndex();
    expect(claimRound(G, 'p/t', 10, T0 + 16 * 60_000)).toBe(false);
    expect(claimRound(G, 'p/t', 10, T0 + 21 * 60_000)).toBe(true);
  });

  it('keeps waits, drops those that are over and caps how many it keeps', () => {
    setWait('p', G, 'a:1', T0 + 1000, T0);
    setWait('p', G, 'b:1', T0 + 5000, T0);
    expect(readWait('p', G, 'a:1')).toBe(T0 + 1000);
    setWait('p', G, 'c:1', T0 + 9000, T0 + 2000);
    expect(readWait('p', G, 'a:1')).toBeUndefined();
    expect(readWait('p', G, 'b:1')).toBe(T0 + 5000);
    expect(readWait('q', G, 'b:1')).toBeUndefined();
    const many = Object.fromEntries(Array.from({ length: LIMITS.cooldownsMax }, (_, i) => [`k${i}`, T0 + 10_000 + i]));
    state.files.set(`${G}/waits-p.json`, { until: many });
    setWait('p', G, 'new', T0 + 99_999, T0);
    const kept = (state.files.get(`${G}/waits-p.json`) as { until: Record<string, number> }).until;
    expect(Object.keys(kept).length).toBe(LIMITS.cooldownsMax);
    expect(kept.new).toBe(T0 + 99_999);
    expect(kept.k0).toBeUndefined();
  });
});

describe('the clock', () => {
  it('starts the due runs of servers it has and leaves the rest', async () => {
    state.plugins = [timerPlugin('p')];
    planRun(G, 'p', request('end', T0 + 1000, 'here'), T0);
    planRun(G2, 'p', request('end', T0 + 1000, 'elsewhere'), T0);
    planRun(G, 'p', request('end', T0 + 60_000, 'later'), T0);
    const { runner, planned } = recorder();
    await tick(fakeClient([G]), runner, T0 + 2000);
    expect(planned).toEqual([`${G}:end:here`]);
    expect(listPlannedRuns(G2, 'p').length).toBe(1);
    expect(listPlannedRuns(G, 'p').map(r => r.value)).toEqual(['later']);
  });

  it('finds planned runs again after a restart', async () => {
    state.plugins = [timerPlugin('p')];
    planRun(G, 'p', request('end', T0 + 1000, 'kept'), T0);
    resetTimeIndex();
    const { runner, planned } = recorder();
    await tick(fakeClient([G]), runner, T0 + 2000);
    expect(planned).toEqual([`${G}:end:kept`]);
  });

  it('runs Every N minutes triggers of turned-on plugins in each server', async () => {
    const trigger: ScheduleTrigger = { id: 'tip', type: 'schedule', minutes: 5, actions: [] };
    state.plugins = [
      { id: 'tips', enabled: true, triggers: [trigger] } as unknown as PluginDef,
      { id: 'off', enabled: false, triggers: [{ ...trigger }] } as unknown as PluginDef,
    ];
    const { runner, rounds } = recorder();
    const client = fakeClient([G, G2]);
    await tick(client, runner, T0);
    expect(rounds).toEqual([]);
    for (let i = 1; i < 6; i++) await tick(client, runner, T0 + i * 5000);
    await tick(client, runner, T0 + 5 * 60_000);
    expect(rounds).toEqual([`${G}:tips/tip`, `${G2}:tips/tip`]);
  });
});

describe('reading planned runs', () => {
  it('survives a server whose data cannot be read', () => {
    state.files.set(`${G}/timers.json`, { next: 'x', runs: 'nope', every: null });
    expect(() => indexGuild(G)).not.toThrow();
    expect(listPlannedRuns(G, 'p')).toEqual([]);
  });
});
