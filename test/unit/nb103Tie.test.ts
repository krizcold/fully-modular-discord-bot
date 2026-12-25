import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import {
  decideMain, type AnsweredProbe, type DecideOptions, type Decision, type NoticeRead, type Probe,
} from '../../src/bot/internalSetup/utils/dataBackends/mainDatabase';
import type { TieRecord, TieSide } from '../../src/bot/internalSetup/utils/dataBackends/tieRecord';

// NB103 section 9: the rule of a recorded tie in decideMain, and how one pass changes the records (tieAfter).

const S = 'store-s';
const S2 = 'store-s2';
const T = 'store-t';
const DATE = '2026-12-01T10:00:00.000Z';
const A = 'a:5432/bot';
const W = 'b:5432/bot';
const C = 'c:5432/bot';
const D = 'd:5432/bot';
const E = 'e:5432/bot';
const A2 = '10.0.0.5:5432/bot';
const MACHINE: Record<string, string> = { [A]: 'M', [A2]: 'M', [W]: 'N', [C]: 'K', [D]: 'P', [E]: 'Q' };

function db(address: string, generation = 1, over: Partial<AnsweredProbe> = {}): AnsweredProbe {
  return {
    kind: 'answered', address, entry: `postgresql://bot:pw@${address}`, inRecovery: false, readOnly: false,
    generation, machine: generation === 0 ? null : MACHINE[address], since: generation === 0 ? null : DATE,
    sysid: 'sys', started: `start-${address}`, storeId: S, ...over,
  };
}
const copy = (address: string, generation = 1, over: Partial<AnsweredProbe> = {}) => db(address, generation, { inRecovery: true, ...over });
const readOnly = (address: string, generation = 1) => db(address, generation, { readOnly: true });
const failed = (address: string, cause: string): Probe => ({ kind: 'failed', address, entry: address, cause });
const silent = (address: string): Probe => failed(address, 'a timeout');
const refused = (address: string): Probe => ({ kind: 'refused', address, entry: address });

const side = (address: string, machine: string | null = MACHINE[address]): TieSide => ({ addresses: [address], machine });
const record = (storeId: string | null, generation: number, sides: TieSide[]): TieRecord => ({ storeId, generation, sides });
const AT_1 = record(S, 1, [side(A), side(W)]);
const AT_0 = record(S, 0, [side(A, null), side(W, null)]);
const NAMELESS = record(null, 1, [side(A), side(W)]);

const NONE: NoticeRead = { kind: 'none' };
const notice = (generation: number, ...machines: string[]): NoticeRead => ({ kind: 'notice', generation, machine: machines[0], date: DATE, machines });

type Over = Partial<Omit<DecideOptions, 'ties'>>;
const plain = (probes: Probe[], read: NoticeRead = NONE, over: Over = {}): Decision =>
  decideMain(probes, read, { markerStoreId: S, noticeCheckOff: false, ...over });
const decide = (records: TieRecord[], probes: Probe[], read: NoticeRead = NONE, over: Over = {}): Decision =>
  decideMain(probes, read, { markerStoreId: S, noticeCheckOff: false, ...over, ties: { kind: 'read', records } });

/** What an operator reads of a decision: its outcome with the database chosen, or with the reason. */
const said = (d: Decision) => ('reason' in d ? { outcome: d.outcome, reason: d.reason } : { outcome: d.outcome, address: d.chosen.address });
const chose = (address: string) => ({ outcome: 'chosen', address });
const waits = (outcome: string, reason: string) => ({ outcome, reason });

const T1_A_SILENT = "The bot found two databases that accepted writes at main generation 1, a:5432/bot (M) and b:5432/bot (N), and can't confirm which is the main: a:5432/bot could not be checked (a timeout). It chooses a database again once one holds a higher main generation, or once a single check finds one main and every other one of them answering as a live copy or with another generation. To choose now, open the Database screen of the machine to keep, in its Bot Manager, and press Keep this machine as the main. When that screen shows a copy, stop the bot and the database on the other machine, then press Take over. Both also work when the other machine is gone. When no Bot Manager runs the database to keep, make sure that the other one no longer runs, then delete /data/.main-tie.json, which the bot reads at every check";

const T1_AT_0_A_SILENT = "The bot found two databases that accepted writes at main generation 0, a:5432/bot and b:5432/bot, and can't confirm which is the main: a:5432/bot could not be checked (a timeout). It chooses a database again once one holds main generation 2 or higher, or once a single check finds one main and every other one of them answering as a live copy. To choose now, open the Database screen of the machine to keep, in its Bot Manager, and press Keep this machine as the main. When that screen shows a copy, stop the bot and the database on the other machine, then press Take over. Both also work when the other machine is gone. When no Bot Manager runs the database to keep, make sure that the other one no longer runs, then delete /data/.main-tie.json, which the bot reads at every check";

const T1_OF_THREE = "The bot found 3 databases that accepted writes at main generation 1, a:5432/bot (M), b:5432/bot (N) and c:5432/bot (K), and can't confirm which is the main: a:5432/bot could not be checked (a timeout), b:5432/bot is read-only. It chooses a database again once one holds a higher main generation, or once a single check finds one main and every other one of them answering as a live copy or with another generation. To choose now, open the Database screen of the machine to keep, in its Bot Manager, and press Keep this machine as the main. When that screen shows a copy, stop the bot and the database on the other machine, then press Take over. Both also work when the other machine is gone. When no Bot Manager runs the database to keep, make sure that the other one no longer runs, then delete /data/.main-tie.json, which the bot reads at every check";

const T2 = "/data/.main-tie.json cannot be read (Unexpected end of JSON input), so the bot can't confirm whether two databases still stand as mains; it chooses no database and reads that file again at every check. Repair the file, or delete it once only one database of this bot runs";

const TIE_A_W = "Two databases accept writes at main generation 1: a:5432/bot (M) and b:5432/bot (N); can't confirm which is the main, so the bot stays stopped until the owner chooses one in the Bot Manager";

const CLAUSE = 'a:5432/bot could not be checked (a timeout)';
/** T1 whole, with another clause for the sides that stand. */
const t1 = (clause: string, text = T1_A_SILENT) => text.replace(CLAUSE, () => clause);
const heldBy = (clause: string, text?: string) => waits('tie', t1(clause, text));

describe('NB103 decideMain with a record at 1 of A and W, of the store this machine records', () => {
  it('U1 row 1: A and W both accept writes at 1, tie in the words of today', () => {
    for (const read of [NONE, notice(1, 'N'), notice(2, 'N'), notice(2, 'M', 'N')]) {
      expect(said(decide([AT_1], [db(A), db(W)], read))).toEqual(waits('tie', TIE_A_W));
    }
  });

  it('U2 row 2: A is chosen when W answers as a copy, and when W accepts writes below', () => {
    expect(said(decide([AT_1], [db(A), copy(W)]))).toEqual(chose(A));
    expect(said(decide([AT_1], [db(A), copy(W)], notice(1, 'M')))).toEqual(chose(A));
    expect(said(decide([AT_1], [db(A), db(W, 0)]))).toEqual(chose(A));
    const at2 = record(S, 2, AT_1.sides);
    expect(said(decide([at2], [db(A, 2), db(W, 1)]))).toEqual(chose(A));
  });

  it('U3 row 20: W read-only at 1 holds A back', () => {
    const d = said(decide([AT_1], [db(A), readOnly(W)]));
    expect(d).toEqual(heldBy('b:5432/bot is read-only'));
    expect(JSON.stringify(d)).not.toContain('databases accept writes');
  });

  it('U4 row 3: A silent holds W back, T1 whole', () => {
    expect(said(decide([AT_1], [silent(A), db(W)]))).toEqual(waits('tie', T1_A_SILENT));
  });

  it.each<[string, Probe[], string]>([
    ['unreachable', [failed(A, 'unreachable (ECONNREFUSED)')], 'a:5432/bot could not be checked (unreachable (ECONNREFUSED))'],
    ['a wrong password', [failed(A, 'a wrong password (28P01)')], 'a:5432/bot could not be checked (a wrong password (28P01))'],
    ['a refused login', [refused(A)], "a:5432/bot refuses the bot's login (SQLSTATE 28000)"],
    ['an unusable entry', [failed(A, 'its certificate file /data/ca.pem cannot be read (ENOENT)')], 'a:5432/bot could not be checked (its certificate file /data/ca.pem cannot be read (ENOENT))'],
    ['an address not in the list', [], 'a:5432/bot is not in DATA_BACKEND_URL'],
    ["another bot's store", [db(A, 1, { storeId: T })], "a:5432/bot holds another bot's store"],
  ])('U4 row 3: A with %s holds W back', (_name, answers, clause) => {
    expect(said(decide([AT_1], [...answers, db(W)]))).toEqual(heldBy(clause));
  });

  it('U4: with three sides the text counts them and names every side that stands', () => {
    const three = record(S, 1, [side(A), side(W), side(C)]);
    expect(said(decide([three], [silent(A), readOnly(W), db(C)]))).toEqual(waits('tie', T1_OF_THREE));
  });

  it('U5 rows 4 and 21: W above the record is chosen, with A silent and with A still at 1', () => {
    for (const other of [silent(A), refused(A), db(A)]) {
      for (const read of [NONE, notice(2, 'N'), notice(1, 'N')]) {
        expect(said(decide([AT_1], [other, db(W, 2)], read))).toEqual(chose(W));
      }
    }
  });

  it('U6 row 5: a notice that stops W at 2 today stops it in the same words', () => {
    const at = (read: NoticeRead) => said(decide([AT_1], [silent(A), db(W, 2)], read));
    expect(at(notice(3, 'K', 'N'))).toEqual(waits('behind-notice', "can't confirm that b:5432/bot is the main: it holds generation 2 (N), but 2 machines announced generation 3 in the switch notices (K and N), and no database in DATA_BACKEND_URL holds it. The bot stays stopped until the owner chooses one in the Bot Manager"));
    expect(at(notice(2, 'K', 'N'))).toEqual(waits('tie', "2 machines announced main generation 2 in the switch notices (K and N); can't confirm which is the main, so the bot stays stopped until the owner chooses one in the Bot Manager"));
    const below = at(notice(1, 'K', 'N'));
    expect(below.outcome).toBe('tie');
    expect(below.reason).toMatch(/^2 machines announced main generation 1 in the switch notices \(K and N\); b:5432\/bot holds generation 2 \(N\), but no switch notice above generation 1 naming one machine has been read, so the bot stays stopped until one is read\. /);
    expect(at(notice(2, 'K'))).toEqual(waits('tie', "Two databases accept writes at main generation 2: b:5432/bot (N) and K (K); can't confirm which is the main, so the bot stays stopped until the owner chooses one in the Bot Manager"));
    expect(at(notice(3, 'K'))).toEqual(waits('behind-notice', `can't confirm that b:5432/bot is the main: it holds generation 2 (N), but generation 3 was announced for K on ${DATE}, and no database in DATA_BACKEND_URL holds it. The bot stays stopped. If K holds the main now and b:5432/bot is on this machine, rejoin it as a live copy in the Bot Manager; otherwise join the new main's code or add its address to DATA_BACKEND_URL. If a restore lowered this database's generation, the Bot Manager must raise it to 3 or above`));
  });

  it('U7 row 6: C at 1 beside W at 1 is a tie, with A silent', () => {
    expect(said(decide([AT_1], [silent(A), db(W), db(C)]))).toEqual(waits('tie', "Two databases accept writes at main generation 1: b:5432/bot (N) and c:5432/bot (K); can't confirm which is the main, so the bot stays stopped until the owner chooses one in the Bot Manager"));
  });

  it('U7 row 7: C alone at 1 is held back while A or W is silent', () => {
    expect(said(decide([AT_1], [silent(A), copy(W), db(C)]))).toEqual(waits('tie', T1_A_SILENT));
    expect(said(decide([AT_1], [copy(A), refused(W), db(C)]))).toEqual(heldBy("b:5432/bot refuses the bot's login (SQLSTATE 28000)"));
    expect(said(decide([AT_1], [silent(A), refused(W), db(C)]))).toEqual(heldBy("a:5432/bot could not be checked (a timeout), b:5432/bot refuses the bot's login (SQLSTATE 28000)"));
  });

  it('U8 rows 8 and 9: C is chosen at 1 when A and W are copies or below, and above 1 whatever they answer', () => {
    expect(said(decide([AT_1], [copy(A), copy(W), db(C)]))).toEqual(chose(C));
    expect(said(decide([AT_1], [copy(A), db(W, 0), db(C)]))).toEqual(chose(C));
    for (const a of [silent(A), refused(A), readOnly(A), db(A), copy(A)]) {
      for (const w of [silent(W), db(W), copy(W)]) expect(said(decide([AT_1], [a, w, db(C, 2)]))).toEqual(chose(C));
    }
  });

  it('U9 row 10: a third database that is a copy settles nothing between A and W', () => {
    expect(said(decide([AT_1], [silent(A), db(W), copy(C)]))).toEqual(waits('tie', T1_A_SILENT));
  });

  it("U10 row 11: a notice at 1 that names only W's machine does not choose W", () => {
    expect(said(decide([AT_1], [silent(A), db(W)], notice(1, 'N')))).toEqual(waits('tie', T1_A_SILENT));
  });

  it('U10 row 12: a notice above 1 answers behind-notice as today', () => {
    expect(said(decide([AT_1], [silent(A), db(W)], notice(2, 'K')))).toEqual(waits('behind-notice', `can't confirm that b:5432/bot is the main: it holds generation 1 (N), but generation 2 was announced for K on ${DATE}, and no database in DATA_BACKEND_URL holds it. The bot stays stopped. If K holds the main now and b:5432/bot is on this machine, rejoin it as a live copy in the Bot Manager; otherwise join the new main's code or add its address to DATA_BACKEND_URL. If a restore lowered this database's generation, the Bot Manager must raise it to 2 or above`));
  });

  it('U11 row 13: the notices cannot be read and DATA_NOTICE_CHECK is off, W is held back', () => {
    const d = decide([AT_1], [silent(A), db(W)], { kind: 'failed', cause: 'timeout' }, { noticeCheckOff: true });
    expect(said(d)).toEqual(waits('tie', T1_A_SILENT));
  });

  it.each<[string, NoticeRead, string]>([
    ['a timeout', { kind: 'failed', cause: 'timeout' }, "can't confirm that b:5432/bot (generation 1) is still the main: the switch notices could not be read (timeout)"],
    ['a refused token', { kind: 'failed', cause: 'Discord refused the bot token', status: 401, tokenRefused: true }, "can't confirm that b:5432/bot (generation 1) is still the main: the switch notices could not be read (Discord refused the bot token); correct DISCORD_TOKEN in the env editor of the bot manager (or /data/.env on a bot without a manager), then restart the bot"],
    ['a missing token', { kind: 'failed', cause: 'DISCORD_TOKEN is not set', tokenMissing: true }, "can't confirm that b:5432/bot (generation 1) is still the main: the switch notices could not be read (DISCORD_TOKEN is not set); set DISCORD_TOKEN in the env editor of the bot manager (or /data/.env on a bot without a manager), then start the bot"],
  ])('U11 row 14: with the check on, %s answers cant-check in the words of today', (_name, read, text) => {
    expect(said(decide([AT_1], [silent(A), db(W)], read))).toEqual(waits('cant-check', text));
  });

  it.each([
    'an unreadable generation (SQLSTATE 42501)',
    'an unreadable store id (SQLSTATE 42501)',
  ])('U12 row 15: A with %s answers no-main as today', cause => {
    expect(said(decide([AT_1], [failed(A, cause), db(W)]))).toEqual(waits('no-main', `can't confirm which database is the main: a:5432/bot: ${cause}; the bot waits until those rows can be read or the owner switches in the Bot Manager`));
  });

  describe('row 16: side A has two addresses', () => {
    const twoAddresses = record(S, 1, [{ addresses: [A, A2], machine: 'M' }, side(W)]);

    it('U13: one address silent and the other a copy, side A has answered and W is chosen', () => {
      expect(said(decide([twoAddresses], [silent(A), copy(A2), db(W)]))).toEqual(chose(W));
      expect(said(decide([twoAddresses], [copy(A), db(W)]))).toEqual(chose(W));
    });

    it('U13: one address silent and the other at 1, tie beside W and chosen beside a copy at W', () => {
      expect(said(decide([twoAddresses], [silent(A), db(A2), db(W)]))).toEqual(waits('tie', "Two databases accept writes at main generation 1: 10.0.0.5:5432/bot (M) and b:5432/bot (N); can't confirm which is the main, so the bot stays stopped until the owner chooses one in the Bot Manager"));
      expect(said(decide([twoAddresses], [silent(A), db(A2), copy(W)]))).toEqual(chose(A2));
    });
  });

  it('U14: a record of another store holds nothing back', () => {
    const other = record(T, 1, [side(A), side(W)]);
    expect(said(decide([other], [silent(A), db(W)]))).toEqual(chose(W));
    expect(said(decide([other], [db(A), readOnly(W)]))).toEqual(chose(A));
    expect(said(decide([], [silent(A), db(W)]))).toEqual(chose(W));
  });

  it("U14: a database that names no store is weighed against the marker's record, and against every record when the marker names none", () => {
    const nameless = db(W, 1, { storeId: null });
    expect(said(decide([AT_1], [silent(A), nameless]))).toEqual(waits('tie', T1_A_SILENT));
    expect(said(decide([AT_1], [silent(A), nameless], NONE, { markerStoreId: null }))).toEqual(waits('tie', T1_A_SILENT));
  });

  it("U15 row 19: a boot chooses C of a store that continues the marker's, with A and W silent", () => {
    const c = db(C, 1, { storeId: S2, lineage: [S] });
    expect(said(decide([AT_1], [silent(A), silent(W), c], NONE, { follow: true }))).toEqual(chose(C));
  });
});

describe('NB103 decideMain with a record at generation 0', () => {
  it('U16: A silent holds W at 0 back, T1 with generation 2 or higher', () => {
    expect(said(decide([AT_0], [silent(A), db(W, 0)]))).toEqual(waits('tie', T1_AT_0_A_SILENT));
  });

  it('U46 row 22: A at 1 is held back while W is silent', () => {
    expect(said(decide([AT_0], [db(A), silent(W)]))).toEqual(heldBy('b:5432/bot could not be checked (a timeout)', T1_AT_0_A_SILENT));
  });

  it('U46 row 22: A at 1 is held back while W still accepts writes at 0', () => {
    expect(said(decide([AT_0], [db(A), db(W, 0)]))).toEqual(heldBy('b:5432/bot still accepts writes at generation 0', T1_AT_0_A_SILENT));
  });

  it('U46 row 23: A at 2 is chosen with W silent, at 0 and at 1', () => {
    for (const w of [silent(W), db(W, 0), db(W, 1), copy(W, 2)]) expect(said(decide([AT_0], [db(A, 2), w]))).toEqual(chose(A));
  });
});

describe('NB103 decideMain, which record weighs a database', () => {
  const noMarker = { markerStoreId: null };

  it('U52: the marker records no store id, A of store S is held back by the record of S', () => {
    expect(said(decide([AT_1], [db(A), silent(W)], NONE, noMarker))).toEqual(heldBy('b:5432/bot could not be checked (a timeout)'));
  });

  it('U52: the marker records no store id, C of store T is not held back by the record of S', () => {
    expect(said(decide([AT_1], [silent(A), silent(W), db(C, 1, { storeId: T })], NONE, noMarker))).toEqual(chose(C));
  });

  const tieOfS2 = record(S2, 1, [side(D), side(E)]);
  const e = (generation: number) => db(E, generation, { storeId: S2, lineage: [S] });

  it('U55 row 27: a boot that follows S2 is held back by the record of S2', () => {
    const text = T1_A_SILENT.replace('a:5432/bot (M) and b:5432/bot (N)', 'd:5432/bot (P) and e:5432/bot (Q)');
    expect(said(decide([tieOfS2], [silent(D), e(1)], NONE, { follow: true }))).toEqual(heldBy('d:5432/bot could not be checked (a timeout)', text));
  });

  it('U55 row 27: E above the record is chosen', () => {
    expect(said(decide([tieOfS2], [silent(D), e(2)], NONE, { follow: true }))).toEqual(chose(E));
  });

  describe.each([['names S', S], ['names no store', null]])('U63 row 30: a record that names no store, with a marker that %s', (_name, markerStoreId) => {
    it('A, which names S by now, is held back while W is silent', () => {
      const d = said(decide([NAMELESS], [db(A), silent(W)], NONE, { markerStoreId }));
      expect(d).toEqual(heldBy('b:5432/bot could not be checked (a timeout)'));
      expect(JSON.stringify(d)).not.toContain("another bot's store");
    });

    it('A is chosen once W answers as a copy that names S', () => {
      expect(said(decide([NAMELESS], [db(A), copy(W)], NONE, { markerStoreId }))).toEqual(chose(A));
    });
  });

  it('U63: a marker that names no store, W alone at 1 naming T is held back while A is silent', () => {
    expect(said(decide([NAMELESS], [silent(A), db(W, 1, { storeId: T })], NONE, noMarker))).toEqual(waits('tie', T1_A_SILENT));
  });

  it("U63: W, which names T by now and still accepts writes at 1, is worded by its generation and not as another bot's store", () => {
    expect(said(decide([NAMELESS], [db(A), db(W, 1, { storeId: T })]))).toEqual(heldBy('b:5432/bot still accepts writes at generation 1'));
  });
});

describe('NB103 decideMain with a file that cannot be read', () => {
  const unreadable = (probes: Probe[]) => decideMain(probes, NONE, {
    markerStoreId: S, noticeCheckOff: false, ties: { kind: 'unreadable', cause: 'Unexpected end of JSON input' },
  });

  it('T2: nothing is chosen, at generation 0, 1 and 3', () => {
    for (const generation of [0, 1, 3]) {
      const d = unreadable([db(A, generation)]);
      expect(d.outcome).not.toBe('chosen');
      expect(said(d)).toMatchObject({ reason: T2 });
    }
  });

  it('T2: a pass with two mains keeps the words of today', () => {
    expect(said(unreadable([db(A), db(W)]))).toEqual(waits('tie', TIE_A_W));
  });
});

// ============================================================================
// U17
// ============================================================================

const STORES = ['s1', 's2', null] as const;
const ADDRESSES = [0, 1, 2, 3, 4].map(i => `db${i}:5432/bot`);

interface Server { inRecovery: boolean; readOnly: boolean; generation: number; machine: string; storeId: string | null; follows: boolean }
type Reach = number | 'refused' | 'failed' | 'absent';

const serverArb: fc.Arbitrary<Server> = fc.record({
  inRecovery: fc.boolean(),
  readOnly: fc.oneof({ weight: 4, arbitrary: fc.constant(false) }, { weight: 1, arbitrary: fc.constant(true) }),
  generation: fc.integer({ min: 0, max: 3 }),
  machine: fc.constantFrom('m1', 'm2', 'm3'),
  storeId: fc.constantFrom<string | null>(...STORES),
  follows: fc.boolean(),
});
const reachArb: fc.Arbitrary<Reach> = fc.oneof(
  { weight: 5, arbitrary: fc.integer({ min: 0, max: 2 }) },
  { weight: 3, arbitrary: fc.constantFrom<Reach>('refused', 'failed', 'absent') },
);
const passArb: fc.Arbitrary<Probe[]> = fc.tuple(fc.tuple(serverArb, serverArb, serverArb), fc.tuple(reachArb, reachArb, reachArb, reachArb, reachArb))
  .map(([servers, reach]) => ADDRESSES.flatMap((address, i): Probe[] => {
    const to = reach[i];
    const entry = `e${i}`;
    if (to === 'absent') return [];
    if (to === 'refused') return [{ kind: 'refused', address, entry }];
    if (to === 'failed') return [{ kind: 'failed', address, entry, cause: 'a timeout' }];
    const { follows, ...held } = servers[to];
    return [{ kind: 'answered', address, entry, since: DATE, sysid: 'x', started: `t${to}`, lineage: follows && held.storeId === 's2' ? ['s1'] : [], ...held }];
  }));
const recordArb = (storeId: string | null): fc.Arbitrary<TieRecord | null> => fc.record({
  generation: fc.integer({ min: 0, max: 2 }),
  sideOf: fc.tuple(...ADDRESSES.map(() => fc.integer({ min: 0, max: 3 }))),
}).map(({ generation, sideOf }) => {
  const sides = [0, 1, 2]
    .map((n): TieSide => ({ addresses: ADDRESSES.filter((_, i) => sideOf[i] === n), machine: `m${n + 1}` }))
    .filter(s => s.addresses.length > 0);
  return sides.length >= 2 ? { storeId, generation, sides } : null;
});
const recordsArb = fc.tuple(...STORES.map(storeId => fc.option(recordArb(storeId), { nil: null })))
  .map(list => list.filter((r): r is TieRecord => r !== null));
const noticeArb: fc.Arbitrary<NoticeRead> = fc.oneof(
  { weight: 4, arbitrary: fc.constant<NoticeRead>({ kind: 'none' }) },
  { weight: 1, arbitrary: fc.constant<NoticeRead>({ kind: 'failed', cause: 'timeout' }) },
  { weight: 3, arbitrary: fc.record({ generation: fc.integer({ min: 1, max: 4 }), machines: fc.subarray(['m1', 'm2', 'm3'], { minLength: 1 }) })
    .map((n): NoticeRead => ({ kind: 'notice', date: DATE, machine: n.machines[0], ...n })) },
);

type SideState = 'own' | 'settled' | 'stands' | 'mixed';

/** What the pass shows of one recorded side; 'mixed' when its addresses reach servers in different states. */
function stateOf(r: TieRecord, s: TieSide, chosen: AnsweredProbe, pass: Probe[]): SideState {
  const states = new Set<SideState>();
  for (const p of pass) {
    if (p.kind !== 'answered' || !s.addresses.includes(p.address)) continue;
    if (p.started === chosen.started) states.add('own');
    else if (r.storeId !== null && p.storeId !== null && p.storeId !== r.storeId) states.add('stands');
    else states.add(p.inRecovery || (r.generation === 0 ? p.generation >= 2 : p.generation !== r.generation) ? 'settled' : 'stands');
  }
  if (states.size === 0) return 'stands';
  return states.size === 1 ? [...states][0] : 'mixed';
}

/** Section 1 written a second time: whether the records let this database be chosen; null when a side is 'mixed'. */
function allowed(records: TieRecord[], chosen: AnsweredProbe, markerStoreId: string | null, pass: Probe[]): boolean | null {
  const store = chosen.storeId ?? markerStoreId;
  let unclear = false;
  for (const r of records) {
    if (r.storeId !== null && store !== null && r.storeId !== store) continue;
    if (chosen.generation > (r.generation === 0 ? 1 : r.generation)) continue;
    const states = r.sides.map(s => stateOf(r, s, chosen, pass));
    if (states.includes('stands')) return false;
    if (states.includes('mixed')) unclear = true;
  }
  return unclear ? null : true;
}

describe('NB103 U17: decideMain property', () => {
  it('chooses only above the record or with every other side settled in that pass, and else decides as with no record', () => {
    let held = 0;
    let free = 0;
    fc.assert(fc.property(passArb, noticeArb, recordsArb, fc.constantFrom<string | null>(...STORES), fc.boolean(), fc.boolean(), (pass, read, records, markerStoreId, noticeCheckOff, follow) => {
      const over = { markerStoreId, noticeCheckOff, follow };
      const without = plain(pass, read, over);
      const d = decide(records, pass, read, over);
      if (without.outcome !== 'chosen') {
        expect(said(d)).toEqual(said(without));
        return;
      }
      const may = allowed(records, without.chosen, markerStoreId, pass);
      if (may === null) return;
      if (may) {
        free++;
        expect(said(d)).toEqual(said(without));
      } else {
        held++;
        expect(d.outcome).toBe('tie');
      }
    }), { numRuns: 3_000 });
    expect(held).toBeGreaterThan(20);
    expect(free).toBeGreaterThan(20);
  });
});

// ============================================================================
// tieAfter
// ============================================================================

/** The records after one pass, in one order; the records given are frozen, so a change in place throws. */
async function after(records: TieRecord[], answers: Probe[]): Promise<TieRecord[]> {
  const { tieAfter } = await import('../../src/bot/internalSetup/utils/dataBackends/tieRecord');
  for (const r of records) {
    for (const s of r.sides) { Object.freeze(s.addresses); Object.freeze(s); }
    Object.freeze(r.sides);
    Object.freeze(r);
  }
  return sorted(tieAfter(Object.freeze([...records]) as TieRecord[], answers));
}
function sorted(records: TieRecord[]): TieRecord[] {
  return records
    .map(r => ({
      storeId: r.storeId, generation: r.generation,
      sides: r.sides.map(s => ({ addresses: [...s.addresses].sort(), machine: s.machine })).sort((x, y) => (x.addresses[0] < y.addresses[0] ? -1 : 1)),
    }))
    .sort((x, y) => (String(x.storeId) < String(y.storeId) ? -1 : 1));
}

describe('NB103 tieAfter: a tie is recorded', () => {
  it('U18: two servers of the store that accept writes at 1', async () => {
    expect(await after([], [db(A), db(W)])).toEqual([AT_1]);
    expect(await after([], [db(A), db(W), copy(C), silent(D)])).toEqual([AT_1]);
  });

  it('U18: a side holds every address that reached its server', async () => {
    const second = db(A2, 1, { started: `start-${A}` });
    expect(await after([], [db(A), db(W), second])).toEqual(sorted([record(S, 1, [{ addresses: [A, A2], machine: 'M' }, side(W)])]));
  });

  it('U18: no record for one server under two addresses, a read-only second, or a second of another store', async () => {
    expect(await after([], [db(A), db(A2, 1, { started: `start-${A}` })])).toEqual([]);
    expect(await after([], [db(A), readOnly(W)])).toEqual([]);
    expect(await after([], [db(A), db(W, 1, { storeId: T })])).toEqual([]);
  });

  it('U19: a third server at 1 joins the record', async () => {
    expect(await after([AT_1], [silent(A), db(W), db(C)])).toEqual([record(S, 1, [side(A), side(W), side(C)])]);
  });

  it('U19: a server that is on record under one address gains the other', async () => {
    const second = db(A2, 1, { started: `start-${A}` });
    expect(await after([AT_1], [db(A), second, db(W)])).toEqual(sorted([record(S, 1, [{ addresses: [A, A2], machine: 'M' }, side(W)])]));
  });

  it('U19: two servers at 2 replace the record at 1, and the highest tied generation of a pass counts', async () => {
    expect(await after([AT_1], [db(A, 2), db(C, 2), silent(W)])).toEqual([record(S, 2, [side(A), side(C)])]);
    expect(await after([], [db(A), db(W), db(C, 2), db(D, 2)])).toEqual([record(S, 2, [side(C), side(D)])]);
  });

  it('U19: two servers at 0 leave the record at 1 as it is', async () => {
    expect(await after([AT_1], [db(A, 0), db(W, 0)])).toEqual([AT_1]);
  });

  it('U53: servers of two stores make no tie, and each tie is of its own store', async () => {
    const c = db(C, 1, { storeId: T });
    expect(await after([], [db(A), c])).toEqual([]);
    expect(await after([], [db(A), db(W), c])).toEqual([AT_1]);
  });

  it('U53: a server that names no store counts for the store of the pass, and two of them are a tie of no store', async () => {
    const w = db(W, 1, { storeId: null });
    expect(await after([], [db(A), w])).toEqual([AT_1]);
    expect(await after([], [db(A, 1, { storeId: null }), w])).toEqual([NAMELESS]);
  });
});

describe('NB103 tieAfter: a record is cleared or kept', () => {
  it.each<[string, TieRecord, Probe[]]>([
    ['a copy', AT_1, [db(A), copy(W)]],
    ['below the record, at 0', AT_1, [db(A), db(W, 0)]],
    ['below the record, at 1 of 2', record(S, 2, [side(A), side(W)]), [db(A, 2), db(W, 1)]],
    ['now the same server as the main', AT_1, [db(A), db(W, 1, { started: `start-${A}` })]],
    ['a copy, and the main is above the record', AT_1, [db(A, 2), copy(W, 2)]],
  ])('U20: cleared with one main and the other side %s', async (_name, held, answers) => {
    expect(await after([held], answers)).toEqual([]);
  });

  it('U20 rows 8 and 9: cleared when a third server is the main and both sides are copies', async () => {
    expect(await after([AT_1], [copy(A), copy(W), db(C)])).toEqual([]);
    expect(await after([AT_1], [copy(A), copy(W), db(C, 2)])).toEqual([]);
  });

  it.each<[string, Probe[]]>([
    ['silent', [db(A), silent(W)]],
    ['silent, the main above the record', [db(A, 2), silent(W)]],
    ['no longer in the list', [db(A)]],
    ['refusing the login', [db(A), refused(W)]],
    ['read-only at 1', [db(A), readOnly(W)]],
    ['accepting writes at 1 below a main at 2', [db(A, 2), db(W)]],
    ["at an address of another bot's store", [db(A), db(W, 1, { storeId: T })]],
    ["at an address of another bot's store, as a copy", [db(A), copy(W, 1, { storeId: T })]],
  ])('U21: kept with one main and the other side %s', async (_name, answers) => {
    expect(await after([AT_1], answers)).toEqual([AT_1]);
  });

  it('U21: kept by a pass with no main', async () => {
    expect(await after([AT_1], [copy(A), copy(W)])).toEqual([AT_1]);
    expect(await after([AT_1], [silent(A), silent(W)])).toEqual([AT_1]);
    expect(await after([AT_1], [])).toEqual([AT_1]);
  });

  it('U21: kept while a copy holds a higher generation than the only writable server', async () => {
    expect(await after([AT_1], [db(A), copy(W), copy(C, 2)])).toEqual([AT_1]);
  });

  it('U47: a record at 0 is kept with A at 1 and W silent or at 0, and is at 1 once both are', async () => {
    expect(await after([AT_0], [db(A), silent(W)])).toEqual([AT_0]);
    expect(await after([AT_0], [db(A), db(W, 0)])).toEqual([AT_0]);
    expect(await after([AT_0], [db(A), db(W)])).toEqual([AT_1]);
  });

  it('U47 row 23: with A at 2 a record at 0 is kept while W accepts writes at 0 or 1, and cleared once W is a copy', async () => {
    expect(await after([AT_0], [db(A, 2), db(W, 0)])).toEqual([AT_0]);
    expect(await after([AT_0], [db(A, 2), db(W, 1)])).toEqual([AT_0]);
    expect(await after([AT_0], [db(A, 2), copy(W, 2)])).toEqual([]);
  });

  it('U56: a tie of S2 stands beside the record of S, and clearing one leaves the other', async () => {
    const tieOfS2 = record(S2, 2, [side(D), side(E)]);
    const ofS2 = { storeId: S2 };
    const both = await after([AT_1], [silent(A), silent(W), db(D, 2, ofS2), db(E, 2, ofS2)]);
    expect(both).toEqual([AT_1, tieOfS2]);
    expect(await after(both, [silent(A), silent(W), db(D, 2, ofS2), copy(E, 2, ofS2)])).toEqual([AT_1]);
  });

  it('U57 row 29: an answer as a copy counts only in the pass that also finds the main', async () => {
    const first = await after([AT_1], [silent(A), copy(W)]);
    expect(first).toEqual([AT_1]);
    const second = await after(first, [db(A), silent(W)]);
    expect(second).toEqual([AT_1]);
    expect(await after(second, [db(A), copy(W)])).toEqual([]);
  });

  it('U62: a record of no store is kept with that name while only A names S and W is silent', async () => {
    expect(await after([NAMELESS], [db(A), silent(W)])).toEqual([NAMELESS]);
  });

  it('U62: a record of no store is cleared by a copy that names S', async () => {
    expect(await after([NAMELESS], [db(A), copy(W)])).toEqual([]);
  });

  it('U62: a record of no store becomes the record of S once both sides name S', async () => {
    expect(await after([NAMELESS], [db(A), db(W)])).toEqual([AT_1]);
  });
});
