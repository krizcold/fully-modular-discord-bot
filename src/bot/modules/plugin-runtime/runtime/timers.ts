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
import { listPlugins, MODULE_NAME } from './store';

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
  let full = false;
  writeTimers(guildId, doc => {
    if (doc.runs.filter(r => r.pluginId === pluginId).length >= LIMITS.plannedRunsMax) {
      full = true;
      return doc;
    }
    const run: PlannedRun = { ...request, id: doc.next, pluginId, planned: now };
    added = run;
    return { ...doc, next: doc.next + 1, runs: [...doc.runs, run] };
  });
  if (full) throw new Error(`this plugin already has ${LIMITS.plannedRunsMax} planned runs in this server; cancel some first`);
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

/** Takes the runs whose time has come out of the store, soonest first, at most `max`. */
export function takeDueRuns(guildId: string, now: number, max: number): PlannedRun[] {
  let due: PlannedRun[] = [];
  let left: PlannedRun[] | null = null;
  writeTimers(guildId, doc => {
    due = doc.runs.filter(r => r.at <= now).sort((a, b) => a.at - b.at || a.id - b.id).slice(0, max);
    const taken = new Set(due.map(r => r.id));
    left = doc.runs.filter(r => !taken.has(r.id));
    return due.length ? { ...doc, runs: left } : doc;
  });
  if (left) noteSoonest(guildId, left);
  return due;
}

/**
 * Whether an Every N minutes trigger should run in this server now, and if so marks it as run.
 * A trigger seen for the first time starts counting now, so its first run comes N minutes later.
 */
export function claimRound(guildId: string, key: string, minutes: number, now: number): boolean {
  let rounds = lastRounds.get(guildId);
  if (!rounds) {
    rounds = readTimers(guildId).every;
    lastRounds.set(guildId, rounds);
  }
  const last = rounds[key];
  if (last !== undefined && now - last < minutes * 60_000 && last <= now) return false;
  writeTimers(guildId, doc => ({ ...doc, every: { ...doc.every, [key]: now } }));
  lastRounds.set(guildId, { ...rounds, [key]: now });
  return last !== undefined;
}

/** Reads one server's planned runs and rounds again, for a restart or another process's changes. */
export function indexGuild(guildId: string): void {
  try {
    const doc = readTimers(guildId);
    noteSoonest(guildId, doc.runs);
    lastRounds.set(guildId, doc.every);
  } catch (error) {
    console.warn(`[PluginRuntime] Could not read the planned runs of server ${guildId}:`, error);
  }
}

/** Forgets what was read, for tests. */
export function resetTimeIndex(): void {
  soonest.clear();
  lastRounds.clear();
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
    let budget = RUNS_PER_TICK;
    for (const [guildId, at] of [...soonest]) {
      if (budget <= 0) break;
      const guild = client.guilds.cache.get(guildId);
      if (at > now || !guild) continue;
      const due = takeDueRuns(guildId, now, budget);
      budget -= due.length;
      for (const run of due) start(`Planned run ${run.pluginId}/${run.timerId}`, () => runner.planned(guild, run));
    }
    if (ticks++ % ROUND_TICKS === 0) {
      for (const plugin of listPlugins()) {
        if (!plugin.enabled) continue;
        for (const trigger of plugin.triggers) {
          if (trigger.type !== 'schedule') continue;
          let servers = 0;
          for (const guild of client.guilds.cache.values()) {
            if (servers >= LIMITS.scheduleServersMax) break;
            let due = false;
            try {
              due = claimRound(guild.id, `${plugin.id}/${trigger.id}`, trigger.minutes, now);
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
