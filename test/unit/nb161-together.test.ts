import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// NB161: several module changes applied together. One compile judges them all, each is then loaded in turn, and every
// guarantee of a single apply holds. The compile of this file reads the source folders: a module whose folder holds
// error.txt has an error, and so has one whose needs.txt names a version of another module that is not in place.

vi.mock('fs', async orig => (await import('../helpers/forwardingFs')).forwardingFs(await orig<any>()));
// The real reload of R1 compiles: its tsc answers at once and writes nothing.
vi.mock('child_process', async orig => {
  const real = await orig<any>();
  const exec = (_command: string, _options: unknown, done: (error: Error | null, stdout: string, stderr: string) => void) => done(null, '', '');
  return { ...real, exec, default: { ...real, exec } };
});
vi.mock('../../src/bot/internalSetup/utils/moduleReloader', async orig => {
  const real = await orig<any>();
  const { reloaderMock } = await import('../helpers/nb6FakeLoader');
  return { ...real, ...reloaderMock };
});

import fs from 'fs';
import path from 'path';
import type { Client } from 'discord.js';
import { applyRig, fakeLoader, noFile, reloaderFakes } from '../helpers/nb6ApplyRig';
import { notWritten, notWrittenError } from '../helpers/nb6FakeLoader';
import { storeMutex } from '../../src/bot/internalSetup/utils/appStoreManager';
import { clearLoadFailures } from '../../src/bot/internalSetup/utils/loadFailures';
import { applyLaterOf, applyModuleChange, applyModuleChanges, LIST_SQL, modulePassStep, publisherAnswer, recoverModuleApplies, type ApplyResult, type ModuleChange } from '../../src/bot/internalSetup/utils/moduleApply';
import { _resetModuleCrashes, endStart, markLate, startModule, startStateOf, type ModuleStart } from '../../src/bot/internalSetup/utils/moduleCrashes';
import { isReloading, reloadModule, reloadModules, type CompileDiagnostic } from '../../src/bot/internalSetup/utils/moduleReloader';
import { setStoppedServingHook } from '../../src/bot/internalSetup/utils/servingGate';

const rig = applyRig();
const fakes = { ...reloaderFakes };
type Files = Record<string, string>;
const filesOf = (name: string, version: string, extra: Files = {}): Files => ({ 'module.json': JSON.stringify({ name, version }), 'index.js': `exports.v = '${version}';\n`, ...extra });
const ERROR = { 'error.txt': "Cannot find name 'x'." };
const errorOf = (name: string) => `build/bot/modules/${name}/index.ts:1 Cannot find name 'x'.`;

/** Runs in a compile before it answers; `n` counts from 1 since the last versions(). */
let duringCompile: null | ((n: number) => void | Promise<void>);
let shas: Record<string, { one: string; two: string }>;

const versionInPlace = (name: string): string | null => {
  const file = path.join(rig.state.source, name, 'module.json');
  return fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')).version : null;
};

function errorsNow(): CompileDiagnostic[] {
  return fs.readdirSync(rig.state.source).filter(name => !name.startsWith('.')).flatMap(name => {
    const read = (file: string) => {
      const at = path.join(rig.state.source, name, file);
      return fs.existsSync(at) ? fs.readFileSync(at, 'utf8') : null;
    };
    const [other, version] = read('needs.txt')?.split(' ') ?? [];
    const text = read('error.txt') ?? (other && versionInPlace(other) !== version ? `needs ${other} ${version}` : null);
    return text === null ? [] : [{ file: `build/bot/modules/${name}/index.ts`, line: 1, code: 2304, text }];
  });
}

beforeEach(async () => {
  await rig.setup();
  clearLoadFailures();
  duringCompile = null;
  shas = {};
  reloaderFakes.recompileTypeScript = async () => {
    fakeLoader.compileCalls += 1;
    await duringCompile?.(fakeLoader.compileCalls);
    const scripted = fakeLoader.compiles.shift();
    if (scripted) return scripted;
    const diagnostics = errorsNow();
    return { success: diagnostics.length === 0, duration: 0, diagnostics, ...(diagnostics.length > 0 ? { error: 'type errors' } : {}) };
  };
});
afterEach(async () => {
  Object.assign(reloaderFakes, fakes);
  setStoppedServingHook(null);
  await rig.teardown();
});

let staged = 0;
/** 1.0.0 of each module runs and 2.0.0 is stored; answers the changes of a press, each with its staged folder. */
async function versions(modules: Record<string, Files>): Promise<ModuleChange[]> {
  for (const name of Object.keys(modules)) shas[name] = { one: await rig.inPlace(name, filesOf(name, '1.0.0')), two: '' };
  const changes: ModuleChange[] = [];
  for (const [name, extra] of Object.entries(modules)) {
    const files = filesOf(name, '2.0.0', extra);
    shas[name].two = await rig.publish(name, files, '2.0.0');
    staged += 1;
    const source = rig.writeTree(path.join(rig.state.source, `.incoming-${name}-${Date.now() + staged}`), files);
    changes.push({ module: name, to: shas[name].two, source, displaced: 'backups', reason: 'update', tag: '1:ALPHA', version: '2.0.0', updatedBy: 'ALPHA/p' });
  }
  fakeLoader.compileCalls = 0;
  fakeLoader.loads = [];
  rig.state.lines.length = 0;
  return changes;
}

const press = async (changes: ModuleChange[]): Promise<ApplyResult[]> => (await applyModuleChanges(changes)).map(answer => {
  if (answer.status === 'rejected') throw answer.reason;
  return answer.value;
});
const outcomes = (results: ApplyResult[]) => results.map(r => r.outcome);
const loads = () => fakeLoader.loads.map(({ module, sha }) => `${module} ${sha === shas[module].two ? 2 : sha === shas[module].one ? 1 : sha}`);
const shared = () => rig.state.lines.filter(l => l.startsWith('[Shared]'));

async function nothingHeld(...modules: string[]): Promise<void> {
  expect(modules.filter(isReloading)).toEqual([]);
  const hold = await storeMutex.acquire(0);
  expect(hold).not.toBeNull();
  hold!.release();
}

/** The load of `name` opens a start whose initializers are late. */
function lateStartOf(name: string): { start: ModuleStart | null } {
  const at: { start: ModuleStart | null } = { start: null };
  const load = reloaderFakes.loadModuleUnmarked;
  reloaderFakes.loadModuleUnmarked = async (client, module) => {
    const out = await load(client, module);
    if (module !== name || at.start) return out;
    const start = startModule(module, shas[module].two, '2.0.0', path.join(rig.state.source, module));
    if (typeof start === 'string') throw new Error(start);
    start.turnAt = Date.now();
    markLate(start);
    at.start = start;
    return { ...out, start, late: true };
  };
  return at;
}

describe('J1: updates that all work', () => {
  it('one compile, a load of each in the order of the press, and each entry, row and answer as from a single apply', async () => {
    const changes = await versions({ c: {}, a: {}, b: {}, alone: {} });
    const single = changes.pop()!;
    const results = await press(changes);
    expect(fakeLoader.compileCalls).toBe(1);
    expect(loads()).toEqual(['c 2', 'a 2', 'b 2']);
    expect(shared()).toEqual(['[Shared] Compiling 3 module changes together: c 2.0.0, a 2.0.0, b 2.0.0']);

    const [alone] = await press([single]);
    const of = (name: string) => {
      const { sha, built, ...entry } = rig.entry(name)!;
      const [{ at, sha: rowSha, seq, ...row }, ...more] = rig.status(name) as any[];
      return { entry, built: built?.sha === sha, row: { ...row, running: row.running === sha }, more, right: sha === shas[name].two && rowSha === sha };
    };
    for (const [i, { module }] of changes.entries()) {
      expect(results[i]).toEqual(alone);
      expect(of(module)).toEqual(of('alone'));
      expect(of(module).right).toBe(true);
      expect(rig.live(module)).toEqual(filesOf(module, '2.0.0'));
      expect(rig.built(module)).toEqual(filesOf(module, '2.0.0'));
      expect(rig.backupsOf(module)).toEqual([]);
    }
    expect(alone.outcome).toBe('applied');
    await nothingHeld('a', 'b', 'c');
  });
});

describe('J2: one of them has an error', () => {
  it('it goes back with failedSha and the text of a single update after one further compile; the others are new', async () => {
    const changes = await versions({ a: {}, b: ERROR, c: {} });
    const results = await press(changes);
    expect(outcomes(results)).toEqual(['applied', 'failed', 'applied']);
    expect(fakeLoader.compileCalls).toBe(2);
    expect(loads()).toEqual(['b 1', 'a 2', 'c 2']);
    expect(rig.entry('b')).toMatchObject({ sha: shas.b.one, failedSha: shas.b.two, applying: null });
    expect(rig.status('b')).toEqual([expect.objectContaining({ sha: shas.b.two, state: 'failed', error: errorOf('b') })]);
    expect(publisherAnswer('update', 'b', '2.0.0', results[1]).text).toBe(
      `b 2.0.0 was updated, but it failed to load on this machine (${errorOf('b')}), so this machine keeps the previous version. The other machines try it when they apply it, and the list from smdb appstore installed names each machine where it fails.`,
    );
    for (const name of ['a', 'c']) expect(rig.entry(name)).toMatchObject({ sha: shas[name].two, failedSha: null });
  });
});

describe('J3: two of them have errors, one only through the other', () => {
  it('both go back unmarked, the rest goes on, and each is tried alone from the files it came with: the innocent one is updated', async () => {
    const changes = await versions({ a: { 'needs.txt': 'b 1.0.0' }, b: ERROR, c: {} });
    const read: string[] = [];
    rig.state.rows.fault = (sql: string) => {
      if (/FROM smdb_data\.shared_module_files/.test(sql) && sql.startsWith('SELECT')) read.push(sql);
      return undefined;
    };
    const between: unknown[] = [];
    duringCompile = n => {
      if (n !== 2) return;
      for (const name of ['a', 'b']) {
        const { sha, failedSha, retryAt, status, applying, failure } = rig.entry(name)!;
        between.push({ old: sha === shas[name].one && versionInPlace(name) === '1.0.0', failedSha, retryAt, status, applying, failure, rows: rig.status(name).map(r => r.state), marked: isReloading(name) });
      }
    };
    const results = await press(changes);
    expect(outcomes(results)).toEqual(['applied', 'failed', 'applied']);
    expect(fakeLoader.compileCalls).toBe(5);
    expect(loads()).toEqual(['c 2', 'a 2', 'b 1']);
    const unmarked = { old: true, failedSha: null, retryAt: null, status: null, applying: null, failure: undefined, rows: ['applied'], marked: false };
    expect(between).toEqual([unmarked, unmarked]);
    expect(read).toEqual([]);
    expect(rig.entry('a')).toMatchObject({ sha: shas.a.two, failedSha: null });
    expect(rig.entry('b')).toMatchObject({ sha: shas.b.one, failedSha: shas.b.two });
    expect(shared()[1]).toBe(`[Shared] a and b have errors in the common compile (a: build/bot/modules/a/index.ts:1 needs b 1.0.0; b: ${errorOf('b')}); each goes back to the version before and is tried again on its own after the others`);
    await nothingHeld('a', 'b', 'c');
  });

  it('a pass meanwhile does not delete the folder of one that waits for its own try, however old it is', async () => {
    const changes = await versions({ a: ERROR, b: ERROR });
    const old = path.join(rig.state.source, '.incoming-b-1700000000000');
    fs.renameSync(changes[1].source, old);
    changes[1].source = old;
    let kept: boolean | undefined;
    duringCompile = async n => {
      if (n !== 2) return;
      await modulePassStep({ tag0: '1:ALPHA', modules: [] });
      kept = fs.existsSync(old);
    };
    expect(outcomes(await press(changes))).toEqual(['failed', 'failed']);
    expect(kept).toBe(true);
  });

  it('the staged folder cannot take its files back: the version before is in place all the same, and the files come from the database', async () => {
    const changes = await versions({ a: { 'needs.txt': 'b 1.0.0' }, b: ERROR });
    const rename = fs.renameSync;
    let refused = 0;
    vi.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
      if (path.resolve(String(to)) === path.resolve(changes[0].source)) {
        refused += 1;
        throw Object.assign(new Error('EPERM: operation not permitted'), { code: 'EPERM' });
      }
      return rename(from, to);
    });
    expect(outcomes(await press(changes))).toEqual(['applied', 'failed']);
    expect(refused).toBe(1);
    expect(rig.live('a')).toEqual(filesOf('a', '2.0.0', { 'needs.txt': 'b 1.0.0' }));
  });

  it('a folder changed outside the bot: it is set aside once, and the log says that the version is tried again', async () => {
    const changes = await versions({ a: { 'needs.txt': 'b 1.0.0' }, b: ERROR });
    fs.writeFileSync(path.join(rig.state.source, 'a', 'mine.txt'), 'by hand');
    expect(outcomes(await press(changes))).toEqual(['applied', 'failed']);
    const moved = shared().filter(l => l.startsWith('[Shared] Moved '));
    expect(moved).toEqual([expect.stringMatching(/differed from the version this machine last took from the database \(changed outside the bot, or left by a crash\); the database's version is tried again on its own \(see the lines below\)$/)]);
  });

  it('the version before cannot be put back: that update ends with the error, and the others go on', async () => {
    const changes = await versions({ a: ERROR, b: ERROR, c: {} });
    const rename = fs.renameSync;
    vi.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
      if (/[\\/]a-\d{13}$/.test(String(from))) throw Object.assign(new Error('EPERM: operation not permitted'), { code: 'EPERM' });
      return rename(from, to);
    });
    const answers = await applyModuleChanges(changes);
    expect(answers.map(a => (a.status === 'fulfilled' ? a.value.outcome : a.reason.message))).toEqual(['deferred', 'failed', 'applied']);
    expect(answers[0]).toMatchObject({ value: { reason: 'starting', state: 'e', error: 'EPERM: operation not permitted' } });
    expect(rig.entry('a')?.applying).toMatchObject({ to: shas.a.two });
    await nothingHeld('a', 'b', 'c');
  });
});

describe('J4: a module that needed one that went back', () => {
  it('is judged by the compile after it, and its new version is never loaded', async () => {
    const changes = await versions({ a: ERROR, b: ERROR, c: { 'needs.txt': 'a 2.0.0' }, d: {} });
    const results = await press(changes);
    expect(outcomes(results)).toEqual(['failed', 'failed', 'failed', 'applied']);
    expect(loads().filter(l => l.endsWith(' 2'))).toEqual(['d 2']);
    expect(rig.entry('c')).toMatchObject({ sha: shas.c.one, failedSha: shas.c.two });
    expect(fakeLoader.compileCalls).toBeLessThanOrEqual(1 + 4 / 2 + 2 * 4);
  });
});

describe('J5: a load that fails in the middle', () => {
  it('its further compile judges the one after it: a file it could not write keeps that version from loading', async () => {
    const changes = await versions({ a: {}, b: { 'fail.txt': 'boom' }, c: {} });
    duringCompile = n => { if (n === 2) fakeLoader.compiles = [notWritten('c')]; };
    const results = await press(changes);
    expect(outcomes(results)).toEqual(['applied', 'failed', 'failed']);
    expect(results[2].error).toBe(notWrittenError('c'));
    expect(loads()).toEqual(['a 2', 'b 2', 'b 1', 'c 1']);
    expect(rig.entry('c')).toMatchObject({ sha: shas.c.one, failedSha: null, retryAt: expect.any(Number) });
  });
});

describe('J6: a compile that names no file', () => {
  it('each is tried alone, and one that compiles alone is updated with no retryAt', async () => {
    const changes = await versions({ a: {}, b: ERROR, c: {} });
    fakeLoader.compiles = [noFile()];
    expect(outcomes(await press(changes))).toEqual(['applied', 'failed', 'applied']);
    expect(fakeLoader.compileCalls).toBe(5);
    for (const name of ['a', 'b', 'c']) expect(rig.entry(name)?.retryAt).toBeNull();
    expect(shared()[1]).toBe('[Shared] a, b and c have errors in the common compile (Command failed: tsc (killed)); each goes back to the version before and is tried again on its own');
  });

  it('a compile that throws is one that names no file', async () => {
    const changes = await versions({ a: {}, b: {} });
    duringCompile = n => { if (n === 1) throw new Error('spawn EAGAIN'); };
    expect(outcomes(await press(changes))).toEqual(['applied', 'applied']);
    expect(fakeLoader.compileCalls).toBe(3);
  });
});

describe('J8: a throw in one module', () => {
  it('in a swap or in a load: only that update ends with it, and no mark and no hold is left', async () => {
    const changes = await versions({ a: {}, b: {}, c: {}, d: {} });
    const cp = fs.cpSync;
    vi.spyOn(fs, 'cpSync').mockImplementation(((from: string, to: string, opts: any) => {
      if (path.resolve(to) === path.join(rig.state.build, 'a') && versionInPlace('a') === '2.0.0') throw new Error('ENOSPC');
      return cp(from, to, opts);
    }) as typeof fs.cpSync);
    fakeLoader.duringLoad = module => { if (module === 'c') throw new Error('the load threw'); };
    const answers = await applyModuleChanges(changes);
    expect(answers.map(a => (a.status === 'fulfilled' ? a.value.outcome : a.reason.message))).toEqual(['ENOSPC', 'applied', 'the load threw', 'applied']);
    expect(fakeLoader.compileCalls).toBe(1);
    expect(rig.entry('a')).toMatchObject({ sha: shas.a.one, applying: null });
    await nothingHeld('a', 'b', 'c', 'd');
  });
});

describe('J9: another caller of the same change', () => {
  it('waits for the answer of the run: one load each, also for one that is tried alone', async () => {
    const changes = await versions({ a: {}, b: { 'needs.txt': 'c 1.0.0' }, c: ERROR });
    let asked: Promise<ApplyResult>[] = [];
    duringCompile = n => { if (n === 1) asked = changes.map(change => rig.apply(change.module, change.to)); };
    const results = await press(changes);
    expect(outcomes(results)).toEqual(['applied', 'applied', 'failed']);
    expect(await Promise.all(asked)).toEqual(results);
    expect(loads()).toEqual(['a 2', 'b 2', 'c 1']);
  });

  it('a change whose apply is open already joins that one, and the others run together', async () => {
    const changes = await versions({ a: {}, b: {}, c: {} });
    const first = rig.apply('b', shas.b.two);
    expect(outcomes(await press(changes))).toEqual(['applied', 'applied', 'applied']);
    expect((await first).outcome).toBe('applied');
    expect(loads()).toEqual(['b 2', 'a 2', 'c 2']);
    expect(fakeLoader.compileCalls).toBe(2);
  });
});

describe('J10: a start that is late in the first module', () => {
  it('ends well during the last load: the answer is applied', async () => {
    const changes = await versions({ a: {}, b: {}, c: {} });
    const late = lateStartOf('a');
    fakeLoader.duringLoad = async module => { if (module === 'c') await endStart(late.start!, 'ok'); };
    const results = await press(changes);
    expect(results[0]).toEqual({ outcome: 'applied', reason: null, error: null, loaded: true });
    expect(rig.entry('a')).toMatchObject({ sha: shas.a.two, applying: null });
  });

  it('still runs at the end: the answer says so', async () => {
    const changes = await versions({ a: {}, b: {} });
    lateStartOf('a');
    const [a] = await press(changes);
    expect(a.outcome).toBe('loaded');
    expect(publisherAnswer('update', 'a', '2.0.0', a).text).toContain('its start-up code is still running');
  });

  it.each([
    ['the previous version runs', {}, 'previous', 'keeps the previous version'],
    ['the previous version does not load either', { broken: true }, 'failed-too', 'the previous version did not load either (old boom)'],
  ])('fails during the last load: it goes back after the run, and the answer says so: %s', async (_what, { broken }: { broken?: boolean }, kept, text) => {
    const changes = await versions({ a: {}, b: {}, c: {} });
    const late = lateStartOf('a');
    let ended: Promise<void> | undefined;
    fakeLoader.duringLoad = async module => {
      if (module === 'c') ended = endStart(late.start!, { rejected: new Error('late boom') });
    };
    const load = reloaderFakes.loadModuleUnmarked;
    if (broken) reloaderFakes.loadModuleUnmarked = async (client, module) => (module === 'a' && late.start ? { success: false, moduleName: 'a', error: 'old boom' } : load(client, module));
    const [a, b, c] = await press(changes);
    await ended;
    expect([b.outcome, c.outcome]).toEqual(['applied', 'applied']);
    expect(a).toMatchObject({ outcome: 'failed', error: 'late boom', kept });
    expect(publisherAnswer('update', 'a', '2.0.0', a).text).toContain(text);
    expect(rig.entry('a')).toMatchObject({ sha: shas.a.one, failedSha: shas.a.two, applying: null });
    if (!broken) expect(loads()).toEqual(['a 2', 'b 2', 'c 2', 'a 1']);
  });

  it('fails and cannot be put back: the answer names the start of the bot that finishes it', async () => {
    const changes = await versions({ a: {}, b: {} });
    const late = lateStartOf('a');
    let ended: Promise<void> | undefined;
    fakeLoader.duringLoad = module => {
      if (module !== 'b') return;
      const rename = fs.renameSync;
      vi.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
        if (/[\\/]a-\d{13}$/.test(String(from))) throw new Error('EPERM');
        return rename(from, to);
      });
      ended = endStart(late.start!, { rejected: new Error('late boom') });
    };
    const [a] = await press(changes);
    await ended;
    expect(a).toMatchObject({ outcome: 'deferred', reason: 'starting', state: 'e' });
  });
});

describe('J11: what does not enter the common run', () => {
  it('one change logs no common compile, and a removal among updates goes on its own', async () => {
    const changes = await versions({ a: {}, b: {}, gone: {} });
    expect(outcomes(await press([changes[0]]))).toEqual(['applied']);
    expect(shared()).toEqual([]);
    await rig.unpublish('gone');
    const removal: ModuleChange = { ...changes[2], to: 'absent', source: 'rows', reason: 'uninstall' };
    expect(outcomes(await press([removal, changes[1]]))).toEqual(['applied', 'applied']);
    expect(shared()).toEqual([]);
    expect(rig.entry('gone')).toBeUndefined();
    expect(rig.entry('b')).toMatchObject({ sha: shas.b.two });
  });

  it('a change that its gate refuses gets its own answer, and the others run together', async () => {
    const changes = await versions({ a: {}, b: {}, c: {} });
    changes[1].tag = '2:BRAVO';
    const results = await press(changes);
    expect(results.map(r => [r.outcome, r.reason])).toEqual([['applied', null], ['deferred', 'main-changed'], ['applied', null]]);
    expect(fakeLoader.compileCalls).toBe(1);
  });

  it('the store mutex stays held for 10 minutes: every one is busy and nothing was touched', async () => {
    const changes = await versions({ a: {}, b: {} });
    const hold = await storeMutex.acquire();
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    let results: ApplyResult[] | null = null;
    const pressed = press(changes).then(r => { results = r; });
    try {
      await vi.advanceTimersByTimeAsync(599_000);
      expect(results).toBeNull();
      await vi.advanceTimersByTimeAsync(2_000);
    } finally {
      vi.useRealTimers();
      hold!.release();
      await pressed;
    }
    expect(outcomes(results!)).toEqual(['busy', 'busy']);
    expect(fakeLoader.compileCalls).toBe(0);
    expect(rig.live('a')).toEqual(filesOf('a', '1.0.0'));
  });
});

describe('another change of a module came between its store and the hold of the store mutex', () => {
  it('an uninstall between the common run and the try alone: it is not put back, and the answer says so', async () => {
    const changes = await versions({ a: ERROR, b: ERROR, c: {} });
    duringCompile = n => {
      if (n !== 2) return;
      // It waits for the run's hold, and stands in the line before the tries alone.
      void storeMutex.acquire().then(async hold => {
        await rig.unpublish('a');
        await applyModuleChange({ ...changes[0], to: 'absent', source: 'rows', reason: 'uninstall' }, hold!);
        hold!.release();
      });
    };
    const results = await press(changes);
    expect(results.map(r => [r.outcome, r.reason])).toEqual([['deferred', 'removed'], ['failed', null], ['applied', null]]);
    expect(publisherAnswer('update', 'a', '2.0.0', results[0]).text).toBe('a 2.0.0 was updated. It was uninstalled meanwhile, so this machine does not load it.');
    expect(rig.live('a')).toBeNull();
    expect(rig.entry('a')).toBeUndefined();
    expect(loads().filter(l => l.startsWith('a'))).toEqual([]);
  });

  it.each([1, 3])('the listing cannot be read, %i changes: nothing is touched, and the next pass applies them', async n => {
    const changes = (await versions({ a: {}, b: {}, c: {} })).slice(0, n);
    rig.state.rows.fault = (sql: string) => (sql === LIST_SQL ? new Error('connection reset') : undefined);
    const results = await press(changes);
    expect(results.map(r => [r.outcome, r.reason, r.error])).toEqual(changes.map(() => ['deferred', 'fetch', 'connection reset']));
    expect(fakeLoader.compileCalls).toBe(0);
    expect(rig.live('a')).toEqual(filesOf('a', '1.0.0'));
    expect(rig.entry('a')).toMatchObject({ sha: shas.a.one, applying: null });
  });
});

describe('the store lock cannot be taken when one is to go back', () => {
  it('that module is left to the next start, and the answers after it say so; the others go on', async () => {
    const changes = await versions({ a: ERROR, b: ERROR, c: {} });
    const open = fs.openSync;
    let armed = false;
    vi.spyOn(fs, 'openSync').mockImplementation(((file: any, ...rest: [any]) => {
      if (armed && String(file).endsWith('.store.lock')) {
        armed = false;
        throw Object.assign(new Error('EROFS: read-only file system'), { code: 'EROFS' });
      }
      return open(file, ...rest);
    }) as typeof fs.openSync);
    duringCompile = n => { if (n === 1) armed = true; };
    const answers = await applyModuleChanges(changes);
    expect(answers.map(a => (a.status === 'fulfilled' ? a.value.outcome : a.reason.message))).toEqual(['deferred', 'failed', 'applied']);
    const why = "its new files are in place and are not loaded, because the App Store's lock could not be taken; the next start puts the version before back";
    const [a] = answers;
    expect(a.status === 'fulfilled' && publisherAnswer('update', 'a', '2.0.0', a.value).text)
      .toBe(`a 2.0.0 was updated. Finishing the last change of a failed on this machine (${why}), so it applies the database's current version of a after the bot's next start.`);
    expect(rig.live('a')).toEqual(filesOf('a', '2.0.0', ERROR));
    expect(rig.entry('a')?.applying).toMatchObject({ to: shas.a.two });
    expect(startStateOf('a')).toBe('e');
    expect(applyLaterOf('a', shas.a.two)).toEqual({ kind: 'start' });
    expect(rig.state.lines.filter(l => l.startsWith('[Error] a:'))).toEqual([`[Error] a: finishing its start failed (${why}); the bot finishes it at its next start, and until then this machine applies no change of a`]);
    _resetModuleCrashes();
    recoverModuleApplies();
    expect(rig.live('a')).toEqual(filesOf('a', '1.0.0'));
  });
});

describe('a wait for the store mutex of up to 10 minutes', () => {
  async function applyBehind(changes: ModuleChange[], heldBy: Promise<{ release(): void } | null>): Promise<ApplyResult[]> {
    let results: ApplyResult[] | null = null;
    let hold: { release(): void } | null = null;
    void heldBy.then(h => { hold = h; });
    const pressed = press(changes).then(r => { results = r; });
    try {
      while (!hold) {
        await vi.advanceTimersByTimeAsync(1);
        await new Promise(resolve => setImmediate(resolve));
      }
      await vi.advanceTimersByTimeAsync(590_000);
      expect(results).toBeNull();
    } finally {
      vi.useRealTimers();
      (hold as { release(): void } | null)?.release();
      await pressed;
    }
    return results!;
  }

  it('a try alone', async () => {
    const changes = await versions({ a: { 'needs.txt': 'b 1.0.0' }, b: ERROR, c: {} });
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    let granted!: (hold: { release(): void } | null) => void;
    const heldBy = new Promise<{ release(): void } | null>(resolve => { granted = resolve; });
    duringCompile = n => { if (n === 2) void storeMutex.acquire().then(granted); };
    expect(outcomes(await applyBehind(changes, heldBy))).toEqual(['applied', 'failed', 'applied']);
  });

  it('the only one that a press stored', async () => {
    const [change] = await versions({ a: {} });
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    expect(outcomes(await applyBehind([change], storeMutex.acquire()))).toEqual(['applied']);
  });
});

describe('a version in the middle that needs an intent this session lacks', () => {
  it('waits for the restart, and its further compile judges the one after it', async () => {
    const changes = await versions({ a: {}, b: {}, c: {} });
    const load = reloaderFakes.loadModuleUnmarked;
    reloaderFakes.loadModuleUnmarked = async (client, module) => (module === 'b' ? { success: false, moduleName: 'b', error: 'Needs an intent.', refused: 'intent' } : load(client, module));
    duringCompile = n => { if (n === 2) fakeLoader.compiles = [notWritten('c')]; };
    const results = await press(changes);
    expect(results.map(r => [r.outcome, r.reason])).toEqual([['applied', null], ['deferred', 'waiting'], ['failed', null]]);
    expect(results[2].error).toBe(notWrittenError('c'));
    expect(loads()).toEqual(['a 2', 'c 1']);
  });
});

describe('J12: this process stops serving during the common compile', () => {
  it('every answer says so, every module keeps its intent, and the recovery puts all of them back', async () => {
    const changes = await versions({ a: {}, b: {}, c: {} });
    duringCompile = () => { setStoppedServingHook(() => true); };
    const results = await press(changes);
    expect(results.map(r => r.reason)).toEqual(['stopped-serving', 'stopped-serving', 'stopped-serving']);
    expect(fakeLoader.loads).toEqual([]);
    for (const name of ['a', 'b', 'c']) expect(rig.entry(name)?.applying).toMatchObject({ from: shas[name].one, to: shas[name].two });
    setStoppedServingHook(null);
    _resetModuleCrashes();
    recoverModuleApplies();
    for (const name of ['a', 'b', 'c']) {
      expect(rig.live(name)).toEqual(filesOf(name, '1.0.0'));
      expect(rig.entry(name)).toMatchObject({ sha: shas[name].one, applying: null, failedSha: null });
    }
  });
});

describe('R1: a reload asked for meanwhile', () => {
  it('of a module that waits: the text names the compile; of the one that is loaded: as today', async () => {
    const changes = await versions({ a: {}, b: {} });
    const client = {} as Client;
    const waits = (name: string) => `${name} was not reloaded: its new version is one of 2 that are compiled together and then loaded in turn. Try again in a few minutes.`;
    const said: Array<string | undefined> = [];
    duringCompile = async () => {
      said.push((await reloadModule(client, 'a')).error, ...(await reloadModules(client, ['b'])).failed.map(f => f.error));
    };
    fakeLoader.duringLoad = async module => {
      if (module === 'a') said.push((await reloadModule(client, 'a')).error, (await reloadModule(client, 'b')).error);
    };
    await press(changes);
    expect(said).toEqual([waits('a'), waits('b'), 'Module is already being reloaded', waits('b')]);
  });
});
