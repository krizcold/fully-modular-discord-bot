import * as fs from 'fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { dataPath } from '../../src/utils/dataRoot';
import { parseAddressList, type ListEntry } from '../../src/utils/databaseAddress';
import {
  MainChooser, setMainChooser, stopMainWatch, type ChooserDeps, type NoticeRead, type ProbeAnswer, type StepHooks,
} from '../../src/bot/internalSetup/utils/dataBackends/mainDatabase';
import { isSilence, latchWords } from '../../src/bot/internalSetup/utils/dataBackends/postgresBackend';
import type { TieFile, TieKeeper, TieRecord } from '../../src/bot/internalSetup/utils/dataBackends/tieRecord';
import { fakeTieFile, type FakeTieFile } from '../helpers/nb103TieFile';

// NB103 section 9: the watch, its hold, the latched watch, the boot wait and the record's file (U22 to U41, U48, U49,
// U50, U54, U58, U59), through MainChooser over a fake prober, a fake notice reader and a fake backend. A second chooser
// with a keeper of its own over the same file stands for the process after a restart.

const A = 'postgresql://u:p@a:5432/bot';
const B = 'postgresql://u:p@b:5432/bot';
const C = 'postgresql://u:p@c:5432/bot';
const SECOND = 1_000;
const DATE = '2026-11-05T12:00:00.000Z';
const MACHINES: Record<string, string> = { [A]: 'M', [B]: 'N', [C]: 'O' };
const shown = (entry: string) => parseAddressList(entry)[0].shown;

// ---- The texts of section 6 ----

const TO_CHOOSE = 'To choose now, open the Database screen of the machine to keep, in its Bot Manager, and press Keep this machine as the main. When that screen shows a copy, stop the bot and the database on the other machine, then press Take over. Both also work when the other machine is gone. When no Bot Manager runs the database to keep, make sure that the other one no longer runs, then delete /data/.main-tie.json, which the bot reads at every check';

/** T1 for A (M) and B (N); the clause names the side that stands. */
const T1 = (clause: string, generation = 1) =>
  `The bot found two databases that accepted writes at main generation ${generation}, a:5432/bot (M) and b:5432/bot (N), and can't confirm which is the main: ${clause}. It chooses a database again once one holds a higher main generation, or once a single check finds one main and every other one of them answering as a live copy or with another generation. ${TO_CHOOSE}`;
/** T1 for a tie at generation 0, where no database names a machine. */
const T1_AT_0 = (clause: string) =>
  `The bot found two databases that accepted writes at main generation 0, a:5432/bot and b:5432/bot, and can't confirm which is the main: ${clause}. It chooses a database again once one holds main generation 2 or higher, or once a single check finds one main and every other one of them answering as a live copy. ${TO_CHOOSE}`;
const A_TIMEOUT = 'a:5432/bot could not be checked (a timeout)';
const B_TIMEOUT = 'b:5432/bot could not be checked (a timeout)';

const T2 = (cause: string) =>
  `/data/.main-tie.json cannot be read (${cause}), so the bot can't confirm whether two databases still stand as mains; it chooses no database and reads that file again at every check. Repair the file, or delete it once only one database of this bot runs`;
const T2_LATCHED = (cause: string) =>
  `[Database] Not moving yet: /data/.main-tie.json cannot be read (${cause}), so the bot can't confirm whether two databases still stand as mains; this process keeps its unsaved changes and stays stopped`;
const T3 = (cause: string) =>
  `[Database] The tie could not be recorded in /data/.main-tie.json (${cause}); this process keeps it in memory and tries again at every check, but a restart before that forgets the tie`;
const T4 = "[Database] One check found two databases that accepted writes at main generation 1: a:5432/bot (M), which this process uses, and b:5432/bot (N). The bot goes on with a:5432/bot and stops when a later check finds both again. Until a check finds a:5432/bot as the main and the other one as a live copy or with another generation, a restart or an outage of a:5432/bot also stops it until the owner chooses one in the Bot Manager";
const TIE_TEXT = "Two databases accept writes at main generation 1: a:5432/bot (M) and b:5432/bot (N); can't confirm which is the main, so the bot stays stopped until the owner chooses one in the Bot Manager";
const TIE_STEP = "Two databases accept writes at main generation 1 (a:5432/bot, b:5432/bot); can't confirm which is the main";

// ---- The record ----

const side = (entry: string, machine: string | null = MACHINES[entry]) => ({ addresses: [shown(entry)], machine });
const tie = (over: Partial<TieRecord> = {}): TieRecord => ({ storeId: 'S', generation: 1, sides: [side(A), side(B)], ...over });
const textOf = (...ties: TieRecord[]) => JSON.stringify({ ties });
const parsed = (text: string | null) => (text === null ? null : JSON.parse(text));

// Loaded per call: the cases that use no keeper do not need the module.
async function keeperOver(file: TieFile): Promise<TieKeeper> {
  return new (await import('../../src/bot/internalSetup/utils/dataBackends/tieRecord')).TieKeeper(file);
}
/** Why the file cannot be read, in the keeper's own words. */
async function causeOf(fake: FakeTieFile): Promise<string> {
  const { after } = await (await keeperOver(fake.file)).pass(async () => []);
  if (after.kind !== 'unreadable') throw new Error('the file reads');
  expect(after.cause).not.toBe('');
  return after.cause;
}

// ---- The answers ----

type Answered = Extract<ProbeAnswer, { kind: 'answered' }>;
function up(entry: string, over: Partial<Answered> = {}): ProbeAnswer {
  return {
    kind: 'answered', address: shown(entry), entry, inRecovery: false, readOnly: false, generation: 1, machine: MACHINES[entry],
    since: '2026-11-01', sysid: `sys-${entry}`, started: `start-${entry}`, storeId: 'S', ...over,
  };
}
const copy = (entry: string, over: Partial<Answered> = {}) => up(entry, { inRecovery: true, ...over });
const timeout = (entry: string): ProbeAnswer =>
  ({ kind: 'failed', address: shown(entry), entry, cause: 'a timeout', error: new Error('the probe pass bound') });
const refused = (entry: string): ProbeAnswer =>
  ({ kind: 'refused', address: shown(entry), entry, error: Object.assign(new Error('refused'), { code: '28000', severity: 'FATAL' }) });

// ---- The rig ----

class FakeBackend {
  epoch = 1;
  latchWhy: string | null = null;
  state: 'ready' | 'outage' | 'confirming' = 'ready';
  calls: string[] = [];
  moves = true;
  useDatabase = vi.fn(async (entry: string) => {
    if (!this.moves) return false;
    this.entry = entry;
    this.latchWhy = null;
    this.epoch += 1;
    return true;
  });
  constructor(public entry: string) {}
  databaseEpoch() { return this.epoch; }
  chosenEntry() { return this.entry; }
  latchReason() { return this.latchWhy; }
  isMoving() { return false; }
  connectionState() { return { state: this.latchWhy ? 'latched' : this.state }; }
  holdWords() { return this.state === 'ready' ? null : 'held'; }
  noteObservation(error: unknown, epoch: number) {
    if (epoch === this.epoch && !this.latchWhy && isSilence(error)) this.state = 'outage';
  }
  noteEntryAnswered() { if (this.state === 'outage') this.state = 'confirming'; }
  noteConfirmingCause(cause: string) { this.calls.push(`cause:${cause}`); }
  confirmHold() { this.state = 'ready'; this.calls.push('confirmed'); }
  latch(cause: any) { this.epoch += 1; this.latchWhy = latchWords(cause, shown(this.entry)); this.calls.push(`latch:${cause.kind}`); }
}

interface BootOptions {
  list?: string[];
  answers: ProbeAnswer[];
  keeper?: TieKeeper;
  marker?: string | null;
  notice?: NoticeRead;
}

interface World {
  chooser: MainChooser;
  chosen: string | null | undefined;
  list: string[];
  /** Replaces what these addresses answer from the next pass on. */
  set(...answers: ProbeAnswer[]): void;
  notice: NoticeRead;
  marker: string | null;
  /** A thrown `why`, as MarkerUnreadable carries it. */
  markerWhy: string | null;
  /** Runs once inside the next pass, after the addresses answered. */
  during: (() => void) | null;
  passes: number;
}

async function boot(opts: BootOptions): Promise<World> {
  const held = new Map<string, ProbeAnswer>();
  const w = {
    chosen: undefined, list: opts.list ?? [A, B], notice: opts.notice ?? { kind: 'none' }, marker: opts.marker === undefined ? 'S' : opts.marker,
    markerWhy: null, during: null, passes: 0, set: (...answers: ProbeAnswer[]) => { for (const a of answers) held.set(a.entry, a); },
  } as unknown as World;
  w.set(...opts.answers);
  const deps: ChooserDeps = {
    entries: () => parseAddressList(w.list.join(',')),
    probe: async (entries: ListEntry[]) => {
      w.passes += 1;
      const answers = entries.map(e => held.get(e.raw) ?? timeout(e.raw));
      const during = w.during;
      w.during = null;
      during?.();
      return answers;
    },
    readNotice: async () => w.notice,
    sendWaitDm: async () => ({ ok: true }),
    markerStoreId: () => {
      if (w.markerWhy !== null) throw Object.assign(new Error(w.markerWhy), { why: w.markerWhy });
      return w.marker;
    },
    noticeCheckOff: () => false,
    nodeName: () => 'M',
    onWait: () => undefined,
    ...(opts.keeper ? { keeper: opts.keeper } : {}),
  };
  w.chooser = new MainChooser(deps);
  started.push(w.chooser);
  void w.chooser.awaitChoice().then(entry => { w.chosen = entry; });
  await tick(0);
  return w;
}

interface Serving extends World {
  backend: FakeBackend;
  hooks: { [K in keyof StepHooks]-?: ReturnType<typeof vi.fn> };
}

/** A process that chose A while it was the only main, with its watch running. */
async function serve(opts: Partial<BootOptions> = {}): Promise<Serving> {
  const w = await boot({ answers: [up(A), timeout(B)], ...opts });
  expect(w.chosen).toBe(A);
  const backend = new FakeBackend(A);
  const hooks = { stopServing: vi.fn(), report: vi.fn(), markForResave: vi.fn(), startLeave: vi.fn(), mainChanged: vi.fn() };
  w.chooser.attach(backend as any, hooks);
  setMainChooser(w.chooser);
  return Object.assign(w, { backend, hooks });
}

/** A process latched by two tied passes in a row, A and B both at `generation`. */
async function latched(file: FakeTieFile, over: Partial<Answered> = {}): Promise<Serving> {
  const w = await serve({ keeper: await keeperOver(file.file), answers: [up(A, over), timeout(B)] });
  w.set(up(B, over));
  await tick(60 * SECOND);
  expect(w.backend.calls).toEqual(['latch:tie']);
  return w;
}

const started: MainChooser[] = [];
const tick = (ms: number) => vi.advanceTimersByTimeAsync(ms);
const lines = (level: 'warn' | 'error') => vi.mocked(console[level]).mock.calls.map(c => c.map(String).join(' '));
const count = (all: string[], line: string) => all.filter(l => l === line).length;
const waiting = (w: World) => ({ chosen: w.chosen, state: w.chooser.view().state, reason: w.chooser.view().reason });
const waits = (reason: string) => ({ chosen: undefined, state: 'tie', reason });

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] });
  for (const level of ['log', 'warn', 'error'] as const) vi.spyOn(console, level).mockImplementation(() => undefined);
});
afterEach(() => {
  stopMainWatch();
  setMainChooser(null);
  for (const chooser of started.splice(0)) chooser.stop();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('NB103: the watch, latched', () => {
  it.each([
    ['U22: A silent', timeout, A_TIMEOUT],
    ['U23: A refusing the login', refused, "a:5432/bot refuses the bot's login (SQLSTATE 28000)"],
  ])('%s for 12 passes after two tied ones: no move to B; A at 2: the move to A', async (_what, away, clause) => {
    const file = fakeTieFile();
    const w = await latched(file);
    expect(w.hooks.startLeave).toHaveBeenCalledWith(TIE_STEP);
    w.set(away(A));
    const before = w.passes;
    await tick(60 * SECOND);
    expect(w.backend.useDatabase).not.toHaveBeenCalled();
    expect(w.passes - before).toBeGreaterThanOrEqual(12);
    expect(w.chooser.view().reason).toBe(T1(clause));
    expect(parsed(file.text())).toEqual({ ties: [tie()] });
    w.set(up(A, { generation: 2 }));
    await tick(5 * SECOND);
    expect(w.backend.useDatabase.mock.calls).toEqual([[A]]);
  });

  it('U24: B silent and A, its own database, at 1: not reopened', async () => {
    const file = fakeTieFile();
    const w = await latched(file);
    w.set(timeout(B));
    await tick(60 * SECOND);
    expect(w.backend.useDatabase).not.toHaveBeenCalled();
    expect(w.chooser.view().reason).toBe(T1(B_TIMEOUT));
  });

  it('U25: B answers as a live copy: moves to A and clears the record', async () => {
    const file = fakeTieFile();
    const w = await latched(file);
    expect(parsed(file.text())).toEqual({ ties: [tie()] });
    w.set(copy(B));
    await tick(5 * SECOND);
    expect(w.backend.useDatabase.mock.calls).toEqual([[A]]);
    expect(file.text()).toBeNull();
  });

  it("U26: no record, latched on 'replaced', the old main silent and one main at the higher generation: moves", async () => {
    const w = await serve();
    w.set(up(B, { generation: 2 }));
    await tick(30 * SECOND);
    expect(w.backend.calls).toEqual(['latch:replaced']);
    w.set(timeout(A));
    await tick(5 * SECOND);
    expect(w.backend.useDatabase.mock.calls).toEqual([[B]]);
  });

  it("U27: latched on 'replaced', one pass with two mains at 2, then one of them silent: no move", async () => {
    const file = fakeTieFile();
    const w = await serve({ list: [A, B, C], keeper: await keeperOver(file.file) });
    w.set(up(B, { generation: 2 }));
    await tick(30 * SECOND);
    expect(w.backend.calls).toEqual(['latch:replaced']);
    w.set(up(C, { generation: 2 }));
    await tick(5 * SECOND);
    expect(w.backend.useDatabase).not.toHaveBeenCalled();
    w.set(timeout(C));
    await tick(30 * SECOND);
    expect(w.backend.useDatabase).not.toHaveBeenCalled();
    expect(parsed(file.text())).toEqual({ ties: [tie({ generation: 2, sides: [side(B), side(C)] })] });
    expect(w.chooser.view().reason).toBe(
      `The bot found two databases that accepted writes at main generation 2, b:5432/bot (N) and c:5432/bot (O), and can't confirm which is the main: c:5432/bot could not be checked (a timeout). It chooses a database again once one holds a higher main generation, or once a single check finds one main and every other one of them answering as a live copy or with another generation. ${TO_CHOOSE}`,
    );
  });

  it('U28: B at 2 and the move to it fails, then B silent and A at 1: no move, the record stays', async () => {
    const file = fakeTieFile();
    const w = await latched(file);
    w.backend.moves = false;
    w.set(up(B, { generation: 2 }));
    await tick(5 * SECOND);
    expect(w.backend.useDatabase.mock.calls).toEqual([[B]]);
    w.set(timeout(B));
    await tick(30 * SECOND);
    expect(w.backend.useDatabase.mock.calls).toEqual([[B]]);
    expect(parsed(file.text())).toEqual({ ties: [tie()] });
  });

  it("U29: an 'unknown-store' step at equal generation, then the marker reads again and B is silent: no move", async () => {
    const file = fakeTieFile();
    const w = await serve({ keeper: await keeperOver(file.file), answers: [up(A, { storeId: null }), timeout(B)] });
    const why = '/data/.backend.json cannot be parsed';
    w.markerWhy = why;
    w.set(up(B));
    await tick(60 * SECOND);
    expect(w.backend.calls).toEqual(['latch:unknown-store']);
    expect(w.hooks.startLeave).toHaveBeenCalledWith(
      `can't confirm that this bot process's database a:5432/bot (generation 1) is still the main: b:5432/bot accepts writes at generation 1, and ${why}, so the bot can't tell whether that database holds this bot's store`,
    );
    w.markerWhy = null;
    w.set(timeout(B));
    await tick(30 * SECOND);
    expect(w.backend.useDatabase).not.toHaveBeenCalled();
    expect(parsed(file.text())).toEqual({ ties: [tie()] });
  });

  it('U34: A silent, then both answer again: the view, the report and one log line give T1, then the tie of both', async () => {
    const file = fakeTieFile();
    const w = await latched(file);
    w.hooks.report.mockClear();
    w.set(timeout(A));
    await tick(15 * SECOND);
    expect(w.chooser.view().reason).toBe(T1(A_TIMEOUT));
    expect(w.hooks.report.mock.calls).toEqual([[{ url: null, choosing: true, reason: T1(A_TIMEOUT) }]]);
    expect(count(lines('error'), `[Database] Not moving: ${T1(A_TIMEOUT)}`)).toBe(1);
    w.set(up(A));
    await tick(15 * SECOND);
    expect(w.chooser.view().reason).toBe(TIE_TEXT);
    expect(w.hooks.report.mock.calls.slice(1)).toEqual([[{ url: null, choosing: true, reason: TIE_TEXT }]]);
    expect(count(lines('error'), `[Database] Not moving: ${TIE_TEXT}`)).toBe(1);
    w.set(timeout(A));
    await tick(15 * SECOND);
    expect(w.hooks.report.mock.calls.slice(2)).toEqual([[{ url: null, choosing: true, reason: T1(A_TIMEOUT) }]]);
    expect(count(lines('error'), `[Database] Not moving: ${T1(A_TIMEOUT)}`)).toBe(1);
  });
});

describe('NB103: the watch, serving', () => {
  it("U30: a first tied pass that steps by the notice records before the leave, and B is chosen neither latched nor after a restart", async () => {
    const file = fakeTieFile();
    const notice: NoticeRead = { kind: 'notice', generation: 2, machine: 'N', date: DATE };
    const w = await serve({ keeper: await keeperOver(file.file), answers: [up(A, { generation: 2 }), timeout(B)] });
    const atLeave: unknown[] = [];
    w.hooks.startLeave.mockImplementation(() => { atLeave.push(parsed(file.text())); });
    await tick(30 * SECOND);
    w.notice = notice;
    w.set(up(B, { generation: 2 }));
    await tick(30 * SECOND);
    expect(w.backend.calls).toEqual(['latch:tie']);
    w.set(timeout(A));
    await tick(30 * SECOND);
    expect(w.backend.useDatabase).not.toHaveBeenCalled();
    expect(atLeave).toEqual([{ ties: [tie({ generation: 2 })] }]);
    expect(lines('warn').filter(l => l.includes('One check found'))).toEqual([]);
    w.chooser.stop();
    const next = await boot({ keeper: await keeperOver(file.file), answers: [timeout(A), up(B, { generation: 2 })], notice });
    await tick(30 * SECOND);
    expect(waiting(next)).toEqual(waits(T1(A_TIMEOUT, 2)));
  });

  it('U31: one tied pass and no latch, then a new process that finds A silent waits with T1', async () => {
    const file = fakeTieFile();
    const w = await serve({ keeper: await keeperOver(file.file) });
    w.set(up(B));
    await tick(30 * SECOND);
    expect(w.backend.calls).toEqual([]);
    w.chooser.stop();
    const next = await boot({ keeper: await keeperOver(file.file), answers: [timeout(A), up(B)] });
    await tick(30 * SECOND);
    expect(waiting(next)).toEqual(waits(T1(A_TIMEOUT)));
  });

  it('U32: one tied pass, then B silent, read-only and a copy: T4 once as a warning, it goes on serving, and only the copy clears the record', async () => {
    const file = fakeTieFile();
    const w = await serve({ keeper: await keeperOver(file.file) });
    w.set(up(B));
    await tick(30 * SECOND);
    expect(count(lines('warn'), T4)).toBe(1);
    for (const [answer, held] of [[timeout(B), { ties: [tie()] }], [up(B, { readOnly: true }), { ties: [tie()] }], [copy(B), null]] as const) {
      w.set(answer);
      await tick(60 * SECOND);
      expect(parsed(file.text())).toEqual(held);
      expect(w.backend.calls).toEqual([]);
    }
    expect(count(lines('warn'), T4)).toBe(1);
    expect(lines('error')).toEqual([]);
    expect(w.hooks.startLeave).not.toHaveBeenCalled();
  });

  it('U33: a write that fails: T3 once per cause as an error, the tie held in memory, and written once the file takes it', async () => {
    const file = fakeTieFile();
    file.failWrite = 'ENOSPC: no space left on device';
    const w = await serve({ keeper: await keeperOver(file.file) });
    w.set(up(B));
    await tick(30 * SECOND);
    w.set(timeout(B));
    await tick(60 * SECOND);
    expect(count(lines('error'), T3('ENOSPC: no space left on device'))).toBe(1);
    w.set(up(B));
    await tick(30 * SECOND);
    expect(w.backend.calls).toEqual(['latch:tie']);
    file.failWrite = 'EROFS: read-only file system';
    w.set(timeout(A));
    await tick(30 * SECOND);
    expect(w.backend.useDatabase).not.toHaveBeenCalled();
    expect(lines('error').filter(l => l.includes('could not be recorded'))).toEqual([
      T3('ENOSPC: no space left on device'), T3('EROFS: read-only file system'),
    ]);
    expect(file.text()).toBeNull();
    file.failWrite = null;
    await tick(5 * SECOND);
    expect(parsed(file.text())).toEqual({ ties: [tie()] });
  });

  it('U48: a tied pass, B silent for 3 passes, a tied pass: the tie step at the second sight', async () => {
    const file = fakeTieFile();
    const w = await serve({ keeper: await keeperOver(file.file) });
    w.set(up(B));
    await tick(30 * SECOND);
    w.set(timeout(B));
    await tick(90 * SECOND);
    expect(w.backend.calls).toEqual([]);
    w.set(up(B));
    await tick(30 * SECOND);
    expect(w.backend.calls).toEqual(['latch:tie']);
    expect(w.hooks.startLeave).toHaveBeenCalledWith(TIE_STEP);
  });

  it('U48: a third server, listed before the recorded one, joins at the second tied pass: the tie step in that pass, naming the recorded one', async () => {
    const file = fakeTieFile();
    const w = await serve({ list: [A, C, B], keeper: await keeperOver(file.file) });
    w.set(up(B));
    await tick(30 * SECOND);
    expect(w.backend.calls).toEqual([]);
    expect(parsed(file.text())).toEqual({ ties: [tie()] });
    w.set(up(C));
    await tick(30 * SECOND);
    expect(w.backend.calls).toEqual(['latch:tie']);
    expect(w.hooks.startLeave).toHaveBeenCalledWith(TIE_STEP);
  });

  it('U49: a tied pass, an outage of A, then A answers with B silent: the hold stays with T1; B a copy: confirmed', async () => {
    const file = fakeTieFile();
    const w = await serve({ keeper: await keeperOver(file.file) });
    w.set(up(B));
    await tick(30 * SECOND);
    w.set(timeout(A), timeout(B));
    await tick(30 * SECOND);
    expect(w.backend.state).toBe('outage');
    w.set(up(A));
    await tick(30 * SECOND);
    expect(w.backend.state).toBe('confirming');
    expect(new Set(w.backend.calls)).toEqual(new Set([`cause:${T1(B_TIMEOUT)}`]));
    w.set(copy(B));
    await tick(5 * SECOND);
    expect(w.backend.calls.at(-1)).toBe('confirmed');
    expect(file.text()).toBeNull();
  });

  it('U50: the file cannot be parsed: goes on after a tied and a silent pass, steps at the second tied one, and nothing writes over the file', async () => {
    const file = fakeTieFile();
    const w = await serve({ keeper: await keeperOver(file.file) });
    file.set('{"ties": [');
    w.set(up(B));
    await tick(30 * SECOND);
    w.set(timeout(B));
    await tick(30 * SECOND);
    expect(w.backend.calls).toEqual([]);
    w.set(up(B));
    await tick(30 * SECOND);
    expect(w.backend.calls).toEqual(['latch:tie']);
    expect(file.text()).toBe('{"ties": [');
    expect([file.writes, file.removes]).toEqual([0, 0]);
  });

  it.each([
    ['cannot be parsed', (file: FakeTieFile) => file.set('{"ties": [')],
    ['cannot be opened', (file: FakeTieFile) => { file.failRead = 'EACCES: permission denied'; }],
  ])('U50: a tied pass that is recorded, then the file %s: steps at the second tied pass, and nothing writes over the file', async (_what, fail) => {
    const file = fakeTieFile();
    const w = await serve({ keeper: await keeperOver(file.file) });
    w.set(up(B));
    await tick(30 * SECOND);
    expect(parsed(file.text())).toEqual({ ties: [tie()] });
    w.set(timeout(B));
    fail(file);
    const broken = file.text();
    await tick(30 * SECOND);
    expect(w.backend.calls).toEqual([]);
    w.set(up(B));
    await tick(30 * SECOND);
    expect(w.backend.calls).toEqual(['latch:tie']);
    expect(file.text()).toBe(broken);
    expect([file.writes, file.removes]).toEqual([1, 0]);
    expect(count(lines('warn'), T4)).toBe(1);
  });

  it('U58: another process records the tie during a tied pass: goes on with T4 once, then the tie step', async () => {
    const file = fakeTieFile();
    const w = await serve({ keeper: await keeperOver(file.file) });
    w.set(up(B));
    w.during = () => file.set(textOf(tie()));
    await tick(30 * SECOND);
    expect(w.backend.calls).toEqual([]);
    expect(count(lines('warn'), T4)).toBe(1);
    await tick(30 * SECOND);
    expect(w.backend.calls).toEqual(['latch:tie']);
    expect(count(lines('warn'), T4)).toBe(1);
  });

  it("U58: another process's record is on file before a pass that finds B silent: goes on with T4 once, then the tie step at the first tied pass", async () => {
    const file = fakeTieFile();
    const w = await serve({ keeper: await keeperOver(file.file) });
    file.set(textOf(tie()));
    await tick(60 * SECOND);
    expect(w.backend.calls).toEqual([]);
    expect(count(lines('warn'), T4)).toBe(1);
    w.set(up(B));
    await tick(30 * SECOND);
    expect(w.backend.calls).toEqual(['latch:tie']);
    expect(count(lines('warn'), T4)).toBe(1);
  });
});

describe('NB103: the boot wait', () => {
  it('U35: a tie, then A silent for 10 minutes: waits with T1; B at 2: chosen', async () => {
    const file = fakeTieFile();
    const w = await boot({ keeper: await keeperOver(file.file), answers: [up(A), up(B)] });
    expect(waiting(w)).toEqual(waits(TIE_TEXT));
    w.set(timeout(A));
    await tick(10 * SECOND);
    expect(waiting(w)).toEqual(waits(T1(A_TIMEOUT)));
    await tick(600 * SECOND);
    expect(waiting(w)).toEqual(waits(T1(A_TIMEOUT)));
    w.set(up(B, { generation: 2 }));
    await tick(10 * SECOND);
    expect(w.chosen).toBe(B);
  });

  it('U36: a new process over a stored record, only B answering at 1: waits with T1', async () => {
    const file = fakeTieFile(textOf(tie()));
    const w = await boot({ keeper: await keeperOver(file.file), answers: [timeout(A), up(B)] });
    expect(waiting(w)).toEqual(waits(T1(A_TIMEOUT)));
    await tick(60 * SECOND);
    expect(waiting(w)).toEqual(waits(T1(A_TIMEOUT)));
    expect(count(lines('error'), `[Database] ${T1(A_TIMEOUT)}; waiting`)).toBe(1);
  });

  it.each([['silent', timeout], ['refusing the login', refused]])('U37: no record, the other address %s: chosen at that pass', async (_what, away) => {
    const w = await boot({ answers: [away(A), up(B)] });
    expect(w.chosen).toBe(B);
  });

  it('U37: a tie of one pass, a server restarting under two addresses, that then answers as one server: chosen, the record cleared', async () => {
    const file = fakeTieFile();
    const one = { sysid: 'sys', machine: 'M' };
    const w = await boot({ keeper: await keeperOver(file.file), answers: [up(A, { ...one, started: 'first' }), up(B, { ...one, started: 'second' })] });
    expect(w.chosen).toBeUndefined();
    expect(parsed(file.text())).toEqual({ ties: [tie({ sides: [side(A, 'M'), side(B, 'M')] })] });
    w.set(up(A, { ...one, started: 'second' }));
    await tick(10 * SECOND);
    expect(w.chosen).toBe(A);
    expect(file.text()).toBeNull();
  });

  it.each([
    ['cannot be parsed', (file: FakeTieFile) => file.set('{"ties": ['), (file: FakeTieFile) => file.set(textOf())],
    ['cannot be opened', (file: FakeTieFile) => { file.failRead = 'EACCES: permission denied'; }, (file: FakeTieFile) => { file.failRead = null; }],
  ])('U38: the file %s: a boot waits with T2 and writes nothing; repaired: it chooses', async (_what, fail, repair) => {
    const file = fakeTieFile();
    fail(file);
    const cause = await causeOf(file);
    const w = await boot({ keeper: await keeperOver(file.file), answers: [up(A), copy(B)] });
    await tick(30 * SECOND);
    expect(w.chosen).toBeUndefined();
    expect(w.chooser.view().reason).toBe(T2(cause));
    expect(count(lines('error'), `[Database] ${T2(cause)}; waiting`)).toBe(1);
    expect([file.writes, file.removes]).toEqual([0, 0]);
    repair(file);
    await tick(10 * SECOND);
    expect(w.chosen).toBe(A);
  });

  it('U38: the file cannot be parsed while a process is latched: no move and one line; deleted: it moves', async () => {
    const file = fakeTieFile();
    const w = await latched(file);
    w.set(timeout(A));
    await tick(5 * SECOND);
    file.set('{"ties": [');
    const cause = await causeOf(file);
    await tick(30 * SECOND);
    expect(w.backend.useDatabase).not.toHaveBeenCalled();
    expect(count(lines('error'), T2_LATCHED(cause))).toBe(1);
    file.set(null);
    await tick(5 * SECOND);
    expect(w.backend.useDatabase.mock.calls).toEqual([[B]]);
  });

  it.each([
    [0, { generation: 0, machine: null }, T1_AT_0(A_TIMEOUT)],
    [3, { generation: 3 }, T1(A_TIMEOUT, 3)],
  ])('U38: the file deleted by hand, a tie at generation %i: a waiting boot and a latched process choose at the next pass', async (generation, over, reason) => {
    const machine = generation === 0 ? { machine: null } : {};
    const stored = tie({ generation, sides: [{ ...side(A), ...machine }, { ...side(B), ...machine }] });
    const bootFile = fakeTieFile(textOf(stored));
    const w = await boot({ keeper: await keeperOver(bootFile.file), answers: [timeout(A), up(B, over)] });
    await tick(30 * SECOND);
    expect(waiting(w)).toEqual(waits(reason));
    bootFile.set(null);
    await tick(10 * SECOND);
    expect(w.chosen).toBe(B);

    const file = fakeTieFile();
    const p = await latched(file, over);
    expect(parsed(file.text())).toEqual({ ties: [stored] });
    p.set(timeout(A));
    await tick(30 * SECOND);
    expect(p.backend.useDatabase).not.toHaveBeenCalled();
    file.set(null);
    await tick(5 * SECOND);
    expect(p.backend.useDatabase.mock.calls).toEqual([[B]]);
    expect(file.text()).toBeNull();
  });

  const MIXED = 'DATA_BACKEND_URL reaches databases of different bots (store S at a:5432/bot, store T at c:5432/bot) and this machine records no store id yet; remove the wrong address';

  it("U54: rows 24 and 25, no store id on record: A of S and C of T are 'mixed-stores'; C's address removed: A chosen", async () => {
    const w = await boot({ list: [A, C], marker: null, answers: [up(A), up(C, { storeId: 'T' })] });
    expect(waiting(w)).toEqual({ chosen: undefined, state: 'mixed-stores', reason: MIXED });
    w.list = [A];
    await tick(10 * SECOND);
    expect(w.chosen).toBe(A);
  });

  it('U54: rows 24 and 25 write no file', async () => {
    const file = fakeTieFile();
    const w = await boot({ list: [A, C], marker: null, keeper: await keeperOver(file.file), answers: [up(A), up(C, { storeId: 'T' })] });
    w.list = [A];
    await tick(10 * SECOND);
    expect(w.chosen).toBe(A);
    expect([file.text(), file.writes]).toEqual([null, 0]);
  });

  it("U54: row 26, A and B of S beside C of T: 'mixed-stores' with the tie recorded; C's address removed and B silent: waits with T1", async () => {
    const file = fakeTieFile();
    const w = await boot({ list: [A, B, C], marker: null, keeper: await keeperOver(file.file), answers: [up(A), up(B), up(C, { storeId: 'T' })] });
    expect(waiting(w)).toEqual({ chosen: undefined, state: 'mixed-stores', reason: MIXED });
    const recorded = file.text();
    w.list = [A, B];
    w.set(timeout(B));
    await tick(10 * SECOND);
    expect(waiting(w)).toEqual(waits(T1(B_TIMEOUT)));
    expect(parsed(recorded)).toEqual({ ties: [tie()] });
  });

  it("U59: two databases of a store that continues the marker's: the tie, then T1 with one silent; the other above it: chosen, and the boot follows that store", async () => {
    const file = fakeTieFile();
    const moved = { storeId: 'S2', lineage: ['S'] };
    const w = await boot({ keeper: await keeperOver(file.file), answers: [up(A, moved), up(B, moved)] });
    expect(waiting(w)).toEqual(waits(TIE_TEXT));
    w.set(timeout(A));
    await tick(10 * SECOND);
    expect(waiting(w)).toEqual(waits(T1(A_TIMEOUT)));
    expect(parsed(file.text())).toEqual({ ties: [tie({ storeId: 'S2' })] });
    w.set(up(B, { ...moved, generation: 2 }));
    await tick(10 * SECOND);
    expect(w.chosen).toBe(B);
    // Under the marker S, a hold on a database of S2 is confirmed only when this boot follows S2.
    const backend = new FakeBackend(B);
    backend.state = 'confirming';
    w.chooser.attach(backend as any, { stopServing: vi.fn(), report: vi.fn(), markForResave: vi.fn(), startLeave: vi.fn() });
    await tick(30 * SECOND);
    expect(backend.calls).toEqual(['confirmed']);
  });
});

describe('NB103: the file /data/.main-tie.json', () => {
  const FILE = dataPath('.main-tie.json');
  const SECRET_A = 'postgresql://bot-user-7:pw-secret-9@a:5432/bot';
  const SECRET_B = 'postgresql://bot-user-7:pw-secret-9@b:5432/bot';
  const onFile = () => (fs.existsSync(FILE) ? fs.readFileSync(FILE, 'utf8') : null);

  /** The one keeper of a process that just started. */
  async function processKeeper(): Promise<TieKeeper> {
    vi.resetModules();
    return (await import('../../src/bot/internalSetup/utils/dataBackends/tieRecord')).tieKeeper();
  }

  beforeEach(() => {
    vi.useRealTimers();
    // A real clock: the retry of a rename in atomicWriteFileSync waits on Date.
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
    fs.rmSync(FILE, { recursive: true, force: true });
  });
  afterEach(() => fs.rmSync(FILE, { recursive: true, force: true }));

  const secret = (entry: string, as: string) => ({ ...up(as), entry }) as ProbeAnswer;

  it('U39: a tie written by one process is read back by the next, which waits on it', async () => {
    const w = await boot({ keeper: await processKeeper(), answers: [up(A), up(B)] });
    expect(waiting(w)).toEqual(waits(TIE_TEXT));
    w.chooser.stop();
    expect((await (await processKeeper()).pass(async () => [])).before).toEqual({ kind: 'read', records: [tie()] });
    const next = await boot({ keeper: await processKeeper(), answers: [timeout(A), up(B)] });
    expect(waiting(next)).toEqual(waits(T1(A_TIMEOUT)));
  });

  it("U41: the file's text holds the addresses and machines, and no user and no password", async () => {
    await boot({ list: [SECRET_A, SECRET_B], keeper: await processKeeper(), answers: [secret(SECRET_A, A), secret(SECRET_B, B)] });
    const text = onFile();
    expect(parsed(text)).toEqual({
      ties: [{ storeId: 'S', generation: 1, sides: [{ addresses: ['a:5432/bot'], machine: 'M' }, { addresses: ['b:5432/bot'], machine: 'N' }] }],
    });
    expect(text).not.toMatch(/bot-user-7|pw-secret-9|postgresql:/);
  });

  it('U40: a record another process wrote again during the pass that clears it stays; the next pass with its third side a copy deletes the file', async () => {
    const w = await serve({ list: [A, B, C], keeper: await processKeeper() });
    fs.writeFileSync(FILE, textOf(tie()));
    const again = textOf(tie({ sides: [side(A), side(B), side(C)] }));
    w.set(copy(B));
    w.during = () => fs.writeFileSync(FILE, again);
    await tick(30 * SECOND);
    expect(onFile()).toBe(again);
    w.set(copy(C));
    await tick(30 * SECOND);
    expect(onFile()).toBeNull();
    expect(w.backend.calls).toEqual([]);
  });

  it('U40: a record another process wrote during a pass that finds one main and a copy stays; the next such pass deletes the file', async () => {
    const w = await serve({ keeper: await processKeeper(), answers: [up(A), copy(B)] });
    w.during = () => fs.writeFileSync(FILE, textOf(tie()));
    await tick(30 * SECOND);
    expect(onFile()).toBe(textOf(tie()));
    await tick(30 * SECOND);
    expect(onFile()).toBeNull();
  });
});
