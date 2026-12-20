import { beforeEach, describe, expect, it, vi } from 'vitest';

import { PluginDef, ScheduleTrigger } from '../../src/bot/modules/plugin-runtime/engine/types';

// NB88 data-5, data-6, data-7 and data-11: the plugin clock against an in-memory data layer that can be not ready for
// a guild (a Postgres bot still reading it) or refuse its writes.

const state = vi.hoisted(() => ({
  files: new Map<string, unknown>(),
  plugins: [] as unknown[],
  enabledAt: {} as Record<string, number>,
  listKnown: false,
  backend: 'file' as 'file' | 'postgres',
  wsStates: new Map<string, string>(),
  refuse: new Set<string>(),
}));

vi.mock('../../src/bot/internalSetup/utils/dataManager', async importOriginal => ({
  ...(await importOriginal<object>()),
  loadModuleData: (file: string, guild: string, _module: string, fallback: unknown) => {
    if (state.backend === 'postgres' && state.wsStates.get(guild) !== 'ready') return fallback;
    const v = state.files.get(`${guild}/${file}`);
    return v === undefined ? fallback : JSON.parse(JSON.stringify(v));
  },
  updateModuleData: (file: string, guild: string, _module: string, fallback: unknown, fn: (c: unknown) => unknown) => {
    if (state.refuse.has(guild)) return { outcome: 'refused', cause: 'not-ready' };
    if (state.backend === 'postgres' && state.wsStates.get(guild) !== 'ready') return { outcome: 'refused', cause: 'not-ready' };
    const v = state.files.get(`${guild}/${file}`);
    state.files.set(`${guild}/${file}`, JSON.parse(JSON.stringify(fn(v === undefined ? fallback : JSON.parse(JSON.stringify(v))))));
    return { outcome: 'saved' };
  },
}));

vi.mock('../../src/utils/envLoader', async importOriginal => ({
  ...(await importOriginal<object>()),
  resolveDataBackend: () => state.backend,
}));

vi.mock('../../src/bot/internalSetup/utils/dataBackends/workingSet', async importOriginal => ({
  ...(await importOriginal<object>()),
  getWorkingSet: () => ({ stateOf: (g: string) => state.wsStates.get(g) ?? null }),
}));

vi.mock('../../src/bot/modules/plugin-runtime/runtime/store', () => ({
  MODULE_NAME: 'plugin-runtime',
  listPlugins: () => state.plugins,
  pluginEnabledAt: (id: string) => state.enabledAt[id],
  pluginListKnown: () => state.listKnown,
}));

import { getRuns } from '../../src/bot/modules/plugin-runtime/runtime/runLog';
import { claimRound, indexGuild, listPlannedRuns, planRun, resetTimeIndex, tick, TimedRunner } from '../../src/bot/modules/plugin-runtime/runtime/timers';

const G = '900000000000000001';
const G2 = '900000000000000002';
const T0 = 1_797_600_000_000;
const request = (timerId: string, at: number, value = '') => ({ timerId, at, value, userId: '444444444444444444', channelId: '333333333333333333' });
const timerPlugin = (id: string, enabled = true, timerId = 'end') =>
  ({ id, enabled, triggers: [{ id: `t-${timerId}`, type: 'timer', timerId, actions: [] }] }) as unknown as PluginDef;

const fakeClient = (ids: string[]) => ({ guilds: { cache: new Map(ids.map(id => [id, { id }])) } }) as never;

function recorder(fail = false) {
  const planned: string[] = [];
  const rounds: string[] = [];
  const runner: TimedRunner = {
    planned: async (guild, run) => {
      planned.push(`${guild.id}:${run.pluginId}:${run.value}`);
      if (fail) throw new Error('the run broke');
    },
    round: async (guild, plugin, trigger) => { rounds.push(`${guild.id}:${plugin.id}/${trigger.id}`); },
  };
  return { runner, planned, rounds };
}

beforeEach(() => {
  state.files.clear();
  state.plugins = [];
  state.enabledAt = {};
  state.listKnown = false;
  state.backend = 'file';
  state.wsStates.clear();
  state.refuse.clear();
  resetTimeIndex();
});

describe('data-5: a guild whose data is still loading', () => {
  it('keeps the stored Every N minutes time and runs the round on time once the data is ready', () => {
    state.backend = 'postgres';
    state.wsStates.set(G, 'ready');
    expect(claimRound(G, 'p/t', 60, T0)).toBe(false);
    resetTimeIndex();
    state.wsStates.set(G, 'hydrating');
    indexGuild(G);
    expect(claimRound(G, 'p/t', 60, T0 + 30 * 60_000)).toBe(false);
    state.wsStates.set(G, 'ready');
    expect((state.files.get(`${G}/timers.json`) as { every: Record<string, number> }).every['p/t']).toBe(T0);
    expect(claimRound(G, 'p/t', 60, T0 + 60 * 60_000)).toBe(true);
  });

  it('takes the claim from the stored time, not from what this process read before', () => {
    expect(claimRound(G, 'p/t', 60, T0)).toBe(false);
    const doc = state.files.get(`${G}/timers.json`) as { every: Record<string, number> };
    state.files.set(`${G}/timers.json`, { ...doc, every: { 'p/t': T0 + 50 * 60_000 } });
    expect(claimRound(G, 'p/t', 60, T0 + 60 * 60_000)).toBe(false);
    expect(claimRound(G, 'p/t', 60, T0 + 110 * 60_000)).toBe(true);
  });

  it('finds the planned runs of a guild once its data is ready, without waiting for the 10 minute read', async () => {
    state.backend = 'postgres';
    state.wsStates.set(G, 'ready');
    state.plugins = [timerPlugin('p')];
    planRun(G, 'p', request('end', T0 + 1000, 'kept'), T0);
    resetTimeIndex();
    state.wsStates.set(G, 'hydrating');
    const { runner, planned } = recorder();
    const client = fakeClient([G]);
    await tick(client, runner, T0 + 2000);
    expect(planned).toEqual([]);
    state.wsStates.set(G, 'ready');
    await tick(client, runner, T0 + 7000);
    expect(planned).toEqual([`${G}:p:kept`]);
  });
});

describe('data-6: one guild that refuses its writes', () => {
  it('does not stop the planned runs of the other guilds or the rounds', async () => {
    const trigger: ScheduleTrigger = { id: 'tip', type: 'schedule', minutes: 5, actions: [] };
    state.plugins = [timerPlugin('p'), { id: 'tips', enabled: true, triggers: [trigger] } as unknown as PluginDef];
    planRun(G, 'p', request('end', T0 + 1000, 'refused'), T0);
    planRun(G2, 'p', request('end', T0 + 1000, 'other'), T0);
    state.files.set(`${G2}/timers.json`, { ...(state.files.get(`${G2}/timers.json`) as object), every: { 'tips/tip': T0 - 10 * 60_000 } });
    state.files.set(`${G}/timers.json`, { ...(state.files.get(`${G}/timers.json`) as object), runs: [
      ...(state.files.get(`${G}/timers.json`) as { runs: unknown[] }).runs,
      { ...request('gone', T0 + 500), id: 99, pluginId: 'deleted', planned: T0 },
    ] });
    state.refuse.add(G);
    const { runner, planned, rounds } = recorder();
    await tick(fakeClient([G, G2]), runner, T0 + 2000);
    expect(planned).toContain(`${G2}:p:other`);
    expect(rounds).toContain(`${G2}:tips/tip`);
  });
});

describe('data-7: planned runs stay stored until they ran', () => {
  it('keeps the run of a turned-off plugin and starts it once the plugin is on again', async () => {
    state.plugins = [timerPlugin('giveaway', false)];
    planRun(G, 'giveaway', request('end', T0 + 1000, 'draw'), T0);
    const { runner, planned } = recorder();
    const client = fakeClient([G]);
    await tick(client, runner, T0 + 2000);
    expect(planned).toEqual([]);
    expect(listPlannedRuns(G, 'giveaway').length).toBe(1);
    state.plugins = [timerPlugin('giveaway', true)];
    await tick(client, runner, T0 + 7000);
    expect(planned).toEqual([`${G}:giveaway:draw`]);
    expect(listPlannedRuns(G, 'giveaway')).toEqual([]);
  });

  it('removes a run that failed only after it ran, and does not start it twice', async () => {
    state.plugins = [timerPlugin('p')];
    planRun(G, 'p', request('end', T0 + 1000, 'once'), T0);
    const { runner, planned } = recorder(true);
    const client = fakeClient([G]);
    await tick(client, runner, T0 + 2000);
    await tick(client, runner, T0 + 7000);
    expect(planned).toEqual([`${G}:p:once`]);
    expect(listPlannedRuns(G, 'p')).toEqual([]);
  });

  it('starts again a run that a stop cut off before it finished', async () => {
    state.plugins = [timerPlugin('p')];
    planRun(G, 'p', request('end', T0 + 1000, 'again'), T0);
    let cut = true;
    const planned: string[] = [];
    const runner: TimedRunner = {
      planned: async (_g, run) => {
        planned.push(run.value);
        if (cut) await new Promise(() => undefined);
      },
      round: async () => undefined,
    };
    void tick(fakeClient([G]), runner, T0 + 2000);
    await new Promise(resolve => setImmediate(resolve));
    expect(listPlannedRuns(G, 'p').length).toBe(1);
    cut = false;
    resetTimeIndex();
    await tick(fakeClient([G]), runner, T0 + 7000);
    expect(planned).toEqual(['again', 'again']);
    expect(listPlannedRuns(G, 'p')).toEqual([]);
  });

  it('drops a run whose trigger is gone and records why in the run log', async () => {
    state.plugins = [timerPlugin('q', true, 'other')];
    planRun(G, 'q', request('end', T0 + 1000), T0);
    const { runner, planned } = recorder();
    await tick(fakeClient([G]), runner, T0 + 2000);
    expect(planned).toEqual([]);
    expect(listPlannedRuns(G, 'q')).toEqual([]);
    expect(getRuns('q')[0]).toMatchObject({ ok: false, triggerType: 'timer', guildId: G });
    expect(getRuns('q')[0].error).toContain('no Planned time reached trigger');
  });

  it('drops the runs of a deleted plugin once no plugin is left, and logs why', async () => {
    state.listKnown = true;
    planRun(G, 'gone', request('end', T0 + 1000), T0);
    const { runner, planned } = recorder();
    await tick(fakeClient([G]), runner, T0 + 2000);
    expect(planned).toEqual([]);
    expect(listPlannedRuns(G, 'gone')).toEqual([]);
    expect(getRuns('gone')[0].error).toContain('its plugin was deleted');
  });

  it('keeps runs while the plugin list was not read yet', async () => {
    planRun(G, 'p', request('end', T0 + 1000), T0);
    const { runner } = recorder();
    await tick(fakeClient([G]), runner, T0 + 2000);
    expect(listPlannedRuns(G, 'p').length).toBe(1);
  });
});

describe('data-11: a plugin turned on again', () => {
  it('counts an Every N minutes round from when the plugin was turned on', () => {
    expect(claimRound(G, 'p/t', 60, T0)).toBe(false);
    expect(claimRound(G, 'p/t', 60, T0 + 60 * 60_000)).toBe(true);
    const onAgain = T0 + 7 * 24 * 60 * 60_000;
    expect(claimRound(G, 'p/t', 60, onAgain + 30_000, onAgain)).toBe(false);
    expect(claimRound(G, 'p/t', 60, onAgain + 30 * 60_000, onAgain)).toBe(false);
    expect(claimRound(G, 'p/t', 60, onAgain + 60 * 60_000, onAgain)).toBe(true);
  });
});
