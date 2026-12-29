import * as fs from 'fs';
import type { ClientConfig, QueryConfig } from 'pg';
import { parseAddressList, type ListEntry } from '../../../../utils/databaseAddress';
import type { DatabaseChooser, LatchCause, PostgresBackend, Standing } from './postgresBackend';
import type { RetireOutcome } from './backend';
import { machineList, sortedMachines, type NoticeRead } from '../../../../utils/ownerMessages';
import { SAVE_ORDER_READ_SQL, saveOrderOf, type SaveOrderRow } from '../../fleet/saveOrderSql';
import { lineageOf } from './storeLineage';
import { namesSchemaVersion } from './storeShape';
import {
  forgottenWhy, heldBack, memoryTieFile, recordsOf, replacedBy, sameServer, SEEN_FILE_SHOWN, seenOf, servers, TIE_FILE_SHOWN, TieKeeper, unaccounted, writable,
  type KeptPass, type Seen, type SeenMain, type StandingSide, type TieRecord, type Ties,
} from './tieRecord';

export type { SaveOrderRow };

export type { NoticeRead };

/**
 * Choosing the main database among the addresses of DATA_BACKEND_URL (NB5 decisions 4 to 6 and 9).
 * `decideMain` is pure: it decides from one probe pass and, at generation 1 or above, the newest switch notice.
 */

export interface AnsweredProbe {
  kind: 'answered';
  /** The display form `<host>:<port>/<database>`. */
  address: string;
  /** The raw entry of the list, used to build a pool. */
  entry: string;
  inRecovery: boolean;
  readOnly: boolean;
  generation: number;
  machine: string | null;
  since: string | null;
  sysid: string | null;
  started: string;
  storeId: string | null;
  /** NB62: the store ids this store continues (meta 'store_lineage', written by a migration); empty with no row. */
  lineage?: string[];
  /** The text of the schema_version row, null with no row; decideMain does not read it. */
  schemaVersion?: string | null;
  /** NX5 decision 8: the save order on this database; 'unknown' when its read failed or the pass bound came first. */
  saveOrder?: SaveOrderRow | null | 'unknown';
  /** Why the save order read 'unknown', in connectCause's words. */
  saveOrderCause?: string;
}

export interface RefusedProbe {
  kind: 'refused';
  address: string;
  entry: string;
}

export interface FailedProbe {
  kind: 'failed';
  address: string;
  entry: string;
  cause: string;
  loggedIn?: true;
}

export type Probe = AnsweredProbe | RefusedProbe | FailedProbe;

export type WaitOutcome =
  | 'unreachable' | 'login-refused' | 'mixed-stores' | 'tie' | 'replaced' | 'no-main' | 'behind-notice' | 'cant-check'
  | 'unknown-store';

export type Decision =
  | { outcome: 'chosen'; chosen: AnsweredProbe; generation: number; machine: string | null; logs: string[] }
  | { outcome: 'needs-notice'; chosen: AnsweredProbe; generation: number; logs: string[] }
  | { outcome: WaitOutcome; reason: string; logs: string[]; failed: FailedProbe[] };

export interface DecideOptions {
  markerStoreId: string | null;
  noticeCheckOff: boolean;
  /** NB62: a boot follows a store whose lineage holds the marker's id; a running process never does. */
  follow?: boolean;
  /** Who decides without following: a bot process (the default) keeps its store; the web UI has no process to name. */
  caller?: 'process' | 'webui';
  /** NB103: the recorded ties after this pass, or why they cannot be read; absent, no record. */
  ties?: Ties;
  /** NB130: the newest mains seen, this pass included, or why they cannot be read; absent, none. */
  seen?: Seen;
}

/** NB62: whether a store answered continues the marker's store through a migration. */
export const continuesStore = (p: AnsweredProbe, marker: string | null): boolean =>
  marker !== null && p.storeId !== null && p.storeId !== marker && (p.lineage ?? []).includes(marker);

/** NB62: what the bot says about a store a migration made from this machine's store. */
export const lineageTexts = {
  made: (storeId: string, marker: string) => `store ${storeId}, which a migration made from this machine's store ${marker}`,
  follow: (address: string, storeId: string, marker: string) =>
    `[Database] ${address} holds ${lineageTexts.made(storeId, marker)}; this machine follows it`,
  kept: (storeId: string, marker: string) =>
    `${lineageTexts.made(storeId, marker)}; this bot process keeps the store it started with, so restart the bot to follow it`,
  later: (storeId: string, marker: string) =>
    `${lineageTexts.made(storeId, marker)}; the bot follows it at its next start`,
};

/** Decision 4: an address whose generation or store id could not be read may hold the main, so it blocks a choice. */
const UNREADABLE_CAUSE = /^an unreadable (generation|store id)\b/;

const withMachine = (address: string, machine: string | null) => (machine ? `${address} (${machine})` : address);

function failedClause(failed: FailedProbe[], refused: RefusedProbe[]): string {
  const parts = [
    ...refused.map(p => `${p.address}: refused the login (SQLSTATE 28000)`),
    ...failed.map(p => `${p.address}: ${p.cause}`),
  ];
  return parts.join(', ');
}

/** The way out of a choice that waits for a token; the web UI's answers know such a wait by it. */
export const NO_TOKEN_STEP = '; set DISCORD_TOKEN in the env editor of the bot manager (or /data/.env on a bot without a manager), then start the bot';

type FailedNotice = { cause: string; status?: number; tokenRefused?: true; tokenMissing?: true };

/** What someone must do before the notices can be read; empty when the next read may succeed by itself. */
function noticeStep(notice: FailedNotice): string {
  return notice.tokenMissing ? NO_TOKEN_STEP
    : notice.tokenRefused ? '; correct DISCORD_TOKEN in the env editor of the bot manager (or /data/.env on a bot without a manager), then restart the bot'
    : notice.status !== undefined && notice.status >= 400 && notice.status < 500 && notice.status !== 429
    ? "; fix the bot's DMs with its owner, or set DATA_NOTICE_CHECK=off to rely on the databases alone"
    : '';
}

/** The DM text names the notices; a missing or refused token names its fix, any other 4xx than 429 the override (decision 9). */
export function cantCheckText(address: string, generation: number, notice: FailedNotice): string {
  return `can't confirm that ${address} (generation ${generation}) is still the main: the switch notices could not be read (${notice.cause})${noticeStep(notice)}`;
}

export function usingLine(address: string, generation: number, machine: string | null): string {
  return generation === 0
    ? `[Database] Using ${address}: it accepts writes and no main generation is recorded`
    : `[Database] Using ${address} (generation ${generation}, ${machine ?? 'no machine named'}): the database that accepts writes with the highest main generation`;
}

export function decideMain(probes: Probe[], notice: NoticeRead | undefined, opts: DecideOptions): Decision {
  const logs: string[] = [];
  const failed: FailedProbe[] = probes.filter((p): p is FailedProbe => p.kind === 'failed');
  const refused = probes.filter((p): p is RefusedProbe => p.kind === 'refused');
  const answered: AnsweredProbe[] = [];
  for (const p of probes) {
    if (p.kind !== 'answered') continue;
    if (continuesStore(p, opts.markerStoreId)) {
      if (opts.follow) {
        logs.push(lineageTexts.follow(p.address, p.storeId!, opts.markerStoreId!));
        answered.push(p);
      } else {
        const text = (opts.caller === 'webui' ? lineageTexts.later : lineageTexts.kept)(p.storeId!, opts.markerStoreId!);
        failed.push({ kind: 'failed', address: p.address, entry: p.entry, cause: text, loggedIn: true });
        logs.push(`[Database] Ignoring ${p.address}: it holds ${text}`);
      }
      continue;
    }
    if (p.storeId !== null && opts.markerStoreId !== null && p.storeId !== opts.markerStoreId) {
      failed.push({ kind: 'failed', address: p.address, entry: p.entry, cause: `another bot's store (${p.storeId})`, loggedIn: true });
      logs.push(`[Database] Ignoring ${p.address}: it holds another bot's store (${p.storeId}), not this machine's (${opts.markerStoreId})`);
      continue;
    }
    answered.push(p);
  }
  const wait = (outcome: WaitOutcome, reason: string): Decision => ({ outcome, reason, logs, failed });
  const unreadable = failed.filter(p => UNREADABLE_CAUSE.test(p.cause));
  const unreadableWait = (): Decision | null => (unreadable.length > 0
    ? wait('no-main', `can't confirm which database is the main: ${failedClause(unreadable, [])}; the bot waits until those rows can be read or the owner switches in the Bot Manager`)
    : null);

  if (answered.length === 0) {
    const blocked = unreadableWait();
    if (blocked) return blocked;
    if (failed.some(p => p.loggedIn)) {
      return wait('unreachable', `No database in DATA_BACKEND_URL can be used (${failedClause(failed, refused)})`);
    }
    if (refused.length > 0) {
      return wait('login-refused', "Every database in DATA_BACKEND_URL that answers refuses the bot's login (SQLSTATE 28000); the Bot Manager blocks the login during maintenance");
    }
    return wait('unreachable', `No database in DATA_BACKEND_URL answers (${failedClause(failed, refused)})`);
  }

  if (opts.markerStoreId === null) {
    const stores = new Map<string, string>();
    for (const p of answered) if (p.storeId !== null && !stores.has(p.storeId)) stores.set(p.storeId, p.address);
    if (stores.size >= 2) {
      const list = [...stores].map(([id, address]) => `store ${id} at ${address}`).join(', ');
      return wait('mixed-stores', `DATA_BACKEND_URL reaches databases of different bots (${list}) and this machine records no store id yet; remove the wrong address`);
    }
  }

  const top = Math.max(...answered.map(p => p.generation));
  const atTop = answered.filter(p => p.generation === top);
  const topRow = atTop[0];
  const writableTop = servers(atTop.filter(writable));

  if (writableTop.length >= 2) {
    const [a, b] = writableTop;
    return wait('tie', tieText(top, withMachine(a[0].address, a[0].machine), withMachine(b[0].address, b[0].machine)));
  }

  if (writableTop.length === 0) {
    const lower = answered.filter(p => writable(p) && p.generation < top).sort((x, y) => y.generation - x.generation);
    if (lower.length > 0) {
      const old = lower[0];
      return wait('replaced', replacedText(old.address, old.generation, old.machine, topRow.machine, topRow.since, top));
    }
    const kinds = atTop.map(p => `${p.address} is ${p.inRecovery ? 'a live copy' : 'read-only'}`).join(', ');
    const g = topRow.machine ? `${top} (${topRow.machine})` : `${top}`;
    return unreadableWait() ?? wait('no-main', `No address in DATA_BACKEND_URL reaches a database that accepts writes at main generation ${g}: ${kinds}; the bot waits until the main answers or the owner switches in the Bot Manager`);
  }

  const blocked = unreadableWait();
  if (blocked) return blocked;

  const chosen = writableTop[0][0];
  for (const p of answered) {
    if (writable(p) && p.generation < top) {
      logs.push(`[Database] Ignoring ${p.address}: it accepts writes at generation ${p.generation}, below generation ${top} of ${chosen.machine ?? 'the main'}, so it is a replaced main`);
    }
  }
  const pick = (): Decision => {
    const held = recordHolds(opts, chosen, opts.markerStoreId, probes);
    return held !== null ? wait(held.outcome, held.reason) : { outcome: 'chosen', chosen, generation: top, machine: chosen.machine, logs };
  };
  if (top === 0) return pick();
  if (notice === undefined) return { outcome: 'needs-notice', chosen, generation: top, logs };
  if (notice.kind === 'failed') {
    if (opts.noticeCheckOff) {
      logs.push(`[Database] The switch notices could not be read (${notice.cause}); DATA_NOTICE_CHECK is off, so the choice rests on the databases alone`);
      return pick();
    }
    return wait('cant-check', cantCheckText(chosen.address, top, notice));
  }
  if (notice.kind === 'notice') {
    const machines = machinesOf(notice);
    if (machines.length >= 2) {
      if (notice.generation > top) return wait('behind-notice', behindNoticeText(chosen.address, top, chosen.machine, { ...notice, machines }));
      if (notice.generation === top) return wait('tie', noticeTieText(top, machines));
      return wait('tie', noticeAboveTieText(notice.generation, machines, chosen.address, top, chosen.machine));
    }
    if (notice.generation > top) {
      return wait('behind-notice', behindNoticeText(chosen.address, top, chosen.machine, notice));
    }
    if (notice.generation === top && notice.machine !== chosen.machine) {
      return wait('tie', tieText(top, withMachine(chosen.address, chosen.machine), withMachine(notice.machine, notice.machine)));
    }
  }
  return pick();
}

/** NB103: why the recorded ties keep this database from being chosen in this pass; null when they do not. */
function tieHolds(ties: Ties | undefined, chosen: AnsweredProbe, markerStoreId: string | null, answers: Probe[]): string | null {
  if (ties === undefined) return null;
  if (ties.kind === 'unreadable') return tieUnreadableText(ties.cause);
  const held = heldBack(ties.records, chosen, markerStoreId, answers);
  return held && tieStandsText(held.record, held.standing);
}

/** Why the records keep this database from being the main in this pass: a tie (NB103), then a newer main seen (NB130). */
function recordHolds(records: Pick<DecideOptions, 'ties' | 'seen'>, chosen: AnsweredProbe, markerStoreId: string | null, answers: Probe[]): { outcome: WaitOutcome; reason: string } | null {
  const tie = tieHolds(records.ties, chosen, markerStoreId, answers);
  if (tie !== null) return { outcome: 'tie', reason: tie };
  if (records.seen === undefined) return null;
  if (records.seen.kind === 'unreadable') return { outcome: 'no-main', reason: seenUnreadableText(records.seen.cause) };
  const newer = replacedBy(records.seen.mains, chosen, markerStoreId, answers);
  return newer && { outcome: 'replaced', reason: newerSeenText(newer, chosen, answers, forgottenWhy(records.seen, newer, chosen, markerStoreId, answers)) };
}

/** What the recorded main's address shows in this pass. */
function newerNow(at: string[], answers: Probe[]): string {
  const p = answers.find(a => at.includes(a.address));
  if (!p) return `${at[0]} is not in DATA_BACKEND_URL`;
  if (p.kind === 'failed') return `${p.address} could not be checked (${p.cause})`;
  if (p.kind === 'refused') return `${p.address} refuses the bot's login (SQLSTATE 28000)`;
  return `${p.address} now holds generation ${p.generation}`;
}

/** The end of the wait that the recorded addresses bring; after a tie, each one this pass does not account for has to answer as a copy. */
function copyEnd(others: string[], missing: string[]): string {
  if (missing.length > 1) return `once a single check finds ${machineList(missing)} as its live copies`;
  return `once ${missing[0] ?? others.join(' or ')} answers as its live copy`;
}

/** NB130: a database is held back because the bot has seen a newer main; `unwritten` says why a restart would forget that main. */
export function newerSeenText(seen: SeenMain, chosen: AnsweredProbe, answers: Probe[], unwritten?: string): string {
  const { generation, addresses } = seen;
  const mine = addressesOf(answers, chosen);
  const others = addresses.filter(a => !mine.includes(a));
  const missing = seen.machine === null ? unaccounted(seen, chosen, answers) : others.slice(0, 1);
  const now = seen.machine === null ? (missing.length > 0 ? missing : others).map(a => newerNow([a], answers)).join(', ') : newerNow(others, answers);
  const about = [seen.machine, seen.since && `since ${seen.since}`, addresses.length > 0 && `at ${machineList(addresses)}`].filter(Boolean).join(', ');
  const ends = [`once the newer main answers at generation ${generation} or above`, `once ${chosen.address} holds a generation above ${generation}`,
    ...(others.length > 0 ? [copyEnd(others, missing)] : [])];
  return `can't confirm that ${withMachine(chosen.address, chosen.machine)} is the main: it holds generation ${chosen.generation}, and the bot has seen main generation ${generation}${about && ` (${about})`}${others.length > 0 ? `; ${now}` : ''}. The bot stays stopped. It goes on ${ends.slice(0, -1).join(', ')}, or ${ends[ends.length - 1]}. To use ${chosen.address} instead, open the Database screen of its machine in the Bot Manager and press Keep this machine as the main; press it again while the generation it names is not above ${generation}. When no Bot Manager runs that database, make sure that no newer one runs, then delete ${SEEN_FILE_SHOWN}, which the bot reads at every check${unwritten === undefined ? '' : `. ${SEEN_FILE_SHOWN} ${unwritten}, so a restart before it is written forgets that newer main`}`;
}

/** NB130: a restart the bot process would ask for by itself waits, because the newest main it has seen is not on file. */
export function restartWaitsText(why: string): string {
  return `${SEEN_FILE_SHOWN} ${why}, so it does not hold the newest main database this bot process has seen, and a restart would forget that main. The process does not restart or stop by itself until the file holds it, and tries again at every check. Repair the disk or the file; a restart by hand ends the wait without that record`;
}

/** NB130: no change of the shard count starts or goes on while the newest main this machine's bot process has seen is not on file. */
export function reshardWaitsText(node: string, why: string): string {
  return `${SEEN_FILE_SHOWN} on ${node} ${why}, so a restart there would forget the newest main database its bot process has seen; repair the disk or the file; the bot tries again at every check`;
}

/** NB130: the file of the newest main cannot be read, so nothing is chosen. */
export function seenUnreadableText(cause: string): string {
  return `${SEEN_FILE_SHOWN} cannot be read (${cause}), so the bot can't confirm whether it has seen a newer main; it chooses no database and reads that file again at every check. Repair the file, or delete it once no database runs but the main of this bot`;
}

const countOf = (sides: unknown[]) => (sides.length === 2 ? 'two' : String(sides.length));

/** T1: a record keeps a database from being chosen, or a hold from ending. */
export function tieStandsText(record: TieRecord, standing: StandingSide[]): string {
  const names = machineList(record.sides.map(s => withMachine(s.addresses[0], s.machine)));
  const [above, orBelow] = record.generation === 0 ? ['main generation 2 or higher', ''] : ['a higher main generation', ' or with another generation'];
  return `The bot found ${countOf(record.sides)} databases that accepted writes at main generation ${record.generation}, ${names}, and can't confirm which is the main: ${standing.map(s => s.why).join(', ')}. It chooses a database again once one holds ${above}, or once a single check finds one main and every other one of them answering as a live copy${orBelow}. To choose now, open the Database screen of the machine to keep, in its Bot Manager, and press Keep this machine as the main. When that screen shows a copy, stop the bot and the database on the other machine, then press Take over. Both also work when the other machine is gone. When no Bot Manager runs the database to keep, make sure that the other one no longer runs, then delete ${TIE_FILE_SHOWN}, which the bot reads at every check`;
}

const tieUnreadable = (cause: string) => `${TIE_FILE_SHOWN} cannot be read (${cause}), so the bot can't confirm whether two databases still stand as mains`;

/** T2: the record's file cannot be read, so nothing is chosen. */
export function tieUnreadableText(cause: string): string {
  return `${tieUnreadable(cause)}; it chooses no database and reads that file again at every check. Repair the file, or delete it once only one database of this bot runs`;
}

const refusedBySeen = (reason: string): boolean => reason.includes(SEEN_FILE_SHOWN);

/** Whether a record of a tie or of a newer main refused a choice: no retry gets past either, and both texts end with the way out. */
export const refusedByRecord = (reason: string): boolean => reason.includes(TIE_FILE_SHOWN) || refusedBySeen(reason);

export const READER_ERROR = 'data backend unreachable';

const reasonOf = (cause: string): string => (cause.startsWith(`${READER_ERROR} (`) ? cause.slice(READER_ERROR.length + 2, -1) : cause);

/** A cause that names the database's schema version, as a sentence; null for any other cause. */
export function versionSentence(cause: string): string | null {
  if (!namesSchemaVersion(cause)) return null;
  const why = reasonOf(cause).replace(/; nothing was changed$/, '').replace(/^it /, 'the bot ');
  return `${why[0].toUpperCase()}${why.slice(1)}.`;
}

/** The answer to a read or a save that the database's version refuses or a change of it holds back; null for any other cause. */
export function versionText(cause: string, what: string, nothing: string): string | null {
  const why = versionSentence(cause);
  return why === null ? null : `Can't read ${what} from the database; ${nothing}. ${why}`;
}

/** The answer to a read or a save that a record of a tie or of a newer main refuses; null for any other cause. */
export function recordRefusalText(cause: string, what: string, nothing: string): string | null {
  if (!refusedByRecord(cause)) return null;
  const why = reasonOf(cause);
  return `Can't read ${what} from the database; ${nothing}. ${why[0].toUpperCase()}${why.slice(1)}.`;
}

/** T4: a serving bot goes on after one sight of a tie. */
function tieServingText(record: TieRecord, address: string, machine: string | null, mine: string[]): string {
  const own = record.sides.find(s => s.addresses.some(a => mine.includes(a)));
  const names = record.sides.map(s => (s === own ? `${withMachine(address, machine)}, which this process uses,` : withMachine(s.addresses[0], s.machine)));
  const [other, again] = record.sides.length === 2 && own ? ['the other one', 'both'] : ['every other one', 'them'];
  return `[Database] One check found ${countOf(record.sides)} databases that accepted writes at main generation ${record.generation}: ${machineList(names)}. The bot goes on with ${address} and stops when a later check finds ${again} again. Until a check finds ${address} as the main and ${other} as a live copy${record.generation === 0 ? '' : ' or with another generation'}, a restart or an outage of ${address} also stops it until the owner chooses one in the Bot Manager`;
}

export function tieText(generation: number, first: string, second: string): string {
  return `Two databases accept writes at main generation ${generation}: ${first} and ${second}; can't confirm which is the main, so the bot stays stopped until the owner chooses one in the Bot Manager`;
}

export function replacedText(address: string, generation: number, machine: string | null, newMachine: string | null, date: string | null, newGeneration: number): string {
  return `The database at ${address} (generation ${generation}, ${machine ?? 'no machine named'}) was replaced by ${newMachine ?? 'another machine'} on ${date ?? 'an unknown date'} (generation ${newGeneration}); the bot stays stopped. If that database is on this machine, rejoin it as a live copy in the Bot Manager; otherwise join the new main's code, or add its address to DATA_BACKEND_URL`;
}

const wasReplacedText = (address: string, generation: number, machine: string | null, date: string | null, newGeneration: number) =>
  `This bot process's database ${address} (generation ${generation}) was replaced by ${machine ?? 'another machine'} on ${date ?? 'an unknown date'} (generation ${newGeneration})`;

/** The machines a notice read names, its own machine when the read gave none. */
export function machinesOf(notice: { machine: string; machines?: string[] }): string[] {
  return notice.machines ?? [notice.machine];
}

const announced = (generation: number, machines: string[]) =>
  `${machines.length} machines announced main generation ${generation} in the switch notices (${machineList(machines)})`;

/** NB24: a tie in the switch notices at the generation of the database chosen. */
export function noticeTieText(generation: number, machines: string[]): string {
  return `${announced(generation, machines)}; can't confirm which is the main, so the bot stays stopped until the owner chooses one in the Bot Manager`;
}

/** NB24: a tie in the switch notices below the generation of the database chosen. */
export function noticeAboveTieText(generation: number, machines: string[], address: string, held: number, machine: string | null): string {
  return `${announced(generation, machines)}; ${address} holds generation ${held} (${machine ?? 'no machine named'}), but no switch notice above generation ${generation} naming one machine has been read, so the bot stays stopped until one is read. Keep this machine as the main, in the Bot Manager of the machine to keep, posts one; once one is posted, the Bot Manager posts it again at its next check of the switch notice if it is no longer among the owner's DMs`;
}

export function behindNoticeText(address: string, generation: number, rowMachine: string | null, notice: { generation: number; machine: string; date: string; machines?: string[] }): string {
  const machines = machinesOf(notice);
  if (machines.length >= 2) {
    return `can't confirm that ${address} is the main: it holds generation ${generation} (${rowMachine ?? 'no machine named'}), but ${machines.length} machines announced generation ${notice.generation} in the switch notices (${machineList(machines)}), and no database in DATA_BACKEND_URL holds it. The bot stays stopped until the owner chooses one in the Bot Manager`;
  }
  const keep = "press Keep this machine as the main on this database's Database screen in the Bot Manager";
  if (notice.machine === rowMachine) {
    return `can't confirm that ${address} is the main: it holds generation ${generation}, but generation ${notice.generation} was announced for this machine (${notice.machine}); a restore may have lowered it. The bot stays stopped until this database holds generation ${notice.generation} or above. To go on with this database, ${keep}; data from generation ${notice.generation} that it lacks is not brought back. Press it again while the generation it names is below ${notice.generation} (announced on ${notice.date})`;
  }
  return `can't confirm that ${address} is the main: it holds generation ${generation} (${rowMachine ?? 'no machine named'}), but ${notice.generation} was announced for ${notice.machine}. The bot stays stopped. If ${notice.machine} is gone for good, ${keep}; what only ${notice.machine} saved stays there. If it holds the main now, rejoin as its copy on this database's machine; elsewhere, join its code or add its address to DATA_BACKEND_URL. If a restore lowered this database's generation and ${notice.machine} does not hold the main, press Keep too. Press it again while the generation it names is not above ${notice.generation} (announced on ${notice.date})`;
}

// ============================================================================
// THE PROBE (decision 4)
// ============================================================================

export const PROBE_CONNECT_MS = 5_000;
export const PROBE_STATEMENT_MS = 5_000;
export const PASS_BOUND_MS = 10_000;

export type OwnerChannelValue = { kind: 'none' } | { kind: 'id'; id: string } | { kind: 'unreadable'; cause: string };

export interface ProbeSession {
  connect(): Promise<unknown>;
  query(text: string): Promise<{ rows: Array<Record<string, unknown>> }>;
  end(): Promise<unknown>;
}

export interface ProbeDeps {
  /** Opens one short-lived session; the config already holds the entry's own fields, which win over the probe's. */
  session(config: ClientConfig): ProbeSession;
}

const IDENTITY_SQL = "SELECT pg_is_in_recovery() AS rec, current_setting('transaction_read_only') AS ro, pg_postmaster_start_time()::text AS started, (SELECT system_identifier FROM pg_control_system())::text AS sysid";
const IDENTITY_NO_SYSID_SQL = "SELECT pg_is_in_recovery() AS rec, current_setting('transaction_read_only') AS ro, pg_postmaster_start_time()::text AS started, NULL::text AS sysid";
const GENERATION_SQL = 'SELECT machine, generation, since FROM smdb_manager.generation';
const META_SQL = "SELECT key, value FROM smdb_data.meta WHERE key IN ('store_id', 'owner_channel', 'store_lineage', 'schema_version')";
const CERTIFICATE_CODES = /^(CERT_|DEPTH_ZERO_SELF_SIGNED_CERT|SELF_SIGNED_CERT_IN_CHAIN|UNABLE_TO_|ERR_TLS_CERT_ALTNAME_INVALID|HOSTNAME_MISMATCH)/;

const codeOf = (error: unknown): string | undefined => {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === 'string' ? code : undefined;
};
const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error));
const missingTable = (error: unknown) => codeOf(error) === '42P01' || codeOf(error) === '3F000';

function loginRefused(error: unknown): boolean {
  let current: unknown = error;
  for (let depth = 0; depth < 3 && current && typeof current === 'object'; depth++) {
    if ((current as { code?: unknown }).code === '28000') return true;
    current = (current as { cause?: unknown }).cause;
  }
  return false;
}

/** The cause of a session that did not answer the probe; never the entry's user or password. */
export function connectCause(error: unknown): string {
  const code = codeOf(error);
  if (code === '28P01') return 'a wrong password (28P01)';
  if (code && CERTIFICATE_CODES.test(code)) return `a certificate error (${code})`;
  if (/timeout|timed out/i.test(messageOf(error))) return 'a timeout';
  if (code && /^[0-9A-Z]{5}$/.test(code)) return `SQLSTATE ${code}`;
  return code ? `unreachable (${code})` : 'unreachable';
}

/** Decision 23's value: a JSON string of 17 to 20 digits, or unreadable with its cause. */
export function ownerChannelOf(value: unknown): OwnerChannelValue {
  try {
    const parsed: unknown = typeof value === 'string' ? JSON.parse(value) : value;
    if (typeof parsed === 'string' && /^\d{17,20}$/.test(parsed)) return { kind: 'id', id: parsed };
    return { kind: 'unreadable', cause: 'the stored value is not a channel ID of 17 to 20 digits' };
  } catch {
    return { kind: 'unreadable', cause: 'the stored value is not JSON' };
  }
}

export const OWNER_CHANNEL_FILE_SHOWN = '/data/owner-channel.json';

/** A JSON bot's owner channel file, `{ "channelId": "<id>" }`; no file is none (decision 23). */
export function ownerChannelFromFile(file: string): OwnerChannelValue {
  let text: string;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (error) {
    const code = codeOf(error);
    if (code === 'ENOENT') return { kind: 'none' };
    return { kind: 'unreadable', cause: `the file ${OWNER_CHANNEL_FILE_SHOWN} cannot be read (${code ?? messageOf(error)})` };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return { kind: 'unreadable', cause: `the file ${OWNER_CHANNEL_FILE_SHOWN} is not JSON` };
  }
  const id = (parsed as { channelId?: unknown } | null)?.channelId;
  if (typeof id === 'string' && /^\d{17,20}$/.test(id)) return { kind: 'id', id };
  return { kind: 'unreadable', cause: 'the stored value is not a channel ID of 17 to 20 digits' };
}

export type ProbeAnswer = Probe & { ownerChannel?: OwnerChannelValue; error?: unknown; atLogin?: true; loggedIn?: true; atBound?: true };

const sinceText = (value: unknown): string | null => {
  if (value instanceof Date) return value.toISOString();
  return value === null || value === undefined ? null : String(value);
};

async function askOne(session: ProbeSession, entry: string, address: string, login: { taken: boolean; answer?: ProbeAnswer }): Promise<ProbeAnswer> {
  const failed = (cause: string, error?: unknown): ProbeAnswer => ({ kind: 'failed', address, entry, cause, error, ...(login.taken ? { loggedIn: true as const } : {}) });
  try {
    await session.connect();
  } catch (error) {
    if (loginRefused(error)) return { kind: 'refused', address, entry, error };
    return { ...failed(connectCause(error), error), atLogin: true };
  }
  login.taken = true;
  let identity: Record<string, unknown>;
  try {
    identity = (await session.query(IDENTITY_SQL)).rows[0];
  } catch (error) {
    if (codeOf(error) !== '42501') return failed(connectCause(error), error);
    try {
      identity = (await session.query(IDENTITY_NO_SYSID_SQL)).rows[0];
    } catch (again) {
      return failed(connectCause(again), again);
    }
  }
  let generation = 0;
  let machine: string | null = null;
  let since: string | null = null;
  try {
    const rows = (await session.query(GENERATION_SQL)).rows;
    if (rows.length > 1) return failed('an unreadable generation (more than one row)');
    if (rows.length === 1) {
      const g = Number(rows[0].generation);
      if (!Number.isSafeInteger(g) || g < 1) return failed(`an unreadable generation (${String(rows[0].generation)})`);
      generation = g;
      machine = rows[0].machine === null || rows[0].machine === undefined ? null : String(rows[0].machine);
      since = sinceText(rows[0].since);
    }
  } catch (error) {
    if (!missingTable(error)) return failed(`an unreadable generation (${connectCause(error)})`, error);
  }
  let storeId: string | null = null;
  let ownerChannel: OwnerChannelValue = { kind: 'none' };
  let lineage: string[] = [];
  let schemaVersion: string | null = null;
  try {
    for (const row of (await session.query(META_SQL)).rows) {
      if (row.key === 'store_id') {
        let parsed: unknown;
        try { parsed = JSON.parse(String(row.value)); } catch { parsed = undefined; }
        if (typeof parsed !== 'string') return failed('an unreadable store id (the stored value is not a JSON string)');
        storeId = parsed;
      } else if (row.key === 'owner_channel') {
        ownerChannel = ownerChannelOf(row.value);
      } else if (row.key === 'store_lineage') {
        lineage = lineageOf(row.value);
      } else if (row.key === 'schema_version') {
        schemaVersion = String(row.value);
      }
    }
  } catch (error) {
    if (!missingTable(error)) return failed(`an unreadable store id (${connectCause(error)})`, error);
  }
  const answer: AnsweredProbe & { ownerChannel: OwnerChannelValue } = {
    kind: 'answered', address, entry, inRecovery: identity.rec === true, readOnly: String(identity.ro ?? 'off') === 'on',
    generation, machine, since, sysid: identity.sysid == null ? null : String(identity.sysid), started: String(identity.started),
    storeId, lineage, schemaVersion, ownerChannel,
  };
  // NX5 decision 8: a failed order read never makes the entry 'failed'; a pass bound from here on settles it with 'unknown'.
  login.answer = answer;
  try {
    return { ...answer, saveOrder: saveOrderOf((await session.query(SAVE_ORDER_READ_SQL)).rows) };
  } catch (error) {
    return missingTable(error) ? { ...answer, saveOrder: null } : { ...answer, saveOrder: 'unknown', saveOrderCause: connectCause(error) };
  }
}

/** The entry contract 3 chooses (BUILD.md:57-58): answered, not in recovery, not read-only. */
export const writableAnswer = (answer: ProbeAnswer): answer is AnsweredProbe & ProbeAnswer =>
  answer.kind === 'answered' && !answer.inRecovery && !answer.readOnly;

/**
 * One probe pass over a list (decision 4): one session per entry in parallel, every entry settled within 10 s.
 * `untilWritable` (NX5 decision 11, the hook's leave in a maintenance boot): the pass ends at the first writable entry's
 * answer, and the entries still asking settle as failed without waiting.
 */
export async function probePass(entries: ListEntry[], deps: ProbeDeps, boundMs = PASS_BOUND_MS, opts: { untilWritable?: boolean } = {}): Promise<ProbeAnswer[]> {
  let endEarly = (): void => undefined;
  const ended = new Promise<void>(resolve => { endEarly = resolve; });
  const settled: Array<ProbeAnswer | undefined> = entries.map(() => undefined);
  const all = Promise.all(entries.map(async (entry, index): Promise<ProbeAnswer> => {
    if (!entry.usable) return (settled[index] = { kind: 'failed', address: entry.shown, entry: entry.raw, cause: entry.cause });
    const session = deps.session({
      application_name: 'smdb-probe',
      connectionTimeoutMillis: PROBE_CONNECT_MS,
      options: `-c statement_timeout=${PROBE_STATEMENT_MS}`,
      query_timeout: PROBE_STATEMENT_MS,
      ...entry.config,
    });
    let timer: NodeJS.Timeout | undefined;
    const login: { taken: boolean; answer?: ProbeAnswer } = { taken: false };
    const bound = new Promise<ProbeAnswer>(resolve => {
      timer = setTimeout(() => resolve(login.answer ? { ...login.answer, saveOrder: 'unknown', saveOrderCause: 'a timeout', atBound: true } as ProbeAnswer : {
        kind: 'failed', address: entry.shown, entry: entry.raw, cause: 'a timeout', error: new Error('the probe pass bound'), atBound: true,
        ...(login.taken ? { loggedIn: true as const } : {}),
      }), boundMs);
    });
    const asked = askOne(session, entry.raw, entry.shown, login);
    try {
      const answer = await Promise.race([asked, bound]);
      settled[index] = answer;
      if (opts.untilWritable && writableAnswer(answer)) endEarly();
      return answer;
    } finally {
      clearTimeout(timer);
      void asked.finally(() => session.end().catch(() => undefined));
    }
  }));
  if (!opts.untilWritable) return all;
  return Promise.race([all, ended.then(() => entries.map((entry, index): ProbeAnswer => settled[index] ?? {
    kind: 'failed', address: entry.shown, entry: entry.raw, cause: 'not awaited (a writable entry answered first)',
  }))]);
}

// ============================================================================
// THE CHOOSER, THE BOOT WAIT, THE WATCH AND THE STEP (decisions 9 to 12)
// ============================================================================

export const BOOT_PASS_MS = 10_000;
export const WATCH_PASS_MS = 30_000;
export const WATCH_FAST_MS = 5_000;
export const WAIT_LOG_MS = 300_000;
export const NOTICE_OK_MS = 60_000;
export const NOTICE_FAIL_BOOT_MS = 10_000;
export const NOTICE_FAIL_WATCH_MS = 5_000;
export const RECONNECT_READ_AFTER_MS = 60_000;

/**
 * What `data:store` carries to the web UI process (decisions 13 and 17); `tag` is the main tag of the url's database.
 * A `reason` beside a url that is not held says why the bot process refused that database.
 */
export type StoreReport = { url: string | null; choosing?: true; held?: true; reason?: string; tag?: string };

/** NB6 decision 21's main tag: `"<generation>:<machine>"`, or `"0"` at generation 0. */
export function mainTagOf(generation: number, machine: string | null): string {
  return generation === 0 ? '0' : `${generation}:${machine ?? ''}`;
}

export interface ChooserDeps {
  /** The list in use (DATA_BACKEND_URL, or the one decision 22 gave), parsed at each pass. */
  entries(): ListEntry[];
  probe(entries: ListEntry[]): Promise<ProbeAnswer[]>;
  readNotice(): Promise<NoticeRead>;
  sendWaitDm(text: string): Promise<{ ok: boolean; cause?: string }>;
  markerStoreId(): string | null;
  noticeCheckOff(): boolean;
  nodeName(): string;
  /** The boot wait's reason while the data layer waits, null once it has a database; `tokenRefused` when that is why. */
  onWait(reason: string | null, tokenRefused?: boolean): void;
  /** NB103: the keeper every pass goes through; absent, one that keeps its records in memory. */
  keeper?: TieKeeper;
}

/** Decision 11's step, past the latch: the layers it stops and tells. */
export interface StepHooks {
  stopServing(reason: string): void;
  report(report: StoreReport): void;
  markForResave(): void;
  startLeave(reason: string): void;
  /** The chosen database's generation or machine changed while it stays chosen. */
  mainChanged?(): void;
}

const ofStore = (p: ProbeAnswer, marker: string | null): p is AnsweredProbe & ProbeAnswer =>
  p.kind === 'answered' && (p.storeId === null || marker === null || p.storeId === marker);

type MarkerRead = { ok: true; id: string | null } | { ok: false; why: string };

/** MarkerUnreadable's `why`, or the message of any other error the marker read threw. */
function unreadableWhy(error: unknown): string {
  const why = (error as { why?: unknown } | null)?.why;
  return typeof why === 'string' ? why : messageOf(error);
}

const standingOf = (p: AnsweredProbe): Standing => p.inRecovery ? 'live copy' : p.readOnly ? 'read-only' : 'writable';
const standingAt = (other: string, standing: Standing, generation: number) =>
  standing === 'writable' ? `${other} accepts writes at generation ${generation}` : `${other} is ${standing === 'live copy' ? 'a live copy' : 'read-only'} at generation ${generation}`;

const cantConfirmStore = (why: string) => `${why}, so the bot can't confirm which store this machine records`;

/** NB5F: what the chooser says while this machine's marker can't be read (`why` is MarkerUnreadable's). */
export const markerTexts = {
  bootWait: (why: string) => `${cantConfirmStore(why)}; it chooses no database and reads that file again at every check`,
  notMoving: (why: string) =>
    `[Database] Not moving yet: ${cantConfirmStore(why)}; this process keeps its unsaved changes and stays stopped`,
  watchOwn: (why: string, storeId: string, address: string) =>
    `[Database] ${cantConfirmStore(why)}; until it can, the watch counts only the databases of store ${storeId}, the store at ${address}, and a hold does not end`,
  watchAll: (why: string) =>
    `[Database] ${cantConfirmStore(why)}; until it can, the watch counts every database that answers, and a hold does not end`,
  step: (address: string, generation: number, other: string, standing: Standing, otherGeneration: number, why: string) =>
    `can't confirm that this bot process's database ${address} (generation ${generation}) is still the main: ${standingAt(other, standing, otherGeneration)}, and ${why}, so the bot can't tell whether that database holds this bot's store`,
  confirming: (why: string) => `${cantConfirmStore(why)}; checking again`,
};

export class MainChooser implements DatabaseChooser {
  private choice: string | null = null;
  private readonly choiceWaiters: Array<(entry: string | null) => void> = [];
  private waitStarted = false;
  private stopped = false;
  private lastLogin: 'refused' | 'unreachable' = 'unreachable';
  private backend: PostgresBackend | null = null;
  private hooks: StepHooks | null = null;
  private generation = 0;
  private machine: string | null = null;
  private chosenAnswered = true;
  private draining = false;
  private timer: NodeJS.Timeout | null = null;
  private nextPassAt = Infinity;
  private passRunning = false;
  private passAgain = false;
  private lastPassStart = 0;
  private lastNotice: NoticeRead | null = null;
  private noticeNextAt = 0;
  private noticeRetryAt = 0;
  private noticeFailingSince: number | null = null;
  private highestNotice: { generation: number; machine: string; date: string; machines: string[] } | null = null;
  private noticeReading: Promise<NoticeRead> | null = null;
  private readonly logged = new Set<string>();
  private waitText: string | null = null;
  private waitLoggedAt = 0;
  /** The main generation of the move under way, for the re-take's generation rule (decision 12 (d)). */
  moveGeneration = 0;
  /** The machine of that move's main, beside `moveGeneration`. */
  moveMachine: string | null = null;
  private lastPass: { answers: ProbeAnswer[]; at: number } | null = null;
  private lastWait: { outcome: WaitOutcome; reason: string } | null = null;
  /** NB62: the store this boot chose through its lineage, which the marker adopts before the bot serves. */
  private following: string | null = null;
  private readonly keeper: TieKeeper;
  /** While latched: why the last pass moved to no database, when a record is the cause. */
  private notMoving: string | null = null;
  /** The records T4 was logged for, while they stand. */
  private toldTies: string[] = [];

  constructor(private readonly deps: ChooserDeps) {
    this.keeper = deps.keeper ?? new TieKeeper(memoryTieFile());
  }

  chosen(): string | null {
    return this.choice;
  }

  awaitChoice(): Promise<string | null> {
    if (this.choice !== null) return Promise.resolve(this.choice);
    if (this.stopped) return Promise.resolve(null);
    const answer = new Promise<string | null>(resolve => this.choiceWaiters.push(resolve));
    if (!this.waitStarted) {
      this.waitStarted = true;
      void this.bootWait();
    }
    return answer;
  }

  lastPassLogin(): 'refused' | 'unreachable' {
    return this.lastLogin;
  }

  holdStarted(backend: PostgresBackend): void {
    this.backend ??= backend;
    this.passSoon();
  }

  confirmNow(): void {
    this.passSoon();
  }

  stop(): void {
    this.stopped = true;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    for (const resolve of this.choiceWaiters.splice(0)) resolve(null);
  }

  /** The backend whose chosen entry the watch probes, and the step's hooks; the watch starts once a choice exists. */
  attach(backend: PostgresBackend, hooks: StepHooks): void {
    this.backend = backend;
    this.hooks = hooks;
    if (this.choice !== null) this.schedule(WATCH_PASS_MS);
  }

  /**
   * NB130: the file this process must write before it restarts by itself, since the next one could take a replaced
   * database without it. Every check tries that write again.
   */
  heldFiles(): string[] {
    return this.keeper.unwritten() === null ? [] : [SEEN_FILE_SHOWN];
  }

  /** The exit drain began: a pass that finds a main starts no move (decision 10). */
  noteExitDrain(): void {
    this.draining = true;
  }

  /** Whether the exit drain began: a move whose target check ends after it goes no further (NB5F decision 4). */
  exitDrainBegan(): boolean {
    return this.draining;
  }

  /** A shard reconnected to Discord: after notice reads failed for over 60 s, one starts at once (decision 10). */
  noteShardReconnect(): void {
    if (this.stopped || this.choice === null || this.noticeFailingSince === null) return;
    if (Date.now() - this.noticeFailingSince <= RECONNECT_READ_AFTER_MS) return;
    void this.readNotice('watch', true).then(read => {
      if (!this.stopped && read.kind === 'notice' && read.generation > this.generation) this.passSoon(true);
    });
  }

  /** Decision 19's database view, without the held counts (the fleet state adds them). */
  view(): Omit<DatabaseView, 'held'> {
    const backend = this.backend;
    const latched = backend?.latchReason() ?? null;
    const connection = backend?.connectionState().state;
    let state: DatabaseView['state'];
    let reason: string | null = null;
    if (this.choice === null) {
      state = this.lastWait?.outcome ?? 'choosing';
      reason = this.lastWait?.reason ?? null;
    } else if (latched !== null) {
      state = backend!.isMoving() ? 'moving' : 'latched';
      reason = state === 'latched' ? this.notMoving ?? latched : latched;
    } else if (connection === 'confirming' || connection === 'outage') {
      state = connection === 'confirming' && this.lastNotice?.kind === 'failed' ? 'cant-check' : 'confirming';
      reason = backend!.holdWords();
    } else state = 'main';
    const chosenEntry = backend?.chosenEntry() ?? this.choice;
    const answers = this.lastPass?.answers ?? [];
    const top = Math.max(0, ...answers.map(a => (a.kind === 'answered' ? a.generation : 0)));
    return {
      chosen: chosenEntry === null ? null : showEntryOf(chosenEntry),
      generation: this.choice === null ? null : this.generation,
      machine: this.choice === null ? null : this.machine,
      state,
      reason,
      addresses: answers.map(a => addressView(a, chosenEntry, top)),
      checkedAgoMs: this.lastPass === null ? null : Math.max(0, Date.now() - this.lastPass.at),
    };
  }

  // THE BOOT WAIT (decision 9)

  /** The marker's store id, read strictly: a marker that can't be read answers why, and nothing is decided on it. */
  private readMarker(): MarkerRead {
    try {
      return { ok: true, id: this.deps.markerStoreId() };
    } catch (error) {
      return { ok: false, why: unreadableWhy(error) };
    }
  }

  private options(markerStoreId: string | null, { after, seen }: KeptPass): DecideOptions {
    return { markerStoreId, noticeCheckOff: this.deps.noticeCheckOff(), ties: after, seen };
  }

  /** Decision 7: a pass in which any address took the login is never a refused login. */
  private noteLogin(answers: ProbeAnswer[]): void {
    const tookLogin = answers.some(p => p.kind === 'answered' || p.loggedIn);
    this.lastLogin = !tookLogin && answers.some(p => p.kind === 'refused') ? 'refused' : 'unreachable';
  }

  private logOnce(level: 'error' | 'warn', lines: string[]): void {
    for (const line of lines) {
      if (this.logged.has(line)) continue;
      this.logged.add(line);
      console[level](line);
    }
  }

  private async bootWait(): Promise<void> {
    let dmSent = false;
    while (!this.stopped) {
      const started = Date.now();
      const pass = await this.keeper.pass(() => this.deps.probe(this.deps.entries()));
      const { answers } = pass;
      this.lastPass = { answers, at: Date.now() };
      if (this.stopped) break;
      const marker = this.readMarker();
      if (!marker.ok) {
        this.noteLogin(answers);
        const reason = markerTexts.bootWait(marker.why);
        this.lastWait = { outcome: 'unknown-store', reason };
        this.wait(reason);
        await this.pause(started + BOOT_PASS_MS - Date.now());
        continue;
      }
      const options = { ...this.options(marker.id, pass), follow: true };
      let decision = decideMain(answers, undefined, options);
      let tokenRefused = false;
      if (decision.outcome === 'needs-notice') {
        const read = await this.readNotice('boot');
        tokenRefused = read.kind === 'failed' && read.tokenRefused === true;
        decision = decideMain(answers, read.kind === 'failed' ? read : this.noticeHeld(), options);
      }
      if (this.stopped) break;
      this.logOnce('warn', decision.logs);
      if (decision.outcome === 'chosen') {
        if (continuesStore(decision.chosen, marker.id)) this.following = decision.chosen.storeId;
        this.choose(decision);
        return;
      }
      if (decision.outcome !== 'needs-notice') {
        this.noteLogin(answers);
        this.lastWait = { outcome: decision.outcome, reason: decision.reason };
        this.wait(decision.reason, tokenRefused);
        if (((decision.outcome === 'cant-check' && !tokenRefused) || refusedBySeen(decision.reason)) && !dmSent) {
          dmSent = true;
          const text = `The bot on ${this.deps.nodeName()} cannot confirm which database is its main: ${decision.reason}. It stays stopped and checks the databases and the switch notices again every 10 seconds.`;
          void this.deps.sendWaitDm(text).then(sent => {
            if (!sent.ok) console.error(`[Database] The message to the owner could not be sent (${sent.cause ?? 'no cause given'})`);
          });
        }
      }
      await this.pause(started + BOOT_PASS_MS - Date.now());
    }
    for (const resolve of this.choiceWaiters.splice(0)) resolve(null);
  }

  /** The wait's reason: logged at the first pass, on a change, and every 5 minutes otherwise. */
  private wait(reason: string, tokenRefused = false): void {
    this.deps.onWait(reason, tokenRefused);
    const now = Date.now();
    if (reason === this.waitText && now - this.waitLoggedAt < WAIT_LOG_MS) return;
    this.waitText = reason;
    this.waitLoggedAt = now;
    console.error(`[Database] ${reason}; waiting`);
  }

  private pause(ms: number): Promise<void> {
    return new Promise(resolve => {
      const timer = setTimeout(resolve, Math.max(0, ms));
      timer.unref?.();
    });
  }

  private choose(decision: Extract<Decision, { outcome: 'chosen' }>): void {
    this.choice = decision.chosen.entry;
    this.setMain(decision.generation, decision.machine);
    this.chosenAnswered = true;
    this.deps.onWait(null);
    console.log(usingLine(decision.chosen.address, decision.generation, decision.machine));
    for (const resolve of this.choiceWaiters.splice(0)) resolve(this.choice);
    if (this.backend) this.schedule(WATCH_PASS_MS);
  }

  private setMain(generation: number, machine: string | null): void {
    if (generation === this.generation && machine === this.machine) return;
    this.generation = generation;
    this.machine = machine;
    try { this.hooks?.mainChanged?.(); } catch (error) { console.error('[Database]', error); }
  }

  // THE NOTICE READ RULE (decision 9): 60 s after a read that succeeded, 10 s (boot wait) or 5 s (watch) after a failed
  // one, never before a 429's retry_after.

  private noticeDue(): boolean {
    return Date.now() >= this.noticeNextAt;
  }

  /** The highest notice read, with every machine read at its generation (NB24 decision 5). */
  private noticeHeld(): NoticeRead {
    const held = this.highestNotice;
    return held ? { kind: 'notice', generation: held.generation, machine: held.machine, date: held.date, machines: [...held.machines] } : { kind: 'none' };
  }

  /** A read by the rule; `fresh` asks for one started now unless the last read failed and its retry is not due. */
  private readNotice(mode: 'boot' | 'watch', fresh = false): Promise<NoticeRead> {
    if (this.noticeReading) return this.noticeReading;
    const last = this.lastNotice;
    if (last !== null && !this.noticeDue() && (!fresh || last.kind === 'failed')) return Promise.resolve(last);
    if (last !== null && Date.now() < this.noticeRetryAt) return Promise.resolve(last);
    const reading = this.deps.readNotice().then(read => {
      if (this.stopped) return read;
      const at = Date.now();
      this.lastNotice = read;
      if (read.kind === 'failed') {
        this.noticeRetryAt = read.retryAfterMs !== undefined ? at + read.retryAfterMs : 0;
        this.noticeNextAt = Math.max(at + (mode === 'boot' ? NOTICE_FAIL_BOOT_MS : NOTICE_FAIL_WATCH_MS), this.noticeRetryAt);
        this.noticeFailingSince ??= at;
        if (mode === 'watch' && this.choice !== null) {
          const step = read.tokenMissing || read.tokenRefused || (noticeStep(read) !== '' && !this.deps.noticeCheckOff());
          this.logOnce(step ? 'error' : 'warn', [`[Database] ${cantCheckText(showEntryOf(this.choice), this.generation, read)}`]);
        }
      } else {
        this.noticeNextAt = at + NOTICE_OK_MS;
        this.noticeRetryAt = 0;
        this.noticeFailingSince = null;
        if (read.kind === 'notice') {
          const highest = this.highestNotice;
          if (!highest || read.generation > highest.generation) {
            this.highestNotice = { generation: read.generation, machine: read.machine, date: read.date, machines: sortedMachines(machinesOf(read)) };
          } else if (read.generation === highest.generation) {
            highest.machines = sortedMachines([...highest.machines, ...machinesOf(read)]);
          }
        }
      }
      return read;
    }).finally(() => {
      if (this.noticeReading === reading) this.noticeReading = null;
    });
    this.noticeReading = reading;
    return reading;
  }

  // THE WATCH (decision 10)

  private schedule(delayMs: number): void {
    if (this.stopped) return;
    if (this.timer) clearTimeout(this.timer);
    const delay = Math.max(0, delayMs);
    this.nextPassAt = Date.now() + delay;
    this.timer = setTimeout(() => {
      this.timer = null;
      this.nextPassAt = Infinity;
      void this.runPass();
    }, delay);
    this.timer.unref?.();
  }

  /** The next pass starts 5 s after the last one started, or at once; never two at once. */
  private passSoon(now = false): void {
    if (this.stopped || this.choice === null || !this.backend || !this.hooks) return;
    if (this.passRunning) {
      if (now) this.passAgain = true;
      return;
    }
    const at = now ? Date.now() : Math.max(Date.now(), this.lastPassStart + WATCH_FAST_MS);
    if (at < this.nextPassAt) this.schedule(at - Date.now());
  }

  private nextDelay(started: number): number {
    const backend = this.backend!;
    const quiet = this.chosenAnswered && backend.holdWords() === null && backend.latchReason() === null;
    return started + (quiet ? WATCH_PASS_MS : WATCH_FAST_MS) - Date.now();
  }

  private async runPass(): Promise<void> {
    if (this.stopped || this.passRunning || !this.backend) return;
    this.passRunning = true;
    const started = Date.now();
    this.lastPassStart = started;
    try {
      await this.watchPass();
    } catch (error) {
      console.error('[Database]', error);
    } finally {
      this.passRunning = false;
      const again = this.passAgain;
      this.passAgain = false;
      if (!this.stopped) this.schedule(again ? 0 : this.nextDelay(started));
    }
  }

  private async watchPass(): Promise<void> {
    const backend = this.backend!;
    const epoch = backend.databaseEpoch();
    const chosenEntry = backend.chosenEntry() ?? this.choice!;
    const entries = this.deps.entries();
    if (!entries.some(e => e.raw === chosenEntry)) entries.push({ ...parseAddressList(chosenEntry)[0], index: entries.length + 1 });
    const pass = await this.keeper.pass(() => this.deps.probe(entries));
    const { answers } = pass;
    this.lastPass = { answers, at: Date.now() };
    const current = () => !this.stopped && backend.databaseEpoch() === epoch;
    if (!current()) return;
    if (backend.latchReason() !== null) {
      await this.seekMain(pass);
      return;
    }
    const mine = answers.find(a => a.entry === chosenEntry)!;
    const address = mine.address;
    const wasOutage = backend.holdWords() !== null && backend.connectionState().state === 'outage';
    if (mine.kind !== 'answered' && mine.error !== undefined) backend.noteObservation(mine.error, epoch, mine.atLogin === true);
    this.chosenAnswered = mine.kind === 'answered';
    if (backend.connectionState().state === 'connecting') {
      this.deps.onWait(mine.kind === 'answered' ? null
        : `${address} was chosen but does not answer (${mine.kind === 'refused' ? 'refused the login (SQLSTATE 28000)' : mine.cause}); checking the other addresses`);
    }
    if (mine.kind === 'answered' && wasOutage) {
      backend.noteEntryAnswered(epoch);
      this.passAgain = true;
      return;
    }
    // While the marker can't be read, the store compared with is the one the chosen database answered (it is written to).
    const read = this.readMarker();
    let marker: string | null = null;
    let unknownWhy: string | null = null;
    if (read.ok) marker = read.id;
    else if (mine.kind === 'answered' && mine.storeId !== null) {
      marker = mine.storeId;
      this.logOnce('error', [markerTexts.watchOwn(read.why, mine.storeId, address)]);
    } else {
      unknownWhy = read.why;
      this.logOnce('error', [markerTexts.watchAll(read.why)]);
    }
    const mineOwn = ofStore(mine, marker);
    // A live copy replicates its main's generation row, so a database in recovery never sets the generation.
    if (mineOwn && !mine.inRecovery) this.setMain(mine.generation, mine.machine);
    if (this.generation >= 1 && this.noticeDue()) await this.readNotice('watch');
    if (!current()) return;
    const others = answers.filter((a): a is AnsweredProbe & ProbeAnswer => ofStore(a, marker) && a.entry !== chosenEntry);
    const higher = others
      .filter(a => a.generation > this.generation)
      .sort((x, y) => y.generation - x.generation)[0];
    const notice = this.highestNotice;
    const noticeAbove = notice && notice.generation > this.generation ? notice : null;
    if (higher || noticeAbove) {
      const target = higher ? higher.generation : noticeAbove!.generation;
      const [again] = await this.deps.probe(parseAddressList(chosenEntry));
      if (!current() || backend.latchReason() !== null) return;
      if (again.kind === 'answered' && ofStore(again, marker) && again.generation >= target && !again.inRecovery) {
        this.setMain(again.generation, again.machine);
      } else if (higher && unknownWhy !== null) {
        const standing = standingOf(higher);
        this.step({ kind: 'unknown-store', other: higher.address, generation: higher.generation, standing },
          markerTexts.step(address, this.generation, higher.address, standing, higher.generation, unknownWhy));
        return;
      } else if (higher) {
        this.step({ kind: 'replaced', machine: higher.machine ?? 'another machine', generation: higher.generation },
          wasReplacedText(address, this.generation, higher.machine, higher.since, higher.generation));
        return;
      } else {
        this.step({ kind: 'behind-notice', machine: noticeAbove!.machine, generation: noticeAbove!.generation, machines: [...noticeAbove!.machines] },
          behindNoticeText(address, this.generation, this.machine, noticeAbove!));
        return;
      }
    }
    const newer = mineOwn && !mine.inRecovery
      ? replacedBy(seenOf(pass.seen), { ...mine, generation: this.generation, machine: this.machine }, marker, answers) : null;
    if (newer && newer.generation > this.generation) {
      this.step({ kind: 'replaced', machine: newer.machine ?? 'another machine', generation: newer.generation },
        wasReplacedText(address, this.generation, newer.machine, newer.since, newer.generation));
      return;
    }
    let rival: AnsweredProbe | null = null;
    if (mineOwn && writable(mine)) {
      const top = Math.max(this.generation, ...others.map(a => a.generation));
      const rivals = others.filter(a => writable(a) && a.generation === this.generation && !sameServer(a, mine));
      const known = rivals.find(a => tieOnRecord(recordsOf(pass.before), this.generation, answers, mine, a));
      rival = known ?? rivals[0] ?? null;
      if (rival && this.generation >= top) {
        const seen = known !== undefined;
        if (seen && unknownWhy !== null) {
          this.step({ kind: 'unknown-store', other: rival.address, generation: this.generation, standing: 'writable' },
            markerTexts.step(address, this.generation, rival.address, 'writable', this.generation, unknownWhy));
          return;
        }
        if (seen) {
          this.step({ kind: 'tie', generation: this.generation },
            `Two databases accept writes at main generation ${this.generation} (${address}, ${rival.address}); can't confirm which is the main`);
          return;
        }
      } else {
        rival = null;
      }
      if (this.noticeTie(mine, address)) return;
    }
    if (backend.connectionState().state === 'confirming') await this.confirm(mine, address, rival, epoch, pass);
    if (current()) this.tellTie(mine, marker, pass);
  }

  /** NB103: T4, once per record, when the bot goes on serving under a record that would keep its database from being chosen. */
  private tellTie(mine: ProbeAnswer, marker: string | null, pass: KeptPass): void {
    const records = recordsOf(pass.after);
    const keyOf = (r: TieRecord) => JSON.stringify([r.storeId, r.generation]);
    this.toldTies = this.toldTies.filter(key => records.some(r => keyOf(r) === key));
    const backend = this.backend!;
    if (mine.kind !== 'answered' || backend.latchReason() !== null || backend.holdWords() !== null) return;
    const held = heldBack(records, mine, marker, pass.answers);
    if (!held || this.toldTies.includes(keyOf(held.record))) return;
    this.toldTies.push(keyOf(held.record));
    console.warn(tieServingText(held.record, mine.address, mine.machine, addressesOf(pass.answers, mine)));
  }

  /** A tie in the notices at or below the chosen generation, or a notice at it naming another machine. */
  private noticeTie(mine: AnsweredProbe, address: string): boolean {
    const notice = this.highestNotice;
    if (!notice) return false;
    const cause: LatchCause = { kind: 'tie', generation: notice.generation, machines: [...notice.machines] };
    if (notice.machines.length >= 2 && notice.generation <= this.generation) {
      this.step(cause, notice.generation === this.generation
        ? `${announced(notice.generation, notice.machines)}, the generation of this bot process's database ${address}; can't confirm which is the main`
        : noticeAboveTieText(notice.generation, notice.machines, address, this.generation, this.machine));
      return true;
    }
    if (notice.generation !== this.generation || notice.machine === mine.machine) return false;
    this.step(cause,
      `Two databases accept writes at main generation ${this.generation} (${address}, ${notice.machine}); can't confirm which is the main`);
    return true;
  }

  /** Decision 13: a confirming pass that chose the entry in use, then at generation 1 or above a notice read after it. */
  private async confirm(mine: ProbeAnswer, address: string, rival: AnsweredProbe | null, epoch: number, pass: KeptPass): Promise<void> {
    const backend = this.backend!;
    let cause: string | null = null;
    if (mine.kind === 'failed') {
      cause = mine.error === undefined ? `${address} could not be checked (${mine.cause}); checking again` : `${address} answered, but ${mine.cause}; checking again`;
    } else if (mine.kind === 'refused') {
      return;
    } else {
      const marker = this.readMarker();
      const answer = mine as AnsweredProbe;
      const continues = marker.ok && continuesStore(answer, marker.id);
      if (!marker.ok) {
        cause = markerTexts.confirming(marker.why);
      } else if (!ofStore(mine, marker.id) && !(continues && answer.storeId === this.following)) {
        cause = continues
          ? `${address} holds ${lineageTexts.kept(answer.storeId!, marker.id!)}`
          : `${address} answered, but another bot's store (${answer.storeId}); checking again`;
      } else if (!writable(mine)) {
        cause = `${address} answers but does not accept writes (${mine.inRecovery ? 'a live copy' : 'read-only'}); checking again`;
      } else if (rival) {
        cause = `two addresses answered as different servers at generation ${this.generation} in one check: ${address} and ${rival.address}; checking again`;
      } else {
        cause = recordHolds({ ties: pass.after, seen: pass.seen }, answer, marker.id, pass.answers)?.reason ?? null;
      }
    }
    if (cause !== null) {
      backend.noteConfirmingCause(cause, epoch);
      return;
    }
    if (this.generation === 0) {
      backend.confirmHold(epoch);
      return;
    }
    const read = await this.readNotice('watch', true);
    if (this.stopped || backend.databaseEpoch() !== epoch || backend.latchReason() !== null) return;
    if (read.kind === 'failed') {
      if (this.deps.noticeCheckOff()) {
        this.logOnce('warn', [`[Database] The switch notices could not be read (${read.cause}); DATA_NOTICE_CHECK is off, so the choice rests on the databases alone`]);
        backend.confirmHold(epoch);
      } else {
        backend.noteConfirmingCause(read.cause, epoch);
      }
      return;
    }
    if (read.kind === 'notice' && read.generation > this.generation) {
      this.passAgain = true;
      return;
    }
    if (mine.kind === 'answered' && this.noticeTie(mine, address)) return;
    backend.confirmHold(epoch);
  }

  /** Decision 11's step, in one synchronous run. A second finding runs nothing more. */
  private step(cause: LatchCause, reason: string): void {
    const backend = this.backend!;
    if (backend.latchReason() !== null) return;
    backend.latch(cause);
    const hooks = this.hooks!;
    const run = (fn: () => void) => {
      try { fn(); } catch (error) { console.error('[Database]', error); }
    };
    run(() => hooks.stopServing(reason));
    run(() => hooks.report({ url: null, choosing: true, reason }));
    run(() => hooks.markForResave());
    run(() => hooks.startLeave(reason));
  }

  /** While latched: a pass that finds one main moves to it (decision 11), unless the exit drain began. */
  private async seekMain(pass: KeptPass): Promise<void> {
    const { answers, after } = pass;
    const backend = this.backend!;
    if (this.generation >= 1 && this.noticeDue()) await this.readNotice('watch');
    if (this.stopped || this.draining) return;
    const marker = this.readMarker();
    if (!marker.ok) {
      this.logOnce('error', [markerTexts.notMoving(marker.why)]);
      this.noteNotMoving(null);
      return;
    }
    const decision = decideMain(answers, this.noticeHeld(), this.options(marker.id, pass));
    this.logOnce(decision.outcome === 'chosen' ? 'warn' : 'error', decision.logs);
    if (decision.outcome !== 'chosen') {
      const byRecord = decision.outcome !== 'needs-notice'
        && ((decision.outcome === 'tie' && (after.kind === 'unreadable' || after.records.length > 0)) || refusedBySeen(decision.reason));
      const reason = byRecord ? decision.reason : null;
      if (reason !== null) {
        this.logOnce('error', [after.kind === 'unreadable' && reason === tieUnreadableText(after.cause)
          ? `[Database] Not moving yet: ${tieUnreadable(after.cause)}; this process keeps its unsaved changes and stays stopped`
          : `[Database] Not moving: ${reason}`]);
      }
      this.noteNotMoving(reason);
      return;
    }
    this.moveGeneration = decision.generation;
    this.moveMachine = decision.machine;
    if (await backend.useDatabase(decision.chosen.entry)) {
      this.choice = decision.chosen.entry;
      this.setMain(decision.generation, decision.machine);
      this.chosenAnswered = true;
      this.notMoving = null;
    } else {
      this.noteNotMoving(null);
    }
  }

  /** The view's reason while latched under a record of a tie (NB103) or of a newer main (NB130); the web UI hears each change, null being the latch's own words. */
  private noteNotMoving(reason: string | null): void {
    if (reason === this.notMoving) return;
    this.notMoving = reason;
    const words = reason ?? this.backend!.latchReason();
    if (words === null) return;
    try { this.hooks!.report({ url: null, choosing: true, reason: words }); } catch (error) { console.error('[Database]', error); }
  }
}

/** Every address that reached this database's server in the pass. */
const addressesOf = (answers: Probe[], p: AnsweredProbe): string[] =>
  answers.filter(a => a.kind === 'answered' && sameServer(a, p)).map(a => a.address);

/** Whether a record held both servers of this tied pass, as two sides, at its generation. */
function tieOnRecord(records: TieRecord[], generation: number, answers: ProbeAnswer[], mine: AnsweredProbe, rival: AnsweredProbe): boolean {
  const [own, other] = [addressesOf(answers, mine), addressesOf(answers, rival)];
  return records.some(r => {
    const side = r.generation === generation ? r.sides.find(s => s.addresses.some(a => own.includes(a))) : undefined;
    return side !== undefined && r.sides.some(s => s !== side && s.addresses.some(a => other.includes(a)));
  });
}

const showEntryOf = (entry: string) => parseAddressList(entry)[0]?.shown ?? entry;

/** Decision 19: what the fleet state shows of the database. */
export interface DatabaseView {
  chosen: string | null;
  generation: number | null;
  machine: string | null;
  state: 'choosing' | 'main' | 'replaced' | 'tie' | 'no-main' | 'unreachable' | 'login-refused' | 'behind-notice'
    | 'cant-check' | 'mixed-stores' | 'unknown-store' | 'confirming' | 'latched' | 'moving';
  reason: string | null;
  held: { guilds: number; resave: number } | null;
  addresses: Array<{
    address: string;
    state: 'main' | 'copy' | 'read-only' | 'replaced' | 'refused' | 'failed';
    generation: number | null;
    machine: string | null;
    cause: string | null;
  }>;
  checkedAgoMs: number | null;
}

function addressView(a: ProbeAnswer, chosen: string | null, top: number): DatabaseView['addresses'][number] {
  if (a.kind === 'refused') return { address: a.address, state: 'refused', generation: null, machine: null, cause: 'refused the login (SQLSTATE 28000)' };
  if (a.kind === 'failed') return { address: a.address, state: 'failed', generation: null, machine: null, cause: a.cause };
  const base = { address: a.address, generation: a.generation, machine: a.machine, cause: null };
  if (a.inRecovery) return { ...base, state: 'copy' };
  if (a.readOnly) return { ...base, state: 'read-only' };
  if (a.entry === chosen || a.generation >= top) return { ...base, state: 'main' };
  return { ...base, state: 'replaced' };
}

/** Decision 19: the chooser's view; null with no chooser (a JSON bot). */
export function databaseView(): Omit<DatabaseView, 'held'> | null {
  return active?.view() ?? null;
}

/**
 * The step's and the move's sides that other layers own: NB4's stop-serving step and (c) and (d) (the shard layer),
 * and NB2's leave. Each layer sets its own; until then the step stops nothing there and (c) and (d) pass.
 */
export const stepLayers = {
  stopServing: (_reason: string): void => undefined,
  startLeave: (_reason: string): void => undefined,
  claims: async (_entry: string): Promise<boolean> => true,
  /** An attempt of the move ended after (d). */
  attemptEnded: (): void => undefined,
  /** Whether this process still holds the shard's pair: NB4's loss drops one, a lapse keeps it. */
  holdsShard: (_shardId: number, _shardCount: number): boolean => true,
  /** The `<why>` of the latest latch whose stop-serving step ran, kept after the move; null before any. */
  databaseStopWhy: (): string | null => null,
};

export function setStepLayers(layers: Partial<typeof stepLayers>): void {
  Object.assign(stepLayers, layers);
}

let active: MainChooser | null = null;

/** The chooser this process runs (boot.ts sets it). */
export function setMainChooser(chooser: MainChooser | null): void {
  active = chooser;
}

/** C1 and D10: the release step after the exit drain; ends the watch and its notice reads. No watch, no effect. */
export function stopMainWatch(): void {
  active?.stop();
}

/** The main generation the move under way targets; 0 with no watch. */
export function moveTargetGeneration(): number {
  return active?.moveGeneration ?? 0;
}

/** Decision 10's shard reconnect hook (discord.js `shardReady` and `shardResume`). */
export function noteShardReconnect(): void {
  active?.noteShardReconnect();
}

/** Decision 10: the exit drain began, so no pass starts a move. */
export function noteExitDrain(): void {
  active?.noteExitDrain();
}

// STEP (e) (decision 12, G4, K1)

export interface RetireOnWire {
  guildId: string;
  answer: Promise<RetireOutcome>;
}

export interface SettleDeps {
  /** The retires whose epoch differs from the move's (dataManager.ts `retiresToSettle`). */
  retiresToSettle(epoch: number): RetireOnWire[];
  /** One settled: its entry deleted. */
  settled(guildId: string): void;
  /** The retire reached the target: the flag dropped and the set evicted. */
  reached(guildId: string): void;
  /** Every flag of a set the process still holds gets the move's epoch. */
  flagEpoch(epoch: number): void;
}

const RETIRE_ANSWER_MS = 40_000;

/** Step (e): settles every retire whose COMMIT was sent before the latch, against the target. False ends the attempt. */
export async function settleRetires(backend: Pick<PostgresBackend, 'retireReached'>, epoch: number, entry: string, deps: SettleDeps): Promise<boolean> {
  const target = showEntryOf(entry);
  const didNotReach = (g: string) => console.error(`[Data] Guild ${g}: its retire did not reach ${target}, so this process re-saves the guild's data there; repeat the retire once the bot runs on ${target}`);
  for (const retire of deps.retiresToSettle(epoch)) {
    const g = retire.guildId;
    let timer: NodeJS.Timeout | undefined;
    const answer = await Promise.race([
      retire.answer,
      new Promise<null>(resolve => { timer = setTimeout(() => resolve(null), RETIRE_ANSWER_MS); }),
    ]).finally(() => clearTimeout(timer));
    const landed = answer && 'retiredAt' in answer ? answer : null;
    if (!landed) {
      didNotReach(g);
      deps.settled(g);
      continue;
    }
    if (landed.moved === 0) {
      console.error(`[Data] Guild ${g}: its retire moved no rows, so this process re-saves the guild's data on ${target}; repeat the retire once the bot runs on ${target}`);
      deps.settled(g);
      continue;
    }
    let reached: boolean;
    try {
      reached = await backend.retireReached(g, landed.retiredAt);
    } catch (error) {
      console.error(`[Database] Not moving to ${target} yet: can't confirm whether guild ${g}'s retire reached it (${connectCause(error)})`);
      return false;
    }
    if (reached) {
      deps.reached(g);
      console.log(`[Data] Guild ${g}: its retire reached ${target}`);
    } else {
      didNotReach(g);
    }
    deps.settled(g);
  }
  deps.flagEpoch(epoch);
  return true;
}
