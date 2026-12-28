import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// NB159: a command that an update, a reload or an uninstall leaves without an owner is deleted from Discord whatever
// Auto Cleanup says, under the same guards; the full sweep still asks the switch. The real apply, removeDeadCommands and
// registerCommands over a registry, shared tables and a Discord of the test, with a fake load and compile.

const h = vi.hoisted(() => {
  process.env.GUILD_ID = 'g-test';
  return {
    running: null as null | { commands: any[] },
    onDiscord: new Map<string, any>(),
    inGuild: new Map<string, any>(),
    framework: [] as any[],
    ofModules: (): any[] => [],
    deleted: [] as string[],
    beforeDelete: null as null | ((id: string) => Promise<void>),
    notLoaded: [] as Array<{ file: string; error: string }>,
    /** The registration that follows a removal; null for none. */
    register: null as null | ((client: any, options: any) => Promise<unknown>),
  };
});

vi.mock('../../src/bot/internalSetup/utils/moduleReloader', async orig => {
  const real = await orig<any>();
  const { reloaderMock } = await import('../helpers/nb6FakeLoader');
  return { ...real, ...reloaderMock };
});
vi.mock('../../src/bot/internalSetup/utils/moduleLoader', async orig => ({ ...(await orig<any>()), filesThatDidNotLoad: () => h.notLoaded }));
vi.mock('../../src/bot/internalSetup/utils/getLocalCommands', () => ({ default: () => [...h.framework, ...h.ofModules()] }));
vi.mock('../../src/bot/internalSetup/utils/commandUtils', () => ({ reRegisterSlashCommands: async (client: any, options: any) => h.register?.(client, options) ?? null }));
vi.mock('../../src/bot/internalSetup/utils/dataManager', async orig => ({
  ...(await orig<any>()),
  loadGlobalData: () => ({ guildId: 'g-test' }),
  saveGlobalData: () => true,
}));

import fs from 'fs';
import path from 'path';
import { Collection } from 'discord.js';
import { dataPath } from '../../src/utils/dataRoot';
import registerCommands from '../../src/bot/internalSetup/events/clientReady/registerCommands';
import { clearLoadFailures, recordLoadFailure } from '../../src/bot/internalSetup/utils/loadFailures';
import { setModuleApplyClient } from '../../src/bot/internalSetup/utils/moduleApply';
import { startShaOf } from '../../src/bot/internalSetup/utils/moduleCrashes';
import { getModuleRegistry } from '../../src/bot/internalSetup/utils/moduleRegistry';
import { commandsOf, removeDeadCommands, removeUnservedCommands } from '../../src/bot/internalSetup/utils/moduleReloader';
import { applyRig, reloaderFakes } from '../helpers/nb6ApplyRig';

const rig = applyRig();
const fakes = { ...reloaderFakes };
const files = (version: string) => ({ 'module.json': JSON.stringify({ name: 'm', version }) });
/** A name that starts with test- is a testOnly command. */
const command = (name: string): any => ({ name, description: 'd', testOnly: name.startsWith('test-') });
const module = (...names: string[]): any => ({ manifest: { name: 'm' }, sha: startShaOf('m'), commands: names.map(command) });
/** Another module, which runs throughout. */
const N: any = { manifest: { name: 'n' }, commands: [{ name: 'shared', description: 'd' }] };
const client: any = {
  guilds: { cache: new Map() },
  application: { commands: {
    fetch: async (o?: any) => new Collection<string, any>(o?.guildId ? h.inGuild : h.onDiscord),
    create: async () => ({}),
    edit: async () => ({}),
    delete: async (id: string, guildId?: string) => {
      await h.beforeDelete?.(id);
      if (!(guildId ? h.inGuild : h.onDiscord).delete(id)) throw Object.assign(new Error('Unknown application command'), { code: 10063 });
      h.deleted.push(id);
    },
  } },
};
const CONFIG = () => dataPath('global', 'appstore', 'config.json');
let commandsIn: Record<string, string[]>;

function autoCleanup(on: boolean | null): void {
  fs.rmSync(CONFIG(), { force: true });
  if (on === null) return;
  fs.mkdirSync(path.dirname(CONFIG()), { recursive: true });
  fs.writeFileSync(CONFIG(), JSON.stringify({ autoCleanup: on }));
}

function onDiscord(...names: string[]): void {
  const entries = (testOnly: boolean) => new Map(names.filter(name => name.startsWith('test-') === testOnly).map(name => [name, { id: name, name, type: 1 }]));
  h.onDiscord = entries(false);
  h.inGuild = entries(true);
}

/** BRAVO's row says that it runs this version of m. */
function bravoRuns(sha: string): void {
  rig.state.rows.machines.set('BRAVO', { name: 'BRAVO', live: true });
  const rows = rig.state.rows.moduleStatus.get('m') ?? new Map();
  rows.set('BRAVO', { node_name: 'BRAVO', sha, state: 'applied', error: null, at: '2026-12-27T10:00:00.000Z', process_id: 'p-BRAVO', seq: 1 });
  rig.state.rows.moduleStatus.set('m', rows);
  rig.state.rows.setRunning('BRAVO', 'm', sha);
}

/** Version one runs with these commands, and version two is published with those. */
async function versions(one: string[], two: string[]): Promise<{ one: string; two: string }> {
  commandsIn = { '1.0.0': one, '2.0.0': two };
  const s = await rig.inPlace('m', files('1.0.0'));
  h.running = module(...one);
  return { one: s, two: await rig.publish('m', files('2.0.0'), '2.0.0') };
}

beforeEach(async () => {
  clearLoadFailures();
  await rig.setup();
  setModuleApplyClient(client);
  h.ofModules = (await vi.importActual<any>('../../src/bot/internalSetup/utils/getLocalCommands')).default;
  const registry = getModuleRegistry();
  vi.spyOn(registry, 'getModule').mockImplementation(() => (h.running as any) ?? undefined);
  vi.spyOn(registry, 'getAllModules').mockImplementation(() => [...(h.running ? [h.running as any] : []), N]);
  vi.spyOn(registry, 'unloadModule').mockImplementation(async () => { h.running = null; return true; });
  h.running = null;
  h.framework = [];
  h.notLoaded = [];
  h.beforeDelete = null;
  h.register = null;
  onDiscord();
  await removeUnservedCommands(client);
  h.deleted = [];
  const real = await vi.importActual<typeof import('../../src/bot/internalSetup/utils/moduleReloader')>('../../src/bot/internalSetup/utils/moduleReloader');
  reloaderFakes.unloadModuleUnmarked = (c, name) => real.unloadModuleUnmarked(c as any, name);
  reloaderFakes.loadModuleUnmarked = async (_client, name) => {
    const unloaded = h.running ? commandsOf(h.running as any) : [];
    const { version } = JSON.parse(rig.live('m')!['module.json'].toString());
    h.running = module(...commandsIn[version]);
    return { success: true, moduleName: name, late: false, unloaded };
  };
});
afterEach(async () => {
  Object.assign(reloaderFakes, fakes);
  clearLoadFailures();
  setModuleApplyClient(null);
  fs.rmSync(CONFIG(), { force: true });
  await rig.teardown();
});

describe.each<[string, boolean | null]>([['off', false], ['never set', null], ['on', true]])('with Auto Cleanup %s', (_what, on) => {
  beforeEach(() => autoCleanup(on));

  it('an update that renames a command: the old name is deleted, and nothing else', async () => {
    onDiscord('Pat', 'other');
    const { two } = await versions(['Pat'], ['Pat React']);
    expect(await rig.apply('m', two)).toMatchObject({ outcome: 'applied' });
    expect(h.deleted).toEqual(['Pat']);
  });

  it('an update that drops a command: it is deleted, and one that another module has as well stays', async () => {
    onDiscord('kept', 'dropped', 'shared', 'other');
    const { two } = await versions(['kept', 'dropped', 'shared'], ['kept']);
    expect(await rig.apply('m', two)).toMatchObject({ outcome: 'applied' });
    expect(h.deleted).toEqual(['dropped']);
  });

  it.each(['ping', 'test-ping'])('an update that drops a command which the bot itself has as well (%s): that one stays', async own => {
    h.framework = [command(own)];
    onDiscord('kept', own, 'dropped', 'test-dropped');
    const { two } = await versions(['kept', own, 'dropped', 'test-dropped'], ['kept']);
    expect(await rig.apply('m', two)).toMatchObject({ outcome: 'applied' });
    expect(h.deleted.sort()).toEqual(['dropped', 'test-dropped']);
  });

  it('an uninstall: every command of the module is deleted', async () => {
    onDiscord('one', 'two', 'other');
    await versions(['one', 'two'], []);
    await rig.unpublish('m');
    expect(await rig.apply('m', 'absent')).toMatchObject({ outcome: 'applied' });
    expect(h.deleted.sort()).toEqual(['one', 'two']);
  });

  it('another machine on the old version: the dropped command stays until that machine runs the new one', async () => {
    onDiscord('Pat');
    const sha = await versions(['Pat'], ['Pat React']);
    bravoRuns(sha.one);
    expect(await rig.apply('m', sha.two)).toMatchObject({ outcome: 'applied' });
    await removeUnservedCommands(client);
    expect(h.deleted).toEqual([]);
    expect(rig.state.lines).toContain('[Reloader] Kept the commands of m on Discord (Pat): another version of m runs on BRAVO');
    bravoRuns(sha.two);
    await removeUnservedCommands(client);
    expect(h.deleted).toEqual(['Pat']);
  });

  it('a command file that did not load: nothing is deleted until a load in which every command file loads', async () => {
    onDiscord('kept', 'broken');
    h.running = module('kept');
    h.notLoaded = [{ file: 'commands/broken.js', error: 'boom' }];
    await removeDeadCommands(client, 'm', commandsOf(module('kept', 'broken')));
    expect(h.deleted).toEqual([]);
    h.notLoaded = [];
    await removeDeadCommands(client, 'm', []);
    expect(h.deleted).toEqual(['broken']);
  });

  it('an update that fails and is put back: the commands of the version put back stay', async () => {
    onDiscord('Pat', 'Pat React');
    const { two } = await versions(['Pat'], ['Pat React']);
    const load = reloaderFakes.loadModuleUnmarked;
    let loads = 0;
    reloaderFakes.loadModuleUnmarked = async (c, name) => {
      if (++loads === 1) recordLoadFailure('m');
      return load(c, name);
    };
    expect(await rig.apply('m', two)).toMatchObject({ outcome: 'failed', kept: 'previous' });
    expect(h.deleted).toEqual([]);
    await removeUnservedCommands(client);
    expect(h.deleted).toEqual(['Pat React']);
  });
});

describe('the full sweep', () => {
  it('NB164: is no part of the registration after a removal: a command that no module has stays until the next full registration', async () => {
    autoCleanup(true);
    onDiscord('dropped', 'left', 'shared');
    let registered: unknown;
    h.register = async (c, options) => { registered = await registerCommands(c, options); };
    await removeDeadCommands(client, 'm', commandsOf(module('dropped')));
    expect(registered).toMatchObject({ sweep: 'off', deleted: 0 });
    expect([...h.onDiscord.keys()]).toEqual(['left', 'shared']);
    expect(await registerCommands(client)).toMatchObject({ sweep: 'done' });
    expect([...h.onDiscord.keys()]).toEqual(['shared']);
  });

  it.each<[string, boolean | null]>([['off', false], ['never set', null]])('with Auto Cleanup %s a full registration deletes nothing', async (_what, on) => {
    autoCleanup(on);
    onDiscord('of another bot');
    expect(await registerCommands(client)).toMatchObject({ sweep: 'off', deleted: 0, failed: 0 });
    expect(h.deleted).toEqual([]);
  });

  it.each([[1], [2]])('that meets the delete of an uninstall at one command, request %i answered first: it is deleted once, and neither reports a failure', async first => {
    autoCleanup(true);
    onDiscord('dropped');
    let both!: () => void;
    const met = new Promise<void>(resolve => { both = resolve; });
    let asked = 0;
    h.beforeDelete = async () => {
      const request = ++asked;
      if (request === 2) both();
      await met;
      if (request !== first) await new Promise(resolve => setImmediate(resolve));
    };
    const [swept] = await Promise.all([registerCommands(client), removeDeadCommands(client, 'm', commandsOf(module('dropped')))]);
    expect(asked).toBe(2);
    expect(h.deleted).toEqual(['dropped']);
    expect(swept).toMatchObject({ sweep: 'done', failed: 0 });
    expect(rig.state.lines.filter(line => /Failed to delete|Error deleting/.test(line))).toEqual([]);
  });
});
