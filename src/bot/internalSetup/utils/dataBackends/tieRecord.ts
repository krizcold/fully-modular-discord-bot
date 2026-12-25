import * as fs from 'fs';
import * as path from 'path';
import { CONTAINER_DATA_ROOT, dataPath } from '../../../../utils/dataRoot';
import { atomicWriteFileSync } from '../atomicWrite';
import { FolderSyncError, syncFolderSync, syncWords } from '../folderChain';
import type { AnsweredProbe, Probe, ProbeAnswer } from './mainDatabase';

/**
 * NB103: the record of a tie. A pass that finds two databases of one store accepting writes at one generation is kept in
 * /data/.main-tie.json, and until a single pass settles it no process chooses one of them at that generation.
 */

/** One server of the pass that found the tie, with every address that reached it. */
export interface TieSide { addresses: string[]; machine: string | null }
export interface TieRecord { storeId: string | null; generation: number; sides: TieSide[] }

/** The records, or why the file cannot be read; `own` holds the ties this process knows of while it cannot. */
export type Ties = { kind: 'read'; records: TieRecord[] } | { kind: 'unreadable'; cause: string; own?: TieRecord[] };

/**
 * The record's file: read answers null when there is none and throws when it cannot be read. `there` tells after a failed
 * read whether the file is seen to exist; without it, a file whose read failed counts as there.
 */
export interface TieFile { read(): string | null; write(text: string): void; remove(): void; there?(): boolean }

// The root comes from dataRoot.ts: the mutation gate skips a file that holds a path under it as a string.
export const TIE_FILE_SHOWN = `${CONTAINER_DATA_ROOT}/.main-tie.json`;

export type StandingSide = { side: TieSide; why: string };

export const writable = (p: AnsweredProbe) => !p.inRecovery && !p.readOnly;

export function sameServer(a: AnsweredProbe, b: AnsweredProbe): boolean {
  return a.started === b.started && (a.sysid === null || b.sysid === null || a.sysid === b.sysid);
}

/** Answered addresses grouped by server identity (NB5 decision 5), each group in list order. */
export function servers<T extends AnsweredProbe>(probes: T[]): T[][] {
  const groups: T[][] = [];
  for (const p of probes) {
    const group = groups.find(g => sameServer(g[0], p));
    if (group) group.push(p);
    else groups.push([p]);
  }
  return groups;
}

/** The manager writes generation 1 by itself on a main with no row, so 1 shows no choice over a tie at 0. */
export function aboveTie(record: TieRecord, generation: number): boolean {
  return generation > Math.max(record.generation, 1);
}

export function atTie(record: TieRecord, generation: number): boolean {
  return generation === record.generation || (record.generation === 0 && generation === 1);
}

export const recordsOf = (ties: Ties): TieRecord[] => (ties.kind === 'read' ? ties.records : ties.own ?? []);

const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
const isAnswered = (p: Probe): p is AnsweredProbe => p.kind === 'answered';

/** The recorded sides, other than the main's own server, that this pass does not settle. */
function standingSides(record: TieRecord, main: AnsweredProbe, answers: Probe[]): StandingSide[] {
  const standing: StandingSide[] = [];
  const otherStore = (p: AnsweredProbe) => record.storeId !== null && p.storeId !== null && p.storeId !== record.storeId;
  for (const side of record.sides) {
    const at = answers.filter(p => side.addresses.includes(p.address));
    const reached = at.filter(isAnswered).filter(p => !otherStore(p));
    const still = reached.find(p => !sameServer(p, main) && !p.inRecovery && atTie(record, p.generation));
    if (!still && reached.length > 0) continue;
    const shown = still ?? at[0];
    standing.push({ side, why: shown ? standsWhy(shown, still !== undefined) : `${side.addresses[0]} is not in DATA_BACKEND_URL` });
  }
  return standing;
}

function standsWhy(p: Probe, still: boolean): string {
  if (p.kind === 'failed') return `${p.address} could not be checked (${p.cause})`;
  if (p.kind === 'refused') return `${p.address} refuses the bot's login (SQLSTATE 28000)`;
  if (!still) return `${p.address} holds another bot's store`;
  return p.readOnly ? `${p.address} is read-only` : `${p.address} still accepts writes at generation ${p.generation}`;
}

/** The record that keeps this database from being chosen, with the sides that stand in the pass; null when none does. */
export function heldBack(records: TieRecord[], chosen: AnsweredProbe, markerStoreId: string | null, answers: Probe[]): { record: TieRecord; standing: StandingSide[] } | null {
  const store = chosen.storeId ?? markerStoreId;
  for (const record of records) {
    if (record.storeId !== null && store !== null && record.storeId !== store) continue;
    if (aboveTie(record, chosen.generation)) continue;
    const standing = standingSides(record, chosen, answers);
    if (standing.length > 0) return { record, standing };
  }
  return null;
}

/** The sides on record with the servers of a later tie at the same generation: each server keeps or gets one side. */
function joined(held: TieSide[], tied: TieSide[]): TieSide[] {
  const sides = held.map(s => ({ ...s, addresses: [...s.addresses] }));
  const taken = new Set<TieSide>();
  for (const server of tied) {
    const home = sides.find(s => !taken.has(s) && s.addresses.some(a => server.addresses.includes(a)));
    if (home) {
      taken.add(home);
      home.addresses.push(...server.addresses.filter(a => !sides.some(s => s.addresses.includes(a))));
      home.machine = server.machine ?? home.machine;
      continue;
    }
    // Its addresses are on record under another server of this tie, so that side no longer speaks for them.
    for (const s of sides) s.addresses = s.addresses.filter(a => !server.addresses.includes(a));
    const added = { ...server, addresses: [...server.addresses] };
    sides.push(added);
    taken.add(added);
  }
  return sides;
}

/** Puts a tie among the records: the higher generation of a store's two counts, and at the same one the sides join. */
function withTie(records: TieRecord[], tie: TieRecord): TieRecord[] {
  const held = records.find(r => r.storeId === tie.storeId);
  if (!held) return [...records, tie];
  if (tie.generation < held.generation) return records;
  const next = tie.generation > held.generation ? tie : { ...held, sides: joined(held.sides, tie.sides) };
  return records.map(r => (r === held ? next : r));
}

/** The highest generation at which two or more of these servers accept writes. */
function tieOf(members: AnsweredProbe[]): { generation: number; tied: AnsweredProbe[][] } | null {
  const open = members.filter(writable);
  for (const generation of [...new Set(open.map(p => p.generation))].sort((a, b) => b - a)) {
    const tied = servers(open.filter(p => p.generation === generation));
    if (tied.length >= 2) return { generation, tied };
  }
  return null;
}

function oneMain(members: AnsweredProbe[]): AnsweredProbe | null {
  const top = Math.max(...members.map(p => p.generation));
  const mains = servers(members.filter(p => writable(p) && p.generation === top));
  return mains.length === 1 ? mains[0][0] : null;
}

function nextRecords(records: TieRecord[], answers: Probe[], mayClear: (record: TieRecord) => boolean): TieRecord[] {
  const answered = answers.filter(isAnswered);
  const named = [...new Set(answered.map(p => p.storeId).filter((id): id is string => id !== null))];
  const ofStore = (id: string) => answered.filter(p => p.storeId === id || p.storeId === null);
  let next = records;
  for (const storeId of named.length > 0 ? named : [null]) {
    const found = tieOf(storeId === null ? answered : ofStore(storeId));
    if (!found) continue;
    const nameless = storeId === null ? undefined : next.find(r => r.storeId === null);
    if (nameless?.sides.every(s => found.tied.some(server => server.some(p => p.storeId === storeId && s.addresses.includes(p.address))))) {
      next = withTie(next.filter(r => r !== nameless), { ...nameless, storeId });
    }
    const sides = found.tied.map((server): TieSide => ({ addresses: [...new Set(server.map(p => p.address))], machine: server[0].machine }));
    next = withTie(next, { storeId, generation: found.generation, sides });
  }
  return next.filter(record => {
    if (!mayClear(record)) return true;
    const main = oneMain(record.storeId === null ? answered : named.includes(record.storeId) ? ofStore(record.storeId) : []);
    return main === null || standingSides(record, main, answers).length > 0;
  });
}

/** The records after one pass. */
export function tieAfter(records: TieRecord[], answers: ProbeAnswer[]): TieRecord[] {
  return nextRecords(records, answers, () => true);
}

function parseTies(text: string): TieRecord[] {
  const ties = (JSON.parse(text) as { ties?: unknown } | null)?.ties;
  const isText = (v: unknown): v is string => typeof v === 'string' && v !== '';
  const isSide = (s: any) => Array.isArray(s?.addresses) && s.addresses.length > 0 && s.addresses.every(isText) && (s.machine === null || typeof s.machine === 'string');
  const isRecord = (r: any) => (r?.storeId === null || isText(r?.storeId)) && Number.isSafeInteger(r.generation) && r.generation >= 0
    && Array.isArray(r.sides) && r.sides.length >= 2 && r.sides.every(isSide);
  if (!Array.isArray(ties) || !ties.every(isRecord)) throw new Error('it does not hold the records of ties in the form the bot writes');
  return ties.map((r): TieRecord => ({
    storeId: r.storeId, generation: r.generation, sides: r.sides.map((s: TieSide) => ({ addresses: s.addresses, machine: s.machine })),
  }));
}

/** A file system error's code and words without its step and path: the path of a temporary file differs at every try. */
const causeOf = (error: unknown): string => {
  if (error instanceof FolderSyncError) return syncWords(error.kind, error.dir, error.code).why;
  if (!(error instanceof Error)) return String(error);
  const { syscall } = error as NodeJS.ErrnoException;
  return syscall === undefined ? error.message : error.message.split(`, ${syscall}`)[0];
};

const notRecordedText = (cause: string) =>
  `[Database] The tie could not be recorded in ${TIE_FILE_SHOWN} (${cause}); this process keeps it in memory and tries again at every check, but a restart before that forgets the tie`;
const notRemovedText = (cause: string) =>
  `[Database] A tie that a check settled could not be removed from ${TIE_FILE_SHOWN} (${cause}); this process ignores it and tries again at every check, but after a restart it counts again until a check settles it`;

export interface KeptPass { answers: ProbeAnswer[]; before: Ties; after: Ties }

/** Every pass over the address list of a process goes through one keeper, which updates the record before it answers. */
export class TieKeeper {
  /** Ties this process found that are not on file. */
  private found: TieRecord[] = [];
  /** The records after the last good read, with what later passes made of them: the ones that count while the file cannot be read. */
  private held: TieRecord[] = [];
  /** The file's text that a failed write or delete should have replaced, and what it should hold after the passes made since. */
  private stale: { text: string; records: TieRecord[] } | null = null;
  /** The last write or delete failed. */
  private owed = false;
  /** At the last failed read the file was there, or it could not be parsed. */
  private broken = false;
  private readonly told = new Set<string>();

  constructor(private readonly file: TieFile) {}

  async pass(probe: () => Promise<ProbeAnswer[]>): Promise<KeptPass> {
    const before = this.look().ties;
    const known = [...recordsOf(before), ...this.found];
    const answers = await probe();
    // From here on nothing awaits: another process can change the file only within these few steps.
    const now = this.look();
    const mayClear = (record: TieRecord) => known.some(r => same(r, record));
    if (now.ties.kind === 'unreadable') {
      this.found = nextRecords(this.found, answers, mayClear);
      this.held = nextRecords(this.held, answers, mayClear);
      if (this.stale) this.stale.records = this.held;
      return { answers, before, after: { ...now.ties, own: this.held } };
    }
    const records = nextRecords(now.ties.records, answers, mayClear);
    this.held = records;
    this.settle(now.text, now.onFile, records);
    return { answers, before, after: { kind: 'read', records } };
  }

  private look(): { ties: Ties; text: string | null; onFile: TieRecord[] } {
    const unreadable = (error: unknown) => ({ ties: { kind: 'unreadable' as const, cause: causeOf(error), own: this.held }, text: null, onFile: [] });
    let text: string | null;
    try {
      text = this.file.read();
    } catch (error) {
      // A read can also fail with no file there (no free file handle), and then its absence later is no deletion.
      this.broken = this.file.there?.() ?? true;
      return unreadable(error);
    }
    let onFile: TieRecord[] = [];
    if (text !== null) {
      try {
        onFile = parseTies(text);
      } catch (error) {
        this.broken = true;
        return unreadable(error);
      }
    } else if (this.broken) {
      // It was there and is gone, so the owner deleted it, which T2 names as the way out.
      this.found = [];
      this.owed = false;
    }
    this.broken = false;
    if (this.stale && this.stale.text !== text) this.stale = null;
    this.found = this.found.filter(r => !onFile.some(f => same(f, r)));
    this.held = this.found.reduce(withTie, this.stale?.records ?? onFile);
    return { ties: { kind: 'read', records: this.held }, text, onFile };
  }

  private settle(text: string | null, onFile: TieRecord[], records: TieRecord[]): void {
    const unchanged = same(records, onFile);
    this.found = records.filter(r => !onFile.some(f => same(f, r)));
    this.stale = null;
    if (unchanged && !this.owed) return;
    try {
      if (records.length > 0) this.file.write(`${JSON.stringify({ ties: records }, null, 2)}\n`);
      else if (text !== null) this.file.remove();
      this.found = [];
      this.owed = false;
      this.told.clear();
    } catch (error) {
      this.owed = true;
      if (text !== null) this.stale = { text, records };
      const line = (records.length > 0 && (unchanged || this.found.length > 0) ? notRecordedText : notRemovedText)(causeOf(error));
      if (this.told.has(line)) return;
      this.told.add(line);
      console.error(line);
    }
  }
}

/** A record that no file holds: the deps of a chooser that gives none. */
export function memoryTieFile(): TieFile {
  let held: string | null = null;
  return { read: () => held, write: text => { held = text; }, remove: () => { held = null; } };
}

const tieFilePath = () => dataPath('.main-tie.json');

const realTieFile: TieFile = {
  read: () => {
    try {
      return fs.readFileSync(tieFilePath(), 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
      throw error;
    }
  },
  write: text => atomicWriteFileSync(tieFilePath(), text),
  remove: () => {
    fs.rmSync(tieFilePath(), { force: true });
    syncFolderSync(path.dirname(tieFilePath()));
  },
  there: () => fs.existsSync(tieFilePath()),
};

const processKeeper = new TieKeeper(realTieFile);

/** The process's one keeper over /data/.main-tie.json. */
export function tieKeeper(): TieKeeper {
  return processKeeper;
}
