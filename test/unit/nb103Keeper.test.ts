import * as fs from 'fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { dataPath } from '../../src/utils/dataRoot';
import type { AnsweredProbe, Probe, ProbeAnswer } from '../../src/bot/internalSetup/utils/dataBackends/mainDatabase';
import { SeenKeeper, tieAfter, TieKeeper, tieKeeper, type TieRecord, type TieSide } from '../../src/bot/internalSetup/utils/dataBackends/tieRecord';
import { fakeTieFile, type FakeTieFile } from '../helpers/nb103TieFile';

// NB103 section 3, "When the file fails" and "How a pass changes it": what nb103TieWatch.test.ts leaves to the keeper;
// and the same for the file of the newest main (NB130).

const A = 'a:5432/bot';
const A2 = 'a2:5432/bot';
const W = 'b:5432/bot';
const C = 'c:5432/bot';
const MACHINE: Record<string, string> = { [A]: 'M', [A2]: 'M', [W]: 'N', [C]: 'K' };

const up = (address: string, over: Partial<AnsweredProbe> = {}): AnsweredProbe => ({
  kind: 'answered', address, entry: address, inRecovery: false, readOnly: false, generation: 1, machine: MACHINE[address],
  since: null, sysid: 'sys', started: `start-${address}`, storeId: 'S', ...over,
});
const copy = (address: string) => up(address, { inRecovery: true });
const silent = (address: string): Probe => ({ kind: 'failed', address, entry: address, cause: 'a timeout' });
const side = (...addresses: string[]): TieSide => ({ addresses, machine: MACHINE[addresses[0]] });
const record = (sides: TieSide[], generation = 1): TieRecord => ({ storeId: 'S', generation, sides });
const TIE = record([side(A), side(W)]);
const pass = (keeper: TieKeeper, ...answers: ProbeAnswer[]) => keeper.pass(async () => answers);
const errors = () => vi.mocked(console.error).mock.calls.map(c => String(c[0]));

beforeEach(() => { vi.spyOn(console, 'error').mockImplementation(() => undefined); });
afterEach(() => { vi.restoreAllMocks(); });

describe('NB103 the keeper when the file fails', () => {
  it('a delete that fails: the settled record is ignored, the cause logged once, the delete tried at every pass; a new process reads it again', async () => {
    const file = fakeTieFile();
    const keeper = new TieKeeper(file.file);
    await pass(keeper, up(A), up(W));
    file.failRemove = 'EPERM: operation not permitted';
    expect((await pass(keeper, up(A), copy(W))).after).toEqual({ kind: 'read', records: [] });
    expect(await pass(keeper, up(A), silent(W))).toMatchObject({ before: { kind: 'read', records: [] }, after: { kind: 'read', records: [] } });
    expect(errors()).toEqual(['[Database] A tie that a check settled could not be removed from /data/.main-tie.json (EPERM: operation not permitted); this process ignores it and tries again at every check, but after a restart it counts again until a check settles it']);
    expect((await pass(new TieKeeper(file.file), up(A), silent(W))).after).toEqual({ kind: 'read', records: [TIE] });
    file.failRemove = null;
    await pass(keeper, up(A), silent(W));
    expect(file.text()).toBeNull();
  });

  it.each([
    ['opened', 'EACCES: permission denied', 'open', (tmp: string) => `open '${tmp}'`],
    ['renamed', 'EPERM: operation not permitted', 'rename', (tmp: string) => `rename '${tmp}' -> '/data/.main-tie.json'`],
  ])('a temporary file, named anew at every try, that cannot be %s: T3 once, with the cause and no path', async (_what, words, syscall, step) => {
    const file = fakeTieFile();
    let tries = 0;
    const write = () => {
      tries += 1;
      throw Object.assign(new Error(`${words}, ${step(`/data/.main-tie.json.7.${tries}.tmp`)}`), { code: words.split(':')[0], syscall });
    };
    const keeper = new TieKeeper({ ...file.file, write });
    await pass(keeper, up(A), up(W));
    await pass(keeper, up(A), silent(W));
    await pass(keeper, up(A), silent(W));
    expect(tries).toBe(3);
    expect(errors()).toEqual([`[Database] The tie could not be recorded in /data/.main-tie.json (${words}); this process keeps it in memory and tries again at every check, but a restart before that forgets the tie`]);
  });

  it('a recorded tie counts while the file cannot be read, until a pass settles it or the file is deleted by hand', async () => {
    const file = fakeTieFile();
    const keeper = new TieKeeper(file.file);
    await pass(keeper, up(A), up(W));
    const text = file.text();
    file.failRead = 'EMFILE: too many open files';
    const held = { kind: 'unreadable', own: [TIE] };
    expect(await pass(keeper, up(A), silent(W))).toMatchObject({ before: held, after: held });
    expect((await pass(keeper, up(A), copy(W))).after).toMatchObject({ kind: 'unreadable', own: [] });
    expect(file.text()).toBe(text);
    file.failRead = null;
    expect((await pass(keeper, up(A), silent(W))).after).toEqual({ kind: 'read', records: [TIE] });
    file.set('{');
    expect((await pass(keeper, up(A), silent(W))).after).toMatchObject(held);
    file.set(null);
    expect((await pass(keeper, up(A), silent(W))).after).toEqual({ kind: 'read', records: [] });
    expect([file.text(), file.writes]).toEqual([null, 1]);
  });

  it('a record that the file no longer holds once it is repaired is not written back', async () => {
    const file = fakeTieFile();
    const keeper = new TieKeeper(file.file);
    await pass(keeper, up(A), up(W));
    file.set('{');
    await pass(keeper, up(A), silent(W));
    file.set('{"ties": []}');
    expect((await pass(keeper, up(A), silent(W))).after).toEqual({ kind: 'read', records: [] });
    expect(file.text()).toBe('{"ties": []}');
  });

  it('a tie seen again and settled while the file cannot be read is not written once the file is repaired', async () => {
    const file = fakeTieFile(JSON.stringify({ ties: [record([side(A), side(W), side(C)])] }));
    const keeper = new TieKeeper(file.file);
    await pass(keeper, up(A), silent(W), silent(C));
    file.set('{');
    await pass(keeper, up(A), up(W), silent(C));
    await pass(keeper, up(A), copy(W), copy(C));
    file.set('{"ties": []}');
    expect((await pass(keeper, up(A), silent(W), silent(C))).after).toEqual({ kind: 'read', records: [] });
    expect(file.writes).toBe(0);
  });

  it('a delete that failed, then the same tie seen again while the file cannot be read: the tie stays, in memory and on file', async () => {
    const file = fakeTieFile();
    const keeper = new TieKeeper(file.file);
    await pass(keeper, up(A), up(W));
    file.failRemove = 'EPERM: operation not permitted';
    expect((await pass(keeper, up(A), copy(W))).after).toEqual({ kind: 'read', records: [] });
    file.failRead = 'EMFILE: too many open files';
    expect((await pass(keeper, up(A), up(W))).after).toMatchObject({ kind: 'unreadable', own: [TIE] });
    file.failRead = null;
    file.failRemove = null;
    const kept = { kind: 'read', records: [TIE] };
    expect(await pass(keeper, silent(A), up(W))).toMatchObject({ before: kept, after: kept });
    expect(JSON.parse(file.text()!)).toEqual({ ties: [TIE] });
    expect(file.removes).toBe(0);
  });

  it('a write over an older text that failed, then a pass that settles the tie while the file cannot be read: the tie does not come back', async () => {
    const file = fakeTieFile('{"ties": []}');
    const keeper = new TieKeeper(file.file);
    file.failWrite = 'ENOSPC: no space left on device';
    expect((await pass(keeper, up(A), up(W))).after).toEqual({ kind: 'read', records: [TIE] });
    file.failRead = 'EMFILE: too many open files';
    expect((await pass(keeper, up(A), copy(W))).after).toMatchObject({ kind: 'unreadable', own: [] });
    file.failRead = null;
    file.failWrite = null;
    const none = { kind: 'read', records: [] };
    expect(await pass(keeper, up(A), silent(W))).toMatchObject({ before: none, after: none });
    expect(file.writes).toBe(0);
  });

  it('a tie found while the file cannot be parsed is written once the file is repaired', async () => {
    const file = fakeTieFile('{');
    const keeper = new TieKeeper(file.file);
    await pass(keeper, up(A), up(W));
    file.set('{"ties": []}');
    expect((await pass(keeper, up(A), silent(W))).after).toEqual({ kind: 'read', records: [TIE] });
    expect(JSON.parse(file.text()!)).toEqual({ ties: [TIE] });
  });

  it('a file that could not be parsed and was deleted by hand takes the ties found meanwhile with it', async () => {
    const file = fakeTieFile('{');
    const keeper = new TieKeeper(file.file);
    await pass(keeper, up(A), up(W));
    file.set(null);
    expect((await pass(keeper, silent(A), up(W))).after).toEqual({ kind: 'read', records: [] });
    expect(file.text()).toBeNull();
  });

  it('a file whose read failed and that was deleted by hand takes the ties found meanwhile with it', async () => {
    const file = fakeTieFile('{"ties": []}');
    file.failRead = 'EACCES: permission denied';
    const keeper = new TieKeeper(file.file);
    expect((await pass(keeper, up(A), up(W))).after).toMatchObject({ kind: 'unreadable', own: [TIE] });
    file.failRead = null;
    file.set(null);
    expect((await pass(keeper, silent(A), up(W))).after).toEqual({ kind: 'read', records: [] });
    expect([file.text(), file.writes]).toEqual([null, 0]);
  });

  it('a read that failed with no file there: the tie found meanwhile stays and is written', async () => {
    const file = fakeTieFile();
    file.failRead = 'EMFILE: too many open files';
    const keeper = new TieKeeper({ ...file.file, there: () => file.text() !== null });
    await pass(keeper, up(A), up(W));
    file.failRead = null;
    expect((await pass(keeper, silent(A), up(W))).after).toEqual({ kind: 'read', records: [TIE] });
    expect(JSON.parse(file.text()!)).toEqual({ ties: [TIE] });
  });

  it('a file that another process removed while this one could not read it: a tie found after that stays and is written', async () => {
    const file = fakeTieFile('{"ties":[]}\n');
    file.failRead = 'EMFILE: too many open files';
    const keeper = new TieKeeper({ ...file.file, there: () => file.text() !== null });
    await pass(keeper, up(A), copy(W));
    file.set(null);
    await pass(keeper, up(A), up(W));
    file.failRead = null;
    expect((await pass(keeper, up(A), silent(W))).after).toEqual({ kind: 'read', records: [TIE] });
    expect(JSON.parse(file.text()!)).toEqual({ ties: [TIE] });
  });

  it('on disk: something at the path that cannot be read, once removed by hand, takes the ties found meanwhile with it', async () => {
    const at = dataPath('.main-tie.json');
    fs.rmSync(at, { recursive: true, force: true });
    try {
      fs.mkdirSync(at, { recursive: true });
      expect((await pass(tieKeeper(), up(A), up(W))).after).toMatchObject({ kind: 'unreadable', own: [TIE] });
      fs.rmdirSync(at);
      expect((await pass(tieKeeper(), silent(A), up(W))).after).toEqual({ kind: 'read', records: [] });
      expect(fs.existsSync(at)).toBe(false);
    } finally {
      fs.rmSync(at, { recursive: true, force: true });
    }
  });

  it.each(['[]', '{}', '{"ties": [{"storeId": "S", "generation": 1, "sides": []}]}', '{"ties": [{"storeId": "S", "generation": -1, "sides": [{"addresses": ["a"], "machine": null}, {"addresses": ["b"], "machine": null}]}]}'])(
    'JSON that holds no records of ties cannot be read: %s', async text => {
      const { after } = await pass(new TieKeeper(fakeTieFile(text).file));
      expect(after).toMatchObject({ kind: 'unreadable', cause: 'it does not hold the records of ties in the form the bot writes' });
    });

  it('a probe that throws changes nothing', async () => {
    const file = fakeTieFile();
    const keeper = new TieKeeper(file.file);
    await pass(keeper, up(A), up(W));
    const text = file.text();
    await expect(keeper.pass(async () => { throw new Error('no list'); })).rejects.toThrow('no list');
    expect(file.text()).toBe(text);
  });
});

describe('NB130 the newest main when its file fails', () => {
  const seen = (address: string, generation: number) => ({ storeId: 'S', generation, machine: MACHINE[address], since: null, addresses: [address] });
  const at = (address: string, generation: number) => up(address, { generation });
  const textOf = (...mains: object[]) => JSON.stringify({ mains });
  const keeperOver = (file: FakeTieFile['file']) => new TieKeeper(fakeTieFile().file, new SeenKeeper(file));
  const mains = async (keeper: TieKeeper, ...answers: ProbeAnswer[]) => (await pass(keeper, ...answers)).seen;
  const read = (...held: object[]) => ({ kind: 'read', mains: held });

  it('a record that stays the same is written once', async () => {
    const file = fakeTieFile();
    const keeper = keeperOver(file.file);
    expect(await mains(keeper, at(A, 2), at(W, 3))).toEqual(read(seen(W, 3)));
    expect(await mains(keeper, at(A, 2), silent(W))).toEqual(read(seen(W, 3)));
    expect(JSON.parse(file.text()!)).toEqual({ mains: [seen(W, 3)] });
    expect(file.writes).toBe(1);
  });

  it('while the file cannot be read, what the process has seen counts, and it is written once the file reads again', async () => {
    const file = fakeTieFile();
    const keeper = keeperOver(file.file);
    await mains(keeper, at(A, 2), silent(W));
    file.failRead = 'EMFILE: too many open files';
    expect(await mains(keeper, at(A, 2), at(W, 3))).toEqual({ kind: 'unreadable', cause: 'EMFILE: too many open files', own: [seen(W, 3)] });
    expect(file.writes).toBe(1);
    file.failRead = null;
    expect(await mains(keeper, at(A, 2), silent(W))).toEqual(read(seen(W, 3)));
    expect(JSON.parse(file.text()!)).toEqual({ mains: [seen(W, 3)] });
  });

  it('a read that failed with no file there: the main seen meanwhile stays', async () => {
    const file = fakeTieFile();
    const keeper = keeperOver({ ...file.file, there: () => file.text() !== null });
    file.failRead = 'EMFILE: too many open files';
    await mains(keeper, at(A, 2), at(W, 3));
    file.failRead = null;
    expect(await mains(keeper, at(A, 2), silent(W))).toEqual(read(seen(W, 3)));
  });

  it.each<[string, (file: FakeTieFile) => void]>([
    ['could not be parsed', file => file.set('{')],
    ['could not be written', file => { file.failWrite = 'EACCES: permission denied'; }],
  ])('a file that %s and is then deleted by hand takes what the process has seen with it', async (_what, fail) => {
    const file = fakeTieFile(textOf(seen(A, 2)));
    const keeper = keeperOver(file.file);
    fail(file);
    await mains(keeper, at(A, 2), at(W, 3));
    file.failWrite = null;
    file.set(null);
    expect(await mains(keeper, at(A, 2), silent(W))).toEqual(read(seen(A, 2)));
  });

  it('a write that failed, then a newer main that another process recorded: the newer one stands', async () => {
    const file = fakeTieFile();
    const keeper = keeperOver(file.file);
    file.failWrite = 'EACCES: permission denied';
    await mains(keeper, at(A, 2), at(W, 3));
    file.failWrite = null;
    file.set(textOf(seen(C, 4)));
    expect(await mains(keeper, at(A, 2), silent(W))).toEqual(read(seen(C, 4)));
    file.set(textOf(seen(A, 2)));
    expect(await mains(keeper, at(A, 2), silent(W))).toEqual(read(seen(A, 2)));
  });

  it('a write that failed, then an older main that another process recorded: what this process has seen stands', async () => {
    const file = fakeTieFile();
    const keeper = keeperOver(file.file);
    file.failWrite = 'EACCES: permission denied';
    await mains(keeper, at(A, 2), at(W, 3));
    file.failWrite = null;
    file.set(textOf(seen(A, 2)));
    expect(await mains(keeper, at(A, 2), silent(W))).toEqual(read(seen(W, 3)));
  });

  it('a main that another process records during a pass which found its database as a copy stays', async () => {
    const file = fakeTieFile(textOf(seen(A, 2)));
    const keeper = keeperOver(file.file);
    const answers = [at(A, 2), up(W, { inRecovery: true, generation: 2 })];
    const { seen: after } = await keeper.pass(async () => { file.set(textOf(seen(W, 3))); return answers; });
    expect(after).toEqual(read(seen(W, 3)));
  });

  it.each(['[]', '{}', '{"mains": [{"storeId": "S", "generation": 0, "machine": null, "since": null, "addresses": []}]}', '{"mains": [{"storeId": "S", "generation": 2, "machine": "N", "since": null}]}'])(
    'JSON that holds no newest main cannot be read: %s', async text => {
      const file = fakeTieFile(text);
      expect(await mains(keeperOver(file.file))).toEqual({ kind: 'unreadable', cause: 'it does not hold the newest main in the form the bot writes', own: [] });
      expect(file.text()).toBe(text);
    });
});

describe('NB103 sides whose addresses now reach other servers', () => {
  it('two servers at 1 behind the addresses of one side become two sides', () => {
    expect(tieAfter([record([side(A, A2), side(W)])], [up(A), up(A2), silent(W)])).toEqual([record([side(A), side(W), side(A2)])]);
  });

  it('one server that answers at both sides keeps them apart, so an earlier pass settles neither', () => {
    const both = [up(A, { started: 'one' }), up(W, { started: 'one' }), up(C)];
    expect(tieAfter([TIE], both)).toEqual([{ ...TIE, sides: [side(A), side(W), side(C)] }]);
  });
});
