// Every module change on a machine of a Postgres bot (NB6 decisions 43, 45, 49, 58 to 61, 66, 67, 70, 80, 83, 89, 91
// to 93, 99 to 101, 109; C16, D10): the apply, its one way back (restoreModule), the boot's recovery of an apply a stop
// cut off, the status rows, the pass's module step and the answers a publishing caller gives. It runs in the bot
// process only, under the store mutex for its whole run; each synchronous part takes the store lock.

import * as fs from 'fs';
import * as path from 'path';
import type { Client } from 'discord.js';
import type { LoadedModule, ModuleManifest } from '../../types/moduleTypes';
import { dataPath } from '../../../utils/dataRoot';
import { getNodeId } from '../fleet/nodeIdentity';
import { getNodeName } from '../fleet/nodeName';
import { processId } from '../fleet/processId';
import { stagedHeld, storeMutex, withStoreLock, type StoreMutexHold } from './appStoreManager';
import { isStopping } from './dataManager';
import { databaseView, mainTagOf } from './dataBackends/mainDatabase';
import { beginReload, endReload, getLoadFailures, recordHeldBack, recordLoadFailure } from './loadFailures';
import { isMaintenanceGateClosed } from './maintenanceGate';
import {
  applyBootRule, applyOfStart, bootStartOf, closeWindow, crashLineOf, endStart, handToBootTurn, leaveOutAtBoot, onStartEnded, openStarts,
  openWindow, pruneCrashLines, startEndFailed, startFailureOf, startModule, startShaOf, startStateOf, type ModuleStart, type StartResult,
  type StartState,
} from './moduleCrashes';
import { dropModuleFiles } from './moduleFileCache';
import { CHANGE_UNFINISHED, FETCH_FAILED, FETCH_NEEDS_RESTART, filesThatDidNotLoad, ModuleLoader, startRefusal } from './moduleLoader';
import { getModuleRegistry } from './moduleRegistry';
import {
  commandsOf, filesText, heldBackText, isReloading, keepForLater, loadModuleUnmarked, markReloading, notInDistText, notWrittenText, recompileTypeScript, removeDeadCommands,
  removeUnservedCommands, unloadModuleUnmarked, unmarkReloading, type CapturedCommand, type CompileResult,
} from './moduleReloader';
import { takenBuildMark } from './buildMark';
import { distDropped } from './compileRecord';
import { forgetIntentLeftOut, namesOf, noteIntentLeftOut } from './privilegedIntents';
import { runningHere, runningStatement, runsOn, tellRunning } from './moduleMachines';
import { findModuleManifests, getBuildModulesDir, getModulesDir, getSourceModulesDir } from './pathHelpers';
import { runningIn, runningJoin } from './runningRows';
import { stoppedServing } from './servingGate';
import { setSharedModulePassStep } from './sharedMirror';
import { fetchModule, INSTALLED_KEY, moduleShaOf, readModuleFolder } from './sharedModules';
import {
  bothFailed, inPlaceFailure, noneRuns, readStoreRecord, writeStoreRecord, type ApplyingIntent, type ModuleEntry, type PendingStatus, type StoreRecord,
} from './sharedRecords';
import { nodeOf, rowBackend, shaOf } from './sharedStore';

// ============================================================================
// THE CHANGE, ITS RESULT AND THE ANSWERS (decisions 43, 61, 65, 77, 91, 104, 109; C16, D10)
// ============================================================================

export interface ModuleChange {
  module: string;
  /** The row's module sha, or 'absent' for a removal. */
  to: string;
  /** 35's staged folder, used when its sha is `to`; else the rows are fetched. */
  source: string | 'rows';
  /** Where the live source folder goes. */
  displaced: 'backups' | 'superseded' | 'orphan';
  reason: 'install' | 'update' | 'uninstall' | 'remote' | 'boot' | 'pass';
  /** The main tag the change was read from (58): a publish's, or the pass's tag0. */
  tag: string | null;
  /** The row's version and updated_by for `to`. */
  version?: string | null;
  updatedBy?: string | null;
  /** The pass's move aside of a version this machine does not take now (49 step 4): its folder only goes aside. */
  keep?: 'failed' | 'retry';
}

/** 'waiting': only an intent this process cannot have keeps the version from loading, so a later start of the bot loads it. */
export type ApplyReason = 'stopped-serving' | 'maintenance' | 'main-changed' | 'starting' | 'reload' | 'changed' | 'removed' | 'fetch' | 'busy' | 'waiting';

export interface ApplyResult {
  outcome: 'applied' | 'failed' | 'deferred' | 'busy' | 'loaded';
  reason: ApplyReason | null;
  error: string | null;
  loaded: boolean;
  /** 'starting': the start's state, for T18. */
  state?: StartState;
  /** A failed apply: whether the previous version is back and loaded ('previous'), it is back but held back on this machine and not loaded ('held'), there was none ('none'), or it failed too. 'waiting': 'previous' while it runs. */
  kept?: 'previous' | 'held' | 'none' | 'failed-too';
  /** 'failed-too': why the previous version did not load either. */
  previousError?: string;
  /** A failed apply after which this machine (`here`) runs no version: the other machines that run the module. */
  elsewhere?: { here: string; runs: string[] };
  /** 'held' after a compile that failed: from when on this machine tries the version again. */
  retryAt?: number;
  /** An uninstall whose unload failed: the module keeps running until the bot restarts. */
  unloadFailed?: string;
  /** The version runs on this machine without some of its files, or with a change that waits for a restart: which and why. */
  note?: string;
  /** 'fetch': a folder sync failed in this process, so no fetch is trusted until the machine restarts. */
  restart?: true;
}

const deferred = (reason: ApplyReason, error: string | null = null, state?: StartState): ApplyResult =>
  ({ outcome: reason === 'busy' ? 'busy' : 'deferred', reason, error, loaded: false, ...(state ? { state } : {}) });

type Operation = 'install' | 'update' | 'uninstall';

/** T37 (C16 as D10 words it): the publishing caller's answer when this process stopped serving its shards. */
export function stoppedServingText(operation: Operation, module: string, version: string): string {
  if (operation === 'uninstall') {
    return `${module} was uninstalled. This machine's bot process stopped serving its shards and restarts; it tries to remove the module's files after that restart.`;
  }
  return `${module} ${version} was ${operation === 'install' ? 'installed' : 'updated'}. This machine's bot process stopped serving its shards and restarts; it tries to load the module after that restart.`;
}

const STARTING_REASONS: Record<'a' | 'c' | 'd', (module: string) => string> = {
  a: () => 'its start-up code is still running, and the bot waits for it for at most 10 minutes after it began',
  c: () => 'its start-up code runs once the bot has connected to Discord, loaded its data and started the modules before it, and the bot waits for it for at most 10 minutes',
  d: module => `it is loading ${module} right now`,
};

/** When this machine next tries version `sha` of a module whose apply threw: after the bot's next start (state (e), or a version that waits for it), not again once it failed to load, after `retryAt`, or at the next pass. */
export type ApplyLater = { kind: 'start' } | { kind: 'failed' } | { kind: 'after'; at: number } | { kind: 'pass' };

export function applyLaterOf(module: string, sha?: string): ApplyLater {
  if (startStateOf(module) === 'e') return { kind: 'start' };
  const entry = entryOf(module);
  if (sha !== undefined && entry?.failedSha === sha) return { kind: 'failed' };
  if (sha !== undefined && entry?.waiting?.sha === sha && entry.sha !== sha && entry.waiting.processId === processId()) return { kind: 'start' };
  const retryAt = entry?.retryAt ?? null;
  const ofThis = sha === undefined || (entry?.failure?.sha ?? sha) === sha;
  return ofThis && retryAt !== null && retryAt > Date.now() ? { kind: 'after', at: retryAt } : { kind: 'pass' };
}

const waitingText = (error: string | null, previousRuns: boolean): string =>
  `is not loaded on this machine yet: ${error}${previousRuns ? ' Until that restart this machine runs the previous version.' : ''}`;

/**
 * T18 (61, 65, 77, 104, 109): the publishing caller's answer for an apply that ended 'deferred' or 'busy'. Null for
 * the reasons other texts answer: 'stopped-serving' (T37) and 'maintenance' (T7's in-maintenance form).
 */
export function deferredText(operation: Operation, module: string, version: string, result: ApplyResult): string | null {
  if (result.outcome !== 'deferred' && result.outcome !== 'busy') return null;
  if (result.reason === 'stopped-serving' || result.reason === 'maintenance') return null;
  const done = `${module} ${version} was ${operation === 'install' ? 'installed' : 'updated'}.`;
  const at = (reason: string): string =>
    operation === 'uninstall' ? `${module} was uninstalled. This machine removes its files at its next pass (${reason}).` : `${done} This machine applies it at its next pass (${reason}).`;
  const current = (reason: string): string =>
    operation === 'uninstall'
      ? `${module} was uninstalled. This machine removes its files at its next pass (${reason}).`
      : `${done} This machine applies the database's current version of ${module} at its next pass (${reason}).`;
  switch (result.reason) {
    case 'busy':
      return at('another App Store change was still running on this machine');
    case 'reload':
      return at(`a reload of ${module} was still running`);
    case 'changed':
      return current("the database's version changed while it was being applied");
    case 'removed':
      return `${done} It was uninstalled meanwhile, so this machine does not load it.`;
    case 'main-changed':
      return current('the main database changed');
    case 'fetch':
      if (result.restart) return `${done} This machine can't apply it until the machine is restarted (${result.error}). Check the disk, then restart the machine.`;
      return at(result.error ?? 'the database did not answer');
    case 'waiting':
      return `${done} It ${waitingText(result.error, result.kept === 'previous')}`;
    case 'starting': {
      const state = result.state ?? 'd';
      if (operation === 'uninstall') {
        return at(state === 'e' || state === 'f' ? `this machine was still starting ${module}` : STARTING_REASONS[state](module));
      }
      if (state === 'e') {
        return `${done} Finishing the last change of ${module} failed on this machine (${result.error ?? "see the bot's log"}), so it applies the database's current version of ${module} after the bot's next start.`;
      }
      if (state === 'f') {
        return `${done} This machine is still finishing its last change of ${module}; it applies the database's current version of ${module} at the first pass after that finishes, or after the bot's next start if finishing fails.`;
      }
      return `${done} This machine applies the database's current version of ${module} at the first pass after it finishes starting ${module} (${STARTING_REASONS[state](module)}).`;
    }
    default:
      return null;
  }
}

/** What an in-bot publishing caller answers after its apply (61, 91): the result, and the text for any outcome but 'applied'. */
export interface PublisherAnswer {
  outcome: ApplyResult['outcome'];
  reason: ApplyReason | null;
  error: string | null;
  loaded: boolean;
  starting?: true;
  text: string | null;
}

/** What this machine does when the version before this one is held back, as the end of "this machine ...". */
const withoutHeld = (module: string): string => `runs without ${module}, because it holds the previous version back`;

/**
 * Decision 61's answers for the publishing caller in the bot: 'applied' today's success (no text but its note); 'failed' T9; 'loaded'
 * T30; 'stopped-serving' T37; 'maintenance' T7's in-maintenance form; any other 'deferred' or 'busy' T18.
 */
export function publisherAnswer(operation: Operation, module: string, version: string, result: ApplyResult): PublisherAnswer {
  const answer = (text: string | null): PublisherAnswer => ({
    outcome: result.outcome, reason: result.reason, error: result.error, loaded: result.loaded, ...(result.outcome === 'loaded' ? { starting: true as const } : {}), text,
  });
  const done = operation === 'install' ? 'installed' : 'updated';
  switch (result.outcome) {
    case 'applied':
      return answer(result.note === undefined ? null : `${module} ${version} was ${done} and loaded on this machine. ${result.note}`);
    case 'failed': {
      const where = result.elsewhere ? `${module} runs on ${namesOf(result.elsewhere.runs)} and not on this machine (${result.elsewhere.here}). ` : '';
      const tail = where + 'The other machines try it when they apply it, and the list from smdb appstore installed names each machine where it fails.';
      if (result.kept === 'failed-too') {
        return answer(`${module} ${version} was ${done}, but it failed to load on this machine (${result.error}), and the previous version did not load either (${result.previousError ?? "see the bot's log"}), so this machine runs without ${module} until a version loads. ${tail}`);
      }
      if (result.kept === 'held') {
        const next = result.retryAt === undefined ? `Update ${module}, or uninstall and install it again, to load it on this machine.` : `This machine tries ${version} again after ${new Date(result.retryAt).toISOString()}.`;
        return answer(`${module} ${version} was ${done}, but it failed to load on this machine (${result.error}). The previous version is held back on this machine after the bot stopped twice while it was starting it, so this machine runs without ${module} until a version loads. ${tail} ${next}`);
      }
      return answer(`${module} ${version} was ${done}, but it failed to load on this machine (${result.error}), so this machine keeps ${result.kept === 'previous' ? 'the previous version' : 'no copy of it'}. ${tail}`);
    }
    case 'loaded': {
      const read = readStoreRecord();
      const entry = read.ok ? read.record.modules[module] : undefined;
      const from = entry?.applying?.from;
      const then = !from || from === 'absent' ? `keeps no copy of ${module}` : entry?.heldSha === from ? withoutHeld(module) : 'keeps the previous version';
      return answer(`${module} ${version} was ${done} and loaded on this machine, and its start-up code is still running. The list from smdb appstore installed names this machine if that code fails within 10 minutes; this machine then ${then}.${result.note === undefined ? '' : ` ${result.note}`}`);
    }
    default:
      break;
  }
  if (result.reason === 'stopped-serving') return answer(stoppedServingText(operation, module, version));
  if (result.reason === 'maintenance') {
    if (operation === 'uninstall') return answer(`${module} was uninstalled. This machine's bot is in maintenance, so it removes the module's files when maintenance ends.`);
    const head = operation === 'install' ? `${module} ${version} was installed.` : `${module} was updated to ${version}.`;
    return answer(`${head} This machine's bot is in maintenance, so it applies the module when maintenance ends.`);
  }
  return answer(deferredText(operation, module, version, result));
}

// ============================================================================
// FOLDERS
// ============================================================================

interface ModuleDirs {
  source: string;
  build: string;
  dist: string;
  /** The backups folder under the store's cache. */
  backups: string;
  /** `.build-complete` in the dist root (59). */
  buildFile: string;
}

let dirsGiven: ModuleDirs | null = null;

function dirs(): ModuleDirs {
  if (dirsGiven) return dirsGiven;
  const dist = getModulesDir();
  return {
    source: getSourceModulesDir(),
    build: getBuildModulesDir(),
    dist,
    backups: dataPath('global', 'appstore', 'cache', 'backups'),
    buildFile: path.resolve(dist, '..', '..', '.build-complete'),
  };
}

/** Tests name temp folders for the source, build and dist trees, as production keeps them apart. */
export function _setModuleDirs(given: ModuleDirs | null): void {
  dirsGiven = given;
}

const exists = (p: string): boolean => fs.existsSync(p);

/** The module sha of a folder's content (C1), or 'absent'. */
export function folderSha(dir: string): string {
  if (!exists(dir)) return 'absent';
  return moduleShaOf(readModuleFolder(dir).map(f => ({ rel: f.rel, sha: shaOf(f.bytes) })));
}

function freePath(base: string): string {
  if (!exists(base)) return base;
  for (let n = 1; ; n += 1) {
    if (!exists(`${base}-${n}`)) return `${base}-${n}`;
  }
}

function moveFolder(from: string, to: string): void {
  fs.mkdirSync(path.dirname(to), { recursive: true });
  try {
    fs.renameSync(from, to);
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code !== 'EXDEV') throw error;
    fs.cpSync(from, to, { recursive: true });
    fs.rmSync(from, { recursive: true, force: true });
  }
}

function copyFolder(from: string, to: string): void {
  fs.rmSync(to, { recursive: true, force: true });
  fs.mkdirSync(path.dirname(to), { recursive: true });
  fs.cpSync(from, to, { recursive: true });
}

const sameDir = (a: string, b: string): boolean => path.resolve(a) === path.resolve(b);

/** tsc's incremental record, tsconfigprod.json's `./dist/.tsbuildinfo`: in the dist root beside `.build-complete`. */
const buildInfoOf = (d: ModuleDirs): string => path.join(path.dirname(d.buildFile), '.tsbuildinfo');

/**
 * A module's dist folder deleted where it is not its source folder, tsc's incremental record first: tsc does not emit
 * again the files its record lists as compiled, so a folder deleted without it is not written again for the same sources.
 */
function dropDist(module: string): void {
  const d = dirs();
  const dist = path.join(d.dist, module);
  if (sameDir(dist, path.join(d.source, module)) || !exists(dist)) return;
  fs.rmSync(buildInfoOf(d), { force: true });
  try {
    fs.rmSync(dist, { recursive: true, force: true });
  } finally {
    distDropped(buildInfoOf(d));
  }
}

/** The build and dist folders of a module deleted where they are not its source folder (43 step 3, 58 a). */
function clearCompiled(module: string): void {
  const d = dirs();
  const build = path.join(d.build, module);
  if (!sameDir(build, path.join(d.source, module))) fs.rmSync(build, { recursive: true, force: true });
  dropDist(module);
}

/** tsc's `**` wildcard skips these folders and every dot-named entry; tsconfigprod.json excludes the disabled ones. */
const IMPLICIT_EXCLUDED = new Set(['node_modules', 'bower_components', 'jspm_packages']);
const EXCLUDED_DIR = (name: string): boolean => IMPLICIT_EXCLUDED.has(name) || name === 'disabled' || name.endsWith('.disabled');

/** Every .ts file of the module's source folder that tsconfigprod.json compiles has its .js in the dist folder. */
function distWhole(module: string): boolean {
  const d = dirs();
  const source = path.join(d.source, module);
  const dist = path.join(d.dist, module);
  if (sameDir(dist, source)) return true;
  const walk = (rel: string): boolean => {
    for (const e of fs.readdirSync(path.join(source, rel), { withFileTypes: true })) {
      if (e.name.startsWith('.')) continue;
      const r = path.join(rel, e.name);
      if (e.isDirectory()) {
        if (!EXCLUDED_DIR(e.name) && !walk(r)) return false;
      } else if (e.name.endsWith('.ts') && !e.name.endsWith('.d.ts') && !exists(path.join(dist, `${r.slice(0, -3)}.js`))) {
        return false;
      }
    }
    return true;
  };
  try {
    return walk('');
  } catch {
    return false;
  }
}

/** Production: the source folder copied whole into the emptied build folder (43 step 3, 58 d). */
function copyToBuild(module: string): void {
  const d = dirs();
  const source = path.join(d.source, module);
  const build = path.join(d.build, module);
  if (sameDir(source, build) || !exists(source)) return;
  copyFolder(source, build);
}

function placeOf(displaced: ApplyingIntent['displaced'], module: string, at: number): string {
  const d = dirs();
  if (displaced === 'superseded') return freePath(dataPath('_superseded', `shared-${at}`, 'appstore-modules', module));
  if (displaced === 'orphan') return freePath(path.join(d.backups, `${module}-${at}-orphan`));
  return freePath(path.join(d.backups, `${module}-${at}`));
}

/** The build this process runs, also while a compile has the mark off the disk or left it off; null when it is not known. */
function buildIdNow(): string | null {
  const { buildFile, source, dist } = dirs();
  try {
    return takenBuildMark(buildFile) ?? fs.readFileSync(buildFile, 'utf8');
  } catch {
    // start.sh writes the mark, and a development bot, whose one modules folder is source and dist, runs without it.
    return sameDir(source, dist) ? 'development' : null;
  }
}

function mainTag(): string | null {
  const view = databaseView();
  return view && view.generation !== null ? mainTagOf(view.generation, view.machine) : null;
}

const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));

// ============================================================================
// THE RECORD
// ============================================================================

function readRecord(): StoreRecord {
  const read = readStoreRecord();
  if (!read.ok) throw new Error(read.reason);
  return read.record;
}

function emptyEntry(): ModuleEntry {
  return { sha: 'absent', stamp: null, files: {}, main: null, built: null, failedSha: null, retryAt: null, heldSha: null, status: null, applying: null };
}

/** The version that waits for the bot's restart while another one is in place. */
const waitingUpdate = (entry: ModuleEntry): ModuleEntry['waiting'] => (entry.waiting && entry.waiting.sha !== entry.sha ? entry.waiting : undefined);

/** The version in place is not loaded: a later start of it corrects this machine's row. The mark of an update that waits stays, and does the same. */
const notLoaded = (entry: ModuleEntry, error: string | undefined): Pick<ModuleEntry, 'waiting' | 'notLoaded'> =>
  ({ waiting: waitingUpdate(entry) ?? { sha: entry.sha, processId: processId() }, ...(error === undefined ? {} : { notLoaded: error }) });

/** The entry once `sha`, or nothing, is in place by no apply: what it said of the version that was there goes. */
function placed(entry: ModuleEntry, sha: string): ModuleEntry {
  const { notLoaded: _reason, waiting, ...rest } = entry;
  return { ...rest, sha, stamp: null, built: null, applying: null, ...(waiting && (waiting.sha === sha || waiting.sha !== entry.sha) ? { waiting } : {}) };
}

function inPlaceFailed(record: StoreRecord, entry: ModuleEntry, error: string): PendingStatus {
  const said = inPlaceFailure(entry, error);
  return nextStatus(record, 'failed', said.sha, said.error);
}

/** The entry's fields once the previous version did not load either. */
function previousFailed(record: StoreRecord, entry: ModuleEntry, sha: string, error: string, previous: string): ModuleEntry {
  return { ...entry, built: null, status: nextStatus(record, 'failed', sha, noneRuns(bothFailed(error, previous))), ...notLoaded(entry, previous) };
}

function nextStatus(record: StoreRecord, state: PendingStatus['state'], sha: string, error: string | null): PendingStatus {
  const seq = (record.statusSeq ?? 0) + 1;
  record.statusSeq = seq;
  return { state, sha, error, at: new Date().toISOString(), seq };
}

// ============================================================================
// THE STATUS ROWS (decisions 58, 70 and 83)
// ============================================================================

export const MODULE_STATUS_SQL = `INSERT INTO smdb_data.shared_module_status (module, node_id, node_name, sha, state, error, at, process_id, seq)
  VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
  ON CONFLICT (module, node_id) DO UPDATE SET node_name = EXCLUDED.node_name, sha = EXCLUDED.sha, state = EXCLUDED.state,
    error = EXCLUDED.error, at = EXCLUDED.at, process_id = EXCLUDED.process_id, seq = EXCLUDED.seq
  WHERE smdb_data.shared_module_status.process_id <> EXCLUDED.process_id OR smdb_data.shared_module_status.seq < EXCLUDED.seq`;

/** One upsert of this machine's row and, in the same transaction, of the version it runs at this moment; an answer clears the entry's status when it still holds the one sent. */
async function sendStatus(module: string, status: PendingStatus): Promise<boolean> {
  const backend = rowBackend();
  if (!backend) return false;
  let answered = false;
  try {
    const out = await backend.sharedTx({
      check: null,
      statements: () => {
        const running = runningStatement(module);
        return [{
          text: MODULE_STATUS_SQL,
          values: [module, getNodeId(), getNodeName(), status.sha, status.state, status.error, status.at, processId(), status.seq],
          // An older status that a newer one of this process kept out says nothing of the version either.
          next: res => (res.rowCount ? [running] : undefined),
        }];
      },
    });
    answered = out.kind === 'committed';
  } catch {
    answered = false;
  }
  if (!answered) return false;
  try {
    withStoreLock(() => {
      const read = readStoreRecord();
      if (!read.ok) return;
      const entry = read.record.modules[module];
      if (!entry?.status || entry.status.seq !== status.seq) return;
      read.record.modules[module] = { ...entry, status: null };
      writeStoreRecord(read.record);
    });
  } catch {
    // The status stays in the entry, and the pass sends it again (70).
  }
  return true;
}

/** The upsert after an entry write, when the main is still the entry's (70); otherwise the pass's step 0 drops it. */
async function statusAfterWrite(module: string): Promise<void> {
  const read = readStoreRecord();
  const entry = read.ok ? read.record.modules[module] : undefined;
  if (!entry?.status || entry.main !== mainTag()) return;
  await sendStatus(module, entry.status);
}

/** Each module the database lists, with this machine's row for it. */
export const OWN_ROWS_SQL = `SELECT m.module, m.sha AS listed, s.sha, s.state, s.error, ${runningIn('r', 'm.module')} AS running
  FROM smdb_data.shared_modules m LEFT JOIN smdb_data.shared_module_status s ON s.module = m.module AND s.node_id = $1
  ${runningJoin('r', 's')}`;

/** The version of each module whose last fetch failed in this process, and why. */
const unfetched = new Map<string, { sha: string; error: string }>();
const isFetchText = (error: string | null): boolean => [FETCH_NEEDS_RESTART, FETCH_FAILED].some(text => error?.startsWith(text));

function noteUnfetched(change: ModuleChange, cause: string, restart: boolean): void {
  const error = restart ? `${FETCH_NEEDS_RESTART} (${cause})` : `${FETCH_FAILED} (${cause}); the machine tries again at every check`;
  const last = unfetched.get(change.module);
  if (last?.sha === change.to && last.error === error) return;
  unfetched.set(change.module, { sha: change.to, error });
  console.error(`[Shared] ${change.module} ${change.version ?? change.to} is not loaded on this machine yet: ${error}`);
}

/**
 * What this machine's row has to say of the listed version. Null while the version is still to be tried, while a start,
 * an apply or a reload of the module has not ended, and when the version of the copy that runs is not known.
 */
function standingOf(module: string, entry: ModuleEntry, listed: string): Pick<PendingStatus, 'state' | 'sha' | 'error'> | null {
  const start = startStateOf(module);
  if ((start && start !== 'e') || stoppedServing()) return null;
  const copy = getModuleRegistry().getModule(module);
  if (copy && !copy.sha) return null;
  if (start === 'e') {
    if (copy?.sha === listed) return { state: 'applied', sha: listed, error: null };
    return { state: 'failed', sha: listed, error: copy ? CHANGE_UNFINISHED : noneRuns(CHANGE_UNFINISHED) };
  }
  // The version in place is still to start; bootLoadCheck looks again once the boot has loaded what it can.
  if (bootSwaps && entry.sha !== 'absent' && entry.heldSha !== entry.sha) return null;
  const why = entry.notLoaded ?? 'it is not loaded';
  if (entry.sha === listed) {
    if (copy?.sha === listed) return { state: 'applied', sha: listed, error: null };
    return { state: 'failed', sha: listed, error: copy ? why : noneRuns(why) };
  }
  const blocked = unfetched.get(module);
  const waits = blocked?.sha !== listed && entry.waiting?.sha === listed && entry.waiting.error !== undefined;
  const error = blocked?.sha === listed ? blocked.error
    : entry.failure?.sha === listed ? entry.failure.error
      : waits ? entry.waiting!.error!
        : entry.failedSha === listed ? 'it failed to load on this machine before' : null;
  if (error === null) return null;
  if (copy) return { state: 'failed', sha: listed, error };
  if (entry.sha === 'absent') return { state: 'failed', sha: listed, error: noneRuns(error) };
  return { state: 'failed', ...inPlaceFailure({ ...entry, failure: waits ? undefined : { sha: listed, error } }, why) };
}

/**
 * The end of every pass and of a boot's load: this machine's row for each module the database lists is compared with
 * what stands here, and only a difference is written. A read or a write that fails is left to the next pass.
 */
async function correctRows(): Promise<void> {
  const backend = rowBackend();
  const tag = mainTag();
  if (!backend?.sharedSelect || tag === null) return;
  let rows: Array<{ module: string; listed: string; sha: string | null; state: string | null; error: string | null; running: string | null }>;
  try {
    rows = (await backend.sharedSelect(OWN_ROWS_SQL, [getNodeId()], READ_BOUND_MS)).rows;
  } catch {
    return;
  }
  for (const { module, listed, sha, state, error, running } of rows) {
    if (isReloading(module)) continue;
    const now = runningHere(module);
    let said: PendingStatus | 'unsaid' | null;
    try {
      said = withStoreLock(() => {
        const record = readRecord();
        const blocked = unfetched.get(module)?.sha === listed;
        const entry = record.modules[module] ?? (blocked ? emptyEntry() : undefined);
        const old = entry !== undefined && entry.main !== tag && entry.sha !== 'absent';
        if (!entry || mainTag() !== tag || (old && !blocked && startStateOf(module) !== 'e')) return null;
        const stands = standingOf(module, entry, listed);
        if (!stands) return 'unsaid';
        // A failure said of the version that runs is that of its start-up code.
        const states = state === stands.state || (state === 'failed' && entry.waiting?.sha === entry.sha);
        // Why a fetch fails can change from one pass to the next, and its text ends with the fetch that works.
        const told = error === stands.error || !(isFetchText(error) || isFetchText(stands.error));
        if (sha === listed && states && running === now && told) return null;
        const unsent = entry.status?.sha === listed && entry.status.state === stands.state ? entry.status : null;
        const pending = unsent && (unsent.error === stands.error || !isFetchText(unsent.error)) ? unsent : null;
        const status = pending ?? nextStatus(record, stands.state, stands.sha, stands.error);
        // The pass sets the folder of another main's version aside by this tag.
        record.modules[module] = { ...entry, main: old ? entry.main : tag, status };
        writeStoreRecord(record);
        return status;
      });
    } catch {
      return;
    }
    if (said === null || (said === 'unsaid' && (sha === null || running === now))) continue;
    if (said === 'unsaid' ? (await tellRunning(module)) !== null : !(await sendStatus(module, said))) return;
  }
}

// ============================================================================
// THE LOGS (T1 to T6, T11's module tails, decision 33's)
// ============================================================================

const machineOf = (intent: ApplyingIntent): string => nodeOf(intent.updatedBy ?? '');
const versionOf = (intent: ApplyingIntent): string => intent.version ?? intent.to;

function logFailed(module: string, intent: ApplyingIntent, error: string, kept: 'previous' | 'none'): void {
  const keeps = kept === 'previous' ? 'the previous version' : 'no copy of it';
  console.error(`[Shared] ${module} ${versionOf(intent)} from ${machineOf(intent)} failed to load on this machine (${error}); this machine keeps ${keeps} and does not try ${versionOf(intent)} again until ${module} is updated, or uninstalled and installed again`);
}

const HELD_TAIL = 'It keeps the previous version on disk but does not load it: that version is held back after the bot stopped twice while it was starting it';

function logFailedHeld(module: string, intent: ApplyingIntent, error: string): void {
  console.error(`[Shared] ${module} ${versionOf(intent)} from ${machineOf(intent)} failed to load on this machine (${error}); this machine does not try ${versionOf(intent)} again until ${module} is updated, or uninstalled and installed again. ${HELD_TAIL}`);
}

function logRetryHeld(module: string, intent: ApplyingIntent, error: string, retryAt: number): void {
  console.error(`[Shared] ${module} ${versionOf(intent)} could not be compiled on this machine (${error}); this machine tries again after ${new Date(retryAt).toISOString()}. ${HELD_TAIL}`);
}

function logBothFailed(module: string, intent: ApplyingIntent, error: string, second: string): void {
  console.error(`[Shared] ${module} ${versionOf(intent)} from ${machineOf(intent)} failed to load on this machine (${error}), and the previous version did not load either (${second}); this machine runs without ${module} until a version loads`);
}

function logBothFailedRetry(module: string, intent: ApplyingIntent, error: string, second: string, retryAt: number): void {
  console.error(`[Shared] ${module} ${versionOf(intent)} could not be compiled on this machine (${error}), and the previous version did not load either (${second}); this machine runs without ${module} and tries again after ${new Date(retryAt).toISOString()}`);
}

function logRetry(module: string, intent: ApplyingIntent, error: string, kept: 'previous' | 'none', retryAt: number): void {
  const keeps = kept === 'previous' ? 'the previous version' : 'no copy of it';
  console.error(`[Shared] ${module} ${versionOf(intent)} could not be compiled on this machine (${error}); this machine keeps ${keeps} and tries again after ${new Date(retryAt).toISOString()}`);
}

const T11_WRITTEN = "the database's version is back in its place";
const T11_NO_ROW = 'the database holds no such file, so nothing was put back';
const T11_APPLY_FAILED = 'the database\'s version failed to load on this machine (see the line above)';
const T11_WAITING = 'the database\'s version is not loaded on this machine yet (see the line above)';

function t11Head(file: string, dest: string, head: 'a' | 'b'): string {
  if (head === 'a') {
    return `[Shared] Moved ${file} to ${dest}: it differed from the version this machine last took from the database (changed outside the bot, or left by a crash); `;
  }
  const view = databaseView();
  return `[Shared] Moved ${file} to ${dest}: it held the version this machine took from the database before the switch to ${view?.machine ?? ''} (generation ${view?.generation ?? 0}); `;
}

function t11KeepTail(module: string, keep: 'failed' | 'retry', version: string, entry: ModuleEntry | undefined): string {
  if (keep === 'failed') {
    return `the database's version ${version} failed to load on this machine before, so this machine has no copy of ${module} until it is updated, or uninstalled and installed again`;
  }
  return `the database's version ${version} could not be compiled on this machine, so this machine has no copy of ${module} until it tries again after ${new Date(entry?.retryAt ?? Date.now()).toISOString()}`;
}

// ============================================================================
// restoreModule, THE ONE WAY BACK (decisions 58, 66, 80)
// ============================================================================

/**
 * 'swap': the apply's own swap threw; a change to a version waits 10 minutes (`retryAt`), no hold is written, the end of the pass writes the status and nothing is logged (its caller answers).
 * 'waiting': this process does not try the version again, and nothing in the entry keeps the bot's next start from it.
 * 'again': the version is tried again on its own in the same run, so nothing is written or logged of this try.
 */
export type RestoreWhy = 'failed' | 'retry' | 'interrupted' | 'swap' | 'waiting' | 'again';

export interface Restored {
  intent: ApplyingIntent;
  /** The version put back: `from`, or 'absent'. */
  version: string;
  /** How: kept in place (b), renamed back or copied from a backup (c (i), (ii)), or nothing. */
  how: 'kept' | 'renamed' | 'copied' | 'none';
  from: string | null;
  retryAt: number | null;
}

const RETRY_MS = 10 * 60_000;

/**
 * Steps a to e of 58 under the store lock in one synchronous block: the compiled folders emptied, the live folder kept
 * or set aside, the previous version put back, the build folder filled, the entry written without `applying`. For
 * 'interrupted' it logs T4 or T5 (66's table), and T1's crash form at a second count. `runs`: a copy of the module runs
 * on in this process whatever is put back.
 */
export function restoreModule(module: string, why: RestoreWhy, error: string | null, runs = false): Restored {
  return withStoreLock(() => {
    const d = dirs();
    const record = readRecord();
    const entry = record.modules[module];
    const A = entry?.applying;
    if (!entry || !A) throw new Error(`${module} has no apply to put back`);
    const at = Date.now();
    clearCompiled(module);
    const live = path.join(d.source, module);
    let how: Restored['how'] = 'none';
    let from: string | null = null;
    if (exists(live)) {
      if (A.from !== 'absent' && folderSha(live) === A.from) how = 'kept';
      else moveFolder(live, freePath(path.join(d.backups, `${module}-${at}-${why === 'interrupted' || why === 'waiting' ? why : 'failed'}`)));
    }
    if (A.from !== 'absent' && how === 'none') {
      if (A.displaced === 'backups' && A.backup && exists(A.backup) && folderSha(A.backup) === A.from) {
        moveFolder(A.backup, live);
        how = 'renamed';
        from = A.backup;
      } else {
        const copy = newestCopy(module, A.from);
        if (copy) {
          copyFolder(copy, live);
          how = 'copied';
          from = copy;
        }
      }
    }
    if (how === 'kept') from = live;
    const version = how === 'none' ? 'absent' : A.from;
    if (version !== 'absent') copyToBuild(module);

    let failedSha = entry.failedSha;
    let retryAt = entry.retryAt;
    let status: PendingStatus | null = entry.status ?? null;
    let failure = entry.failure;
    let line: ReturnType<typeof crashLineOf> = null;
    const failed = (said: string | null): PendingStatus => {
      // A running bot does not load the previous version in the place of one that waits; at a boot its start comes later.
      const none = !runs && (version === 'absent' || entry.heldSha === version || (why === 'waiting' && !bootSwaps));
      if (said !== null) failure = { sha: A.to, error: said };
      return nextStatus(record, 'failed', A.to, none && said !== null ? noneRuns(said) : said);
    };
    if (why === 'failed') {
      failedSha = A.to;
      status = failed(error);
    } else if (why === 'retry') {
      retryAt = at + RETRY_MS;
      // The pass skips a version that failed to load before it looks at retryAt.
      if (failedSha === A.to) failedSha = null;
      status = failed(error);
    } else if (why === 'swap') {
      if (A.to !== 'absent') {
        retryAt = at + RETRY_MS;
        failure = { sha: A.to, error: error ?? 'its files could not be put in place' };
      }
    } else if (why === 'waiting') {
      failedSha = null;
      retryAt = null;
      status = failed(error);
    } else if (why === 'interrupted') {
      line = crashLineOf(module);
      if (line && line.sha !== A.to) line = null;
      if (line && line.n >= 2) {
        failedSha = A.to;
        status = failed(`the bot stopped twice while it was starting it (${line.error})`);
      }
    }
    if (why === 'waiting') failure = undefined;
    const next: ModuleEntry = {
      sha: version,
      stamp: null,
      files: {},
      main: A.tag,
      built: null,
      failedSha,
      retryAt,
      heldSha: entry.heldSha ?? null,
      status,
      applying: null,
      ...(why === 'waiting' ? { waiting: { sha: A.to, processId: processId(), ...(error === null ? {} : { error }) } } : {}),
      ...(failure ? { failure } : {}),
      ...(entry.notLoaded !== undefined && version !== 'absent' && entry.heldSha === version ? { notLoaded: entry.notLoaded } : {}),
    };
    if (next.sha === 'absent' && next.failedSha === null && next.retryAt === null && next.status === null) delete record.modules[module];
    else record.modules[module] = next;
    writeStoreRecord(record);
    if (why === 'interrupted') logInterrupted(module, A, how, from, line, next.heldSha === version);
    return { intent: A, version, how, from, retryAt };
  });
}

/** The newest backup of the module, not an orphan, whose content hashes to sha (58 c (ii)); of one kind of folder when `kind` is given. */
function newestCopy(module: string, sha: string, kind?: '-waiting'): string | null {
  const root = dirs().backups;
  if (!exists(root)) return null;
  const candidates = fs.readdirSync(root, { withFileTypes: true })
    .filter(e => e.isDirectory() && e.name.startsWith(`${module}-`) && !e.name.endsWith('-orphan') && (!kind || BACKUP_NAME.exec(e.name)?.[3] === kind))
    .map(e => path.join(root, e.name))
    .map(p => ({ p, at: fs.statSync(p).mtimeMs }))
    .sort((a, b) => b.at - a.at);
  for (const { p } of candidates) {
    try {
      if (folderSha(p) === sha) return p;
    } catch {
      continue;
    }
  }
  return null;
}

function logInterrupted(module: string, A: ApplyingIntent, how: Restored['how'], from: string | null, line: ReturnType<typeof crashLineOf>, held: boolean): void {
  const version = versionOf(A);
  const cause = line ? `when the bot stopped while it was starting ${version}` : 'when the bot process ended';
  const noCopy = A.from !== 'absent' && how === 'none';
  const then = (none: string) => (noCopy || A.from === 'absent' ? `keeps no copy of ${none}` : held ? withoutHeld(module) : 'keeps the previous version');
  const again = ` This machine applies the database's current version of ${module} again at this start`;
  const tail = !line ? `${again}.` : line.n === 1 ? `${again}; if the bot stops again while starting ${version}, this machine ${then('it')}.` : '';
  if (noCopy) {
    console.error(`[Shared] ${module}: applying ${version} was cut off ${cause}, and no copy of the previous version was found, so this machine has no copy of ${module}.${tail}`);
  } else {
    const put = how === 'kept' ? 'kept the previous version in place' : how === 'none' ? 'nothing was put back: there was no previous version' : `put back the previous version from ${from}`;
    console.error(`[Shared] ${module}: applying ${version} was cut off ${cause}; ${put}.${tail}`);
  }
  if (line && line.n >= 2) {
    console.error(`[Shared] The bot stopped twice while it was starting ${module} ${version} on this machine (the error at the second stop: ${line.error}); this machine ${then(module)}${held ? ',' : ''} and does not try ${version} again until ${module} is updated, or uninstalled and installed again`);
  }
}

/**
 * Decision 45 step (1) with 66's boot rule, in one block under the store lock: every entry an apply left with
 * `applying` is put back ('interrupted'), then a version in place whose crash line reached 2 is held.
 */
export function recoverModuleApplies(): void {
  try {
    withStoreLock(() => {
      const read = readStoreRecord();
      if (!read.ok) {
        console.error(`[Shared] Did not recover the module applies: ${read.reason}`);
        return;
      }
      for (const [module, entry] of Object.entries(read.record.modules)) {
        if (!entry?.applying) continue;
        try {
          restoreModule(module, 'interrupted', null);
        } catch (error) {
          startEndFailed({ module }, error);
        }
      }
      applyBootRule();
    });
  } catch (error) {
    const read = readStoreRecord();
    const unfinished = read.ok ? Object.keys(read.record.modules).filter(module => read.record.modules[module]?.applying).sort() : [];
    for (const module of unfinished) leaveOutAtBoot(module);
    const tail = unfinished.length > 0 ? `; the modules with an unfinished update (${unfinished.join(', ')}) are not loaded at this start` : '';
    console.error(`[Shared] Did not recover the module applies: ${messageOf(error)}${tail}`);
  }
}

// ============================================================================
// THE APPLY (decision 43 as 58 to 61, 66, 67, 80, 91 and 93 amend it; C16)
// ============================================================================

const RELOAD_WAIT_MS = 60_000;
const RELOAD_POLL_MS = 200;

let applyClient: Client | null = null;
/** Modules whose apply runs now in this process. */
const applyRuns = new Set<string>();
/** The boot's applies stop after their swap until the boot compile (45 step (3)). */
let bootSwaps = false;
/** The modules this boot swapped, with their swap for T11's tail. */
const bootApplied = new Map<string, Swapped>();
/** This boot applies the database's modules; a boot that does not writes nothing about a module it leaves out. */
let bootAppliesBegan = false;

/**
 * After a failed update. The application's commands on Discord are the same for every machine, and the others may run
 * the version that failed here, so once the previous version is back that version's commands wait for the look of
 * removeUnservedCommands.
 */
async function settleCommands(module: string, kept: string, commands: CapturedCommand[]): Promise<void> {
  if (kept === 'previous') keepForLater(module, commands);
  else if (applyClient) await removeDeadCommands(applyClient, module, commands);
}

/** The bot's Discord client, for the apply's loads; set once the bot has one. */
export function setModuleApplyClient(client: Client | null): void {
  applyClient = client;
}

/** 43 step 1's gates in C16's order: stopped serving, maintenance, the main tag, then the module's start. */
function gateOf(change: ModuleChange): ApplyResult | null {
  if (stoppedServing()) return deferred('stopped-serving');
  if (isMaintenanceGateClosed()) return deferred('maintenance');
  if (mainTag() !== change.tag) return deferred('main-changed');
  if (!applyRuns.has(change.module)) {
    const state = startStateOf(change.module);
    if (state) return deferred('starting', null, state);
  }
  return null;
}

async function reloadEnded(module: string): Promise<boolean> {
  const until = Date.now() + RELOAD_WAIT_MS;
  while (isReloading(module)) {
    if (Date.now() >= until) return false;
    await new Promise(resolve => setTimeout(resolve, RELOAD_POLL_MS));
  }
  return true;
}

/** Each module's first apply of this process still waiting for the store mutex or running, for a caller of the same change. */
const applyCalls = new Map<string, { change: ModuleChange; result: Promise<ApplyResult> }>();

const sameChange = (a: ModuleChange, b: ModuleChange): boolean =>
  a.to === b.to && a.tag === b.tag && a.displaced === b.displaced && !a.keep && !b.keep;

/**
 * Applies one module change. Given a hold of the store mutex it runs inside it; given none it takes the mutex, and a
 * wait over 60 s ends 'busy' with nothing touched (61). Given none while an apply of the same change waits or runs (the
 * pass and the web UI's `module:apply` of one publish), it answers that apply's result. It never throws for a refusal:
 * each ends in its result.
 */
export async function applyModuleChange(change: ModuleChange, hold?: StoreMutexHold): Promise<ApplyResult> {
  const gate = gateOf(change);
  if (gate) return gate;
  const open = applyCalls.get(change.module);
  if (!hold && open && sameChange(open.change, change)) return open.result;
  const own = !open;
  const result = (async () => {
    try {
      return await applyHeld(change, hold);
    } finally {
      if (own) applyCalls.delete(change.module);
    }
  })();
  if (own) applyCalls.set(change.module, { change, result });
  return result;
}

const settled = async <T>(run: () => Promise<T>): Promise<PromiseSettledResult<T>> => (await Promise.allSettled([run()]))[0];

/** One change of a run of several, and the end of it for everyone who waits for its answer. */
interface Call {
  change: ModuleChange;
  end(result: PromiseSettledResult<ApplyResult>): void;
}

/**
 * The applies of one press: one compile for all of them, then each loaded in turn. The answers stand in the order of
 * the changes. A removal compiles nothing and a boot has one compile of its own, so those go one by one.
 */
export async function applyModuleChanges(changes: ModuleChange[]): Promise<PromiseSettledResult<ApplyResult>[]> {
  const joined = bootSwaps ? [] : changes.filter(change => change.to !== 'absent' && !applyCalls.has(change.module) && gateOf(change) === null);
  if (joined.length === 0) {
    const results: PromiseSettledResult<ApplyResult>[] = [];
    for (const change of changes) results.push(await settled(() => applyModuleChange(change)));
    return results;
  }
  const calls: Call[] = [];
  const answers = Promise.allSettled(changes.map(change => {
    if (!joined.includes(change)) return applyModuleChange(change);
    let end!: Call['end'];
    const result = new Promise<ApplyResult>((resolve, reject) => {
      end = ended => {
        if (applyCalls.get(change.module)?.result === result) applyCalls.delete(change.module);
        if (ended.status === 'fulfilled') resolve(ended.value);
        else reject(ended.reason);
      };
    });
    applyCalls.set(change.module, { change, result });
    calls.push({ change, end });
    return result;
  }));
  for (const { change, end } of calls.length > 1 ? await runTogether(calls) : calls) {
    const hold = await storeMutex.acquire(BOOT_COMPILE_MS);
    const other = hold ? (await otherSince())(change) : deferred('busy');
    applyCalls.delete(change.module);
    end(await settled(async () => other ?? applyModuleChange(change, hold!)));
    hold?.release();
  }
  return Promise.all((await answers).map(async (answer, i) => (answer.status === 'fulfilled' ? { ...answer, value: await afterLateStart(changes[i], answer.value) } : answer)));
}

/**
 * The store mutex was free between the store of these changes and this hold of it, so another change of a module can
 * have come first. One read of the listing; the answer of a change that the database no longer lists, null for the others.
 */
async function otherSince(): Promise<(change: ModuleChange) => ApplyResult | null> {
  let listing: Awaited<ReturnType<typeof listModules>>;
  try {
    listing = await listModules();
  } catch (error) {
    return () => deferred('fetch', messageOf(error));
  }
  return change => {
    if (!listing) return deferred('fetch');
    const row = listing.rows.get(change.module);
    return row?.sha === change.to ? null : deferred(row ? 'changed' : 'removed');
  };
}

/** The answer 'loaded' of a change, corrected when its start ended while the other changes had their turn. */
async function afterLateStart(change: ModuleChange, result: ApplyResult): Promise<ApplyResult> {
  if (result.outcome !== 'loaded') return result;
  const { module, to } = change;
  while ((startStateOf(module) === 'f' || isReloading(module)) && !stoppedServing()) await new Promise(resolve => setTimeout(resolve, RELOAD_POLL_MS));
  const state = startStateOf(module);
  if (state === 'e') return deferred('starting', null, state);
  if (state) return result;
  const entry = entryOf(module);
  if (entry?.sha === to) return { ...result, outcome: 'applied' };
  if (entry?.failure?.sha !== to) return deferred('changed');
  const kept = getModuleRegistry().getModule(module) ? 'previous' : entry.sha === 'absent' ? 'none' : entry.heldSha === entry.sha ? 'held' : 'failed-too';
  return {
    outcome: 'failed', reason: null, error: entry.failure.error, loaded: false, kept,
    ...(kept === 'failed-too' && entry.notLoaded !== undefined ? { previousError: entry.notLoaded } : {}), ...(kept === 'previous' ? {} : await elsewhereOf(module)),
  };
}

const THEN_ALONE = 'the database\'s version is tried again on its own (see the lines below)';

/**
 * One hold of the store mutex: every change swapped in, one compile, then each change's own load or failure path. When
 * the compile lays errors at several modules it does not tell which of them is at fault, so those go back unmarked and
 * are answered here as the changes to try alone. After every further compile the modules left are judged by it.
 */
async function runTogether(calls: Call[]): Promise<Call[]> {
  const hold = await storeMutex.acquire(BOOT_COMPILE_MS);
  if (!hold) {
    for (const call of calls) call.end({ status: 'fulfilled', value: deferred('busy') });
    return [];
  }
  const marked = new Set<string>();
  const unmark = (module: string): void => {
    if (marked.delete(module)) unmarkApply(module);
  };
  const end = (call: Call, result: PromiseSettledResult<ApplyResult>): void => {
    unmark(call.change.module);
    call.end(result);
  };
  const compileNow = (): Promise<CompileResult> => recompileTypeScript({ timeoutMs: BOOT_COMPILE_MS })
    .catch(error => ({ success: false, error: messageOf(error), duration: 0, diagnostics: [] }));
  const alone: Call[] = [];
  try {
    const other = await otherSince();
    let left: Array<{ call: Call; swapped: Swapped }> = [];
    for (const call of calls) {
      const { change } = call;
      const swapped = await settled(async () => {
        const refused = gateOf(change) ?? other(change);
        if (refused) return refused;
        if (!(await reloadEnded(change.module))) return deferred('reload');
        marked.add(change.module);
        markApply(change.module);
        return swapIn(change);
      });
      if (swapped.status === 'rejected') end(call, swapped);
      else if ('outcome' in swapped.value) end(call, { status: 'fulfilled', value: swapped.value });
      else left.push({ call, swapped: swapped.value });
    }
    const shared: SharedCompile = { compile: null };
    if (left.length > 1) {
      console.log(`[Shared] Compiling ${left.length} module changes together: ${left.map(({ swapped }) => `${swapped.module} ${versionOf(swapped.intent)}`).join(', ')}`);
      for (const { swapped } of left) {
        markReloading(swapped.module, `its new version is one of ${left.length} that are compiled together and then loaded in turn. Try again in a few minutes.`);
      }
      shared.compile = await compileNow();
    }
    while (left.length > 0) {
      const bad = left.flatMap(one => {
        const laid = shared.compile && laidAt(shared.compile, one.swapped.module);
        return laid ? [{ one, laid }] : [];
      });
      if (bad.length > 1) {
        left = left.filter(one => !bad.some(b => b.one === one));
        const same = bad.every(b => b.laid.error === bad[0].laid.error);
        const errors = same ? bad[0].laid.error : bad.map(b => `${b.one.swapped.module}: ${b.laid.error}`).join('; ');
        console.error(`[Shared] ${namesOf(bad.map(b => b.one.swapped.module))} have errors in the common compile (${errors}); each goes back to the version before and is tried again on its own${left.length > 0 ? ' after the others' : ''}`);
        for (const { one: { call, swapped } } of bad) {
          try {
            alone.push({ ...call, change: takeOut(call.change, swapped) });
            unmark(swapped.module);
          } catch (error) {
            const unfinished = !!entryOf(swapped.module)?.applying;
            if (unfinished) startEndFailed({ module: swapped.module }, error);
            end(call, unfinished ? { status: 'fulfilled', value: deferred('starting', messageOf(error), 'e') } : { status: 'rejected', reason: error });
          }
        }
        if (left.length > 0) shared.compile = await compileNow();
        continue;
      }
      const next = bad[0]?.one ?? left[0];
      left = left.filter(one => one !== next);
      markReloading(next.swapped.module);
      end(next.call, await settled(() => afterSwap(next.call.change, next.swapped, shared)));
    }
    return alone;
  } finally {
    for (const module of [...marked]) unmark(module);
    hold.release();
  }
}

/** The version before is back in place with no mark of a failure. Answers the change to try alone, from the files it came with. */
function takeOut(change: ModuleChange, swapped: Swapped): ModuleChange {
  let locked = false;
  try {
    return withStoreLock(() => {
      locked = true;
      let source: ModuleChange['source'] = 'rows';
      try {
        moveFolder(swapped.live, swapped.incoming!);
        source = swapped.incoming!;
      } catch { /* restoreModule sets the folder aside, and the files come from the database */ }
      restoreModule(change.module, 'again', null, true);
      logAside(swapped, THEN_ALONE);
      return { ...change, source };
    });
  } catch (error) {
    // The lock's own text says that nothing was changed, which is not so after the swap.
    if (!locked) throw new Error("its new files are in place and are not loaded, because the App Store's lock could not be taken; the next start puts the version before back");
    throw error;
  }
}

function markApply(module: string): void {
  markReloading(module);
  applyRuns.add(module);
  beginReload();
}

function unmarkApply(module: string): void {
  endReload();
  applyRuns.delete(module);
  unmarkReloading(module);
}

async function applyHeld(change: ModuleChange, hold?: StoreMutexHold): Promise<ApplyResult> {
  let mine: StoreMutexHold | null = null;
  if (!hold) {
    mine = await storeMutex.acquire();
    if (!mine) return deferred('busy');
  }
  try {
    const again = gateOf(change);
    if (again) return again;
    if (!(await reloadEnded(change.module))) return deferred('reload');
    markApply(change.module);
    try {
      const swapped = await swapIn(change);
      return 'outcome' in swapped ? swapped : await afterSwap(change, swapped);
    } finally {
      unmarkApply(change.module);
    }
  } finally {
    mine?.release();
  }
}

interface Swapped {
  module: string;
  intent: ApplyingIntent;
  /** T11's head when the live folder went to `_superseded`. */
  aside: 'a' | 'b' | null;
  live: string;
  /** The folder the version's files came from; null for a removal. */
  incoming: string | null;
  /** Why this boot leaves the version out for an intent. */
  refusal: string | null;
}

/** The last compile of a run of several changes, which judges those that are left; a step that compiles writes its own here. */
interface SharedCompile {
  compile: CompileResult | null;
}

/** 43's steps 1 to 3; a result when nothing was swapped. */
async function swapIn(change: ModuleChange): Promise<Swapped | ApplyResult> {
  const d = dirs();
  const { module } = change;
  let incoming: string | null = null;
  if (change.to !== 'absent') {
    if (change.source !== 'rows' && exists(change.source) && folderSha(change.source) === change.to) {
      incoming = change.source;
    } else {
      const into = path.join(d.source, `.incoming-${module}-${Date.now()}`);
      const fetched = await fetchModule(module, into);
      if (!fetched.ok || fetched.sha !== change.to) {
        fs.rmSync(into, { recursive: true, force: true });
        if (fetched.ok) {
          unfetched.delete(module);
          return deferred('changed');
        }
        // A disk error names the folder, this fetch's or an earlier one's; with the time in it every pass would have a new cause.
        const cause = fetched.cause.replace(/(\.incoming-[^\\/]+)-\d{13}(?!\d)/g, '$1');
        noteUnfetched(change, cause, fetched.restart === true);
        return { ...deferred('fetch', cause), ...(fetched.restart ? { restart: true as const } : {}) };
      }
      incoming = into;
    }
    unfetched.delete(module);
  }
  const refusal = bootSwaps && incoming ? await refusalOf(module, incoming) : null;

  const swapped = withStoreLock((): Swapped => {
    const record = readRecord();
    const entry = record.modules[module];
    const live = path.join(d.source, module);
    const c = folderSha(live);
    let from: string;
    let displaced = change.displaced;
    let aside: Swapped['aside'] = null;
    if (c === 'absent') {
      from = 'absent';
    } else if (entry ? c === entry.sha : false) {
      from = c;
      if (displaced === 'superseded') aside = 'b';
    } else {
      from = 'absent';
      if (displaced !== 'orphan') {
        displaced = 'superseded';
        aside = 'a';
      }
    }
    const at = Date.now();
    const backup = c === 'absent' ? null : placeOf(displaced, module, at);
    const intent: ApplyingIntent = {
      from,
      to: change.to,
      backup,
      displaced,
      tag: change.tag,
      version: change.to === 'absent' ? null : change.version ?? null,
      updatedBy: change.to === 'absent' ? null : change.updatedBy ?? null,
    };
    record.modules[module] = { ...(entry ?? emptyEntry()), built: null, applying: intent };
    writeStoreRecord(record);
    let movedIn = false;
    try {
      if (backup) moveFolder(live, backup);
      clearCompiled(module);
      if (incoming) {
        moveFolder(incoming, live);
        movedIn = true;
        copyToBuild(module);
      }
    } catch (error) {
      // The folder moved in holds only the row's bytes, which the database keeps (R3-F1); one left behind is set aside.
      try {
        if (movedIn) fs.rmSync(live, { recursive: true, force: true });
        else if (incoming && incoming !== change.source) fs.rmSync(incoming, { recursive: true, force: true });
      } catch { /* restoreModule sets a folder left in place aside */ }
      try {
        restoreModule(module, 'swap', messageOf(error));
      } catch (again) {
        startEndFailed({ module }, again);
      }
      throw error;
    }
    return { module, intent, aside, live, incoming, refusal };
  });

  // The reason was the version's that is now out of place.
  if (!bootSwaps) forgetIntentLeftOut(module);
  return swapped;
}

/** 43's steps 4 to 6 after a swap; at a boot the version waits for the boot compile. */
async function afterSwap(change: ModuleChange, swapped: Swapped, shared?: SharedCompile): Promise<ApplyResult> {
  const { module } = change;
  const { refusal } = swapped;
  try {
    if (change.to === 'absent') return await removal(change, swapped);
    if (refusal !== null) return await waitForStart(module, swapped, refusal, shared);
    if (!bootSwaps) return await load(change, swapped, shared);
  } catch (error) {
    if (entryOf(module)?.applying) startEndFailed({ module }, error);
    throw error;
  }
  // 45 step (3): swapped only; the boot compile and the load check take it from here.
  bootApplied.set(module, swapped);
  return { outcome: 'loaded', reason: null, error: null, loaded: false };
}

/** 43's removal: the module unloaded (T6 when that fails), the entry dropped last; the backup stays. */
async function removal(change: ModuleChange, swapped: Swapped): Promise<ApplyResult> {
  const { module } = change;
  const { intent } = swapped;
  let unloadError: string | null = null;
  if (applyClient) {
    const out = await unloadModuleUnmarked(applyClient, module);
    if (!out.success) unloadError = out.error ?? 'the unload failed';
  }
  withStoreLock(() => {
    const record = readRecord();
    const entry = record.modules[module];
    if (change.keep && entry) {
      const { failure } = entry;
      const status = failure && unloadError === null ? { status: nextStatus(record, 'failed', failure.sha, noneRuns(failure.error)) } : {};
      record.modules[module] = { ...placed(entry, 'absent'), files: {}, ...status };
    } else delete record.modules[module];
    writeStoreRecord(record);
  });
  if (change.keep) await statusAfterWrite(module);
  if (unloadError !== null) {
    console.error(`[Shared] ${module} was removed from this machine's files, but unloading it failed (${unloadError}); it keeps running until the bot restarts`);
  }
  if (intent.backup && intent.displaced === 'orphan') {
    console.log(`[Shared] Moved the module folder ${module} to ${intent.backup}: the database does not list it as installed`);
  } else if (intent.backup && swapped.aside) {
    const entry = readStoreRecord();
    const kept = entry.ok ? entry.record.modules[module] : undefined;
    const tail = change.keep ? t11KeepTail(module, change.keep, change.version ?? '', kept) : T11_NO_ROW;
    console.error(`${t11Head(swapped.live, intent.backup, swapped.aside)}${tail}`);
  }
  return { outcome: 'applied', reason: null, error: null, loaded: false, ...(unloadError === null ? {} : { unloadFailed: unloadError }) };
}

const ownFile = (file: string, module: string): boolean => `/${file}`.includes(`/bot/modules/${module}/`);

/** Why a compile keeps the module's version from loading; null when it does not. 'retry': the version may compile another time. */
function laidAt(compile: CompileResult, module: string): { why: 'failed' | 'retry'; error: string } | null {
  if (!compile.success && compile.diagnostics.length === 0) return { why: 'retry', error: compile.error ?? 'the compile failed' };
  const own = compile.diagnostics.find(diag => ownFile(diag.file, module));
  if (own) return { why: 'failed', error: diagnosticText(own) };
  const missing = notInDistText(compile, module);
  return missing === null ? null : { why: 'retry', error: missing };
}

/** Steps 4 to 6, or the failure path. */
async function load(change: ModuleChange, swapped: Swapped, shared?: SharedCompile): Promise<ApplyResult> {
  const { module } = change;
  const laid = laidAt(shared?.compile ?? await recompileTypeScript({ timeoutMs: BOOT_COMPILE_MS }), module);
  if (laid) return failurePath(module, swapped, laid.why, laid.error, shared);
  if (!applyClient) return failurePath(module, swapped, 'failed', 'this process has no Discord client to load the module with', shared);
  if (stoppedServing()) return deferred('stopped-serving');
  const before = new Set(getLoadFailures());
  const leftOut = new Set(filesThatDidNotLoad(module).map(({ file }) => file));
  const running = getModuleRegistry().getModule(module);
  const loaded = await loadModuleUnmarked(applyClient, module);
  if (!loaded.success && stoppedServing()) return deferred('stopped-serving');
  if (loaded.refused === 'intent') return waitForStart(module, swapped, loaded.error!, shared);
  const distDir = path.resolve(dirs().dist, module);
  // A failure that an earlier version recorded stays on the list: it counts for this one when this load left the file out and the one before did not.
  const again = new Set(filesThatDidNotLoad(module).filter(({ file }) => !leftOut.has(file)).map(({ file }) => path.resolve(distDir, file)));
  const fresh = getLoadFailures().filter(f => (!before.has(f) && (f === module || path.resolve(f).startsWith(distDir + path.sep))) || again.has(path.resolve(f)));
  const turnFailure = loaded.success && loaded.start && !loaded.late ? startFailureOf(loaded.start) : undefined;
  if (!loaded.success || fresh.length > 0 || turnFailure !== undefined) {
    const error = loaded.error ?? turnFailure ?? filesText(module) ?? `${module} recorded a load failure`;
    // Decisions 91 and 99: a late start whose success test failed is ended here; its late task then returns at once.
    if (loaded.start && loaded.late) await endStart(loaded.start, { failed: new Error(error) });
    const registered = getModuleRegistry().getModule(module);
    return failurePath(module, swapped, 'failed', error, shared, loaded.unloaded, registered === running ? undefined : registered);
  }
  const note = loaded.note === undefined ? {} : { note: loaded.note };
  if (loaded.late) {
    // The previous version can still come back, with its commands: onApplyStartEnded removes those that are gone.
    keepForLater(module, loaded.unloaded ?? []);
    if (!entryOf(module)?.applying) await removeDeadCommands(applyClient, module, []);
    logAside(swapped, T11_WRITTEN);
    return { outcome: 'loaded', reason: null, error: null, loaded: true, ...note };
  }
  await finishApply(module);
  await removeDeadCommands(applyClient, module, loaded.unloaded ?? []);
  logAside(swapped, T11_WRITTEN);
  return { outcome: 'applied', reason: null, error: null, loaded: true, ...note };
}

function logAside(swapped: Swapped, tail: string): void {
  if (swapped.aside && swapped.intent.backup) console.error(`${t11Head(swapped.live, swapped.intent.backup, swapped.aside)}${tail}`);
}

/**
 * 43 step 6 under the store lock: the entry of `to` without `applying`, written last; then the status upsert; then the
 * backup deleted only when it holds `from`, a version the database held.
 */
export async function finishApply(module: string): Promise<void> {
  const intent = withStoreLock((): ApplyingIntent | null => {
    const record = readRecord();
    const entry = record.modules[module];
    const A = entry?.applying;
    if (!entry || !A) return null;
    record.modules[module] = {
      sha: A.to,
      stamp: null,
      files: {},
      main: A.tag,
      built: { sha: A.to, buildId: buildIdNow() },
      failedSha: null,
      retryAt: null,
      heldSha: null,
      status: nextStatus(record, 'applied', A.to, null),
      applying: null,
    };
    writeStoreRecord(record);
    return A;
  });
  if (!intent) return;
  await statusAfterWrite(module);
  try {
    withStoreLock(() => {
      if (intent.backup && intent.from !== 'absent' && exists(intent.backup) && folderSha(intent.backup) === intent.from) {
        fs.rmSync(intent.backup, { recursive: true, force: true });
      }
    });
  } catch (error) {
    console.error(`[Shared] ${module} was applied; the backup of the version before it stays in ${intent.backup}, because it could not be deleted (${messageOf(error)})`);
  }
}

/** Why this start leaves the version in `folder` out for an intent; null when it may load. */
async function refusalOf(module: string, folder: string): Promise<string | null> {
  let manifest: ModuleManifest;
  try {
    manifest = JSON.parse(fs.readFileSync(path.join(folder, 'module.json'), 'utf8'));
  } catch {
    return null;
  }
  const refusal = await startRefusal(manifest);
  if (refusal !== null) noteIntentLeftOut(module, refusal, null);
  return refusal;
}

/** The loader left out the version in place for an intent: this machine's row says why, beside the update that failed or waits there. */
export async function noteLeftOutInPlace(module: string, reason: string): Promise<void> {
  if (!bootAppliesBegan) return;
  try {
    const written = withStoreLock(() => {
      const record = readRecord();
      const entry = record.modules[module];
      if (!entry || entry.applying) return false;
      record.modules[module] = { ...entry, ...notLoaded(entry, reason), status: inPlaceFailed(record, entry, reason) };
      writeStoreRecord(record);
      return true;
    });
    if (written) await statusAfterWrite(module);
  } catch (error) {
    console.error(`[Shared] Could not record why ${module} is not loaded on this machine (${messageOf(error)}); smdb appstore installed does not show it`);
  }
}

/**
 * The end of a start of the version in place, when an earlier start left it out or this one did not load it: its row says
 * how the start ended, or speaks only of the update that failed or waits.
 */
async function onInPlaceStartEnded(start: ModuleStart, result: StartResult): Promise<void> {
  if (result === 'replaced' || result === 'unloaded' || start.sha === null) return;
  const unloaded = typeof result === 'object' && 'failed' in result;
  if (unloaded && stoppedServing()) return;
  if (!unloaded && !entryOf(start.module)?.waiting) return;
  const error = typeof result === 'object' ? messageOf('rejected' in result ? result.rejected : result.failed) : null;
  const written = withStoreLock(() => {
    const record = readRecord();
    const entry = record.modules[start.module];
    if (!entry || entry.applying || entry.sha !== start.sha || (!unloaded && !entry.waiting)) return false;
    if (unloaded) {
      record.modules[start.module] = { ...entry, ...notLoaded(entry, error!), status: inPlaceFailed(record, entry, error!) };
      writeStoreRecord(record);
      return true;
    }
    const update = waitingUpdate(entry);
    if (update) {
      if (update.error === undefined) return false;
      record.modules[start.module] = { ...entry, status: nextStatus(record, 'failed', update.sha, update.error) };
      writeStoreRecord(record);
      return true;
    }
    const status = entry.failure
      ? nextStatus(record, 'failed', entry.failure.sha, error === null ? entry.failure.error : bothFailed(entry.failure.error, error))
      : nextStatus(record, error === null ? 'applied' : 'failed', entry.sha, error);
    const next: ModuleEntry = { ...entry, status };
    if (error === null) {
      delete next.waiting;
      delete next.notLoaded;
    }
    record.modules[start.module] = next;
    writeStoreRecord(record);
    return true;
  });
  if (written) await statusAfterWrite(start.module);
}

/**
 * Only an intent this process cannot have keeps the version from loading: its files go aside until the bot's next
 * start, which applies it with the previous version to go back to. In a running bot the refusal came before the
 * running copy was unloaded, so that copy runs on, and only its compiled files are made again; at a boot the boot
 * compile makes them.
 */
async function waitForStart(module: string, swapped: Swapped, error: string, shared?: SharedCompile): Promise<ApplyResult> {
  const { intent, version } = restoreModule(module, 'waiting', error, !!getModuleRegistry().getModule(module));
  noteIntentLeftOut(module, error, null);
  if (version !== 'absent' && !bootSwaps) {
    const compile = await recompileTypeScript({ timeoutMs: BOOT_COMPILE_MS });
    if (shared) shared.compile = compile;
    const missing = notInDistText(compile, module);
    if (missing === null && (compile.success || (compile.diagnostics.length > 0 && !compile.diagnostics.some(diag => ownFile(diag.file, module))))) setBuilt(module, version);
    else console.error(`[Shared] ${module}: the previous version could not be compiled again on this machine (${missing ?? compile.error ?? 'the compile failed'})`);
  }
  const previousRuns = !!getModuleRegistry().getModule(module);
  console.error(`[Shared] ${module} ${versionOf(intent)} from ${machineOf(intent)} ${waitingText(error, previousRuns)}`);
  logAside(swapped, T11_WAITING);
  await statusAfterWrite(module);
  return { ...deferred('waiting', error), ...(previousRuns ? { kept: 'previous' as const } : {}) };
}

/**
 * 43's failure path: `restoreModule(entry, why)`, then 58 f: the restored version compiled and loaded (or, held, only
 * compiled); T1, T2 or T3; then the status upsert. `unloaded` holds the commands of the copies the failed load unloaded,
 * `failedCopy` the copy it left registered.
 */
async function failurePath(module: string, swapped: Swapped, why: 'failed' | 'retry', error: string, shared?: SharedCompile, unloaded: CapturedCommand[] = [], failedCopy?: LoadedModule): Promise<ApplyResult> {
  const copy = getModuleRegistry().getModule(module);
  const restored = restoreModule(module, why, error, !!copy && copy !== failedCopy);
  const { kept, second, unloaded: later = [] } = await afterRestore(module, restored, why, error, shared, failedCopy);
  if (kept === 'stopped') return deferred('stopped-serving');
  logAside(swapped, T11_APPLY_FAILED);
  await statusAfterWrite(module);
  await settleCommands(module, kept, [...unloaded, ...later]);
  const again = kept === 'held' && why === 'retry' && restored.retryAt ? { retryAt: restored.retryAt } : {};
  const elsewhere = kept === 'previous' || getModuleRegistry().getModule(module) ? {} : await elsewhereOf(module);
  return { outcome: 'failed', reason: null, error, loaded: false, kept, ...(second === undefined ? {} : { previousError: second }), ...again, ...elsewhere };
}

async function elsewhereOf(module: string): Promise<Pick<ApplyResult, 'elsewhere'>> {
  const runs = await runsOn(module);
  return runs.length > 0 ? { elsewhere: { here: getNodeName(), runs } } : {};
}

/** 58 f in a running bot. When no previous version is loaded in its place, `failedCopy` is unloaded; any other registered copy stays. */
async function afterRestore(module: string, restored: Restored, why: 'failed' | 'retry', error: string, shared?: SharedCompile, failedCopy?: LoadedModule): Promise<{ kept: 'previous' | 'held' | 'none' | 'failed-too' | 'stopped'; second?: string; unloaded?: CapturedCommand[] }> {
  const A = restored.intent;
  const unloadFailedCopy = async (): Promise<void> => {
    if (applyClient && failedCopy && getModuleRegistry().getModule(module) === failedCopy) await unloadModuleUnmarked(applyClient, module);
  };
  if (restored.version === 'absent') {
    await unloadFailedCopy();
    if (why === 'failed') logFailed(module, A, error, 'none');
    else logRetry(module, A, error, 'none', restored.retryAt ?? Date.now());
    return { kept: 'none' };
  }
  const compile: CompileResult = await recompileTypeScript({ timeoutMs: BOOT_COMPILE_MS });
  if (shared) shared.compile = compile;
  const own = compile.diagnostics.filter(diag => ownFile(diag.file, module));
  const missing = notInDistText(compile, module);
  const compiled = missing === null && (compile.success || (compile.diagnostics.length > 0 && own.length === 0));
  const heldNow = (() => {
    const read = readStoreRecord();
    return read.ok && read.record.modules[module]?.heldSha === restored.version;
  })();
  let second: string | null = compiled ? null : own.length > 0 ? `${own[0].file}:${own[0].line} ${own[0].text}` : missing ?? compile.error ?? 'the compile failed';
  let forIntent = false;
  let unloaded: CapturedCommand[] = [];
  if (heldNow) {
    await unloadFailedCopy();
    if (compiled) setBuilt(module, restored.version);
    recordHeldBack(module);
    console.error(heldBackText(module, manifestVersion(module) ?? restored.version).log);
    if (why === 'failed') logFailedHeld(module, A, error);
    else logRetryHeld(module, A, error, restored.retryAt ?? Date.now());
    return { kept: 'held' };
  }
  if (second === null) {
    if (!applyClient) second = 'this process has no Discord client to load the module with';
    else {
      const loaded = await loadModuleUnmarked(applyClient, module);
      // C16: a load that fails while this process stopped serving is no load failure of the previous version.
      if (!loaded.success && stoppedServing()) return { kept: 'stopped' };
      if (!loaded.success) second = loaded.error ?? 'the load failed';
      forIntent = loaded.refused === 'intent';
      unloaded = loaded.unloaded ?? [];
    }
  }
  if (second === null) {
    setBuilt(module, restored.version);
    if (why === 'failed') logFailed(module, A, error, 'previous');
    else logRetry(module, A, error, 'previous', restored.retryAt ?? Date.now());
    return { kept: 'previous', unloaded };
  }
  if (applyClient) await unloadModuleUnmarked(applyClient, module);
  if (forIntent) noteIntentLeftOut(module, second, null);
  const previous = second;
  withStoreLock(() => {
    const record = readRecord();
    const entry = record.modules[module];
    if (!entry) return;
    record.modules[module] = previousFailed(record, entry, A.to, error, previous);
    writeStoreRecord(record);
  });
  if (why === 'failed') logBothFailed(module, A, error, second);
  else logBothFailedRetry(module, A, error, second, restored.retryAt ?? Date.now());
  return { kept: 'failed-too', second, unloaded };
}

/** The version the live source folder's manifest names; null when it cannot be read. */
function manifestVersion(module: string): string | null {
  try {
    const manifest = JSON.parse(fs.readFileSync(path.join(dirs().source, module, 'module.json'), 'utf8'));
    return typeof manifest?.version === 'string' ? manifest.version : null;
  } catch {
    return null;
  }
}

function setBuilt(module: string, sha: string): void {
  withStoreLock(() => {
    const record = readRecord();
    const entry = record.modules[module];
    if (!entry || entry.sha !== sha) return;
    record.modules[module] = { ...entry, built: { sha, buildId: buildIdNow() }, noCompile: null };
    writeStoreRecord(record);
  });
}

// ============================================================================
// A START'S END (decisions 89, 91, 99 and 101)
// ============================================================================

/**
 * An apply's start that ended at boot, or after its turn passed: 'ok', 'bound', 'unserved' or 'unloaded' finish the
 * apply; a rejection takes 67's failure path holding the store mutex and the reload mark, both released in a `finally`
 * (101). A start ended inside its turn in a running bot is the apply's own run's, and `{ failed }` is the caller's own
 * failure path.
 */
async function onApplyStartEnded(start: ModuleStart, result: StartResult): Promise<void> {
  if (result === 'replaced' || (typeof result === 'object' && 'failed' in result)) return;
  if (!applyOfStart(start)) return;
  if (!start.boot && !start.late) return;
  if (result === 'ok' || result === 'bound' || result === 'unserved' || result === 'unloaded') {
    await finishApply(start.module);
    if (applyClient) await removeDeadCommands(applyClient, start.module, []);
    return;
  }
  const error = messageOf((result as { rejected: unknown }).rejected);
  const running = getModuleRegistry().getModule(start.module);
  if (running) await getModuleRegistry().unloadModule(start.module);
  // A run of several changes holds it for longer than one change does.
  const hold = await storeMutex.acquire(BOOT_COMPILE_MS);
  if (!hold) throw new Error('the store mutex was not free within 10 minutes');
  markReloading(start.module);
  try {
    const restored = restoreModule(start.module, 'failed', error);
    const { kept, unloaded = [] } = await afterRestore(start.module, restored, 'failed', error);
    await statusAfterWrite(start.module);
    await settleCommands(start.module, kept, [...(running ? commandsOf(running) : []), ...unloaded]);
  } finally {
    unmarkReloading(start.module);
    hold.release();
  }
}

// First of the two: the failure path takes the store mutex in the tick the start ends.
onStartEnded(onApplyStartEnded);
onStartEnded(onInPlaceStartEnded);

// ============================================================================
// THE PASS'S MODULE STEP (decision 49 for modules, with 58's step 0 and 80's step 7)
// ============================================================================

/**
 * The module rows and installed.json's row in one statement, so one snapshot: a publish or an unpublish writes both in
 * one transaction, and the step sees both changes or neither. The doc's row is the one whose module is NULL.
 */
export const LIST_SQL = 'SELECT module, sha, version, updated_by, NULL::bytea AS installed FROM smdb_data.shared_modules UNION ALL SELECT NULL, NULL, NULL, NULL, body FROM smdb_data.shared_docs WHERE key = $1';
const READ_BOUND_MS = 10_000;

interface ModuleRowSeen {
  sha: string;
  version: string | null;
  updatedBy: string | null;
}

const listedOnce = new Set<string>();

function listedIn(body: Buffer | null): Set<string> {
  try {
    const parsed = JSON.parse(String(body ?? ''));
    return new Set(Object.keys(parsed?.modules ?? {}));
  } catch {
    return new Set();
  }
}

/** LIST_SQL's answer; null when this process has no connection to the database, and a read that fails throws. */
async function listModules(): Promise<{ rows: Map<string, ModuleRowSeen>; installed: Set<string> } | null> {
  const backend = rowBackend();
  if (!backend?.sharedSelect) return null;
  const rows = new Map<string, ModuleRowSeen>();
  let installed = new Set<string>();
  const res = await backend.sharedSelect(LIST_SQL, [INSTALLED_KEY], READ_BOUND_MS);
  for (const r of res.rows) {
    if (r.module === null) installed = listedIn(r.installed);
    else rows.set(String(r.module), { sha: String(r.sha), version: r.version ?? null, updatedBy: r.updated_by ?? null });
  }
  return { rows, installed };
}

function sourceFolders(): string[] {
  const root = dirs().source;
  if (!exists(root)) return [];
  return fs.readdirSync(root, { withFileTypes: true }).filter(e => e.isDirectory() && !e.name.startsWith('.')).map(e => e.name);
}

const passStopped = (): boolean => isStopping();

/** The row is the version this machine has in place, and the version that waited for the restart, waits for its next try or failed is no longer the row's. */
const marksAnother = (entry: ModuleEntry, row: ModuleRowSeen | undefined): boolean =>
  !!row && entry.sha === row.sha && (entry.retryAt !== null || [entry.waiting?.sha, entry.failure?.sha, entry.failedSha].some(sha => !!sha && sha !== row.sha));

/**
 * Drops the marks whose version is no longer the row's, so that version is tried again when it is published again. The
 * pass's listing can be older than the mark, so the row is read again.
 */
async function dropOldMarks(module: string): Promise<void> {
  let row: ModuleRowSeen | undefined;
  try {
    row = (await listModules())?.rows.get(module);
  } catch {
    return;
  }
  withStoreLock(() => {
    const record = readRecord();
    const now = record.modules[module];
    if (!now || !marksAnother(now, row)) return;
    delete now.failure;
    if (now.failedSha !== now.sha) now.failedSha = null;
    now.retryAt = null;
    if (waitingUpdate(now)) delete now.waiting;
    if (runningHere(module) === now.sha) delete now.waiting;
    else if (!getModuleRegistry().getModule(module)) Object.assign(now, notLoaded(now, now.notLoaded));
    writeStoreRecord(record);
  });
}

/** At a boot: the row's version is still the one set aside, and this start cannot have its intent either, so nothing moves. */
async function waitsOn(module: string, entry: ModuleEntry, row: ModuleRowSeen, tag0: string | null): Promise<boolean> {
  if (!bootSwaps || entry.waiting?.sha !== row.sha || entry.sha === row.sha) return false;
  const copy = newestCopy(module, row.sha, '-waiting');
  const refusal = copy ? await refusalOf(module, copy) : null;
  if (refusal === null) return false;
  withStoreLock(() => {
    const record = readRecord();
    const now = record.modules[module];
    if (!now) return;
    const none = now.sha === 'absent' || now.heldSha === now.sha || noCompileCurrent(now);
    record.modules[module] = { ...now, main: tag0, waiting: { sha: row.sha, processId: processId(), error: refusal }, status: nextStatus(record, 'failed', row.sha, none ? noneRuns(refusal) : refusal) };
    writeStoreRecord(record);
  });
  console.error(`[Shared] ${module} ${row.version ?? row.sha} from ${nodeOf(row.updatedBy ?? '')} ${waitingText(refusal, false)}`);
  await statusAfterWrite(module);
  return true;
}

/** One module of the pass: steps 1 to 5 of 49; the apply logs step 6's T11. */
async function passModule(module: string, row: ModuleRowSeen | undefined, tag0: string | null, listedInstalled: Set<string>): Promise<void> {
  const read = readStoreRecord();
  if (!read.ok) return;
  const entry = read.record.modules[module];
  if (applyRuns.has(module) || entry?.applying) return;
  // An update of this process: its press applies it once the others are stored too.
  if ([...stagedHeld()].some(folder => STAGED_NAME.exec(path.basename(folder))?.[1] === module)) return;
  if (startStateOf(module)) return;
  if (row && entry?.waiting?.sha === row.sha && entry.sha !== row.sha && entry.waiting.processId === processId()) return;
  const live = path.join(dirs().source, module);
  let c: string;
  try {
    c = folderSha(live);
  } catch (error) {
    console.error(`[Shared] Could not read the module folder ${module} (${messageOf(error)}); the next pass tries again`);
    return;
  }
  if (row && entry && c === entry.sha && await waitsOn(module, entry, row, tag0)) return;
  const rowSha = row?.sha ?? 'absent';
  let E: string;
  let aside = false;
  if (entry && c === entry.sha) {
    E = entry.sha;
  } else if (row && c === row.sha) {
    withStoreLock(() => {
      const record = readRecord();
      record.modules[module] = { ...placed(record.modules[module] ?? emptyEntry(), row.sha), main: tag0 };
      delete record.modules[module].failure;
      writeStoreRecord(record);
    });
    unfetched.delete(module);
    return;
  } else {
    // A folder with no entry is not moved aside here: with a row the apply sets it aside, with none it is an orphan (33).
    aside = c !== 'absent' && !!entry;
    E = 'absent';
  }
  const stray = !entry && c !== 'absent';
  if (entry && entry.main !== tag0 && rowSha !== E) {
    aside = c !== 'absent';
    E = 'absent';
  } else if (entry && rowSha === E) {
    if (entry.main !== tag0) {
      withStoreLock(() => {
        const record = readRecord();
        const now = record.modules[module];
        if (now) {
          record.modules[module] = { ...now, main: tag0 };
          writeStoreRecord(record);
        }
      });
    }
    if (marksAnother(entry, row)) await dropOldMarks(module);
  }
  const keep: 'failed' | 'retry' | null = row && entry
    ? row.sha === entry.failedSha ? 'failed' : entry.retryAt !== null && entry.retryAt > Date.now() && (entry.failure?.sha ?? row.sha) === row.sha ? 'retry' : null
    : null;
  if (keep) {
    if (aside) {
      await applyModuleChange({ module, to: 'absent', source: 'rows', displaced: 'superseded', reason: 'pass', tag: tag0, version: row?.version ?? null, keep });
    }
    return;
  }
  if (E === rowSha && !aside && !stray) {
    if (rowSha === 'absent' && entry) {
      withStoreLock(() => {
        const record = readRecord();
        if (record.modules[module] && !record.modules[module].applying) {
          delete record.modules[module];
          writeStoreRecord(record);
        }
      });
    }
    return;
  }
  if (row) {
    await applyModuleChange({
      module, to: row.sha, source: newestCopy(module, row.sha, '-waiting') ?? 'rows', displaced: aside ? 'superseded' : 'backups', reason: 'pass', tag: tag0,
      version: row.version, updatedBy: row.updatedBy,
    });
    return;
  }
  if (listedInstalled.has(module)) {
    if (!listedOnce.has(module)) {
      listedOnce.add(module);
      console.error(`[Shared] ${module} is listed as installed, but the database holds none of its files; uninstall it with smdb appstore uninstall, then install it again`);
    }
    return;
  }
  if (c === 'absent' && !entry) return;
  await applyModuleChange({ module, to: 'absent', source: 'rows', displaced: aside ? 'superseded' : entry ? 'backups' : 'orphan', reason: 'pass', tag: tag0 });
}

const STAGED_STALE_MS = 10 * 60_000;
const STAGED_NAME = /^\.incoming-(.+)-(\d+)$/;

/**
 * Decision 35's last paragraph: an `.incoming-<module>-<ms>` folder more than 10 minutes old that no publish or apply of
 * this process holds is deleted; it holds only copies of a clone or of rows (a crash before the COMMIT, row 112).
 */
function dropStaleStaged(): void {
  const root = dirs().source;
  if (!exists(root)) return;
  const held = stagedHeld();
  for (const e of fs.readdirSync(root, { withFileTypes: true })) {
    const match = STAGED_NAME.exec(e.name);
    if (!e.isDirectory() || !match) continue;
    const folder = path.join(root, e.name);
    if (held.has(path.resolve(folder)) || applyRuns.has(match[1]) || applyCalls.has(match[1]) || Date.now() - Number(match[2]) <= STAGED_STALE_MS) continue;
    try {
      fs.rmSync(folder, { recursive: true, force: true });
    } catch {
      // The next pass tries again.
    }
  }
}

/** How long every folder in cache/backups is kept, by the time in its name. */
export const BACKUP_KEEP_MS = 30 * 86_400_000;
const BACKUP_NAME = /^(.+)-(\d{13})(-orphan|-failed|-interrupted|-waiting)?(?:-\d+)?$/;
const PRUNE_EVERY_MS = 60 * 60_000;
let prunedAt = -Infinity;

/**
 * Deletes, under the store lock, each folder of cache/backups older than BACKUP_KEEP_MS, except a module's newest
 * backup of a version (no suffix), every orphan (its content may exist nowhere else) and every folder of a module
 * whose apply is open or running, since restoreModule reads them. Names the apply does not give are left alone.
 */
export function pruneBackups(now = Date.now()): void {
  const root = dirs().backups;
  withStoreLock(() => {
    if (!exists(root)) return;
    const read = readStoreRecord();
    if (!read.ok) return;
    const found: Array<{ name: string; module: string; at: number; kind: string }> = [];
    for (const e of fs.readdirSync(root, { withFileTypes: true })) {
      const match = BACKUP_NAME.exec(e.name);
      if (!e.isDirectory() || !match) continue;
      found.push({ name: e.name, module: match[1], at: Number(match[2]), kind: match[3] ?? '' });
    }
    const newest = new Map<string, number>();
    for (const f of found) {
      if (f.kind === '' && f.at > (newest.get(f.module) ?? -Infinity)) newest.set(f.module, f.at);
    }
    for (const f of found) {
      if (now - f.at <= BACKUP_KEEP_MS || f.kind === '-orphan') continue;
      if (f.kind === '' && newest.get(f.module) === f.at) continue;
      if (applyRuns.has(f.module) || read.record.modules[f.module]?.applying) continue;
      const dir = path.join(root, f.name);
      try {
        fs.rmSync(dir, { recursive: true, force: true });
        console.log(`[Shared] Deleted the module backup ${dir}: it was older than 30 days and not the newest backup of ${f.module}`);
      } catch {
        // The next prune tries again.
      }
    }
  });
}

/** The pass's module step: the listing, step 0 for each pending status, each module, then step 7. */
export async function modulePassStep(pass: { tag0: string | null; modules?: string[] }): Promise<boolean | { cause: string }> {
  let listing: Awaited<ReturnType<typeof listModules>>;
  try {
    listing = await listModules();
  } catch (error) {
    return { cause: messageOf(error) };
  }
  if (!listing) return false;
  const { rows, installed } = listing;
  dropStaleStaged();
  if (Date.now() - prunedAt >= PRUNE_EVERY_MS) {
    prunedAt = Date.now();
    try {
      pruneBackups();
    } catch (error) {
      console.error(`[Shared] Could not prune the module backups (${messageOf(error)}); the pass tries again in an hour`);
    }
  }
  const read = readStoreRecord();
  if (!read.ok) return true;
  for (const [module, entry] of Object.entries(read.record.modules)) {
    if (!entry?.status) continue;
    if (entry.main === pass.tag0) {
      await sendStatus(module, entry.status);
      continue;
    }
    withStoreLock(() => {
      const record = readRecord();
      const now = record.modules[module];
      if (now?.status) {
        record.modules[module] = { ...now, status: null };
        writeStoreRecord(record);
      }
    });
  }
  const d = dirs();
  const development = sameDir(d.source, d.dist);
  const names = new Set<string>([...rows.keys(), ...Object.keys(read.record.modules)]);
  for (const folder of sourceFolders()) {
    if (!development || rows.has(folder) || read.record.modules[folder]) names.add(folder);
  }
  for (const module of [...names].filter(name => !pass.modules || pass.modules.includes(name)).sort()) {
    if (passStopped()) return true;
    try {
      await passModule(module, rows.get(module), pass.tag0, installed);
    } catch (error) {
      const row = rows.get(module);
      const later = applyLaterOf(module, row?.sha);
      const tail = later.kind === 'start'
        ? `this machine applies the database's current version of ${module} after the bot's next start`
        : later.kind === 'failed' ? `this machine does not try ${row?.version ?? row?.sha} again until ${module} is updated, or uninstalled and installed again`
        : later.kind === 'after' && rows.has(module) ? `this machine tries again after ${new Date(later.at).toISOString()}` : 'the next pass tries again';
      console.error(`[Shared] Could not bring the module ${module} up to date (${messageOf(error)}); ${tail}`);
    }
  }
  await correctRows();
  if (applyClient) await removeUnservedCommands(applyClient);
  if (mainTag() === pass.tag0) {
    const after = readStoreRecord();
    pruneCrashLines(module => {
      const entry = after.ok ? after.record.modules[module] : undefined;
      return [rows.get(module)?.sha, entry?.sha, entry?.applying?.to];
    });
  }
  return true;
}

setSharedModulePassStep(modulePassStep);

// ============================================================================
// THE BOOT APPLY (decision 45 as 59, 67, 69, 78, 81, 89, 92, 99 and 105 amend it)
// ============================================================================

/** Every compile the boot (81) and an apply run, as either may be a full one: the bound of the web UI's module operations, 600 s. */
export const BOOT_COMPILE_MS = 600_000;
const BOOT_BOUND_TEXT = 'it did not finish within 10 minutes';

/** 45 step (3): from here until the boot compile, an apply of the pass stops after its swap (43 steps 1 to 3). */
export function beginBootApplies(): void {
  bootSwaps = true;
  bootAppliesBegan = true;
  bootApplied.clear();
}

const safeModeMarker = (): string => dataPath('build-safe-mode.json');

/** An unknown build is never this one: two unknown ones may be of different images. */
const isThisBuild = (buildId: string | null): boolean => buildId !== null && buildId === buildIdNow();

/** Decision 59: `built` names this sha in this image's build, and no safe-mode build is in place. */
export function builtCurrent(entry: ModuleEntry): boolean {
  return !!entry.built && entry.built.sha === entry.sha && isThisBuild(entry.built.buildId) && !exists(safeModeMarker());
}

/** The build a T19 is recorded with; null in development, where the bot's own sources can change between two starts. */
const noCompileBuild = (): string | null => (sameDir(dirs().source, dirs().dist) ? null : buildIdNow());

/** T19 recorded for this sha in this image's build, with no safe-mode build in place: a compile would fail the same way. */
function noCompileCurrent(entry: ModuleEntry): boolean {
  return !!entry.noCompile && entry.noCompile.sha === entry.sha && isThisBuild(entry.noCompile.buildId) && !exists(safeModeMarker());
}

function logDoesNotCompile(module: string, version: string | null, error: string): void {
  console.error(`[Shared] ${module} ${version ?? entryOf(module)?.sha ?? ''} does not compile with this bot's version (${error}); this machine does not load it${noCompileBuild() === null || exists(safeModeMarker()) ? ', and compiles it again at the next start' : " until it is updated or the bot's version changes"}`);
}

/** A compile the boot runs: 600 s for tsc (81), and a compile still running at 600 s answers 69's error. */
async function bootCompile(): Promise<CompileResult> {
  const begun = Date.now();
  let timer: NodeJS.Timeout | undefined;
  const bound = new Promise<CompileResult>(resolve => {
    timer = setTimeout(() => resolve({ success: false, error: BOOT_BOUND_TEXT, duration: BOOT_COMPILE_MS, diagnostics: [] }), BOOT_COMPILE_MS);
    timer.unref?.();
  });
  const result = await Promise.race([recompileTypeScript({ timeoutMs: BOOT_COMPILE_MS }), bound]);
  clearTimeout(timer);
  if (!result.success && result.diagnostics.length === 0 && Date.now() - begun >= BOOT_COMPILE_MS) return { ...result, error: BOOT_BOUND_TEXT };
  return result;
}

const diagnosticText = (diag: CompileResult['diagnostics'][number]): string => `${diag.file}:${diag.line} ${diag.text}`;

function entryOf(module: string): ModuleEntry | undefined {
  const read = readStoreRecord();
  return read.ok ? read.record.modules[module] : undefined;
}

/** 69: a module this boot did not apply, left uncompiled by a compile that names no file. */
function notCompiledAtBoot(module: string, error: string): void {
  withStoreLock(() => {
    const record = readRecord();
    const entry = record.modules[module];
    if (!entry) return;
    dropDist(module);
    record.modules[module] = { ...entry, ...notLoaded(entry, error), built: null, status: inPlaceFailed(record, entry, error) };
    writeStoreRecord(record);
  });
  console.error(`[Shared] ${module} ${manifestVersion(module) ?? entryOf(module)?.sha ?? ''} could not be compiled on this machine at this start (${error}); this machine does not load it, and compiles it again at the next start`);
}

/** 59: a module this boot did not apply whose own files no longer compile with this bot's version (T19). */
function doesNotCompile(module: string, own: CompileResult['diagnostics']): void {
  const error = `${diagnosticText(own[0])}; ${own.length} errors in its files`;
  const version = manifestVersion(module);
  withStoreLock(() => {
    const record = readRecord();
    const entry = record.modules[module];
    if (!entry) return;
    clearCompiled(module);
    record.modules[module] = {
      ...entry, ...notLoaded(entry, error), built: null, noCompile: exists(safeModeMarker()) ? null : { sha: entry.sha, buildId: noCompileBuild(), error }, status: inPlaceFailed(record, entry, error),
    };
    writeStoreRecord(record);
  });
  logDoesNotCompile(module, version, error);
}

interface NotLoaded {
  error: string;
  /** Only an intent this start cannot have keeps it from loading. */
  refused?: 'intent';
}

interface BootRestore {
  module: string;
  why: 'failed' | 'retry';
  error: string;
  restored: Restored;
  swapped: Swapped | undefined;
}

/** A put-back at boot. One that throws logs T33 and writes nothing more for the module; the boot goes on without it (102). */
function restoreAtBoot(module: string, why: 'failed' | 'retry', error: string, swapped: Swapped | undefined): BootRestore | null {
  try {
    return { module, why, error, restored: restoreModule(module, why, error), swapped };
  } catch (thrown) {
    startEndFailed({ module }, thrown);
    return null;
  }
}

/** The modules this boot swapped whose entry still holds the intent, with their swaps (taken once). */
function takeBootApplied(): Array<[string, Swapped]> {
  const read = readStoreRecord();
  const out = [...bootApplied.entries()].filter(([module]) => read.ok && !!read.record.modules[module]?.applying);
  return out;
}

/**
 * 45 step (4) with 59 and 69: when any module of the store with a source folder in place fails `builtCurrent`, or the
 * boot swapped one, the source folders are copied whole into the build folders and one compile runs. A module this boot
 * applied whose own files fail takes the failure path at once (one more compile for all of them, and another while one
 * cannot write a file of a further module this boot applied); a compile that names no file takes the T2 path for each of
 * them. A module not applied: `built` written, or T19, or 69's boot form of T2.
 */
export async function bootCompileModules(): Promise<void> {
  bootSwaps = false;
  const read = readStoreRecord();
  if (!read.ok) return;
  const d = dirs();
  const applied = new Map(takeBootApplied());
  const inPlace = Object.keys(read.record.modules).filter(module => exists(path.join(d.source, module)));
  const judged = inPlace.filter(module => !applied.has(module) && !read.record.modules[module].applying && !(builtCurrent(read.record.modules[module]) && distWhole(module)));
  const stale = judged.filter(module => !noCompileCurrent(read.record.modules[module]));
  if (applied.size === 0 && stale.length === 0) {
    for (const module of judged) {
      try {
        withStoreLock(() => clearCompiled(module));
        logDoesNotCompile(module, manifestVersion(module), read.record.modules[module].noCompile!.error);
      } catch (thrown) {
        bootStepFailed(module, thrown);
      }
    }
    return;
  }
  const copyFailed = new Map<string, string>();
  for (const module of inPlace) {
    try {
      withStoreLock(() => copyToBuild(module));
    } catch (thrown) {
      copyFailed.set(module, messageOf(thrown));
    }
  }
  if (judged.some(module => !distWhole(module))) {
    try {
      fs.rmSync(buildInfoOf(d), { force: true });
    } catch (thrown) {
      console.error(`[Shared] Could not delete the compiler's record ${buildInfoOf(d)} (${messageOf(thrown)}); a module whose compiled files are missing may load without them`);
    }
  }
  const compile = await bootCompile();
  const noFile = !compile.success && compile.diagnostics.length === 0;
  const error = compile.error ?? 'the compile failed';
  if (noFile) console.error(`[Shared] The boot compile of App Store modules failed (${error})`);
  const restores: BootRestore[] = [];
  const putBack = new Set<string>();
  for (const [module, swapped] of applied) {
    const own = compile.diagnostics.filter(diag => ownFile(diag.file, module));
    const copyError = copyFailed.get(module) ?? (own.length === 0 ? notInDistText(compile, module) ?? undefined : undefined);
    if (copyError === undefined && !noFile && own.length === 0) continue;
    putBack.add(module);
    const r = copyError !== undefined || noFile
      ? restoreAtBoot(module, 'retry', copyError ?? error, swapped)
      : restoreAtBoot(module, 'failed', diagnosticText(own[0]), swapped);
    if (r) restores.push(r);
    else bootApplied.delete(module);
  }
  // The restored versions' compile compiles the others again too, so they are judged by the last compile.
  let second = restores.some(r => r.restored.version !== 'absent') ? await bootCompile() : null;
  let compiled = second;
  while (compiled !== null) {
    const again: BootRestore[] = [];
    for (const [module, swapped] of applied) {
      const missing = putBack.has(module) ? null : notInDistText(compiled, module);
      if (missing === null) continue;
      putBack.add(module);
      const r = restoreAtBoot(module, 'retry', missing, swapped);
      if (r) again.push(r);
      else bootApplied.delete(module);
    }
    restores.push(...again);
    compiled = again.some(r => r.restored.version !== 'absent') ? await bootCompile() : null;
    second = compiled ?? second;
  }
  const last = second ?? compile;
  const lastNoFile = !last.success && last.diagnostics.length === 0;
  for (const module of judged) {
    const own = last.diagnostics.filter(diag => ownFile(diag.file, module));
    const copyError = copyFailed.get(module);
    const missing = notInDistText(last, module);
    try {
      if (copyError !== undefined) {
        leaveOutAtBoot(module);
        notCompiledAtBoot(module, copyError);
      } else if (lastNoFile) notCompiledAtBoot(module, last.error ?? 'the compile failed');
      else if (own.length > 0) doesNotCompile(module, own);
      else if (missing !== null) notCompiledAtBoot(module, missing);
      else setBuilt(module, read.record.modules[module].sha);
    } catch (thrown) {
      bootStepFailed(module, thrown);
    }
  }
  // A compile can write a file of a module that needed none; one the compiler could not write is no longer the built one.
  const lost = inPlace.filter(module => !applied.has(module) && !judged.includes(module) && !read.record.modules[module].applying && notWrittenText(last, module) !== null);
  for (const module of lost) {
    try {
      notCompiledAtBoot(module, notWrittenText(last, module)!);
    } catch (thrown) {
      bootStepFailed(module, thrown);
    }
  }
  await restoredAtBoot(restores, null, second);
  for (const module of new Set([...judged, ...lost, ...restores.map(r => r.module)])) await statusAfterWrite(module);
}

/** 102's rule for a throw in a boot step of one module: T33, its dist folder deleted, the module left out of this boot. */
function bootStepFailed(module: string, error: unknown): void {
  leaveOutAtBoot(module);
  try {
    dropDist(module);
  } catch {
    // Left out of the load all the same.
  }
  startEndFailed({ module }, error);
}

/** T24's boot form (87), as the boot loop logs it. */
function logHeldAtBoot(module: string, version: string): void {
  console.error(`[ModuleLoader] ${module} ${version} was not loaded: this machine holds it back after the bot stopped twice while it was starting it (see smdb appstore installed)`);
}

/**
 * 58 f at boot for the restored versions: one compile for all of them (81's bound; `given` when the caller ran it),
 * then each is written `built`, held, or loaded by `load` when given (45 (6)'s f); T1, T2 or T3. Answers the modules
 * loaded in their place.
 */
async function restoredAtBoot(
  restores: BootRestore[],
  load: ((module: string) => Promise<LoadedModule | NotLoaded>) | null,
  given?: CompileResult | null,
): Promise<Map<string, LoadedModule>> {
  const loaded = new Map<string, LoadedModule>();
  const kept = restores.filter(r => r.restored.version !== 'absent');
  const compile = given !== undefined ? given : kept.length > 0 ? await bootCompile() : null;
  for (const r of restores) {
    try {
      await restoredOne(r, compile, load, loaded);
    } catch (thrown) {
      startEndFailed({ module: r.module }, thrown);
    }
  }
  return loaded;
}

async function restoredOne(
  r: BootRestore,
  compile: CompileResult | null,
  load: ((module: string) => Promise<LoadedModule | NotLoaded>) | null,
  loaded: Map<string, LoadedModule>,
): Promise<void> {
  const A = r.restored.intent;
  const { module, why, error } = r;
  const keepLog = (keeps: 'previous' | 'none') => (why === 'failed' ? logFailed(module, A, error, keeps) : logRetry(module, A, error, keeps, r.restored.retryAt ?? Date.now()));
  if (r.restored.version === 'absent' || !compile) {
    keepLog('none');
    if (r.swapped) logAside(r.swapped, T11_APPLY_FAILED);
    return;
  }
  const own = compile.diagnostics.filter(diag => ownFile(diag.file, module));
  const missing = notInDistText(compile, module);
  const compiled = missing === null && (compile.success || (compile.diagnostics.length > 0 && own.length === 0));
  if (entryOf(module)?.heldSha === r.restored.version) {
    if (compiled) setBuilt(module, r.restored.version);
    if (load) {
      recordHeldBack(module);
      logHeldAtBoot(module, manifestVersion(module) ?? r.restored.version);
    }
    if (why === 'failed') logFailedHeld(module, A, error);
    else logRetryHeld(module, A, error, r.restored.retryAt ?? Date.now());
    if (r.swapped) logAside(r.swapped, T11_APPLY_FAILED);
    return;
  }
  let second: string | null = compiled ? null : own.length > 0 ? diagnosticText(own[0]) : missing ?? compile.error ?? 'the compile failed';
  if (second === null && load) {
    const out = await load(module);
    if ('error' in out) second = out.error;
    else loaded.set(module, out);
  }
  if (second === null) {
    setBuilt(module, r.restored.version);
    keepLog('previous');
  } else {
    const previous = second;
    withStoreLock(() => {
      const record = readRecord();
      const entry = record.modules[module];
      if (!entry) return;
      clearCompiled(module);
      record.modules[module] = previousFailed(record, entry, A.to, error, previous);
      writeStoreRecord(record);
    });
    if (why === 'failed') logBothFailed(module, A, error, second);
    else logBothFailedRetry(module, A, error, second, r.restored.retryAt ?? Date.now());
  }
  if (r.swapped) logAside(r.swapped, T11_APPLY_FAILED);
}

/** 45 (6)'s f: the restored version loaded in its boot start's window and registered; its hooks run with those of the other modules. */
async function loadRestoredAtBoot(module: string): Promise<{ module: LoadedModule; start: ModuleStart } | NotLoaded> {
  let found: { manifest: ModuleManifest; dir: string } | null = null;
  for (const manifestPath of findModuleManifests()) {
    try {
      const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
      if (manifest?.name === module) {
        found = { manifest, dir: path.dirname(manifestPath) };
        break;
      }
    } catch {
      continue;
    }
  }
  if (!found) {
    recordLoadFailure(module);
    return { error: 'Module manifest not found' };
  }
  const refusal = await refusalOf(module, found.dir);
  if (refusal !== null) {
    recordLoadFailure(module);
    return { error: refusal, refused: 'intent' };
  }
  const opened = startModule(module, startShaOf(module), found.manifest.version, found.dir, { boot: true });
  if (typeof opened === 'string') return { error: `${module} was not loaded` };
  const loader = new ModuleLoader();
  let done = false;
  let failure: unknown;
  openWindow(opened);
  try {
    const loadedModule = await loader.loadModule(found.manifest, found.dir);
    getModuleRegistry().register(loadedModule);
    done = true;
    return { module: loadedModule, start: opened };
  } catch (error) {
    failure = error;
    console.error(`[ModuleLoader] Failed to load module ${module}:`, error);
    recordLoadFailure(module);
    return { error: messageOf(error) };
  } finally {
    closeWindow(opened);
    if (!done) await endStart(opened, { failed: failure ?? new Error('the load did not finish') });
  }
}

/**
 * 45 step (6), right after `loadAllModules`: each module this boot applied is registered and no load failure names it
 * or a path under its dist folder. A success writes nothing here (its start's end does, 78). A failure: unregistered,
 * its start ended `{ failed }`, put back, one compile for all of them, and the restored version loaded in its place
 * (f), its start handed to its turn. Answers the loaded modules with each failed one replaced. No hook has run yet, so
 * the failed version leaves nothing behind. Before the login registers any command, the rows say what stands here.
 */
export async function bootLoadCheck(loaded: LoadedModule[]): Promise<LoadedModule[]> {
  const out = await checkBootApplied(loaded);
  if (bootAppliesBegan) await correctRows();
  return out;
}

async function checkBootApplied(loaded: LoadedModule[]): Promise<LoadedModule[]> {
  const applied = takeBootApplied();
  bootApplied.clear();
  if (applied.length === 0) return loaded;
  const registry = getModuleRegistry();
  const failures = getLoadFailures();
  const failed: Array<{ module: string; swapped: Swapped }> = [];
  for (const [module, swapped] of applied) {
    const distDir = path.resolve(dirs().dist, module);
    const fresh = failures.filter(f => f === module || path.resolve(f).startsWith(distDir + path.sep));
    if (registry.getModule(module) && fresh.length === 0) logAside(swapped, T11_WRITTEN);
    else failed.push({ module, swapped });
  }
  if (failed.length === 0) return loaded;
  const out = [...loaded];
  const restores: BootRestore[] = [];
  for (const { module, swapped } of failed) {
    await registry.unloadModule(module);
    // A version whose load threw was never registered, so no unload dropped its files. All before the first put-back: one may import another's files.
    dropModuleFiles(path.resolve(dirs().dist, module));
    const handed = bootStartOf(module);
    const error = startFailureOf(module) ?? `${module} recorded a load failure`;
    if (handed && openStarts.get(module) === handed) await endStart(handed, { failed: new Error(error) });
    const r = restoreAtBoot(module, 'failed', error, swapped);
    if (r) restores.push(r);
  }
  const starts = new Map<string, ModuleStart>();
  const replaced = await restoredAtBoot(restores, async module => {
    const result = await loadRestoredAtBoot(module);
    if ('error' in result) return result;
    starts.set(module, result.start);
    return result.module;
  });
  for (const { module } of failed) {
    const at = out.findIndex(m => m.manifest.name === module);
    const restored = replaced.get(module);
    if (restored && at >= 0) out[at] = restored;
    else if (restored) out.push(restored);
    else if (at >= 0) out.splice(at, 1);
    const start = starts.get(module);
    if (restored && start) handToBootTurn(start);
    if (restores.some(r => r.module === module)) await statusAfterWrite(module);
  }
  return out;
}

export function _resetModuleApply(): void {
  applyRuns.clear();
  applyCalls.clear();
  listedOnce.clear();
  unfetched.clear();
  prunedAt = -Infinity;
  applyClient = null;
  bootSwaps = false;
  bootAppliesBegan = false;
  bootApplied.clear();
}
