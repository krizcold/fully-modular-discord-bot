import { spawn, spawnSync, type ChildProcess } from 'child_process';
import { once } from 'events';
import { createRequire, syncBuiltinESMExports } from 'module';
import fs from 'fs';
import path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// NB136: the lock file of the backups as rollback.js takes it. Two rollbacks never replace files at once, a rollback that
// was cut holds it no longer, and no backup is removed while one is restored. The panel's side is in
// nb104-rollbackUnderWay.test.ts.

import { takeAutoSnapshot } from '../../src/utils/autoSnapshot';
import { takeBackupsLock } from '../../src/utils/backupsLock';
import { dataPath } from '../../src/utils/dataRoot';
import { quiet } from '../helpers/nb10Rig';

const require = createRequire(import.meta.url);
const helper = require.resolve('../helpers/appRoot.cjs');
const script = require.resolve('../../rollback.js');
const { useAppRoot } = require(helper) as { useAppRoot: (root: string) => () => void };
const rollbackJs = require(script) as { main: (args: string[]) => number };

const appRoot = dataPath('app');
const custom = path.join(appRoot, 'custom');
const backups = dataPath('backups');
const lockFile = path.join(backups, '.rollback.lock');
const guardFile = `${lockFile}.takeover`;
let restoreFs: () => void;
let running: ChildProcess | null = null;

function write(file: string, text: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
}

const errors = () => vi.mocked(console.error).mock.calls.map(call => String(call[0]));
const names = () => fs.readdirSync(backups).filter(name => name.startsWith('backup-')).sort();
const live = () => Object.fromEntries(fs.readdirSync(custom).sort().map(name => [name, fs.readFileSync(path.join(custom, name), 'utf8')]));
const heldBy = (pid: number, role = 'rollback', start: string | null = null) => fs.writeFileSync(lockFile, JSON.stringify({ pid, start, role, at: 1 }));
const aged = (file: string, ms: number) => fs.utimesSync(file, new Date(Date.now() - ms), new Date(Date.now() - ms));

const OLD = { 'a.txt': 'old a', 'b.txt': 'old b' };
const NEW = { 'a.txt': 'new a', 'b.txt': 'new b' };
const COMMANDS: Array<[string, string[], string]> = [
  ['rollback', ['rollback', 'backup-1'], 'no file was changed'],
  ['cleanup --yes', ['cleanup', '1', '--yes'], 'no backup was removed'],
  ['create', ['create'], 'no snapshot was created'],
];

/** rollback.js in a process of its own; `before` runs in it first. */
function start(before: string): ChildProcess {
  const code = `const fs = require('fs'); ${before}; process.exitCode = require(${JSON.stringify(script)}).main(['rollback', 'backup-1']);`;
  return spawn(process.execPath, ['-r', helper, '-e', code], { env: { ...process.env, SMDB_TEST_APP_ROOT: appRoot }, stdio: ['ignore', 'pipe', 'inherit'] });
}

beforeEach(() => {
  quiet();
  delete process.env.DATA_BACKEND;
  for (const dir of [appRoot, backups, dataPath('appstore-modules')]) fs.rmSync(dir, { recursive: true, force: true });
  for (const [name, text] of Object.entries(OLD)) write(path.join(custom, name), text);
  for (const [name, text] of Object.entries(NEW)) write(path.join(backups, 'backup-1', 'custom', name), text);
  write(path.join(backups, 'backup-2', 'custom', 'c.txt'), 'c');
  for (const timestamp of [1, 2]) write(path.join(backups, `backup-${timestamp}`, 'metadata.json'), JSON.stringify({ timestamp }));
  restoreFs = useAppRoot(appRoot);
});

afterEach(() => {
  running?.kill('SIGKILL');
  running = null;
  vi.restoreAllMocks();
  restoreFs();
  syncBuiltinESMExports();
});

/** Nothing of the command happened: the files, the backups and the lock file are as they were. */
function refusedWith(args: string[], text: string): void {
  const before = { live: live(), names: names(), lock: fs.statSync(lockFile, { throwIfNoEntry: false })?.isFile() ? fs.readFileSync(lockFile, 'utf8') : null };
  expect(rollbackJs.main(args)).toBe(1);
  expect(errors()).toEqual([`[Rollback] Refused: ${text}`]);
  expect({ live: live(), names: names(), lock: fs.statSync(lockFile, { throwIfNoEntry: false })?.isFile() ? fs.readFileSync(lockFile, 'utf8') : null }).toEqual(before);
}

describe.each(COMMANDS)('%s', (_command, args, undone) => {
  it.each([
    ['rollback', `Another rollback is running (process ${process.ppid})`],
    ['backup', `A backup of the bot's files is being created or deleted (process ${process.ppid})`],
  ])('is refused while a process that lives holds the lock (%s), and names it', (role, words) => {
    heldBy(process.ppid, role);
    refusedWith(args, `${words}, so ${undone}. Try again once it has ended.`);
  });

  it('goes on after a holder that ended, and frees the lock', () => {
    heldBy(spawnSync(process.execPath, ['-e', '0']).pid);
    expect(rollbackJs.main(args)).toBe(0);
    expect(fs.readdirSync(backups).filter(name => name.startsWith('.'))).toEqual([]);
  });

  it('is refused by a lock file with no holder in it, until that file is 10 s old', () => {
    fs.writeFileSync(lockFile, '');
    aged(lockFile, 5_000);
    refusedWith(args, `Another rollback or change of the backups may be beginning, so ${undone}. Try again once it has ended.`);
    aged(lockFile, 11_000);
    expect(rollbackJs.main(args)).toBe(0);
  });

  it('is refused by a lock file that cannot be read, and says so', () => {
    fs.mkdirSync(lockFile);
    refusedWith(args, `can't confirm that no other rollback runs: ${lockFile} could not be read (EISDIR), so ${undone}. Correct that, then try again.`);
  });

  it.each(['EACCES', 'ENOSPC'])('with a lock file that cannot be written (%s): refused, except the removal of backups on a full disk', code => {
    const real = fs.openSync.bind(fs);
    vi.spyOn(fs, 'openSync').mockImplementation(((...given: Parameters<typeof real>) => {
      if (given[0] === lockFile) throw Object.assign(new Error(code), { code });
      return real(...given);
    }) as typeof fs.openSync);
    if (code === 'ENOSPC' && args[0] === 'cleanup') {
      expect(rollbackJs.main(args)).toBe(0);
      expect(names()).toEqual(['backup-2']);
    } else {
      refusedWith(args, `${lockFile} could not be written (${code}), so ${undone}. Correct that, then try again.`);
    }
  });
});

it('list, and cleanup without --yes, work beside a rollback', () => {
  heldBy(process.ppid);
  expect(rollbackJs.main(['list'])).toBe(0);
  expect(rollbackJs.main(['cleanup', '1'])).toBe(0);
  expect(errors()).toEqual([]);
});

it('a stale lock that another process is taking over is left to it; a guard left 5 s ago is removed', () => {
  heldBy(spawnSync(process.execPath, ['-e', '0']).pid);
  fs.writeFileSync(guardFile, '');
  refusedWith(['rollback', 'backup-1'], 'Another rollback or change of the backups may be beginning, so no file was changed. Try again once it has ended.');
  aged(guardFile, 6_000);
  expect(rollbackJs.main(['rollback', 'backup-1'])).toBe(0);
  expect(live()).toEqual(NEW);
});

it('a process id used again after a restart of the container is not the holder; the same start is, and both sides write it alike', async () => {
  // A copy of its own: the module keeps the first boot id it reads, and the one below is made up.
  vi.resetModules();
  const { processStart } = await import('../../src/bot/internalSetup/utils/processLock');
  const real = fs.readFileSync.bind(fs) as any;
  const fields = Array.from({ length: 30 }, (_, i) => String(i));
  vi.spyOn(fs, 'readFileSync').mockImplementation(((file: any, options: any) => {
    if (file === '/proc/sys/kernel/random/boot_id') return 'boot-1\n';
    if (/^\/proc\/\d+\/stat$/.test(String(file))) return `1 (a (b) c) ${fields.join(' ')}`;
    return real(file, options);
  }) as any);
  syncBuiltinESMExports();
  const same = processStart.startOf(process.ppid);
  expect(same).toBe('boot-1:19');
  heldBy(process.ppid, 'rollback', same);
  refusedWith(['rollback', 'backup-1'], `Another rollback is running (process ${process.ppid}), so no file was changed. Try again once it has ended.`);

  heldBy(process.ppid, 'rollback', 'boot-1:7');
  const texts: string[] = [];
  const copy = fs.copyFileSync.bind(fs);
  vi.spyOn(fs, 'copyFileSync').mockImplementation((...given) => { texts.push(real(lockFile, 'utf8')); copy(...given); });
  expect(rollbackJs.main(['rollback', 'backup-1'])).toBe(0);
  expect(live()).toEqual(NEW);
  expect(JSON.parse(texts[0])).toEqual({ pid: process.pid, start: same, role: 'rollback', at: expect.any(Number) });
});

it('two rollbacks at once: the second changes nothing and the first ends whole; meanwhile the panel is refused too', async () => {
  const gate = dataPath('go-on');
  fs.rmSync(gate, { force: true });
  running = start(`const copy = fs.copyFileSync; fs.copyFileSync = (...a) => { process.stdout.write('copying\\n'); while (!fs.existsSync(${JSON.stringify(gate)})) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20); copy(...a); }`);
  const ended = once(running, 'exit');
  let printed = '';
  running.stdout!.on('data', data => { printed += data; });
  await vi.waitFor(() => expect(printed).toContain('copying'), { timeout: 20_000, interval: 10 });
  refusedWith(['rollback', 'backup-2'], `Another rollback is running (process ${running.pid}), so no file was changed. Try again once it has ended.`);
  expect(takeBackupsLock('rollback')).toEqual({ taken: false, held: 'Another rollback is running' });
  fs.writeFileSync(gate, '');
  expect((await ended)[0]).toBe(0);
  expect(live()).toEqual(NEW);
  const lock = takeBackupsLock('rollback');
  expect(lock.taken).toBe(true);
  if (lock.taken) lock.release();
});

it('a rollback killed between two files: its lock stops no later one, which ends whole', async () => {
  running = start("let n = 0; const copy = fs.copyFileSync; fs.copyFileSync = (...a) => { if (++n === 2) { process.kill(process.pid, 'SIGKILL'); Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0); } copy(...a); }");
  running.stdout!.resume();
  await once(running, 'exit');
  expect(fs.existsSync(lockFile)).toBe(true);
  expect(live()).toMatchObject({ 'a.txt': 'new a', 'b.txt': 'old b' });
  expect(rollbackJs.main(['rollback', 'backup-1'])).toBe(0);
  expect(live()).toEqual(NEW);
  expect(fs.existsSync(lockFile)).toBe(false);
});

describe("the lock as the bot's own code takes it", () => {
  const noWrite = (code: string) => {
    const real = fs.openSync.bind(fs);
    vi.spyOn(fs, 'openSync').mockImplementation(((...given: Parameters<typeof real>) => {
      if (given[0] === lockFile) throw Object.assign(new Error(code), { code });
      return real(...given);
    }) as typeof fs.openSync);
    syncBuiltinESMExports();
  };

  it('a lock file with no holder in it: another change may be beginning', () => {
    fs.writeFileSync(lockFile, '');
    expect(takeBackupsLock('backup')).toEqual({ taken: false, held: 'Another rollback or change of the backups may be beginning' });
  });

  it.each([['ENOSPC', true], ['EDQUOT', true], ['EACCES', false]])('a lock file that cannot be written (%s): full %s', (code, full) => {
    noWrite(code);
    expect(takeBackupsLock('backup')).toEqual({ taken: false, failed: `/data/backups/.rollback.lock could not be written (${code})`, full });
  });

  it('a backups folder that cannot be made is named by its error code', () => {
    vi.spyOn(fs, 'mkdirSync').mockImplementation(() => { throw Object.assign(new Error('ENOSPC: no space left on device, mkdir'), { code: 'ENOSPC' }); });
    syncBuiltinESMExports();
    expect(takeBackupsLock('backup')).toEqual({ taken: false, failed: '/data/backups/.rollback.lock could not be written (ENOSPC)', full: true });
  });

  it('a lock file that cannot be read is no full disk', () => {
    fs.mkdirSync(lockFile);
    expect(takeBackupsLock('backup')).toEqual({ taken: false, failed: "can't confirm that no other rollback runs: /data/backups/.rollback.lock could not be read (EISDIR)", full: false });
  });

  it('a release called twice gives up one hold only, and a release that worked logs nothing', () => {
    const outer = takeBackupsLock('rollback');
    const inner = takeBackupsLock('backup');
    if (!outer.taken || !inner.taken) throw new Error('the lock was not taken');
    inner.release();
    inner.release();
    expect(JSON.parse(fs.readFileSync(lockFile, 'utf8'))).toMatchObject({ pid: process.pid, role: 'rollback' });
    outer.release();
    expect(fs.existsSync(lockFile)).toBe(false);
    expect(errors()).toEqual([]);
  });
});

it('a rollback that fails frees the lock', () => {
  vi.spyOn(fs, 'copyFileSync').mockImplementation(() => { throw new Error('the disk is full'); });
  expect(rollbackJs.main(['rollback', 'backup-1'])).toBe(1);
  expect(fs.existsSync(lockFile)).toBe(false);
});

describe('a backup whose creation did not end', () => {
  const half = path.join(backups, 'backup-3');

  beforeEach(() => write(path.join(half, 'custom', 'a.txt'), 'half'));

  it('is not the latest one: a rollback with no name restores the newest whole backup', () => {
    expect(rollbackJs.main(['rollback'])).toBe(0);
    expect(live()).toEqual({ 'c.txt': 'c' });
  });

  it('is refused by its name, and no live file is lost', () => {
    refusedWith(['rollback', 'backup-3'], `Backup is not complete (missing metadata.json, which is written once every file is copied): ${half}. No file was changed. Choose another backup (see: node rollback.js list)`);
  });

  it('does not count as one of the backups that cleanup keeps', () => {
    expect(rollbackJs.main(['cleanup', '2'])).toBe(0);
    expect(names()).toEqual(['backup-1', 'backup-2', 'backup-3']);
    expect(vi.mocked(console.log).mock.calls.map(c => c[0])).toEqual(["These snapshots did not end, so they restore nothing; they would be removed:", '  backup-3', 'Nothing removed. Run again with --yes to remove them.']);
  });

  it('may still be in the making while another process holds the lock: cleanup says so, and with --yes it removes nothing', () => {
    heldBy(process.ppid, 'backup');
    const SAID = ['The backups may be in use now, so one of these snapshots may still be in the making. One that did not end restores nothing; they would be removed:', '  backup-3'];
    expect(rollbackJs.main(['cleanup', '2'])).toBe(0);
    expect(vi.mocked(console.log).mock.calls.map(c => c[0])).toEqual([...SAID, 'Nothing removed. Run again with --yes to remove them.']);
    vi.mocked(console.log).mockClear();
    expect(rollbackJs.main(['cleanup', '2', '--yes'])).toBe(1);
    expect(vi.mocked(console.log).mock.calls.map(c => c[0])).toEqual(SAID);
    expect(names()).toEqual(['backup-1', 'backup-2', 'backup-3']);
  });

  it('a snapshot that ends while cleanup looks is not called one that did not end', () => {
    heldBy(process.ppid, 'backup');
    const list = fs.readdirSync.bind(fs);
    vi.spyOn(fs, 'readdirSync').mockImplementation(((...given: Parameters<typeof list>) => {
      fs.rmSync(lockFile, { force: true });
      return list(...given);
    }) as typeof fs.readdirSync);
    syncBuiltinESMExports();
    expect(rollbackJs.main(['cleanup', '2'])).toBe(0);
    expect(vi.mocked(console.log).mock.calls[0][0]).toMatch(/^The backups may be in use now, so one of these snapshots may still be in the making\./);
  });

  it('a snapshot begun while cleanup looks is not called one that did not end', () => {
    const list = fs.readdirSync.bind(fs);
    vi.spyOn(fs, 'readdirSync').mockImplementation(((...given: Parameters<typeof list>) => {
      if (!fs.existsSync(lockFile)) heldBy(process.ppid, 'backup');
      return list(...given);
    }) as typeof fs.readdirSync);
    syncBuiltinESMExports();
    expect(rollbackJs.main(['cleanup', '2', '--yes'])).toBe(1);
    expect(vi.mocked(console.log).mock.calls[0][0]).toMatch(/^The backups may be in use now, .* they would be removed:$/);
    expect(names()).toEqual(['backup-1', 'backup-2', 'backup-3']);
  });

  it('a lock that cannot be read: cleanup --yes does not say that anything will be removed, and removes nothing', () => {
    heldBy(process.ppid, 'backup');
    const read = fs.readFileSync.bind(fs);
    vi.spyOn(fs, 'readFileSync').mockImplementation(((...given: Parameters<typeof read>) => {
      if (given[0] === lockFile) throw Object.assign(new Error('EACCES'), { code: 'EACCES' });
      return read(...given);
    }) as typeof fs.readFileSync);
    syncBuiltinESMExports();
    expect(rollbackJs.main(['cleanup', '1', '--yes'])).toBe(1);
    expect(vi.mocked(console.log).mock.calls.map(c => c[0]).join('\n')).not.toContain('will be removed');
    expect(vi.mocked(console.log).mock.calls.map(c => c[0]).join('\n')).not.toContain('These snapshots did not end');
    expect(names()).toEqual(['backup-1', 'backup-2', 'backup-3']);
  });

  it('is removed by cleanup --yes, also when nothing but its empty folder was made', () => {
    fs.mkdirSync(path.join(backups, 'backup-4'));
    expect(rollbackJs.main(['cleanup', '2', '--yes'])).toBe(0);
    expect(names()).toEqual(['backup-1', 'backup-2']);
    expect(fs.existsSync(lockFile)).toBe(false);
  });

  it('is left by none: a create that fails removes what it made', () => {
    const before = names();
    vi.spyOn(fs, 'copyFileSync').mockImplementation(() => { throw new Error('the disk is full'); });
    syncBuiltinESMExports();
    expect(() => rollbackJs.main(['create'])).toThrow('the disk is full');
    expect(names()).toEqual(before);
    expect(fs.existsSync(lockFile)).toBe(false);
  });
});

describe('cleanup --yes that began on a full disk, with no room for the lock file', () => {
  /** The first `times` tries to write the lock file find no room; `after` runs once backup-3 is removed. */
  function fullDisk(times: number, after: () => void = () => undefined): string[] {
    let tries = 0;
    const open = fs.openSync.bind(fs);
    vi.spyOn(fs, 'openSync').mockImplementation(((...given: Parameters<typeof open>) => {
      if (given[0] === lockFile && ++tries <= times) throw Object.assign(new Error('ENOSPC'), { code: 'ENOSPC' });
      return open(...given);
    }) as typeof fs.openSync);
    const removals: string[] = [];
    const rm = fs.rmSync.bind(fs);
    vi.spyOn(fs, 'rmSync').mockImplementation((target, options) => {
      const name = path.basename(String(target));
      if (name.startsWith('backup-')) removals.push(`${name} ${fs.existsSync(lockFile) ? 'locked' : 'unlocked'}`);
      rm(target, options);
      if (name === 'backup-3') after();
    });
    return removals;
  }

  beforeEach(() => {
    for (const timestamp of [3, 4]) {
      write(path.join(backups, `backup-${timestamp}`, 'custom', 'a.txt'), 'a');
      write(path.join(backups, `backup-${timestamp}`, 'metadata.json'), JSON.stringify({ timestamp }));
    }
  });

  it('stops at a rollback that began once there was room, and removes no further backup', () => {
    const removals = fullDisk(1, () => heldBy(process.ppid));
    expect(rollbackJs.main(['cleanup', '1', '--yes'])).toBe(1);
    expect(removals).toEqual(['backup-3 unlocked']);
    expect(names()).toEqual(['backup-1', 'backup-2', 'backup-4']);
    expect(errors()).toEqual([`[Rollback] Refused: Another rollback is running (process ${process.ppid}), so backup-2 and any older backup were not removed. Try again once it has ended.`]);
    expect(JSON.parse(fs.readFileSync(lockFile, 'utf8')).pid).toBe(process.ppid);
  });

  it('takes the lock as soon as there is room, and frees it at the end', () => {
    const removals = fullDisk(1);
    expect(rollbackJs.main(['cleanup', '1', '--yes'])).toBe(0);
    expect(removals).toEqual(['backup-3 unlocked', 'backup-2 locked', 'backup-1 locked']);
    expect(fs.existsSync(lockFile)).toBe(false);
  });

  it('goes on without it while the disk stays full', () => {
    fullDisk(Infinity);
    expect(rollbackJs.main(['cleanup', '1', '--yes'])).toBe(0);
    expect(names()).toEqual(['backup-4']);
  });
});

describe('the automatic backups', () => {
  const autos = () => names().filter(name => /^backup-1\d$/.test(name));

  beforeEach(() => {
    for (let i = 11; i <= 16; i++) write(path.join(backups, `backup-${i}`, 'metadata.json'), JSON.stringify({ timestamp: i, type: 'auto' }));
  });

  it('creates and removes none while a rollback by hand runs, and says so', () => {
    heldBy(process.ppid);
    const before = names();
    takeAutoSnapshot('install poll');
    expect(names()).toEqual(before);
    expect(console.warn).toHaveBeenCalledWith('[AutoSnapshot] Another rollback is running, so no snapshot was created before install poll (continuing anyway)');
  });

  it('holds the lock while it copies: a rollback by hand is refused, and every live file stays', () => {
    const copy = fs.copyFileSync.bind(fs);
    const answers: Array<{ status: number | null; stderr: string }> = [];
    vi.spyOn(fs, 'copyFileSync').mockImplementation((...given) => {
      if (answers.length === 0) {
        const { status, stderr } = spawnSync(process.execPath, ['-r', helper, '-e', `process.exitCode = require(${JSON.stringify(script)}).main(['rollback'])`], { env: { ...process.env, SMDB_TEST_APP_ROOT: appRoot }, encoding: 'utf8' });
        answers.push({ status, stderr });
      }
      copy(...given);
    });
    syncBuiltinESMExports();
    takeAutoSnapshot('install poll');
    expect(answers).toEqual([{ status: 1, stderr: `[Rollback] Refused: A backup of the bot's files is being created or deleted (process ${process.pid}), so no file was changed. Try again once it has ended.\n` }]);
    expect(live()).toEqual(OLD);
    expect(fs.existsSync(lockFile)).toBe(false);
  });

  it('a snapshot that fails removes its folder and frees the lock', () => {
    const before = names();
    vi.spyOn(fs, 'copyFileSync').mockImplementation(() => { throw new Error('the disk is full'); });
    syncBuiltinESMExports();
    takeAutoSnapshot('install poll');
    expect(console.error).toHaveBeenCalledWith('[AutoSnapshot] Failed to create snapshot (continuing anyway):', expect.any(Error));
    expect(names()).toEqual(before);
    expect(fs.existsSync(lockFile)).toBe(false);
  });

  it('keeps the newest five otherwise, the new one among them, and frees the lock', () => {
    takeAutoSnapshot('install poll');
    expect(autos()).toEqual(['backup-13', 'backup-14', 'backup-15', 'backup-16']);
    expect(fs.existsSync(lockFile)).toBe(false);
  });
});
