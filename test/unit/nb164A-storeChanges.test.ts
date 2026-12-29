import path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// NB164A: what an App Store change on a bot that keeps its data in files says and leaves behind when one step of it
// fails, in a container (three module folders) and in development, where the three are one folder.

type Failed = { failed: true; kind: 'sync' | 'open'; dir: string; errno: string; error: null };

const h = vi.hoisted(() => ({
  /** Fails the changes of the disk it answers an error for. */
  fail: null as null | ((fn: string, target: string) => Error | null),
  /** The folders whose sync the disk does not confirm. */
  unsynced: null as null | ((dir: string) => boolean),
  /** The disk confirms no save: each one is written and its folder sync answers EIO. */
  unconfirmed: false,
  development: false,
  head: 'a'.repeat(40),
  git: [] as string[],
  onFetch: null as null | (() => void),
  /** Told of each folder whose sync the disk confirmed. */
  synced: null as null | ((dir: string) => void),
}));

vi.mock('../../src/bot/internalSetup/utils/folderChain', async orig => {
  const real = await orig<any>();
  const { existsSync } = await vi.importActual<any>('fs');
  const one = (dir: string): { failed: false } | Failed => {
    if (!existsSync(dir)) return { failed: true, kind: 'open', dir, errno: 'ENOENT', error: null };
    if (h.unsynced?.(dir)) return { failed: true, kind: 'sync', dir, errno: 'EIO', error: null };
    h.synced?.(dir);
    return { failed: false };
  };
  return {
    ...real,
    syncFolder: async (dir: string) => one(dir),
    syncFolderSync: one,
    syncFolderChainSync: (dir: string) => {
      if (h.unconfirmed) return { failed: true, kind: 'sync', dir, errno: 'EIO', error: null };
      for (let at = dir; at !== path.dirname(at); at = path.dirname(at)) h.synced?.(at);
      return { failed: false };
    },
  };
});

vi.mock('fs', async orig => {
  const real = await orig<any>();
  const gate = (fn: string, target: unknown): void => {
    const file = String(target);
    if (file.includes('.store.lock')) return;
    const error = h.fail?.(fn, file);
    if (error) throw error;
  };
  const wrapped = {
    ...real,
    renameSync: (from: any, to: any) => { gate('renameSync', from); return real.renameSync(from, to); },
    rmSync: (target: any, o: any) => { if (real.existsSync(target)) gate('rmSync', target); return real.rmSync(target, o); },
    copyFileSync: (from: any, to: any) => { gate('copyFileSync', to); return real.copyFileSync(from, to); },
    writeFileSync: (target: any, ...rest: any[]) => { if (typeof target !== 'number') gate('writeFileSync', target); return real.writeFileSync(target, ...rest); },
    mkdirSync: (target: any, o: any) => { if (!real.existsSync(target)) gate('mkdirSync', target); return real.mkdirSync(target, o); },
    promises: { ...real.promises },
  };
  return { ...wrapped, default: wrapped };
});

vi.mock('child_process', async orig => {
  const real = await orig<any>();
  const execSync = (cmd: string) => {
    h.git.push(cmd);
    if (cmd.startsWith('git rev-parse HEAD')) return Buffer.from(h.head);
    if (cmd.startsWith('git fetch')) h.onFetch?.();
    if (cmd.startsWith('git remote set-url') || cmd.startsWith('git fetch')) return Buffer.from('');
    throw new Error(`unexpected command in test: ${cmd.split(' ').slice(0, 2).join(' ')}`);
  };
  const { asExecFile, asSpawn } = await import('../helpers/gitMock');
  const execFileSync = asExecFile(execSync);
  const spawn = asSpawn(execSync, real.spawn);
  return { ...real, execFileSync, spawn, default: { ...real, execFileSync, spawn } };
});

vi.mock('../../src/utils/autoSnapshot', () => ({ takeAutoSnapshot: () => {} }));

vi.mock('../../src/bot/internalSetup/utils/pathHelpers', async orig => {
  const real = await orig<any>();
  const root = process.env.DATA_DIR as string;
  const dist = path.join(root, 'nb164-dist', 'bot', 'modules');
  return {
    ...real,
    getModulesDir: () => dist,
    getSourceModulesDir: () => (h.development ? dist : path.join(root, 'appstore-modules')),
    getBuildModulesDir: () => (h.development ? dist : path.join(root, 'nb164-build', 'bot', 'modules')),
    getModulesDevDir: () => path.join(root, 'modulesDev'),
  };
});

import fs from 'fs';
import { dataPath } from '../../src/utils/dataRoot';
import { AppStoreManager } from '../../src/bot/internalSetup/utils/appStoreManager';
import { endedChangeNotes } from '../../src/bot/internalSetup/utils/moduleChangeNote';

const REPO = 'official-modules';
const STORE = dataPath('global', 'appstore');
const INSTALLED = path.join(STORE, 'installed.json');
const REPOS = path.join(STORE, 'repos.json');
const CACHE = path.join(STORE, 'cache');
const CLONE = path.join(CACHE, REPO);
const SOURCE = dataPath('appstore-modules');
const BUILD = dataPath('nb164-build', 'bot', 'modules');
const DIST_ROOT = dataPath('nb164-dist');
const DIST = path.join(DIST_ROOT, 'bot', 'modules');
const NEW = path.join(SOURCE, '.alpha.module-new');
const OLD = path.join(SOURCE, '.alpha.module-old');
const UNSAVED = 'the installed modules list could not be saved';
const ENDED = [expect.stringMatching(/^\.module-change-ended-.*-alpha$/)];

const errno = (code: string): Error => Object.assign(new Error(`${code}: made up`), { code });
const failing = (code: string, fn: string, part: string) => (f: string, target: string) => (f === fn && target.includes(part) ? errno(code) : null);
/** The next save of the list fails, however often it tries: each save writes a temporary file of its own. */
const failingNextSave = () => {
  let first: string | null = null;
  return (fn: string, target: string) => (fn === 'renameSync' && target.includes('installed.json') && (first ??= target) === target ? errno('EIO') : null);
};
const errorOf = (run: Promise<unknown>): Promise<string | null> => run.then(() => null, error => error.message);

function write(file: string, text: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
}
const filesOf = (name: string, version: string): Record<string, string> => ({
  'commands/ping.ts': `export default '${version}';`, 'index.ts': `export const v = '${version}';`, 'module.json': JSON.stringify({ name, version }),
});
function put(dir: string, files: Record<string, string>): void {
  for (const [rel, text] of Object.entries(files)) write(path.join(dir, rel), text);
}
function treeOf(dir: string): Record<string, string> | null {
  if (!fs.existsSync(dir)) return null;
  const out: Record<string, string> = {};
  for (const e of fs.readdirSync(dir, { recursive: true, withFileTypes: true })) {
    const full = path.join(e.parentPath, e.name);
    if (e.isFile()) out[path.relative(dir, full).split(path.sep).join('/')] = fs.readFileSync(full, 'utf8');
  }
  return out;
}
function publish(version: string, repo = REPO): void {
  const clone = path.join(CACHE, repo);
  fs.rmSync(path.join(clone, 'Modules'), { recursive: true, force: true });
  put(path.join(clone, 'Modules', 'alpha'), filesOf('alpha', version));
  fs.mkdirSync(path.join(clone, '.git'), { recursive: true });
}
const listed = (): string | null => (fs.existsSync(INSTALLED) ? JSON.parse(fs.readFileSync(INSTALLED, 'utf8')).modules.alpha?.version ?? null : null);
const list = (modules: object) => write(INSTALLED, JSON.stringify({ modules }));
const NAMED_3 = { alpha: { name: 'alpha', version: '3.0.0', installedFrom: REPO, installedAt: '2026-12-25T00:00:00.000Z' } };
const notes = (): string[] => fs.readdirSync(DIST_ROOT).filter(name => name.startsWith('.module-change-'));
const beside = (): string[] => fs.readdirSync(SOURCE).filter(name => name.startsWith('.'));
const copies = (): string[] => fs.readdirSync(CACHE).filter(name => name.startsWith('.copy-'));
function compileAlpha(version: string): void {
  write(path.join(DIST, 'alpha', 'index.js'), version);
  for (const file of endedChangeNotes(DIST_ROOT)) fs.rmSync(file);
}

let lines: string[] = [];
beforeEach(() => {
  Object.assign(h, { fail: null, unsynced: null, unconfirmed: false, development: false, git: [], onFetch: null, synced: null });
  lines = [];
  for (const name of ['log', 'warn', 'error'] as const) vi.spyOn(console, name).mockImplementation((...args: unknown[]) => { lines.push(args.map(String).join(' ')); });
  for (const dir of [STORE, SOURCE, dataPath('nb164-build'), DIST_ROOT]) fs.rmSync(dir, { recursive: true, force: true });
  write(path.join(DIST_ROOT, 'index.js'), 'the bot');
  fs.mkdirSync(DIST, { recursive: true });
  fs.mkdirSync(SOURCE, { recursive: true });
  publish('1.0.0');
});
afterEach(() => {
  h.fail = null;
  vi.restoreAllMocks();
});

const install = (m: AppStoreManager, name = 'alpha') => m.installModule(name, REPO);
async function installed(): Promise<AppStoreManager> {
  const m = new AppStoreManager();
  await install(m);
  compileAlpha('1.0.0');
  return m;
}
/** Version 2.0.0 in place and compiled, and 1.0.0 kept to go back to. */
async function updated(): Promise<AppStoreManager> {
  const m = await installed();
  publish('2.0.0');
  expect(await m.updateModule('alpha')).toEqual({ success: true, newVersion: '2.0.0' });
  if (!h.development) compileAlpha('2.0.0');
  return m;
}

describe('the copy of a module in the cache', () => {
  it('that goes in place leaves one line in the log and no file open', async () => {
    const m = new AppStoreManager();
    let opened = 0;
    const open = new Set<object>();
    const openFile = fs.promises.open;
    vi.spyOn(fs.promises, 'open').mockImplementation(async (...args) => {
      const handle = await openFile(...args);
      opened += 1;
      open.add(handle);
      (handle as unknown as NodeJS.EventEmitter).once('close', () => open.delete(handle));
      return handle;
    });
    lines = [];
    expect(await install(m)).toBe(true);
    expect(lines).toEqual(['[AppStoreManager] Installed module: alpha v1.0.0']);
    expect(opened).toBeGreaterThan(0);
    expect(open.size).toBe(0);
  });

  it('that cannot be moved ends the install; one that cannot be deleted either is named in the log and deleted by the next install', async () => {
    const m = new AppStoreManager();
    h.fail = (fn, target) => failing('EIO', 'renameSync', '.copy-')(fn, target) ?? failing('EBUSY', 'rmSync', '.copy-')(fn, target);
    expect(await errorOf(install(m))).toBe('EIO: made up');
    expect(lines).toContain('[AppStoreManager] Could not delete an unused copy of a module; the next install or update tries again: Error: EBUSY: made up');
    expect(copies()).toHaveLength(1);
    h.fail = null;
    expect(await install(m)).toBe(true);
    expect(copies()).toEqual([]);
  });

  it('that an earlier process left and that cannot be deleted is named in the log, and the install goes on', async () => {
    const left = path.join(CACHE, `.copy-${process.pid}-0`);
    fs.mkdirSync(left);
    vi.spyOn(fs.promises, 'rm').mockRejectedValueOnce(errno('EBUSY'));
    expect(await install(new AppStoreManager())).toBe(true);
    expect(lines).toContain(`[AppStoreManager] Could not delete the unused copy at ${left}; the next install or update tries again: Error: EBUSY: made up`);
  });

  it('that an earlier process left and that the other process deletes first is no error', async () => {
    const left = ['0', '00'].map(n => path.join(CACHE, `.copy-${process.pid}-${n}`));
    for (const dir of left) fs.mkdirSync(dir);
    const rm = fs.promises.rm;
    vi.spyOn(fs.promises, 'rm').mockImplementation(async (dir, options) => {
      for (const other of left) if (other !== dir) await rm(other, { recursive: true, force: true });
      await rm(dir, options);
    });
    expect(await install(new AppStoreManager())).toBe(true);
    expect(copies()).toEqual([]);
    expect(lines.filter(line => line.includes('unused copy'))).toEqual([]);
  });

  it.each([
    ['a file that is gone once, as while the other process updates the clone, is made again', 'ENOENT', 1, null],
    ['a file that is gone twice ends the install', 'ENOENT', 2, 'ENOENT: made up'],
    ['another error is not made again', 'EIO', 1, 'EIO: made up'],
  ])('that meets %s', async (_what, code, times, answer) => {
    const m = new AppStoreManager();
    const copyFile = vi.spyOn(fs.promises, 'copyFile');
    for (let i = 0; i < times; i += 1) copyFile.mockRejectedValueOnce(errno(code));
    expect(await errorOf(install(m))).toBe(answer);
    expect(listed()).toBe(answer === null ? '1.0.0' : null);
  });

  it('whose module moved to another folder of the repository meanwhile is made from there', async () => {
    const m = new AppStoreManager();
    vi.spyOn(fs.promises, 'copyFile').mockImplementationOnce(async () => {
      fs.renameSync(path.join(CLONE, 'Modules', 'alpha'), path.join(CLONE, 'Modules', 'moved'));
      throw errno('ENOENT');
    });
    expect(await install(m)).toBe(true);
    expect(treeOf(path.join(SOURCE, 'alpha'))).toEqual(filesOf('alpha', '1.0.0'));
  });

  it('that cannot be compared with the clone is not put in place, by an install or an update', async () => {
    const UNREAD = 'The files of alpha could not be read while they were being copied (EMFILE: made up), so nothing was changed. Try again.';
    const m = new AppStoreManager();
    const read = fs.readFileSync;
    const unreadable = () => vi.spyOn(fs, 'readFileSync').mockImplementation(((file: any, ...rest: any[]) => {
      if (String(file).startsWith(CACHE) && String(file).endsWith('index.ts')) throw errno('EMFILE');
      return (read as any)(file, ...rest);
    }) as typeof fs.readFileSync);
    unreadable();
    expect(await errorOf(install(m))).toBe(UNREAD);
    expect(fs.readdirSync(SOURCE)).toEqual([]);
    vi.mocked(fs.readFileSync).mockRestore();
    await install(m);
    publish('2.0.0');
    unreadable();
    expect(await m.updateModule('alpha')).toEqual({ success: false, error: UNREAD });
    vi.mocked(fs.readFileSync).mockRestore();
    expect(treeOf(path.join(SOURCE, 'alpha'))).toEqual(filesOf('alpha', '1.0.0'));
  });

  it('that is on another disk than the modules is copied over', async () => {
    h.fail = failing('EXDEV', 'renameSync', '.copy-');
    expect(await install(new AppStoreManager())).toBe(true);
    expect(treeOf(path.join(SOURCE, 'alpha'))).toEqual(filesOf('alpha', '1.0.0'));
    expect(beside()).toEqual([]);
  });

  it.each([
    ['its own folders', '.copy-', /^\[AppStoreManager\] can't confirm that the new files of alpha are on disk \(the disk did not confirm the sync of .*\.copy-\d+-\d+[\\/]commands \(EIO\)\); a power cut now can leave them incomplete$/],
    ['the folder of the modules', 'appstore-modules', /^\[AppStoreManager\] can't confirm that the new files of alpha are on disk \(the disk did not confirm the sync of .*appstore-modules \(EIO\)\); a power cut now can leave them incomplete$/],
  ])('is installed with a warning when the disk does not confirm %s', async (_what, part, warning) => {
    const m = new AppStoreManager();
    h.unsynced = dir => dir.includes(part);
    expect(await install(m)).toBe(true);
    expect(lines.filter(line => line.includes("can't confirm"))).toEqual([expect.stringMatching(warning)]);
  });
});

describe('an install that fails', () => {
  it('and whose module cannot leave the list again says that the next start puts it in place', async () => {
    const m = new AppStoreManager();
    let saves = 0;
    h.fail = (fn, target) => failing('EIO', 'renameSync', '.alpha.module-new')(fn, target) ?? (fn === 'renameSync' && target.includes('installed.json') && ++saves > 1 ? errno('EIO') : null);
    expect(await errorOf(install(m))).toBe("Module alpha is in the list of installed modules, but its files could not be put in place (EIO: made up). The container's next start tries again.");
    expect(listed()).toBe('1.0.0');
  });

  it('at its build folder names the cause', async () => {
    h.fail = failing('EACCES', 'mkdirSync', path.join(BUILD, 'alpha'));
    expect(await errorOf(install(new AppStoreManager()))).toBe('EACCES: made up');
  });

  it('because the repository has no such module installs none of its other modules', async () => {
    expect(await errorOf(install(new AppStoreManager(), 'gamma'))).toBe('Module gamma not found in repository Official Module Store');
    expect(fs.readdirSync(SOURCE)).toEqual([]);
    expect(listed()).toBeNull();
  });

  it.each([
    ['whose compiled files are left: their deletion is noted for the next compile', true, ENDED],
    ['with no compiled files either: no note', false, []],
  ])('at the save that takes a listed module with no files off the list, %s', async (_what, compiled, left) => {
    const m = await installed();
    fs.rmSync(path.join(SOURCE, 'alpha'), { recursive: true });
    if (!compiled) fs.rmSync(path.join(DIST, 'alpha'), { recursive: true });
    h.fail = failingNextSave();
    expect(await errorOf(install(m))).toBe(`Module alpha was not installed: ${UNSAVED}.`);
    expect(listed()).toBe('1.0.0');
    expect(fs.readdirSync(SOURCE)).toEqual([]);
    expect(notes()).toEqual(left);
  });
});

describe('a cut change that the next start finishes', () => {
  it('names the module whose build folder cannot be filled', async () => {
    await installed();
    fs.renameSync(path.join(SOURCE, 'alpha'), NEW);
    h.fail = failing('EIO', 'copyFileSync', 'nb164-build');
    new AppStoreManager();
    expect(lines).toContain(`[AppStoreManager] The files of alpha could not be copied to ${BUILD}: Error: EIO: made up`);
  });

  it('of a module that is not listed leaves nothing in the build folder and logs no error about it', () => {
    list({});
    put(NEW, filesOf('alpha', '1.0.0'));
    put(path.join(BUILD, 'alpha'), filesOf('alpha', '1.0.0'));
    new AppStoreManager();
    expect(fs.existsSync(path.join(BUILD, 'alpha'))).toBe(false);
    expect(lines.filter(line => line.includes('could not be copied'))).toEqual([]);
  });
});

describe('an uninstall', () => {
  it('of a module whose source folder is gone, when the list cannot be saved, says only that', async () => {
    const m = await installed();
    fs.rmSync(path.join(SOURCE, 'alpha'), { recursive: true });
    h.fail = failing('EIO', 'renameSync', 'installed.json');
    expect(await errorOf(m.uninstallModule('alpha'))).toBe(`Module alpha was not uninstalled: ${UNSAVED}.`);
    expect(notes()).toEqual([]);
  });

  it('that can neither save the list nor put the folder back says both', async () => {
    const m = await installed();
    h.fail = (fn, target) => failing('EIO', 'renameSync', 'installed.json')(fn, target) ?? failing('EACCES', 'renameSync', '.alpha.module-old')(fn, target);
    expect(await errorOf(m.uninstallModule('alpha'))).toBe(`Module alpha was not uninstalled: ${UNSAVED}. Its files could not be put back either (EACCES: made up); the container's next start tries again.`);
  });

  it('that cannot move the folder says why and leaves no note', async () => {
    const m = await installed();
    h.fail = failing('EIO', 'renameSync', path.join(SOURCE, 'alpha'));
    expect(await errorOf(m.uninstallModule('alpha'))).toBe('Module alpha was not uninstalled: EIO: made up');
    expect(listed()).toBe('1.0.0');
    expect(notes()).toEqual([]);
  });

  it('of a listed module with no files at all leaves no note', async () => {
    const m = await installed();
    for (const dir of [SOURCE, BUILD, DIST]) fs.rmSync(path.join(dir, 'alpha'), { recursive: true });
    expect(await m.uninstallModule('alpha')).toBe(true);
    expect(notes()).toEqual([]);
  });

  it('deletes a previous folder that an earlier change left, and the version kept from before an update', async () => {
    const m = await updated();
    expect(fs.readdirSync(path.join(CACHE, 'backups'))).toHaveLength(2);
    list(NAMED_3);
    put(OLD, filesOf('alpha', '0.9.0'));
    expect(await m.uninstallModule('alpha')).toBe(true);
    expect(fs.readdirSync(SOURCE)).toEqual([]);
    expect(fs.readdirSync(path.join(CACHE, 'backups'))).toEqual([]);
  });

  it('has the moved folder on disk before the list loses the module, so a power cut leaves no folder that the list does not name', async () => {
    const m = await installed();
    // A power cut brings a folder back with the names it had at its last confirmed sync.
    let onDisk = fs.readdirSync(SOURCE);
    let atTheSave = onDisk;
    expect(atTheSave).toEqual(['alpha']);
    h.synced = dir => { if (dir === SOURCE) onDisk = fs.readdirSync(SOURCE); };
    h.fail = (fn, target) => {
      if (fn === 'renameSync' && target.includes('installed.json')) atTheSave = onDisk;
      return null;
    };
    expect(await m.uninstallModule('alpha')).toBe(true);
    expect(listed()).toBeNull();
    expect(atTheSave).not.toContain('alpha');
  });

  it('whose deletions the disk does not confirm keeps a note for the next compile', async () => {
    const m = await installed();
    h.unsynced = dir => dir === DIST;
    expect(await m.uninstallModule('alpha')).toBe(true);
    expect(notes()).toEqual(ENDED);
  });

  it('on a bot with no build folder leaves no note', async () => {
    const m = await installed();
    fs.rmSync(dataPath('nb164-build'), { recursive: true });
    expect(await m.uninstallModule('alpha')).toBe(true);
    expect(notes()).toEqual([]);
  });
});

describe('an update', () => {
  it('goes through with a previous folder that an earlier change left', async () => {
    await installed();
    list(NAMED_3);
    put(OLD, filesOf('alpha', '0.9.0'));
    publish('2.0.0');
    expect(await new AppStoreManager().updateModule('alpha')).toEqual({ success: true, newVersion: '2.0.0' });
    expect(treeOf(path.join(SOURCE, 'alpha'))).toEqual(filesOf('alpha', '2.0.0'));
    expect(beside()).toEqual([]);
  });

  it('that cannot delete the previous folder names it in the log', async () => {
    const m = await installed();
    publish('2.0.0');
    h.fail = failing('EBUSY', 'rmSync', '.alpha.module-part');
    expect(await m.updateModule('alpha')).toEqual({ success: true, newVersion: '2.0.0' });
    expect(lines).toContain(`[AppStoreManager] Updated alpha but could not delete its previous version at ${OLD}; the next App Store change or start tries again: Error: EBUSY: made up`);
  });

  it('that cannot note the previous version says that it is not put back', async () => {
    const m = await installed();
    publish('2.0.0');
    h.fail = failing('EIO', 'writeFileSync', 'alpha.previous.json');
    expect(await m.updateModule('alpha')).toEqual({ success: true, newVersion: '2.0.0' });
    const [backup] = fs.readdirSync(path.join(CACHE, 'backups'));
    expect(lines).toContain(`[AppStoreManager] Updated alpha, but its previous version at ${path.join(CACHE, 'backups', backup)} could not be noted, so it is not put back if the new one does not load: Error: EIO: made up`);
  });

  it('that cannot put the new folder in place puts the previous one back', async () => {
    const m = await installed();
    publish('2.0.0');
    h.fail = failing('EIO', 'renameSync', '.alpha.module-new');
    expect(await m.updateModule('alpha')).toEqual({ success: false, error: 'Install failed: EIO: made up' });
    expect(treeOf(path.join(SOURCE, 'alpha'))).toEqual(filesOf('alpha', '1.0.0'));
    expect(beside()).toEqual([]);
  });

  it('of a module that was installed again from another repository during a fetch that failed takes that repository', async () => {
    const other = { id: 'other', name: 'Other', url: 'https://github.com/example/modules', branch: 'main', githubToken: null, enabled: true, lastRefreshed: null };
    write(REPOS, JSON.stringify({ repositories: [{ ...other, id: REPO }, other] }));
    const m = await installed();
    publish('2.0.0');
    publish('2.0.0', 'other');
    h.onFetch = () => {
      h.onFetch = null;
      const { alpha } = JSON.parse(fs.readFileSync(INSTALLED, 'utf8')).modules;
      list({ alpha: { ...alpha, installedFrom: 'other' } });
      throw errno('EIO');
    };
    expect(await m.updateModule('alpha')).toEqual({ success: true, newVersion: '2.0.0' });
    expect(JSON.parse(fs.readFileSync(INSTALLED, 'utf8')).modules.alpha.installedFrom).toBe('other');
  });
});

describe('an update that did not load, taken back', () => {
  const back = (m: AppStoreManager) => m.putBackPreviousVersion('alpha', true);

  it('leaves the previous version whole and one note for the next compile; only an update by hand tries the new files again', async () => {
    const m = await updated();
    expect(await back(m)).toEqual({});
    expect(treeOf(path.join(SOURCE, 'alpha'))).toEqual(filesOf('alpha', '1.0.0'));
    expect(notes()).toEqual(ENDED);
    expect(beside()).toEqual([]);
    expect((await m.updateAllModules(true)).updated).toEqual([]);
    expect((await m.updateAllModules()).updated).toEqual([{ moduleName: 'alpha', oldVersion: '1.0.0', newVersion: '2.0.0' }]);
  });

  it('after a change that was cut off is finished first', async () => {
    const m = await updated();
    fs.renameSync(path.join(SOURCE, 'alpha'), NEW);
    expect(await back(m)).toEqual({});
    expect(treeOf(path.join(SOURCE, 'alpha'))).toEqual(filesOf('alpha', '1.0.0'));
  });

  it('is refused while the list cannot be read', async () => {
    const m = await updated();
    write(INSTALLED, '{');
    expect(await errorOf(back(m))).toBe('The installed modules list (installed.json) could not be read, so nothing was changed.');
  });

  it('does nothing for a module that the list no longer names', async () => {
    const m = await updated();
    list({});
    expect(await back(m)).toBeNull();
  });

  it('goes through when a folder left of an earlier change could not be deleted before it began', async () => {
    const m = await updated();
    put(OLD, filesOf('alpha', '0.9.0'));
    // It cannot be deleted until the previous version waits beside the module.
    let waits = false;
    h.fail = (_fn, target) => {
      waits ||= fs.existsSync(NEW);
      return target.includes(OLD) && !waits ? errno('EBUSY') : null;
    };
    expect(await back(m)).toEqual({});
    expect(treeOf(path.join(SOURCE, 'alpha'))).toEqual(filesOf('alpha', '1.0.0'));
    expect(beside()).toEqual([]);
  });

  it('whose list cannot be saved says so and leaves the new version in place', async () => {
    const m = await updated();
    h.fail = failing('EIO', 'renameSync', 'installed.json');
    expect(await back(m)).toEqual({ failed: UNSAVED });
    expect(treeOf(path.join(SOURCE, 'alpha'))).toEqual(filesOf('alpha', '2.0.0'));
  });

  it('whose list the disk does not confirm keeps the folder of the new version', async () => {
    const m = await updated();
    h.unconfirmed = true;
    expect(await back(m)).toEqual({});
    expect(treeOf(OLD)).toEqual(filesOf('alpha', '2.0.0'));
  });

  it('that cannot delete the folder of the new version names it in the log', async () => {
    const m = await updated();
    h.fail = failing('EBUSY', 'rmSync', '.alpha.module-part');
    expect(await back(m)).toEqual({});
    expect(lines).toContain(`[AppStoreManager] The previous version of alpha is in place, but the files of the new one at ${OLD} could not be deleted; the next App Store change or start tries again: Error: EBUSY: made up`);
  });
});

describe('in development, where the bot runs the folder that the App Store changes', () => {
  const live = () => treeOf(path.join(DIST, 'alpha'));
  beforeEach(() => { h.development = true; });

  it('an install, an update and an update taken back each leave the module whole and no note', async () => {
    const m = new AppStoreManager();
    expect(await install(m)).toBe(true);
    expect(live()).toEqual(filesOf('alpha', '1.0.0'));
    publish('2.0.0');
    expect(await m.updateModule('alpha')).toEqual({ success: true, newVersion: '2.0.0' });
    expect(live()).toEqual(filesOf('alpha', '2.0.0'));
    expect(await m.putBackPreviousVersion('alpha', true)).toEqual({});
    expect(live()).toEqual(filesOf('alpha', '1.0.0'));
    expect(notes()).toEqual([]);
  });

  it('an update whose list cannot be saved leaves the previous version whole', async () => {
    const m = new AppStoreManager();
    await install(m);
    publish('2.0.0');
    h.fail = failingNextSave();
    expect(await m.updateModule('alpha')).toEqual({ success: false, error: `Install failed: ${UNSAVED}` });
    expect(live()).toEqual(filesOf('alpha', '1.0.0'));
  });

  it('an update taken back whose list cannot be saved leaves the new version whole', async () => {
    const m = new AppStoreManager();
    await install(m);
    publish('2.0.0');
    await m.updateModule('alpha');
    h.fail = failing('EIO', 'renameSync', 'installed.json');
    expect(await m.putBackPreviousVersion('alpha', true)).toEqual({ failed: UNSAVED });
    expect(live()).toEqual(filesOf('alpha', '2.0.0'));
  });

  it('a cut change is finished with the module whole', async () => {
    await install(new AppStoreManager());
    fs.renameSync(path.join(DIST, 'alpha'), path.join(DIST, '.alpha.module-new'));
    new AppStoreManager();
    expect(live()).toEqual(filesOf('alpha', '1.0.0'));
  });
});

describe('a refresh', () => {
  const repo = (id: string, url = 'https://github.com/example/modules') => ({ id, name: `Store ${id}`, url, branch: 'main', githubToken: null, enabled: true, lastRefreshed: null });
  const repos = (...repositories: object[]) => write(REPOS, JSON.stringify({ repositories }));

  it('of a repository that is not in the list deletes no folder of the cache', async () => {
    repos(repo(REPO));
    publish('1.0.0', 'unknown');
    expect(await errorOf(new AppStoreManager().refreshRepository('unknown'))).toBe('Repository unknown not found');
    expect(fs.existsSync(path.join(CACHE, 'unknown'))).toBe(true);
  });

  it('keeps the clone when the list of repositories cannot be read, before the fetch or after it', async () => {
    repos(repo(REPO));
    const m = new AppStoreManager();
    h.onFetch = () => write(REPOS, '{');
    for (const fetches of [1, 1]) {
      expect(await errorOf(m.refreshRepository(REPO))).toBe(`The repository list (repos.json) could not be read: it is not valid JSON (line 1, column 2). Nothing is known about repository ${REPO} or its modules.`);
      expect(h.git.filter(cmd => cmd.startsWith('git fetch'))).toHaveLength(fetches);
      expect(fs.existsSync(CLONE)).toBe(true);
    }
  });

  it('gives git no address that the App Store does not allow', async () => {
    repos(repo(REPO, 'file:///etc'));
    expect(await errorOf(new AppStoreManager().refreshRepository(REPO))).toBe('Invalid repository configuration: Repository URL must use HTTPS protocol');
    expect(h.git).toEqual([]);
  });

  describe('and the removal of a repository', () => {
    it('with no clone logs no error', () => {
      repos(repo('fresh'));
      const m = new AppStoreManager();
      lines = [];
      expect(m.removeRepository('fresh')).toBe(true);
      expect(lines).toEqual([]);
    });

    it('whose clone cannot be deleted says so in the log', () => {
      repos(repo(REPO));
      const m = new AppStoreManager();
      h.fail = failing('EBUSY', 'rmSync', CLONE);
      expect(m.removeRepository(REPO)).toBe(true);
      expect(lines).toContain(`[AppStoreManager] Removed repository ${REPO} but could not delete its cached clone: Error: EBUSY: made up`);
    });

    it('whose id is no folder name says that no clone was deleted', () => {
      repos(repo('../kept'));
      const m = new AppStoreManager();
      expect(m.removeRepository('../kept')).toBe(true);
      expect(lines).toContain('[AppStoreManager] Removed repository "../kept"; its id is not a folder name, so no cached clone was deleted.');
    });
  });
});
