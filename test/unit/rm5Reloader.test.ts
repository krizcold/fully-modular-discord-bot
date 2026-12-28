import fs from 'fs';
import { createRequire } from 'module';
import path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { WAIT_MS } from '../helpers/time.mjs';

// moduleReloader.ts's single load, reload, unload and bulk reload with a fake loader, registry and compile, and the
// real start bookkeeping (moduleCrashes) and load failure list.

const h = vi.hoisted(() => ({
  modules: new Map<string, any>(),
  unloads: [] as string[],
  drops: [] as string[],
  unloadThrow: null as null | { value: unknown },
  loads: [] as string[],
  load: (async () => { throw new Error('no load set'); }) as (manifest: any, modulePath: string) => Promise<any>,
  compile: ((cb: (error: unknown, stdout?: string, stderr?: string) => void) => cb(null, '', '')) as (cb: (error: unknown, stdout?: string, stderr?: string) => void) => void,
  manifests: [] as string[],
  order: [] as string[],
  windowAtUnload: [] as string[][],
  onUnload: (() => undefined) as () => void,
  onDiscord: [] as Array<{ id: string; name: string; type: number }>,
  deleted: [] as string[],
  registrations: 0,
  /** How often Discord was asked for its command list. */
  asked: 0,
  slashThrow: null as null | Error,
  notLoaded: [] as Array<{ file: string; error: string }>,
  oldMains: [] as string[],
  others: null as null | { runs: string[]; unreported: string[] },
  /** What the write of the running version answers. */
  tellFails: null as null | string,
}));

vi.mock('child_process', async orig => {
  const real = await orig<any>();
  const exec = (command: string, _options: unknown, callback: (error: unknown, stdout?: string, stderr?: string) => void) => {
    if (command.includes('tsc')) return h.compile(callback);
    callback(null, '', '');
  };
  return { ...real, exec, default: { ...real, exec } };
});
vi.mock('../../src/bot/internalSetup/utils/moduleRegistry', () => ({
  getModuleRegistry: () => ({
    getModule: (name: string) => h.modules.get(name),
    getAllModules: () => [...h.modules.values()],
    register: (module: any) => { h.modules.set(module.manifest.name, module); },
    unloadModule: async (name: string) => {
      h.unloads.push(name);
      h.order.push(`unload ${name}`);
      h.onUnload();
      if (h.unloadThrow) throw h.unloadThrow.value;
      h.modules.delete(name);
      return true;
    },
  }),
}));
vi.mock('../../src/bot/internalSetup/utils/moduleLoader', () => ({
  hotLoadRefusal: () => null,
  filesThatDidNotLoad: (name: string) => (name === 'm' ? h.notLoaded : []),
  foldersOnOldMain: (name: string) => (name === 'm' ? h.oldMains : []),
  ModuleLoader: class {
    loadModule(manifest: any, modulePath: string) {
      h.loads.push(manifest.name);
      h.order.push(`load ${manifest.name}`);
      return h.load(manifest, modulePath);
    }
  },
}));
vi.mock('../../src/bot/internalSetup/utils/moduleMachines', async orig => ({
  ...(await orig<any>()),
  otherMachines: async () => h.others,
  tellRunning: async (name: string) => { h.order.push(`tell ${name} ${h.modules.get(name)?.sha}`); return h.tellFails; },
  runsOn: async () => h.others?.runs ?? [],
}));
vi.mock('../../src/bot/internalSetup/utils/moduleEventManager', () => ({ getModuleEventManager: () => ({ registerListener: () => undefined }) }));
vi.mock('../../src/bot/internalSetup/utils/panelManager', () => ({ getPanelManager: () => ({ registerPanel: () => undefined }) }));
vi.mock('../../src/bot/internalSetup/utils/ipcToggleHandler', () => ({ applyComponentToggleState: async () => undefined }));
vi.mock('../../src/bot/internalSetup/utils/commandUtils', () => ({
  reRegisterSlashCommands: async () => {
    h.registrations += 1;
    if (h.tellFails !== null || h.order.some(step => step.startsWith('tell'))) h.order.push('register');
    if (h.slashThrow) throw h.slashThrow;
  },
}));
vi.mock('../../src/bot/internalSetup/events/clientReady/registerCommands', () => ({ skipCommand: () => false }));
vi.mock('../../src/bot/internalSetup/utils/settings/settingsDiscovery', () => ({ clearSchemaCache: () => undefined, getModulesWithSettings: () => [] }));
vi.mock('../../src/bot/internalSetup/utils/settings/settingsPanelFactory', () => ({ createAllSettingsPanels: () => [] }));
vi.mock('../../src/bot/internalSetup/utils/clientApplication', () => ({
  resolveClientApplication: async () => ({ commands: { fetch: async () => { h.asked += 1; return h.onDiscord; }, delete: async (id: string, guild?: string) => { h.deleted.push(guild ? `${id} in ${guild}` : id); } } }),
}));
vi.mock('../../src/bot/internalSetup/utils/metrics/metricsCollector', () => ({ getMetricsCollector: () => ({ dropModule: (name: string) => { h.drops.push(name); } }) }));
vi.mock('../../src/bot/internalSetup/utils/pathHelpers', async orig => ({
  ...(await orig<any>()),
  findModuleManifests: () => h.manifests,
  getBuildRoot: () => path.join(process.env.DATA_DIR as string, 'rm5-no-build'),
}));

import { dataPath } from '../../src/utils/dataRoot';
import { getNodeName } from '../../src/bot/internalSetup/fleet/nodeName';
import { storeRecordPath } from '../../src/bot/internalSetup/utils/sharedRecords';
import { setStoppedServingHook, STOPPED_SERVING_TEXT } from '../../src/bot/internalSetup/utils/servingGate';
import { clearLoadFailures, getLoadFailures } from '../../src/bot/internalSetup/utils/loadFailures';
import {
  _resetModuleCrashes, lateStarts, openStarts, startFailureOf, starting, startModule,
} from '../../src/bot/internalSetup/utils/moduleCrashes';
import { intentLeftOut, noteIntentLeftOut } from '../../src/bot/internalSetup/utils/privilegedIntents';
import {
  isReloading, loadModuleUnmarked, markReloading, reloadModule, reloadModules, reloadRefusedText, removeDeadCommands, removeUnservedCommands, unloadModuleFromMemory, unmarkReloading,
} from '../../src/bot/internalSetup/utils/moduleReloader';

const client = {} as any;
const SMALL = 60_000;
const NOT_RUNNING = (cause: string) => `m does not run now, because it failed to load (${cause}). Reload it, update it or restart the bot to try again.`;
const INITIALIZER_WAIT = 60_000;

function manifestOf(name: string): void {
  const file = dataPath('rm5mods', name, 'module.json');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify({ name, displayName: name, version: '1.0.0' }));
  h.manifests.push(file);
}

function fakeModule(name: string, initialize?: () => unknown): any {
  return {
    manifest: { name, displayName: name, version: '1.0.0' },
    path: dataPath('rm5mods', name),
    commands: initialize ? [{ name: `${name}-cmd`, initialize }] : [],
    events: new Map(),
    panels: [],
  };
}

function autoCleanupOff(): void {
  const file = dataPath('global', 'appstore', 'config.json');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify({ autoCleanup: false }));
}

function deferred() {
  let resolve!: () => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<void>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

/** Lets microtasks and I/O run until a fake timer is scheduled, so the advance that follows reaches it. */
async function untilTimer(): Promise<void> {
  for (const end = performance.now() + WAIT_MS; vi.getTimerCount() === 0 && performance.now() < end;) await new Promise(r => setImmediate(r));
  expect(vi.getTimerCount()).toBeGreaterThan(0);
}

let logs: string[];
let errors: string[];
let throwOnLog: ((line: string) => boolean) | null;
let throwOnError: ((line: string) => boolean) | null;
beforeEach(() => {
  h.modules.clear();
  h.unloads.length = 0;
  h.drops.length = 0;
  h.unloadThrow = null;
  h.loads.length = 0;
  h.manifests.length = 0;
  h.order.length = 0;
  h.windowAtUnload.length = 0;
  h.onUnload = () => { h.windowAtUnload.push([...starting].map(s => s.module)); };
  h.onDiscord.length = 0;
  h.deleted.length = 0;
  h.registrations = 0;
  h.asked = 0;
  h.slashThrow = null;
  h.notLoaded = [];
  h.oldMains = [];
  h.others = null;
  h.tellFails = null;
  h.load = async manifest => fakeModule(manifest.name);
  h.compile = cb => cb(null, '', '');
  _resetModuleCrashes();
  clearLoadFailures();
  fs.rmSync(storeRecordPath(), { force: true });
  logs = [];
  errors = [];
  throwOnLog = null;
  throwOnError = null;
  vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => {
    const line = args.map(String).join(' ');
    if (throwOnLog?.(line)) throw new Error('stdout is closed');
    logs.push(line);
  });
  vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => {
    const line = args.map(String).join(' ');
    if (throwOnError?.(line)) throw new Error('stderr is closed');
    errors.push(line);
  });
  vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  vi.spyOn(console, 'debug').mockImplementation(() => undefined);
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  unmarkReloading('m');
  _resetModuleCrashes();
  fs.rmSync(storeRecordPath(), { force: true });
});

describe('loadModuleUnmarked', () => {
  it('a first load: Loaded line with its real time, a small duration, no unload and no metrics dropped', async () => {
    manifestOf('m');
    const result = await loadModuleUnmarked(client, 'm');
    expect(result).toMatchObject({ success: true, moduleName: 'm', late: false });
    expect(result.duration).toBeGreaterThanOrEqual(0);
    expect(result.duration).toBeLessThan(SMALL);
    const line = logs.map(l => /^\[Reloader\] Loaded: m \((\d+)ms\)$/.exec(l)).find(Boolean);
    expect(line, logs.join('\n')).toBeTruthy();
    expect(Number(line![1])).toBeLessThan(SMALL);
    expect(h.unloads).toEqual([]);
    expect(h.drops).toEqual([]);
    expect(h.modules.get('m')).toBeDefined();
  });

  it('a reload of a loaded module: the old copy is unloaded once and its metrics dropped, before the load and inside the start\'s window', async () => {
    manifestOf('m');
    const old = fakeModule('m');
    h.modules.set('m', old);
    const result = await loadModuleUnmarked(client, 'm');
    expect(result.success).toBe(true);
    expect(h.order).toEqual(['unload m', 'load m']);
    expect(h.windowAtUnload).toEqual([['m']]);
    expect(h.drops).toEqual(['m']);
    expect(h.modules.get('m')).not.toBe(old);
    expect(logs.some(l => /^\[Reloader\] Reloaded: m \(\d+ms\)$/.test(l))).toBe(true);
  });

  it('a file of the module that an earlier load left in require.cache is gone before the load, with no copy registered', async () => {
    manifestOf('m');
    const file = dataPath('rm5mods', 'm', 'left.js');
    fs.writeFileSync(file, 'module.exports = 1;\n');
    const req = createRequire(file);
    req(file);
    let cached: boolean | null = null;
    h.load = async manifest => {
      cached = file in req.cache;
      return fakeModule(manifest.name);
    };
    expect(file in req.cache).toBe(true);
    expect((await loadModuleUnmarked(client, 'm')).success).toBe(true);
    expect(cached).toBe(false);
  });

  it('a load that throws: no copy runs, the answer says so beside the cause, and names the old copy\'s commands, which stay on Discord', async () => {
    manifestOf('m');
    h.modules.set('m', { ...fakeModule('m'), commands: [{ name: 'old-cmd' }] });
    h.onDiscord.push({ id: '1', name: 'old-cmd', type: 1 }, { id: '2', name: 'other-cmd', type: 1 });
    h.load = async () => { throw new Error('the module file is broken'); };
    const result = await loadModuleUnmarked(client, 'm');
    expect(result).toMatchObject({ success: false, error: 'the module file is broken', notRunning: true });
    expect(h.modules.has('m')).toBe(false);
    expect(h.order).toEqual(['unload m', 'load m']);
    expect(h.drops).toEqual(['m']);
    expect(result.unloaded?.map(c => c.name)).toEqual(['old-cmd']);
    expect(h.deleted).toEqual([]);
    expect(h.registrations).toBe(0);
  });

  it('a throw after the new copy was registered: that copy is unloaded too, and a reload removes the commands of both from Discord', async () => {
    manifestOf('m');
    h.modules.set('m', { ...fakeModule('m'), commands: [{ name: 'old-cmd' }] });
    h.onDiscord.push({ id: '1', name: 'old-cmd', type: 1 }, { id: '2', name: 'm-cmd', type: 1 });
    h.load = async manifest => fakeModule(manifest.name, () => undefined);
    throwOnLog = line => line.startsWith('[Reloader] Reloaded: m v');
    const result = await reloadModule(client, 'm');
    expect(result).toMatchObject({ success: false, error: NOT_RUNNING('stdout is closed') });
    expect(h.modules.has('m')).toBe(false);
    expect(h.order).toEqual(['unload m', 'load m', 'unload m']);
    expect(h.drops).toEqual(['m', 'm']);
    expect(h.deleted).toEqual(['1', '2']);
    expect(h.registrations).toBe(1);
  });

  it('a new copy whose unload fails after the throw: logged, and the answer does not say that the module does not run', async () => {
    manifestOf('m');
    h.load = async manifest => { h.unloadThrow = { value: new Error('the registry refused') }; return fakeModule(manifest.name); };
    throwOnLog = line => line.startsWith('[Reloader] Reloaded: m v');
    const result = await loadModuleUnmarked(client, 'm');
    expect(result).toMatchObject({ success: false, error: 'stdout is closed' });
    expect(result.notRunning).toBeUndefined();
    expect(errors).toContain('[Reloader] Could not remove what the failed load of m left: Error: the registry refused');
  });

  it('a slash command registration that throws after the load leaves the new copy running', async () => {
    manifestOf('m');
    h.slashThrow = new Error('Discord answered 429');
    const result = await loadModuleUnmarked(client, 'm');
    expect(result).toMatchObject({ success: false, error: 'Discord answered 429' });
    expect(result.notRunning).toBeUndefined();
    expect(h.modules.has('m')).toBe(true);
    expect(h.unloads).toEqual([]);
  });

  it('no manifest: the answer names it with a small duration and the load failure is recorded', async () => {
    const result = await loadModuleUnmarked(client, 'm');
    expect(result).toEqual({ success: false, moduleName: 'm', error: 'Module manifest not found', duration: expect.any(Number) });
    expect(result.duration).toBeGreaterThanOrEqual(0);
    expect(result.duration).toBeLessThan(SMALL);
    expect(getLoadFailures()).toContain('m');
  });

  it('an open start of the module refuses the load with T31 (d) and a small duration', async () => {
    manifestOf('m');
    const open = startModule('m', 'sha-open', '1.0.0', dataPath('rm5mods', 'm'));
    expect(typeof open).toBe('object');
    const result = await loadModuleUnmarked(client, 'm');
    expect(result).toEqual({ success: false, moduleName: 'm', error: reloadRefusedText('m', 'd'), duration: expect.any(Number), refused: 'starting' });
    expect(result.duration).toBeLessThan(SMALL);
    expect(h.loads).toEqual([]);
  });

  it('a load that throws undefined: answered as a failure, the start ended with "the load did not finish"', async () => {
    manifestOf('m');
    h.load = async () => { throw undefined; };
    const result = await loadModuleUnmarked(client, 'm');
    expect(result).toMatchObject({ success: false, moduleName: 'm', error: 'undefined', late: false });
    expect(result.duration).toBeGreaterThanOrEqual(0);
    expect(result.duration).toBeLessThan(SMALL);
    expect(openStarts.has('m')).toBe(false);
    expect(startFailureOf('m')).toBe('the load did not finish');
  });

  it('a late initializer whose rejection cannot be logged: T33 is logged and the bot goes on', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    manifestOf('m');
    const pending = deferred();
    h.load = async manifest => fakeModule(manifest.name, () => pending.promise);
    const loading = loadModuleUnmarked(client, 'm');
    await untilTimer();
    await vi.advanceTimersByTimeAsync(INITIALIZER_WAIT + 1);
    const result = await loading;
    expect(result).toMatchObject({ success: true, late: true });
    throwOnError = line => line.startsWith('[Reloader] Command initialize failed for m:');
    pending.reject(new Error('late failure'));
    const t33 = '[Error] m: finishing its start failed (stderr is closed)';
    for (const end = performance.now() + WAIT_MS; !errors.includes(t33) && performance.now() < end;) await new Promise(r => setImmediate(r));
    expect(errors).toContain(t33);
  });
});

describe('removeDeadCommands', () => {
  const dead = [{ name: 'old-cmd', type: 1, testOnly: false }];
  beforeEach(() => {
    h.onDiscord.push({ id: '1', name: 'old-cmd', type: 1 });
  });

  it('with no copy registered: the commands are deleted and the rest registered again', async () => {
    await removeDeadCommands(client, 'm', dead);
    expect(h.deleted).toEqual(['1']);
    expect(h.registrations).toBe(1);
  });

  it('with no command, or a copy registered that has it: nothing is deleted or registered', async () => {
    await removeDeadCommands(client, 'm', []);
    h.modules.set('m', { ...fakeModule('m'), commands: [{ name: 'old-cmd' }] });
    await removeDeadCommands(client, 'm', dead);
    expect(h.deleted).toEqual([]);
    expect(h.registrations).toBe(0);
  });

  it('NB133: with a copy registered that does not have it, the command is deleted', async () => {
    h.modules.set('m', fakeModule('m'));
    await removeDeadCommands(client, 'm', dead);
    expect(h.deleted).toEqual(['1']);
  });

  it('in a process that stopped serving: nothing is deleted', async () => {
    setStoppedServingHook(() => true);
    try {
      await removeDeadCommands(client, 'm', dead);
    } finally {
      setStoppedServingHook(null);
    }
    expect(h.deleted).toEqual([]);
  });

  it('a registration that throws is logged and not thrown', async () => {
    h.slashThrow = new Error('Discord answered 429');
    await removeDeadCommands(client, 'm', dead);
    expect(errors).toContain('[Reloader] Could not remove the commands of m from Discord: Error: Discord answered 429');
  });
});

describe('reloadModule', () => {
  it('a module already marked as reloading is refused', async () => {
    markReloading('m');
    expect(await reloadModule(client, 'm')).toEqual({ success: false, moduleName: 'm', error: 'Module is already being reloaded' });
  });

  it('the mark is held while the compile runs: a second reload is refused, then the first succeeds', async () => {
    manifestOf('m');
    let held: ((error: unknown, stdout?: string, stderr?: string) => void) | null = null;
    h.compile = cb => { held = cb; };
    const first = reloadModule(client, 'm');
    for (const end = performance.now() + WAIT_MS; !held && performance.now() < end;) await new Promise(r => setImmediate(r));
    expect(held).not.toBeNull();
    expect(isReloading('m')).toBe(true);
    expect(await reloadModule(client, 'm')).toEqual({ success: false, moduleName: 'm', error: 'Module is already being reloaded' });
    held!(null, '', '');
    const result = await first;
    expect(result.success).toBe(true);
    expect(isReloading('m')).toBe(false);
  });

  it('a failed compile: refused with its stderr, the failure recorded, nothing loaded', async () => {
    manifestOf('m');
    h.compile = cb => cb(Object.assign(new Error('Command failed: tsc'), { stdout: '', stderr: 'tsc ran out of memory' }));
    const result = await reloadModule(client, 'm');
    expect(result).toEqual({ success: false, moduleName: 'm', error: 'Compilation failed: tsc ran out of memory', duration: expect.any(Number) });
    expect(result.duration).toBeGreaterThanOrEqual(0);
    expect(result.duration).toBeLessThan(SMALL);
    expect(getLoadFailures()).toContain('m');
    expect(h.loads).toEqual([]);
    expect(h.modules.has('m')).toBe(false);
  });

  it('a load that throws: the answer says that the module does not run now, why, and what starts it again', async () => {
    manifestOf('m');
    h.modules.set('m', fakeModule('m'));
    h.load = async () => { throw new Error('the module file is broken'); };
    const result = await reloadModule(client, 'm');
    expect(result).toEqual({ success: false, moduleName: 'm', error: NOT_RUNNING('the module file is broken'), duration: expect.any(Number) });
    expect(h.modules.has('m')).toBe(false);
  });

  it('a failed compile keeps the running copy', async () => {
    manifestOf('m');
    const old = fakeModule('m');
    h.modules.set('m', old);
    h.compile = cb => cb(Object.assign(new Error('Command failed: tsc'), { stdout: '', stderr: 'tsc ran out of memory' }));
    expect(await reloadModule(client, 'm')).toMatchObject({ success: false, error: 'Compilation failed: tsc ran out of memory' });
    expect(h.unloads).toEqual([]);
    expect(h.modules.get('m')).toBe(old);
  });

  it('a successful reload answers no error field and a small duration', async () => {
    manifestOf('m');
    const result = await reloadModule(client, 'm');
    expect(result.success).toBe(true);
    expect(Object.prototype.hasOwnProperty.call(result, 'error')).toBe(false);
    expect(result.duration).toBeGreaterThanOrEqual(0);
    expect(result.duration).toBeLessThan(SMALL);
  });
});

describe("a module whose own file a compile could not copy to dist (NB127)", () => {
  const root = () => dataPath('rm5cwd');
  const build = () => path.join(process.env.DATA_DIR as string, 'rm5-no-build');
  const NOT_COPIED = /^bot\/modules\/m\/style\.css could not be copied to dist: E[A-Z]+$/;
  beforeEach(() => {
    vi.spyOn(process, 'cwd').mockReturnValue(root());
    fs.mkdirSync(path.join(build(), 'bot', 'modules', 'm'), { recursive: true });
    fs.writeFileSync(path.join(build(), 'bot', 'modules', 'm', 'style.css'), 'a{}');
    fs.mkdirSync(path.join(root(), 'dist', 'bot', 'modules', 'm', 'style.css'), { recursive: true });
    manifestOf('m');
    manifestOf('n');
  });
  afterEach(() => {
    fs.rmSync(build(), { recursive: true, force: true });
    fs.rmSync(root(), { recursive: true, force: true });
  });

  it('a reload answers a failure that names the file, records it, and keeps the loaded copy', async () => {
    const old = fakeModule('m');
    h.modules.set('m', old);
    expect(await reloadModule(client, 'm')).toEqual({ success: false, moduleName: 'm', error: expect.stringMatching(NOT_COPIED), duration: expect.any(Number) });
    expect(getLoadFailures()).toContain('m');
    expect(h.loads).toEqual([]);
    expect(h.modules.get('m')).toBe(old);
  });

  it('a reload of another module succeeds', async () => {
    expect(await reloadModule(client, 'n')).toMatchObject({ success: true });
  });

  it('a bulk reload fails that module with the file named and loads the others', async () => {
    const result = await reloadModules(client, ['m', 'n']);
    expect(result).toMatchObject({ success: false, reloaded: ['n'], failed: [{ moduleName: 'm', error: expect.stringMatching(NOT_COPIED) }] });
    expect(getLoadFailures()).toContain('m');
    expect(h.loads).toEqual(['n']);
  });
});

describe('unloadModuleFromMemory', () => {
  it('a module not being reloaded and not loaded: success', async () => {
    const result = await unloadModuleFromMemory(client, 'm');
    expect(result).toEqual({ success: true, moduleName: 'm', duration: expect.any(Number) });
    expect(result.duration).toBeGreaterThanOrEqual(0);
    expect(result.duration).toBeLessThan(SMALL);
  });

  it('NB164: a module with no commands, while two others share a command name: the warning about the name is logged once', async () => {
    h.modules.set('m', fakeModule('m'));
    for (const name of ['a', 'b']) h.modules.set(name, { ...fakeModule(name), commands: [{ name: 'same' }] });
    expect(await unloadModuleFromMemory(client, 'm')).toMatchObject({ success: true });
    expect([...h.modules.keys()]).toEqual(['a', 'b']);
    expect(vi.mocked(console.warn).mock.calls).toEqual([['[getLocalCommands] WARNING: Duplicate command names detected! Check module command definitions.']]);
  });

  it('a module being reloaded is refused and kept loaded', async () => {
    h.modules.set('m', fakeModule('m'));
    markReloading('m');
    expect(await unloadModuleFromMemory(client, 'm')).toEqual({ success: false, moduleName: 'm', error: 'Module is currently being reloaded' });
    expect(h.unloads).toEqual([]);
    expect(h.drops).toEqual([]);
    expect(h.modules.has('m')).toBe(true);
  });
});

describe('reloadModules', () => {
  it('a module whose last change is unfinished is refused with T31 (f) and not loaded', async () => {
    manifestOf('m');
    fs.mkdirSync(path.dirname(storeRecordPath()), { recursive: true });
    fs.writeFileSync(storeRecordPath(), JSON.stringify({ docs: {}, modules: { m: { sha: 's1', applying: { from: 's1', to: 's2', version: '2.0.0' } } } }));
    const result = await reloadModules(client, ['m']);
    expect(result.reloaded).toEqual([]);
    expect(result.failed).toEqual([{ moduleName: 'm', error: reloadRefusedText('m', 'f') }]);
    expect(h.loads).toEqual([]);
  });

  it("the module's load runs inside its start's window", async () => {
    manifestOf('m');
    let seen: string[] = [];
    h.load = async manifest => {
      seen = [...starting].map(s => s.module);
      return fakeModule(manifest.name);
    };
    const result = await reloadModules(client, ['m']);
    expect(result.reloaded).toEqual(['m']);
    expect(seen).toEqual(['m']);
  });

  it('two modules: both old copies are unloaded before the first load', async () => {
    for (const name of ['m', 'n']) {
      manifestOf(name);
      h.modules.set(name, fakeModule(name));
    }
    expect(await reloadModules(client, ['m', 'n'])).toMatchObject({ success: true, reloaded: ['m', 'n'] });
    expect(h.order).toEqual(['unload m', 'unload n', 'load m', 'load n']);
    expect(h.drops).toEqual(['m', 'n']);
  });

  it('two modules, the first failing: Discord is asked only after the second one was loaded', async () => {
    for (const name of ['m', 'n']) {
      manifestOf(name);
      h.modules.set(name, { ...fakeModule(name), commands: [{ name: `${name}-cmd` }] });
    }
    h.onDiscord.push({ id: '1', name: 'm-cmd', type: 1 });
    let asked: unknown[] = ['n was not loaded'];
    h.load = async manifest => {
      if (manifest.name === 'm') throw new Error('the module file is broken');
      asked = [...h.deleted, ...Array(h.registrations).fill('registration')];
      return fakeModule('n');
    };
    expect(await reloadModules(client, ['m', 'n'])).toMatchObject({ success: false, reloaded: ['n'] });
    expect(asked).toEqual([]);
    expect(h.deleted).toEqual(['1']);
  });

  it("a load that throws: the start ends with the load's own error, the answer says that the module does not run, and its commands leave Discord", async () => {
    manifestOf('m');
    h.modules.set('m', { ...fakeModule('m'), commands: [{ name: 'old-cmd' }] });
    h.onDiscord.push({ id: '1', name: 'old-cmd', type: 1 });
    h.load = async () => { throw new Error('the module file is broken'); };
    const result = await reloadModules(client, ['m']);
    expect(result.failed).toEqual([{ moduleName: 'm', error: NOT_RUNNING('the module file is broken') }]);
    expect(h.modules.has('m')).toBe(false);
    expect(h.deleted).toEqual(['1']);
    expect(h.registrations).toBe(1);
    expect(openStarts.has('m')).toBe(false);
    expect(startFailureOf('m')).toBe('the module file is broken');
  });

  it('a throw after the start went late leaves the start to its late task', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    manifestOf('m');
    const pending = deferred();
    h.load = async manifest => fakeModule(manifest.name, () => pending.promise);
    throwOnLog = line => line.startsWith('[Reloader] Reloaded: m v');
    const running = reloadModules(client, ['m']);
    await untilTimer();
    await vi.advanceTimersByTimeAsync(INITIALIZER_WAIT + 1);
    const result = await running;
    expect(result.failed).toEqual([{ moduleName: 'm', error: NOT_RUNNING('stdout is closed') }]);
    expect(lateStarts().map(s => s.module)).toEqual(['m']);
    expect(startFailureOf('m')).toBeUndefined();
    pending.resolve();
    for (const end = performance.now() + WAIT_MS; openStarts.has('m') && performance.now() < end;) await new Promise(r => setImmediate(r));
    expect(openStarts.has('m')).toBe(false);
    expect(startFailureOf('m')).toBeUndefined();
  });

  it('an unload that throws undefined: the run rejects and the start ends with "the load did not finish"', async () => {
    manifestOf('m');
    h.modules.set('m', fakeModule('m'));
    h.unloadThrow = { value: undefined };
    let rejected = false;
    let reason: unknown = 'none';
    try {
      await reloadModules(client, ['m']);
    } catch (error) {
      rejected = true;
      reason = error;
    }
    expect(rejected).toBe(true);
    expect(reason).toBeUndefined();
    expect(openStarts.has('m')).toBe(false);
    expect(startFailureOf('m')).toBe('the load did not finish');
    expect(isReloading('m')).toBe(false);
  });
});

describe('NB133: a reload that drops a command', () => {
  const having = (name: string, ...commands: any[]) => ({ ...fakeModule(name), commands: commands.map(c => (typeof c === 'string' ? { name: c } : c)) });
  const reload = (how: string) => (how === 'reload' ? reloadModule(client, 'm') : reloadModules(client, ['m']));
  beforeEach(() => {
    manifestOf('m');
    h.onDiscord.push(...['kept', 'dropped', 'before', 'after', 'shared', 'other'].map(name => ({ id: name, name, type: 1 })), { id: 'dropped-user', name: 'dropped', type: 2 });
    h.modules.set('m', having('m', 'kept', 'dropped', 'before', 'shared'));
    h.modules.set('n', having('n', 'shared', 'other'));
    h.load = async () => having('m', 'kept', 'after');
  });

  it.each(['reload', 'bulk reload'])('%s: the dropped command and the old name of a renamed one leave Discord, and those of other modules stay', async how => {
    expect(await reload(how)).toMatchObject({ success: true });
    expect(h.deleted).toEqual(['dropped', 'before']);
  });

  it('with Auto Cleanup off the same commands are deleted', async () => {
    autoCleanupOff();
    await reload('reload');
    expect(h.deleted).toEqual(['dropped', 'before']);
  });

  it('a reload that drops none asks Discord for nothing', async () => {
    h.load = async () => having('m', 'kept', 'dropped', 'before', 'shared');
    await reload('reload');
    expect(h.asked).toBe(0);
    expect(h.deleted).toEqual([]);
  });

  it('a command whose type changed: the entry of the old type is deleted', async () => {
    h.load = async () => having('m', 'kept', 'before', 'shared', { name: 'dropped', type: 2 });
    await reload('reload');
    expect(h.deleted).toEqual(['dropped']);
  });

  it('a test-server command that became one for all servers: its test-server entry is deleted', async () => {
    vi.stubEnv('GUILD_ID', 'test-server');
    try {
      h.modules.set('m', having('m', { name: 'dropped', testOnly: true }));
      h.load = async () => having('m', 'dropped');
      await reload('reload');
    } finally {
      vi.unstubAllEnvs();
    }
    expect(h.deleted).toEqual(['dropped in test-server']);
  });

  it('an unload leaves the command that another module has as well', async () => {
    await unloadModuleFromMemory(client, 'm');
    expect(h.deleted).toEqual(['kept', 'dropped', 'before']);
  });

  it('a command file that did not load: nothing is deleted, and the next whole load deletes what it does not have', async () => {
    h.notLoaded = [{ file: 'commands/dropped.js', error: 'boom' }];
    h.load = async () => having('m', 'kept', 'before', 'shared');
    await reload('reload');
    expect(h.deleted).toEqual([]);
    h.notLoaded = [{ file: 'events/ready/on.js', error: 'boom' }];
    await reload('reload');
    expect(h.deleted).toEqual(['dropped']);
  });

  it.each(['reload', 'bulk reload'])('%s: a module that could not read which commands it has: nothing is deleted, and the next load that knows deletes what it does not have', async how => {
    h.load = async () => ({ ...having('m', 'kept'), commandsUnknown: true });
    await reload(how);
    expect(h.deleted).toEqual([]);
    h.load = async () => having('m', 'kept', 'before');
    await reload(how);
    expect(h.deleted).toEqual(['dropped']);
  });

  it('a command file that did not load, then an unload: its command goes with the others', async () => {
    h.notLoaded = [{ file: 'commands/dropped.js', error: 'boom' }];
    h.load = async () => having('m', 'kept');
    await reload('reload');
    await unloadModuleFromMemory(client, 'm');
    expect(h.deleted.sort()).toEqual(['before', 'dropped', 'kept']);
  });
});

describe('NB133: a reload answers what of the module does not run', () => {
  const FILES = 'm runs without a part of it: commands/ask.js (ask.js is broken), hooks.js (no such file) did not load.';
  beforeEach(() => { manifestOf('m'); manifestOf('n'); });

  it('names each file that did not load and why, on a success', async () => {
    h.notLoaded = [{ file: 'commands/ask.js', error: 'ask.js is broken' }, { file: 'hooks.js', error: 'no such file' }];
    expect(await reloadModule(client, 'm')).toEqual({ success: true, moduleName: 'm', duration: expect.any(Number), note: FILES });
    expect(await reloadModules(client, ['m', 'n'])).toMatchObject({ success: true, reloaded: ['m', 'n'], notes: [{ moduleName: 'm', note: FILES }] });
  });

  it('says that a changed main file needs a restart', async () => {
    h.oldMains = ['lib', ''];
    expect((await reloadModule(client, 'm')).note).toBe('The main file in the package.json of m/lib and m changed, but Node keeps the one it read first until the bot process ends, so this change needs a restart of the bot.');
  });

  it('a file that did not load and a changed main file: two sentences, in the answer and in the log', async () => {
    h.notLoaded = [{ file: 'commands/ask.js', error: 'ask.js is broken' }, { file: 'hooks.js', error: 'no such file' }];
    h.oldMains = ['lib'];
    const both = `${FILES} The main file in the package.json of m/lib changed, but Node keeps the one it read first until the bot process ends, so this change needs a restart of the bot.`;
    expect((await reloadModule(client, 'm')).note).toBe(both);
    expect(vi.mocked(console.warn).mock.calls).toEqual([[`[Reloader] ${both}`]]);
  });

  it('a module that loaded whole has no note', async () => {
    expect('note' in await reloadModule(client, 'm')).toBe(false);
    expect('notes' in await reloadModules(client, ['m', 'n'])).toBe(false);
  });
});

describe('NB133: a process that stopped serving while it compiled', () => {
  afterEach(() => setStoppedServingHook(null));

  it.each(['reload', 'bulk reload'])('%s: nothing is unloaded or loaded, and the answer says why', async how => {
    manifestOf('m');
    const old = fakeModule('m');
    h.modules.set('m', old);
    h.compile = cb => { setStoppedServingHook(() => true); cb(null, '', ''); };
    const result: any = how === 'reload' ? await reloadModule(client, 'm') : (await reloadModules(client, ['m'])).failed[0];
    expect(result.error).toBe(STOPPED_SERVING_TEXT);
    expect(h.order).toEqual([]);
    expect(h.modules.get('m')).toBe(old);
  });
});

describe('NB164: a process that stopped serving', () => {
  afterEach(() => setStoppedServingHook(null));
  const stop = () => setStoppedServingHook(() => true);

  it('before the load: the answer says so, also for a module that is not there, and records no load failure', async () => {
    stop();
    const result = await loadModuleUnmarked(client, 'm');
    expect(result).toEqual({ success: false, moduleName: 'm', error: STOPPED_SERVING_TEXT, duration: expect.any(Number) });
    expect(result.duration).toBeLessThan(SMALL);
    expect(getLoadFailures()).toEqual([]);
  });

  it.each(['load', 'bulk reload'])('while the files of the module are read, %s: the running copy stays, and the answer says why', async how => {
    manifestOf('m');
    const old = fakeModule('m');
    h.modules.set('m', old);
    const real = fs.promises.readdir as (...args: any[]) => any;
    vi.spyOn(fs.promises, 'readdir').mockImplementation(((...args: any[]) => { stop(); return real(...args); }) as any);
    if (how === 'load') {
      const result = await loadModuleUnmarked(client, 'm');
      expect(result).toEqual({ success: false, moduleName: 'm', error: STOPPED_SERVING_TEXT, duration: expect.any(Number) });
      expect(result.duration).toBeLessThan(SMALL);
    } else {
      expect(await reloadModules(client, ['m'])).toMatchObject({ success: false, reloaded: [], failed: [{ moduleName: 'm', error: STOPPED_SERVING_TEXT }] });
    }
    expect(h.order).toEqual([]);
    expect(h.modules.get('m')).toBe(old);
  });

  it('during a compile that failed, a bulk reload: the answer is that the bot stopped, and no load failure is recorded', async () => {
    manifestOf('m');
    h.compile = cb => { stop(); cb(Object.assign(new Error('Command failed: tsc'), { stdout: '', stderr: 'tsc was ended' })); };
    expect((await reloadModules(client, ['m'])).failed).toEqual([{ moduleName: 'm', error: STOPPED_SERVING_TEXT }]);
    expect(getLoadFailures()).toEqual([]);
  });
});

describe('NB164: a module left out for an intent whose files no longer compile', () => {
  const failsIn = (...modules: string[]) => {
    h.compile = cb => cb(Object.assign(new Error('Command failed: tsc'), { stdout: modules.map(name => `src/bot/modules/${name}/a.ts(1,1): error TS2322: ${name} is wrong.`).join('\n'), stderr: '' }));
  };
  beforeEach(() => { manifestOf('m'); noteIntentLeftOut('m', 'Needs the GuildVoiceStates gateway intent.', null); });

  it('its own files among others: the intent is no longer the reason', async () => {
    failsIn('n', 'm');
    expect(await reloadModule(client, 'm')).toMatchObject({ success: false });
    expect(intentLeftOut().has('m')).toBe(false);
  });

  it('only files of another module: the intent stays the reason', async () => {
    failsIn('n');
    expect(await reloadModule(client, 'm')).toMatchObject({ success: false });
    expect(intentLeftOut().get('m')?.reason).toBe('Needs the GuildVoiceStates gateway intent.');
  });
});

describe('NB145: a module that another machine of the bot runs', () => {
  const HERE = getNodeName();
  const onDiscord = (...names: string[]) => { h.onDiscord = names.map(name => ({ id: name, name, type: 1 })); };
  beforeEach(() => {
    onDiscord('m-cmd', 'n-cmd');
    h.others = { runs: ['BRAVO'], unreported: [] };
    for (const name of ['m', 'n']) {
      manifestOf(name);
      h.modules.set(name, fakeModule(name, () => undefined));
    }
    h.load = async () => { throw new Error('boom'); };
  });
  afterEach(async () => {
    h.others = null;
    h.modules.clear();
    await removeUnservedCommands(client);
  });
  const NOT_HERE = (name: string) => `${name} does not run on this machine (${HERE}) now, because it failed to load (boom). It runs on BRAVO. Reload it, update it or restart this machine's bot to try again.`;

  it('a reload that fails: its commands stay, and the answer names where it runs and where not', async () => {
    expect((await reloadModule(client, 'm')).error).toBe(NOT_HERE('m'));
    expect(h.deleted).toEqual([]);
    expect(h.registrations).toBe(0);
    expect(logs).toContain('[Reloader] Kept the commands of m on Discord (m-cmd): m runs on BRAVO');
  });

  it('a bulk reload that fails: the same for each module', async () => {
    const result = await reloadModules(client, ['m', 'n']);
    expect(result.failed).toEqual(['m', 'n'].map(moduleName => ({ moduleName, error: NOT_HERE(moduleName) })));
    expect(h.deleted).toEqual([]);
  });

  it('an unload: its commands stay until no other machine runs it', async () => {
    expect(await unloadModuleFromMemory(client, 'm')).toMatchObject({ success: true });
    expect(h.deleted).toEqual([]);
    expect(h.registrations).toBe(0);
    expect(await unloadModuleFromMemory(client, 'm')).toMatchObject({ success: true });
    expect(h.deleted).toEqual([]);
    await removeUnservedCommands(client);
    expect(h.deleted).toEqual([]);
    h.others = null;
    await removeUnservedCommands(client);
    expect(h.deleted).toEqual(['m-cmd']);
  });

  it('the look at the kept commands leaves a module alone that is starting, being reloaded or runs here again', async () => {
    await unloadModuleFromMemory(client, 'm');
    h.others = null;
    markReloading('m');
    await removeUnservedCommands(client);
    unmarkReloading('m');
    expect(h.deleted).toEqual([]);
    startModule('m', 's1', '1.0.0', dataPath('rm5mods', 'm'));
    await removeUnservedCommands(client);
    expect(h.deleted).toEqual([]);
    _resetModuleCrashes();
    h.modules.set('m', fakeModule('m', () => undefined));
    await removeUnservedCommands(client);
    expect(h.deleted).toEqual([]);
  });

  it('a reload whose new copy lacks a command that another machine serves: it stays until no other version runs there', async () => {
    h.load = async () => fakeModule('m');
    expect(await reloadModule(client, 'm')).toMatchObject({ success: true });
    expect(h.deleted).toEqual([]);
    expect(logs).toContain('[Reloader] Kept the commands of m on Discord (m-cmd): another version of m runs on BRAVO');
    h.others = null;
    await removeUnservedCommands(client);
    expect(h.deleted).toEqual(['m-cmd']);
  });

  it.each([[null], ['connect ECONNREFUSED']])('a load of another version: the row names it before its commands are registered (the write answers %s)', async fails => {
    h.tellFails = fails;
    h.modules.set('m', { ...fakeModule('m'), sha: 's1' });
    h.load = async () => ({ ...fakeModule('m'), sha: 's2' });
    expect(await loadModuleUnmarked(client, 'm')).toMatchObject({ success: true });
    expect(h.order).toEqual(['unload m', 'load m', 'tell m s2', 'register']);
    expect(errors).toEqual(fails === null ? [] : ['[Reloader] Could not record in the database which version of m runs on this machine (connect ECONNREFUSED); a later check tries again, and until then another machine may delete the commands of this version from Discord']);
  });

  it('a load of the version that ran writes no row', async () => {
    h.modules.set('m', { ...fakeModule('m'), sha: 's1' });
    h.load = async () => ({ ...fakeModule('m'), sha: 's1' });
    await loadModuleUnmarked(client, 'm');
    expect(h.order).toEqual(['unload m', 'load m']);
  });

  it.each([[null], ['connect ECONNREFUSED']])('a bulk reload: the row of each module whose running version changed is corrected before any registration (the write answers %s)', async fails => {
    h.tellFails = fails;
    h.others = null;
    manifestOf('o');
    h.modules.delete('m');
    for (const name of ['n', 'o']) h.modules.set(name, { ...fakeModule(name), sha: 's1' });
    h.load = async ({ name }) => {
      if (name === 'n') throw new Error('boom');
      return { ...fakeModule(name), sha: name === 'm' ? 's2' : 's1' };
    };
    h.modules.get('n').commands = [{ name: 'n-cmd' }];
    expect(await reloadModules(client, ['m', 'n', 'o'])).toMatchObject({ reloaded: ['m', 'o'] });
    expect(h.order.filter(step => /^(tell|register)/.test(step))).toEqual(['tell m s2', 'tell n undefined', 'register', 'register']);
    const failed = (name: string) => `[Reloader] Could not record in the database which version of ${name} runs on this machine (connect ECONNREFUSED); a later check tries again, and until then another machine may delete the commands of this version from Discord`;
    expect(errors.filter(line => line.includes('Could not record'))).toEqual(fails === null ? [] : ['m', 'n'].map(failed));
  });

  it('with Auto Cleanup off the commands are kept for later too, and go once no other machine runs the module', async () => {
    autoCleanupOff();
    await unloadModuleFromMemory(client, 'm');
    expect(h.deleted).toEqual([]);
    h.others = null;
    await removeUnservedCommands(client);
    expect(h.deleted).toEqual(['m-cmd']);
  });
});
