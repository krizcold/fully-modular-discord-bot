/** The last runs of each plugin in this process, for Plugin Studio's run log. Not stored. */
import { LIMITS } from '../engine/limits';

export interface RunRecord {
  at: string;
  triggerId: string;
  triggerType: string;
  guildId: string | null;
  ok: boolean;
  steps: number;
  ms: number;
  error?: string;
  log: string[];
}

const RUNS_KEY = Symbol.for('smdb.pluginRuntime.runs');
const holder = globalThis as unknown as Record<symbol, Map<string, RunRecord[]> | undefined>;
// Kept on globalThis so a hot reload of the module keeps the log.
const runs: Map<string, RunRecord[]> = holder[RUNS_KEY] ?? (holder[RUNS_KEY] = new Map());

export function recordRun(pluginId: string, record: RunRecord): void {
  const list = runs.get(pluginId) ?? [];
  list.unshift({ ...record, log: record.log.slice(0, 20).map(l => l.slice(0, 300)) });
  runs.set(pluginId, list.slice(0, LIMITS.runLogMax));
}

export function getRuns(pluginId: string): RunRecord[] {
  return runs.get(pluginId) ?? [];
}

export function clearRuns(pluginId: string): void {
  runs.delete(pluginId);
}
