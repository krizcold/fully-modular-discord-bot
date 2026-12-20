/**
 * Time for plugins: planned runs and Every N minutes rounds, kept per server so a restart
 * loses neither, the waits between uses, and the one clock that starts timed runs for
 * every plugin.
 *
 *   /data/<guild>/plugin-runtime/timers.json          planned runs, and when each Every N minutes trigger last ran
 *   /data/<guild>/plugin-runtime/waits-<plugin>.json  when each wait between uses ends
 */
import { Client, Guild } from 'discord.js';
import { loadModuleData, updateModuleData } from '@internal/utils/dataManager';
import { PlanRequest } from '../engine/executor';
import { LIMITS } from '../engine/limits';
import { PluginDef, ScheduleTrigger } from '../engine/types';
import { getWorkingSet } from '@internal/utils/dataBackends/workingSet';
import { resolveDataBackend } from '../../../../utils/envLoader';
import { listPlugins, MODULE_NAME, pluginEnabledAt, pluginListKnown } from './store';
import { recordRun } from './runLog';

export interface PlannedRun extends PlanRequest {
  id: number;
  pluginId: string;
  /** When it was planned, in ms. */
  planned: number;
}

interface TimersDoc {
  next: number;
  runs: PlannedRun[];
  /** "<plugin>/<trigger>" to when that Every N minutes trigger last ran, in ms. */
  every: Record<string, number>;
}

const TIMERS_FILE = 'timers.json';
const EMPTY_TIMERS: TimersDoc = { next: 1, runs: [], every: {} };

function cleanTimers(doc: TimersDoc | null): TimersDoc {
  return {
    next: doc && Number.isInteger(doc.next) && doc.next > 0 ? doc.next : 1,
    runs: doc && Array.isArray(doc.runs) ? doc.runs : [],
    every: doc && doc.every && typeof doc.every === 'object' ? doc.every : {},
  };
}

function readTimers(guildId: string): TimersDoc {
  return cleanTimers(loadModuleData<TimersDoc>(TIMERS_FILE, guildId, MODULE_NAME, EMPTY_TIMERS));
}

function writeTimers(guildId: string, change: (doc: TimersDoc) => TimersDoc): void {
  const tracked = updateModuleData<TimersDoc>(TIMERS_FILE, guildId, MODULE_NAME, EMPTY_TIMERS, current => change(cleanTimers(current)));
  if (tracked.outcome !== 'saved') throw new Error(`the planned runs were not stored (${tracked.outcome})`);
}

/** The soonest planned run of each server this process has read, so the clock opens only servers with one due. */
const soonest = new Map<string, number>();
/** When each Every N minutes trigger last ran, per server. */
const lastRounds = new Map<string, Record<string, number>>();

function noteSoonest(guildId: string, runs: PlannedRun[]): void {
  if (runs.length === 0) soonest.delete(guildId);
  else soonest.set(guildId, Math.min(...runs.map(r => r.at)));
}

export function planRun(guildId: string, pluginId: string, request: PlanRequest, now = Date.now()): PlannedRun {
  let added: PlannedRun | null = null;
  writeTimers(guildId, doc => {
    if (doc.runs.filter(r => r.pluginId === pluginId).length >= LIMITS.plannedRunsMax) {
      throw new Error(`this plugin already has ${LIMITS.plannedRunsMax} planned runs in this server; cancel some first`);
    }
    const run: PlannedRun = { ...request, id: doc.next, pluginId, planned: now };
    added = run;
    return { ...doc, next: doc.next + 1, runs: [...doc.runs, run] };
  });
  const run = added as PlannedRun | null;
  if (!run) throw new Error('the run was not planned');
  const current = soonest.get(guildId);
  if (current === undefined || run.at < current) soonest.set(guildId, run.at);
  return run;
}

/** Removes a plugin's planned runs of one trigger, those carrying `value` when one is given. Answers how many went. */
export function cancelRuns(guildId: string, pluginId: string, timerId: string, value?: string): number {
  let removed = 0;
  let left: PlannedRun[] | null = null;
  writeTimers(guildId, doc => {
    const runs = doc.runs.filter(r => !(r.pluginId === pluginId && r.timerId === timerId && (value === undefined || r.value === value)));
    removed = doc.runs.length - runs.length;
    left = runs;
    return removed ? { ...doc, runs } : doc;
  });
  if (left) noteSoonest(guildId, left);
  return removed;
}

export function listPlannedRuns(guildId: string, pluginId: string): PlannedRun[] {
  return readTimers(guildId).runs.filter(r => r.pluginId === pluginId).sort((a, b) => a.at - b.at || a.id - b.id);
}

/** What the clock does with a due run: start it, keep it for later (its plugin is off), or drop it for the reason given. */
export type RunVerdict = 'run' | 'hold' | { drop: string };

/** Runs that ran but whose removal from the store has not landed yet, per server, so they do not start again. */
const ranUnremoved = new Map<string, Set<number>>();
/** Servers that keep due runs of a turned-off plugin, and those plugins, so they are read again once it is turned on. */
const heldFor = new Map<string, Set<string>>();

const ranIn = (guildId: string): Set<number> => ranUnremoved.get(guildId) ?? new Set();

/**
 * The runs whose time has come, soonest first, at most `max`. They stay in the store until finishRun removes them, so
 * a run that never finished (a stop or a crash) starts again. Runs judged 'hold' stay too; runs judged drop are removed
 * now and reported through dropped.
 */
export function dueRuns(
  guildId: string,
  now: number,
  max: number,
  judge: (run: PlannedRun) => RunVerdict = () => 'run',
  dropped: (run: PlannedRun, reason: string) => void = () => undefined,
): PlannedRun[] {
  const doc = readTimers(guildId);
  const ran = ranIn(guildId);
  const due: PlannedRun[] = [];
  const drops = new Map<number, string>();
  const held = new Set<string>();
  for (const run of doc.runs.filter(r => r.at <= now && !ran.has(r.id)).sort((a, b) => a.at - b.at || a.id - b.id)) {
    const verdict = judge(run);
    if (verdict === 'hold') held.add(run.pluginId);
    else if (verdict !== 'run') drops.set(run.id, verdict.drop);
    else if (due.length < max) due.push(run);
  }
  if (drops.size) {
    writeTimers(guildId, current => ({ ...current, runs: current.runs.filter(r => !drops.has(r.id)) }));
    for (const run of doc.runs) if (drops.has(run.id)) dropped(run, drops.get(run.id)!);
  }
  if (held.size) heldFor.set(guildId, held);
  else heldFor.delete(guildId);
  noteSoonest(guildId, doc.runs.filter(r => !drops.has(r.id) && !ran.has(r.id) && !(r.at <= now && held.has(r.pluginId))));
  return due;
}

/** Removes a run that ran. When the store refuses, the run is kept from starting again and the removal is tried on the next tick. */
export function finishRun(guildId: string, runId: number): void {
  const ran = ranIn(guildId);
  ran.add(runId);
  ranUnremoved.set(guildId, ran);
  removeRan(guildId);
}

function removeRan(guildId: string): void {
  const ran = ranUnremoved.get(guildId);
  if (!ran?.size) return;
  const ids = new Set(ran);
  try {
    writeTimers(guildId, doc => ({ ...doc, runs: doc.runs.filter(r => !ids.has(r.id)) }));
  } catch (error) {
    console.warn(`[PluginRuntime] Could not remove finished planned runs in server ${guildId}; trying again on the next tick:`, error instanceof Error ? error.message : error);
    return;
  }
  for (const id of ids) ran.delete(id);
  if (ran.size === 0) ranUnremoved.delete(guildId);
}

/** Answers false when the server's data is not loaded yet (a Postgres bot still reading it), so a read would see defaults. */
export function guildDataReady(guildId: string): boolean {
  if (resolveDataBackend() !== 'postgres') return true;
  const ws = getWorkingSet();
  if (!ws) return true;
  const state = ws.stateOf(guildId);
  return state !== null && state !== 'hydrating' && state !== 'failed';
}

/**
 * Whether an Every N minutes trigger should run in this server now, and if so marks it as run.
 * A trigger seen for the first time starts counting now, so its first run comes N minutes later; a plugin turned on
 * again counts from when it was turned on. The claim is taken from the stored time, inside the save.
 */
export function claimRound(guildId: string, key: string, minutes: number, now: number, enabledAt?: number): boolean {
  if (!guildDataReady(guildId)) return false;
  const period = minutes * 60_000;
  const notDue = (last: number | undefined) => {
    if (last === undefined) return false;
    const from = enabledAt !== undefined && enabledAt > last && enabledAt <= now ? enabledAt : last;
    return now - from < period && from <= now;
  };
  const known = lastRounds.get(guildId);
  if (known && notDue(known[key])) return false;
  let due = false;
  let every: Record<string, number> | null = null;
  writeTimers(guildId, doc => {
    const last = doc.every[key];
    every = doc.every;
    if (notDue(last)) {
      due = false;
      return doc;
    }
    due = last !== undefined;
    every = { ...doc.every, [key]: now };
    return { ...doc, every };
  });
  const seen = every as Record<string, number> | null;
  if (seen) lastRounds.set(guildId, seen);
  return due;
}

/** Servers whose data was not loaded when they were read; the clock reads them again on each tick until it is. */
const unindexed = new Set<string>();

/** Reads one server's planned runs and rounds again, for a restart or another process's changes. */
export function indexGuild(guildId: string): void {
  if (!guildDataReady(guildId)) {
    unindexed.add(guildId);
    return;
  }
  try {
    const doc = readTimers(guildId);
    noteSoonest(guildId, doc.runs);
    lastRounds.set(guildId, doc.every);
    unindexed.delete(guildId);
  } catch (error) {
    console.warn(`[PluginRuntime] Could not read the planned runs of server ${guildId}:`, error);
  }
}

/** Forgets what was read and any tick in flight, as a restart does, for tests. */
export function resetTimeIndex(): void {
  busy = false;
  soonest.clear();
  lastRounds.clear();
  ranUnremoved.clear();
  heldFor.clear();
  unindexed.clear();
  ticks = 0;
  indexedAt = 0;
}

const waitsFile = (pluginId: string) => `waits-${pluginId}.json`;

interface WaitsDoc {
  until: Record<string, number>;
}

const EMPTY_WAITS: WaitsDoc = { until: {} };

const cleanWaits = (doc: WaitsDoc | null): WaitsDoc => ({ until: doc && doc.until && typeof doc.until === 'object' ? doc.until : {} });

export function readWait(pluginId: string, guildId: string, key: string): number | undefined {
  const until = cleanWaits(loadModuleData<WaitsDoc>(waitsFile(pluginId), guildId, MODULE_NAME, EMPTY_WAITS)).until[key];
  return typeof until === 'number' ? until : undefined;
}

/** Sets when a wait ends; waits that are over are dropped, and past the limit the ones ending soonest. */
export function setWait(pluginId: string, guildId: string, key: string, until: number, now = Date.now()): void {
  const tracked = updateModuleData<WaitsDoc>(waitsFile(pluginId), guildId, MODULE_NAME, EMPTY_WAITS, current => {
    const kept = Object.entries(cleanWaits(current).until).filter(([k, t]) => k !== key && typeof t === 'number' && t > now);
    kept.push([key, until]);
    kept.sort((a, b) => b[1] - a[1]);
    return { until: Object.fromEntries(kept.slice(0, LIMITS.cooldownsMax)) };
  });
  if (tracked.outcome !== 'saved') throw new Error(`the wait was not stored (${tracked.outcome})`);
}

export interface TimedRunner {
  planned(guild: Guild, run: PlannedRun): Promise<void>;
  round(guild: Guild, plugin: PluginDef, trigger: ScheduleTrigger): Promise<void>;
}

const TICK_MS = 5_000;
/** Every N minutes triggers are looked at on every sixth tick, so every 30 seconds. */
const ROUND_TICKS = 6;
const REINDEX_MS = 10 * 60_000;
/** Planned runs one tick starts; the rest start on the next tick. */
const RUNS_PER_TICK = 25;

let clock: NodeJS.Timeout | null = null;
let ticks = 0;
let busy = false;
let indexedAt = 0;

/** One pass of the clock: starts the planned runs that are due and the Every N minutes rounds. */
export async function tick(client: Client, runner: TimedRunner, now = Date.now()): Promise<void> {
  if (busy) return;
  busy = true;
  const started: Array<Promise<void>> = [];
  const start = (what: string, work: () => Promise<void>) => started.push(work().catch(error => console.error(`[PluginRuntime] ${what} failed:`, error)));
  try {
    if (now - indexedAt >= REINDEX_MS) {
      for (const guildId of client.guilds.cache.keys()) indexGuild(guildId);
      indexedAt = now;
    }
    for (const guildId of [...unindexed]) {
      if (client.guilds.cache.has(guildId)) indexGuild(guildId);
      else unindexed.delete(guildId);
    }
    const plugins = new Map(listPlugins().map(p => [p.id, p]));
    for (const [guildId, held] of [...heldFor]) {
      if ([...held].some(id => plugins.get(id)?.enabled)) indexGuild(guildId);
    }
    for (const guildId of [...ranUnremoved.keys()]) removeRan(guildId);
    let listKnown: boolean | null = null;
    const judge = (run: PlannedRun): RunVerdict => {
      const plugin = plugins.get(run.pluginId);
      if (!plugin) {
        listKnown ??= plugins.size > 0 || pluginListKnown();
        return listKnown ? { drop: 'its plugin was deleted' } : 'hold';
      }
      if (!plugin.enabled) return 'hold';
      if (!plugin.triggers.some(t => t.type === 'timer' && t.timerId === run.timerId)) return { drop: `the plugin has no Planned time reached trigger for "${run.timerId}"` };
      return 'run';
    };
    const dropped = (guildId: string) => (run: PlannedRun, reason: string) => {
      console.log(`[PluginRuntime] Dropped planned run ${run.pluginId}/${run.timerId} in server ${guildId}: ${reason}`);
      recordRun(run.pluginId, { at: new Date(now).toISOString(), triggerId: run.timerId, triggerType: 'timer', guildId, ok: false, steps: 0, ms: 0, error: `The planned run was dropped: ${reason}.`, log: [] });
    };
    let budget = RUNS_PER_TICK;
    for (const [guildId, at] of [...soonest]) {
      if (budget <= 0) break;
      const guild = client.guilds.cache.get(guildId);
      if (at > now || !guild || !guildDataReady(guildId)) continue;
      let due: PlannedRun[] = [];
      try {
        due = dueRuns(guildId, now, budget, judge, dropped(guildId));
      } catch (error) {
        console.warn(`[PluginRuntime] Could not read or change the planned runs of server ${guildId}:`, error instanceof Error ? error.message : error);
        continue;
      }
      budget -= due.length;
      for (const run of due) {
        start(`Planned run ${run.pluginId}/${run.timerId}`, async () => {
          try {
            await runner.planned(guild, run);
          } finally {
            finishRun(guildId, run.id);
          }
        });
      }
    }
    if (ticks++ % ROUND_TICKS === 0) {
      for (const plugin of plugins.values()) {
        if (!plugin.enabled) continue;
        for (const trigger of plugin.triggers) {
          if (trigger.type !== 'schedule') continue;
          let servers = 0;
          for (const guild of client.guilds.cache.values()) {
            if (servers >= LIMITS.scheduleServersMax) break;
            let due = false;
            try {
              due = claimRound(guild.id, `${plugin.id}/${trigger.id}`, trigger.minutes, now, pluginEnabledAt(plugin.id));
            } catch (error) {
              console.warn(`[PluginRuntime] Could not check ${plugin.id}/${trigger.id} in server ${guild.id}:`, error);
            }
            if (!due) continue;
            servers++;
            start(`Every ${trigger.minutes} minutes ${plugin.id}/${trigger.id}`, () => runner.round(guild, plugin, trigger));
          }
        }
      }
    }
  } catch (error) {
    console.error('[PluginRuntime] The plugin clock failed:', error);
  } finally {
    await Promise.allSettled(started);
    busy = false;
  }
}

export function startClock(client: Client, runner: TimedRunner): void {
  stopClock();
  indexedAt = 0;
  clock = setInterval(() => void tick(client, runner), TICK_MS);
  clock.unref?.();
}

export function stopClock(): void {
  if (clock) clearInterval(clock);
  clock = null;
}
