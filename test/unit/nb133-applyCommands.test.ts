import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// NB133: what an apply does with the commands of the copies it unloaded, and what it answers when a part of the version
// did not load. The real removeDeadCommands over a registry and a Discord of the test, with a fake load and compile.

const h = vi.hoisted(() => ({
  running: null as null | { commands: any[] },
  onDiscord: [] as Array<{ id: string; name: string; type: number }>,
  deleted: [] as string[],
}));

vi.mock('../../src/bot/internalSetup/utils/moduleReloader', async orig => {
  const real = await orig<any>();
  const { reloaderMock } = await import('../helpers/nb6FakeLoader');
  return { ...real, ...reloaderMock };
});
vi.mock('../../src/bot/internalSetup/events/clientReady/registerCommands', async orig => ({ ...(await orig<any>()), isAutoCleanupEnabled: () => true }));
vi.mock('../../src/bot/internalSetup/utils/commandUtils', () => ({ reRegisterSlashCommands: async () => null }));
vi.mock('../../src/bot/internalSetup/utils/clientApplication', () => ({
  resolveClientApplication: async () => ({ commands: { fetch: async () => h.onDiscord, delete: async (id: string) => { h.deleted.push(id); } } }),
}));

import path from 'path';
import { applyRig, reloaderFakes } from '../helpers/nb6ApplyRig';
import { publisherAnswer } from '../../src/bot/internalSetup/utils/moduleApply';
import { endStart, markLate, startModule, type ModuleStart } from '../../src/bot/internalSetup/utils/moduleCrashes';
import { clearLoadFailures, recordLoadFailure } from '../../src/bot/internalSetup/utils/loadFailures';
import { ModuleLoader } from '../../src/bot/internalSetup/utils/moduleLoader';
import { getModuleRegistry } from '../../src/bot/internalSetup/utils/moduleRegistry';
import { commandsOf, removeDeadCommands, removeUnservedCommands, type CapturedCommand } from '../../src/bot/internalSetup/utils/moduleReloader';

const rig = applyRig();
const files = (version: string) => ({ 'module.json': JSON.stringify({ name: 'm', version }) });
const fakes = { ...reloaderFakes };
const module = (...names: string[]): any => ({ manifest: { name: 'm' }, commands: names.map(name => ({ name, description: 'd' })) });
const V1 = ['kept', 'dropped'];
const V2 = ['kept', 'added'];
const V3 = ['kept', 'newest'];
let starts: ModuleStart[];
/** Extra fields of the answer of the load of version two. */
let ofSecond: Record<string, unknown>;

/** Version one runs, and version two is published; each load unloads the running copy and registers the version in the source folder. */
async function versionOneRuns(): Promise<string> {
  await rig.inPlace('m', files('1.0.0'));
  h.running = module(...V1);
  const u = await rig.publish('m', files('2.0.0'), '2.0.0');
  reloaderFakes.loadModuleUnmarked = async (_client, name) => {
    const unloaded: CapturedCommand[] = h.running ? commandsOf(h.running as any) : [];
    const { version } = JSON.parse(rig.live('m')!['module.json'].toString());
    const second = version === '2.0.0';
    h.running = module(...(second ? V2 : version === '3.0.0' ? V3 : V1));
    return { success: true, moduleName: name, late: false, unloaded, ...(second ? ofSecond : {}) };
  };
  return u;
}

beforeEach(async () => {
  clearLoadFailures();
  await rig.setup();
  const registry = getModuleRegistry();
  vi.spyOn(registry, 'getModule').mockImplementation(() => (h.running as any) ?? undefined);
  vi.spyOn(registry, 'getAllModules').mockImplementation(() => (h.running ? [h.running as any] : []));
  vi.spyOn(registry, 'unloadModule').mockImplementation(async () => { h.running = null; return true; });
  h.running = null;
  await removeUnservedCommands({} as any);
  h.onDiscord = ['kept', 'dropped', 'added', 'other'].map(name => ({ id: name, name, type: 1 }));
  h.deleted = [];
  starts = [];
  ofSecond = {};
});
afterEach(async () => {
  Object.assign(reloaderFakes, fakes);
  clearLoadFailures();
  await rig.teardown();
});

describe('the commands on Discord after an apply', () => {
  it('an update that loads: only the command it dropped is deleted', async () => {
    const u = await versionOneRuns();
    expect(await rig.apply('m', u)).toMatchObject({ outcome: 'applied' });
    expect(h.deleted).toEqual(['dropped']);
  });

  /** An apply of version two that fails, after which version one runs again. */
  async function failsHere(u: string): Promise<void> {
    let first = true;
    const load = reloaderFakes.loadModuleUnmarked;
    reloaderFakes.loadModuleUnmarked = async (client, name) => {
      if (first) recordLoadFailure('m');
      first = false;
      return load(client, name);
    };
    expect(await rig.apply('m', u)).toMatchObject({ outcome: 'failed', kept: 'previous' });
    reloaderFakes.loadModuleUnmarked = load;
  }

  it('an update that fails: nothing is deleted at once; on the only machine a reload of the version put back deletes what only the failed one had', async () => {
    await failsHere(await versionOneRuns());
    expect(h.deleted).toEqual([]);
    await removeDeadCommands({} as any, 'm', commandsOf(module(...V1)));
    expect(h.deleted).toEqual(['added']);
  });

  it('an update that fails, then a version that loads: what that version does not have is deleted', async () => {
    await failsHere(await versionOneRuns());
    expect(await rig.apply('m', await rig.publish('m', files('3.0.0'), '3.0.0'))).toMatchObject({ outcome: 'applied' });
    expect(h.deleted.sort()).toEqual(['added', 'dropped']);
  });

  it('two machines, the update applied on one and failed on the other: the commands of the new version stay on Discord', async () => {
    const u = await versionOneRuns();
    h.onDiscord = h.onDiscord.filter(c => c.name !== 'added');
    expect(await rig.apply('m', u)).toMatchObject({ outcome: 'applied' });
    expect(h.deleted).toEqual(['dropped']);
    // The registration of the machine that applied it.
    h.onDiscord = ['kept', 'added', 'other'].map(name => ({ id: name, name, type: 1 }));
    const rows = rig.state.rows;
    await rig.teardown();
    await rig.setup();
    h.deleted = [];
    h.running = null;
    const again = await versionOneRuns();
    expect(again).toBe(rows.modules.get('m')?.sha);
    await failsHere(again);
    expect(commandsOf(h.running as any).map(c => c.name)).toEqual(V1);
    expect(h.deleted).toEqual([]);
  });

  it('an update that fails, then an uninstall: the commands of both versions are deleted', async () => {
    await failsHere(await versionOneRuns());
    const real = await vi.importActual<typeof import('../../src/bot/internalSetup/utils/moduleReloader')>('../../src/bot/internalSetup/utils/moduleReloader');
    reloaderFakes.unloadModuleUnmarked = (client, name) => real.unloadModuleUnmarked(client as any, name);
    await rig.unpublish('m');
    expect(await rig.apply('m', 'absent')).toMatchObject({ outcome: 'applied' });
    expect(h.deleted.sort()).toEqual(['added', 'dropped', 'kept']);
  });

  it('an update that fails, no copy running afterwards, then an uninstall: the commands of the failed version are deleted', async () => {
    await failsHere(await versionOneRuns());
    h.running = null;
    const real = await vi.importActual<typeof import('../../src/bot/internalSetup/utils/moduleReloader')>('../../src/bot/internalSetup/utils/moduleReloader');
    reloaderFakes.unloadModuleUnmarked = (client, name) => real.unloadModuleUnmarked(client as any, name);
    await rig.unpublish('m');
    expect(await rig.apply('m', 'absent')).toMatchObject({ outcome: 'applied' });
    expect(h.deleted.sort()).toEqual(['added', 'dropped', 'kept']);
  });

  async function late(endsInLoad = false): Promise<ModuleStart> {
    const u = await versionOneRuns();
    const load = reloaderFakes.loadModuleUnmarked;
    reloaderFakes.loadModuleUnmarked = async (client, name) => {
      const out = await load(client, name);
      if (starts.length > 0) return out;
      const begun = startModule(name, u, '2.0.0', path.join(rig.state.source, name));
      if (typeof begun === 'string') throw new Error(begun);
      begun.turnAt = Date.now();
      markLate(begun);
      starts.push(begun);
      if (endsInLoad) await endStart(begun, 'ok');
      return { ...out, start: begun, late: true };
    };
    expect(await rig.apply('m', u)).toMatchObject({ outcome: 'loaded' });
    if (!endsInLoad) expect(h.deleted).toEqual([]);
    return starts[0];
  }

  it('an update whose start-up code still runs: the dropped command is deleted once that code has finished', async () => {
    await endStart(await late(), 'ok');
    expect(h.deleted).toEqual(['dropped']);
  });

  it('an update whose start-up code finishes while the load still registers commands: the dropped command is deleted', async () => {
    await late(true);
    expect(h.deleted).toEqual(['dropped']);
  });

  it('an update that failed, then a version whose start-up code still runs: both dropped commands go once that code has finished', async () => {
    await failsHere(await versionOneRuns());
    const load = reloaderFakes.loadModuleUnmarked;
    const u = await rig.publish('m', files('3.0.0'), '3.0.0');
    reloaderFakes.loadModuleUnmarked = async (client, name) => {
      const out = await load(client, name);
      const begun = startModule(name, u, '3.0.0', path.join(rig.state.source, name));
      if (typeof begun === 'string') throw new Error(begun);
      markLate(begun);
      starts.push(begun);
      return { ...out, start: begun, late: true };
    };
    expect(await rig.apply('m', u)).toMatchObject({ outcome: 'loaded' });
    expect(h.deleted).toEqual([]);
    await endStart(starts[0], 'ok');
    expect(h.deleted.sort()).toEqual(['added', 'dropped']);
  });

  it('an update whose start-up code fails later: nothing is deleted, since other machines may run it', async () => {
    await endStart(await late(), { rejected: new Error('no channel') });
    expect(rig.live('m')).toEqual(files('1.0.0'));
    expect(h.deleted).toEqual([]);
  });
});

describe('the answer of an apply whose version runs in part', () => {
  const NOTE = 'm runs without a part of it: events/ready/on.js (boom) did not load.';

  it('applied: the answer names the file and why', async () => {
    const u = await versionOneRuns();
    ofSecond = { note: NOTE };
    const result = await rig.apply('m', u);
    expect(publisherAnswer('update', 'm', '2.0.0', result)).toMatchObject({ outcome: 'applied', text: `m 2.0.0 was updated and loaded on this machine. ${NOTE}` });
  });

  it('loaded with its start-up code running: the same, after the text about that code', async () => {
    const result = { outcome: 'loaded', reason: null, error: null, loaded: true, note: NOTE } as const;
    expect(publisherAnswer('install', 'm', '2.0.0', result).text).toMatch(/then keeps no copy of m\. m runs without a part of it: events\/ready\/on\.js \(boom\) did not load\.$/);
  });

  it('a command file that did not load fails the update: the answer names each file', async () => {
    const u = await versionOneRuns();
    const broken = rig.writeTree(path.join(rig.state.root, 'broken', 'm'), { 'commands/ask.js': "throw new Error('boom');\n", 'panels/main.js': "throw new Error('no id');\n" });
    let first = true;
    const load = reloaderFakes.loadModuleUnmarked;
    reloaderFakes.loadModuleUnmarked = async (client, name) => {
      if (first) {
        recordLoadFailure('m');
        await new ModuleLoader().loadModule({ name: 'm' } as any, broken);
      }
      first = false;
      return load(client, name);
    };
    expect(await rig.apply('m', u)).toMatchObject({ outcome: 'failed', error: 'commands/ask.js (boom), panels/main.js (no id) did not load' });
  });
});
