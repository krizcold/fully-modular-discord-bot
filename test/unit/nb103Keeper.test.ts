import fs from 'fs';
import { syncBuiltinESMExports } from 'module';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ onFolderSync: null as null | ((dir: string) => void) }));
vi.mock('../../src/bot/internalSetup/utils/folderChain', async orig => {
  const real = await orig<typeof import('../../src/bot/internalSetup/utils/folderChain')>();
  return { ...real, syncFolderSync: (dir: string) => { h.onFolderSync?.(dir); return real.syncFolderSync(dir); } };
});

import { dataPath } from '../../src/utils/dataRoot';
import type { AnsweredProbe, Probe, ProbeAnswer } from '../../src/bot/internalSetup/utils/dataBackends/mainDatabase';
import { memoryTieFile, SeenKeeper, tieAfter, TieKeeper, tieKeeper, type TieRecord, type TieSide } from '../../src/bot/internalSetup/utils/dataBackends/tieRecord';
import { DAMAGED, expectNodeQuotesToken, saidBy, tokenPieces } from '../helpers/damagedJson';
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
afterEach(() => {
  h.onFolderSync = null;
  vi.restoreAllMocks();
  syncBuiltinESMExports();
});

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

  describe('on disk, a pass that settles the tie', () => {
    const at = dataPath('.main-tie.json');
    const clean = () => { for (const file of [at, dataPath('.main-seen.json')]) fs.rmSync(file, { force: true }); };
    beforeEach(clean);
    afterEach(clean);

    it('removes the file and then syncs its folder, so a power cut does not bring the tie back', async () => {
      await pass(tieKeeper(), up(A), up(W));
      expect(JSON.parse(fs.readFileSync(at, 'utf8'))).toEqual({ ties: [TIE] });
      const synced: Array<{ dir: string; there: boolean }> = [];
      h.onFolderSync = dir => { synced.push({ dir, there: fs.existsSync(at) }); };
      await pass(tieKeeper(), up(A), copy(W));
      expect(synced).toContainEqual({ dir: dataPath(), there: false });
      expect(errors()).toEqual([]);
    });

    it('says nothing when another process removed the file first', async () => {
      await pass(tieKeeper(), up(A), up(W));
      const read = fs.readFileSync.bind(fs) as any;
      const { after } = await tieKeeper().pass(async () => {
        vi.spyOn(fs, 'readFileSync').mockImplementation(((...given: any[]) => {
          const text = read(...given);
          if (given[0] === at) fs.unlinkSync(at);
          return text;
        }) as any);
        syncBuiltinESMExports();
        return [up(A), copy(W)];
      });
      expect(after).toEqual({ kind: 'read', records: [] });
      expect(fs.existsSync(at)).toBe(false);
      expect(errors()).toEqual([]);
    });
  });

  it.each(['[]', '{}', '{"ties": [{"storeId": "S", "generation": 1, "sides": []}]}', '{"ties": [{"storeId": "S", "generation": -1, "sides": [{"addresses": ["a"], "machine": null}, {"addresses": ["b"], "machine": null}]}]}'])(
    'JSON that holds no records of ties cannot be read: %s', async text => {
      const { after } = await pass(new TieKeeper(fakeTieFile(text).file));
      expect(after).toMatchObject({ kind: 'unreadable', cause: 'it does not hold the records of ties in the form the bot writes' });
    });

  it('NB172: a file of the ties or of the newest main damaged right after a token: the cause is that it is not valid JSON, and holds no piece of the token', async () => {
    expectNodeQuotesToken();
    const ties = fakeTieFile(DAMAGED);
    const newest = fakeTieFile(DAMAGED);
    const { before, after, seen } = await pass(new TieKeeper(ties.file, new SeenKeeper(newest.file)), up(A), copy(W));
    const cause = 'it is not valid JSON';
    expect({ before, after, seen }).toMatchObject({ before: { kind: 'unreadable', cause }, after: { kind: 'unreadable', cause }, seen: { kind: 'unreadable', cause } });
    expect(tokenPieces(`${JSON.stringify({ before, after, seen })}\n${saidBy(vi.mocked(console.error))}`)).toEqual([]);
    expect([ties.text(), newest.text()]).toEqual([DAMAGED, DAMAGED]);
  });

  const good = { addresses: ['a'], machine: null };
  const tie = (over: object) => ({ storeId: 'S', generation: 1, sides: [good, { addresses: ['b'], machine: 'N' }], ...over });
  it.each<[string, unknown]>([
    ['a record that is null', null],
    ['a store id that is a number', tie({ storeId: 5 })],
    ['an empty store id', tie({ storeId: '' })],
    ['no store id', tie({ storeId: undefined })],
    ['a generation that is not whole', tie({ generation: 1.5 })],
    ['a side that is null', tie({ sides: [good, null] })],
    ['a side without addresses', tie({ sides: [good, { machine: 'N' }] })],
    ['a side with an empty list of addresses', tie({ sides: [good, { addresses: [], machine: 'N' }] })],
    ['a side whose addresses are one text', tie({ sides: [good, { addresses: 'b', machine: 'N' }] })],
    ['a side with an address that is a number', tie({ sides: [good, { addresses: ['b', 5], machine: 'N' }] })],
    ['a side with an empty address', tie({ sides: [good, { addresses: ['b', ''], machine: 'N' }] })],
    ['a side whose machine is a number', tie({ sides: [good, { addresses: ['b'], machine: 5 }] })],
  ])('a file of ties with %s cannot be read, and the whole file counts as unreadable', async (_what, bad) => {
    const file = fakeTieFile(JSON.stringify({ ties: [tie({}), bad] }));
    const { after } = await pass(new TieKeeper(file.file));
    expect(after).toEqual({ kind: 'unreadable', cause: 'it does not hold the records of ties in the form the bot writes', own: [] });
  });

  it('a tie of no store seen again as the file has it, before the tie of another store, writes nothing', async () => {
    const text = JSON.stringify({ ties: [{ ...TIE, storeId: null }, { ...record([side(C), side(A2)]), storeId: 'T' }] });
    const file = fakeTieFile(text);
    await pass(new TieKeeper(file.file), up(A, { storeId: null }), up(W, { storeId: null }));
    expect([file.text(), file.writes]).toEqual([text, 0]);
  });

  const NOT_RECORDED = '[Database] The tie could not be recorded in /data/.main-tie.json (ENOSPC: no space left on device); this process keeps it in memory and tries again at every check, but a restart before that forgets the tie';

  it('a file deleted by hand, and the tie that another process records during the next pass: it stands, with no write and no line', async () => {
    const file = fakeTieFile('{');
    const keeper = new TieKeeper(file.file);
    await pass(keeper, up(A), silent(W));
    file.set(null);
    file.failWrite = 'ENOSPC: no space left on device';
    const { after } = await keeper.pass(async () => { file.set(JSON.stringify({ ties: [TIE] })); return [up(A), silent(W)]; });
    expect(after).toEqual({ kind: 'read', records: [TIE] });
    expect(errors()).toEqual([]);
  });

  it('a delete that failed, then another tie that another process recorded: that tie counts', async () => {
    const file = fakeTieFile();
    const keeper = new TieKeeper(file.file);
    await pass(keeper, up(A), up(W));
    file.failRemove = 'EPERM: operation not permitted';
    expect((await pass(keeper, up(A), copy(W))).after).toEqual({ kind: 'read', records: [] });
    const other = record([side(A), side(C)]);
    file.set(JSON.stringify({ ties: [other] }));
    const kept = { kind: 'read', records: [other] };
    expect(await pass(keeper, up(A), silent(C))).toMatchObject({ before: kept, after: kept });
  });

  it('a tie found while the file cannot be parsed, then read from the repaired file, does not come back once another process settles it', async () => {
    const file = fakeTieFile('{');
    const keeper = new TieKeeper(file.file);
    await pass(keeper, up(A), up(W));
    file.set(JSON.stringify({ ties: [TIE] }));
    await keeper.pass(async () => { file.failRead = 'EMFILE: too many open files'; return [up(A), silent(W)]; });
    file.failRead = null;
    file.set('{"ties": []}');
    expect((await pass(keeper, up(A), silent(W))).after).toEqual({ kind: 'read', records: [] });
    expect([file.text(), file.writes]).toEqual(['{"ties": []}', 0]);
  });

  it('a tie that was never recorded and is then settled: nothing is removed, and no line says that a removal failed', async () => {
    const file = fakeTieFile();
    const keeper = new TieKeeper(file.file);
    file.failWrite = 'ENOSPC: no space left on device';
    await pass(keeper, up(A), up(W));
    file.failRemove = 'EPERM: operation not permitted';
    expect((await pass(keeper, up(A), copy(W))).after).toEqual({ kind: 'read', records: [] });
    expect(errors()).toEqual([NOT_RECORDED]);
  });

  it('a write that fails is logged once, and again when it fails after one that went through', async () => {
    const file = fakeTieFile();
    const keeper = new TieKeeper(file.file);
    file.failWrite = 'ENOSPC: no space left on device';
    await pass(keeper, up(A), up(W));
    await pass(keeper, up(A), silent(W));
    expect(errors()).toEqual([NOT_RECORDED]);
    file.failWrite = null;
    await pass(keeper, up(A), silent(W));
    file.failWrite = 'ENOSPC: no space left on device';
    await pass(keeper, up(A), up(C));
    expect(errors()).toEqual([NOT_RECORDED, NOT_RECORDED]);
  });

  it('a write that put the tie in place and then failed is made again at every check until it goes through', async () => {
    const file = fakeTieFile();
    let tries = 0;
    let fails = true;
    const write = (text: string) => {
      tries += 1;
      file.set(text);
      if (fails) throw new Error('ENOSPC: no space left on device');
    };
    const keeper = new TieKeeper({ ...file.file, write });
    await pass(keeper, up(A), up(W));
    await pass(keeper, up(A), silent(W));
    expect(tries).toBe(2);
    expect(errors()).toEqual([NOT_RECORDED]);
    fails = false;
    await pass(keeper, up(A), silent(W));
    await pass(keeper, up(A), silent(W));
    expect(tries).toBe(3);
  });

  it('one of two recorded ties is settled and the write without it fails: the line says that the settled tie could not be removed', async () => {
    const other = { ...record([side(C), side(A2)]), storeId: 'T' };
    const file = fakeTieFile(JSON.stringify({ ties: [TIE, other] }));
    file.failWrite = 'ENOSPC: no space left on device';
    expect((await pass(new TieKeeper(file.file), up(A), copy(W))).after).toEqual({ kind: 'read', records: [other] });
    expect(errors()).toEqual(['[Database] A tie that a check settled could not be removed from /data/.main-tie.json (ENOSPC: no space left on device); this process ignores it and tries again at every check, but after a restart it counts again until a check settles it']);
  });

  it('a tie that could not be written over an empty list and is then settled is not said again to be kept in memory', async () => {
    const file = fakeTieFile('{"ties": []}');
    const keeper = new TieKeeper(file.file);
    file.failWrite = 'ENOSPC: no space left on device';
    await pass(keeper, up(A), up(W));
    file.failRemove = 'EPERM: operation not permitted';
    expect((await pass(keeper, up(A), copy(W))).after).toEqual({ kind: 'read', records: [] });
    expect(errors().filter(line => line.includes('could not be recorded'))).toEqual([NOT_RECORDED]);
  });

  it('a tie that is kept in memory only and is settled does not come back', async () => {
    const keeper = new TieKeeper(memoryTieFile());
    expect((await pass(keeper, up(A), up(W))).after).toEqual({ kind: 'read', records: [TIE] });
    expect((await pass(keeper, up(A), copy(W))).after).toEqual({ kind: 'read', records: [] });
    expect((await pass(keeper, up(A), silent(W))).after).toEqual({ kind: 'read', records: [] });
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

  it('a file that could not be read and is then deleted by hand takes what the process has seen with it', async () => {
    const file = fakeTieFile(textOf(seen(A, 2)));
    const keeper = keeperOver(file.file);
    file.failRead = 'EACCES: permission denied';
    await mains(keeper, at(A, 2), at(W, 3));
    file.failRead = null;
    file.set(null);
    expect(await mains(keeper, at(A, 2), silent(W))).toEqual(read(seen(A, 2)));
  });

  it('a file that is deleted right after a check read it and could not parse it counts as deleted by hand', async () => {
    const file = fakeTieFile('{');
    let deleted = false;
    const keeper = keeperOver({
      ...file.file,
      read: () => {
        const text = file.file.read();
        if (deleted) file.set(null);
        return text;
      },
      there: () => file.text() !== null,
    });
    await keeper.pass(async () => { deleted = true; return [at(A, 2), at(W, 3)]; });
    expect(await mains(keeper, at(A, 2), silent(W))).toEqual(read(seen(A, 2)));
  });

  it('a write that failed after the newest main became a copy: the main it copies stays the one that counts', async () => {
    const file = fakeTieFile(textOf(seen(W, 3)));
    const keeper = keeperOver(file.file);
    file.failWrite = 'EACCES: permission denied';
    const settled = { ...read(seen(A, 2)), unwritten: { why: 'could not be written (EACCES: permission denied)', onFile: [seen(W, 3)] } };
    expect(await mains(keeper, at(A, 2), up(W, { inRecovery: true, generation: 2 }))).toEqual(settled);
    expect(await mains(keeper, at(A, 2), silent(W))).toEqual(settled);
  });

  it.each<[string, object[], object[]]>([
    ['an older main of the same store: that one goes', [seen(A, 2)], [seen(W, 3)]],
    ['a main of another store: both stand', [{ ...seen(C, 4), storeId: 'T' }], [{ ...seen(C, 4), storeId: 'T' }, seen(W, 3)]],
    ['a tie at the same generation: the tie stands', [{ ...seen(W, 3), machine: null, addresses: [W, C] }], [{ ...seen(W, 3), machine: null, addresses: [W, C] }]],
  ])('a write that failed, then another process recorded %s, also in a check that no database answers', async (_what, recorded, stand) => {
    const file = fakeTieFile();
    const keeper = keeperOver(file.file);
    file.failWrite = 'EACCES: permission denied';
    await mains(keeper, at(A, 2), at(W, 3));
    file.failWrite = null;
    file.set(textOf(...recorded));
    expect(await mains(keeper, silent(A), silent(W))).toEqual(read(...stand));
  });

  describe('with the main of another store on file', () => {
    const other = { ...seen(C, 5), storeId: 'T' };

    it('a write that fails holds a restart back while one of the two mains is not on file', async () => {
      const file = fakeTieFile(textOf(other));
      const keeper = keeperOver(file.file);
      file.failWrite = 'EACCES: permission denied';
      await mains(keeper, at(A, 2), at(W, 3));
      expect(keeper.unwritten()).toBe('could not be written (EACCES: permission denied)');
    });

    it.each([['takes writes', null], ['refuses them', 'EACCES: permission denied']])(
      'a pass that finds both mains as the file has them, in another order, writes nothing and says nothing, with a /data that %s', async (_what, failWrite) => {
        const text = textOf(seen(W, 3), other);
        const file = fakeTieFile(text);
        const keeper = keeperOver(file.file);
        file.failWrite = failWrite;
        expect(await mains(keeper, at(A, 2), at(W, 3))).toEqual(read(other, seen(W, 3)));
        expect(await mains(keeper, at(A, 2), silent(W))).toEqual(read(other, seen(W, 3)));
        expect([file.text(), file.writes]).toEqual([text, 0]);
        expect(keeper.unwritten()).toBeNull();
        expect(errors()).toEqual([]);
      });

    const line = '[Database] The newest main the bot has seen could not be recorded in /data/.main-seen.json (EACCES: permission denied); this process keeps it in memory and tries again at every check, but a restart before that forgets it';
    const nameless = { ...seen(W, 2), storeId: null };
    it.each<[string, object[], ProbeAnswer[], object[], boolean]>([
      ['a newer main of one of the two stores', [seen(A, 2), other], [at(A, 2), at(W, 3)], [other, seen(W, 3)], true],
      ['a new address of one of the two mains', [seen(W, 3), other], [at(W, 3), up(A2, { generation: 3, machine: 'N', started: `start-${W}` })], [other, { ...seen(W, 3), addresses: [W, A2] }], true],
      ['a main of a new store', [other], [at(A, 2), at(W, 3)], [other, seen(W, 3)], true],
      ['a main without a store id that joins one of the same address', [nameless, seen(W, 3)], [at(A, 2), at(W, 3)], [seen(W, 3)], false],
    ])('%s is written, and a write of it that fails is said', async (_what, before, answers, after, forgets) => {
      const text = textOf(...before);
      const file = fakeTieFile(text);
      const keeper = keeperOver(file.file);
      file.failWrite = 'EACCES: permission denied';
      const why = 'could not be written (EACCES: permission denied)';
      expect(await mains(keeper, ...answers)).toEqual({ ...read(...after), unwritten: { why, onFile: before } });
      expect(errors()).toEqual([line]);
      expect(keeper.unwritten()).toBe(forgets ? why : null);
      expect(file.text()).toBe(text);
      file.failWrite = null;
      expect(await mains(keeper, ...answers)).toEqual(read(...after));
      expect(JSON.parse(file.text()!)).toEqual({ mains: after });
      expect([file.writes, keeper.unwritten()]).toEqual([1, null]);
    });

    it('a main that answers as a copy is released', async () => {
      const keeper = keeperOver(fakeTieFile(textOf(seen(W, 3), other)).file);
      expect(await mains(keeper, at(A, 2), up(W, { inRecovery: true, generation: 2 }))).toEqual(read(other, seen(A, 2)));
    });
  });

  it('a write that fails is logged once, and again when it fails after one that went through', async () => {
    const file = fakeTieFile();
    const keeper = keeperOver(file.file);
    const line = '[Database] The newest main the bot has seen could not be recorded in /data/.main-seen.json (EACCES: permission denied); this process keeps it in memory and tries again at every check, but a restart before that forgets it';
    file.failWrite = 'EACCES: permission denied';
    await mains(keeper, at(A, 2), at(W, 3));
    await mains(keeper, at(A, 2), silent(W));
    expect(errors()).toEqual([line]);
    file.failWrite = null;
    await mains(keeper, at(A, 2), silent(W));
    file.failWrite = 'EACCES: permission denied';
    await mains(keeper, at(A, 4), silent(W));
    expect(errors()).toEqual([line, line]);
  });

  it('a main that another process records during a pass which found its database as a copy stays', async () => {
    const file = fakeTieFile(textOf(seen(A, 2)));
    const keeper = keeperOver(file.file);
    const answers = [at(A, 2), up(W, { inRecovery: true, generation: 2 })];
    const { seen: after } = await keeper.pass(async () => { file.set(textOf(seen(W, 3))); return answers; });
    expect(after).toEqual(read(seen(W, 3)));
  });

  it.each(['[]', '{}', '{"mains": [{"storeId": "S", "generation": 0, "machine": null, "since": null, "addresses": []}]}', '{"mains": [{"storeId": "S", "generation": 2, "machine": "N", "since": null}]}',
    '{"mains": [null]}', '{"mains": [{"storeId": 5, "generation": 2, "machine": "N", "since": null, "addresses": []}]}', '{"mains": [{"storeId": "S", "generation": 2, "machine": "N", "since": null, "addresses": [5]}]}',
    '{"mains": [{"storeId": "S", "generation": 2, "machine": "N", "since": null, "addresses": []}, {}]}'])(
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

  it('a side keeps its machine when its server answers without one', () => {
    expect(tieAfter([TIE], [up(A, { machine: null }), up(W)])).toEqual([TIE]);
  });

  it('an address listed twice that reaches two new servers in one pass gives each of them a side', () => {
    const first = { started: 'one', machine: 'K' };
    const answers = [up(A, first), up(A2, first), up(A, { started: 'two', machine: 'M' })];
    expect(tieAfter([record([side(W), side(C)])], answers)).toEqual([record([side(W), side(C), { addresses: [A2], machine: 'K' }, { addresses: [A], machine: 'M' }])]);
  });

  it('one server that answers at both sides keeps them apart, so an earlier pass settles neither', () => {
    const both = [up(A, { started: 'one' }), up(W, { started: 'one' }), up(C)];
    expect(tieAfter([TIE], both)).toEqual([{ ...TIE, sides: [side(A), side(W), side(C)] }]);
  });
});
