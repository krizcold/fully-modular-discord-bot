import { spawnSync } from 'child_process';
import { createRequire, syncBuiltinESMExports } from 'module';
import fs from 'fs';
import path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// NB126: the order in which a rollback replaces files, for the web panel's route and for rollback.js alike. The
// backup's files are copied over the present ones first, then what the backup does not hold is removed, so a rollback
// that fails part way leaves every file as the old one or the new one and a second run completes it. NB136: the same on a
// folder that ignores case, and what the console says until the container restarts.

import { createUpdateRouter } from '../../src/webui/routes/update';
import { dataPath } from '../../src/utils/dataRoot';
import { resetDataBackendCache } from '../../src/utils/envLoader';
import { setBackendKind } from '../helpers/backendKind';
import { quiet } from '../helpers/nb10Rig';

const require = createRequire(import.meta.url);
const { useAppRoot } = require('../helpers/appRoot.cjs') as { useAppRoot: (root: string, options?: { ignoreCase?: boolean }) => () => void };
const rollbackJs = require('../../rollback.js') as { performRollback: (s: { path: string }) => boolean; main: (args: string[]) => number };

const appRoot = dataPath('app');
const custom = path.join(appRoot, 'custom');
const modules = dataPath('appstore-modules');
const backup = dataPath('backups', 'backup-1');
let restoreFs: () => void;

type Tree = { [name: string]: string | Tree };

function plant(dir: string, tree: Tree): void {
  fs.mkdirSync(dir, { recursive: true });
  for (const [name, value] of Object.entries(tree)) {
    if (typeof value === 'string') fs.writeFileSync(path.join(dir, name), value);
    else plant(path.join(dir, name), value);
  }
}

function read(dir: string): Tree {
  const tree: Tree = {};
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    tree[entry.name] = entry.isDirectory() ? read(full) : fs.readFileSync(full, 'utf8');
  }
  return tree;
}

const buildLeft = () => ({
  build: fs.existsSync(path.join(appRoot, 'build')), dist: fs.existsSync(path.join(appRoot, 'dist', 'index.js')), marker: fs.existsSync(dataPath('applied-version.json')),
});
const KEPT = { build: true, dist: true, marker: true };
const GONE = { build: false, dist: false, marker: false };

const OLD: Tree = { 'a.txt': 'old a', 'b.txt': 'old b', 'only-old.txt': 'old', sub: { 'c.txt': 'old c', 'only-old.txt': 'old' }, 'old-folder': { 'd.txt': 'old d' } };
const NEW: Tree = { 'a.txt': 'new a', 'b.txt': 'new b', sub: { 'c.txt': 'new c' }, 'new-folder': { 'e.txt': 'new e' } };

/** The nth copy writes a part of its target and fails, as on a full disk. */
function copyFails(owner: any, name: string, nth: number): void {
  const real = owner[name].bind(owner);
  let calls = 0;
  const fail = (args: any[]) => {
    fs.writeFileSync(String(args[1]), 'par');
    return new Error('the disk is full');
  };
  vi.spyOn(owner, name).mockImplementation(((...args: any[]) => {
    calls += 1;
    if (calls !== nth) return real(...args);
    if (owner === fs.promises) return Promise.reject(fail(args));
    throw fail(args);
  }) as any);
}

/** The removal of any of these paths fails; every other goes through. */
function rmFails(owner: any, ...targets: string[]): void {
  const name = owner === fs ? 'rmSync' : 'rm';
  const real = owner[name].bind(owner);
  const same = (p: string) => p.replace(/\\/g, '/');
  vi.spyOn(owner, name).mockImplementation(((target: string, options: any) => {
    if (!targets.some(t => same(t) === same(target))) return real(target, options);
    const error = new Error('it is busy');
    if (owner === fs) throw error;
    return Promise.reject(error);
  }) as any);
}

const BUILD_LEFT = "The backup's files are restored, but the build from before could not be removed (it is busy). The bot's container must be restarted, which builds the bot from the restored files.";

const RESTART = "[Rollback] Restart the bot's container now, which builds the bot from the restored files: use Restart in the Bot Manager, or docker restart <container> on the server. Until then no smdb command works.";
const CONSOLE = "smdb: a rollback removed the bot's build, so no smdb command works until the bot's container restarts, which builds the bot from the restored files. Restart it in the Bot Manager, or with docker restart <container> on the server.\n";
const consoleFile = path.join(appRoot, 'dist', 'cli', 'smdb.js');
const smdb = () => {
  const { status, stdout, stderr } = spawnSync(process.execPath, [consoleFile, 'status'], { encoding: 'utf8' });
  return { status, stdout, stderr };
};

/** The folder also lists this name, as only a folder that honours case can beside its twin. */
function alsoLists(dir: string, twin: string, name: string): void {
  const same = (p: unknown) => path.resolve(String(p)) === path.resolve(dir);
  const withTwin = (list: any[]) => {
    const entry = list.find(e => e.name === twin);
    return [...list, Object.assign(Object.create(Object.getPrototypeOf(entry)), entry, { name })];
  };
  const sync = fs.readdirSync.bind(fs) as any;
  const real = fs.promises.readdir.bind(fs.promises) as any;
  vi.spyOn(fs, 'readdirSync').mockImplementation(((p: any, o: any) => (same(p) ? withTwin(sync(p, o)) : sync(p, o))) as any);
  vi.spyOn(fs.promises, 'readdir').mockImplementation((async (p: any, o: any) => (same(p) ? withTwin(await real(p, o)) : real(p, o))) as any);
  syncBuiltinESMExports();
}

async function route():Promise<{ ok: boolean; text: string }> {
  const bot = { runRollback: async (fn: (buildGoing: () => void) => Promise<void>) => ({ ran: true, value: await fn(() => undefined) }), getStatus: () => ({}) };
  let body: any;
  const res = { status: () => res, json: (value: unknown) => { body = value; } };
  const layer = (createUpdateRouter(bot as never).stack as any[]).find(l => l.route?.path === '/rollback/:timestamp');
  await layer.route.stack[0].handle({ params: { timestamp: '1' } }, res);
  return { ok: body.success, text: body.success ? body.message : body.error };
}

async function script(): Promise<{ ok: boolean; text: string }> {
  try {
    return { ok: rollbackJs.performRollback({ path: backup }), text: '' };
  } catch (error) {
    return { ok: false, text: (error as Error).message };
  }
}

beforeEach(() => {
  quiet();
  setBackendKind('file');
  for (const dir of [appRoot, modules, dataPath('backups')]) fs.rmSync(dir, { recursive: true, force: true });
  plant(custom, OLD);
  plant(modules, { m: { 'index.js': 'old m' }, 'old-module': { 'index.js': 'old' } });
  plant(path.join(appRoot, 'build'), { 'index.js': 'built' });
  plant(path.join(appRoot, 'dist'), { 'index.js': 'built' });
  fs.writeFileSync(dataPath('applied-version.json'), '{}');
  plant(backup, { 'metadata.json': '{"timestamp":1}', custom: NEW, 'appstore-modules': { m: { 'index.js': 'new m' } } });
  restoreFs = useAppRoot(appRoot);
});

afterEach(() => {
  vi.restoreAllMocks();
  restoreFs();
  delete process.env.DATA_BACKEND;
  resetDataBackendCache();
});

const unfinished = (folder: string) => `The rollback did not finish: not every file of ${folder} could be replaced (the disk is full). ${folder} can now hold files of both versions. The backup is unchanged; run the rollback again to complete it.`;

describe.each([
  ['the route', route, () => fs.promises as any, 'cp', '/data/appstore-modules', '/data/applied-version.json'],
  ['rollback.js', script, () => fs as any, 'copyFileSync', modules, dataPath('applied-version.json')],
] as const)('%s', (_who, run, owner, copy, modulesName, markerName) => {
  it('leaves the live folders with exactly what the backup holds, and removes the build', async () => {
    expect((await run()).ok).toBe(true);
    expect(read(custom)).toEqual(NEW);
    expect(read(modules)).toEqual({ m: { 'index.js': 'new m' } });
    expect(buildLeft()).toEqual(GONE);
  });

  it('takes the sha of the files out of the list of installed modules before it replaces them, and keeps the rest of it', async () => {
    const list = dataPath('global', 'appstore', 'installed.json');
    const m = { name: 'm', version: '1.0.0', installedFrom: 'r', installedAt: '2026-12-25T00:00:00.000Z', commitHash: 'b' };
    plant(path.dirname(list), { 'installed.json': JSON.stringify({ modules: { m: { ...m, filesSha: 'f' } } }) });
    copyFails(owner(), copy, Object.keys(NEW).length + 1);
    expect((await run()).text).toBe(unfinished(modulesName));
    expect(JSON.parse(fs.readFileSync(list, 'utf8'))).toEqual({ modules: { m } });
    vi.restoreAllMocks();
    quiet();
    expect((await run()).ok).toBe(true);
    expect(fs.readdirSync(path.dirname(list))).toEqual(['installed.json']);
    fs.writeFileSync(list, 'not a list');
    expect((await run()).ok).toBe(true);
    expect(fs.readFileSync(list, 'utf8')).toBe('not a list');
    fs.rmSync(list);
  });

  it('a copy that fails at the second file: every file is there as the old or the new one, the build stays, and a second run ends whole', async () => {
    const before = read(backup);
    copyFails(owner(), copy, 2);
    expect(await run()).toEqual({ ok: false, text: unfinished('/app/custom') });
    vi.restoreAllMocks();
    quiet();
    const now = read(custom) as any;
    // Every file of before is still there, and nothing half written stands beside them.
    expect(Object.keys(now).filter(name => name !== 'new-folder').sort()).toEqual(Object.keys(OLD).sort());
    expect(Object.keys(now.sub).sort()).toEqual(['c.txt', 'only-old.txt']);
    const texts = [now['a.txt'], now['b.txt'], now.sub['c.txt'], now['new-folder']?.['e.txt'] ?? 'old e'].map((text: string) => text.slice(0, 4));
    expect(texts.filter(text => text === 'new ')).toHaveLength(1);
    expect(texts.filter(text => text === 'old ')).toHaveLength(3);
    expect(read(modules)).toEqual({ m: { 'index.js': 'old m' }, 'old-module': { 'index.js': 'old' } });
    expect(buildLeft()).toEqual(KEPT);
    expect(read(backup)).toEqual(before);

    expect((await run()).ok).toBe(true);
    expect(read(custom)).toEqual(NEW);
    expect(read(modules)).toEqual({ m: { 'index.js': 'new m' } });
    expect(buildLeft()).toEqual(GONE);
  });

  it('a copy that fails in the App Store modules names that folder and keeps the build', async () => {
    fs.rmSync(path.join(backup, 'custom'), { recursive: true });
    copyFails(owner(), copy, 1);
    expect(await run()).toEqual({ ok: false, text: unfinished(modulesName) });
    expect(read(modules)).toEqual({ m: { 'index.js': 'old m' }, 'old-module': { 'index.js': 'old' } });
    expect(buildLeft()).toEqual(KEPT);
  });

  it('a folder where the backup has a file and a file where it has a folder become what the backup has; what a cut rollback left goes', async () => {
    fs.rmSync(custom, { recursive: true });
    plant(custom, { x: { 'in-x.txt': 'old' }, y: 'old y', '.x.rollback-new': 'par', '.y.rollback-old': { 'z.txt': 'old' } });
    fs.rmSync(path.join(backup, 'custom'), { recursive: true });
    plant(path.join(backup, 'custom'), { x: 'new x', y: { 'in-y.txt': 'new' } });
    expect((await run()).ok).toBe(true);
    expect(read(custom)).toEqual({ x: 'new x', y: { 'in-y.txt': 'new' } });
  });

  it('a copy that fails after a folder gave way to a file: the files of that folder are still there, and a second run ends whole', async () => {
    fs.rmSync(custom, { recursive: true });
    plant(custom, { x: { 'in-x.txt': 'old' }, y: { 'in-y.txt': 'old' } });
    fs.rmSync(path.join(backup, 'custom'), { recursive: true });
    plant(path.join(backup, 'custom'), { x: 'new x', y: 'new y' });
    copyFails(owner(), copy, 2);
    expect(await run()).toEqual({ ok: false, text: unfinished('/app/custom') });
    vi.restoreAllMocks();
    quiet();
    const now = read(custom) as any;
    expect(['x', 'y'].filter(name => typeof now[name] === 'string')).toHaveLength(1);
    for (const name of ['x', 'y']) expect(typeof now[name] === 'string' ? now[`.${name}.rollback-old`] : now[name]).toEqual({ [`in-${name}.txt`]: 'old' });
    expect((await run()).ok).toBe(true);
    expect(read(custom)).toEqual({ x: 'new x', y: 'new y' });
  });

  it('a backup taken after an unfinished rollback: what that one left beside an entry is not copied and goes; the only copy of an entry stays under its name', async () => {
    fs.rmSync(custom, { recursive: true });
    plant(custom, { x: 'live x', sub: { 'c.txt': 'live c', '.d.rollback-old': { 'in-d.txt': 'live' } } });
    fs.rmSync(path.join(backup, 'custom'), { recursive: true });
    plant(path.join(backup, 'custom'), { x: { 'in-x.txt': 'new' }, '.x.rollback-old': { 'in-x.txt': 'left' }, sub: { 'c.txt': 'new c', '.c.txt.rollback-new': 'par', '.d.rollback-old': { 'in-d.txt': 'left' } } });
    const copied = vi.spyOn(owner(), copy);
    expect((await run()).ok).toBe(true);
    expect((copied.mock.calls as string[][]).map(call => call[0]).filter(source => /[\\/]\.(x|c\.txt)\.rollback-/.test(source))).toEqual([]);
    expect(read(custom)).toEqual({ x: { 'in-x.txt': 'new' }, sub: { 'c.txt': 'new c', '.d.rollback-old': { 'in-d.txt': 'left' } } });
  });

  it('a folder that cannot give way to the file of the backup is put back', async () => {
    fs.rmSync(custom, { recursive: true });
    plant(custom, { x: { 'in-x.txt': 'old' } });
    fs.rmSync(path.join(backup, 'custom'), { recursive: true });
    plant(path.join(backup, 'custom'), { x: 'new x' });
    const o = owner();
    const name = o === fs ? 'renameSync' : 'rename';
    const real = o[name].bind(o);
    vi.spyOn(o, name).mockImplementation(((from: string, to: string) => {
      if (!from.endsWith('.rollback-new')) return real(from, to);
      const error = new Error('the disk is full');
      if (o === fs) throw error;
      return Promise.reject(error);
    }) as any);
    expect(await run()).toEqual({ ok: false, text: unfinished('/app/custom') });
    expect(read(custom)).toEqual({ x: { 'in-x.txt': 'old' } });
  });

  it('every name beside the place of an entry begins with a dot and ends as start.sh leaves it out', async () => {
    fs.rmSync(custom, { recursive: true });
    plant(custom, { x: { 'in-x.txt': 'old' } });
    fs.rmSync(path.join(backup, 'custom'), { recursive: true });
    plant(path.join(backup, 'custom'), { x: 'new x', sub: { 'c.txt': 'new c' } });
    const o = owner();
    const renames = vi.spyOn(o, o === fs ? 'renameSync' : 'rename');
    expect((await run()).ok).toBe(true);
    const beside = (renames.mock.calls as string[][]).flat().map(p => path.basename(p)).filter(name => name.includes('rollback'));
    expect(beside.filter(name => !/^\..+\.rollback-(new|old)$/.test(name))).toEqual([]);
    expect(beside).toEqual(expect.arrayContaining(['.x.rollback-new', '.x.rollback-old', '.sub.rollback-new']));
  });

  it('a file the backup does not hold that cannot be removed: the text says that the files of the backup are in place', async () => {
    rmFails(owner(), path.join(custom, 'only-old.txt'), '/app/custom/only-old.txt');
    expect(await run()).toEqual({
      ok: false,
      text: 'The rollback did not finish: /app/custom has every file of the backup, but not every file the backup does not hold could be removed from it (it is busy). The backup is unchanged; run the rollback again to complete it.',
    });
    expect(read(custom)).toMatchObject(NEW);
    expect(buildLeft()).toEqual(KEPT);
  });

  it('a build that cannot be removed whole: the marker is gone, so the next start of the container builds again', async () => {
    rmFails(owner(), '/app/dist');
    expect(await run()).toEqual({ ok: false, text: BUILD_LEFT });
    expect(read(custom)).toEqual(NEW);
    expect(buildLeft()).toEqual({ build: false, dist: true, marker: false });
  });

  it('until the container restarts, every smdb command says so and exits 1', async () => {
    expect((await run()).ok).toBe(true);
    expect(smdb()).toEqual({ status: 1, stdout: '', stderr: CONSOLE });
  });

  it('the console says so too when the compiled bot was removed only in part, and is left alone when it was not touched', async () => {
    rmFails(owner(), '/app/dist');
    expect((await run()).ok).toBe(false);
    expect(smdb()).toEqual({ status: 1, stdout: '', stderr: CONSOLE });
    fs.rmSync(consoleFile);
    vi.restoreAllMocks();
    quiet();
    rmFails(owner(), '/app/build');
    expect((await run()).ok).toBe(false);
    expect(fs.existsSync(consoleFile)).toBe(false);
  });

  describe('on a folder that ignores case and keeps the name of a file another is renamed over', () => {
    const twins = (a: string, b: string) => `The backup holds both ${a} and ${b}, and /app/custom ignores upper and lower case, so it can hold only one of them. No file was changed. Rename or remove one of the two in the backup, then run the rollback again.`;

    beforeEach(() => {
      restoreFs();
      restoreFs = useAppRoot(appRoot, { ignoreCase: true });
      fs.rmSync(custom, { recursive: true });
      fs.rmSync(path.join(backup, 'custom'), { recursive: true });
      plant(custom, { 'File.ts': 'old', Sub: { 'C.txt': 'old c', 'only-old.txt': 'old' }, X: { 'in-x.txt': 'old' }, 'only-old.txt': 'old' });
    });

    it('files and folders whose names differ only in case are all there afterwards, under the names of the backup', async () => {
      const held: Tree = { 'file.ts': 'new', sub: { 'c.txt': 'new c' }, x: 'new x' };
      plant(path.join(backup, 'custom'), held);
      expect((await run()).ok).toBe(true);
      expect(read(custom)).toEqual(held);
    });

    it('where a name cannot be changed in its case alone, the entry keeps its name and is not removed', async () => {
      plant(path.join(backup, 'custom'), { 'file.ts': 'new', sub: { 'c.txt': 'new c' } });
      const o = owner();
      const name = o === fs ? 'renameSync' : 'rename';
      const real = o[name].bind(o);
      vi.spyOn(o, name).mockImplementation(((from: string, to: string) => {
        if (from !== to && from.toLowerCase() === to.toLowerCase()) return o === fs ? undefined : Promise.resolve();
        return real(from, to);
      }) as any);
      expect((await run()).ok).toBe(true);
      expect(read(custom)).toEqual({ 'File.ts': 'new', Sub: { 'C.txt': 'new c' } });
    });

    it.each([
      ['at its top', [] as string[], 'custom/File.ts', 'custom/file.ts'],
      ['in a folder', ['sub'], 'custom/sub/File.ts', 'custom/sub/file.ts'],
    ])('a backup that holds two names differing only in case, %s: refused, nothing changed', async (_where, below, a, b) => {
      const dir = path.join(backup, 'custom', ...below);
      plant(dir, { 'File.ts': 'new' });
      alsoLists(dir, 'File.ts', 'file.ts');
      const before = read(custom);
      expect(await run()).toEqual({ ok: false, text: twins(a, b) });
      expect(read(custom)).toEqual(before);
      expect(buildLeft()).toEqual(KEPT);
    });

    it.each(['File.ts', 'FILE.ts'])('a folder found to ignore case only while its files are replaced (live %s): stops at the second name and removes nothing', async spelling => {
      fs.rmSync(path.join(custom, 'File.ts'));
      plant(custom, { [spelling]: 'old' });
      plant(path.join(backup, 'custom'), { 'File.ts': 'new' });
      alsoLists(path.join(backup, 'custom'), 'File.ts', 'file.ts');
      const real = fs.lstatSync.bind(fs) as any;
      vi.spyOn(fs, 'lstatSync').mockImplementation(((p: any, o: any) => {
        if (path.basename(String(p)) === '.CASE.ROLLBACK-NEW') throw Object.assign(new Error('none'), { code: 'ENOENT' });
        return real(p, o);
      }) as any);
      syncBuiltinESMExports();
      const answer = await run();
      expect(answer.ok).toBe(false);
      expect(answer.text).toContain('ignores upper and lower case, and the backup holds both File.ts and file.ts');
      expect(read(custom)).toMatchObject({ 'File.ts': 'new', 'only-old.txt': 'old' });
      expect(buildLeft()).toEqual(KEPT);
    });
  });

  // A folder that honours case is needed for both files to exist.
  it.skipIf(process.platform === 'win32' || process.platform === 'darwin')('on a folder that honours case, two names differing only in case are both restored and a third goes', async () => {
    plant(custom, { 'FILE.ts': 'old' });
    plant(path.join(backup, 'custom'), { 'File.ts': 'new F', 'file.ts': 'new f' });
    expect((await run()).ok).toBe(true);
    expect(read(custom)).toEqual({ ...NEW, 'File.ts': 'new F', 'file.ts': 'new f' });
  });

  it('a marker that cannot be removed: the build is not touched and the text says that it still starts', async () => {
    rmFails(owner(), dataPath('applied-version.json'));
    expect(await run()).toEqual({
      ok: false,
      text: `The backup's files are restored, but ${markerName} could not be removed (it is busy), so a restarted container still starts the build from before. Run the rollback again to complete it.`,
    });
    expect(read(custom)).toEqual(NEW);
    expect(buildLeft()).toEqual(KEPT);
  });
});

it('rollback.js on the command line: a build that cannot be removed exits 1 and is not called refused', () => {
  rmFails(fs, '/app/dist');
  expect(rollbackJs.main(['rollback', 'backup-1'])).toBe(1);
  expect(vi.mocked(console.error).mock.calls.map(c => String(c[0]))).toEqual([`[Rollback] ${BUILD_LEFT}`]);
});

it('rollback.js on the command line: the last line after a good rollback says that the container has to restart, and how', () => {
  expect(rollbackJs.main(['rollback', 'backup-1'])).toBe(0);
  expect(vi.mocked(console.log).mock.calls.at(-1)).toEqual([RESTART]);
  expect(console.warn).not.toHaveBeenCalled();
  expect(console.error).not.toHaveBeenCalled();
});

it('rollback.js on the command line: an unfinished rollback exits 1 and is not called refused', () => {
  copyFails(fs, 'copyFileSync', 2);
  expect(rollbackJs.main(['rollback', 'backup-1'])).toBe(1);
  const errors = vi.mocked(console.error).mock.calls.map(c => String(c[0]));
  expect(errors).toEqual([`[Rollback] ${unfinished('/app/custom')}`]);
  expect(console.log).not.toHaveBeenCalledWith(RESTART);
});
