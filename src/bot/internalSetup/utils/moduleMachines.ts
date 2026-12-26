// Which other machines of a Postgres bot run a version of a module that this one does not, by the rows of
// shared_module_status and the versions each machine says it runs (runningRows.ts).

import { resolveDataBackend } from '../../../utils/envLoader';
import { getNodeId } from '../fleet/nodeIdentity';
import { getModuleRegistry } from './moduleRegistry';
import { namesOf } from './privilegedIntents';
import { RUNNING_SQL, runningIn, runningJoin } from './runningRows';
import { rowBackend } from './sharedStore';

const READ_BOUND_MS = 10_000;
const NO_CONNECTION = "this process has no connection to the bot's database";

/** The version of the module whose code is loaded in this process; null when none is. */
export const runningHere = (module: string): string | null => getModuleRegistry().getModule(module)?.sha ?? null;

export const runningStatement = (module: string): { text: string; values: unknown[] } => ({ text: RUNNING_SQL, values: [module, getNodeId(), runningHere(module)] });

/** Corrects the version that this machine, when it has a status row for the module, says it runs. Answers why it could not; null when it did or the bot has no such rows. */
export async function tellRunning(module: string): Promise<string | null> {
  const backend = rowBackend();
  if (!backend) return resolveDataBackend() === 'postgres' ? NO_CONNECTION : null;
  try {
    const out = await backend.sharedTx({ check: null, statements: () => [runningStatement(module)] });
    return out.kind === 'committed' ? null : ('detail' in out && out.detail) || 'the database did not confirm it';
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
}

/** The machines beside $2 that count as alive, each with its row for module $1 (null: for every module the database lists). */
export const MACHINES_SQL = `SELECT m.module, n.node_name, ${runningIn('r', 'm.module')} AS running, s.sha = m.sha AS current
  FROM smdb_data.shared_modules m CROSS JOIN smdb_data.shard_nodes n
  LEFT JOIN smdb_data.shared_module_status s ON s.module = m.module AND s.node_id = n.node_id
  ${runningJoin('r', 's')}
  WHERE ($1::text IS NULL OR m.module = $1) AND n.node_id <> $2 AND n.seen_at > now() - make_interval(secs => n.takeover_seconds)
  ORDER BY n.node_name`;

/**
 * `runs`: the machines that run a version of the module other than this machine's. `unreported`: those that run none, or
 * the same one, and have not answered for the database's version, so they may be loading it now.
 */
export type OtherMachines = { runs: string[]; unreported: string[] } | { unread: string };

/** By module, the other live machines that may serve a command this machine does not have. */
async function machinesOf(module: string | null): Promise<Map<string, { runs: string[]; unreported: string[] }> | { unread: string }> {
  const backend = rowBackend();
  if (!backend?.sharedSelect) return { unread: NO_CONNECTION };
  const found = new Map<string, { runs: string[]; unreported: string[] }>();
  try {
    for (const row of (await backend.sharedSelect(MACHINES_SQL, [module, getNodeId()], READ_BOUND_MS)).rows) {
      const name = String(row.module);
      const running: string | null = row.running ?? null;
      const another = running !== null && running !== runningHere(name);
      if (!another && row.current === true) continue;
      const others = found.get(name) ?? { runs: [], unreported: [] };
      (another ? others.runs : others.unreported).push(String(row.node_name));
      found.set(name, others);
    }
  } catch (error) {
    return { unread: error instanceof Error ? error.message : String(error) };
  }
  return found;
}

/** Null when no other live machine runs or may run a version that this machine does not; always null on a bot that keeps its data in files. */
export async function otherMachines(module: string): Promise<OtherMachines | null> {
  if (resolveDataBackend() !== 'postgres') return null;
  const found = await machinesOf(module);
  return found instanceof Map ? found.get(module) ?? null : found;
}

/** For a module that this machine does not run: the names of the other machines that run it; empty when none does or the rows cannot be read. */
export async function runsOn(module: string): Promise<string[]> {
  const others = await otherMachines(module);
  return others && 'runs' in others ? others.runs : [];
}

/** Why this machine cannot tell which commands on Discord have no module behind them, though every module here loaded. Null when it can. */
export async function otherVersionsReason(): Promise<string | null> {
  if (resolveDataBackend() !== 'postgres') return null;
  const found = await machinesOf(null);
  if (!(found instanceof Map)) return `can't confirm whether another machine runs a module version that this machine does not have (${found.unread})`;
  if (found.size === 0) return null;
  return `another machine runs a version of these modules that this machine does not run, or has not said yet whether their current version runs there: ${[...found.keys()].sort().join(', ')}`;
}

/** Why commands of a module stay on Discord; `runsHere`: this machine runs a version without them. */
export function keptText(module: string, others: OtherMachines, runsHere: boolean): string {
  const which = runsHere ? `another version of ${module}` : module;
  if ('unread' in others) return `can't confirm whether another machine runs ${which} (${others.unread})`;
  const { runs, unreported } = others;
  return [
    ...(runs.length > 0 ? [`${which} runs on ${namesOf(runs)}`] : []),
    ...(unreported.length > 0 ? [`${namesOf(unreported)} ${unreported.length > 1 ? 'have' : 'has'} not said yet whether the current version of ${module} runs there`] : []),
  ].join(', and ');
}
