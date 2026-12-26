import path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// NB131 on a bot that keeps its data in files: an install, an update and an uninstall of the App Store, cut after each
// change they make to the disk. After a cut every later change fails too, as nothing runs once the power is gone, and a
// folder whose deletion is cut has lost one file. What start.sh's next run finds must be the old module or the new one,
// whole, and a note wherever dist does not hold the compiled files of that version.

const h = vi.hoisted(() => ({
  /** Changes still allowed before the cut; null: no cut. */
  left: null as number | null,
  /** Fails the changes it answers an error for. */
  fail: null as null | ((fn: string, target: string) => Error | null),
  /** The disk confirms no save: each one is written and its folder sync answers EIO. */
  unconfirmed: false,
  /** The commit of the repository's clone. */
  head: 'a'.repeat(40),
}));

vi.mock('../../src/bot/internalSetup/utils/folderChain', async orig => {
  const real = await orig<any>();
  return {
    ...real,
    syncFolderChainSync: (dir: string) => (h.unconfirmed ? { failed: true, kind: 'sync', dir, errno: 'EIO', error: null } : real.syncFolderChainSync(dir)),
  };
});

vi.mock('fs', async orig => {
  const real = await orig<any>();
  const gate = (fn: string, target: unknown): void => {
    const file = String(target);
    if (file.includes('.store.lock')) return;
    const error = h.fail?.(fn, file);
    if (error) throw error;
    if (h.left === null) return;
    if (h.left === 0) {
      h.left = -1;
      if (fn === 'rmSync' && real.existsSync(path.join(file, 'index.ts'))) real.rmSync(path.join(file, 'index.ts'));
    }
    if (h.left < 0) throw new Error('CUT');
    h.left -= 1;
  };
  const wrapped = {
    ...real,
    renameSync: (from: any, to: any) => { gate('renameSync', from); return real.renameSync(from, to); },
    rmSync: (target: any, o: any) => { if (real.existsSync(target)) gate('rmSync', target); return real.rmSync(target, o); },
    copyFileSync: (from: any, to: any) => { gate('copyFileSync', to); return real.copyFileSync(from, to); },
    writeFileSync: (target: any, ...rest: any[]) => { if (typeof target !== 'number') gate('writeFileSync', target); return real.writeFileSync(target, ...rest); },
    mkdirSync: (target: any, o: any) => { if (!real.existsSync(target)) gate('mkdirSync', target); return real.mkdirSync(target, o); },
    unlinkSync: (target: any) => { if (real.existsSync(target)) gate('unlinkSync', target); return real.unlinkSync(target); },
    // The copy of a module is awaited; its changes count as the others do.
    promises: {
      ...real.promises,
      copyFile: async (from: any, to: any) => { gate('copyFileSync', to); return real.promises.copyFile(from, to); },
      mkdir: async (target: any, o: any) => { if (!real.existsSync(target)) gate('mkdirSync', target); return real.promises.mkdir(target, o); },
    },
  };
  return { ...wrapped, default: wrapped };
});

vi.mock('child_process', async orig => {
  const real = await orig<any>();
  const execSync = (cmd: string) => {
    if (cmd.startsWith('git rev-parse HEAD')) return Buffer.from(h.head);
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
  return {
    ...real,
    getModulesDir: () => path.join(root, 'nb131-dist', 'bot', 'modules'),
    getSourceModulesDir: () => path.join(root, 'appstore-modules'),
    getBuildModulesDir: () => path.join(root, 'nb131-build', 'bot', 'modules'),
    getModulesDevDir: () => path.join(root, 'modulesDev'),
  };
});

import fs from 'fs';
import { dataPath } from '../../src/utils/dataRoot';
import { AppStoreManager } from '../../src/bot/internalSetup/utils/appStoreManager';
import { finishModuleSwaps } from '../../src/bot/internalSetup/utils/moduleSwap';
import { endedChangeNotes, openChangeNote } from '../../src/bot/internalSetup/utils/moduleChangeNote';
import { InstallQueue } from '../../src/webui/utils/installQueue';

const STORE = dataPath('global', 'appstore');
const INSTALLED = path.join(STORE, 'installed.json');
const CLONE = path.join(STORE, 'cache', 'official-modules');
const SOURCE = dataPath('appstore-modules');
const BUILD = dataPath('nb131-build', 'bot', 'modules');
const DIST_ROOT = dataPath('nb131-dist');
const DIST = path.join(DIST_ROOT, 'bot', 'modules');

function write(file: string, text: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
}
const filesOf = (name: string, version: string): Record<string, string> => ({
  'module.json': JSON.stringify({ name, version }), 'index.ts': `export const v = '${version}';`, 'commands/ping.ts': `export default '${version}';`,
  // After module.json in a copy, so a cut copy can hold module.json without it.
  'views/page.ts': `export default '${version}';`,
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
function publish(version: string): void {
  fs.rmSync(path.join(CLONE, 'Modules', 'alpha'), { recursive: true, force: true });
  put(path.join(CLONE, 'Modules', 'alpha'), filesOf('alpha', version));
  fs.mkdirSync(path.join(CLONE, '.git'), { recursive: true });
}
const listed = (): string | null => (fs.existsSync(INSTALLED) ? JSON.parse(fs.readFileSync(INSTALLED, 'utf8')).modules.alpha?.version ?? null : null);
const notes = (): string[] => fs.readdirSync(DIST_ROOT).filter(name => name.startsWith('.module-change-'));
const beside = (): string[] => fs.readdirSync(SOURCE).filter(name => name.startsWith('.'));
const compiled = (): string | null => {
  const file = path.join(DIST, 'alpha', 'index.js');
  return fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : null;
};
/** What a compile of the build folder leaves in dist. */
function compileAlpha(version: string): void {
  write(path.join(DIST, 'alpha', 'index.js'), version);
  for (const file of endedChangeNotes(DIST_ROOT)) fs.rmSync(file);
}

let lines: string[] = [];
beforeEach(() => {
  h.left = null;
  h.fail = null;
  h.unconfirmed = false;
  h.head = 'a'.repeat(40);
  lines = [];
  for (const name of ['log', 'warn', 'error'] as const) vi.spyOn(console, name).mockImplementation((...args: unknown[]) => { lines.push(args.map(String).join(' ')); });
  reset();
});
afterEach(() => {
  h.left = null;
  h.fail = null;
  h.unconfirmed = false;
  vi.restoreAllMocks();
});

function reset(): void {
  for (const dir of [STORE, SOURCE, dataPath('nb131-build'), DIST_ROOT]) fs.rmSync(dir, { recursive: true, force: true });
  write(path.join(DIST_ROOT, 'index.js'), 'the bot');
  write(path.join(DIST_ROOT, '.build-complete'), 'image-1');
  fs.mkdirSync(DIST, { recursive: true });
  fs.mkdirSync(SOURCE, { recursive: true });
  publish('1.0.0');
}

async function installed(): Promise<AppStoreManager> {
  const m = new AppStoreManager();
  await m.installModule('alpha', 'official-modules');
  compileAlpha('1.0.0');
  return m;
}

const OPERATIONS = {
  install: { begin: async () => new AppStoreManager(), run: (m: AppStoreManager) => m.installModule('alpha', 'official-modules'), before: null, after: '1.0.0' },
  update: {
    begin: async () => { const m = await installed(); publish('2.0.0'); return m; },
    run: (m: AppStoreManager) => m.updateModule('alpha'), before: '1.0.0', after: '2.0.0',
  },
  uninstall: { begin: installed, run: (m: AppStoreManager) => m.uninstallModule('alpha'), before: '1.0.0', after: null },
} as const;

describe.each(Object.entries(OPERATIONS))('a power cut during an %s', (_name, op) => {
  it.each([
    ["start.sh's step", () => { finishModuleSwaps(SOURCE, INSTALLED, () => {}); }, false],
    ['the next process of the same container', () => { new AppStoreManager(); }, true],
  ])('at any change of the disk: %s leaves the old or the new module whole, and dist without its files is noted', async (_next, finish, buildFollows) => {
    const seen = new Set<string | null>();
    let cuts = 0;
    for (let at = 0; at < 200; at += 1) {
      reset();
      const m = await op.begin();
      h.left = at;
      await op.run(m).catch(() => undefined);
      const done = h.left >= 0;
      h.left = null;
      if (done) break;
      cuts += 1;
      finish();
      const version = listed();
      const where = `cut at change ${at}`;
      seen.add(version);
      expect([op.before, op.after], where).toContain(version);
      expect(treeOf(path.join(SOURCE, 'alpha')), where).toEqual(version === null ? null : filesOf('alpha', version));
      // With no list on disk yet nothing says whose the folder is, so it stays until a start that has one.
      if (fs.existsSync(INSTALLED)) expect(beside(), where).toEqual([]);
      if (compiled() !== version) expect(notes(), where).not.toEqual([]);
      if (buildFollows && fs.existsSync(path.join(BUILD, 'alpha')) && version !== null && notes().length > 0) {
        expect(treeOf(path.join(BUILD, 'alpha')), where).toEqual(filesOf('alpha', version));
      }
    }
    expect(cuts).toBeGreaterThan(5);
    expect([...seen].sort()).toEqual([op.before, op.after].sort());
  });
});

const NEXT = [
  ["start.sh's step", () => { finishModuleSwaps(SOURCE, INSTALLED, () => {}); }],
  ['the next process of the same container', () => { new AppStoreManager(); }],
] as const;

/** A compiled folder whose deletion fails after it lost a file. */
const distStays = (fn: string, target: string): Error | null => {
  if (fn !== 'rmSync' || target !== path.join(DIST, 'alpha')) return null;
  fs.rmSync(path.join(target, 'index.js'), { force: true });
  return new Error('EBUSY');
};

describe('a power cut while a change that failed goes back', () => {
  const failing = (fn: string, part: string) => (f: string, target: string) => (f === fn && target.includes(part) ? new Error('EIO') : null);

  describe.each([
    ['an update whose old compiled files cannot be deleted', 'update', distStays, ['1.0.0', '2.0.0'], '1.0.0'],
    ['an update whose list cannot be saved', 'update', failing('renameSync', 'installed.json'), ['1.0.0'], '1.0.0'],
    ['an update whose new folder cannot be put in place', 'update', failing('renameSync', '.alpha.module-new'), ['1.0.0'], '1.0.0'],
    ['an update that cannot fill the build folder', 'update', failing('copyFileSync', 'nb131-build'), ['1.0.0'], '1.0.0'],
    ['an install whose folder cannot be put in place', 'install', failing('renameSync', '.alpha.module-new'), ['1.0.0', null], null],
    ['an uninstall whose list cannot be saved', 'uninstall', failing('renameSync', 'installed.json'), ['1.0.0'], '1.0.0'],
  ] as const)('%s', (_what, name, fail, versions, end) => {
    it.each(NEXT)('at any change of the disk: %s leaves the version the list names whole, and dist without its files is noted', async (_next, finish) => {
      const seen = new Set<string | null>();
      const op = OPERATIONS[name];
      let ended = false;
      for (let at = 0; at < 200 && !ended; at += 1) {
        reset();
        const m = await op.begin();
        h.fail = fail;
        h.left = at;
        await op.run(m).catch(() => undefined);
        ended = h.left >= 0;
        h.left = null;
        h.fail = null;
        finish();
        const version = listed();
        const where = `cut at change ${at}`;
        seen.add(version);
        expect(versions, where).toContain(version);
        expect(treeOf(path.join(SOURCE, 'alpha')), where).toEqual(version === null ? null : filesOf('alpha', version));
        if (fs.existsSync(INSTALLED)) expect(beside(), where).toEqual([]);
        if (compiled() !== version) expect(notes(), where).not.toEqual([]);
        if (ended) expect(version).toBe(end);
      }
      expect(ended).toBe(true);
      expect([...seen].sort()).toEqual([...versions].sort());
    });
  });

  it('an update that can neither delete the compiled files nor save the list again says so, and the next start runs the version the list names', async () => {
    const m = await installed();
    publish('2.0.0');
    let saves = 0;
    h.fail = (fn, target) => distStays(fn, target) ?? (fn === 'renameSync' && target.includes('installed.json') && ++saves > 1 ? new Error('EIO') : null);
    const answer = await m.updateModule('alpha');
    expect(answer.error).toMatch(/^Install failed: EBUSY\. The previous version could not be restored; its backup is at /);
    h.fail = null;
    new AppStoreManager();
    expect(listed()).toBe('2.0.0');
    expect(treeOf(path.join(SOURCE, 'alpha'))).toEqual(filesOf('alpha', '2.0.0'));
    expect(notes()).not.toEqual([]);
  });

  it('an update that goes back but cannot delete the new files says so in the log, and the next start deletes them', async () => {
    const m = await installed();
    publish('2.0.0');
    h.fail = (fn, target) => distStays(fn, target) ?? (fn === 'rmSync' && target.includes('.alpha.module-part') ? new Error('EPERM') : null);
    expect(await m.updateModule('alpha')).toEqual({ success: false, error: 'Install failed: EBUSY' });
    expect(treeOf(path.join(SOURCE, 'alpha'))).toEqual(filesOf('alpha', '1.0.0'));
    expect(lines.some(l => l.startsWith('[AppStoreManager] The previous version of alpha is in place, but the files of the new one in '))).toBe(true);
    h.fail = null;
    new AppStoreManager();
    expect(listed()).toBe('1.0.0');
    expect(beside()).toEqual([]);
  });
});

describe('NB151: an update to other files under the same number', () => {
  const OTHER = { 'module.json': JSON.stringify({ name: 'alpha', version: '1.0.0' }), 'index.ts': "export const v = 'other';", 'commands/pong.ts': "export default 'other';", 'views/page.ts': "export default 'other';" };
  const OLD_HEAD = 'a'.repeat(40);
  const NEW_HEAD = 'b'.repeat(40);
  const entry = () => JSON.parse(fs.readFileSync(INSTALLED, 'utf8')).modules.alpha;
  /** Version 1.0.0 in place and compiled, and other files in the repository under that number. */
  async function begun(listsFiles: boolean): Promise<AppStoreManager> {
    h.head = OLD_HEAD;
    let m = await installed();
    if (!listsFiles) {
      const { filesSha: _gone, ...rest } = entry();
      write(INSTALLED, JSON.stringify({ modules: { alpha: rest } }));
      m = new AppStoreManager();
    }
    fs.rmSync(path.join(CLONE, 'Modules', 'alpha'), { recursive: true });
    put(path.join(CLONE, 'Modules', 'alpha'), OTHER);
    h.head = NEW_HEAD;
    return m;
  }
  const failing = (fn: string, part: string) => (f: string, target: string) => (f === fn && target.includes(part) ? new Error('EIO') : null);
  const UPDATES = [
    ['an update', null, NEW_HEAD],
    ['one whose old compiled files cannot be deleted', distStays, OLD_HEAD],
    ['one whose new folder cannot be put in place', failing('renameSync', '.alpha.module-new'), OLD_HEAD],
    ['one that cannot fill the build folder', failing('copyFileSync', 'nb131-build'), OLD_HEAD],
  ] as const;

  describe.each([['names its files', true], ['has only its number', false]])('of a module of which the list %s', (_list, listsFiles) => {
    describe.each(UPDATES)('%s', (_what, fail, end) => {
      it.each(NEXT)('cut at any change of the disk: %s leaves one version whole, and the list names the commit of its files', async (_next, finish) => {
        const seen = new Set<string>();
        let ended = false;
        for (let at = 0; at < 200 && !ended; at += 1) {
          reset();
          const m = await begun(listsFiles);
          h.fail = fail;
          h.left = at;
          await m.updateModule('alpha');
          ended = h.left >= 0;
          h.left = null;
          h.fail = null;
          finish();
          const { commitHash } = entry();
          const where = `cut at change ${at}`;
          seen.add(commitHash);
          expect(treeOf(path.join(SOURCE, 'alpha')), where).toEqual(commitHash === NEW_HEAD ? OTHER : filesOf('alpha', '1.0.0'));
          expect(beside(), where).toEqual([]);
          if (compiled() === null || commitHash === NEW_HEAD) expect(notes(), where).not.toEqual([]);
          const check = await new AppStoreManager().checkModuleForUpdate('alpha');
          expect(check?.hasUpdate, where).toBe(commitHash === OLD_HEAD);
          if (ended) expect(commitHash).toBe(end);
        }
        expect(ended).toBe(true);
        expect(seen.has(OLD_HEAD)).toBe(true);
        if (end === NEW_HEAD) expect(seen.has(NEW_HEAD)).toBe(true);
      });
    });
  });

  it('names both commits in the log and in the answer', async () => {
    const m = await begun(true);
    expect(await m.updateModule('alpha')).toEqual({ success: true, newVersion: '1.0.0', change: '1.0.0 (aaaaaaa to bbbbbbb)' });
    expect(lines).toContain('[AppStoreManager] Updated alpha: 1.0.0 (aaaaaaa to bbbbbbb)');
  });

  it('that fails puts the files and the whole entry of the list back, commit included, and stays offered', async () => {
    const m = await begun(true);
    const before = entry();
    h.fail = distStays;
    expect(await m.updateModule('alpha')).toEqual({ success: false, error: 'Install failed: EBUSY' });
    h.fail = null;
    expect(entry()).toEqual(before);
    expect(before.commitHash).toBe(OLD_HEAD);
    expect(treeOf(path.join(SOURCE, 'alpha'))).toEqual(filesOf('alpha', '1.0.0'));
    expect(await m.checkModuleForUpdate('alpha')).toMatchObject({ hasUpdate: true, change: '1.0.0 (aaaaaaa to bbbbbbb)' });
    expect(await m.updateModule('alpha')).toMatchObject({ success: true });
    expect(treeOf(path.join(SOURCE, 'alpha'))).toEqual(OTHER);
  });

  it('is refused before anything moves when the list cannot name the files in place, or the disk does not confirm it', async () => {
    const m = await begun(false);
    const unchanged = () => {
      expect(treeOf(path.join(SOURCE, 'alpha'))).toEqual(filesOf('alpha', '1.0.0'));
      expect(entry().commitHash).toBe(OLD_HEAD);
      expect(compiled()).toBe('1.0.0');
      expect(beside()).toEqual([]);
    };
    h.fail = failing('renameSync', 'installed.json');
    expect(await m.updateModule('alpha')).toEqual({ success: false, error: 'Module alpha was not updated: the installed modules list could not be saved.' });
    unchanged();
    h.fail = null;
    h.unconfirmed = true;
    expect(await m.updateModule('alpha')).toEqual({ success: false, error: 'Module alpha was not updated: the list of installed modules could not be confirmed as saved, so its files were not replaced. Try again.' });
    unchanged();
    expect((await m.updateModule('alpha')).error).toContain('could not be confirmed as saved');
    unchanged();
    h.unconfirmed = false;
    expect(await m.updateModule('alpha')).toMatchObject({ success: true });
  });

  describe.each([
    ['', null, OLD_HEAD],
    [' and whose list cannot be saved', failing('renameSync', 'installed.json'), NEW_HEAD],
    [' and whose previous folder cannot be put in place', failing('renameSync', '.alpha.module-new'), NEW_HEAD],
    [' and whose build folder cannot be filled', failing('copyFileSync', 'nb131-build'), NEW_HEAD],
  ] as const)('that did not load%s, taken back', (_what, fail, end) => {
    it.each(NEXT)('cut at any change of the disk: %s leaves one version whole, and the list names the commit of its files', async (_next, finish) => {
      const seen = new Set<string>();
      let ended = false;
      for (let at = 0; at < 200 && !ended; at += 1) {
        reset();
        const m = await begun(true);
        await m.updateModule('alpha');
        h.fail = fail;
        h.left = at;
        const answer = await m.putBackPreviousVersion('alpha', true).catch(() => undefined);
        ended = h.left >= 0;
        h.left = null;
        h.fail = null;
        if (ended) {
          expect(answer).toEqual(end === OLD_HEAD ? {} : { failed: expect.any(String) });
          expect(treeOf(path.join(SOURCE, 'alpha'))).toEqual(end === OLD_HEAD ? filesOf('alpha', '1.0.0') : OTHER);
        }
        finish();
        const { commitHash } = entry();
        const where = `cut at change ${at}`;
        seen.add(commitHash);
        expect(treeOf(path.join(SOURCE, 'alpha')), where).toEqual(commitHash === NEW_HEAD ? OTHER : filesOf('alpha', '1.0.0'));
        expect(beside(), where).toEqual([]);
        expect(notes(), where).not.toEqual([]);
        if (ended) expect(commitHash).toBe(end);
      }
      expect(ended).toBe(true);
      expect(seen.has(NEW_HEAD)).toBe(true);
    });
  });

  it('whose list the disk does not confirm: after a power cut that brings the old list back, the old files are in place again', async () => {
    const m = await begun(true);
    const before = fs.readFileSync(INSTALLED, 'utf8');
    h.unconfirmed = true;
    expect(await m.updateModule('alpha')).toMatchObject({ success: true, change: '1.0.0 (aaaaaaa to bbbbbbb)', listUnconfirmed: expect.any(String) });
    h.unconfirmed = false;
    write(INSTALLED, before);
    finishModuleSwaps(SOURCE, INSTALLED, () => {});
    expect(treeOf(path.join(SOURCE, 'alpha'))).toEqual(filesOf('alpha', '1.0.0'));
    expect(beside()).toEqual([]);
  });
});

describe('a listed module with no folder in place', () => {
  const NEW = path.join(SOURCE, '.alpha.module-new');
  const CREDENTIALS = path.join(STORE, 'credentials', 'alpha.json');
  /** Listed at 1.0.0, its folder gone, and what is left of a cut change holds another version. */
  async function lost(): Promise<AppStoreManager> {
    const m = await installed();
    fs.rmSync(path.join(SOURCE, 'alpha'), { recursive: true });
    put(NEW, filesOf('alpha', '0.9.0'));
    return m;
  }

  it('an update asks for a new install, and that install runs: the files are whole and noted, the old compiled ones gone, the keys kept', async () => {
    const m = await lost();
    write(CREDENTIALS, '{"KEY":"x"}');
    publish('2.0.0');
    expect(m.filesMissing('alpha')).toBe(true);
    expect(await m.updateModule('alpha')).toEqual({ success: false, error: 'Module alpha has no files where it was installed, so it was not updated. Reinstall it from the App Store.' });
    expect(await m.installModule('alpha', 'official-modules')).toBe(true);
    expect(listed()).toBe('2.0.0');
    expect(treeOf(path.join(SOURCE, 'alpha'))).toEqual(filesOf('alpha', '2.0.0'));
    expect(beside()).toEqual([]);
    expect(compiled()).toBeNull();
    expect(notes()).not.toEqual([]);
    expect(fs.readFileSync(CREDENTIALS, 'utf8')).toBe('{"KEY":"x"}');
    expect(m.filesMissing('alpha')).toBe(false);
    await expect(m.installModule('alpha', 'official-modules')).rejects.toThrow('Module alpha is already installed');
  });

  it('the web panel queue runs that install too, and still skips one whose files are in place', async () => {
    await lost();
    const run = () => new Promise<any>(resolve => {
      const queue = new InstallQueue();
      queue.on('completed', resolve);
      queue.on('failed', resolve);
      queue.enqueueInstall('alpha', 'official-modules');
    });
    const first = await run();
    expect(first.error).toBeUndefined();
    expect(first.skipped).toBeUndefined();
    expect(treeOf(path.join(SOURCE, 'alpha'))).toEqual(filesOf('alpha', '1.0.0'));
    expect((await run()).skipped).toBe(true);
  });

  it('while a folder is left that the next start can put in place, an install and an update say so and change nothing', async () => {
    const m = await installed();
    fs.renameSync(path.join(SOURCE, 'alpha'), NEW);
    h.fail = (fn, target) => (fn === 'renameSync' && target === NEW ? new Error('EIO') : null);
    const text = (done: string) => `Module alpha was not ${done}: an earlier change of it was cut off and could not be finished. The next App Store change or start tries again.`;
    await expect(m.installModule('alpha', 'official-modules')).rejects.toThrow(text('installed'));
    expect(await m.updateModule('alpha')).toEqual({ success: false, error: text('updated') });
    expect(listed()).toBe('1.0.0');
    expect(treeOf(NEW)).toEqual(filesOf('alpha', '1.0.0'));
  });

  it('a new install whose list cannot be saved is refused and the module stays listed', async () => {
    const m = await lost();
    h.fail = (fn, target) => (fn === 'renameSync' && target.includes('installed.json') ? new Error('EIO') : null);
    await expect(m.installModule('alpha', 'official-modules')).rejects.toThrow('Module alpha was not installed: the installed modules list could not be saved.');
    expect(listed()).toBe('1.0.0');
  });

  it.each([
    ['of the listed version', null],
    ['of the listed version that fails at its build folder', (fn: string, target: string) => (fn === 'copyFileSync' && target.includes('nb131-build') ? new Error('ENOSPC') : null)],
  ])('a new install %s, cut at any change of the disk, never leaves a part of it in place', async (_what, fail) => {
    let ended = false;
    for (let at = 0; at < 200 && !ended; at += 1) {
      reset();
      const m = await lost();
      h.fail = fail;
      h.left = at;
      await m.installModule('alpha', 'official-modules').catch(() => undefined);
      ended = h.left >= 0;
      h.left = null;
      h.fail = null;
      new AppStoreManager();
      const tree = treeOf(path.join(SOURCE, 'alpha'));
      if (tree !== null) expect(tree, `cut at change ${at}`).toEqual(filesOf('alpha', '1.0.0'));
      if (tree !== null && compiled() === null) expect(notes(), `cut at change ${at}`).not.toEqual([]);
    }
    expect(ended).toBe(true);
  });
});

describe('a list the disk does not confirm, brought back as it was by a power cut', () => {
  const NEW = path.join(SOURCE, '.alpha.module-new');
  const NAMED = JSON.stringify({ modules: { alpha: { name: 'alpha', version: '1.0.0', installedFrom: 'official-modules', installedAt: '2026-12-25T00:00:00.000Z' } } });
  const install = (m: AppStoreManager) => m.installModule('alpha', 'official-modules');
  const moveFails = (fn: string, target: string) => (fn === 'renameSync' && target === NEW ? new Error('EIO') : null);
  const REFUSED = 'Module alpha was not installed: the list of installed modules could not be confirmed as saved, so its files were not put in place. Try again.';

  async function lost(): Promise<AppStoreManager> {
    const m = await installed();
    fs.rmSync(path.join(SOURCE, 'alpha'), { recursive: true });
    put(NEW, filesOf('alpha', '0.9.0'));
    return m;
  }
  async function movedBack(): Promise<AppStoreManager> {
    const m = new AppStoreManager();
    h.unconfirmed = true;
    h.fail = moveFails;
    await install(m).catch(() => undefined);
    h.fail = null;
    return m;
  }

  it('an install of a listed module with no files is refused before anything is put beside the modules, as an error that is no install', async () => {
    const m = await lost();
    h.unconfirmed = true;
    const placed: string[] = [];
    // The copy in the cache is made before the refusal and no start reads it; moving it out is what puts it beside the modules.
    h.fail = (fn, target) => { if (fn === (target.includes('.copy-') ? 'renameSync' : 'copyFileSync')) placed.push(target); return null; };
    const error = await install(m).then(() => null, (e: Error) => e);
    expect(error?.message).toBe(REFUSED);
    expect(error?.name).toBe('Error');
    expect(placed).toEqual([]);
    expect(fs.readdirSync(path.join(STORE, 'cache')).filter(name => name.startsWith('.copy-'))).toEqual([]);
    expect(fs.existsSync(path.join(SOURCE, 'alpha'))).toBe(false);
    expect(lines.some(l => l.startsWith("[AppStoreManager] The installed config can't be confirmed as saved: "))).toBe(true);
    h.unconfirmed = false;
    expect(await install(m)).toBe(true);
    expect(treeOf(path.join(SOURCE, 'alpha'))).toEqual(filesOf('alpha', '1.0.0'));
  });

  it('an install of a listed module with no files whose copy fails says why and takes the module off no list', async () => {
    const m = await lost();
    vi.spyOn(fs.promises, 'copyFile').mockRejectedValue(Object.assign(new Error('ENOSPC: no space left on device'), { code: 'ENOSPC' }));
    await expect(install(m)).rejects.toThrow('ENOSPC');
    expect(listed()).not.toBeNull();
    vi.mocked(fs.promises.copyFile).mockRestore();
    expect(await install(m)).toBe(true);
  });

  it('an install whose folder cannot be put in place keeps it whole and says so; the start after a power cut puts it in place', async () => {
    const m = new AppStoreManager();
    h.unconfirmed = true;
    h.fail = moveFails;
    await expect(install(m)).rejects.toThrow("Module alpha was not installed: EIO. The list of installed modules can't be confirmed as saved without it, so after a power cut the next start may still put it in place.");
    expect(listed()).toBeNull();
    expect(treeOf(NEW)).toEqual(filesOf('alpha', '1.0.0'));
    h.fail = null;
    write(INSTALLED, NAMED);
    new AppStoreManager();
    expect(treeOf(path.join(SOURCE, 'alpha'))).toEqual(filesOf('alpha', '1.0.0'));
    expect(beside()).toEqual([]);
    expect(notes()).not.toEqual([]);
  });

  it('with no power cut the next start deletes the folder that was kept', async () => {
    await movedBack();
    expect(beside()).toEqual(['.alpha.module-new']);
    new AppStoreManager();
    expect(fs.readdirSync(SOURCE)).toEqual([]);
  });

  const OLD = path.join(SOURCE, '.alpha.module-old');
  it('an uninstall that cannot move the folder it deletes, cut at any change of the disk: a part of it is never put in place', async () => {
    let ended = false;
    let kept = 0;
    for (let at = 0; at < 200 && !ended; at += 1) {
      reset();
      h.unconfirmed = false;
      const m = await installed();
      h.unconfirmed = true;
      h.fail = (fn, target) => (fn === 'renameSync' && target === OLD ? new Error('EIO') : null);
      h.left = at;
      await Promise.resolve(m.uninstallModule('alpha')).catch(() => undefined);
      ended = h.left >= 0;
      h.left = null;
      h.fail = null;
      h.unconfirmed = false;
      write(INSTALLED, NAMED);
      new AppStoreManager();
      const tree = treeOf(path.join(SOURCE, 'alpha'));
      if (tree !== null) expect(tree, `cut at change ${at}`).toEqual(filesOf('alpha', '1.0.0'));
      else if (beside().includes('.alpha.module-old')) kept += 1;
    }
    expect(ended).toBe(true);
    expect(kept).toBeGreaterThan(0);
  });

  it.each([
    ['the new', NEW, '2.0.0', '1.0.0'],
    ['the previous', OLD, '1.0.0', '2.0.0'],
  ])('a start that puts %s folder in place, cut at any change of the disk: the module stays whole, whichever version the list names after it', (_which, from, wanted, live) => {
    const named = (version: string) => NAMED.replace('1.0.0', version);
    for (const after of [wanted, live]) {
      let ended = false;
      let cuts = 0;
      for (let at = 0; at < 50 && !ended; at += 1) {
        reset();
        put(path.join(SOURCE, 'alpha'), filesOf('alpha', live));
        put(from, filesOf('alpha', wanted));
        write(INSTALLED, named(wanted));
        h.left = at;
        finishModuleSwaps(SOURCE, INSTALLED, () => {});
        ended = h.left >= 0;
        h.left = null;
        if (!ended) cuts += 1;
        write(INSTALLED, named(after));
        finishModuleSwaps(SOURCE, INSTALLED, () => {});
        const tree = treeOf(path.join(SOURCE, 'alpha'));
        const where = `cut at change ${at}, the list names ${after}`;
        expect([filesOf('alpha', wanted), filesOf('alpha', live)], where).toContainEqual(tree);
        if (after === wanted) expect(tree, where).toEqual(filesOf('alpha', wanted));
      }
      expect(ended).toBe(true);
      expect(cuts).toBeGreaterThan(2);
    }
  });

  it.each([
    ['an install that was refused, and the one after it', lost, async (m: AppStoreManager) => { await install(m).catch(() => undefined); await install(m); }],
    ['the install after one that kept its folder', movedBack, install],
    ['an uninstall', installed, (m: AppStoreManager) => m.uninstallModule('alpha')],
  ])('%s, cut at any change of the disk: the next start finds the module whole or not at all', async (_what, begin, run) => {
    let ended = false;
    let cuts = 0;
    for (let at = 0; at < 200 && !ended; at += 1) {
      reset();
      h.unconfirmed = false;
      const m = await begin();
      h.unconfirmed = true;
      h.left = at;
      await Promise.resolve(run(m)).catch(() => undefined);
      ended = h.left >= 0;
      h.left = null;
      h.unconfirmed = false;
      if (!ended) cuts += 1;
      write(INSTALLED, NAMED);
      new AppStoreManager();
      const tree = treeOf(path.join(SOURCE, 'alpha'));
      if (tree !== null) expect(tree, `cut at change ${at}`).toEqual(filesOf('alpha', '1.0.0'));
      // A folder of another version is kept, and the module stays listed with it.
      expect(listed(), `cut at change ${at}`).toBe(tree === null && beside().length === 0 ? null : '1.0.0');
    }
    expect(ended).toBe(true);
    expect(cuts).toBeGreaterThan(5);
  });
});

describe('the notes of a change that ends', () => {
  it('an install and an update leave a note that the next compile removes; an uninstall leaves none', async () => {
    const m = new AppStoreManager();
    await m.installModule('alpha', 'official-modules');
    expect(notes()).toEqual([expect.stringMatching(/^\.module-change-ended-.*-alpha$/)]);
    compileAlpha('1.0.0');
    expect(notes()).toEqual([]);
    publish('2.0.0');
    expect(await m.updateModule('alpha')).toEqual({ success: true, newVersion: '2.0.0' });
    expect(compiled()).toBeNull();
    expect(notes()).toEqual([expect.stringMatching(/^\.module-change-ended-.*-alpha$/)]);
    compileAlpha('2.0.0');
    expect(await m.uninstallModule('alpha')).toBe(true);
    expect(notes()).toEqual([]);
    expect(beside()).toEqual([]);
    expect(fs.readFileSync(path.join(DIST_ROOT, '.build-complete'), 'utf8')).toBe('image-1');
  });

  it('a dist folder with no build gets no note', () => {
    fs.rmSync(path.join(DIST_ROOT, 'index.js'));
    expect(openChangeNote(DIST_ROOT, 'alpha')).toBeNull();
    expect(notes()).toEqual([]);
  });
});

describe('a full disk', () => {
  const FULL = Object.assign(new Error('ENOSPC: no space left on device'), { code: 'ENOSPC' });
  const failsAt = (fn: string, part: string) => { h.fail = (f, target) => (f === fn && target.includes(part) ? FULL : null); };
  const untouched = () => {
    expect(listed()).toBe('1.0.0');
    expect(treeOf(path.join(SOURCE, 'alpha'))).toEqual(filesOf('alpha', '1.0.0'));
    expect(compiled()).toBe('1.0.0');
    expect(beside()).toEqual([]);
  };

  it.each([
    ['the new files', 'copyFileSync', '.copy-'],
    ['the note', 'writeFileSync', '.module-change-'],
    ['the build folder', 'copyFileSync', 'nb131-build'],
  ])('an install that cannot write %s fails and leaves nothing of the module and no note', async (_what, fn, part) => {
    const m = new AppStoreManager();
    failsAt(fn, part);
    await expect(m.installModule('alpha', 'official-modules')).rejects.toThrow(/ENOSPC/);
    expect(listed()).toBeNull();
    expect(fs.readdirSync(SOURCE)).toEqual([]);
    expect(fs.existsSync(path.join(BUILD, 'alpha'))).toBe(false);
    expect(notes()).toEqual([]);
  });

  it.each([
    ['the new files', 'copyFileSync', '.copy-'],
    ['the note', 'writeFileSync', '.module-change-'],
    ['the list', 'renameSync', 'installed.json'],
  ])('an update that cannot write %s fails with the previous version whole, its compiled files too, and no note', async (_what, fn, part) => {
    const m = await installed();
    publish('2.0.0');
    failsAt(fn, part);
    const answer = await m.updateModule('alpha');
    expect(answer.success).toBe(false);
    expect(answer.error).toMatch(/^Install failed: [^.]*$/);
    untouched();
    expect(treeOf(path.join(BUILD, 'alpha'))).toEqual(filesOf('alpha', '1.0.0'));
    expect(notes()).toEqual([]);
  });

  it('an update that cannot fill the build folder, nor put the previous files back there, says so in the log and leaves the note for the next start', async () => {
    const m = await installed();
    publish('2.0.0');
    failsAt('copyFileSync', 'nb131-build');
    expect(await m.updateModule('alpha')).toEqual({ success: false, error: 'Install failed: ENOSPC: no space left on device' });
    untouched();
    expect(fs.existsSync(path.join(BUILD, 'alpha'))).toBe(false);
    expect(notes()).toEqual([expect.stringContaining('.module-change-open-')]);
    expect(lines.some(l => l.startsWith('[AppStoreManager] The previous version of alpha is in place, but could not be copied to '))).toBe(true);
  });

  it('an update whose old compiled files cannot be deleted goes back to the previous version, and its note stays for the next start', async () => {
    const m = await installed();
    publish('2.0.0');
    h.fail = (fn, target) => (fn === 'rmSync' && target === path.join(DIST, 'alpha') ? new Error('EBUSY') : null);
    expect(await m.updateModule('alpha')).toEqual({ success: false, error: 'Install failed: EBUSY' });
    untouched();
    expect(notes()).toEqual([expect.stringContaining('.module-change-ended-')]);
  });

  it('an uninstall that cannot write the note changes nothing and says so', async () => {
    const m = await installed();
    failsAt('writeFileSync', '.module-change-');
    await expect(m.uninstallModule('alpha')).rejects.toThrow(`Module alpha was not uninstalled: the note of the change could not be written to ${DIST_ROOT} (ENOSPC: no space left on device)`);
    untouched();
    expect(notes()).toEqual([]);
  });

  it('an uninstall whose list cannot be saved puts the folder back and leaves no note', async () => {
    const m = await installed();
    failsAt('renameSync', 'installed.json');
    await expect(m.uninstallModule('alpha')).rejects.toThrow('Module alpha was not uninstalled: the installed modules list could not be saved.');
    untouched();
    expect(notes()).toEqual([]);
  });

  it('an uninstall whose compiled files cannot be deleted keeps its note open for the next start', async () => {
    const m = await installed();
    h.fail = (fn, target) => (fn === 'rmSync' && target === path.join(DIST, 'alpha') ? new Error('EBUSY') : null);
    await expect(m.uninstallModule('alpha')).rejects.toThrow('EBUSY');
    expect(listed()).toBeNull();
    expect(notes()).toEqual([expect.stringContaining('.module-change-open-')]);
  });

  it('an install whose folder cannot be put in place takes the module off the list again', async () => {
    const m = new AppStoreManager();
    failsAt('renameSync', '.module-new');
    await expect(m.installModule('alpha', 'official-modules')).rejects.toThrow(/ENOSPC/);
    expect(listed()).toBeNull();
    expect(fs.readdirSync(SOURCE)).toEqual([]);
    expect(notes()).toEqual([]);
  });
});

describe('a change left cut by the other process of the container', () => {
  const NEW = path.join(SOURCE, '.alpha.module-new');
  const OLD = path.join(SOURCE, '.alpha.module-old');

  it('an update finishes it first, then runs', async () => {
    const m = await installed();
    publish('2.0.0');
    fs.renameSync(path.join(SOURCE, 'alpha'), OLD);
    put(NEW, filesOf('alpha', '2.0.0'));
    expect(await m.updateModule('alpha')).toEqual({ success: true, newVersion: '2.0.0' });
    expect(treeOf(path.join(SOURCE, 'alpha'))).toEqual(filesOf('alpha', '2.0.0'));
    expect(beside()).toEqual([]);
  });

  it('an install of a module whose own install was cut after the list was saved finds it installed and in place', async () => {
    const m = await installed();
    fs.renameSync(path.join(SOURCE, 'alpha'), NEW);
    await expect(m.installModule('alpha', 'official-modules')).rejects.toThrow('Module alpha is already installed');
    expect(treeOf(path.join(SOURCE, 'alpha'))).toEqual(filesOf('alpha', '1.0.0'));
  });

  it('an uninstall leaves nothing of it', async () => {
    const m = await installed();
    fs.renameSync(path.join(SOURCE, 'alpha'), OLD);
    put(NEW, filesOf('alpha', '2.0.0'));
    expect(await m.uninstallModule('alpha')).toBe(true);
    expect(fs.readdirSync(SOURCE)).toEqual([]);
  });
});

describe('a cut change that a start cannot finish', () => {
  const NEW = path.join(SOURCE, '.alpha.module-new');
  const OLD = path.join(SOURCE, '.alpha.module-old');
  const refuse = (fn: string, target: string) => { h.fail = (f, t) => (f === fn && t.includes(target) ? new Error('EIO') : null); };

  it.each([
    ['an update cut between its two moves', '1.0.0', () => { fs.renameSync(path.join(SOURCE, 'alpha'), OLD); put(NEW, filesOf('alpha', '2.0.0')); }],
    ['an install cut before its move', '1.0.0', () => { fs.renameSync(path.join(SOURCE, 'alpha'), NEW); }],
  ])('%s: the module stays listed, and the next start puts it in place with a note for the build', async (_what, version, cut) => {
    await installed();
    cut();
    refuse('renameSync', '.alpha.module-');
    new AppStoreManager();
    expect(lines).toContain('[AppStoreManager] A change of alpha was cut off and could not be finished (EIO); the next start tries again');
    expect(listed()).toBe(version);
    // The build of a start that could not finish the change took every note.
    for (const name of notes()) fs.rmSync(path.join(DIST_ROOT, name));
    h.fail = null;
    new AppStoreManager();
    expect(listed()).toBe(version);
    expect(treeOf(path.join(SOURCE, 'alpha'))).toEqual(filesOf('alpha', version));
    expect(treeOf(path.join(BUILD, 'alpha'))).toEqual(filesOf('alpha', version));
    expect(beside()).toEqual([]);
    expect(notes()).toEqual([expect.stringMatching(/^\.module-change-ended-.*-alpha$/)]);
  });

  it('a note that cannot be written leaves the folders as they are for the next start', async () => {
    await installed();
    fs.renameSync(path.join(SOURCE, 'alpha'), OLD);
    refuse('writeFileSync', '.module-change-');
    new AppStoreManager();
    expect(listed()).toBe('1.0.0');
    expect(fs.readdirSync(SOURCE)).toEqual(['.alpha.module-old']);
    h.fail = null;
    new AppStoreManager();
    expect(treeOf(path.join(SOURCE, 'alpha'))).toEqual(filesOf('alpha', '1.0.0'));
  });

  it('a listed module with no folder at all still leaves the list', async () => {
    await installed();
    fs.rmSync(path.join(SOURCE, 'alpha'), { recursive: true });
    new AppStoreManager();
    expect(listed()).toBeNull();
  });
});

describe('finishModuleSwaps', () => {
  const NEW = path.join(SOURCE, '.alpha.module-new');
  const OLD = path.join(SOURCE, '.alpha.module-old');
  const list = (version: string) => write(INSTALLED, JSON.stringify({ modules: { alpha: { name: 'alpha', version } } }));

  it('with no list that can be read it deletes nothing, and puts the previous folder back where the module has none', () => {
    write(INSTALLED, '{');
    put(NEW, filesOf('alpha', '2.0.0'));
    put(OLD, filesOf('alpha', '1.0.0'));
    finishModuleSwaps(SOURCE, INSTALLED, () => {});
    expect(treeOf(path.join(SOURCE, 'alpha'))).toEqual(filesOf('alpha', '1.0.0'));
    expect(treeOf(NEW)).toEqual(filesOf('alpha', '2.0.0'));
  });

  it('a module whose folders hold no version the list names keeps them all', () => {
    list('3.0.0');
    put(path.join(SOURCE, 'alpha'), filesOf('alpha', '1.0.0'));
    put(NEW, filesOf('alpha', '2.0.0'));
    finishModuleSwaps(SOURCE, INSTALLED, () => {});
    expect(treeOf(path.join(SOURCE, 'alpha'))).toEqual(filesOf('alpha', '1.0.0'));
    expect(treeOf(NEW)).toEqual(filesOf('alpha', '2.0.0'));
  });

  it('says which version it put in place, and what it deleted of a module that is not listed', () => {
    list('2.0.0');
    put(NEW, filesOf('alpha', '2.0.0'));
    put(path.join(SOURCE, '.beta.module-old'), filesOf('beta', '1.0.0'));
    expect(finishModuleSwaps(SOURCE, INSTALLED, () => {}).sort()).toEqual(['alpha', 'beta']);
    expect(lines).toEqual([
      '[AppStoreManager] A change of alpha was cut off: its new version was put in place',
      '[AppStoreManager] A change of beta was cut off: the list of installed modules does not name it, so the files left of it were deleted',
    ]);
    expect(fs.readdirSync(SOURCE)).toEqual(['alpha']);
  });

  it('a folder that was being copied or deleted is deleted, never put in place, and the module that is in place stays', () => {
    list('1.0.0');
    put(path.join(SOURCE, '.alpha.module-part'), filesOf('alpha', '1.0.0'));
    finishModuleSwaps(SOURCE, INSTALLED, () => {});
    expect(fs.readdirSync(SOURCE)).toEqual([]);
    expect(lines).toEqual(['[AppStoreManager] A change of alpha was cut off: the incomplete files left of it were deleted']);
    put(path.join(SOURCE, 'alpha'), filesOf('alpha', '1.0.0'));
    put(path.join(SOURCE, '.alpha.module-part'), filesOf('alpha', '2.0.0'));
    finishModuleSwaps(SOURCE, INSTALLED, () => {});
    expect(treeOf(SOURCE)).toEqual(Object.fromEntries(Object.entries(filesOf('alpha', '1.0.0')).map(([rel, text]) => [`alpha/${rel}`, text])));
  });

  it('one module that fails is said and does not stop the next', () => {
    write(INSTALLED, '{"modules":{}}');
    put(OLD, filesOf('alpha', '1.0.0'));
    put(path.join(SOURCE, '.beta.module-old'), filesOf('beta', '1.0.0'));
    h.fail = (fn, target) => (fn === 'rmSync' && target.includes('.alpha.module-part') ? new Error('EBUSY') : null);
    expect(finishModuleSwaps(SOURCE, INSTALLED, () => {})).toEqual(['beta']);
    expect(lines[0]).toBe('[AppStoreManager] A change of alpha was cut off and could not be finished (EBUSY); the next start tries again');
  });

  it('a listed module with no folder of its version, and none in place, is said and its folders stay', () => {
    list('3.0.0');
    put(NEW, filesOf('alpha', '2.0.0'));
    finishModuleSwaps(SOURCE, INSTALLED, () => {});
    expect(lines).toEqual(['[AppStoreManager] A change of alpha was cut off, and none of the folders left of it holds version 3.0.0, which the list of installed modules names; they were kept, and this bot runs without alpha until it is installed again from the App Store']);
    expect(treeOf(NEW)).toEqual(filesOf('alpha', '2.0.0'));
  });
});
