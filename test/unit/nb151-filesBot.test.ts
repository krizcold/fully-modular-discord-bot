import fs from 'fs';
import path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// NB151 on a bot that keeps its data in files: an update is offered and applied when the repository's files of a module
// or its version number are others than the installed ones. The real App Store manager, updater and reloader; the
// compile copies the build folder to dist, also with type errors, as tsc does here. The module loader is the real one, but
// it requires the command files, as the bot's own build does; one that throws is recorded, and the load goes on.

const h = vi.hoisted(() => ({
  modules: new Map<string, any>(),
  onDiscord: [] as Array<{ id: string; name: string; type: number }>,
  compiles: 0,
  /** What each next compile ends with, with no diagnostic; null for one that runs. */
  cut: [] as Array<Error | null>,
  /** Files under dist that the next compile cannot write. */
  unwritten: [] as string[],
  onCompile: null as null | (() => void),
  /** Why the loader refuses a version, or null. */
  refuse: null as null | ((version: string) => string | null),
  /** What each next registration of the commands at Discord fails with; null for one that works. */
  registrations: [] as Array<Error | null>,
}));

vi.mock('child_process', async orig => {
  const real = await orig<any>();
  const fsReal = await vi.importActual<any>('fs');
  const root = process.env.DATA_DIR as string;
  const execSync = (cmd: string, opts: any = {}) => {
    if (cmd.startsWith('git rev-parse HEAD')) return Buffer.from(fsReal.readFileSync(path.join(opts.cwd, '.git', 'HEAD_HASH'), 'utf8'));
    if (cmd.startsWith('git remote set-url') || cmd.startsWith('git fetch')) return Buffer.from('');
    throw new Error(`unexpected command in test: ${cmd.split(' ').slice(0, 2).join(' ')}`);
  };
  const exec = (command: string, _options: unknown, callback: (error: Error | null, stdout?: string, stderr?: string) => void) => {
    if (!command.includes('tsc')) return callback(null, '', '');
    h.compiles += 1;
    h.onCompile?.();
    const cut = h.cut.shift();
    if (cut) return callback(cut);
    fsReal.cpSync(path.join(root, 'nb151-build'), path.join(root, 'nb151-dist'), { recursive: true });
    const modules = path.join(root, 'nb151-build', 'bot', 'modules');
    const wrong = fsReal.readdirSync(modules).filter((name: string) => fsReal.existsSync(path.join(modules, name, 'wrong.ts')));
    const unwritten = h.unwritten.splice(0).map(file => `error TS5033: Could not write file 'dist/${file}': ENOSPC.`);
    if (wrong.length + unwritten.length === 0) return callback(null, '', '');
    const lines = wrong.map((name: string) => `src/bot/modules/${name}/wrong.ts(3,1): error TS2322: ${name} is wrong.`);
    lines.push(...unwritten);
    callback(Object.assign(new Error('Command failed: tsc'), { code: 2, stdout: lines.join('\n'), stderr: '' }));
  };
  const { asExecFile, asSpawn } = await import('../helpers/gitMock');
  const execFileSync = asExecFile(execSync);
  const spawn = asSpawn(execSync, real.spawn);
  return { ...real, exec, execFileSync, spawn, default: { ...real, exec, execFileSync, spawn } };
});
vi.mock('../../src/utils/autoSnapshot', () => ({ takeAutoSnapshot: () => undefined }));
vi.mock('../../src/bot/internalSetup/utils/pathHelpers', async orig => {
  const real = await orig<any>();
  const root = process.env.DATA_DIR as string;
  const dist = path.join(root, 'nb151-dist', 'bot', 'modules');
  return {
    ...real,
    getModulesDir: () => dist,
    getSourceModulesDir: () => path.join(root, 'appstore-modules'),
    getBuildModulesDir: () => path.join(root, 'nb151-build', 'bot', 'modules'),
    getModulesDevDir: () => path.join(root, 'modulesDev'),
    getBuildRoot: () => path.join(root, 'nb151-no-build-root'),
    findModuleManifests: () => (fs.existsSync(dist) ? fs.readdirSync(dist).map(name => path.join(dist, name, 'module.json')) : []),
  };
});
vi.mock('../../src/bot/internalSetup/utils/moduleRegistry', () => ({
  getModuleRegistry: () => ({
    getModule: (name: string) => h.modules.get(name),
    getAllModules: () => [...h.modules.values()],
    register: (module: any) => { h.modules.set(module.manifest.name, module); },
    unloadModule: async (name: string) => h.modules.delete(name),
  }),
}));
vi.mock('../../src/bot/internalSetup/utils/moduleLoader', async orig => {
  const real = await orig<any>();
  const { createRequire } = await import('module');
  const { recordLoadFailure } = await import('../../src/bot/internalSetup/utils/loadFailures');
  return {
    ...real,
    hotLoadRefusal: (manifest: any) => h.refuse?.(manifest.version) ?? null,
    ModuleLoader: class extends real.ModuleLoader {
      validateManifest() {
        return { valid: true, errors: [], warnings: [] };
      }
      async loadCommands(dir: string, notLoaded: (file: string, error: unknown) => void) {
        const load = createRequire(path.join(dir, 'module.json'));
        const commands: any[] = [];
        for (const name of fs.readdirSync(dir)) {
          const file = path.join(dir, name);
          for (const id of Object.keys(load.cache)) if (id.startsWith(dir)) delete load.cache[id];
          try {
            commands.push(load(file));
          } catch (error) {
            notLoaded(file, error);
            recordLoadFailure(file);
          }
        }
        return commands;
      }
    },
  };
});
vi.mock('../../src/bot/internalSetup/utils/moduleEventManager', () => ({ getModuleEventManager: () => ({ registerListener: () => undefined }) }));
vi.mock('../../src/bot/internalSetup/utils/panelManager', () => ({ getPanelManager: () => ({ registerPanel: () => undefined }) }));
vi.mock('../../src/bot/internalSetup/utils/ipcToggleHandler', () => ({ applyComponentToggleState: async () => undefined }));
vi.mock('../../src/bot/internalSetup/utils/commandUtils', () => ({
  reRegisterSlashCommands: async () => {
    const error = h.registrations.shift();
    if (error) throw error;
  },
}));
vi.mock('../../src/bot/internalSetup/utils/getLocalCommands', () => ({ default: () => [...h.modules.values()].flatMap(m => m.commands) }));
vi.mock('../../src/bot/internalSetup/events/clientReady/registerCommands', () => ({ skipCommand: () => false }));
vi.mock('../../src/bot/internalSetup/utils/settings/settingsDiscovery', () => ({ clearSchemaCache: () => undefined, getModulesWithSettings: () => [] }));
vi.mock('../../src/bot/internalSetup/utils/settings/settingsPanelFactory', () => ({ createAllSettingsPanels: () => [] }));
vi.mock('../../src/bot/internalSetup/utils/clientApplication', () => ({
  resolveClientApplication: async () => ({
    commands: { fetch: async () => h.onDiscord, delete: async (id: string) => { h.onDiscord = h.onDiscord.filter(c => c.id !== id); } },
  }),
}));

import { dataPath } from '../../src/utils/dataRoot';
import { getAppStoreManager } from '../../src/bot/internalSetup/utils/appStoreManager';
import { reloadModule, reloadModules } from '../../src/bot/internalSetup/utils/moduleReloader';
import { startModuleAutoUpdater, stopModuleAutoUpdater } from '../../src/bot/internalSetup/utils/moduleAutoUpdater';
import { triggerAllModuleUpdates, triggerModuleUpdate } from '../../src/updater';
import { WAIT_MS } from '../helpers/time.mjs';
import { ModuleLoader } from '../../src/bot/internalSetup/utils/moduleLoader';
import { setStoppedServingHook, STOPPED_SERVING_TEXT } from '../../src/bot/internalSetup/utils/servingGate';

const STORE = dataPath('global', 'appstore');
const INSTALLED = path.join(STORE, 'installed.json');
const CLONE = path.join(STORE, 'cache', 'official-modules');
const SOURCE = path.join(dataPath('appstore-modules'), 'pat');
const A = 'b111216'.padEnd(40, '0');
const B = '5c81bf7'.padEnd(40, '0');
const command = (name: string, says: string) => `module.exports = { name: '${name}', description: 'd', says: '${says}' };\n`;
const filesOf = (version: string, says: string, ...commands: string[]): Record<string, string> => ({
  'module.json': JSON.stringify({ name: 'pat', displayName: 'Pat', version }),
  ...Object.fromEntries(commands.map(name => [`commands/${name}.js`, command(name, says)])),
});
const OLD = filesOf('1.0.0', 'old', 'pat', 'unpat');

/** What a module keeps on the bot outside its own files: its data, its settings, its switched-off parts and its keys. */
const KEPT: Record<string, string> = {
  'global/pat/stats.json': '{"pats":7}',
  '123/pat/counts.json': '{"u1":3}',
  'global/settings/pat.json': '{"gif":"soft"}',
  'global/appstore/component-config.json': '{"pat:command:unpat":false}',
  'global/appstore/credentials/pat.json': '{"KEY":"made-up"}',
};

function write(file: string, text: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
}
function treeOf(dir: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const e of fs.readdirSync(dir, { recursive: true, withFileTypes: true })) {
    const full = path.join(e.parentPath, e.name);
    if (e.isFile()) out[path.relative(dir, full).split(path.sep).join('/')] = fs.readFileSync(full, 'utf8');
  }
  return out;
}
function push(files: Record<string, string>, head: string, module = 'pat'): void {
  fs.rmSync(path.join(CLONE, 'Modules', module), { recursive: true, force: true });
  for (const [rel, text] of Object.entries(files)) write(path.join(CLONE, 'Modules', module, ...rel.split('/')), text);
  write(path.join(CLONE, '.git', 'HEAD_HASH'), head);
}
const entry = (module = 'pat') => JSON.parse(fs.readFileSync(INSTALLED, 'utf8')).modules[module];
const running = (module = 'pat') => h.modules.get(module).commands.map((c: any) => `${c.name} ${c.says}`);
const kept = () => Object.fromEntries(Object.keys(KEPT).map(rel => [rel, fs.readFileSync(dataPath(...rel.split('/')), 'utf8')]));

let lines: string[];
beforeEach(async () => {
  lines = [];
  for (const level of ['log', 'warn', 'error'] as const) vi.spyOn(console, level).mockImplementation((...args: unknown[]) => { lines.push(args.map(String).join(' ')); });
  for (const dir of ['global', '123', 'appstore-modules', 'nb151-build', 'nb151-dist']) fs.rmSync(dataPath(dir), { recursive: true, force: true });
  h.modules.clear();
  h.cut = [];
  h.unwritten = [];
  h.onCompile = null;
  h.refuse = null;
  h.registrations = [];
  h.onDiscord = ['pat', 'unpat'].map(name => ({ id: name, name, type: 1 }));
  for (const [rel, text] of Object.entries(KEPT)) write(dataPath(...rel.split('/')), text);
  push(OLD, A);
  await getAppStoreManager().installModule('pat', 'official-modules');
  await reloadModules({} as any, ['pat']);
  expect(running()).toEqual(['pat old', 'unpat old']);
});
afterEach(() => {
  setStoppedServingHook(null);
  vi.restoreAllMocks();
  for (const dir of ['123', 'appstore-modules', 'nb151-build', 'nb151-dist']) fs.rmSync(dataPath(dir), { recursive: true, force: true });
});

const WAYS = [
  ['the update of all modules', async () => (await triggerAllModuleUpdates()).updated[0]],
  ['the update of one module', () => triggerModuleUpdate('pat')],
] as const;

describe.each(WAYS)('%s', (_way, update) => {
  it.each([
    ['other files under the same number', filesOf('1.0.0', 'new', 'pat'), '1.0.0 (b111216 to 5c81bf7)'],
    ['a lower number', filesOf('0.9.0', 'new', 'pat'), undefined],
  ])('%s: offered, replaced, loaded, the dropped command gone, the data kept, and nothing offered after it', async (_what, files, change) => {
    push(files, B);
    const { version } = JSON.parse(files['module.json']);
    const check = await getAppStoreManager().checkAllModulesForUpdates();
    expect(check).toMatchObject({ updatesAvailable: 1, updates: [{ hasUpdate: true, installedVersion: '1.0.0', availableVersion: version, installedCommit: 'b111216', availableCommit: '5c81bf7' }] });
    expect(check.updates[0].change).toBe(change);
    const result = await update();
    expect(result).toMatchObject({ moduleName: 'pat', oldVersion: '1.0.0', newVersion: version });
    expect(result.change).toBe(change);
    expect(treeOf(SOURCE)).toEqual(files);
    expect(entry()).toMatchObject({ version, commitHash: B });
    expect(await reloadModules({} as any, ['pat'])).toMatchObject({ success: true, reloaded: ['pat'] });
    expect(running()).toEqual(['pat new']);
    expect(h.onDiscord.map(c => c.name)).toEqual(['pat']);
    expect(kept()).toEqual(KEPT);
    expect(await getAppStoreManager().checkAllModulesForUpdates()).toMatchObject({ updatesAvailable: 0, errors: [] });
    expect(lines).toContain(`[AppStoreManager] Updated pat${change ? `: ${change}` : ' from 1.0.0 to 0.9.0'}`);
  });
});

const RELOADS = [
  ['the reload of one module', () => reloadModule({} as any, 'pat').then(r => ({ error: r.error, putBack: r.putBack, success: r.success }))],
  ['the reload of several', () => reloadModules({} as any, ['pat']).then(r => ({ error: r.failed[0]?.error, putBack: r.failed[0]?.putBack, success: r.success }))],
] as const;
const FAILING = { ...filesOf('1.0.0', 'new', 'pat'), 'commands/zap.js': "throw new Error('boom');\n" };
const BACK = 'pat was not updated: its new files did not load (commands/zap.js: boom). The version from before is back and runs.';
const WRONG = { ...filesOf('1.0.0', 'new', 'pat'), 'wrong.ts': 'x' };

describe.each(RELOADS)('new files that do not load, %s', (_way, reload) => {
  it.each([
    ['under the same number', FAILING],
    ['under a higher number', { ...FAILING, 'module.json': filesOf('1.1.0', '')['module.json'] }],
  ])('%s: the files, the whole entry of the list and the commands from before are back, and the update is still offered', async (_what, files) => {
    const before = entry();
    push(files, B);
    expect(await triggerModuleUpdate('pat')).toMatchObject({ success: true });
    expect(entry().commitHash).toBe(B);
    expect(await reload()).toEqual({ success: false, putBack: true, error: BACK });
    expect(treeOf(SOURCE)).toEqual(OLD);
    expect(entry()).toEqual(before);
    expect(running()).toEqual(['pat old', 'unpat old']);
    expect(h.onDiscord.map(c => c.name)).toEqual(['pat', 'unpat']);
    expect(kept()).toEqual(KEPT);
    expect(fs.readdirSync(dataPath('appstore-modules'))).toEqual(['pat']);
    expect(fs.readdirSync(path.join(STORE, 'cache', 'backups'))).toEqual([]);
    expect(await getAppStoreManager().checkAllModulesForUpdates()).toMatchObject({ updatesAvailable: 1, updates: [{ hasUpdate: true, didNotLoad: true }] });
    expect(lines).toContain(`[Reloader] ${BACK}`);

    push(filesOf('1.0.0', 'fixed', 'pat'), 'c0c0c0c'.padEnd(40, '0'));
    expect((await getAppStoreManager().checkModuleForUpdate('pat'))?.didNotLoad).toBeUndefined();
    expect((await triggerAllModuleUpdates()).updated).toHaveLength(1);
    expect(await reload()).toMatchObject({ success: true });
    expect(running()).toEqual(['pat fixed']);
  });

  it('that do not compile: back as well, with the running copy never stopped', async () => {
    push(WRONG, B);
    await triggerModuleUpdate('pat');
    expect(await reload()).toEqual({ success: false, putBack: true, error: BACK.replace('commands/zap.js: boom', 'src/bot/modules/pat/wrong.ts:3 pat is wrong.') });
    expect((await getAppStoreManager().checkModuleForUpdate('pat'))?.didNotLoad).toBe(true);
    expect(treeOf(SOURCE)).toEqual(OLD);
    expect(entry().commitHash).toBe(A);
    expect(running()).toEqual(['pat old', 'unpat old']);
  });

  it('that the operator updates to again: tried again, and back again', async () => {
    push(FAILING, B);
    for (let i = 0; i < 2; i += 1) {
      expect(await triggerModuleUpdate('pat')).toMatchObject({ success: true, change: '1.0.0 (b111216 to 5c81bf7)' });
      expect(await reload()).toMatchObject({ success: false, putBack: true });
      expect(treeOf(SOURCE)).toEqual(OLD);
    }
  });

  it('the version from before does not compile either: told so, its files and entry are in place, and the failed copy does not run on', async () => {
    const before = entry();
    push(FAILING, B);
    await triggerModuleUpdate('pat');
    h.cut = [null, new Error('the disk is full')];
    expect(await reload()).toEqual({ success: false, putBack: true, error: BACK.replace('is back and runs', 'is back, but it did not load either (Compilation failed: the disk is full)') });
    expect(treeOf(SOURCE)).toEqual(OLD);
    expect(entry()).toEqual(before);
    expect(h.modules.has('pat')).toBe(false);
  });

  it('the version from before runs only in part now: the answer names the part', async () => {
    const cause = dataPath('nb151-cause.txt');
    write(cause, '');
    push({ ...OLD, 'commands/pat.js': `require('fs').readFileSync(${JSON.stringify(cause)});\n${OLD['commands/pat.js']}` }, A);
    await triggerModuleUpdate('pat');
    expect(await reload()).toMatchObject({ success: true });
    fs.rmSync(cause);
    push(FAILING, B);
    await triggerModuleUpdate('pat');
    const answer = await reload();
    expect(answer).toMatchObject({ success: false, putBack: true });
    expect(answer.error).toMatch(/is back and runs\. pat runs without a part of it: commands\/pat\.js \(ENOENT/);
    expect(running()).toEqual(['unpat old']);
  });

  it('whose start-up code fails: back as well', async () => {
    push({ ...filesOf('1.0.0', 'new'), 'commands/pat.js': "module.exports = { name: 'pat', initialize: async () => { throw new Error('no start'); } };\n" }, B);
    await triggerModuleUpdate('pat');
    expect(await reload()).toEqual({ success: false, putBack: true, error: BACK.replace('commands/zap.js: boom', 'no start') });
    expect(running()).toEqual(['pat old', 'unpat old']);
  });

  it('a compile that failed for another reason: back, and the timer tries the same files again', async () => {
    const files = filesOf('1.0.0', 'new', 'pat');
    push(files, B);
    await triggerModuleUpdate('pat');
    h.cut = [new Error('the disk is full')];
    expect(await reload()).toEqual({ success: false, putBack: true, error: BACK.replace('commands/zap.js: boom', 'Compilation failed: the disk is full') });
    expect(running()).toEqual(['pat old', 'unpat old']);
    expect((await getAppStoreManager().updateAllModules(true)).updated).toHaveLength(1);
    expect(await reload()).toMatchObject({ success: true });
    expect(treeOf(SOURCE)).toEqual(files);
    expect(running()).toEqual(['pat new']);
  });

  it('type errors only in another module: the update loads, and a reload with no update waiting says that the compile failed', async () => {
    write(path.join(dataPath('nb151-build'), 'bot', 'modules', 'bonk', 'wrong.ts'), 'x');
    push(filesOf('1.0.0', 'new', 'pat'), B);
    await triggerModuleUpdate('pat');
    expect(await reload()).toMatchObject({ success: true });
    expect(running()).toEqual(['pat new']);
    expect(await reload()).toMatchObject({ success: false, putBack: undefined, error: expect.stringContaining('Compilation failed') });
    expect(running()).toEqual(['pat new']);
  });

  it('a command file that failed in the version from before as well: the update stays', async () => {
    push({ ...OLD, 'commands/zap.js': FAILING['commands/zap.js'] }, A);
    await getAppStoreManager().uninstallModule('pat');
    h.modules.clear();
    await getAppStoreManager().installModule('pat', 'official-modules');
    expect(await reload()).toMatchObject({ success: true });
    push(FAILING, B);
    await triggerModuleUpdate('pat');
    expect(await reload()).toMatchObject({ success: true });
    expect(running()).toEqual(['pat new']);
    expect(entry().commitHash).toBe(B);
  });

  it('an event file that does not load: the module runs without it, as after an update on a Postgres bot', async () => {
    push({ ...filesOf('1.0.0', 'new', 'pat'), 'events/ready/on.js': "throw new Error('boom');\n" }, B);
    await triggerModuleUpdate('pat');
    expect(await reload()).toMatchObject({ success: true });
    expect(running()).toEqual(['pat new']);
    expect(lines.some(line => line.startsWith('[Reloader] pat runs without a part of it: events/ready/on.js ('))).toBe(true);
  });

  it('a kept version that belongs to another install of the module: not put back, and the module runs without the file', async () => {
    push(FAILING, B);
    await triggerModuleUpdate('pat');
    write(INSTALLED, JSON.stringify({ modules: { pat: { ...entry(), installedAt: '2026-01-01T00:00:00.000Z' } } }));
    expect(await reload()).toEqual({ success: true, putBack: undefined, error: undefined });
    expect(running()).toEqual(['pat new']);
    expect(treeOf(SOURCE)).toEqual(FAILING);
  });

  it('loaded in part by the start of the bot, then reloaded: back as well', async () => {
    push(FAILING, B);
    await triggerModuleUpdate('pat');
    fs.cpSync(dataPath('nb151-build'), dataPath('nb151-dist'), { recursive: true });
    h.modules.clear();
    await new Promise(resolve => setTimeout(resolve, 5));
    await new ModuleLoader().loadAllModules();
    expect(running()).toEqual(['pat new']);
    expect(await reload()).toEqual({ success: false, putBack: true, error: BACK });
    expect(running()).toEqual(['pat old', 'unpat old']);
  });

  it('NB164: loaded in part by the start of the bot in the millisecond of the update, then reloaded: back as well', async () => {
    push(FAILING, B);
    await triggerModuleUpdate('pat');
    const { at } = JSON.parse(fs.readFileSync(path.join(STORE, 'cache', 'backups', 'pat.previous.json'), 'utf8'));
    fs.cpSync(dataPath('nb151-build'), dataPath('nb151-dist'), { recursive: true });
    h.modules.clear();
    const now = vi.spyOn(Date, 'now').mockReturnValue(at);
    await new ModuleLoader().loadAllModules();
    now.mockRestore();
    expect(running()).toEqual(['pat new']);
    expect(await reload()).toEqual({ success: false, putBack: true, error: BACK });
    expect(running()).toEqual(['pat old', 'unpat old']);
  });

  it('NB164: a folder of kept versions that was deleted by hand: nothing is put back, and the module runs without the file', async () => {
    push(FAILING, B);
    await triggerModuleUpdate('pat');
    fs.rmSync(path.join(STORE, 'cache', 'backups'), { recursive: true });
    expect(await reload()).toEqual({ success: true, putBack: undefined, error: undefined });
    expect(running()).toEqual(['pat new']);
    expect(treeOf(SOURCE)).toEqual(FAILING);
  });

  it.each([
    ['in the same file', FAILING],
    ['in another file', { ...filesOf('1.0.0', 'newer', 'pat'), 'commands/zip.js': "throw new Error('bang');\n" }],
  ])('loaded in part by the start, then updated to a version that fails %s: the last version that loaded whole is back', async (_where, third) => {
    push(FAILING, B);
    await triggerModuleUpdate('pat');
    fs.cpSync(dataPath('nb151-build'), dataPath('nb151-dist'), { recursive: true });
    h.modules.clear();
    await new Promise(resolve => setTimeout(resolve, 5));
    await new ModuleLoader().loadAllModules();
    expect(running()).toEqual(['pat new']);
    push({ ...third, 'notes.txt': 'third' }, 'c'.repeat(40));
    expect(await triggerModuleUpdate('pat')).toMatchObject({ success: true });
    expect(await reload()).toMatchObject({ success: false, putBack: true });
    expect(treeOf(SOURCE)).toEqual(OLD);
    expect(entry().commitHash).toBe(A);
    expect(running()).toEqual(['pat old', 'unpat old']);
    expect(fs.readdirSync(path.join(STORE, 'cache', 'backups'))).toEqual([]);
  });

  const didNotLoad = async () => (await getAppStoreManager().checkModuleForUpdate('pat'))?.didNotLoad;
  const HIGHER = { ...filesOf('1.1.0', 'new', 'pat') };

  it('NB164: a file that failed in the version from before as well, and one that fails only now: back, and the answer names the second', async () => {
    push({ ...OLD, 'commands/zap.js': FAILING['commands/zap.js'] }, A);
    await getAppStoreManager().uninstallModule('pat');
    h.modules.clear();
    await getAppStoreManager().installModule('pat', 'official-modules');
    expect(await reload()).toMatchObject({ success: true });
    push({ ...FAILING, 'commands/zip.js': "throw new Error('bang');\n" }, B);
    await triggerModuleUpdate('pat');
    expect(await reload()).toEqual({ success: false, putBack: true, error: `${BACK.replace('zap.js: boom', 'zip.js: bang')} pat runs without a part of it: commands/zap.js (boom) did not load.` });
    expect(running()).toEqual(['pat old', 'unpat old']);
  });

  it('NB164: two files that fail are both named, and the commands that only the failed version had leave Discord', async () => {
    push({ ...FAILING, 'commands/zip.js': "throw new Error('bang');\n", 'commands/extra.js': command('extra', 'new') }, B);
    await triggerModuleUpdate('pat');
    h.onDiscord.push({ id: 'extra', name: 'extra', type: 1 });
    expect(await reload()).toEqual({ success: false, putBack: true, error: BACK.replace('zap.js: boom', 'zap.js: boom, commands/zip.js: bang') });
    expect(h.onDiscord.map(c => c.name)).toEqual(['pat', 'unpat']);
  });

  it('NB164: a compiled file that could not be written, beside a type error of another module: back, runs, and the files are not marked as not loading', async () => {
    write(path.join(dataPath('nb151-build'), 'bot', 'modules', 'bonk', 'wrong.ts'), 'x');
    push(filesOf('1.0.0', 'new', 'pat'), B);
    await triggerModuleUpdate('pat');
    h.unwritten = ['bot/modules/pat/commands/pat.js'];
    expect(await reload()).toEqual({ success: false, putBack: true, error: BACK.replace('commands/zap.js: boom', 'bot/modules/pat/commands/pat.js could not be written to dist: ENOSPC.') });
    expect(running()).toEqual(['pat old', 'unpat old']);
    expect(await didNotLoad()).toBeUndefined();
  });

  it('NB164: a load that throws: back, and the files are marked as not loading', async () => {
    push({ ...filesOf('1.0.0', 'new', 'pat'), panels: 'not a folder' }, B);
    await triggerModuleUpdate('pat');
    const answer = await reload();
    expect(answer).toMatchObject({ success: false, putBack: true });
    expect(answer.error).toMatch(/^pat was not updated: its new files did not load \(ENOTDIR.*The version from before is back and runs\.$/);
    expect(running()).toEqual(['pat old', 'unpat old']);
    expect(await didNotLoad()).toBe(true);
  });

  it('NB164: a version that this bot refuses: back, and the files are marked as not loading', async () => {
    const why = 'Module is disabled in its manifest (enabled: false)';
    push(HIGHER, B);
    await triggerModuleUpdate('pat');
    h.refuse = version => (version === '1.1.0' ? why : null);
    expect(await reload()).toEqual({ success: false, putBack: true, error: BACK.replace('commands/zap.js: boom', why) });
    expect(treeOf(SOURCE)).toEqual(OLD);
    expect(running()).toEqual(['pat old', 'unpat old']);
    expect(await didNotLoad()).toBe(true);
  });

  it('NB164: a refused version, and the compile of the version put back fails: the copy that was never stopped runs on', async () => {
    push(HIGHER, B);
    await triggerModuleUpdate('pat');
    h.refuse = version => (version === '1.1.0' ? 'Module is disabled in its manifest (enabled: false)' : null);
    h.cut = [null, new Error('the disk is full')];
    expect(await reload()).toMatchObject({ success: false, putBack: true, error: expect.stringContaining('is back, but it did not load either (Compilation failed: the disk is full)') });
    expect(running()).toEqual(['pat old', 'unpat old']);
  });

  it('NB164: a version that waits for a restart of the bot, for an intent: the new files stay and the old copy runs on', async () => {
    const why = 'Needs the GuildVoiceStates gateway intent this session did not request; restart the bot to load it.';
    push(HIGHER, B);
    await triggerModuleUpdate('pat');
    h.refuse = version => (version === '1.1.0' ? why : null);
    expect(await reload()).toEqual({ success: false, putBack: undefined, error: why });
    expect(treeOf(SOURCE)).toEqual(HIGHER);
    expect(entry().commitHash).toBe(B);
    expect(running()).toEqual(['pat old', 'unpat old']);
  });

  it('NB164: the bot stopped serving during the compile: the new files stay for its next start', async () => {
    push(FAILING, B);
    await triggerModuleUpdate('pat');
    h.onCompile = () => setStoppedServingHook(() => true);
    expect(await reload()).toEqual({ success: false, putBack: undefined, error: STOPPED_SERVING_TEXT });
    expect(treeOf(SOURCE)).toEqual(FAILING);
    expect(entry().commitHash).toBe(B);
  });

  it.each([
    ['a reason with no full stop at its end', FAILING, 'commands/zap.js (boom) did not load.'],
    ['a reason that ends in one', WRONG, 'src/bot/modules/pat/wrong.ts:3 pat is wrong.'],
  ])('NB164: a put-back that throws, after %s: the new files stay, and the answer and the log say why', async (_what, files, reason) => {
    push(files, B);
    await triggerModuleUpdate('pat');
    vi.spyOn(getAppStoreManager(), 'putBackPreviousVersion').mockRejectedValue(new Error('the App Store is busy'));
    const error = `${reason} The version of pat from before the update could not be put back (the App Store is busy), so the new files stay in place.`;
    expect(await reload()).toEqual({ success: false, putBack: undefined, error });
    expect(lines).toContain(`[Reloader] ${error}`);
    expect(treeOf(SOURCE)).toEqual(files);
  });

  it('loaded first by a bot process that started after the update: back as well', async () => {
    push(FAILING, B);
    await triggerModuleUpdate('pat');
    h.modules.clear();
    vi.spyOn(process, 'uptime').mockReturnValue(-1);
    await new ModuleLoader().loadAllModules();
    expect(h.modules.has('pat')).toBe(false);
    expect(await reload()).toEqual({ success: false, putBack: true, error: BACK });
    expect(treeOf(SOURCE)).toEqual(OLD);
    expect(running()).toEqual(['pat old', 'unpat old']);
  });

  it('a copy of the version from before that is not whole: the new files stay, and the answer says why', async () => {
    push(FAILING, B);
    await triggerModuleUpdate('pat');
    const backups = path.join(STORE, 'cache', 'backups');
    const [copy] = fs.readdirSync(backups).filter(name => !name.endsWith('.json'));
    fs.rmSync(path.join(backups, copy, 'commands', 'pat.js'));
    const answer = await reload();
    expect(answer.putBack).toBeUndefined();
    expect(answer.error).toContain('The version of pat from before the update could not be put back (the copy at ');
    expect(treeOf(SOURCE)).toEqual(FAILING);
    expect(entry().commitHash).toBe(B);
  });

  it('once the new version has loaded, a later reload that fails puts nothing back', async () => {
    push(filesOf('1.0.0', 'new', 'pat'), B);
    await triggerModuleUpdate('pat');
    expect(await reload()).toMatchObject({ success: true });
    expect(fs.readdirSync(path.join(STORE, 'cache', 'backups'))).toEqual([]);
    write(path.join(dataPath('nb151-build'), 'bot', 'modules', 'pat', 'wrong.ts'), 'x');
    const answer = await reload();
    expect(answer).toMatchObject({ success: false, putBack: undefined });
    expect(entry().commitHash).toBe(B);
  });
});

describe('NB164: an update whose commands Discord does not take', () => {
  const BUSY = new Error('Discord answered 429');

  it('back, and the files are not marked as not loading', async () => {
    push(filesOf('1.0.0', 'new', 'pat'), B);
    await triggerModuleUpdate('pat');
    h.registrations = [BUSY];
    expect(await reloadModule({} as any, 'pat')).toMatchObject({ success: false, putBack: true, error: BACK.replace('commands/zap.js: boom', 'Discord answered 429') });
    expect(running()).toEqual(['pat old', 'unpat old']);
    expect((await getAppStoreManager().checkModuleForUpdate('pat'))?.didNotLoad).toBeUndefined();
  });

  it('for the version put back: that version runs on', async () => {
    push(FAILING, B);
    await triggerModuleUpdate('pat');
    h.registrations = [null, BUSY];
    expect(await reloadModule({} as any, 'pat')).toMatchObject({ success: false, putBack: true, error: BACK.replace('is back and runs', 'is back, but it did not load either (Discord answered 429)') });
    expect(running()).toEqual(['pat old', 'unpat old']);
  });
});

it('NB164: a bulk reload of an update that runs in part with nothing to put back answers it as reloaded', async () => {
  push(FAILING, B);
  await triggerModuleUpdate('pat');
  write(INSTALLED, JSON.stringify({ modules: { pat: { ...entry(), installedAt: '2026-01-01T00:00:00.000Z' } } }));
  expect(await reloadModules({} as any, ['pat'])).toMatchObject({ success: true, reloaded: ['pat'], failed: [], notes: [{ moduleName: 'pat', note: 'pat runs without a part of it: commands/zap.js (boom) did not load.' }] });
});

describe('the start of the bot, after the build compiled the new files', () => {
  const kept = () => fs.readdirSync(path.join(STORE, 'cache', 'backups')).length > 0;
  it.each([
    ['that load', filesOf('1.0.0', 'new', 'pat'), -1, false],
    ['of which one does not load', FAILING, -1, true],
    ['of an update made while the bot was starting', filesOf('1.0.0', 'new', 'pat'), 3600, true],
  ])('%s: the version from before is kept only while no load has succeeded', async (_what, files, uptime, stays) => {
    push(files, B);
    await triggerModuleUpdate('pat');
    fs.cpSync(dataPath('nb151-build'), dataPath('nb151-dist'), { recursive: true });
    h.modules.clear();
    expect(kept()).toBe(true);
    vi.spyOn(process, 'uptime').mockReturnValue(uptime);
    await new ModuleLoader().loadAllModules();
    expect(running()).toEqual(['pat new']);
    expect(kept()).toBe(stays);
  });
});

it('of two updates, the one with the type error goes back and the other is loaded', async () => {
  const bonk = (says: string) => ({ 'module.json': JSON.stringify({ name: 'bonk', displayName: 'Bonk', version: '1.0.0' }), 'commands/bonk.js': command('bonk', says) });
  push(bonk('old'), A, 'bonk');
  await getAppStoreManager().installModule('bonk', 'official-modules');
  await reloadModules({} as any, ['bonk']);
  push(WRONG, B);
  push(bonk('new'), B, 'bonk');
  expect((await triggerAllModuleUpdates()).updated).toHaveLength(2);
  h.compiles = 0;
  expect(await reloadModules({} as any, ['pat', 'bonk'])).toMatchObject({ success: false, reloaded: ['bonk'], failed: [{ moduleName: 'pat', putBack: true }] });
  expect(h.compiles).toBe(2);
  expect(running()).toEqual(['pat old', 'unpat old']);
  expect(running('bonk')).toEqual(['bonk new']);
  expect([entry().commitHash, entry('bonk').commitHash]).toEqual([A, B]);
  expect((await getAppStoreManager().checkAllModulesForUpdates()).updates.map(u => [u.moduleName, u.hasUpdate, u.didNotLoad])).toEqual([['pat', true, true], ['bonk', false, undefined]]);
});

it('of two updates in a compile that was cut off, both go back and neither is marked as not loading', async () => {
  push({ 'module.json': JSON.stringify({ name: 'bonk', displayName: 'Bonk', version: '1.0.0' }), 'commands/bonk.js': command('bonk', 'old') }, A, 'bonk');
  await getAppStoreManager().installModule('bonk', 'official-modules');
  await reloadModules({} as any, ['bonk']);
  push(filesOf('1.0.0', 'new', 'pat'), B);
  push({ 'module.json': JSON.stringify({ name: 'bonk', displayName: 'Bonk', version: '1.0.0' }), 'commands/bonk.js': command('bonk', 'new') }, B, 'bonk');
  await triggerAllModuleUpdates();
  h.cut = [new Error('stopped')];
  expect(await reloadModules({} as any, ['pat', 'bonk'])).toMatchObject({ reloaded: [], failed: [{ moduleName: 'pat', putBack: true }, { moduleName: 'bonk', putBack: true }] });
  expect([...running(), ...running('bonk')]).toEqual(['pat old', 'unpat old', 'bonk old']);
  expect((await getAppStoreManager().checkAllModulesForUpdates()).updates.map(u => [u.hasUpdate, u.didNotLoad])).toEqual([[true, undefined], [true, undefined]]);
});

it('the timer: new files that did not load are not tried again until the repository changes', async () => {
  write(path.join(STORE, 'config.json'), '{"autoUpdate":true}');
  push({ ...FAILING, 'commands/zip.js': command('zip', 'timer') }, B);
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
  const tick = async () => {
    const from = lines.length;
    vi.advanceTimersByTime(30 * 60 * 1000);
    await new Promise(resolve => setTimeout(resolve, 400));
    return lines.slice(from).filter(line => line.includes('available, downloading')).length;
  };
  try {
    startModuleAutoUpdater({} as any);
    expect(await tick()).toBe(1);
    expect(running()).toEqual(['pat old', 'unpat old']);
    expect(await tick()).toBe(0);
    expect((await getAppStoreManager().updateAllModules(true)).updated).toEqual([]);
    push(filesOf('1.0.0', 'fixed', 'pat'), 'c0c0c0c'.padEnd(40, '0'));
    expect(await tick()).toBe(1);
    expect(running()).toEqual(['pat fixed']);
  } finally {
    stopModuleAutoUpdater();
    vi.useRealTimers();
  }
});

it('NB164: the timer updates another module and leaves the files that did not load alone', async () => {
  const bonk = (says: string) => ({ 'module.json': JSON.stringify({ name: 'bonk', displayName: 'Bonk', version: '1.0.0' }), 'commands/bonk.js': command('bonk', says) });
  push(bonk('old'), A, 'bonk');
  await getAppStoreManager().installModule('bonk', 'official-modules');
  await reloadModules({} as any, ['bonk']);
  push(FAILING, B);
  await triggerModuleUpdate('pat');
  await reloadModules({} as any, ['pat']);
  push(bonk('new'), B, 'bonk');
  write(path.join(STORE, 'config.json'), '{"autoUpdate":true}');
  lines.length = 0;
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
  try {
    startModuleAutoUpdater({} as any);
    vi.advanceTimersByTime(30 * 60 * 1000);
    await vi.waitFor(() => expect(lines.some(line => line.startsWith('[ModuleAutoUpdater] Hot-reloaded') || line.startsWith('[ModuleAutoUpdater] Reload partial'))).toBe(true), { timeout: WAIT_MS });
  } finally {
    stopModuleAutoUpdater();
    vi.useRealTimers();
  }
  expect(running('bonk')).toEqual(['bonk new']);
  expect(lines).toContain('[ModuleAutoUpdater] Downloaded: bonk. Hot-reloading...');
  expect(entry().commitHash).toBe(A);
});

it('older files put in place by a rollback, which takes the sha out of the list: offered, and the update applies the newer ones', async () => {
  const newer = filesOf('1.0.0', 'new', 'pat');
  push(newer, B);
  await triggerModuleUpdate('pat');
  fs.rmSync(SOURCE, { recursive: true });
  for (const [rel, text] of Object.entries(OLD)) write(path.join(SOURCE, ...rel.split('/')), text);
  const { filesSha: _gone, ...rest } = entry();
  write(INSTALLED, JSON.stringify({ modules: { pat: rest } }));
  expect((await getAppStoreManager().checkAllModulesForUpdates()).updatesAvailable).toBe(1);
  expect(await triggerModuleUpdate('pat')).toMatchObject({ success: true, change: '1.0.0 (new files)' });
  expect(treeOf(SOURCE)).toEqual(newer);
  expect((await getAppStoreManager().checkAllModulesForUpdates()).updatesAvailable).toBe(0);
});

it('the same files with another commit: not offered, and an update of the module touches nothing', async () => {
  push(OLD, B);
  const before = fs.readFileSync(INSTALLED, 'utf8');
  const at = fs.statSync(path.join(SOURCE, 'module.json')).mtimeMs;
  expect((await getAppStoreManager().checkAllModulesForUpdates()).updatesAvailable).toBe(0);
  expect(await triggerModuleUpdate('pat')).toMatchObject({ success: true, upToDate: true, newVersion: '1.0.0' });
  expect(fs.readFileSync(INSTALLED, 'utf8')).toBe(before);
  expect(fs.statSync(path.join(SOURCE, 'module.json')).mtimeMs).toBe(at);
});

it('a file added to the installed folder on this machine is no update; a later change of the repository is one', async () => {
  write(path.join(SOURCE, 'cache.json'), '{}');
  push(OLD, B);
  expect((await getAppStoreManager().checkAllModulesForUpdates()).updatesAvailable).toBe(0);
  push(filesOf('1.0.0', 'new', 'pat'), B);
  expect((await triggerAllModuleUpdates()).updated).toHaveLength(1);
  expect(treeOf(SOURCE)).toEqual(filesOf('1.0.0', 'new', 'pat'));
  expect((await getAppStoreManager().checkAllModulesForUpdates()).updatesAvailable).toBe(0);
});

it('a list that names another number than the files in place have: offered, and settled by the update', async () => {
  const { filesSha: _gone, ...rest } = entry();
  write(INSTALLED, JSON.stringify({ modules: { pat: { ...rest, version: '2.0.0' } } }));
  expect(await getAppStoreManager().checkModuleForUpdate('pat')).toMatchObject({ hasUpdate: true, installedVersion: '2.0.0', availableVersion: '1.0.0' });
  expect(await triggerModuleUpdate('pat')).toMatchObject({ success: true, oldVersion: '2.0.0', newVersion: '1.0.0' });
  expect((await getAppStoreManager().checkModuleForUpdate('pat'))?.hasUpdate).toBe(false);
});

it('files in the repository that cannot be read: told as not checked, and the update says the same and touches nothing', async () => {
  push(OLD, B);
  fs.symlinkSync(path.join(SOURCE, 'commands'), path.join(CLONE, 'Modules', 'pat', 'linked'), 'junction');
  const error = 'The files of pat in the repository could not be read';
  expect(await getAppStoreManager().checkAllModulesForUpdates()).toMatchObject({ updatesAvailable: 0, errors: [{ moduleName: 'pat', error }] });
  expect(await triggerModuleUpdate('pat')).toMatchObject({ success: false, error });
  expect(treeOf(SOURCE)).toEqual(OLD);
});

it('a list that names no commit: the change is told as new files', async () => {
  const { commitHash: _gone, ...rest } = entry();
  write(INSTALLED, JSON.stringify({ modules: { pat: rest } }));
  push(filesOf('1.0.0', 'new', 'pat'), B);
  expect((await getAppStoreManager().checkModuleForUpdate('pat'))?.change).toBe('1.0.0 (new files)');
  expect(await triggerModuleUpdate('pat')).toMatchObject({ success: true, change: '1.0.0 (new files)' });
});

it('a module whose manifest in the repository names no version is told as not checked, and is not updated', async () => {
  push({ ...OLD, 'module.json': '{"name":"pat"}' }, B);
  expect(await getAppStoreManager().checkAllModulesForUpdates()).toMatchObject({ updatesAvailable: 0, errors: [{ moduleName: 'pat', error: 'module.json in pat has no version' }] });
  expect(await triggerModuleUpdate('pat')).toMatchObject({ success: false, error: 'module.json in pat has no version' });
  expect(treeOf(SOURCE)).toEqual(OLD);
});
