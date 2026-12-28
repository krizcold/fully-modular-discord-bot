import fs from 'fs';
import path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// NB164: what an App Store change leaves on the disk of a bot that keeps its data in files, read and written by itself:
// the note in dist, the folders beside the modules, and the copy of the version from before an update.

const h = vi.hoisted(() => ({ unsynced: false }));
vi.mock('../../src/bot/internalSetup/utils/folderChain', async orig => {
  const real = await orig<any>();
  return { ...real, syncFolderSync: (dir: string) => (h.unsynced ? { failed: true, kind: 'sync', dir, errno: 'EIO', error: null } : real.syncFolderSync(dir)) };
});

import { dataPath } from '../../src/utils/dataRoot';
import { dropChangeNote, endChangeNote, endedChangeNotes, openChangeNote } from '../../src/bot/internalSetup/utils/moduleChangeNote';
import { dropFolder, finishModuleSwaps, hashFolder } from '../../src/bot/internalSetup/utils/moduleSwap';
import { dropPreviousVersion, keepPreviousVersion, loadedAtStart, previousVersionOf } from '../../src/bot/internalSetup/utils/previousVersion';

const ROOT = dataPath('nb164-modules');
const DIST = dataPath('nb164-dist');
const BACKUPS = dataPath('global', 'appstore', 'cache', 'backups');
const LIST = dataPath('nb164-installed.json');

function write(file: string, text: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
}
const put = (folder: string, version: string) => write(path.join(ROOT, folder, 'module.json'), JSON.stringify({ name: 'm', version }));
const versionIn = (folder: string) => JSON.parse(fs.readFileSync(path.join(ROOT, folder, 'module.json'), 'utf8')).version;
const list = (version: string) => write(LIST, JSON.stringify({ modules: { m: { name: 'm', version } } }));

/** Fails a call of fs for the paths that hold `part`; every other call runs. */
function failing(fn: 'rmSync' | 'renameSync', part: string, code: string): void {
  const real = fs[fn] as (...args: any[]) => any;
  vi.spyOn(fs, fn).mockImplementation(((target: string, ...rest: any[]) => {
    if (String(target).includes(part)) throw new Error(code);
    return real(target, ...rest);
  }) as any);
}

let lines: string[];
const clear = () => { for (const at of [ROOT, DIST, BACKUPS, LIST]) fs.rmSync(at, { recursive: true, force: true }); };
beforeEach(() => {
  clear();
  fs.mkdirSync(ROOT, { recursive: true });
  write(path.join(DIST, 'index.js'), 'the bot');
  lines = [];
  for (const level of ['log', 'warn', 'error'] as const) vi.spyOn(console, level).mockImplementation((...args: unknown[]) => { lines.push(args.map(String).join(' ')); });
});
afterEach(() => {
  h.unsynced = false;
  vi.restoreAllMocks();
  clear();
});

describe('the note of a change in dist', () => {
  const notes = () => fs.readdirSync(DIST).filter(name => name.startsWith('.module-change-'));
  const openFile = (id: string) => path.join(DIST, `.module-change-open-${id}`);

  it('one that the full disk took only in part is deleted, and the change is refused', () => {
    const real = fs.writeFileSync;
    vi.spyOn(fs, 'writeFileSync').mockImplementation(((file: string, ...rest: any[]) => {
      (real as any)(file, ...rest);
      throw new Error('ENOSPC');
    }) as any);
    expect(() => openChangeNote(DIST, 'm')).toThrow(`the note of the change could not be written to ${DIST} (ENOSPC)`);
    expect(notes()).toEqual([]);
  });

  it('one that the disk does not confirm is said, and the change goes on', () => {
    h.unsynced = true;
    expect(openChangeNote(DIST, 'm')).not.toBeNull();
    expect(lines).toEqual([`[AppStoreManager] can't confirm that the note of the change of m is on disk (the disk did not confirm the sync of ${DIST} (EIO)); a power cut before the bot has compiled m can leave it out of the container's next start`]);
  });

  it('one that cannot be renamed at the end of the change is said with its file, and stays', () => {
    const note = openChangeNote(DIST, 'm')!;
    failing('renameSync', '.module-change-open-', 'EBUSY');
    endChangeNote(note);
    expect(lines).toEqual([`[AppStoreManager] ${openFile(note.id)} could not be renamed (EBUSY); the container's next start builds again`]);
    expect(notes()).toEqual([path.basename(openFile(note.id))]);
  });

  it('one that is gone already is dropped without a word, and one that cannot be deleted is said', () => {
    const note = openChangeNote(DIST, 'm')!;
    dropChangeNote(note);
    dropChangeNote(note);
    expect(lines).toEqual([]);
    const second = openChangeNote(DIST, 'm')!;
    failing('rmSync', '.module-change-open-', 'EBUSY');
    dropChangeNote(second);
    expect(lines).toEqual([`[AppStoreManager] ${openFile(second.id)} could not be removed (EBUSY); the container's next start builds again`]);
  });

  it('a dist folder that is not there has no note of an ended change', () => {
    expect(endedChangeNotes(path.join(DIST, 'gone'))).toEqual([]);
  });
});

describe('the folders of a change beside the modules', () => {
  it('a folder that is not there needs nothing deleted, also while an earlier deletion cannot be finished', () => {
    put('.m.module-part', '1.0.0');
    failing('rmSync', '.m.module-part', 'EBUSY');
    expect(() => dropFolder(ROOT, 'm', path.join(ROOT, '.m.module-new'))).not.toThrow();
    expect(lines).toEqual([]);
    expect(fs.readdirSync(ROOT)).toEqual(['.m.module-part']);
    expect(versionIn('.m.module-part')).toBe('1.0.0');
  });

  it('a folder is deleted together with what an earlier deletion left', () => {
    put('.m.module-part', '1.0.0');
    put('.m.module-old', '2.0.0');
    dropFolder(ROOT, 'm', path.join(ROOT, '.m.module-old'));
    expect(fs.readdirSync(ROOT)).toEqual([]);
  });

  it('a folder without module.json that cannot be renamed is deleted where it stands', () => {
    write(path.join(ROOT, '.m.module-old', 'index.js'), 'x');
    failing('renameSync', '.m.module-old', 'EIO');
    dropFolder(ROOT, 'm', path.join(ROOT, '.m.module-old'));
    expect(fs.readdirSync(ROOT)).toEqual([]);
  });

  it('the sha of a folder is the same in whatever order the disk lists its files', () => {
    for (const name of ['a.js', 'b.js', 'sub/c.js']) write(path.join(ROOT, 'm', name), name);
    const sha = hashFolder(path.join(ROOT, 'm'));
    expect(sha).toMatch(/^[0-9a-f]{64}$/);
    const real = fs.readdirSync as (...args: any[]) => any[];
    vi.spyOn(fs, 'readdirSync').mockImplementation(((...args: any[]) => [...real(...args)].reverse()) as any);
    expect(hashFolder(path.join(ROOT, 'm'))).toBe(sha);
  });

  it('with no folder of modules, or nothing left of a change, no module is finished', () => {
    expect(finishModuleSwaps(path.join(ROOT, 'gone'), LIST, () => {})).toEqual([]);
    put('m', '1.0.0');
    expect(finishModuleSwaps(ROOT, LIST, () => {})).toEqual([]);
    expect(lines).toEqual([]);
  });

  it.each(['copy.m.module-new', '.m.module-older'])('a folder named %s is not what a change left', name => {
    put(name, '1.0.0');
    expect(finishModuleSwaps(ROOT, LIST, () => {})).toEqual([]);
    expect(lines).toEqual([]);
    expect(fs.readdirSync(ROOT)).toEqual([name]);
  });

  it('the listed new version goes in place although an older folder stands where the replaced one waits', () => {
    list('2.0.0');
    put('m', '1.0.0');
    put('.m.module-new', '2.0.0');
    put('.m.module-old', '0.9.0');
    expect(finishModuleSwaps(ROOT, LIST, () => {})).toEqual(['m']);
    expect(lines).toEqual(['[AppStoreManager] A change of m was cut off: its new version was put in place']);
    expect(versionIn('m')).toBe('2.0.0');
    expect(fs.readdirSync(ROOT)).toEqual(['m']);
  });

  it('the listed previous version that goes back in place is told as the previous one', () => {
    list('1.0.0');
    put('m', '2.0.0');
    put('.m.module-old', '1.0.0');
    expect(finishModuleSwaps(ROOT, LIST, () => {})).toEqual(['m']);
    expect(lines).toEqual(['[AppStoreManager] A change of m was cut off: its previous version was put in place']);
    expect(versionIn('m')).toBe('1.0.0');
  });
});

describe('the version from before an update', () => {
  const entry = (installedAt: string): any => ({ name: 'm', version: '1.0.0', installedFrom: 'official-modules', installedAt });
  function copyOf(name: string): string {
    const dir = path.join(BACKUPS, name);
    write(path.join(dir, 'module.json'), '{}');
    return dir;
  }

  it.each([
    ['names no folder', { entry: entry('t1'), replacedBy: 't2', at: 1 }],
    ['has no time', { dir: 'm-1', entry: entry('t1'), replacedBy: 't2' }],
    ['has no entry of the list', { dir: 'm-1', replacedBy: 't2', at: 1 }],
    ['has only an entry of the list', { entry: entry('t1') }],
  ])('a damaged note that %s is no version to go back to', (_what, note) => {
    write(path.join(BACKUPS, 'm.previous.json'), JSON.stringify(note));
    expect(previousVersionOf('m')).toBeNull();
  });

  it('with none kept, dropping it says nothing', () => {
    dropPreviousVersion('m');
    expect(lines).toEqual([]);
  });

  it('a copy that was deleted by hand is dropped without a word', () => {
    const dir = copyOf('m-1');
    keepPreviousVersion('m', dir, entry('t1'), 't2');
    fs.rmSync(dir, { recursive: true });
    dropPreviousVersion('m');
    expect(lines).toEqual([]);
    expect(previousVersionOf('m')).toBeNull();
  });

  it('a copy that cannot be deleted is said, and stays the version to go back to', () => {
    const dir = copyOf('m-1');
    keepPreviousVersion('m', dir, entry('t1'), 't2');
    failing('rmSync', dir, 'EBUSY');
    dropPreviousVersion('m');
    expect(lines).toEqual(['[AppStoreManager] The copy of the version of m from before its update could not be deleted (EBUSY); its next update or reload tries again']);
    expect(previousVersionOf('m')).toMatchObject({ dir });
  });

  it('a copy of another install of the module gives way to the one of this update', () => {
    const [first, second] = [copyOf('m-1'), copyOf('m-2')];
    keepPreviousVersion('m', first, entry('t1'), 't2');
    keepPreviousVersion('m', second, entry('t5'), 't6');
    expect(previousVersionOf('m')).toMatchObject({ dir: second, replacedBy: 't6', entry: { installedAt: 't5' } });
    expect(fs.existsSync(first)).toBe(false);
    expect(fs.existsSync(second)).toBe(true);
  });

  it.each([
    ['one millisecond before the process began', 3_599_999, 3_600, false],
    ['at the moment the process began', 3_600_000, 3_600, true],
    ['while the process was starting', 3_660_000, 3_600, true],
  ])('a module that loaded at the start, updated %s: whether the version from before is kept', (_when, updatedAt, uptime, kept) => {
    const now = vi.spyOn(Date, 'now').mockReturnValue(updatedAt);
    vi.spyOn(process, 'uptime').mockReturnValue(uptime);
    keepPreviousVersion('m', copyOf('m-1'), entry('t1'), 't2');
    now.mockReturnValue(3_600_000 + uptime * 1000);
    loadedAtStart('m');
    expect(previousVersionOf('m') !== null).toBe(kept);
  });
});
