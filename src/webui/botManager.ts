import { ChildProcess, fork } from 'child_process';
import { AsyncLocalStorage } from 'async_hooks';
import * as fs from 'fs';
import * as path from 'path';
import { loadCredentials, validateCredentials, BotCredentials, resolveDataBackend } from '../utils/envLoader';
import { cancelQueued, droppedByDeposition, fileTicketFailure, fileTicketState, filesPending, queuedFilePaths } from '../bot/internalSetup/utils/dataBackends/fileBackend';
import { refusedByRecord, versionSentence, versionText } from '../bot/internalSetup/utils/dataBackends/mainDatabase';
import { carriedWrites, landed, type LedgerTicket } from '../bot/internalSetup/utils/dataBackends/writeLedger';
import { EXIT_DEPOSED, isSharedPath, sharedWritesSettled as rowWritesSettled } from '../bot/internalSetup/utils/dataManager';
import { holderWords, onDeposed, probeWriterLock, readWriterHolder, releaseWriterLock, takeWriterLock, unconfirmedWords, writerLockPath } from '../bot/internalSetup/utils/writerLock';
import { containerPath, noteReportedFolderSyncFailure, syncWords, type SyncKind } from '../bot/internalSetup/utils/folderChain';
import type { TakeAnswer, TakeKind } from '../bot/internalSetup/utils/backups/snapshotTake';
import {
  backupWorkRunning, gateRestartText, gateStartText, gateTakeWords, gateWriteText, migrationRefusal, restoreGate, restoreLatch, restoreOp,
  RESTART_DURING_RESTORE_TEXT, stoppedDuringRestoreLine, type ClosedRestoreGate, type RestoreOp,
} from './backups/restoreState';
import { readState } from './backups/state';
import type { CancelOutcome, FileTicket } from '../bot/internalSetup/utils/dataBackends/fileBackend';
import type { LockHolder } from '../bot/internalSetup/utils/processLock';
import { applySharedOp, callsProvider, invalidateSharedCaches, partialEnding, partialEndingIn, PROVIDER_SENTENCE } from '../bot/internalSetup/utils/sharedOps';
import { applyOperatorDataWrite, type GuildDataWriteRequest } from '../bot/internalSetup/utils/ipcDataHandler';
import { IPC_TIMEOUT_MS, IPC_TIMEOUT_MODULE_OP_MS } from './constants';
import type { WebSocketManager, WSEvent, WSEventData } from './websocketManager';
import { getSafetyManager } from '../utils/updateSafety';
import { STDERR_MARKS_ENV, stderrRuns } from '../utils/stderrLevel';
import { childVersionCause, getWebuiDataReader, noRetryText, noteWebuiChild, refusedByVersion, resolveWebuiDatabase, setWebuiDataStoreUrl, webuiCommitCheck, webuiWriteTarget } from './utils/webuiDataReader';
import { rowMirrorsWritten, rowOpenPaths, rowTicketState, sharedKeyOf, useOutsideChain, useWebuiSessions } from '../bot/internalSetup/utils/sharedStore';
import { refreshShared, runStoreDocsPass, STORE_DOCS_TAG_CHANGED } from '../bot/internalSetup/utils/sharedMirror';
import type { PublishedChange } from '../bot/internalSetup/utils/appStoreManager';
import { STOPPED_SERVING_TEXT } from '../bot/internalSetup/utils/servingGate';
import type { ApplyResult } from '../bot/internalSetup/utils/moduleApply';
import type { ModuleParts } from '../bot/internalSetup/utils/componentList';
import { acceptAddressList, hookListInUse } from '../utils/databaseAddress';
import type { NotifyOutcome } from '../bot/internalSetup/utils/subscriptionNotifier';
import type { HolderKey } from '../bot/internalSetup/utils/premiumHolder';
import { readMaintenanceFile } from '../utils/maintenanceFile';
import { heldClauses } from '../bot/internalSetup/utils/heldWords';
import type { RunningMigration } from '../bot/internalSetup/utils/dataMigration';
import { standbyAskVerdict, untilSeconds } from '../bot/internalSetup/fleet/reshardRules';
import { IDENTIFY_SPACING_MS } from '../bot/internalSetup/fleet/constants';
import { isGuildWebUIEnabled } from './auth/oauthConfig';
import { takeBackupsLock } from '../utils/backupsLock';
import type { AccessLogInfo, DevSignInInfo } from './utils/accessLog';
import { backupOperationRunning, rollbackRefusal, setRollbackRunning, storeOperationRunning } from './utils/rollbackGate';
import { ChildStates, customFilesText, discordStateOf, lastErrorLine, leftOutText, type ManagerReport } from './managerReport';

const MIGRATION_RUNNING = 'A data migration is running';
/** After a rollback the build is gone until the container's next start makes it again. */
export const ROLLBACK_RESTART_TEXT = "The bot's container must be restarted, which builds the bot from the restored files.";

// A crashed child is started again after this pause. The safety manager's
// crash threshold (safe mode) bounds fast loops; a child that dies slower than
// that window is bounded here: after this many automatic starts in a row with
// no run reaching the stable uptime, it stays down for the operator.
const CRASH_RESTART_DELAY_MS = 5000;
const CRASH_RESTARTS_MAX = 5;
const CRASH_STABLE_UPTIME_MS = 10 * 60_000;
// A bot process that lives this long after it opened its data files ends safe mode.
const HEALTH_GRACE_MS = 60_000;
// The child's own stop: its gateway closed (2 s), the posture relaxed (1.5 s)
// and its accepted writes drained (30 s), with a margin.
const CHILD_STOP_WAIT_MS = 40_000;
const CHILD_KILL_WAIT_MS = 5_000;
// Longer than shutdown()'s two waits, and inside the 60 s that `smdb api POST` waits for an answer.
const ROLLBACK_STOP_MS = 50_000;
// Docker kills the container 60 s after its stop began (stop_grace_period); the exit's later steps take up to 17 s.
const ROLLBACK_EXIT_MS = 40_000;
// The manager's hook call gives up after 30 s; the child bounds its own step to 18 s.
const MAINTENANCE_IPC_TIMEOUT_MS = 20_000;
// The child answers maintenance:leave within its 3 s read bound and saves behind its closed gate.
const LEAVE_IPC_TIMEOUT_MS = 5_000;
const PARTS_IPC_MS = 15_000;
const RESTART_QUEUE_POLL_MS = 100;
/** A shared op sent to the child: its provider calls (30 s each) and its 8 s confirm fit inside. */
const SHARED_OP_IPC_MS = 60_000;
const GUILD_WRITE_IPC_MS = 15_000;
/** A graveyard restore or a guild data delete: the bot answers by 45 s after the send (answerByMono), inside this wait. */
const GRAVEYARD_OP_IPC_MS = 50_000;
const ANSWER_BY_NS = 45_000_000_000n;
/** The op in progress gets this long to land or cancel when the web UI exits. */
const LOCAL_CHAIN_EXIT_MS = 10_000;
const ROUTE_POLL_MS = 250;
/** NB9 50: a memory reading older than this does not show room for a second bot process. */
const READING_FRESH_MS = 15 * 60_000;
/** NB9 15: the JSON bot process answers 'reshard:retire' within this. */
const RETIRE_ANSWER_MS = 5_000;

export const b1Line = (w: number): string => `[BotManager] Starting a second bot process for the reshard to ${w} shards`;
export const b2Line = (reason: string): string => `[BotManager] Not starting a second bot process for the reshard: ${reason}`;
export const b3Line = (w: number): string => `[BotManager] The bot process hands over to the second bot process for the reshard to ${w} shards`;
export const B4_LINE = '[BotManager] The second bot process now runs the bot';
export const b5Line = (code: number | null, signal: string | null, reason: string | null): string =>
  `[BotManager] The second bot process for the reshard exited (code ${code}, signal ${signal}) before the hand-over${reason ? `: ${reason}` : ''}`;
export const b6Line = (cause: string): string => `[BotManager] Stopping the second bot process for the reshard: ${cause}`;
export const B7_LINE = '[BotManager] The bot process finished its hand-over, but the second bot process is not running; starting a new bot process';
export const b8Line = (cause: string): string => `[BotManager] Not acting on the bot process's hand-over yet: ${cause}; it asks again within 60 s`;
export const b9Line = (seconds: number): string =>
  `[BotManager] The bot process did not exit ${seconds} s after it was killed during its hand-over; starting a new bot process, which waits until the old one has exited`;
export const b15Line = (signal: string | null): string => `[BotManager] BOT CRASHED - Killed by signal ${signal} with no stop asked`;

/** The manager's memory reading (NB9 19, 51), kept with the monotonic time it arrived. */
export interface MemoryReading {
  room: boolean | null;
  useMb: number | null;
  freeMb: number | null;
  at: string;
  error?: string;
}

/** NB9 18, 30, 34, 49: the second bot process of a reshard while it is not the bot process. */
interface StandbyChild {
  child: ChildProcess;
  attempt: string;
  to: number;
  json: boolean;
  forkedAt: number;
  deadline: NodeJS.Timeout | null;
  held: number;
  ready: number;
  /** Its stop handshake was answered false: it stops on its own. */
  abandoning: boolean;
  /** B6 stopped it. */
  stopAsked: boolean;
  /** The reason and kind its handshake gave. */
  stopReason: string | null;
  stopKind: string | null;
  /** The JSON bot process accepted the retire: the deadline no longer applies. */
  accepted: boolean;
}

const monoMs = (): number => performance.now();
const childGone = (child: ChildProcess): boolean => child.exitCode !== null || child.signalCode !== null;

/** The stage a child must have reported before a message type can be sent to it (its handler is registered by then). */
export function ipcStageOf(type: string): 'shared' | 'guild' {
  if (type === 'shared:op' || type === 'data:global-read' || type === 'maintenance:enter' || type === 'maintenance:leave' || type === 'backup:take') return 'shared';
  if (type.startsWith('fleet:') || type.startsWith('metrics:')) return 'shared';
  return 'guild';
}

type ChildStage = 'none' | 'waiting' | 'shared' | 'guild' | 'deposed';

export type RouteCode = 'stopping' | 'starting' | 'held-elsewhere' | 'disk' | 'bot-down' | 'restoring';
export interface RouteRefusal {
  route?: undefined;
  ok: false;
  status: number;
  code: RouteCode;
  error: string;
  /** The web UI's own take of the lock that refused, when one did. */
  lockTake?: { kind: 'unwritable' | 'unreadable' | 'contended' | 'unparsable'; errno?: string };
}
export type WriterRoute = { route: 'child' } | { route: 'local' } | RouteRefusal;
/** routeProbe's answer: a refusal carries decision 31's words for a take's `lastRefusal`. */
export type ProbeRoute = { route: 'child' } | { route: 'local' } | (RouteRefusal & { words: string });
type Worded = { route: 'child' } | { route: 'local' } | (RouteRefusal & { words: string });

/** Decision 19: the bot answers `backup:take` within its 10-minute cap; the web UI waits 12 minutes. */
const TAKE_IPC_MS = 12 * 60_000;
const lockWords = (): string => containerPath(writerLockPath());
const FINAL_PASS_CHILD_WORDS = "the bot was started during the backup's final pass.";
const GATE_CAUSE = 'a backup restore is running or did not finish';

/** What awaitNoChildren() found: every child gone, one not exited, or every one exited with a channel still open. */
export type ChildrenAnswer = 'gone' | 'running' | 'channel';
/** What shutdown() found: the process ended, none ran, a start was under way so nothing was stopped, or the process outlived its kill. */
export type StopOutcome = 'stopped' | 'not-running' | 'blocked' | 'still-running';
/**
 * What runRollback() did: ran fn, refused for the operation named, for a lock file it could not take or for the process's
 * exit, or found a child still running at its deadline.
 */
export type RollbackAnswer<T> = { ran: true; value: T } | { ran: false; busy: string } | { ran: false; lockFailed: string } | { ran: false; childLeft: true } | { ran: false; exiting: true };
export type RestoreOpAnswer<T> =
  | { taken: true; value: T }
  | { taken: false; take: { kind: 'held'; holder: { pid: number; start: string | null; role?: string; at?: number } | null } | { kind: 'previous'; pid: number } | { kind: 'contended' } | { kind: 'unreadable' | 'unwritable'; errno: string } }
  | { taken: false; exiting: true };
export type TakeViaAnswer = TakeAnswer | { ok: false; unknown: true; error: string } | { ok: false; notSent: true; error: string };

const refuse = (code: RouteCode, error: string, status = 503): RouteRefusal => ({ ok: false, status, code, error });
const refuseTake = (code: RouteCode, error: string, lockTake: NonNullable<RouteRefusal['lockTake']>): RouteRefusal => ({ ...refuse(code, error), lockTake });
/** Decision 16's 503: the chain's reconcile did not bring the mirrors up to the rows. */
const unreconciledReply = (cause: string, local = false) => (local
  ? { ok: false, status: 500, code: 'io-error', error: `This machine could not write its copy of the shared files (${cause}), so nothing was saved. Check this machine's disk, then try again.` }
  : { ok: false, status: 503, code: 'backend-unavailable', error: noRetryText(cause, 'the shared files', 'nothing was saved') ?? `Can't reach the database to read the shared files (${cause}); nothing was saved. Try again in a moment.` });

/** Why the web UI's own take of the lock refused the populate, in the populate's skip line. */
export function populateTakeCause(take: NonNullable<RouteRefusal['lockTake']>): string {
  switch (take.kind) {
    case 'unwritable':
      return `/data does not take writes (${writerLockPath()}: ${take.errno})`;
    case 'unreadable':
      return `can't tell which process holds the data files (${writerLockPath()}: ${take.errno})`;
    case 'contended':
      return 'another process is taking over the data files at this moment';
    default:
      return 'another process is taking the data files at this moment';
  }
}

export const ROUTE_TEXT = {
  exiting: 'The web panel is shutting down; nothing was saved. Save again once it is back.',
  stopping: 'The bot is stopping; nothing was saved. Save again once it has stopped.',
  restarting: 'The bot is restarting; nothing was saved. Save again once it is back.',
  starting: 'The bot is starting and has not opened its data files yet; nothing was saved. Try again in a moment.',
  contended: 'Another process is taking over the data files at this moment; nothing was saved. Try again in a moment.',
  unparsable: 'Another process is taking the data files at this moment; nothing was saved. Try again in a moment.',
};

const SERVER_DATA = "this server's data";
const SHARED_FILES = 'the shared files';

/** A starting child's answer: its database's schema version when that holds the start back, which no retry gets past. */
function startingText(what: string, nothing: string): string {
  const cause = childVersionCause();
  return (cause === null ? null : versionText(cause, what, nothing)) ?? ROUTE_TEXT.starting;
}

/** The words a refusal names a lock holder by, as this web UI knows it. */
function routeHolderWords(holder: { role?: string | null }): string {
  if (holder.role === 'bot') return 'a bot process this web UI did not start';
  if (holder.role === 'import') return 'a data bundle import';
  return holderWords({ role: holder.role ?? undefined });
}

export const deposedRouteText = (holder: { role?: string | null; pid: number }): string =>
  `Another process took the data files (${routeHolderWords(holder)}, pid ${holder.pid}); nothing was saved. Stop that process or wait until it ends, then try again.`;

/** The words naming the process that took the data files from a deposed child. */
const deposedByWords = (holder: { role?: string | null; pid: number } | null): string =>
  (holder ? `${routeHolderWords(holder)}, pid ${holder.pid}` : 'a process this web UI cannot name');

const waitingText = (holder: { role?: string | null; pid: number } | null): string => holder
  ? `The bot is waiting for ${holderWords({ role: holder.role ?? undefined })} (pid ${holder.pid}) to release the data files; nothing was saved. Try again once it has.`
  : 'The bot is waiting for another process to release the data files; nothing was saved. Try again once it has.';
const waitingDiskText = (errno: string): string =>
  `The bot is waiting for the data disk to take writes (${writerLockPath()}: ${errno}); nothing was saved. Check the disk, then try again.`;
export const waitingReadText = (errno: string): string =>
  `The bot cannot tell which process holds the data files (${writerLockPath()}: ${errno}); nothing was saved. Check that the bot can read that file.`;

/** NB15 decision 12: a panel IPC reply the child never gave carries noAnswer, so the route answers can't confirm. */
function panelIpcFailure(error: unknown): { success: false; error: string; noAnswer?: 'timeout' | 'stopped' } {
  const cause = noAnswerOf(error);
  return { success: false, error: error instanceof Error ? error.message : 'Unknown error', ...(cause === 'failed' ? {} : { noAnswer: cause }) };
}

/** A load or unload without a reply: unconfirmed when it was sent, a failure when it never was. */
function moduleOpFailure(error: unknown, moduleName: string): { success: false; moduleName: string; error: string; unconfirmed?: true } {
  const { noAnswer, ...failure } = panelIpcFailure(error);
  return { ...failure, moduleName, ...(noAnswer ? { unconfirmed: true as const } : {}) };
}

/** A shared-op or guild-write reply the child never answered. */
export function noAnswerOf(error: unknown): 'timeout' | 'stopped' | 'failed' {
  const reason = error instanceof Error ? error.message : String(error);
  return reason.startsWith('IPC request timed out') ? 'timeout' : /^bot process (exited|was stopped) before replying$/.test(reason) ? 'stopped' : 'failed';
}

/**
 * The open frame of a local chain op, or of the web UI's App Store doc writes (store): the web UI's shared gate admits
 * writes only inside one.
 */
const localOpFrames = new AsyncLocalStorage<{ open: boolean; store?: true }>();

/** An App Store doc on a Postgres bot: a shared key under global/appstore/ (its cache is local). */
const isStoreDoc = (absPath: string): boolean => sharedKeyOf(absPath)?.startsWith('global/appstore/') === true;

/** The shared gate: inside a chain op any write; inside inStoreWrite only an App Store doc's; with no path, a chain op. */
export function inLocalOp(absPath?: string): boolean {
  const frame = localOpFrames.getStore();
  if (frame?.open !== true) return false;
  if (!frame.store) return true;
  return absPath !== undefined && isStoreDoc(absPath);
}

// The row ops inStoreWrite accepts are not the local chain's: its land-or-cancel leaves them alone.
useOutsideChain(() => localOpFrames.getStore()?.store === true);

/**
 * NB6 decision 31 and C13: on a Postgres bot the web UI makes its own App Store doc writes, with or without a bot
 * child; the shared gate admits the App Store doc writes fn makes and refuses any other.
 */
export async function inStoreWrite<T>(fn: () => Promise<T>): Promise<T> {
  const frame = { open: true, store: true as const };
  try {
    return await localOpFrames.run(frame, fn);
  } finally {
    frame.open = false;
  }
}

type ModuleOperation = PublishedChange['operation'];

/** T7 (decision 61): the web UI's answer when no bot child runs, or the child is in maintenance. */
export function notAppliedText(operation: ModuleOperation, module: string, version: string, why: 'not-running' | 'maintenance'): string {
  if (operation === 'uninstall') {
    return why === 'not-running'
      ? `${module} was uninstalled. This machine's bot is not running, so it removes the module's files when it next starts normally.`
      : `${module} was uninstalled. This machine's bot is in maintenance, so it removes the module's files when maintenance ends.`;
  }
  const head = operation === 'install' ? `${module} ${version} was installed.` : `${module} was updated to ${version}.`;
  return why === 'not-running'
    ? `${head} This machine's bot is not running, so it applies the module when it next starts normally.`
    : `${head} This machine's bot is in maintenance, so it applies the module when maintenance ends.`;
}

/** T8 (decisions 61 and 70): no answer to `module:apply` or `module:apply-all` within its bound, or the bot stopped before it answered. */
export function unansweredApplyText(operation: ModuleOperation, module: string, version: string, why: 'no-answer' | 'stopped', minutes: number): string {
  const done = operation === 'install' ? 'installed' : 'updated';
  if (operation === 'uninstall') {
    return why === 'no-answer'
      ? `${module} was uninstalled, but can't confirm whether this machine removed its files: the bot did not answer within ${minutes} minutes. If it did not, its next pass removes them.`
      : `${module} was uninstalled, but can't confirm whether this machine removed its files: the bot stopped before it answered. If it did not, it removes them when it next starts normally.`;
  }
  return why === 'no-answer'
    ? `${module} ${version} was ${done}, but can't confirm whether it loaded on this machine: the bot did not answer within ${minutes} minutes. The list from smdb appstore installed names this machine if the module fails to load here.`
    : `${module} ${version} was ${done}, but can't confirm whether this machine applied it: the bot stopped before it answered. If it did not, it tries the version again when it next starts normally.`;
}

/** What the web UI's install job answers after `module:apply` (decisions 44 and 61, C16): the text for any outcome but 'applied'. */
export interface ModuleApplyAnswer {
  outcome: ApplyResult['outcome'] | 'not-running' | 'maintenance' | 'stopped-serving' | 'no-answer' | 'stopped';
  loaded: boolean;
  error: string | null;
  text: string | null;
  /** An uninstall whose unload failed in the bot: its error (the module runs until a restart). */
  unloadFailed?: string;
  /** The version loaded without some of its files, or with a change that waits for a restart: which and why. */
  note?: string;
}

/**
 * Deletes a staged module folder the bot child no longer needs. The publish landed, so a delete that fails is logged and
 * the answer stands.
 */
export function dropStagedFolder(staged: string): void {
  try {
    fs.rmSync(staged, { recursive: true, force: true });
  } catch (error) {
    console.error(`[BotManager] Could not delete the staged folder ${staged}: ${error instanceof Error ? error.message : String(error)}`);
  }
}

/** A row op the land-or-cancel dropped with no cause: none of it was sent (decision 42's A11). */
const ROW_NOT_SENT = "it was not sent before the web panel released the data files' lock";

/** Decision 31's bound on the store docs' pass: its rows are read on the reader pool, 10 s. */
const STORE_DOCS_PASS_MS = 10_000;

/** Decision 31's 503 when the store docs' pass did not get the database's answer. */
export const storeDocsUnreadText = (cause: string): string => noRetryText(cause, "the App Store's files", 'nothing was changed')
  ?? `Can't reach the database to read the App Store's files (${cause}); nothing was changed. Try again in a moment.`;
/** The store docs' pass could not write this machine's store record. */
const storeDocsLocalText = (cause: string): string =>
  `This machine could not write its copy of the App Store's files (${cause}), so nothing was changed. Check this machine's disk, then try again.`;

interface LocalEntry {
  label: string;
  provider: boolean;
  /** A web UI op of its own (a take's final pass, a restore): no reconcile, no land-or-cancel; run answers itself. */
  raw?: true;
  run: () => Promise<any>;
  /** Routes the request again: the answer of an op taken out of the chain before it started. */
  again: () => Promise<any>;
  resolve: (answer: any) => void;
}

/**
 * A read hop the child never answered (a timeout, its exit). A read changes
 * nothing, so its answer never carries the write hops' 'may still complete'.
 */
function readNoAnswer(error: unknown): { ok: false; code: 'no-answer'; cause: 'timeout' | 'stopped' | 'failed'; error: string } {
  const reason = error instanceof Error ? error.message : String(error);
  const cause = reason.startsWith('IPC request timed out') ? 'timeout' : /^bot process (exited|was stopped) before replying$/.test(reason) ? 'stopped' : 'failed';
  console.warn(`[BotManager] A data read got no answer from the bot (${cause === 'timeout' ? 'timed out' : reason})`);
  return { ok: false, code: 'no-answer', cause, error: cause === 'failed' ? reason : 'the bot did not answer the read' };
}

/** What the maintenance hook answers about the changes the bot process held: saved, not saved, or unknown (null). */
export interface MaintenanceSaveResult {
  saved: boolean | null;
  unsavedGuilds?: number;
  unsavedFiles?: number;
  /** Guilds holding a save the database did not answer, which may have landed (NB13 decision 6). */
  unansweredGuilds?: number;
  /** Files holding lines or whole files the disk did not confirm. */
  unconfirmedFiles?: number;
  /** Guilds waiting to be re-saved on the bot's main database (NB5 decision 12); only above 0. */
  resaveGuilds?: number;
  /** Shared keys holding a save the database did not answer, which may have landed (NB6 C6); only above 0. */
  unansweredFiles?: number;
  note?: string;
}

type ChildHeld = { unsavedGuilds: number; unsavedFiles: number; unansweredGuilds: number; resaveGuilds?: number; unansweredFiles?: number };

/**
 * The held counts of a maintenance:mode report, kept while the mode is 'held'; unansweredGuilds is 0 when absent, and
 * resaveGuilds (NB5 C3) and unansweredFiles (NB6 C6) are kept only above 0.
 */
export function childHeldOf(mode: unknown, held: any): ChildHeld | null {
  if (mode !== 'held' || !held || typeof held.unsavedGuilds !== 'number' || typeof held.unsavedFiles !== 'number') return null;
  return {
    unsavedGuilds: held.unsavedGuilds, unsavedFiles: held.unsavedFiles, unansweredGuilds: typeof held.unansweredGuilds === 'number' ? held.unansweredGuilds : 0,
    ...(typeof held.resaveGuilds === 'number' && held.resaveGuilds > 0 ? { resaveGuilds: held.resaveGuilds } : {}),
    ...(typeof held.unansweredFiles === 'number' && held.unansweredFiles > 0 ? { unansweredFiles: held.unansweredFiles } : {}),
  };
}

/** The addresses hook's answer (NB5 decision 22). */
export interface AddressesAnswer {
  status: number;
  body: Record<string, unknown>;
}

/** How long the addresses hook waits for the bot process's ack; tests shorten it. */
export const addressesTiming = { ackMs: 5_000 };
export const LATE_ADDRESSES_LINE = '[WebUI] The bot process took the address list after the hook answered; later bot processes start with it';

const countOf = (value: unknown): number => Number(value) || 0;

/** What the hook 'running' answers about the restart: asked for, not needed, or unknown (null). */
export interface MaintenanceLeaveResult {
  restarting: boolean | null;
  note: string;
  stays?: 'order' | 'login' | 'file';
  unread?: string;
  starting?: true;
}

const STAYS_NOTES: Record<'order' | 'login' | 'file', string> = {
  order: 'The bot stays in maintenance: the main database holds a maintenance order. It leaves when that order ends.',
  login: 'The bot stays in maintenance: the main database refuses its login. It leaves once the login is accepted and no maintenance order holds it.',
  file: 'The bot stays in maintenance: its saved maintenance state still says maintenance. It leaves once that state says running.',
};

export interface BotStartResult {
  success: boolean;
  reason?: string;
  error?: string;
  /** The child started and waits for this holder of the data files' lock. */
  waitingFor?: { role: string | null; pid: number };
  /** The child started and waits for /data to take writes. */
  cannotLock?: string;
  /** The child started and cannot read the data files' lock to tell who holds it. */
  cannotRead?: string;
  /** The child started and waits before it opens the data files (any of the three above, or a holder it cannot name). */
  waiting?: boolean;
}

export interface BotStatus {
  running: boolean;
  uptime: number;
  processId?: number;
  crashed: boolean;
  // What the bot process reported: running, maintenance, login-refused, outage, or held (changes it cannot save keep it from restarting).
  mode?: string;
  held?: { unsavedGuilds: number; unsavedFiles: number };
  // The data migration running in the web UI process, or null.
  migration: RunningMigration | null;
  // What the bot process waits for before it opens the data files, or null.
  dataFiles?: { waitingFor: { role: string | null; pid: number } } | { cannotLock: string } | { cannotRead: string } | null;
  // NB8: the standing backup alert from state.json, and whether a restore is running or did not finish.
  backups: { alert: { case: 'snapshot-failed' | 'test-failed'; text: string } | null; restoring: boolean | 'unknown' };
}

export interface LogsResponse {
  current: string[];
  crash?: string[];
  crashed: boolean;
}

/**
 * Manages the Discord bot as a child process
 * Handles lifecycle (start, restart, shutdown) and log collection
 */
/** NB8: getStatus().backups, read in the caller's turn; no alert while state.json cannot be read. */
function backupsStatus(): BotStatus['backups'] {
  const gate = restoreGate();
  const { state, cause } = readState();
  let alert: BotStatus['backups']['alert'] = null;
  if (cause === null) {
    for (const key of ['snapshot-failed', 'test-failed'] as const) {
      const standing = state.alerts?.[key];
      if (standing && typeof standing.text === 'string') {
        alert = { case: key, text: standing.text };
        break;
      }
    }
  }
  return { alert, restoring: gate.state === 'clear' ? false : gate.state === 'unknown' ? 'unknown' : true };
}

/** The bot's entry: dist in production, the TypeScript source under ts-node in development. */
function botEntry(): { entry: string; isProd: boolean } {
  const isProd = process.env.NODE_ENV !== 'development';
  const entry = isProd
    ? path.join(__dirname, '..', 'bot', 'index.js') // dist/bot/index.js
    : path.join(__dirname, '..', 'bot', 'index.ts'); // src/bot/index.ts
  return { entry, isProd };
}

/** A bot process forked as start() forks it, with the env given on top. */
function forkBot(credentials: BotCredentials, extra: Record<string, string>): ChildProcess {
  const { entry, isProd } = botEntry();
  return fork(entry, [], {
    env: { ...process.env, ...credentials, BOT_PROCESS_ROLE: 'bot', [STDERR_MARKS_ENV]: '1', ...(hookListInUse() !== null ? { DATA_BACKEND_URL: hookListInUse()! } : {}), ...extra },
    silent: true, // Capture stdout/stderr
    execArgv: isProd ? [] : ['-r', 'ts-node/register'] // Use ts-node in development
  });
}

/**
 * T22 (NB19 D9): the 'disk' reply when a named result or an unsure ticket carries a folder sync kind, one clause per
 * file; null when none carries one, so the reply keeps its text.
 */
function diskClauses(named: CancelOutcome[], unsure: FileTicket[]): string | null {
  const byFile = new Map<string, { what?: 'lines' | 'whole'; kind?: SyncKind; dir?: string; errno: string | null }>();
  for (const r of named) {
    const name = path.basename(r.path);
    if (!byFile.has(name) || (r.outcome === 'unconfirmed' && r.kind)) byFile.set(name, r.outcome === 'unconfirmed' ? r : { errno: r.outcome === 'cancelled' ? r.errno : null });
  }
  for (const t of unsure) {
    const name = path.basename(t.path);
    const failure = fileTicketFailure(t);
    if (!byFile.has(name) || failure?.kind) byFile.set(name, failure ?? { errno: null });
  }
  const files = [...byFile];
  if (!files.some(([, f]) => f.kind)) return null;
  const clauses = files.map(([name, f]) => {
    if (!f.kind) return `the disk did not confirm the write of ${name} (${f.errno ?? 'no error code'})`;
    const { why } = syncWords(f.kind, f.dir!, f.errno ?? 'no error code');
    return f.what === 'lines' ? `the lines of ${name} are in the file and synced, but ${why}` : `${name} is written, but ${why}`;
  });
  const next = files.some(([, f]) => f.kind === 'sync' || f.kind === 'earlier')
    ? 'Check the disk, then restart the machine, then reload to check before you try again.'
    : files.some(([, f]) => !f.kind)
      ? 'Check the disk, then reload to check before you try again.'
      : 'Reload to check before you try again.';
  return `Can't confirm whether your change was saved: ${clauses.join('; ')}. ${next}`;
}

export class BotManager {
  private botProcess: ChildProcess | null = null;
  private logs: string[] = []; // Circular buffer (10k lines)
  private crashLogs: string[] = []; // Saved on crash
  private readonly MAX_LOGS = 10000;
  private botStartTime: number = 0;
  private crashed: boolean = false;
  private crashRestarts = 0;
  private startingAfterCrash = false;
  private stopRequested = false;
  private crashRestartTimer: NodeJS.Timeout | null = null;
  private stoppingRestart: { result: Promise<BotStartResult>; stopping: () => boolean } | null = null;
  private stopsRequested = 0;
  private exiting = false;
  private wsManager: WebSocketManager | null = null;
  private operationInProgress: boolean = false; // Prevents race conditions
  // Settles once a rollback that began to replace files has ended; null while none does.
  private rollbackFiles: Promise<void> | null = null;
  // A rollback began to remove the build this container was started with.
  private buildRolledBack = false;
  private exitStop: Promise<void> | null = null;
  private safeMode: boolean = false;
  private safetyManager = getSafetyManager();
  private cleanupRun: { running: boolean; startedAt: number; finishedAt?: number; success?: boolean; error?: string; note?: string } | null = null;
  // Reject callbacks of in-flight IPC requests, so a child exit settles them
  // immediately instead of leaving callers hanging until their timeout.
  private pendingIpcRejects = new Set<(err: Error) => void>();
  // Web-UI listener control, wired by startWebUI; lets the access-log channel's
  // Discord buttons / the /webui command stop and restart the HTTP listener.
  private webuiControl: { stop: () => void; start: () => void } | null = null;
  // What the current child reported: serving, in maintenance, refused by its database, or off Discord for an outage.
  private childMode: string = 'running';
  // The data migration in this process (NB3): while it runs, a start that would serve data is refused.
  private migrationLock: RunningMigration | null = null;
  // A crash restart refused under the migration lock, run once when the lock is released.
  private crashRestartDeferred = false;
  private restartStartDeferred: { stops: number } | null = null;
  // The current child booted in maintenance mode (its boot flag), kept for that child's life.
  private childMaintenanceBoot = false;
  // The current child has said what it booted as: a maintenance:mode message, its first data:store, or its own login line.
  private childModeReported = false;
  // The current child has sent data:store since it started (NB5 decision 17).
  private childStoreReported = false;
  private childLoggedIn = false;
  // NB5 decision 22: the newest data:addresses sent, and the hook calls waiting for their ack.
  private addressesSeq = 0;
  private newestAddresses: { id: string; url: string; answered: boolean } | null = null;
  private addressesWaiters = new Map<string, (ack: { accepted: boolean; error?: string }) => void>();
  // NB5 decisions 16 and 23: owner channel setting writes in flight, which a migration's S3 waits out.
  private ownerChannelWrites = 0;
  // The current child's answer to the last maintenance:enter, or null when none was asked of it.
  private childEnterAnswer: MaintenanceSaveResult | null = null;
  // The last child forked and whether its exit was seen; shutdown drops the handle of a child that outlives SIGKILL.
  private lastChild: ChildProcess | null = null;
  private lastChildExited = true;
  // A restart the child or the maintenance hook asked for while another operation held the lock.
  private queuedRestart: Promise<BotStartResult> | null = null;
  private queuedRestartChild: ChildProcess | null = null;
  private childHeld: ChildHeld | null = null;
  // Where the current child stands with the data files (its data:writer reports).
  private childStage: ChildStage = 'none';
  private childWaitHolder: { role: string | null; pid: number } | null = null;
  private childWaitCause: string | null = null;
  private childWaitReadCause: string | null = null;
  private childDeposedHolder: { role: string | null; pid: number } | null = null;
  private stageWaiters: Array<{ stage: 'shared' | 'guild'; child: ChildProcess; resolve: () => void; reject: (error: Error) => void }> = [];
  // The stop BotManager sent the current child: a stop, or the stop of a restart.
  private stopKind: 'stop' | 'restart' | null = null;
  private stoppedBy: 'operator' | 'restore' | 'rollback' = 'operator';
  // Every child this web UI forked whose exit it has not seen.
  private unexitedChildren = new Map<number, ChildProcess>();
  // NB8 G1 and F2: every child this web UI forked until its exit and its channel's close; the value is its exit seen.
  private openChildren = new Map<ChildProcess, boolean>();
  // What managerReport() reads: the current child's states, and how the last starts went.
  private childStates = new ChildStates();
  private firstStartAnswered: boolean;
  private startError: string | null = null;
  private automaticStartsUsedUp = false;
  private customFiles: string | null | undefined;
  // The cancel of each bot process's 60 s timer, which starts once the process opened its data files.
  private healthTimers = new Map<ChildProcess, () => void>();
  // The local chain: the web UI's own changes while no child runs, one at a time under the writer lock.
  private chainQueue: LocalEntry[] = [];
  private chainCurrent: { entry: LocalEntry; done: Promise<void> } | null = null;
  private chainHolds = false;
  /** NB6 decision 16: the reconcile answered since the chain's last take of the writer lock. */
  private chainReconciled = false;
  private chainDeposed: LockHolder | null = null;
  // NB9: the reshard's second bot process, the child handing over to it, and the attempt of the last fork.
  private standby: StandbyChild | null = null;
  private retiring: { child: ChildProcess; attempt: string | null; stops: number } | null = null;
  private forkedFor: string | null = null;
  // NB9 65: the last exit nobody asked for while a standby lived.
  private overlapEnded: { attempt: string; code: number | null; signal: string | null } | null = null;
  private memoryReading: (MemoryReading & { arrivedMs: number }) | null = null;
  private retireHeldLogged = new Set<string>();
  // NB9 16: the last identify grant per bucket, across every child.
  private identifyGrants = new Map<number, number>();

  /** Wire the web-UI listener stop/start hooks (owned by startWebUI). */
  setWebUiControl(control: { stop: () => void; start: () => void }): void {
    this.webuiControl = control;
  }

  constructor(safeMode: boolean = false) {
    this.safeMode = safeMode;
    // In safe mode nothing starts the bot by itself.
    this.firstStartAnswered = safeMode;
    onDeposed(holder => this.chainWasDeposed(holder));
    // NB6 decision 7: on a Postgres bot this process's row ops go out on short-lived sessions of its own.
    useWebuiSessions({
      target: webuiWriteTarget,
      commitCheck: webuiCommitCheck,
      select: (text, values, boundMs) => getWebuiDataReader().sharedSelect(text, values, boundMs),
      tag: () => {
        const resolved = resolveWebuiDatabase();
        return 'entry' in resolved ? resolved.tag : null;
      },
    });
    if (safeMode) {
      console.log('[BotManager] Initialized in SAFE MODE - bot auto-start disabled');
    }
  }

  /**
   * Set WebSocket manager for real-time updates
   */
  public setWebSocketManager(wsManager: WebSocketManager): void {
    this.wsManager = wsManager;
    console.log('[BotManager] WebSocket manager attached');
  }

  /**
   * Emit event to WebSocket clients with data sanitization
   */
  private emitEvent(type: WSEvent, data: unknown): void {
    if (!this.wsManager) return;

    // Sanitize data before broadcasting
    const sanitizedData = this.sanitizeEventData(data);
    this.wsManager.broadcast(type, sanitizedData);
  }

  /**
   * Sanitize event data to prevent injection and remove sensitive information
   * @param data - Event data to sanitize
   * @returns Sanitized event data safe for broadcasting
   */
  private sanitizeEventData(data: unknown): WSEventData {
    if (data === null || data === undefined) {
      return {} as WSEventData;
    }

    if (typeof data !== 'object') {
      return data as WSEventData;
    }

    // Create shallow copy and remove sensitive fields
    const sanitized = { ...data } as Record<string, unknown>;

    // Remove sensitive fields that should never be broadcast
    const sensitiveFields = [
      'token',
      'password',
      'secret',
      'apiKey',
      'api_key',
      'privateKey',
      'private_key',
      'credential',
      'auth',
      'authorization'
    ];

    sensitiveFields.forEach(field => {
      delete sanitized[field];
    });

    // Type assertion through unknown for flexibility with runtime data
    return sanitized as unknown as WSEventData;
  }

  /**
   * Emit panel update to all WebSocket clients
   * Called when bot process sends panel:live_update IPC message
   */
  emitPanelUpdate(data: {
    panelId: string;
    guildId: string | null;
    sessionId: string | null;
    response: any;
    servedBy?: string;
  }): number {
    if (!this.wsManager) {
      return 0;
    }

    return this.wsManager.broadcast('panel:updated', {
      panelId: data.panelId,
      guildId: data.guildId,
      sessionId: data.sessionId,
      panel: data.response,
      ...(data.servedBy ? { servedBy: data.servedBy } : {}),
      timestamp: new Date().toISOString()
    });
  }

  /** NB15 decision 15: a remote panel's live state for this web UI's clients. */
  emitPanelLiveStatus(data: { guildId: string; panelId: string; live: boolean; reason: string | null; checking?: true }): void {
    this.wsManager?.broadcast('panel:live_status', data as unknown as WSEventData);
  }

  /**
   * NB15 decision 3: tells the bot process whether this machine's member web panel is on; sent at the child's guild
   * report and after every credentials save.
   */
  sendGuildWebUiSetting(): void {
    const child = this.isRunning() ? this.botProcess : null;
    if (!child) return;
    try {
      child.send({ type: 'control:guild-webui', data: { enabled: isGuildWebUIEnabled() } });
    } catch (error) {
      console.warn(`[BotManager] Could not tell the bot whether the member web panel is on: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  /**
   * Start the bot process
   */
  async start(opts: { restoreOp?: RestoreOp; after?: 'crash' | 'restart' } = {}): Promise<BotStartResult> {
    try {
      const result = await this.startChild(opts);
      if (result.reason !== 'already_running' && result.reason !== 'operation_in_progress') this.startError = result.success ? null : result.error ?? null;
      return result;
    } finally {
      this.firstStartAnswered = true;
    }
  }

  private async startChild(opts: { restoreOp?: RestoreOp; after?: 'crash' | 'restart' }): Promise<BotStartResult> {
    // The process is exiting: a child started now would outlive it.
    if (this.exiting) {
      return { success: false, reason: 'exiting', error: 'The process is exiting' };
    }

    // NB8 decisions 47, 56 and 65: the restore gate; an automatic start refused during a POST's op marks it stopped.
    const gate = restoreGate(opts.restoreOp);
    if (gate.state !== 'clear') {
      const op = restoreOp();
      if (opts.after && op?.kind === 'restore' && !op.stopped) {
        op.stopped = true;
        console.warn(stoppedDuringRestoreLine(op.name ?? 'the backup'));
      }
      return { success: false, reason: 'restoring', error: gateStartText(gate) };
    }

    if (this.migrationBlocksStart()) {
      return { success: false, reason: 'migration_running', error: MIGRATION_RUNNING };
    }

    // Check if another operation is in progress
    const rollback = rollbackRefusal();
    if (this.operationInProgress || rollback) {
      return {
        success: false,
        reason: 'operation_in_progress',
        error: rollback ?? 'Another operation is in progress'
      };
    }

    if (this.buildRolledBack) return { success: false, reason: 'container_restart_needed', error: ROLLBACK_RESTART_TEXT };

    // Check if bot is already running
    if (this.isRunning()) {
      return {
        success: false,
        reason: 'already_running',
        error: 'Bot is already running'
      };
    }

    // Lock operations
    this.operationInProgress = true;
    // An operator's start begins a fresh count of automatic ones.
    if (!this.startingAfterCrash) this.crashRestarts = 0;

    // Load and validate credentials
    const credentials = loadCredentials();
    const validation = validateCredentials(credentials);

    if (!validation.isValid) {
      console.log('[BotManager] Credentials not set, bot in standby');
      this.operationInProgress = false; // Release lock
      return {
        success: false,
        reason: 'credentials_missing',
        error: validation.reason
      };
    }

    if (!this.startingAfterCrash && this.crashRestartTimer) {
      clearTimeout(this.crashRestartTimer);
      this.crashRestartTimer = null;
      console.log('[BotManager] The automatic start after the crash was called off: the bot is being started now');
    }

    console.log(`[BotManager] Starting bot from: ${botEntry().entry}`);

    try {
      // Fork bot process with credentials. BOT_PROCESS_ROLE marks the child
      // so code that must run in exactly one process (e.g. payment-provider
      // tick loops) can tell which side it's on.
      const child = forkBot(credentials, {});
      if (typeof child.pid === 'number') this.unexitedChildren.set(child.pid, child);
      this.attachChild(child);
      this.adoptAsCurrent(child);
      this.pushMemory(child);

      // Wait a bit to see if bot starts successfully
      await this.waitForBotReady(5000);

      if (!this.isRunning()) {
        return {
          success: false,
          reason: 'startup_failed',
          error: 'Bot process failed to start'
        };
      }

      const waiting = this.waitingReport(child);
      if (waiting) {
        const what = waiting.cause
          ? `waits for the data disk to take writes (${waiting.cause})`
          : waiting.readCause
            ? `cannot tell which process holds the data files (${waiting.readCause})`
            : `waits for ${waiting.holder ? `${holderWords({ role: waiting.holder.role ?? undefined })} (pid ${waiting.holder.pid})` : 'another process'} to release the data files`;
        console.log(`[BotManager] The bot process started and ${what}`);
        this.emitEvent('bot:status', this.getStatus());
        return {
          success: true,
          waiting: true,
          ...(waiting.holder ? { waitingFor: { ...waiting.holder } } : {}),
          ...(waiting.cause ? { cannotLock: waiting.cause } : {}),
          ...(waiting.readCause ? { cannotRead: waiting.readCause } : {}),
        };
      }
      console.log('[BotManager] Bot started successfully');
      this.emitEvent('bot:startup', this.getStatus());
      return { success: true };

    } catch (error) {
      const errorMessage = error instanceof Error ? error.message : 'Unknown error';
      console.error('[BotManager] Error starting bot:', errorMessage);
      return {
        success: false,
        reason: 'exception',
        error: errorMessage
      };
    } finally {
      // Release operation lock
      this.operationInProgress = false;
    }
  }

  /** NB9 39 and C6: every field that describes the current child, set when a child becomes current. */
  private adoptAsCurrent(child: ChildProcess): void {
    this.botProcess = child;
    this.childMode = 'running';
    this.childHeld = null;
    this.childMaintenanceBoot = false;
    this.childModeReported = false;
    this.childStoreReported = false;
    this.childLoggedIn = false;
    this.childEnterAnswer = null;
    this.childStage = 'none';
    this.childStates = new ChildStates();
    this.automaticStartsUsedUp = false;
    this.childWaitHolder = null;
    this.childWaitCause = null;
    this.childWaitReadCause = null;
    this.childDeposedHolder = null;
    this.stopKind = null;
    this.lastChild = child;
    this.lastChildExited = false;
    this.retireHeldLogged.clear();
    // Ops queued in the local chain that have not started are routed again: the child waits for the one in progress.
    this.rerouteQueued();
    // A new child serves no store until it reports one.
    noteWebuiChild('started');
    this.botStartTime = Date.now();
    this.crashed = false;
    this.stopRequested = false;
  }

  /** NB9 26 and 40: one wiring per child; each event is decided by what the child is when it arrives. */
  private attachChild(child: ChildProcess): void {
    this.openChildren.set(child, false);
    const closeIfDone = () => {
      if (this.openChildren.get(child) === true && child.connected !== true) this.openChildren.delete(child);
    };
    child.on('disconnect', closeIfDone);
    child.stdout?.on('data', (data: Buffer) => {
      const text = data.toString();
      const logLine = this.standby?.child === child ? `[Standby] ${text}` : text;
      this.addLog(logLine);
      if (this.botProcess === child && text.includes('Logged in as')) {
        this.childLoggedIn = true;
        this.childModeReported = true;
      }
      process.stdout.write(`[Bot] ${logLine}`); // Also write to parent stdout for Docker logs
    });

    const runsOf = stderrRuns();
    child.stderr?.on('data', (data: Buffer) => {
      for (const { level, text } of runsOf(data.toString())) {
        const logLine = `${this.standby?.child === child ? '[Standby] ' : ''}[${level}] ${text}`;
        this.addLog(logLine);
        process.stderr.write(`[Bot] ${logLine}`); // Also write to parent stderr for Docker logs
      }
    });

    child.on('exit', (code, signal) => {
      this.endHealthTimer(child);
      if (this.openChildren.has(child)) this.openChildren.set(child, true);
      closeIfDone();
      if (this.lastChild === child) this.lastChildExited = true;
      if (typeof child.pid === 'number' && this.unexitedChildren.get(child.pid) === child) this.unexitedChildren.delete(child.pid);
      this.failStageWaiters(child);
      if (this.retiring?.child === child) {
        if (this.botProcess === child) {
          console.log(`[BotManager] Bot exited with code: ${code}, signal: ${signal}`);
          this.currentChildGone('bot process exited before replying');
        }
        this.promote(false);
        return;
      }
      if (this.botProcess === child) {
        this.botProcessExit(code, signal);
        return;
      }
      if (this.standby?.child === child) {
        this.standbyExit(code, signal);
        return;
      }
      // A child still draining when its shutdown moved the handle on exits
      // later; that exit is not its successor's.
      console.log(`[BotManager] A previous bot child exited with code: ${code}, signal: ${signal}`);
    });

    child.on('error', (error) => {
      console.error('[BotManager] Bot process error:', error);
      this.addLog(`[BotManager] Process error: ${error.message}`);
      // A spawn that failed emits 'error' with no 'exit' after it.
      if (childGone(child) && this.openChildren.has(child)) {
        this.openChildren.set(child, true);
        closeIfDone();
      }
    });

    child.on('message', (message: any) => {
      if (!message || typeof message !== 'object') return;
      if (message.type === 'disk:folder-sync-failed') {
        const data = message.data;
        if (this.openChildren.has(child) && typeof data?.dir === 'string' && typeof data.errno === 'string' && typeof data.at === 'number' && Number.isFinite(data.at)) {
          noteReportedFolderSyncFailure({ dir: data.dir, errno: data.errno, at: data.at });
        }
        return;
      }
      // A draining previous child still reports; only the current one and the standby may move the manager's state.
      if (this.botProcess === child) this.botProcessMessage(child, message);
      else if (this.standby?.child === child) this.standbyMessage(child, message);
    });
  }

  private startHealthTimer(child: ChildProcess): void {
    if (this.healthTimers.has(child)) return;
    this.healthTimers.set(child, this.safetyManager.validateHealth(HEALTH_GRACE_MS, () => {
      this.clearBootSafeMode();
      console.log(`[BotManager] The bot process has run for ${HEALTH_GRACE_MS / 1000} s with its data files open; it counts as stable`);
    }));
  }

  private endHealthTimer(child: ChildProcess): void {
    this.healthTimers.get(child)?.();
    this.healthTimers.delete(child);
  }

  /** Today's tail of a current child's exit or give-up. */
  private currentChildGone(pending: string): void {
    this.botProcess = null;
    noteWebuiChild('gone');
    this.botStartTime = 0;
    this.failPendingIpc(pending);
  }

  /** NB9 40 branch (2): the current child's exit, with 65's mark and 62's crash test after NB10's code 75. */
  private botProcessExit(code: number | null, signal: NodeJS.Signals | null): void {
    console.log(`[BotManager] Bot exited with code: ${code}, signal: ${signal}`);
    this.markOverlapEnd(code, signal);

    if (code === EXIT_DEPOSED) {
      // Another process took the data files' lock: not a crash; a new child waits for the lock.
      this.crashed = false;
      let holder = this.childDeposedHolder;
      if (!holder) {
        const read = readWriterHolder();
        holder = read.kind === 'held' ? { role: read.holder.role ?? null, pid: read.holder.pid } : null;
      }
      console.warn(holder
        ? `[BotManager] The bot process stopped: ${holderWords({ role: holder.role ?? undefined })} (pid ${holder.pid}) took the data files' lock`
        : "[BotManager] The bot process stopped: another process took the data files' lock");
      if (this.stopRequested) {
        console.log('[BotManager] The exit followed a requested stop; not starting the bot again');
      } else {
        this.crashRestartTimer = setTimeout(() => {
          this.crashRestartTimer = null;
          this.runCrashRestart();
        }, CRASH_RESTART_DELAY_MS).unref();
      }
    } else if (code !== 0 && !(code === null && this.stopRequested)) {
      // Bot crashed! A kill by a signal with no stop asked since the child's adoption is one too (NB9 62).
      this.crashed = true;
      this.crashLogs = [...this.logs];
      this.addLog(code === null ? `\n${b15Line(signal)}\n` : `\n[BotManager] BOT CRASHED - Exit code: ${code}\n`);

      // Record crash to safety manager
      this.safetyManager.recordCrash(code, signal, this.crashLogs);

      this.emitEvent('bot:crash', { code, signal, logs: this.crashLogs });
      // A child that stays down is a dead bot behind a container
      // that still reads running.
      if (this.botStartTime > 0 && Date.now() - this.botStartTime >= CRASH_STABLE_UPTIME_MS) this.crashRestarts = 0;
      if (this.stopRequested) {
        console.log('[BotManager] The exit followed a requested stop; not starting the bot again');
      } else if (this.isInSafeMode()) {
        console.error('[BotManager] Safe mode: the bot stays down after this crash');
      } else if (this.crashRestarts >= CRASH_RESTARTS_MAX) {
        this.automaticStartsUsedUp = true;
        console.error(`[BotManager] The bot stays down: ${this.crashRestarts} automatic starts in a row ended in a crash before ${CRASH_STABLE_UPTIME_MS / 60_000} minutes of uptime; start it by hand`);
      } else {
        this.crashRestarts += 1;
        console.warn(`[BotManager] Starting the bot again in ${CRASH_RESTART_DELAY_MS / 1000}s (automatic start ${this.crashRestarts} of ${CRASH_RESTARTS_MAX})`);
        this.crashRestartTimer = setTimeout(() => {
          this.crashRestartTimer = null;
          this.runCrashRestart();
        }, CRASH_RESTART_DELAY_MS).unref();
      }
    } else {
      // Clean exit
      this.crashed = false;
      this.crashLogs = [];
    }

    this.currentChildGone('bot process exited before replying');
    this.emitEvent('bot:status', this.getStatus());
  }

  /**
   * NB9 18 and 65: the current child exited with no retire, so its standby stops; an exit nobody asked for (no stop
   * since its adoption, code not 75) while that standby lives marks its attempt.
   */
  private markOverlapEnd(code: number | null, signal: NodeJS.Signals | null): void {
    const standby = this.standby;
    if (!standby || childGone(standby.child)) return;
    if (!this.stopRequested && code !== EXIT_DEPOSED) this.overlapEnded = { attempt: standby.attempt, code, signal };
    this.stopStandby('the bot process exited');
  }

  /** The current child's messages. */
  private botProcessMessage(child: ChildProcess, message: any): void {
    if (message.type === 'control:reshard-standby') {
      this.standbyAsk(child, message.data);
    } else if (message.type === 'control:reshard-retire') {
      this.retireAsk(child, message.data);
    } else if (message.type === 'identify:slot') {
      this.identifySlot(child, message.data);
    } else if (message.type === 'reshard:standby-stopping') {
      // NB9 30: the asker is the bot process now, so it was promoted.
      this.sendTo(child, { type: 'reshard:standby-stop-answer', data: { promoted: true } });
    } else if (message.type === 'data:writer') {
      this.noteWriterStage(child, message.data);
    } else if (message.type === 'discord:state') {
      const state = discordStateOf(message.data);
      if (state) this.childStates.note(state, monoMs());
    } else if (message.type === 'panel:live_update') {
      this.emitPanelUpdate(message.data);
    } else if (message.type === 'metrics:snapshot') {
      if (this.wsManager) {
        this.wsManager.broadcast('bot:metrics:snapshot', message.data);
      }
    } else if (message.type === 'fleet:status') {
      if (this.wsManager) {
        this.wsManager.broadcast('bot:fleet:status', message.data);
      }
    } else if (message.type === 'data:store') {
      // The parent's reader follows the store the child serves, never only
      // the node's own /data/.env.
      const data = message.data ?? {};
      setWebuiDataStoreUrl({
        url: typeof data.url === 'string' ? data.url : null,
        ...(data.choosing === true ? { choosing: true as const } : {}),
        ...(data.held === true ? { held: true as const } : {}),
        ...(typeof data.reason === 'string' ? { reason: data.reason } : {}),
        ...(typeof data.tag === 'string' ? { tag: data.tag } : {}),
      });
      this.childModeReported = true;
      this.childStoreReported = true;
    } else if (message.type === 'data:addresses-ack') {
      this.noteAddressesAck(message.data);
    } else if (message.type === 'maintenance:mode') {
      if (typeof message.data?.mode === 'string') {
        if (message.data.boot === true) {
          this.childMaintenanceBoot = true;
          noteWebuiChild('maintenance-boot');
        }
        this.childModeReported = true;
        this.childMode = message.data.mode;
        this.childHeld = childHeldOf(this.childMode, message.data.held);
        this.emitEvent('bot:status', this.getStatus());
      }
    } else if (message.type === 'control:restart-bot') {
      console.warn(`[BotManager] The bot process asked for a restart: ${typeof message.data?.reason === 'string' ? message.data.reason : 'no reason given'}`);
      void this.requestRestart().then(result => {
        if (!result.success) console.error(`[BotManager] The restart the bot process asked for did not happen: ${result.error ?? result.reason ?? 'unknown'}`);
      });
    } else if (message.type === 'control:shutdown-bot') {
      // Access-log channel "Shut down bot" button: stop the Discord bot child.
      console.warn('[BotManager] control:shutdown-bot received from access-log action');
      void this.shutdown(false);
    } else if (message.type === 'control:stop-webui') {
      console.warn('[BotManager] control:stop-webui received; stopping the web-UI listener (bot stays connected)');
      this.webuiControl?.stop();
    } else if (message.type === 'control:start-webui') {
      console.warn('[BotManager] control:start-webui received; restarting the web-UI listener');
      this.webuiControl?.start();
    }
  }

  private sendTo(child: ChildProcess | null, message: object): void {
    if (!child || childGone(child)) return;
    try {
      child.send(message);
    } catch { /* the child is gone; its exit settles the rest */ }
  }

  /** NB9 19: the manager's memory reading, kept with the monotonic time it arrived. */
  noteMemoryReading(reading: MemoryReading): void {
    this.memoryReading = { ...reading, arrivedMs: monoMs() };
    this.pushMemory(this.botProcess);
    if (this.standby) this.pushMemory(this.standby.child);
  }

  /** NB9 19: the larger of the time since the reading arrived and the time since its `at`, at least 0. */
  private memoryAgeMs(reading: MemoryReading & { arrivedMs: number }): number {
    const sinceAt = Date.now() - Date.parse(reading.at);
    return Math.max(monoMs() - reading.arrivedMs, Number.isFinite(sinceAt) ? sinceAt : 0, 0);
  }

  /** NB9 19 and 60: 'memory:reading' at each arrival and after each fork or promotion. */
  private pushMemory(child: ChildProcess | null): void {
    const reading = this.memoryReading;
    if (!reading) return;
    this.sendTo(child, {
      type: 'memory:reading',
      data: {
        room: reading.room, useMb: reading.useMb, freeMb: reading.freeMb,
        ...(reading.error !== undefined ? { error: reading.error } : {}),
        ageMs: this.memoryAgeMs(reading),
      },
    });
  }

  /** B2's 'memory' reason for the reading held now, or null when it shows room (NB9 18, 33, 50). */
  private memoryReason(): string | null {
    const reading = this.memoryReading;
    if (!reading) return 'the manager has sent no memory reading';
    const ageMs = this.memoryAgeMs(reading);
    if (ageMs > READING_FRESH_MS) return `the memory reading is ${Math.floor(ageMs / 60_000)} min old`;
    if (reading.room === null) return `can't confirm there is room: the manager could not take the memory reading (${reading.error ?? 'no error given'})`;
    if (reading.room === false) return `the memory reading shows no room (${reading.freeMb ?? '?'} MB free, ${reading.useMb ?? '?'} MB used)`;
    return null;
  }

  /** NB9 50 as 65 orders it: the answer to 'control:reshard-standby' from the current child. */
  private standbyAsk(child: ChildProcess, data: any): void {
    const attempt = typeof data?.attempt === 'string' && data.attempt ? data.attempt : null;
    const to = Number(data?.to);
    if (attempt === null || !Number.isSafeInteger(to) || to < 1) return;
    const living = this.standby !== null && this.standby.attempt === attempt && !childGone(this.standby.child);
    const restarting = child.killed || this.stoppingRestart !== null || this.queuedRestart !== null;
    const restoring = restoreGate().state !== 'clear';
    const answer = standbyAskVerdict({
      attempt,
      exiting: this.exiting,
      overlapEnded: this.overlapEnded,
      standbyOfAttempt: living,
      busy: restarting || this.operationInProgress || restoring,
      busyReason: restarting ? 'the bot is being stopped or restarted' : this.operationInProgress ? 'another operation is in progress' : GATE_CAUSE,
      forkedFor: this.forkedFor,
      memoryReason: this.memoryReason(),
    });
    if (answer.state === 'refused') {
      console.warn(b2Line(answer.reason));
      this.sendTo(child, { type: 'reshard:standby-state', data: { attempt, state: 'refused', kind: answer.kind, reason: answer.reason } });
      return;
    }
    if (answer.state === 'started') {
      try {
        this.forkStandby(attempt, to, data);
      } catch (error) {
        const message = error instanceof Error ? error.message : 'Unknown error';
        console.error('[BotManager] Error starting bot:', message);
        if (data?.json === true) {
          this.sendTo(child, {
            type: 'reshard:standby-state',
            data: { attempt, state: 'ended', reason: `the second bot process could not be started (${message})` },
          });
        }
        return;
      }
    }
    this.sendTo(child, { type: 'reshard:standby-state', data: { attempt, state: answer.state } });
  }

  /** NB9 7, 18 and 27: the standby forked as start() forks, with the reshard's env and its output marked. */
  private forkStandby(attempt: string, to: number, data: any): void {
    if (this.standby && !childGone(this.standby.child)) this.stopStandby('the second bot process is not the one for this reshard');
    const json = data?.json === true;
    const maxConcurrency = Number.isSafeInteger(Number(data?.maxConcurrency)) && Number(data.maxConcurrency) > 0 ? Number(data.maxConcurrency) : 1;
    const entry = typeof data?.entry === 'string' ? data.entry : '';
    const from = Number.isSafeInteger(data?.from) && data.from > 0 ? data.from : null;
    const child = forkBot(loadCredentials(), {
      SMDB_RESHARD_STANDBY: attempt,
      SMDB_RESHARD_COUNT: String(to),
      SMDB_RESHARD_INTENTS: String(Number(data?.intents) || 0),
      SMDB_RESHARD_MC: String(maxConcurrency),
      ...(!json && entry ? { SMDB_RESHARD_DB: entry } : {}),
      ...(from !== null ? { SMDB_RESHARD_FROM: String(from) } : {}),
    });
    if (typeof child.pid === 'number') this.unexitedChildren.set(child.pid, child);
    const standby: StandbyChild = {
      child, attempt, to, json, forkedAt: monoMs(), deadline: null, held: 0, ready: 0,
      abandoning: false, stopAsked: false, stopReason: null, stopKind: null, accepted: false,
    };
    this.standby = standby;
    this.forkedFor = attempt;
    this.attachChild(child);
    console.log(b1Line(to));
    this.pushMemory(child);
    if (json) {
      // NB9 15: a JSON standby not ready by U from its fork is stopped; the retire's acceptance ends the bound.
      const seconds = untilSeconds('overlap', to, maxConcurrency);
      standby.deadline = setTimeout(() => {
        standby.deadline = null;
        if (this.standby !== standby || standby.accepted || standby.stopAsked) return;
        const cause = `not every new shard was connected within ${Math.round(seconds / 60)} min`;
        this.stopStandby(cause);
        this.sendTo(this.botProcess, { type: 'reshard:standby-state', data: { attempt, state: 'ended', reason: cause } });
      }, seconds * 1000);
      standby.deadline.unref?.();
    }
  }

  /** B6: the standby is stopped through its stop handler (SIGTERM), and killed if it outlives the stop wait. */
  private stopStandby(cause: string): void {
    const standby = this.standby;
    if (!standby || standby.stopAsked || childGone(standby.child)) return;
    standby.stopAsked = true;
    if (standby.deadline) { clearTimeout(standby.deadline); standby.deadline = null; }
    console.warn(b6Line(cause));
    const { child } = standby;
    try {
      child.kill('SIGTERM');
    } catch { /* already gone */ }
    const kill = setTimeout(() => {
      if (!childGone(child)) {
        try { child.kill('SIGKILL'); } catch { /* already gone */ }
      }
    }, CHILD_STOP_WAIT_MS);
    kill.unref?.();
    child.once('exit', () => clearTimeout(kill));
  }

  /** The standby's own messages (NB9 26, 30, 15, 16). */
  private standbyMessage(child: ChildProcess, message: any): void {
    const standby = this.standby!;
    const data = message.data;
    if (message.type === 'reshard:standby-progress') {
      standby.held = Number(data?.held) || 0;
      standby.ready = Number(data?.ready) || 0;
    } else if (message.type === 'reshard:standby-ready') {
      if (standby.json) void this.askJsonRetire(standby);
    } else if (message.type === 'reshard:standby-stopping') {
      standby.abandoning = true;
      standby.stopReason = typeof data?.reason === 'string' && data.reason ? data.reason : null;
      standby.stopKind = typeof data?.kind === 'string' ? data.kind : null;
      this.sendTo(child, { type: 'reshard:standby-stop-answer', data: { promoted: false } });
    } else if (message.type === 'identify:slot') {
      this.identifySlot(child, data);
    }
  }

  /** NB9 15: a ready JSON standby; the bot process is asked to retire and answers within 5 s. */
  private async askJsonRetire(standby: StandbyChild): Promise<void> {
    if (standby.stopAsked) return;
    if (standby.deadline) { clearTimeout(standby.deadline); standby.deadline = null; }
    let accepted = false;
    let answered = false;
    try {
      const reply = await this.sendIPCMessage('reshard:retire', { attempt: standby.attempt }, RETIRE_ANSWER_MS);
      answered = true;
      accepted = reply?.accepted === true;
    } catch { /* no answer within 5 s, or the bot process is gone */ }
    if (this.standby !== standby) return;
    if (accepted) {
      standby.accepted = true;
      return;
    }
    if (!answered && !standby.stopAsked) {
      this.sendTo(this.botProcess, {
        type: 'reshard:standby-state',
        data: { attempt: standby.attempt, state: 'ended', reason: 'the bot process did not answer the retire within 5 s' },
      });
    }
    this.stopStandby('the reshard was called off');
  }

  /** NB9 40 branch (3) and 49: the standby exited before any promotion. */
  private standbyExit(code: number | null, signal: NodeJS.Signals | null): void {
    const standby = this.standby!;
    this.standby = null;
    if (standby.deadline) { clearTimeout(standby.deadline); standby.deadline = null; }
    if (standby.stopAsked) return;
    console.warn(b5Line(code, signal, standby.stopReason));
    if (standby.stopKind === 'called-off') return;
    this.sendTo(this.botProcess, {
      type: 'reshard:standby-state',
      data: { attempt: standby.attempt, state: 'ended', reason: standby.stopReason ?? `exit code ${code}, signal ${signal}` },
    });
  }

  /** NB9 26 and 53: the current child's own retire after its leave. */
  private retireAsk(child: ChildProcess, data: any): void {
    if (child.killed || this.retiring || this.exiting) return;
    const cause = this.operationInProgress
      ? 'another operation is in progress'
      : this.stoppingRestart || this.queuedRestart
        ? 'a restart is under way'
        : restoreGate().state !== 'clear' ? GATE_CAUSE : null;
    if (cause) {
      if (!this.retireHeldLogged.has(cause)) {
        this.retireHeldLogged.add(cause);
        console.warn(b8Line(cause));
      }
      return;
    }
    const attempt = typeof data?.attempt === 'string' && data.attempt ? data.attempt : null;
    this.retiring = { child, attempt, stops: this.stopsRequested + 1 };
    const standby = this.standby;
    if (standby && standby.attempt === attempt && !childGone(standby.child)) console.log(b3Line(standby.to));
    void this.shutdown(false, 'restart');
  }

  /**
   * NB9 26 and 40: at the retiring child's exit, the standby of its attempt becomes the bot process when every check
   * holds; after a give-up nothing is promoted and a new child starts.
   */
  private promote(givenUp: boolean): void {
    const retiring = this.retiring!;
    this.retiring = null;
    const standby = this.standby;
    if (this.exiting) {
      this.stopStandby('the web UI is shutting down');
      return;
    }
    if (this.stopsRequested !== retiring.stops) {
      this.stopStandby('a stop or restart was asked during the hand-over');
      return;
    }
    const usable = standby !== null && standby.attempt === retiring.attempt && !childGone(standby.child) && !standby.abandoning;
    if (givenUp || !usable) {
      if (givenUp) {
        this.stopStandby(`the old bot process did not exit ${CHILD_KILL_WAIT_MS / 1000} s after it was killed`);
        console.warn(b9Line(CHILD_KILL_WAIT_MS / 1000));
      } else {
        if (standby && standby.attempt !== retiring.attempt) this.stopStandby('the second bot process is not the one for this reshard');
        console.warn(B7_LINE);
      }
      void this.start({ after: 'restart' });
      return;
    }
    this.standby = null;
    if (standby.deadline) { clearTimeout(standby.deadline); standby.deadline = null; }
    this.adoptAsCurrent(standby.child);
    console.log(B4_LINE);
    // NB9 C7: the address list in use reaches the process before it boots; its ack changes nothing.
    const list = hookListInUse();
    if (list !== null) this.sendTo(standby.child, { type: 'data:addresses', data: { id: `addresses-${++this.addressesSeq}`, url: list } });
    this.pushMemory(standby.child);
    this.sendTo(standby.child, { type: 'reshard:promoted', data: { attempt: standby.attempt } });
    this.emitEvent('bot:status', this.getStatus());
  }

  /** NB9 16: the last grant per bucket on this process's monotonic clock, across every child; 0 is a grant. */
  private identifySlot(child: ChildProcess, data: any): void {
    const nonce = data?.nonce;
    const bucket = Number(data?.bucket);
    if (typeof nonce !== 'string' || !Number.isSafeInteger(bucket) || bucket < 0) return;
    const now = monoMs();
    const last = this.identifyGrants.get(bucket);
    let waitMs = 0;
    if (last !== undefined && now - last < IDENTIFY_SPACING_MS) waitMs = Math.ceil(last + IDENTIFY_SPACING_MS - now);
    else this.identifyGrants.set(bucket, now);
    this.sendTo(child, { type: 'identify:slot', data: { nonce, waitMs } });
  }

  /** What this child waits for before it opens the data files, while it reported `waiting`. */
  private waitingReport(child: ChildProcess): { holder: { role: string | null; pid: number } | null; cause: string | null; readCause: string | null } | null {
    if (this.botProcess !== child || this.childStage !== 'waiting') return null;
    return { holder: this.childWaitHolder, cause: this.childWaitCause, readCause: this.childWaitReadCause };
  }

  /** The process is about to exit: nothing starts the child again. */
  beginExit(): void {
    this.exiting = true;
    this.stopStandby('the web UI is shutting down');
  }

  /**
   * The process's exit: a start under way ends first, then the bot process is stopped, then a rollback that began to
   * replace files gets its time to end. Every exit of the web process waits for this, and the calls share one stop.
   */
  stopForExit(): Promise<void> {
    this.beginExit();
    this.exitStop ??= this.runExitStop();
    return this.exitStop;
  }

  private async runExitStop(): Promise<void> {
    while (this.operationInProgress) await this.sleep(RESTART_QUEUE_POLL_MS);
    await this.shutdown(false);
    if (this.rollbackFiles && !await this.within(this.rollbackFiles, ROLLBACK_EXIT_MS)) {
      console.error("[BotManager] Exiting while a rollback of the bot's files is still running, which cuts it: the folders it restores can hold files of both versions. The backup is unchanged; run the rollback again.");
    }
  }

  /** The automatic start after a crash; under the migration lock it is recorded and run once at the release. */
  private runCrashRestart(): void {
    if (this.stopRequested || this.isInSafeMode()) {
      console.log(`[BotManager] The automatic start was called off: ${this.stopRequested ? 'a stop was requested' : 'safe mode is on'}`);
      return;
    }
    if (this.migrationBlocksStart()) {
      this.crashRestartDeferred = true;
      console.warn('[BotManager] The automatic start waits: a data migration is running; it runs once the migration ends');
      return;
    }
    this.startingAfterCrash = true;
    void this.start({ after: 'crash' }).then(result => {
      if (!result.success && result.reason !== 'already_running') {
        console.error(`[BotManager] The bot did not start again after its crash: ${result.error ?? result.reason ?? 'unknown'}`);
      }
    }).finally(() => { this.startingAfterCrash = false; });
  }

  /** Under the migration lock a start would serve data unless maintenance.json says maintenance (a boot that holds no store). */
  private migrationBlocksStart(): boolean {
    return this.migrationLock !== null && readMaintenanceFile().state !== 'maintenance';
  }

  /** Takes the migration lock in one synchronous turn; false when it is held. */
  takeMigrationLock(job: RunningMigration): boolean {
    if (this.migrationLock) return false;
    this.migrationLock = { jobId: job.jobId, to: job.to };
    return true;
  }

  releaseMigrationLock(): void {
    this.migrationLock = null;
    const restart = this.restartStartDeferred;
    this.restartStartDeferred = null;
    if (restart) {
      this.crashRestartDeferred = false;
      if (this.isRunning() || this.exiting) return;
      if (this.stopsRequested !== restart.stops) {
        console.log('[BotManager] The start a restart left for after the migration was called off: a stop was requested meanwhile');
        return;
      }
      void this.start({ after: 'restart' }).then(result => {
        if (!result.success && result.reason !== 'already_running') {
          console.error(`[BotManager] The bot did not start after the migration: ${result.error ?? result.reason ?? 'unknown'}`);
        }
      });
      return;
    }
    if (!this.crashRestartDeferred) return;
    this.crashRestartDeferred = false;
    if (this.isRunning()) return;
    this.runCrashRestart();
  }

  migrationRunning(): RunningMigration | null {
    return this.migrationLock ? { ...this.migrationLock } : null;
  }

  /**
   * NB5 decisions 16 and 23 with NB8 C16: in one synchronous step, refuses while the restore gate is closed or a
   * migration holds its lock, else marks an owner channel setting write in flight. The caller ends the mark once no
   * statement of the write can still run.
   */
  ownerChannelWriteStart():
    | { ok: true; end: (afterMs?: number) => void }
    | { ok: false; running: RunningMigration }
    | { ok: false; restore: ClosedRestoreGate } {
    const restore = restoreGate();
    if (restore.state !== 'clear') return { ok: false, restore };
    const running = this.migrationRunning();
    if (running) return { ok: false, running };
    this.ownerChannelWrites += 1;
    let ended = false;
    const end = (afterMs = 0) => {
      if (ended) return;
      ended = true;
      const clear = () => { this.ownerChannelWrites -= 1; };
      if (afterMs > 0) setTimeout(clear, afterMs).unref();
      else clear();
    };
    return { ok: true, end };
  }

  /** No owner channel setting write is in flight: a migration's S3 waits for this. */
  ownerChannelWriteSettled(): boolean {
    return this.ownerChannelWrites === 0;
  }

  /** NB6 decision 39: no row op of this process waits to be stored and no web UI session's mark is set; a migration's S3 waits for this. */
  sharedWritesSettled(): boolean {
    return rowWritesSettled();
  }

  /**
   * NB5 decision 22: the addresses hook. With no bot process the list is taken at once; otherwise it is sent to the
   * bot process, whatever its stage, and taken once that process acknowledged it.
   */
  async applyAddressList(url: string): Promise<AddressesAnswer> {
    const child = this.isRunning() ? this.botProcess : null;
    if (!child) {
      acceptAddressList(url);
      return { status: 200, body: { success: true, applied: true, note: 'No bot process runs; the next one starts with these addresses.' } };
    }
    const id = `addresses-${++this.addressesSeq}`;
    const sent = { id, url, answered: false };
    this.newestAddresses = sent;
    let timer: NodeJS.Timeout | undefined;
    const ack = new Promise<{ accepted: boolean; error?: string } | null>(resolve => {
      this.addressesWaiters.set(id, resolve);
      timer = setTimeout(() => resolve(null), addressesTiming.ackMs);
    });
    try {
      child.send({ type: 'data:addresses', data: { id, url } });
    } catch (error) {
      console.warn(`[WebUI] The address list could not be sent to the bot process: ${error instanceof Error ? error.message : String(error)}`);
    }
    const answer = await ack;
    clearTimeout(timer);
    this.addressesWaiters.delete(id);
    sent.answered = true;
    if (answer === null) {
      return { status: 502, body: { success: false, unknown: true, error: "can't confirm whether the bot process took the new addresses: it did not answer within 5 s; repeat the call" } };
    }
    if (!answer.accepted) return { status: 400, body: { success: false, error: answer.error ?? 'the bot process refused the address list' } };
    return { status: 200, body: { success: true, applied: true } };
  }

  /** An ack of data:addresses: an accepted ack for the newest id makes its list the list in use, also after the answer. */
  private noteAddressesAck(data: any): void {
    const id = typeof data?.id === 'string' ? data.id : null;
    if (id === null) return;
    const accepted = data.accepted === true;
    const newest = this.newestAddresses;
    if (accepted && newest && newest.id === id) {
      acceptAddressList(newest.url);
      if (newest.answered) console.warn(LATE_ADDRESSES_LINE);
    }
    this.addressesWaiters.get(id)?.({ accepted, ...(typeof data.error === 'string' ? { error: data.error } : {}) });
  }

  /**
   * Whether a data migration may run beside the bot process: stopped with its exit seen, or booted in maintenance mode.
   * Every other state answers the refusal the operator sees.
   */
  migrationBotState(): { ok: true } | { ok: false; error: string } {
    const rollback = rollbackRefusal();
    if (rollback) return { ok: false, error: rollback };
    if (this.operationInProgress || this.stoppingRestart || this.queuedRestart) {
      return { ok: false, error: 'A start or restart of the bot is in progress; try again once it ends' };
    }
    if (!this.isRunning()) {
      if (this.lastChild && !this.lastChildExited && this.lastChild.exitCode === null && this.lastChild.signalCode === null) {
        return { ok: false, error: 'The last bot process has not exited yet; a migration beside it could miss its writes' };
      }
      return { ok: true };
    }
    if (this.childMaintenanceBoot) return { ok: true };
    if (!this.childModeReported) {
      return { ok: false, error: "The bot process is still starting; can't confirm whether it boots in maintenance; try again once it has started" };
    }
    const unsaved = (guilds: number, files: number) => `The bot holds unsaved changes (${guilds} guilds, ${files} files); a stop or restart drops them`;
    const cantConfirm = "can't confirm whether the bot holds unsaved changes; a stop or restart could drop them";
    // NB13 decision 6: unanswered saves and unconfirmed lines are named in clauses of their own, never as unsaved.
    const held = (counts: MaintenanceSaveResult | ChildHeld): string | null => {
      const guilds = countOf(counts.unsavedGuilds);
      const files = countOf(counts.unsavedFiles);
      const resave = countOf(counts.resaveGuilds);
      const apart = heldClauses({
        resaveGuilds: resave, unansweredGuilds: countOf(counts.unansweredGuilds), unansweredFiles: countOf(counts.unansweredFiles),
        unconfirmedFiles: countOf((counts as MaintenanceSaveResult).unconfirmedFiles),
      });
      if (guilds > 0 || files > 0) return apart ? `${unsaved(guilds, files)}; ${apart}` : unsaved(guilds, files);
      // NB5 C3: a guild waiting to be re-saved is a change the bot holds.
      if (resave > 0) return `The bot holds changes a stop or restart can drop: ${apart}`;
      return apart ? `can't confirm whether every change the bot held is saved: ${apart}` : null;
    };
    const answer = this.childEnterAnswer;
    switch (this.childMode) {
      case 'running':
        return { ok: false, error: 'Stop the bot first' };
      case 'maintenance':
        if (answer?.saved === true) return { ok: false, error: 'Restart the bot into maintenance first' };
        if (answer?.saved === false) return { ok: false, error: held(answer) ?? unsaved(0, 0) };
        if (answer?.saved === null) return { ok: false, error: held(answer) ?? cantConfirm };
        return { ok: false, error: cantConfirm };
      case 'held':
        if (this.childHeld) return { ok: false, error: held(this.childHeld) ?? unsaved(0, 0) };
        if (answer?.saved === false) return { ok: false, error: held(answer) ?? unsaved(0, 0) };
        return { ok: false, error: cantConfirm };
      case 'login-refused':
      case 'outage':
        return { ok: false, error: cantConfirm };
      default:
        return { ok: false, error: `The bot process is in state ${this.childMode}; stop it first` };
    }
  }

  /**
   * Restart the bot process
   */
  async restart(): Promise<BotStartResult> {
    // A restart still stopping its child is this one too: its start comes
    // after this call, so the child it boots reads what this caller staged.
    const inFlight = this.stoppingRestart;
    if (inFlight?.stopping()) return inFlight.result;

    const gate = restoreGate();
    if (gate.state !== 'clear') return { success: false, reason: 'restoring', error: this.isRunning() ? gateRestartText(gate) : gateStartText(gate) };

    if (this.migrationBlocksStart()) {
      return { success: false, reason: 'migration_running', error: MIGRATION_RUNNING };
    }

    // Check if another operation is in progress
    const rollback = rollbackRefusal();
    if (this.operationInProgress || rollback) {
      return {
        success: false,
        reason: 'operation_in_progress',
        error: rollback ?? 'Another operation is in progress'
      };
    }

    console.log('[BotManager] Restarting bot...');

    let stopping = true;
    const result = (async (): Promise<BotStartResult> => {
      let stoppedMeanwhile = false;
      let stopped = false;
      try {
        if (this.isRunning()) {
          const own = this.stopsRequested + 1;
          await this.shutdown(false, 'restart');
          stopped = !this.isRunning();
          // A stop asked for while this one drained (an operator's, the
          // container's) wins over the start.
          stoppedMeanwhile = this.stopsRequested !== own;
        }
      } finally {
        stopping = false;
      }
      if (stoppedMeanwhile) {
        console.log('[BotManager] The restart was called off by a stop requested while the bot drained');
        return { success: false, reason: 'stopped', error: 'A stop was requested while the restart waited for the bot to exit' };
      }
      const started = await this.start(stopped ? { after: 'restart' } : {});
      const op = restoreOp();
      if (stopped && !started.success && started.reason === 'restoring' && op?.kind === 'restore' && op.stopped) {
        return { success: false, reason: 'restoring', error: RESTART_DURING_RESTORE_TEXT };
      }
      if (stopped && !started.success && started.reason === 'migration_running') {
        this.restartStartDeferred = { stops: this.stopsRequested };
        if (!this.migrationLock) this.releaseMigrationLock();
        return {
          ...started,
          error: 'The bot was stopped, but a data migration started meanwhile; it is started again once the migration ends',
        };
      }
      return started;
    })();
    const flight = { result, stopping: () => stopping };
    this.stoppingRestart = flight;
    try {
      return await result;
    } finally {
      if (this.stoppingRestart === flight) this.stoppingRestart = null;
    }
  }

  /**
   * A restart asked for by the bot process: one that lands while another operation holds the lock runs once that
   * operation ends, and a request made meanwhile joins it. It is called off when the asking child was stopped or
   * replaced meanwhile.
   */
  requestRestart(): Promise<BotStartResult> {
    if (this.migrationBlocksStart()) {
      console.warn('[BotManager] The restart the bot process asked for was refused: a data migration is running');
      return Promise.resolve({ success: false, reason: 'migration_running', error: MIGRATION_RUNNING });
    }
    const gate = restoreGate();
    if (gate.state !== 'clear') {
      return Promise.resolve({ success: false, reason: 'restoring', error: this.isRunning() ? gateRestartText(gate) : gateStartText(gate) });
    }
    const child = this.botProcess;
    if (this.queuedRestart && this.queuedRestartChild === child) return this.queuedRestart;
    const before = this.queuedRestart;
    const stops = this.stopsRequested;
    let run: Promise<BotStartResult> | null = null;
    run = (async (): Promise<BotStartResult> => {
      try {
        await before?.catch(() => undefined);
        while (this.operationInProgress) await new Promise(resolve => setTimeout(resolve, RESTART_QUEUE_POLL_MS));
        if (!child || this.botProcess !== child || child.killed || this.stopsRequested !== stops) {
          console.log('[BotManager] The restart the bot process asked for was called off: that bot process was stopped or replaced meanwhile');
          return { success: false, reason: 'stopped', error: 'The bot process that asked for the restart was stopped or replaced' };
        }
        return await this.restart();
      } finally {
        if (this.queuedRestart === run) {
          this.queuedRestart = null;
          this.queuedRestartChild = null;
        }
      }
    })();
    this.queuedRestart = run;
    this.queuedRestartChild = child;
    return run;
  }

  /**
   * Shutdown the bot process
   * @param emergency If true, use SIGKILL, otherwise SIGTERM
   * @param kind A restart's stop, or a stop; a stop sent while a restart drains makes it a stop
   * @param by Who asked for it; of two stops of one process the first is named, unless it was a restart's
   */
  async shutdown(emergency: boolean = false, kind: 'stop' | 'restart' = 'stop', by: 'operator' | 'restore' | 'rollback' = 'operator'): Promise<{ killed: boolean; outcome: StopOutcome }> {
    // Check if another operation is in progress (unless emergency)
    if (!emergency && this.operationInProgress) {
      console.warn('[BotManager] Another operation is in progress, shutdown blocked');
      return { killed: false, outcome: 'blocked' };
    }

    if (!this.stopRequested || this.stopKind === 'restart') this.stoppedBy = by;
    this.cancelCrashRestart();
    this.stopsRequested += 1;
    // NB9 18: the standby stops with its bot process; during a retire promote() decides.
    if (!this.retiring || this.retiring.child !== this.botProcess) this.stopStandby(kind === 'restart' ? 'the bot is restarting' : 'the bot process stopped');
    if (!this.botProcess) {
      console.log('[BotManager] Bot is not running');
      // An earlier stop dropped the handle of a process that outlived its kill.
      return { killed: false, outcome: this.lastChild && !this.lastChildExited && !childGone(this.lastChild) ? 'still-running' : 'not-running' };
    }

    // Lock operations for emergency shutdowns
    if (emergency) {
      this.operationInProgress = true;
    }

    // A start that lands during the wait below owns a new child; this stop
    // only ever acts on the one it signalled.
    const child = this.botProcess;
    this.stopKind = kind;
    let killed = emergency;
    try {
      const signal = emergency ? 'SIGKILL' : 'SIGTERM';
      console.log(`[BotManager] Shutting down bot with ${signal}...`);
      const exited = this.exitOf(child);

      child.kill(signal);
      this.addLog(`[BotManager] Bot shutdown initiated (${signal})`);
      this.emitEvent('bot:shutdown', { signal, emergency });

      // The child drains its accepted writes before it exits; nothing may
      // start beside it until it has.
      let gone = await this.within(exited, emergency ? CHILD_KILL_WAIT_MS : CHILD_STOP_WAIT_MS);
      if (!gone && !emergency) {
        console.log('[BotManager] Bot did not exit gracefully, forcing shutdown');
        child.kill('SIGKILL');
        killed = true;
        gone = await this.within(exited, CHILD_KILL_WAIT_MS);
      }

      if (!gone) this.endHealthTimer(child);
      if (!gone && this.retiring?.child === child) {
        // NB9 40: the retiring child outlived its kill; no promotion, a new child that waits for the old one.
        if (this.botProcess === child) this.currentChildGone('bot process was stopped before replying');
        this.promote(true);
      } else if (this.botProcess === child) {
        this.botProcess = null;
        noteWebuiChild('gone');
        this.botStartTime = 0;
        // A child that outlived even its kill exits stale and settles
        // nothing, so requests still waiting on it fail here.
        this.failPendingIpc('bot process was stopped before replying');
      }
      return { killed, outcome: gone ? 'stopped' : 'still-running' };
    } finally {
      // Release lock if emergency
      if (emergency) {
        this.operationInProgress = false;
      }
    }
  }

  /**
   * NB8 decisions 27, F1 and F2: waits until every child this web UI forked has exited and closed its channel, after
   * stopping a standby; answers `running` or `channel` for what still stood at the deadline.
   */
  async awaitNoChildren(deadline: number, cause = 'a backup restore is starting'): Promise<ChildrenAnswer> {
    this.stopStandby(cause);
    for (;;) {
      if (this.openChildren.size === 0) return 'gone';
      if (Date.now() >= deadline) return [...this.openChildren.values()].some(exited => !exited) ? 'running' : 'channel';
      await this.sleep(Math.max(1, Math.min(50, deadline - Date.now())));
    }
  }

  /**
   * Stops the bot and runs fn, which replaces the bot's files, once every child this web UI forked has exited. Refuses
   * in the caller's turn while another operation is under way; no start or restart passes until fn has ended. fn calls
   * buildGoing() before it removes the build: from then on only a new start of the container can start the bot.
   */
  async runRollback<T>(fn: (buildGoing: () => void) => Promise<T>): Promise<RollbackAnswer<T>> {
    if (this.exiting) return { ran: false, exiting: true };
    const busy = this.rollbackBlockedBy();
    if (busy) return { ran: false, busy };
    const lock = takeBackupsLock('rollback');
    if (!lock.taken) return 'held' in lock ? { ran: false, busy: lock.held } : { ran: false, lockFailed: lock.failed };
    setRollbackRunning(true);
    try {
      const deadline = Date.now() + ROLLBACK_STOP_MS;
      // Unconditional: a crashed child may still be waiting on its automatic start, which the shutdown calls off.
      await this.shutdown(false, 'stop', 'rollback');
      const children = await this.awaitNoChildren(deadline, 'a rollback is starting');
      if (this.exiting) return { ran: false, exiting: true };
      if (children === 'running') return { ran: false, childLeft: true };
      const files = fn(() => { this.buildRolledBack = true; });
      this.rollbackFiles = files.then(() => undefined, () => undefined);
      return { ran: true, value: await files };
    } finally {
      this.rollbackFiles = null;
      setRollbackRunning(false);
      lock.release();
    }
  }

  /** The refusal of a backup restore and of a data migration while a rollback runs; null otherwise. */
  rollbackRefusal(): string | null {
    return rollbackRefusal();
  }

  private rollbackBlockedBy(): string | null {
    if (rollbackRefusal()) return 'Another rollback is running';
    if (storeOperationRunning()) return 'An App Store install, update or uninstall is running';
    if (backupOperationRunning()) return "A backup of the bot's files is being created or deleted";
    if (this.stoppingRestart || this.queuedRestart) return 'The bot is being restarted';
    if (this.operationInProgress) return 'The bot is being started';
    if (this.retiring) return 'The bot is handing over to its second bot process';
    if (restoreOp()) return 'A backup restore is running';
    if (this.migrationLock) return MIGRATION_RUNNING;
    return null;
  }

  /** NB8 C19: a child this web UI forked (a bot process, a standby) has not exited yet. */
  hasUnexitedChildren(): boolean {
    return this.unexitedChildren.size > 0;
  }

  /** NB8 C15: a data migration's refusal while a restore runs or did not finish, or a take runs; null otherwise. */
  backupRefusal(): string | null {
    return migrationRefusal(restoreGate(), backupWorkRunning());
  }

  /**
   * NB8 decision 19: a take in the bot process. The child's answer passes through; one that never came, or came with no
   * result, is can't confirm; a message never sent answers notSent.
   */
  async takeSnapshotVia(req: { name: string; kind: TakeKind }): Promise<TakeViaAnswer> {
    const lead = "can't confirm whether the backup was taken:";
    let answer: any;
    try {
      answer = await this.sendIPCMessage('backup:take', req, TAKE_IPC_MS);
    } catch (error) {
      const cause = noAnswerOf(error);
      if (cause === 'timeout') return { ok: false, unknown: true, error: `${lead} the bot did not answer within 12 minutes.` };
      if (cause === 'stopped') return { ok: false, unknown: true, error: `${lead} the bot stopped before answering.` };
      return { ok: false, notSent: true, error: error instanceof Error ? error.message : String(error) };
    }
    if (!answer || typeof answer !== 'object' || typeof answer.ok !== 'boolean') {
      return { ok: false, unknown: true, error: `${lead} the bot answered without a result.` };
    }
    return answer as TakeAnswer;
  }

  /**
   * Check if bot is running
   */
  isRunning(): boolean {
    // Node marks a child killed when a signal is sent; it runs until it exits.
    return this.botProcess !== null && this.botProcess.exitCode === null && this.botProcess.signalCode === null;
  }

  /** The bot process runs and serves: not in maintenance, not refused by its database, not off Discord. */
  isServingNormally(): boolean {
    return this.isRunning() && this.childMode === 'running';
  }

  /**
   * The maintenance hook's step in the bot process: it closes its gate and saves what it holds. A child that does not
   * answer (a timeout, its exit) leaves the save unknown.
   */
  async enterMaintenance(message: string): Promise<MaintenanceSaveResult> {
    if (!this.isRunning() || !this.botProcess) return { saved: true, note: 'No bot process runs, so it holds no changes.' };
    const child = this.botProcess;
    if (this.childStage === 'deposed') {
      const note = `The bot process is stopping: another process (${deposedByWords(this.childDeposedHolder)}) took the data files; can't confirm whether it holds unsaved changes`;
      console.log(`[BotManager] ${note}`);
      this.childEnterAnswer = { saved: null, note };
      return { saved: null, note };
    }
    if (!this.stageReached('shared')) {
      // The child reads maintenance.json after its take and before this report, so a child still short of it reads the file as written.
      let timer: NodeJS.Timeout | undefined;
      const reached = await Promise.race([
        this.whenStage('shared').then(() => 'reached' as const, () => 'exited' as const),
        new Promise<'timeout'>(resolve => { timer = setTimeout(() => resolve('timeout'), MAINTENANCE_IPC_TIMEOUT_MS); }),
      ]);
      clearTimeout(timer);
      if (reached !== 'reached') {
        const note = reached === 'exited'
          ? 'The bot process exited before it opened the data files, so it holds no changes.'
          : 'The bot process has not opened the data files yet, so it holds no changes; it reads maintenance.json when it opens them.';
        console.log(`[BotManager] ${note}`);
        return { saved: true, note };
      }
    }
    // The last answer of this child is what a data migration's first check reads.
    const answered = (answer: MaintenanceSaveResult): MaintenanceSaveResult => {
      if (this.botProcess === child) this.childEnterAnswer = answer;
      return answer;
    };
    try {
      const reply = await this.sendIPCMessage('maintenance:enter', { message }, MAINTENANCE_IPC_TIMEOUT_MS);
      if (reply?.saved === true) return answered({ saved: true });
      const counts = {
        unsavedGuilds: countOf(reply?.unsavedGuilds),
        unsavedFiles: countOf(reply?.unsavedFiles),
        unansweredGuilds: countOf(reply?.unansweredGuilds),
        unconfirmedFiles: countOf(reply?.unconfirmedFiles),
        resaveGuilds: countOf(reply?.resaveGuilds),
        unansweredFiles: countOf(reply?.unansweredFiles),
      };
      const apart = {
        ...(counts.resaveGuilds > 0 ? { resaveGuilds: counts.resaveGuilds } : {}),
        ...(counts.unansweredGuilds > 0 ? { unansweredGuilds: counts.unansweredGuilds } : {}),
        ...(counts.unconfirmedFiles > 0 ? { unconfirmedFiles: counts.unconfirmedFiles } : {}),
        ...(counts.unansweredFiles > 0 ? { unansweredFiles: counts.unansweredFiles } : {}),
      };
      // NX5 ruling G8-14: work that still runs is named after what is held; the note has no empty clause.
      const running = typeof reply?.running === 'string' && reply.running ? `still running and may save changes: ${reply.running}` : '';
      if (reply?.saved === false) {
        return answered({
          saved: false, unsavedGuilds: counts.unsavedGuilds, unsavedFiles: counts.unsavedFiles, ...apart,
          note: [heldClauses(counts), running].filter(Boolean).join('; '),
        });
      }
      if (reply?.saved === null && (typeof reply.unansweredGuilds === 'number' || typeof reply.unconfirmedFiles === 'number' || typeof reply.unansweredFiles === 'number')) {
        const held = heldClauses(counts);
        return answered({
          saved: null, unansweredGuilds: counts.unansweredGuilds, unconfirmedFiles: counts.unconfirmedFiles,
          ...(counts.unansweredFiles > 0 ? { unansweredFiles: counts.unansweredFiles } : {}),
          note: [held, running, held ? "can't confirm whether the held changes were saved" : "can't confirm that every change is saved"].filter(Boolean).join('; '),
        });
      }
      console.warn('[BotManager] The bot process answered the maintenance request without a save result');
    } catch (error) {
      console.warn(`[BotManager] The maintenance request got no answer from the bot: ${error instanceof Error ? error.message : String(error)}`);
    }
    return answered({ saved: null, note: "can't confirm whether the held changes were saved" });
  }

  /**
   * The hook 'running' in the bot process: it reads the main database within 3 s and answers whether it leaves, what
   * holds it, or which read failed; once leaving, it saves what it holds behind its closed gate and asks for its restart
   * once nothing is held, or once the database answers and refuses guilds for their content. With no bot process
   * nothing is started.
   */
  async leaveMaintenance(): Promise<MaintenanceLeaveResult> {
    if (!this.isRunning() || !this.botProcess) {
      return { restarting: false, note: 'No bot process runs, so nothing restarts; the bot stays stopped until it is started.' };
    }
    if (this.childStage === 'deposed') {
      const note = `The bot process is stopping: another process (${deposedByWords(this.childDeposedHolder)}) took the data files; can't confirm whether it starts again`;
      console.log(`[BotManager] ${note}`);
      return { restarting: null, note };
    }
    if (!this.stageReached('shared')) {
      const note = 'The bot process is still starting; it reads maintenance.json as it opens the data files, and it runs normally unless the main database refuses its login or holds a maintenance order.';
      console.log(`[BotManager] ${note}`);
      return { restarting: false, starting: true, note };
    }
    try {
      const reply = await this.sendIPCMessage('maintenance:leave', {}, LEAVE_IPC_TIMEOUT_MS);
      if (reply?.leaving === true) return { restarting: true, note: 'The bot restarts once it has saved what it holds; a change the database refuses for its content is dropped at that restart.' };
      if (reply?.leaving === false && (reply.heldBy === 'order' || reply.heldBy === 'login' || reply.heldBy === 'file')) {
        const stays = reply.heldBy as 'order' | 'login' | 'file';
        return { restarting: false, stays, note: STAYS_NOTES[stays] };
      }
      if (reply?.leaving === null && typeof reply.why === 'string') {
        return { restarting: null, unread: reply.why, note: `Can't confirm whether the bot restarts: it could not read the main database (${reply.why}). It leaves maintenance once a read shows nothing holds it.` };
      }
      console.warn('[BotManager] The bot process answered the request to leave maintenance without accepting it');
    } catch (error) {
      console.warn(`[BotManager] The request to leave maintenance got no answer from the bot: ${error instanceof Error ? error.message : String(error)}`);
    }
    return { restarting: null, note: "can't confirm whether the bot restarts: it did not answer the request to leave maintenance" };
  }

  /**
   * Get bot status
   */
  getStatus(): BotStatus {
    const uptime = this.isRunning() && this.botStartTime > 0
      ? Math.floor((Date.now() - this.botStartTime) / 1000)
      : 0;

    return {
      running: this.isRunning(),
      uptime,
      processId: this.botProcess?.pid,
      crashed: this.crashed,
      mode: this.isRunning() ? (this.childStage === 'waiting' ? 'waiting-for-data-files' : this.childStage === 'deposed' ? 'deposed' : this.childMode) : undefined,
      ...(this.isRunning() && this.childHeld ? { held: this.childHeld } : {}),
      migration: this.migrationRunning(),
      dataFiles: this.isRunning() && this.childStage === 'waiting'
        ? (this.childWaitCause
          ? { cannotLock: this.childWaitCause }
          : this.childWaitReadCause
            ? { cannotRead: this.childWaitReadCause }
            : this.childWaitHolder ? { waitingFor: { ...this.childWaitHolder } } : null)
        : null,
      backups: backupsStatus(),
    };
  }

  /** How this bot is, for the manager. */
  managerReport(): ManagerReport {
    if (!this.isRunning()) return this.reportWithNoChild();
    const waits = this.dataFilesWait();
    if (waits) return { state: 'waiting', detail: waits };
    const { state, detail, leftOut } = this.childStates.read(monoMs());
    if (state !== 'online') return { state, ...(detail ? { detail } : {}) };
    if (this.customFiles === undefined) this.customFiles = customFilesText();
    const parts = [detail, leftOutText(leftOut), this.customFiles].filter(Boolean);
    return { state, ...(parts.length > 0 ? { detail: parts.join('. ') } : {}) };
  }

  private reportWithNoChild(): ManagerReport {
    const { crashHistory, crashWindowMs, safeModeTimestamp } = this.safetyManager.getStatus();
    const last = crashHistory.at(-1);
    const lastError = last
      ? `Last error: ${lastErrorLine(last.logSnippet ?? []) ?? last.errorMessage ?? (last.signal ? `killed by signal ${last.signal}` : `exit code ${last.exitCode}`)}`
      : null;
    const held = (what: string, error: string | null): ManagerReport => ({ state: 'held', detail: [what, error].filter(Boolean).join('. ') });
    if (this.isInSafeMode()) {
      const until = safeModeTimestamp ?? Date.now();
      const crashes = crashHistory.filter(crash => crash.timestamp >= until - crashWindowMs && crash.timestamp <= until).length;
      return held(crashes > 0 ? `it crashed ${crashes} times in ${crashWindowMs / 60_000} minutes` : 'safe mode is on', lastError);
    }
    if (this.automaticStartsUsedUp) {
      return held(`${CRASH_RESTARTS_MAX} automatic starts in a row ended in a crash within ${CRASH_STABLE_UPTIME_MS / 60_000} minutes`, lastError);
    }

    const { isValid, missing } = validateCredentials(loadCredentials({ quiet: true }));
    if (!isValid) {
      const list = missing.length > 1 ? `${missing.slice(0, -1).join(', ')} and ${missing.at(-1)} are` : `${missing[0]} is`;
      return { state: 'waiting', detail: `${list} not set. Press S Stop, then E Env, fill ${missing.length > 1 ? 'them' : 'it'} in, then S Start.` };
    }
    const gate = restoreGate();
    if (gate.state !== 'clear') return { state: 'waiting', detail: gateStartText(gate) };
    if (this.migrationBlocksStart()) return { state: 'waiting', detail: MIGRATION_RUNNING };
    if (this.stopRequested && this.stopKind !== 'restart') {
      if (this.stoppedBy === 'rollback') {
        return { state: 'waiting', detail: 'it is stopped for a rollback of its files, and the rollback does not start it again. Once the rollback has ended, press R Restart to start it.' };
      }
      const why = this.stoppedBy === 'restore' ? 'a backup restore stopped it and it was not started again' : 'it was stopped from its own console or from Discord';
      return { state: 'waiting', detail: `${why}. Press R Restart to start it.` };
    }

    // main() leaves out the first start when a restore latched.
    const firstStartLeftOut = !this.firstStartAnswered && restoreLatch() !== null;
    const starting = (!this.firstStartAnswered && !firstStartLeftOut) || this.operationInProgress || this.crashRestartTimer !== null || this.startingAfterCrash
      || this.stoppingRestart !== null || this.queuedRestart !== null || this.retiring !== null;
    if (starting) return { state: 'starting' };
    if (firstStartLeftOut) return held("a backup restore could not finish when the bot's container started, so the bot was not started. Press R Restart to start it", null);
    return held('it does not run and no start is due', this.startError ? `Last error: ${this.startError}` : lastError);
  }

  /** What keeps the running child from its data files; null once it opened them, and before it said anything. */
  private dataFilesWait(): string | null {
    if (this.childStage === 'deposed') return `another process (${deposedByWords(this.childDeposedHolder)}) took its data files`;
    if (this.childStage !== 'waiting') return null;
    if (this.childWaitCause) return `the data disk does not take writes (${this.childWaitCause})`;
    if (this.childWaitReadCause) return `it cannot tell which process holds its data files (${this.childWaitReadCause})`;
    return this.childWaitHolder
      ? `${routeHolderWords(this.childWaitHolder)} (pid ${this.childWaitHolder.pid}) holds its data files`
      : 'another process holds its data files';
  }

  /**
   * A requested stop is never a crash, whatever exit code the platform
   * reports for the kill, and it calls off an automatic start still waiting
   * on its timer.
   */
  cancelCrashRestart(): void {
    this.stopRequested = true;
    if (!this.crashRestartTimer) return;
    clearTimeout(this.crashRestartTimer);
    this.crashRestartTimer = null;
    console.log('[BotManager] The automatic start after the crash was called off by a requested stop');
  }

  private failPendingIpc(message: string): void {
    const pending = [...this.pendingIpcRejects];
    this.pendingIpcRejects.clear();
    for (const fail of pending) fail(new Error(message));
  }

  /**
   * Check if in safe mode
   */
  isInSafeMode(): boolean {
    return this.safeMode || this.safetyManager.isInSafeMode();
  }

  clearBootSafeMode(): void {
    this.safeMode = false;
  }

  /**
   * Get safety status
   */
  getSafetyStatus() {
    return this.safetyManager.getStatus();
  }

  /**
   * Get logs
   * @param includeCrash Include crash logs if available
   */
  getLogs(includeCrash: boolean = false): LogsResponse {
    if (includeCrash && this.crashLogs.length > 0) {
      return {
        current: this.logs,
        crash: this.crashLogs,
        crashed: true
      };
    }

    return {
      current: this.logs,
      crashed: false
    };
  }

  /**
   * Clear logs
   */
  clearLogs(): void {
    this.logs = [];
    this.crashLogs = [];
    this.crashed = false;
    console.log('[BotManager] Logs cleared');
  }

  /**
   * Add log line to circular buffer
   */
  private addLog(line: string): void {
    this.logs.push(line);

    // Maintain circular buffer
    if (this.logs.length > this.MAX_LOGS) {
      this.logs.shift();
    }

    // Emit real-time log event
    this.emitEvent('bot:log', { line, timestamp: new Date().toISOString() });
  }

  /**
   * Wait for bot to be ready (or timeout)
   */
  private async waitForBotReady(timeout: number = 10000): Promise<boolean> {
    const startTime = Date.now();

    while (Date.now() - startTime < timeout) {
      if (!this.isRunning()) {
        return false;
      }

      if (this.childLoggedIn) {
        return true;
      }

      await this.sleep(500);
    }

    // Timeout reached, assume bot is running if process still exists
    return this.isRunning();
  }

  /**
   * Sleep utility
   */
  private sleep(ms: number): Promise<void> {
    return new Promise(resolve => setTimeout(resolve, ms));
  }

  private exitOf(child: ChildProcess): Promise<void> {
    if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve();
    return new Promise(resolve => child.once('exit', () => resolve()));
  }

  /** Whether done settled within ms. */
  private async within(done: Promise<void>, ms: number): Promise<boolean> {
    let timer: NodeJS.Timeout | undefined;
    const expired = new Promise<boolean>(resolve => { timer = setTimeout(() => resolve(false), ms); });
    try {
      return await Promise.race([done.then(() => true), expired]);
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * Panel System IPC Communication Methods
   */

  /**
   * Send IPC message to bot and wait for response
   */
  private async sendIPCMessage(type: string, data: any, timeoutMs: number = IPC_TIMEOUT_MS): Promise<any> {
    if (!this.isRunning() || !this.botProcess) {
      throw new Error('Bot is not running');
    }
    if (!this.stageReached(ipcStageOf(type))) throw new Error(this.notOpenText('nothing was sent to it'));

    return new Promise((resolve, reject) => {
      const requestId = `${type}_${Date.now()}_${Math.random()}`;
      const fail = (err: Error) => {
        clearTimeout(timeout);
        this.botProcess?.removeListener('message', messageHandler);
        this.pendingIpcRejects.delete(fail);
        reject(err);
      };
      const timeout = setTimeout(() => {
        this.botProcess?.removeListener('message', messageHandler);
        this.pendingIpcRejects.delete(fail);
        reject(new Error('IPC request timed out; the operation may still complete in the background - check bot logs before retrying'));
      }, timeoutMs);

      const messageHandler = (message: any) => {
        if (message.requestId === requestId) {
          clearTimeout(timeout);
          this.botProcess?.removeListener('message', messageHandler);
          this.pendingIpcRejects.delete(fail);
          resolve(message.data);
        }
      };

      try {
        this.botProcess!.on('message', messageHandler);
        this.botProcess!.send({ type, requestId, data });
        this.pendingIpcRejects.add(fail);
      } catch (error) {
        // Clean up on error
        clearTimeout(timeout);
        this.botProcess?.removeListener('message', messageHandler);
        reject(error);
      }
    });
  }

  /**
   * Invoke a bot command synthetically (console `cmd invoke`). Runs through the
   * real dispatcher in the bot child; replies are captured, not sent to Discord.
   */
  async invokeCommand(payload: any): Promise<any> {
    return await this.sendIPCMessage('command:invoke', payload);
  }

  /**
   * A guild data change: the bot child applies it while it runs (both backends); with no child, a JSON bot's write runs
   * in the local chain, and the rest answer bot-down.
   */
  async writeGuildData(payload: GuildDataWriteRequest): Promise<any> {
    if ((payload.op === 'delete' || payload.op === 'delete-namespace' || payload.op === 'restore-graveyard') && !this.isRunning()) {
      return { ok: false, code: 'bot-down', error: 'bot process is not running' };
    }
    const route = this.writerRoute('guild', { postgresGuild: resolveDataBackend() === 'postgres' });
    if (route.route === undefined) return route;
    if (route.route === 'local') {
      const label = `${payload.op} of ${payload.module ? `${payload.module}/` : ''}${payload.filename}`;
      return this.enqueueLocal({ label, provider: false, run: () => applyOperatorDataWrite(payload), again: () => this.writeGuildData(payload) });
    }
    const graveyardOp = payload.op === 'restore-graveyard' || payload.op === 'delete-namespace';
    try {
      // The stamp is read on the host's monotonic clock, which the bot child reads too.
      return graveyardOp
        ? await this.sendIPCMessage('data:guild-write', { ...payload, answerByMono: (process.hrtime.bigint() + ANSWER_BY_NS).toString() }, GRAVEYARD_OP_IPC_MS)
        : await this.sendIPCMessage('data:guild-write', payload, GUILD_WRITE_IPC_MS);
    } catch (error) {
      return { ok: false, code: 'io-error', noAnswer: noAnswerOf(error), error: error instanceof Error ? error.message : 'IPC failure' };
    }
  }

  /**
   * A change to a shared file (global config, premium, the Dummy provider, a webhook): sent to the child while it runs,
   * run in the local chain while none does. routeWaitMs: how long a webhook waits for a route before its 503.
   */
  async runSharedOp(op: string, args: unknown, options: { routeWaitMs?: number } = {}): Promise<any> {
    const deadline = Date.now() + (options.routeWaitMs ?? 0);
    let route = this.writerRoute('shared');
    while (route.route === undefined && !this.exiting && (route.code === 'starting' || route.code === 'stopping' || route.code === 'held-elsewhere') && Date.now() < deadline) {
      await this.sleep(ROUTE_POLL_MS);
      route = this.writerRoute('shared');
    }
    if (route.route === undefined) return route;
    if (route.route === 'local') {
      return this.enqueueLocal({ label: op, provider: callsProvider(op), run: () => applySharedOp({ op, args }), again: () => this.runSharedOp(op, args, options) });
    }
    try {
      return this.wordedByStop(op, await this.sendIPCMessage('shared:op', { op, args }, SHARED_OP_IPC_MS));
    } catch (error) {
      return { ok: false, code: 'no-answer', noAnswer: noAnswerOf(error), ...(callsProvider(op) ? { providerSentence: PROVIDER_SENTENCE } : {}), error: error instanceof Error ? error.message : 'IPC failure' };
    }
  }

  /** A child's answer to an op sent before BotManager stopped it, in the words of that stop; a restart keeps the child's. */
  private wordedByStop(op: string, reply: any): any {
    if (!reply || reply.ok !== false || this.stopKind !== 'stop') return reply;
    const sentence = callsProvider(op) ? ` ${PROVIDER_SENTENCE}` : '';
    const unconfirmed = reply.answer === 'held' || reply.answer === 'pending';
    if (reply.answer !== 'node-stopping' && !unconfirmed) return reply;
    const marks = unconfirmed ? { stopWorded: true } : {};
    // A partial answer keeps the child's partialEnding (what was saved, reload before a retry); only its lead names the stop.
    if (reply.partial === true) {
      const lead = unconfirmed
        ? 'The bot is stopping and could not confirm your change was saved in full; it may be lost.'
        : 'The bot is stopping, so your change was not saved in full.';
      return { ...reply, ...marks, error: `${lead} ${partialEndingIn(reply.error) ?? `${partialEnding([])}${sentence}`}` };
    }
    return {
      ...reply, ...marks,
      error: unconfirmed
        ? `The bot is stopping and could not confirm your change was saved; it may be lost. Check once the bot is started again.${sentence}`
        : `The bot is stopping, so your change was not saved. Save again once it is started.${sentence}`,
    };
  }

  /** A write route's refusal known before its read (the exit, a stop, a starting or waiting child), without a take. */
  writeRefusal(kind: 'shared' | 'guild'): RouteRefusal | null {
    if (this.exiting || this.chainDeposed || (this.isRunning() && this.botProcess)) {
      const route = this.writerRoute(kind);
      return route.route === undefined ? route : null;
    }
    return null;
  }

  /** Where a write of a shared file goes now: the child, the local chain, or a refusal (decision 5 of NB10). */
  writerRoute(kind: 'shared' | 'guild', options: { postgresGuild?: boolean } = {}): WriterRoute {
    const route = this.routeWithWords(kind, options, 'take');
    if (route.route !== undefined) return route;
    const { words: _words, ...refusal } = route;
    return refusal;
  }

  /** NB8 decision 41: writerRoute's rules with the writer lock only read, never taken; a refusal carries its words. */
  routeProbe(kind: 'shared' | 'guild'): ProbeRoute {
    return this.routeWithWords(kind, {}, 'probe');
  }

  /** The route's rules; 'take' takes the writer lock for a local route, 'probe' reads it. Words are decision 31's. */
  private routeWithWords(kind: 'shared' | 'guild', options: { postgresGuild?: boolean }, mode: 'take' | 'probe'): Worded {
    const say = (refusal: RouteRefusal, words: string): Worded => ({ ...refusal, words });
    if (this.exiting) return say(refuse('stopping', ROUTE_TEXT.exiting), 'the web panel was shutting down.');
    const gate = restoreGate();
    if (gate.state !== 'clear') return say(refuse('restoring', gateWriteText(gate)), gateTakeWords(gate));
    const child = this.isRunning() ? this.botProcess : null;
    if (child && this.stopKind) {
      return this.stopKind === 'restart'
        ? say(refuse('stopping', ROUTE_TEXT.restarting), 'the bot was restarting.')
        : say(refuse('stopping', ROUTE_TEXT.stopping), 'the bot was stopping.');
    }
    const heldWords = (holder: { role?: string | null; pid: number }) => `another process held the data files (${routeHolderWords(holder)}, pid ${holder.pid}).`;
    if (child && this.childStage === 'deposed' && this.childDeposedHolder) {
      return say(refuse('held-elsewhere', deposedRouteText(this.childDeposedHolder)), heldWords(this.childDeposedHolder));
    }
    if (this.chainDeposed) {
      const holder = { role: this.chainDeposed.role ?? null, pid: this.chainDeposed.pid };
      return say(refuse('held-elsewhere', deposedRouteText(holder)), heldWords(holder));
    }
    if (child) {
      if (this.childStage === 'guild' || (this.childStage === 'shared' && kind === 'shared')) return { route: 'child' };
      if (this.childStage === 'waiting') {
        if (this.childWaitCause) return say(refuse('disk', waitingDiskText(this.childWaitCause)), `the bot was waiting for the data disk to take writes (${lockWords()}: ${this.childWaitCause}).`);
        if (this.childWaitReadCause) return say(refuse('held-elsewhere', waitingReadText(this.childWaitReadCause)), `can't confirm which process holds the data files (${lockWords()}: ${this.childWaitReadCause}).`);
        const holder = this.childWaitHolder;
        return say(refuse('starting', waitingText(holder)), `the bot was waiting for ${holder ? `${holderWords({ role: holder.role ?? undefined })} (pid ${holder.pid})` : 'another process'} to release the data files.`);
      }
      return say(refuse('starting', startingText(kind === 'guild' ? SERVER_DATA : SHARED_FILES, 'nothing was saved')), 'the bot was starting and had not opened its data files yet.');
    }
    if (kind === 'guild' && options.postgresGuild) return say(refuse('bot-down', 'the bot process is not running'), 'the bot was not running.');
    if (this.chainHolds) return { route: 'local' };
    const previousWords = (pid: number) => `a previous bot process this web panel started (pid ${pid}) had not exited yet.`;
    const previousText = (pid: number) => `A previous bot process this web UI started (pid ${pid}) has not exited yet and still holds the data files; nothing was saved. Try again once it has exited.`;
    const contendedWords = 'another process was taking the data files.';
    const unreadable = (errno: string): Worded => say(
      refuseTake('held-elsewhere', `Can't confirm which process holds the data files (${writerLockPath()}: ${errno}); nothing was saved. Check that the web UI can read that file.`, { kind: 'unreadable', errno }),
      `can't confirm which process holds the data files (${lockWords()}: ${errno}).`,
    );
    const held = (holder: LockHolder | null): Worded => {
      if (!holder) return say(refuseTake('held-elsewhere', ROUTE_TEXT.unparsable, { kind: 'unparsable' }), contendedWords);
      if (this.unexitedChildren.has(holder.pid)) return say(refuse('held-elsewhere', previousText(holder.pid)), previousWords(holder.pid));
      return say(refuse('held-elsewhere', `Another process holds the data files (${routeHolderWords(holder)}, pid ${holder.pid}); nothing was saved. Stop that process or wait until it ends, then try again.`), heldWords(holder));
    };
    const free = (): Worded | null => {
      const previous = [...this.unexitedChildren.keys()][0];
      if (previous === undefined) return null;
      return say(refuse('held-elsewhere', `A previous bot process this web UI started (pid ${previous}) has not exited yet and may still open the data files; nothing was saved. Try again once it has exited.`), previousWords(previous));
    };
    if (mode === 'probe') {
      const lock = probeWriterLock();
      if (lock.state === 'missing' || lock.state === 'stale') return free() ?? { route: 'local' };
      if (lock.state === 'unreadable') return unreadable(lock.errno);
      return held(lock.holder);
    }
    const taken = takeWriterLock();
    if (taken.kind === 'taken') {
      const previous = free();
      if (previous) {
        releaseWriterLock();
        return previous;
      }
      this.chainHolds = true;
      this.chainReconciled = false;
      return { route: 'local' };
    }
    switch (taken.kind) {
      case 'held':
        return held(taken.holder);
      case 'contended':
        return say(refuseTake('held-elsewhere', ROUTE_TEXT.contended, { kind: 'contended' }), contendedWords);
      case 'unreadable':
        return unreadable(taken.errno);
      case 'unwritable':
      default: {
        const errno = (taken as { errno: string }).errno;
        return say(
          refuseTake('disk', `The data disk does not take writes (${writerLockPath()}: ${errno}); nothing was saved. Check the disk, then try again.`, { kind: 'unwritable', errno }),
          `the data disk did not take writes (${lockWords()}: ${errno}).`,
        );
      }
    }
  }

  isExiting(): boolean {
    return this.exiting;
  }

  /**
   * NB8 decisions 18 and 38: the local take's final op, routed as a shared write. On `local` it runs as a raw entry of
   * the chain in the same turn; a child or a refusal answers the words the take records.
   */
  async queueFinalOp<T>(fn: () => Promise<T>): Promise<{ ran: true; value: T } | { ran: true; error: unknown } | { ran: false; words: string }> {
    const route = this.routeWithWords('shared', {}, 'take');
    if (route.route === 'child') return { ran: false, words: FINAL_PASS_CHILD_WORDS };
    if (route.route === undefined) return { ran: false, words: route.words };
    return this.enqueueLocal({
      label: "the backup's final pass",
      provider: false,
      raw: true,
      run: async () => {
        try {
          return { ran: true, value: await fn() };
        } catch (error) {
          return { ran: true, error };
        }
      },
      again: () => this.queueFinalOp(fn),
    });
  }

  /**
   * NB8 decisions 27 and 29, C19: a restore's or recovery's op in the local chain. It skips the route (the gate refuses
   * every other write), takes the writer lock in the caller's turn, and runs nothing while a child this web UI forked
   * has not exited.
   */
  async runRestoreOp<T>(fn: () => Promise<T>): Promise<RestoreOpAnswer<T>> {
    if (this.exiting) return { taken: false, exiting: true };
    if (!this.chainHolds) {
      const taken = takeWriterLock();
      if (taken.kind === 'held') return { taken: false, take: { kind: 'held', holder: taken.holder } };
      if (taken.kind === 'contended') return { taken: false, take: { kind: 'contended' } };
      if (taken.kind !== 'taken') return { taken: false, take: { kind: taken.kind, errno: taken.errno } };
      const previous = [...this.unexitedChildren.keys()][0];
      if (previous !== undefined) {
        releaseWriterLock();
        return { taken: false, take: { kind: 'previous', pid: previous } };
      }
      this.chainHolds = true;
      this.chainReconciled = false;
    }
    const ran: { value: T } | { error: unknown } | { refused: RestoreOpAnswer<T> } = await this.enqueueLocal({
      label: 'the backup restore',
      provider: false,
      raw: true,
      run: async () => {
        try {
          return { value: await fn() };
        } catch (error) {
          return { error };
        }
      },
      again: async () => ({ refused: await this.runRestoreOp(fn) }),
    });
    if ('refused' in ran) return ran.refused;
    if ('error' in ran) throw ran.error;
    return { taken: true, value: ran.value };
  }

  /** Queues a local op; the chain takes it in order and answers after its land-or-cancel step. */
  private enqueueLocal(spec: Omit<LocalEntry, 'resolve'>): Promise<any> {
    return new Promise(resolve => {
      this.chainQueue.push({ ...spec, resolve });
      if (!this.chainCurrent) void this.pumpChain();
    });
  }

  private async pumpChain(): Promise<void> {
    while (this.chainQueue.length > 0 && !this.chainCurrent) {
      const entry = this.chainQueue.shift()!;
      let release!: () => void;
      const done = new Promise<void>(resolve => { release = resolve; });
      this.chainCurrent = { entry, done };
      let opStarted = false;
      try {
        const reconcile = { end: Promise.resolve() };
        const unreconciled = entry.raw ? null : await this.reconcileAfterTake(end => { reconcile.end = end; });
        opStarted = !unreconciled;
        if (entry.raw) {
          try {
            entry.resolve(await entry.run());
          } finally {
            invalidateSharedCaches();
          }
        } else if (unreconciled) {
          entry.resolve(unreconciled);
          // A mirror moved aside before the reconcile's bound is still written: the lock stays held until its pass ends.
          await reconcile.end;
        } else {
          const frame = { open: true };
          let reply: any;
          try {
            reply = await localOpFrames.run(frame, entry.run);
          } catch (error) {
            reply = { ok: false, code: 'failed', error: error instanceof Error ? error.message : String(error) };
          } finally {
            frame.open = false;
          }
          const answer = await this.landOrCancel(entry, reply);
          // A change answered as not saved stays out of the caches the next op reads.
          if (answer?.ok !== true) invalidateSharedCaches();
          entry.resolve(answer);
        }
      } catch (error) {
        const cause = error instanceof Error ? error.message : String(error);
        invalidateSharedCaches();
        entry.resolve(opStarted
          ? { ok: false, code: 'failed', error: `Can't confirm whether the change was saved (${cause}).` }
          : unreconciledReply(cause));
      } finally {
        this.chainCurrent = null;
        release();
      }
      if (this.chainDeposed) {
        // The deposed op has answered; the hold is gone (the file names the other process), and routing reads the lock again.
        this.chainDeposed = null;
        this.chainHolds = false;
        this.rerouteQueued();
        return;
      }
    }
    if (!this.chainCurrent && this.chainQueue.length === 0 && this.chainHolds) {
      this.chainHolds = false;
      releaseWriterLock();
    }
  }

  /**
   * NB6 decision 16: on a Postgres bot the chain's first op after each take of the writer lock waits for the reconcile
   * (10 s); its refusal when the reconcile failed, else null. Every machine's bot may have changed a shared file
   * while this machine's bot was stopped.
   */
  private async reconcileAfterTake(passEnd: (end: Promise<void>) => void): Promise<any | null> {
    if (this.chainReconciled || resolveDataBackend() !== 'postgres') return null;
    const res = await refreshShared(null, passEnd);
    if (!res.ok) return unreconciledReply(res.cause, res.local === true);
    this.chainReconciled = true;
    return null;
  }

  /** Every gated path still queued in this process lands or is cancelled before the chain moves on or releases the lock. */
  private async landOrCancel(entry: LocalEntry, reply: any): Promise<any> {
    const paths = [...new Set([...queuedFilePaths().filter(isSharedPath), ...rowOpenPaths()])];
    const results = paths.length > 0 ? await cancelQueued(paths) : [];
    const mirrors = rowMirrorsWritten();
    if (mirrors) await mirrors;
    const cancelled = results.flatMap(r => (r.outcome === 'cancelled' ? [r] : []));
    // A path of this op that landed during the wait means part of the change is on disk.
    const partial = reply?.partial === true || results.some(r => r.outcome === 'landed');
    const landedHere = results.flatMap(r => (r.outcome === 'landed' ? [path.basename(r.path)] : []));
    for (const r of cancelled) {
      console.error(`[Data] Not saved: ${r.path} (${r.errno ?? (r.row ? ROW_NOT_SENT : 'not on disk within 8 s')}); the web UI dropped its write before releasing the data files' lock`);
    }
    // A row op dropped unconfirmed was logged by the row queue.
    const unconfirmedResults = results.flatMap(r => (r.outcome === 'unconfirmed' && !r.row ? [r] : []));
    const rowUnconfirmed = results.flatMap(r => (r.outcome === 'unconfirmed' && r.row ? [r] : []));
    for (const r of unconfirmedResults) console.error(`${unconfirmedWords(r)}; the web UI writes no more of it before releasing the data files' lock`);
    const sentence = entry.provider ? ` ${PROVIDER_SENTENCE}` : '';
    const saved = () => {
      if (reply?.ok === true) {
        const { pending: _pending, note: _note, ...rest } = reply;
        return rest;
      }
      return { ok: true, result: reply?.result };
    };
    const holder = this.chainDeposed;
    if (holder) {
      // Judged by the op's own tickets and refusals after the cancel's wait, never by the reply's pending or partial.
      const lead = `Another process took the data files (${routeHolderWords({ role: holder.role ?? null })}, pid ${holder.pid}) while your change was being saved;`;
      const writes = carriedWrites(reply);
      const landedTickets = writes?.tickets.filter(landed) ?? [];
      // D4: a path is named saved only when none of its listed tickets is unlanded.
      const unlandedPaths = new Set((writes?.tickets ?? []).flatMap(t => (t.kind === 'file' && !landed(t) ? [t.path] : [])));
      const names = [...new Set(landedTickets.flatMap(t => (t.kind === 'file' && !unlandedPaths.has(t.path) ? [path.basename(t.path)] : [])))];
      const someLanded = landedTickets.length > 0 || writes?.landedBefore === true;
      // A line the disk did not confirm, or one being written, may be stored: it counts as open.
      const mayBeStored = (t: LedgerTicket) => t.kind === 'file' && (fileTicketState(t) === 'unconfirmed' || fileTicketState(t) === 'written');
      // A row op the flush refused or the cancel dropped stored nothing; one of unknown fate may be stored.
      const open = writes?.tickets.some(t => !landed(t) && (t.kind === 'row' ? rowTicketState(t) !== 'refused' : t.kind !== 'file' || mayBeStored(t) || (!droppedByDeposition(t.record) && filesPending([t.path])))) ?? true;
      let error: string;
      if (!writes || open || writes.unknowable) {
        error = someLanded
          ? `${lead} can't confirm whether it was saved in full. ${partialEnding(names)}${sentence}`
          : `${lead} can't confirm whether it was saved. Reload to check before you try again.${sentence}`;
      } else if (landedTickets.length === writes.tickets.length && !writes.refused && (reply?.ok === true || reply?.code === 'unconfirmed')) {
        return saved();
      } else if (someLanded) {
        error = `${lead} it was not saved in full. ${partialEnding(names)}${sentence}`;
      } else {
        error = `${lead} nothing was saved.${sentence}`;
      }
      return { ok: false, status: 503, code: 'held-elsewhere', error };
    }
    // A store doc's wait that gave up (28's 202) carries no answer: the cancel's results decide it.
    const waitLeftOpen = reply?.ok !== true && reply?.code === 'unconfirmed' && reply.answer === undefined;
    const unconfirmed = reply?.ok === true
      ? reply.pending === true
      : waitLeftOpen || (reply?.code === 'unconfirmed' && (reply.answer === 'pending' || reply.answer === 'held' || reply.answer === 'unavailable'));
    if (reply?.ok !== true && !unconfirmed) return reply;
    // NB6 decision 42's A11: a row op whose COMMIT was sent and whose landing check got no answer was dropped.
    if (rowUnconfirmed.length > 0) {
      const names = [...new Set(rowUnconfirmed.map(r => path.basename(r.path)))].join(', ');
      const causes = [...new Set(rowUnconfirmed.map(r => r.errno).filter((e): e is string => !!e))];
      return {
        ok: false, status: 503, code: 'unconfirmed',
        error: `Can't confirm whether your change to ${names} was saved: the database did not answer the save (${causes.length > 0 ? causes.join(', ') : 'no answer'}). Reload to see the current values before you try again.${sentence}`,
      };
    }
    // D2: a carried line the disk did not confirm, or one a cut try left, may be stored: the op can't confirm.
    const writes = carriedWrites(reply);
    const unsure = (writes?.tickets ?? []).flatMap(t => (t.kind === 'file' && (fileTicketState(t) === 'unconfirmed' || fileTicketState(t) === 'written') ? [t] : []));
    if (unconfirmedResults.length > 0 || unsure.length > 0) {
      const named = results.filter(r => !r.row && (r.outcome === 'cancelled' || r.outcome === 'unconfirmed'));
      const kinded = diskClauses(named, unsure);
      if (kinded) return { ok: false, status: 503, code: 'disk', error: `${kinded}${sentence}` };
      const names = [...new Set([...named.map(r => path.basename(r.path)), ...unsure.map(t => path.basename(t.path))])];
      const errnos = [...new Set([
        ...named.map(r => (r as { errno: string | null }).errno),
        ...unsure.map(t => fileTicketFailure(t)?.errno ?? null),
      ].filter((e): e is string => !!e))];
      return {
        ok: false, status: 503, code: 'disk',
        error: `The disk did not confirm the write of ${names.join(', ')} (${errnos.length > 0 ? errnos.join(', ') : 'no error code'}), so can't confirm whether your change was saved. Check the disk, then reload to check before you try again.${sentence}`,
      };
    }
    // D10: a refused change rewritten whole or retried may not be stored: with nothing cancelled the op's own answer stands.
    if (cancelled.length === 0) {
      const rowTickets = (writes?.tickets ?? []).filter(t => t.kind === 'row');
      if (waitLeftOpen && !(rowTickets.length > 0 && rowTickets.every(landed))) return reply;
      return writes?.unknowable ? reply : saved();
    }
    const inPart = partial || writes?.unknowable === true;
    // NB6 decision 42's A11: a row op whose COMMIT was not sent was cancelled with its session.
    const rowCancelled = cancelled.filter(r => r.row);
    if (rowCancelled.length > 0) {
      const names = [...new Set(rowCancelled.map(r => path.basename(r.path)))].join(', ');
      const causes = [...new Set(rowCancelled.map(r => r.errno).filter((e): e is string => !!e))];
      const notSaved = `your change was not saved${inPart ? ' in full' : ''}`;
      const lasting = causes.find(cause => refusedByRecord(cause) || refusedByVersion(cause))?.replace(/; nothing was changed$/, '');
      if (lasting) {
        return {
          ok: false, status: 503, code: 'disk',
          error: `The database did not take the write of ${names}, so ${notSaved}. ${lasting[0].toUpperCase()}${lasting.slice(1)}.${sentence}`,
        };
      }
      return {
        ok: false, status: 503, code: 'disk',
        error: `The database did not take the write of ${names} (${causes.length > 0 ? causes.join(', ') : ROW_NOT_SENT}), so ${notSaved}. Try again in a moment.${sentence}`,
      };
    }
    const files = cancelled.map(r => path.basename(r.path)).join(', ');
    const errnos = [...new Set(cancelled.map(r => r.errno).filter((e): e is string => !!e))];
    return {
      ok: false, status: 503, code: 'disk',
      error: `The disk did not take the write of ${files} (${errnos.length > 0 ? errnos.join(', ') : 'within 8 s'}), so your change was ${inPart ? `not saved in full. Check the disk. ${partialEnding(landedHere)}` : 'not saved. Check the disk, then try again.'}${sentence}`,
    };
  }

  /** Ops queued and not started leave the chain and are routed again. */
  private rerouteQueued(): void {
    const queued = this.chainQueue.splice(0);
    for (const entry of queued) {
      void entry.again().then(entry.resolve, error => entry.resolve({ ok: false, code: 'failed', error: error instanceof Error ? error.message : String(error) }));
    }
    if (!this.chainCurrent && this.chainHolds && queued.length > 0) {
      this.chainHolds = false;
      releaseWriterLock();
    }
  }

  /** The web UI was deposed: the op in progress answers held-elsewhere, queued ops are routed again. */
  private chainWasDeposed(holder: LockHolder): void {
    if (this.chainCurrent) {
      this.chainDeposed = holder;
      this.rerouteQueued();
    } else {
      this.chainHolds = false;
    }
  }

  /** At the web UI's exit: queued ops are routed again, and the op in progress gets up to 10 s to land or cancel. */
  async endLocalChain(boundMs = LOCAL_CHAIN_EXIT_MS): Promise<void> {
    this.rerouteQueued();
    const current = this.chainCurrent;
    if (!current) return;
    if (!await this.within(current.done, boundMs)) {
      console.error(`[Main] Exiting while a local change is still running (${current.entry.label}); can't confirm whether it was saved`);
    }
  }

  /** A web UI change of its own (the boot populate) run as a local op; a refusal answers when no local op can run. */
  runLocalOp(label: string, run: () => Promise<any>): Promise<any> {
    const route = this.writerRoute('shared');
    if (route.route === undefined) return Promise.resolve(route);
    if (route.route === 'child') return Promise.resolve(refuse('starting', ROUTE_TEXT.starting));
    return this.enqueueLocal({ label, provider: false, run, again: () => this.runLocalOp(label, run) });
  }

  private noteWriterStage(child: ChildProcess, data: any): void {
    const stage = data?.stage;
    if (stage !== 'waiting' && stage !== 'opening' && stage !== 'shared' && stage !== 'guild' && stage !== 'deposed') return;
    const holder = data?.holder && typeof data.holder.pid === 'number'
      ? { role: typeof data.holder.role === 'string' ? data.holder.role : null, pid: data.holder.pid }
      : null;
    if (stage === 'waiting') {
      this.childWaitHolder = holder;
      this.childWaitCause = typeof data?.cause === 'string' ? data.cause : null;
      this.childWaitReadCause = typeof data?.readCause === 'string' ? data.readCause : null;
    } else if (stage === 'deposed') {
      this.childDeposedHolder = holder;
    } else {
      this.childWaitHolder = null;
      this.childWaitCause = null;
      this.childWaitReadCause = null;
    }
    this.childStage = stage === 'opening' ? 'none' : stage;
    if (stage === 'guild' && child === this.botProcess) this.sendGuildWebUiSetting();
    if (this.stageReached('shared')) this.startHealthTimer(child);
    for (const waiter of [...this.stageWaiters]) {
      if (waiter.child === child && this.stageReached(waiter.stage)) {
        this.stageWaiters.splice(this.stageWaiters.indexOf(waiter), 1);
        waiter.resolve();
      }
    }
    this.emitEvent('bot:status', this.getStatus());
  }

  private stageReached(stage: 'shared' | 'guild'): boolean {
    return this.childStage === 'guild' || (stage === 'shared' && this.childStage === 'shared');
  }

  /** Resolves once the current child reported this stage; rejects when it exits first. */
  whenStage(stage: 'shared' | 'guild'): Promise<void> {
    const child = this.botProcess;
    if (!child || !this.isRunning()) return Promise.reject(new Error('The bot process is not running'));
    if (this.stageReached(stage)) return Promise.resolve();
    return new Promise((resolve, reject) => { this.stageWaiters.push({ stage, child, resolve, reject }); });
  }

  private failStageWaiters(child: ChildProcess): void {
    const failing = this.stageWaiters.filter(w => w.child === child);
    this.stageWaiters = this.stageWaiters.filter(w => w.child !== child);
    for (const waiter of failing) waiter.reject(new Error('The bot process exited before it opened the data files'));
  }

  /** Why a request is not sent to the current child yet. */
  private notOpenText(what: string): string {
    if (this.childStage === 'waiting') {
      if (this.childWaitCause) return `The bot is waiting for the data disk to take writes (${this.childWaitCause}); ${what}.`;
      if (this.childWaitReadCause) return `The bot cannot tell which process holds the data files (${this.childWaitReadCause}); ${what}.`;
      const h = this.childWaitHolder;
      return h
        ? `The bot is waiting for ${holderWords({ role: h.role ?? undefined })} (pid ${h.pid}) to release the data files; ${what}. Try again once it has.`
        : `The bot is waiting for another process to release the data files; ${what}. Try again once it has.`;
    }
    if (this.childStage === 'deposed') {
      return `The bot process is stopping: another process (${deposedByWords(this.childDeposedHolder)}) took the data files; ${what}.`;
    }
    const cause = childVersionCause();
    return `The bot is starting and cannot take requests yet; ${what}. ${(cause === null ? null : versionSentence(cause)) ?? 'Try again in a moment.'}`;
  }

  /** A read's answer while the child has not opened the data files: the route texts. */
  private readNotOpenText(what: string): string {
    if (this.childStage === 'waiting') {
      if (this.childWaitCause) return waitingDiskText(this.childWaitCause);
      if (this.childWaitReadCause) return waitingReadText(this.childWaitReadCause);
      return waitingText(this.childWaitHolder);
    }
    if (this.childStage === 'deposed') {
      return this.childDeposedHolder
        ? deposedRouteText(this.childDeposedHolder)
        : 'Another process took the data files; nothing was saved. Stop that process or wait until it ends, then try again.';
    }
    return startingText(what, 'nothing was changed');
  }

  /** Queue-first read of one global file in the bot child (the root config, or 'module/file.json' under /data/global). */
  async readGlobalData(payload: { root?: 'config'; rel?: string }): Promise<any> {
    if (!this.isRunning() || !this.botProcess) {
      return { ok: false, code: 'bot-down', error: 'bot process is not running' };
    }
    if (!this.stageReached('shared')) return { ok: false, code: 'starting', error: this.readNotOpenText(SHARED_FILES) };
    try {
      return await this.sendIPCMessage('data:global-read', payload, 15000);
    } catch (error) {
      return readNoAnswer(error);
    }
  }

  /** Symmetric read hop; no filename = list the module's files. */
  async readGuildData(payload: { guildId: string; module: string; filename?: string }): Promise<any> {
    if (!this.isRunning() || !this.botProcess) {
      return { ok: false, code: 'bot-down', error: 'bot process is not running' };
    }
    if (!this.stageReached('guild')) return { ok: false, code: 'starting', error: this.readNotOpenText(SERVER_DATA) };
    try {
      return await this.sendIPCMessage('data:guild-read', payload, 15000);
    } catch (error) {
      return readNoAnswer(error);
    }
  }

  /** NB15: one panel, list or invoke message to the child; a reply it never gave carries noAnswer. */
  async panelIpc(type: string, data: any, timeoutMs: number = IPC_TIMEOUT_MS): Promise<any> {
    try {
      return await this.sendIPCMessage(type, data, timeoutMs);
    } catch (error) {
      return panelIpcFailure(error);
    }
  }

  async getPanelList(): Promise<any> {
    try {
      return await this.sendIPCMessage('panel:list', {});
    } catch (error) {
      console.error('[BotManager] Error getting panel list:', error);
      return panelIpcFailure(error);
    }
  }

  /**
   * Get list of guilds the bot is in
   */
  async getBotGuilds(): Promise<any> {
    try {
      return await this.sendIPCMessage('bot:guilds', {});
    } catch (error) {
      console.error('[BotManager] Error getting bot guilds:', error);
      return { success: false, error: error instanceof Error ? error.message : 'Unknown error' };
    }
  }

  /**
   * Get the global metrics snapshot from the bot
   */
  async getGlobalMetrics(): Promise<any> {
    try {
      return await this.sendIPCMessage('metrics:global', {});
    } catch (error) {
      console.error('[BotManager] Error getting global metrics:', error);
      return { success: false, error: error instanceof Error ? error.message : 'Unknown error' };
    }
  }

  /**
   * Get one guild's metrics snapshot from the bot
   */
  async getGuildMetrics(guildId: string): Promise<any> {
    try {
      return await this.sendIPCMessage('metrics:guild', { guildId });
    } catch (error) {
      console.error('[BotManager] Error getting guild metrics:', error);
      return { success: false, error: error instanceof Error ? error.message : 'Unknown error' };
    }
  }

  /**
   * Get the metrics leaderboard (modules / commands / guilds) from the bot
   */
  async getMetricsLeaderboard(): Promise<any> {
    try {
      return await this.sendIPCMessage('metrics:leaderboard', {});
    } catch (error) {
      console.error('[BotManager] Error getting metrics leaderboard:', error);
      return { success: false, error: error instanceof Error ? error.message : 'Unknown error' };
    }
  }

  /**
   * Get the fleet state snapshot from the bot
   */
  async getFleetState(): Promise<any> {
    try {
      return await this.sendIPCMessage('fleet:state', {});
    } catch (error) {
      console.error('[BotManager] Error getting fleet state:', error);
      return { success: false, error: error instanceof Error ? error.message : 'Unknown error' };
    }
  }

  /**
   * Execute a panel
   */
  async executePanel(panelId: string, userId: string, guildId: string | null = null, channelId: string | null = null): Promise<any> {
    try {
      return await this.sendIPCMessage('panel:execute', { panelId, userId, guildId, channelId });
    } catch (error) {
      console.error('[BotManager] Error executing panel:', error);
      return panelIpcFailure(error);
    }
  }

  /**
   * Handle panel button interaction
   */
  async handlePanelButton(panelId: string, buttonId: string, userId: string, guildId: string | null = null, channelId: string | null = null): Promise<any> {
    try {
      return await this.sendIPCMessage('panel:button', { panelId, buttonId, userId, guildId, channelId });
    } catch (error) {
      console.error('[BotManager] Error handling panel button:', error);
      return panelIpcFailure(error);
    }
  }

  /**
   * Handle panel dropdown interaction
   */
  async handlePanelDropdown(panelId: string, values: string[], userId: string, guildId: string | null = null, dropdownId?: string, channelId: string | null = null): Promise<any> {
    try {
      return await this.sendIPCMessage('panel:dropdown', { panelId, values, userId, guildId, dropdownId, channelId });
    } catch (error) {
      console.error('[BotManager] Error handling panel dropdown:', error);
      return panelIpcFailure(error);
    }
  }

  /**
   * Handle panel modal submission
   */
  async handlePanelModal(panelId: string, modalId: string, fields: Record<string, string>, userId: string, guildId: string | null = null, channelId: string | null = null): Promise<any> {
    try {
      return await this.sendIPCMessage('panel:modal', { panelId, modalId, fields, userId, guildId, channelId });
    } catch (error) {
      console.error('[BotManager] Error handling panel modal:', error);
      return panelIpcFailure(error);
    }
  }

  /**
   * Get text channels for a guild (for channel-required panels)
   */
  async getGuildChannels(guildId: string): Promise<{ success: boolean; channels?: any[]; error?: string }> {
    try {
      return await this.sendIPCMessage('guild:channels', { guildId });
    } catch (error) {
      console.error('[BotManager] Error getting guild channels:', error);
      return panelIpcFailure(error);
    }
  }

  async getGuildRoles(guildId: string): Promise<{ success: boolean; roles?: any[]; error?: string }> {
    try {
      return await this.sendIPCMessage('guild:roles', { guildId });
    } catch (error) {
      console.error('[BotManager] Error getting guild roles:', error);
      return panelIpcFailure(error);
    }
  }

  /**
   * Reload a single module (hot-reload via IPC to bot process)
   */
  async reloadModule(moduleName: string): Promise<any> {
    try {
      return await this.sendIPCMessage('module:reload', { moduleName }, IPC_TIMEOUT_MODULE_OP_MS);
    } catch (error) {
      console.error('[BotManager] Error reloading module:', error);
      return { ...panelIpcFailure(error), moduleName };
    }
  }

  /**
   * Reload multiple modules (hot-reload via IPC to bot process)
   */
  async reloadModules(moduleNames: string[]): Promise<any> {
    try {
      return await this.sendIPCMessage('module:reload-all', { moduleNames }, IPC_TIMEOUT_MODULE_OP_MS);
    } catch (error) {
      console.error('[BotManager] Error reloading modules:', error);
      const failure = panelIpcFailure(error);
      return { ...failure, reloaded: [], failed: moduleNames.map(n => ({ moduleName: n, error: failure.error })), compileDuration: 0, totalDuration: 0 };
    }
  }

  /**
   * Get list of loaded modules from bot process
   */
  async getLoadedModules(): Promise<any> {
    try {
      return await this.sendIPCMessage('module:list-loaded', {});
    } catch (error) {
      console.error('[BotManager] Error getting loaded modules:', error);
      return { success: false, modules: [], error: error instanceof Error ? error.message : 'Unknown error' };
    }
  }

  /**
   * Load a newly installed module into memory (hot-load via IPC)
   */
  async loadModule(moduleName: string): Promise<any> {
    try {
      return await this.sendIPCMessage('module:load', { moduleName }, IPC_TIMEOUT_MODULE_OP_MS);
    } catch (error) {
      console.error('[BotManager] Error loading module:', error);
      return moduleOpFailure(error, moduleName);
    }
  }

  /**
   * Unload a module from memory (for uninstall, via IPC)
   */
  async unloadModule(moduleName: string): Promise<any> {
    try {
      return await this.sendIPCMessage('module:unload', { moduleName }, IPC_TIMEOUT_MODULE_OP_MS);
    } catch (error) {
      console.error('[BotManager] Error unloading module:', error);
      return moduleOpFailure(error, moduleName);
    }
  }

  async applyModule(change: PublishedChange): Promise<ModuleApplyAnswer> {
    return (await this.applyModules([change]))[0];
  }

  /**
   * NB6 decisions 44 and 61, C16: publishes or uninstalls of the web UI landed; the bot child applies the rows from the
   * staged folders and compiles once for all. The answers stand in the order of the changes. No child, or a message that
   * was never sent to it: T7, and the staged folders go. The wait for the child to take requests and its answer share
   * IPC_TIMEOUT_MODULE_OP_MS for each change; with no answer the folders are left for the applies that may still run (the
   * bot's pass deletes them after 10 minutes once no apply runs).
   */
  async applyModules(changes: PublishedChange[]): Promise<ModuleApplyAnswer[]> {
    const dropStaged = () => {
      for (const change of changes) if (change.staged) dropStagedFolder(change.staged);
    };
    const ended = (outcome: ModuleApplyAnswer['outcome'], text: string | null, error: string | null = null): ModuleApplyAnswer =>
      ({ outcome, loaded: false, error, text });
    const notSent = () => {
      dropStaged();
      return changes.map(c => ended('not-running', notAppliedText(c.operation, c.module, c.version ?? '', 'not-running')));
    };
    const boundMs = IPC_TIMEOUT_MODULE_OP_MS * changes.length;
    const unanswered = (why: 'no-answer' | 'stopped') =>
      changes.map(c => ended(why, unansweredApplyText(c.operation, c.module, c.version ?? '', why, boundMs / 60_000)));
    if (!this.isRunning() || !this.botProcess) return notSent();
    const deadline = Date.now() + boundMs;
    let timer: NodeJS.Timeout | undefined;
    const late = new Promise<'late'>(resolve => { timer = setTimeout(() => resolve('late'), boundMs); });
    const data = changes.map(c => ({
      module: c.module, to: c.to, staged: c.staged, tag: c.tag, version: c.version, updatedBy: c.updatedBy, reason: c.operation,
    }));
    let reply: any;
    try {
      const opened = await Promise.race([this.whenStage('guild').then(() => 'open' as const), late]);
      if (opened === 'late') return unanswered('no-answer');
      const left = Math.max(1, deadline - Date.now());
      reply = await (data.length === 1 ? this.sendIPCMessage('module:apply', data[0], left) : this.sendIPCMessage('module:apply-all', { changes: data }, left));
    } catch (error) {
      const cause = noAnswerOf(error);
      if (cause === 'failed') return notSent();
      return unanswered(cause === 'timeout' ? 'no-answer' : 'stopped');
    } finally {
      clearTimeout(timer);
    }
    dropStaged();
    const { publisherAnswer, stoppedServingText } = await import('../bot/internalSetup/utils/moduleApply');
    return changes.map((change, i) => {
      const version = change.version ?? '';
      const own = Array.isArray(reply?.results) ? reply.results[i] : reply;
      if (own?.maintenance === true) return ended('maintenance', notAppliedText(change.operation, change.module, version, 'maintenance'));
      if (own?.success === false && own.error === STOPPED_SERVING_TEXT) {
        return ended('stopped-serving', stoppedServingText(change.operation, change.module, version));
      }
      if (typeof own?.outcome !== 'string') {
        const error = typeof own?.error === 'string' ? own.error : 'the bot answered without a result';
        return ended('failed', error, error);
      }
      const answer = publisherAnswer(change.operation, change.module, version, own as ApplyResult);
      const unloadFailed = typeof own.unloadFailed === 'string' ? { unloadFailed: own.unloadFailed as string } : {};
      const note = typeof own.note === 'string' ? { note: own.note as string } : {};
      return { outcome: answer.outcome, loaded: answer.loaded, error: answer.error, text: answer.text, ...unloadFailed, ...note };
    });
  }

  /**
   * NB6 decision 31: while no bot child runs (none, and the last one's exit seen), an App Store route or install job
   * first brings the App Store docs up to the database's rows, under the store mutex. Null to go on; else the answer.
   */
  async storeDocsFirst(): Promise<{ status: number; error: string } | null> {
    if (resolveDataBackend() !== 'postgres') return null;
    if (this.botProcess !== null || this.unexitedChildren.size > 0) return null;
    const { takeStoreMutex, withStoreLock } = await import('../bot/internalSetup/utils/appStoreManager');
    let hold: { release(): void };
    try {
      hold = await takeStoreMutex();
    } catch (error) {
      return { status: 500, error: error instanceof Error ? error.message : String(error) };
    }
    // A pass cut by the bound keeps the mutex until it ends.
    const run = runStoreDocsPass(withStoreLock)
      .catch(error => ({ ok: false as const, cause: error instanceof Error ? error.message : String(error) }))
      .finally(() => hold.release());
    let timer: NodeJS.Timeout | undefined;
    const bound = new Promise<{ ok: false; cause: string }>(resolve => {
      timer = setTimeout(() => resolve({ ok: false, cause: `no answer within ${STORE_DOCS_PASS_MS / 1000} s` }), STORE_DOCS_PASS_MS);
    });
    try {
      const res = await Promise.race([run, bound]);
      if (res.ok) return null;
      if (res.cause === STORE_DOCS_TAG_CHANGED) {
        return { status: 503, error: "The bot's main database changed while the App Store's files were read, so nothing was changed. Try again in a moment." };
      }
      if ('local' in res && res.local) return { status: 500, error: storeDocsLocalText(res.cause) };
      return { status: 503, error: storeDocsUnreadText(res.cause) };
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * Dispatch a subscription notification through the bot process. The bot
   * owns the Discord client; web-UI-side state changes (admin grants,
   * webhook installs) reach the user this way. Best-effort - failures log
   * but never block the originating action.
   */
  async dispatchNotification(holder: HolderKey, kind: string, payload: Record<string, any>): Promise<NotifyOutcome> {
    if (!this.isRunning()) return { delivered: false, cause: 'the bot is not running' };
    try {
      const reply = await this.sendIPCMessage('notification:dispatch', { holder, kind, payload });
      const outcome = reply?.outcome;
      if (outcome && typeof outcome.delivered === 'boolean') return outcome as NotifyOutcome;
      return { delivered: false, cause: reply?.error || 'the bot gave no delivery outcome' };
    } catch (error) {
      const cause = error instanceof Error ? error.message : String(error);
      console.warn('[BotManager] Notification dispatch failed:', cause);
      return { delivered: false, cause: `can't confirm delivery: ${cause}` };
    }
  }

  /**
   * Fire-and-forget access-log event to the bot child (a member page Discord
   * sign-in). The child posts to the configured channel when the feature is enabled.
   */
  postAccessLog(info: AccessLogInfo): void {
    this.tellAccessLog('security:access-log', info);
  }

  /** The same for a sign-in to the devs' site, accepted or refused. */
  postDevSignIn(info: DevSignInInfo): void {
    this.tellAccessLog('security:dev-sign-in', info);
  }

  private tellAccessLog(type: string, data: AccessLogInfo | DevSignInInfo): void {
    if (!this.isRunning() || !this.botProcess) return;
    try {
      this.botProcess.send({ type, data });
    } catch {
      /* access logging must never affect serving */
    }
  }

  /** The parts of every module the bot process has loaded, or a sentence that says why it gave none. */
  async listModuleParts(): Promise<{ modules: ModuleParts[] } | { unread: string }> {
    if (!this.isRunning() || !this.botProcess) return { unread: 'The bot is not running.' };
    if (!this.stageReached(ipcStageOf('component:list'))) return { unread: this.notOpenText('nothing was sent to it') };
    try {
      const reply = await this.sendIPCMessage('component:list', {}, PARTS_IPC_MS);
      if (reply?.success === true && Array.isArray(reply.modules)) return { modules: reply.modules };
      const reason = typeof reply?.error === 'string' ? reply.error : 'it answered without a list';
      return { unread: `The bot could not list them: ${reason.replace(/\.$/, '')}.` };
    } catch (error) {
      const cause = noAnswerOf(error);
      if (cause === 'timeout') return { unread: `The bot did not answer within ${PARTS_IPC_MS / 1000} seconds.` };
      if (cause === 'stopped') return { unread: 'The bot stopped before it answered.' };
      return { unread: `The bot could not be asked: ${(error instanceof Error ? error.message : String(error)).replace(/\.$/, '')}.` };
    }
  }

  /**
   * Toggle a component on/off at runtime via IPC to bot process.
   */
  async toggleComponent(
    moduleName: string,
    componentType: 'command' | 'event' | 'panel',
    name: string,
    enabled: boolean
  ): Promise<any> {
    try {
      return await this.sendIPCMessage('component:toggle', {
        module: moduleName,
        componentType,
        name,
        enabled
      });
    } catch (error) {
      console.error('[BotManager] Error toggling component:', error);
      return { success: false, error: error instanceof Error ? error.message : 'Unknown error' };
    }
  }

  /**
   * Kick off slash command re-registration (includes orphan cleanup if enabled)
   * as tracked background work. Rate-limited global-command sweeps can run for
   * minutes, so callers return immediately and the UI polls the status instead
   * of blocking a request on the sweep.
   */
  startCommandCleanup(): { alreadyRunning: boolean } {
    if (this.cleanupRun?.running) return { alreadyRunning: true };
    const run: NonNullable<typeof this.cleanupRun> = { running: true, startedAt: Date.now() };
    this.cleanupRun = run;
    void (async () => {
      try {
        const result = await this.sendIPCMessage('commands:reregister', {}, IPC_TIMEOUT_MODULE_OP_MS);
        run.success = result?.success === true;
        if (!run.success) run.error = result?.error || 're-registration failed';
        if (typeof result?.note === 'string') run.note = result.note;
      } catch (error) {
        run.success = false;
        run.error = error instanceof Error ? error.message : String(error);
      } finally {
        run.running = false;
        run.finishedAt = Date.now();
        if (run.error) console.error('[BotManager] Command cleanup failed:', run.error);
      }
    })();
    return { alreadyRunning: false };
  }

  getCommandCleanupStatus(): { running: boolean; startedAt?: number; finishedAt?: number; success?: boolean; error?: string; note?: string } {
    return this.cleanupRun ? { ...this.cleanupRun } : { running: false };
  }

  async listLoadedModules(): Promise<string[] | null> {
    if (!this.isRunning()) return null;
    try {
      const res: any = await this.sendIPCMessage('module:list-loaded', {});
      if (res && res.success && Array.isArray(res.modules)) {
        return res.modules.map((m: any) => m.name).filter((n: any) => typeof n === 'string');
      }
      return null;
    } catch {
      return null;
    }
  }

  async listLoadedModuleCopies(): Promise<Array<{ name: string; path: string; version: string }> | null> {
    if (!this.isRunning()) return null;
    try {
      const res: any = await this.sendIPCMessage('module:list-loaded', {});
      if (res && res.success && Array.isArray(res.modules)) {
        return res.modules
          .filter((m: any) => typeof m.name === 'string')
          .map((m: any) => ({ name: m.name, path: typeof m.path === 'string' ? m.path : '', version: m.version || '' }));
      }
      return null;
    } catch {
      return null;
    }
  }

  /**
   * Get detailed info about loaded modules (including command types)
   */
  async listLoadedModulesDetailed(): Promise<any | null> {
    if (!this.isRunning()) return null;
    try {
      return await this.sendIPCMessage('module:list-loaded', {});
    } catch {
      return null;
    }
  }
}
