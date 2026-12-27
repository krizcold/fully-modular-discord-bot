// Data-backend boot + dispatch gates. initDataBackendLayer() runs BEFORE
// fleet init so the readiness driver exists when the first lease lands; the
// driver stays HELD until the store-identity verdict clears, so no ownership
// claim can touch a database that turns out to be the wrong one.

import { Guild, MessageFlags } from 'discord.js';
import { DataBackendKind, loadCredentials, resolveDataBackend } from '../../../../utils/envLoader';
import { randomUUID } from 'crypto';
import { Client as PgClient } from 'pg';
import { PostgresBackend, checkMoveTarget } from './postgresBackend';
import { schemaSpec } from './schemaSteps';
import { askSchemaBackup, type SchemaWork } from '../schemaBackup';
import { MainChooser, mainTagOf, probePass, setMainChooser, settleRetires, stepLayers, type ChooserDeps, type StoreReport } from './mainDatabase';
import { tieKeeper } from './tieRecord';
import { addressListInUse, parseAddressList, pgConfig, showEntry } from '../../../../utils/databaseAddress';
import { readNewestNotice, sendOwnerDm, waitNonce } from '../../../../utils/ownerMessages';
import { getNodeId } from '../../fleet/nodeIdentity';
import { getNodeName } from '../../fleet/nodeName';
import { initWorkingSet, type WorkingSetManager } from './workingSet';
import { recoverGraveyardRestores } from './fileBackend';
import type { DataUnavailableCause } from './workingSet';
import { initDataReadiness, getDataReadiness, DataReadinessDriver } from './dataReadiness';
import { evaluateRecognitionGuard, verifyStoreIdentity, readFileMarker, readMarkerStoreId, GuardVerdict } from './recognitionGuard';
import { addHeldSaver, setGuildDataBackend, isClosedForExit, closeGuildWrites, noteGuildDataServing, guildDataOpOf, bufferRestoreEvent, retiresToSettle, settledRetire } from '../dataManager';
import { getConfigProperty } from '../configManager';
import { ACK_MS, sweepLateWrites } from './replyGate';
import { logLostAnswer } from '../lostAnswer';
import { saveMark, type SaveMark } from './scopeRecord';
import { ledgerOf, runAdmitted } from './writeLedger';
import { isMaintenanceGateClosed, maintenanceText, runTracked } from '../maintenanceGate';
import { stoppedServing } from '../servingGate';

// Startup barrier bound = the acceptance window: past it something is wrong
// enough that holding clientReady longer helps nobody.
const STARTUP_BARRIER_BOUND_MS = 300_000;
const IDENTITY_RETRY_MS = 5_000;
/** A start verifies the store within seconds: past this the wait is said as an error. */
const IDENTITY_LATE_MS = 60_000;

export interface DataBootStatus {
  mode: DataBackendKind;
  state: 'file' | 'starting' | 'serving' | 'refused';
  refusalReason: string | null;
  /** While 'starting': why the data layer waits for its database (NB5 decision 9). */
  waitReason: string | null;
  /** While 'starting': the wait is for a token Discord accepts, since it refused the read of the switch notices. */
  tokenRefused?: true;
  /** While 'starting': the bot changes its database to its own schema version, or waits for that. */
  work: SchemaWork | null;
}

let bootStatus: DataBootStatus = { mode: 'file', state: 'file', refusalReason: null, waitReason: null, work: null };

export function getDataBootStatus(): DataBootStatus {
  const status = bootStatus.state === 'starting' ? bootStatus : { ...bootStatus, waitReason: null, tokenRefused: undefined, work: null };
  return status.state === 'refused' ? status : { ...status, refusalReason: null };
}

/**
 * Best-effort guildId extraction from a Discord.js event payload. Null when
 * the event has no guild context (DMs, clientReady, etc.) - those pass gates
 * unchanged. Covers {guildId} on Message/Channel/Interaction, {guild:{id}} on
 * GuildMember/Role/GuildBan, voiceStateUpdate's first arg, a MessageReaction's
 * message, a ThreadMember's thread, a PollAnswer's poll, and a Guild itself;
 * no other id is read. The tier gate reads it; the data gate and the metrics
 * read eventGuildId.
 */
export function extractGuildId(args: any[]): string | null {
  return findGuildId(args)?.id ?? null;
}

/**
 * The guild the data gate and the event metrics read: a Guild payload's id is
 * none (guildCreate, guildDelete and the like pass the data gate, and a
 * guildDelete must not record the departed guild again after metricsCleanup).
 */
export function eventGuildId(args: any[]): string | null {
  const found = findGuildId(args);
  return found && !found.fromGuild ? found.id : null;
}

function findGuildId(args: any[]): { id: string; fromGuild: boolean } | null {
  for (const arg of args) {
    if (!arg || typeof arg !== 'object') continue;
    const direct = (arg as any).guildId;
    if (typeof direct === 'string' && direct) return { id: direct, fromGuild: false };
    const nested = (arg as any).guild?.id;
    if (typeof nested === 'string' && nested) return { id: nested, fromGuild: false };
    const carried = (arg as any).message?.guildId ?? (arg as any).thread?.guildId
      ?? (arg as any).poll?.message?.guildId ?? (arg as any).poll?.channel?.guildId;
    if (typeof carried === 'string' && carried) return { id: carried, fromGuild: false };
    if (arg instanceof Guild && typeof arg.id === 'string' && arg.id) return { id: arg.id, fromGuild: true };
  }
  return null;
}

const SETTING_FIX = 'Gates stay closed; fix DATA_BACKEND/DATA_BACKEND_URL in the env editor of the bot manager (or /data/.env on a bot without a manager)';

function refuse(reason: string, mode: DataBackendKind = bootStatus.mode, fix = SETTING_FIX): void {
  bootStatus = { ...bootStatus, mode, state: 'refused', refusalReason: reason };
  closeGuildWrites();
  // The web UI keeps the address for its reads, and answers a save with the reason.
  if (lastReport !== null && lastReport.url !== null && !lastReport.held) reportStore({ ...lastReport, reason }, lastReport.tag);
  console.error(`[Data] REFUSING to serve: ${reason}`);
  console.error(`[Data] ${fix}`);
}

/** Called once at boot, before fleet init. Never throws; file mode is a no-op. */
export function initDataBackendLayer(): void {
  let verdict: GuardVerdict;
  try {
    verdict = evaluateRecognitionGuard();
  } catch (error) {
    // An invalid DATA_BACKEND value must refuse (gates closed, web UI up for
    // the fix), never crash-loop the process.
    refuse(error instanceof Error ? error.message : String(error));
    return;
  }
  if (verdict.state === 'refused') {
    refuse(verdict.reason);
    return;
  }
  if (verdict.live === 'file') {
    bootStatus = { ...bootStatus, mode: 'file', state: 'file' };
    recoverGraveyardRestores();
    return;
  }
  if (!addressListInUse()) {
    refuse('the live data backend is postgres but DATA_BACKEND_URL is not set', 'postgres');
    return;
  }
  startPostgresRuntime();
}

let tagChooser: MainChooser | null = null;
let lastReport: StoreReport | null = null;

/** The main tag of the chooser's view, undefined while it has chosen nothing or the view can't be read. */
function viewTag(): string | undefined {
  try {
    const view = tagChooser?.view();
    return view && view.generation !== null ? mainTagOf(view.generation, view.machine) : undefined;
  } catch {
    return undefined;
  }
}

/**
 * The parent's web UI reader follows the store this child serves (decisions 13 and 17); a report naming a url carries
 * its database's main tag (NB6 C23), the chooser's view unless the caller names the tag.
 */
function reportStore(report: StoreReport, tag: string | undefined = report.url === null ? undefined : viewTag()): void {
  const data: StoreReport = { ...report };
  if (tag === undefined) delete data.tag;
  else data.tag = tag;
  lastReport = data;
  if (!process.send) return;
  try {
    process.send({ type: 'data:store', data }, () => { /* a closed channel is the parent gone */ });
  } catch { /* the parent reads the database /data/.env names */ }
}

/** The chooser read a new generation or machine of the url it keeps: the last report goes again with the new tag. */
function reportMainChanged(): void {
  const last = lastReport;
  if (last === null || last.url === null) return;
  const tag = viewTag();
  if (tag === undefined || tag === last.tag) return;
  reportStore(last, tag);
}

// The wait message's nonce names this process (decision 9).
const dataProcessId = randomUUID();

/** The chooser's real sides: the list in use, one probe session per entry, the notices in the owner's DM. */
export function mainChooserDeps(): ChooserDeps {
  return {
    entries: () => parseAddressList(addressListInUse()),
    probe: entries => probePass(entries, { session: config => new PgClient(config) }),
    keeper: tieKeeper(),
    readNotice: () => readNewestNotice(),
    sendWaitDm: text => sendOwnerDm(text, waitNonce(dataProcessId)),
    markerStoreId: readMarkerStoreId,
    noticeCheckOff: () => (loadCredentials().DATA_NOTICE_CHECK || '').trim().toLowerCase() === 'off',
    nodeName: () => getNodeName(),
    onWait: (reason, tokenRefused) => {
      if (bootStatus.state === 'starting') bootStatus = { ...bootStatus, waitReason: reason, tokenRefused: tokenRefused ? true : undefined };
    },
  };
}

function startPostgresRuntime(chooser: MainChooser = new MainChooser(mainChooserDeps())): PostgresBackend {
  const backend = new PostgresBackend({ chooser, markerStoreId: readMarkerStoreId, nodeId: getNodeId, backup: askSchemaBackup });
  setMainChooser(chooser);
  tagChooser = chooser;
  lastReport = null;
  reportStore({ url: null, choosing: true });
  bootStatus = { ...bootStatus, mode: 'postgres', state: 'starting', waitReason: null, tokenRefused: undefined, work: null };
  const ws = initWorkingSet(backend);
  setGuildDataBackend(backend);
  wireDatabaseSteps(backend, chooser, ws);
  backend.start();
  void chooser.awaitChoice().then(entry => {
    if (entry !== null && !bootStatus.work) reportStore({ url: entry });
  });
  void verifyIdentityLoop(chooser, backend, initDataReadiness(backend, ws, { held: true }));
  return backend;
}

/** Decisions 11 to 13: the step's hooks, the hold's reports and the move's steps owned outside the backend. */
function wireDatabaseSteps(backend: PostgresBackend, chooser: MainChooser, ws: WorkingSetManager): void {
  // While the layout is changed the web UI gets the reason in place of the address, so it does not work on the old one.
  let held: string | null = null;
  const reportDatabase = (): void => {
    // The chooser reported why the address no longer counts, and reports the next one.
    if (backend.latchReason() !== null) return;
    const url = backend.chosenEntry();
    if (bootStatus.work) reportStore({ url: null, choosing: true, reason: bootStatus.work.text });
    else reportStore(held === null ? { url } : { url, held: true, reason: held });
  };
  backend.onHoldChanged(words => {
    held = words;
    reportDatabase();
  });
  backend.onSchemaWork(work => {
    bootStatus = { ...bootStatus, work };
    reportDatabase();
  });
  chooser.attach(backend, {
    stopServing: reason => stepLayers.stopServing(reason),
    report: report => reportStore(report),
    markForResave: () => ws.markForResave(showEntry(backend.chosenEntry() ?? ''), (shardId, count) => stepLayers.holdsShard(shardId, count)),
    startLeave: reason => stepLayers.startLeave(reason),
    mainChanged: reportMainChanged,
  });
  addHeldSaver({ resaveHeld: () => undefined, heldFiles: () => chooser.heldFiles() });
  backend.setMoveSteps({
    checkTarget: entry => checkMoveTarget(entry, readMarkerStoreId),
    exitBegan: () => chooser.exitDrainBegan(),
    claims: entry => stepLayers.claims(entry),
    settleRetires: (epoch, entry) => settleRetires(backend, epoch, entry, {
      retiresToSettle,
      settled: settledRetire,
      reached: guildId => ws.dropRetired(guildId),
      flagEpoch: flagged => ws.flagEpoch(flagged),
    }),
    moved: entry => reportStore({ url: entry }, mainTagOf(chooser.moveGeneration, chooser.moveMachine)),
    attemptEnded: () => stepLayers.attemptEnded(),
  });
}

/** Tests start the runtime with their own chooser. */
export function _startPostgresRuntime(chooser: MainChooser): PostgresBackend {
  return startPostgresRuntime(chooser);
}

async function verifyIdentityLoop(chooser: MainChooser, backend: PostgresBackend, driver: DataReadinessDriver): Promise<void> {
  const url = await chooser.awaitChoice();
  if (url === null) return;
  // A database of another schema version still carries its store id, so the identity check alone would pass it; a
  // wrong store whose provisioning keeps failing is refused by the identity check, so the two run side by side.
  const run = { schema: 'pending' as 'pending' | 'provisioned' | 'stopped', done: false };
  const provisioning = backend.provisionVerdict().then(verdict => {
    if (verdict.state === 'mismatch') {
      if (run.done) return;
      run.done = true;
      refuse(`the database holds schema version ${verdict.found}, and this bot reads only version ${schemaSpec().version}`, 'postgres',
        'Gates stay closed; point DATA_BACKEND_URL at a database of this bot\'s schema version in the env editor of the bot manager (or /data/.env on a bot without a manager)');
      return;
    }
    if (verdict.state === 'shape') {
      if (run.done) return;
      run.done = true;
      refuse(verdict.reason, 'postgres', verdict.fix);
      return;
    }
    run.schema = verdict.state;
  });
  const ended = () => run.done || run.schema === 'stopped';
  let identityOk = false;
  let logged = false;
  let lateLogged = false;
  let waitsFor = '';
  let since = performance.now();
  for (;;) {
    if (ended()) return;
    if (bootStatus.work) since = performance.now();
    let askedWhilePending = false;
    if (!identityOk) {
      askedWhilePending = run.schema === 'pending';
      try {
        const verdict = await verifyStoreIdentity(pgConfig(backend.chosenEntry() ?? url), run.schema === 'provisioned');
        if (!verdict.ok) {
          // A store still provisioning carries no identity yet (a store
          // mid-restore): waited on like an unreachable one, never refused.
          if (!verdict.pending && !run.done) {
            run.done = true;
            refuse(verdict.reason, 'postgres');
            return;
          }
          waitsFor = verdict.reason;
        } else if (readFileMarker()?.storeId) {
          // Only once the marker holds the store id (minted by the backend's
          // own provisioning): hydration cannot proceed any earlier anyway, and
          // adopting it now makes a later URL swap detectable from the very
          // next boot.
          identityOk = true;
        } else {
          waitsFor = 'this machine has not recorded the store id yet';
        }
      } catch (error) {
        waitsFor = `the database could not be read: ${error instanceof Error ? error.message : String(error)}`;
      }
      if (ended()) return;
    }
    if (identityOk && run.schema === 'provisioned') {
      run.done = true;
      driver.release();
      bootStatus = { ...bootStatus, state: 'serving', waitReason: null };
      noteGuildDataServing();
      console.log('[Data] Postgres store identity verified; serving');
      return;
    }
    if (!logged) {
      console.log("[Data] Checking that the database is this bot's own; no server data is used until that is confirmed");
      logged = true;
    }
    if (!lateLogged && performance.now() - since >= IDENTITY_LATE_MS) {
      lateLogged = true;
      const cause = identityOk ? 'the schema of the database is not confirmed yet' : waitsFor;
      console.error(`[Data] After ${IDENTITY_LATE_MS / 1000} s the bot still can't confirm that the database is its own (${cause}); it serves no server data and keeps checking. Check that the database runs and that DATA_BACKEND_URL points at it.`);
    }
    // Provisioning passed during that check, so the store id can be adopted now.
    if (!identityOk && askedWhilePending && run.schema === 'provisioned') continue;
    const retry = new Promise<void>(resolve => {
      const t = setTimeout(resolve, IDENTITY_RETRY_MS);
      t.unref();
    });
    await (run.schema === 'pending' ? Promise.race([retry, provisioning]) : retry);
  }
}

/**
 * Startup barrier: holds clientReady dispatch (module fan-out + internal
 * files) until the initial lease set is hydrated, bounded. On timeout the
 * fan-out proceeds and every skipped guild is logged by id - never a silent
 * default-valued sweep.
 */
export async function awaitDataStartupBarrier(): Promise<void> {
  const readiness = getDataReadiness();
  if (!readiness) return;
  const outcome = await readiness.awaitInitialHydration(STARTUP_BARRIER_BOUND_MS);
  if (outcome === 'timeout') {
    const skipped = readiness.unreadyGuilds();
    console.error(`[Data] Startup barrier timed out after ${STARTUP_BARRIER_BOUND_MS / 1000}s; proceeding with ${skipped.length} owned guild(s) not hydrated`);
    for (const guildId of skipped) {
      console.error(`[Data] Startup proceeding without guild ${guildId} (working set not ready)`);
    }
  }
}

/** The dispatch gate's answer for a guild action (R1-J2): admit, or the cause that holds it. */
export type GateCause = 'admit' | HoldCause;
export type HoldCause = 'stopping' | 'maintenance' | 'refused' | 'moved' | 'not-served' | 'loading';
const FINAL_CAUSES = new Set<GateCause>(['stopping', 'maintenance', 'refused', 'moved']);
const HOLD_POLL_MS = 50;
/** A panel action's or a console invoke's hold, which no Discord deadline bounds: 2.5 s, as the data route waits. */
export const ENTRY_WAIT_MS = 2500;

/**
 * One reading of the gate for a guild action (notes/BT.md, "R1-J2 design sheet (L0): final"). Every hold reads it
 * afresh at each poll. since is the hold's start.
 */
export function gateCauseNow(guildId: string, since: number): GateCause {
  if (isClosedForExit()) return 'stopping';
  if (isMaintenanceGateClosed()) return 'maintenance';
  if (bootStatus.state === 'refused') return 'refused';
  // A graveyard restore or a namespace delete of the guild runs: held until it ends.
  if (guildDataOpOf(guildId)) return 'loading';
  const readiness = getDataReadiness();
  if (!readiness || resolveDataBackend() === 'file') return 'admit';
  return readiness.causeOf(guildId, since);
}

/**
 * Holds a guild action until the guild takes writes, a final cause, or deadlineAt (a performance.now() time), where
 * one more reading decides. Admitted, it carries the mark its handler's confirmSaved counts from.
 */
export async function admitGuildAction(guildId: string, deadlineAt: number): Promise<{ cause: 'admit'; mark: SaveMark } | { cause: HoldCause; mark: null }> {
  const since = performance.now();
  for (;;) {
    const cause = gateCauseNow(guildId, since);
    // NB4 decision 6: asked right before the admission, after every await of the hold.
    if (cause === 'admit') return stoppedServing() ? { cause: 'not-served', mark: null } : { cause, mark: saveMark() };
    const left = deadlineAt - performance.now();
    // NB7 decision 19: a set lease never gains a shard while the process runs, so an unleased guild never becomes served.
    if (FINAL_CAUSES.has(cause) || (cause === 'not-served' && getDataReadiness()?.leaseSet()) || left <= 0) return { cause, mark: null };
    await new Promise<void>(resolve => setTimeout(resolve, Math.min(HOLD_POLL_MS, left)));
  }
}

const LOADING_TEXT = "This server's data is still loading, try again in a moment.";
const CAUSE_TEXTS: Record<Exclude<HoldCause, 'loading' | 'maintenance'>, string> = {
  stopping: 'The bot is stopping; please try again in a moment.',
  refused: "This bot's data storage is currently unavailable; please contact the server operator.",
  moved: "Another bot process took over this server's data; please try again in a moment.",
  'not-served': "This server's data is not served by this bot process right now; please try again in a moment.",
};

/** The member's and the web panel's text for a held action; the loading notice is operator-editable in config.json. */
export function gateCauseText(cause: HoldCause): string {
  if (cause === 'maintenance') return maintenanceText();
  return cause === 'loading' ? noticeText('outageNotice.dataLoading', LOADING_TEXT) : CAUSE_TEXTS[cause];
}

/** The console invoke's text for a held action, in its own style. */
export function gateConsoleText(cause: HoldCause, guildId: string): string {
  switch (cause) {
    case 'stopping': return 'the bot is stopping; try again in a moment';
    case 'maintenance': return maintenanceText();
    case 'refused': return "the bot's data storage is unavailable; contact the server operator";
    case 'moved': return `another bot process took over guild ${guildId}'s data; try again in a moment`;
    case 'not-served': return `guild ${guildId}'s data is not served by this bot process right now; try again in a moment`;
    default: return `guild ${guildId}'s data is still loading; try again in a moment`;
  }
}

// One hold per interaction: the internal dispatcher and every module listener await the same one, which sends its
// one refusal. An admitted interaction keeps its admission mark for runAsAdmitted.
const interactionHolds = new WeakMap<object, Promise<GateCause>>();
const admissions = new WeakMap<object, SaveMark>();

function holdInteraction(interaction: any, guildId: string): Promise<GateCause> {
  let hold = interactionHolds.get(interaction);
  if (!hold) {
    hold = (async () => {
      // Counted from the emit, the deadline the reply gate acknowledges by; with no ledger, from now.
      const openedAt = ledgerOf(interaction)?.openedAt ?? performance.now();
      const held = await admitGuildAction(guildId, openedAt + ACK_MS);
      if (held.cause === 'admit') admissions.set(interaction, held.mark);
      else await politeReject(interaction, gateCauseText(held.cause));
      return held.cause;
    })();
    interactionHolds.set(interaction, hold);
  }
  return hold;
}

/**
 * Runs a gated listener's handler from its interaction's admission, so its confirmSaved counts from there. Once this
 * process stopped serving its shards (NB4 decision 6) no handler is called, whatever the gate awaited before.
 */
export function runAsAdmitted<T>(args: any[], fn: () => T): T | undefined {
  if (stoppedServing()) return undefined;
  const mark = admissions.get(args[0] as object);
  return mark ? runAdmitted(mark, fn) : fn();
}

/**
 * The internal dispatcher's listener (clientInitializer.ts): the gate, the dispatch from the admission, then the reply
 * gate's sweep of the interaction, which the listener does not wait on.
 */
export async function dispatchGated(eventName: string, args: any[], dispatch: (...args: any[]) => Promise<void>): Promise<void> {
  // A buffered event's replay goes through this gate again, so it meets every check a new event meets.
  if (!(await gateEventDispatch(eventName, args, () => { void dispatchGated(eventName, args, dispatch); }))) return;
  await runTracked(() => runAsAdmitted(args, () => dispatch(...args)));
  if (eventName === 'interactionCreate') void sweepLateWrites(args[0]);
}

/**
 * Shared dispatch gate. True = dispatch now. An interaction meets its one hold and, refused, one polite ephemeral
 * reply with the cause - the gate NEVER acks/defers on a handler's behalf. Non-interaction events buffer for replay
 * (or drop when the shard is not leased here and no set is held for the guild; a held frozen or fenced set dispatches
 * them); file-mode guilds pass them through, and so do events whose guild comes
 * from a Guild payload (guildCreate, guildDelete and the like), which only the tier gate reads.
 */
export async function gateEventDispatch(eventName: string, args: any[], replay: () => void): Promise<boolean> {
  if (isMaintenanceGateClosed()) {
    const first = args[0];
    if (first && typeof first.isRepliable === 'function') await holdInteraction(first, eventGuildId(args) ?? '');
    return false;
  }
  if (eventName === 'clientReady') {
    await awaitDataStartupBarrier();
    return true;
  }
  const guildId = eventGuildId(args);
  if (!guildId) return true;
  const first = args[0];
  if (first && typeof first.isRepliable === 'function') return (await holdInteraction(first, guildId)) === 'admit';
  // Unresolvable backend configuration: guild-scoped dispatch stays closed.
  if (bootStatus.state === 'refused') return false;
  const readiness = getDataReadiness();
  if (!readiness || resolveDataBackend() === 'file') return !bufferRestoreEvent(guildId, replay);
  return readiness.admitEvent(guildId, replay);
}

/**
 * Whether this Postgres process's set lease leaves out the guild's shard, so another machine runs it (NB7 decisions 2
 * and 19). Synchronous; false on a JSON bot, before the lease is set, and once this process stopped serving (NB4's own
 * answer covers that).
 */
export function servedElsewhere(guildId: string): boolean {
  if (resolveDataBackend() !== 'postgres' || stoppedServing()) return false;
  const readiness = getDataReadiness();
  return !!readiness && readiness.leaseSet() && !readiness.servesGuild(guildId);
}

/**
 * The operator data route's gate (ipcDataHandler): the interaction wait, with the route's own texts. Panel actions
 * and the console invoke hold through admitGuildAction.
 */
export async function awaitGuildDataReady(guildId: string): Promise<boolean> {
  if (bootStatus.state === 'refused') return false;
  const readiness = getDataReadiness();
  if (!readiness || resolveDataBackend() === 'file') return true;
  return readiness.admitInteraction(guildId);
}

/** Config-backed notice text, resolved at reply time so edits apply without restart. */
function noticeText(property: string, fallback: string): string {
  const value = getConfigProperty<string>(property);
  return typeof value === 'string' && value.trim() !== '' ? value : fallback;
}

/** User-visible text for a refused write; the database-unreachable notice is operator-editable in config.json. */
export function dataUnavailableMessage(causeKey: DataUnavailableCause): string {
  if (causeKey === 'maintenance') return 'The bot is in maintenance, so your change was not saved. Please try again later.';
  if (causeKey === 'node-stopping') return 'The bot is restarting, so your change was not saved. Please try again in a moment.';
  if (causeKey === 'storage-failing') return "The bot cannot write to its disk right now, so your change was not saved. Please try again later or contact support.";
  if (causeKey === 'database-backlog') return "The bot's database is behind on saving changes, so your change was not saved. Please try again in a moment.";
  return causeKey === 'guild-fenced'
    ? "Another bot process took over this server's data; please try again in a moment."
    : noticeText('outageNotice.databaseUnreachable', "The bot's database is currently unreachable, so your change was not saved. Please try again later or contact support.");
}

async function politeReject(interaction: any, content: string): Promise<void> {
  try {
    if (typeof interaction.isAutocomplete === 'function' && interaction.isAutocomplete()) {
      if (typeof interaction.respond === 'function') await interaction.respond([]).catch((error: unknown) => logLostAnswer(interaction, error));
      return;
    }
    if (interaction.isRepliable() && !interaction.replied && !interaction.deferred) {
      await interaction.reply({ content, flags: MessageFlags.Ephemeral }).catch((error: unknown) => logLostAnswer(interaction, error));
    }
  } catch { /* the gate must never throw into dispatch */ }
}
