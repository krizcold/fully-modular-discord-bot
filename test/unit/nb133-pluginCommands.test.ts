import fs from 'fs';
import path from 'path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

// NB133: a load of plugin-runtime that could not read its plugins says so on the loaded module, and the plugin commands
// then stay on Discord. Its real hooks, command list and store, the real registry and the real removeDeadCommands.

const h = vi.hoisted(() => ({ onDiscord: [] as Array<{ id: string; name: string; type: number }>, deleted: [] as string[], failInstall: false }));

vi.mock('../../src/bot/internalSetup/events/clientReady/registerCommands', async orig => ({ ...(await orig<any>()), isAutoCleanupEnabled: () => true }));
vi.mock('../../src/bot/internalSetup/utils/commandUtils', () => ({ reRegisterSlashCommands: async () => null }));
vi.mock('../../src/bot/internalSetup/utils/clientApplication', () => ({
  resolveClientApplication: async () => ({ commands: { fetch: async () => h.onDiscord, delete: async (id: string) => { h.deleted.push(id); } } }),
}));
vi.mock('../../src/bot/internalSetup/utils/modTools', async orig => {
  const real = await orig<any>();
  return { ...real, modToolsEntries: (list: unknown) => { if (h.failInstall) throw new Error('boom'); return real.modToolsEntries(list); } };
});
vi.mock('../../src/bot/modules/plugin-runtime/runtime/panels', () => ({ syncPanels: () => undefined, dropPanels: () => undefined }));
vi.mock('../../src/bot/modules/plugin-runtime/runtime/dispatch', () => ({}));
vi.mock('../../src/bot/modules/plugin-runtime/runtime/ipc', () => ({ setupPluginIpc: () => undefined, teardownPluginIpc: () => undefined }));
vi.mock('../../src/bot/modules/plugin-runtime/runtime/intents', () => ({ intentsForLogin: async () => [] }));
vi.mock('../../src/bot/modules/plugin-runtime/runtime/timers', () => ({ startClock: () => undefined, stopClock: () => undefined }));

import { dataPath } from '../../src/utils/dataRoot';
import { createHandlerMaps } from '../../src/bot/internalSetup/utils/moduleHandlers';
import { runLoadHooks } from '../../src/bot/internalSetup/utils/moduleHooks';
import { getModuleRegistry, resetModuleRegistry } from '../../src/bot/internalSetup/utils/moduleRegistry';
import { commandsOf, removeDeadCommands } from '../../src/bot/internalSetup/utils/moduleReloader';
import { validatePlugin } from '../../src/bot/modules/plugin-runtime/engine/validate';
import * as hooks from '../../src/bot/modules/plugin-runtime/hooks';

const NAME = 'plugin-runtime';
const FILE = dataPath('global', NAME, 'plugins.json');
let client: any;

function store(...names: string[]): void {
  const triggers = names.map(name => ({ id: `t-${name}`, type: 'slashCommand', name, description: `About ${name}`, testOnly: false, options: [], actions: [{ type: 'reply', content: 'ok' }] }));
  const result = validatePlugin({ formatVersion: 1, id: 'p', name: 'p', description: '', enabled: true, variables: [], triggers });
  if (!result.ok) throw new Error(JSON.stringify(result.errors));
  fs.mkdirSync(path.dirname(FILE), { recursive: true });
  fs.writeFileSync(FILE, JSON.stringify({ plugins: { p: result.plugin } }));
}

/** A reload as the reloader does it: the old copy unloaded, a new one registered and its onLoad run, the dropped commands handed over. */
async function load(): Promise<any> {
  const registry = getModuleRegistry();
  const old = registry.getModule(NAME);
  const unloaded = old ? commandsOf(old) : [];
  if (old) await registry.unloadModule(NAME);
  const module = {
    manifest: { name: NAME, version: '1.0.0', displayName: 'Plugins' }, path: `/modules/${NAME}`,
    events: new Map(), panels: [], exports: new Map(), importedFiles: [], commands: [], hooks,
  } as any;
  registry.register(module);
  await runLoadHooks(client, [module]);
  await removeDeadCommands(client, NAME, unloaded);
  return module;
}
const names = (module: any) => module.commands.map((c: any) => c.name);

beforeEach(() => {
  for (const level of ['log', 'warn', 'error'] as const) vi.spyOn(console, level).mockImplementation(() => undefined);
  client = { isReady: () => false };
  createHandlerMaps(client);
  resetModuleRegistry();
  getModuleRegistry().setClient(client);
  h.onDiscord = ['one', 'two'].map(name => ({ id: name, name, type: 1 }));
  h.deleted = [];
  h.failInstall = false;
});
afterEach(async () => {
  await getModuleRegistry().unloadModule(NAME);
  vi.restoreAllMocks();
  resetModuleRegistry();
  fs.rmSync(path.dirname(FILE), { recursive: true, force: true });
});

it.each<[string, () => void, () => void]>([
  ['is not readable', () => fs.writeFileSync(FILE, '{"plugins":'), () => undefined],
  ['is not there', () => fs.rmSync(FILE), () => undefined],
  ['is there, and the install of its commands throws', () => { h.failInstall = true; }, () => { h.failInstall = false; }],
])('the plugin list %s at a reload: no plugin command is deleted, and the sync that reads it again knows the commands', async (_what, spoil, mend) => {
  store('one', 'two');
  expect(names(await load())).toEqual(['one', 'two']);
  spoil();
  const module = await load();
  expect(names(module)).toEqual([]);
  expect(module.commandsUnknown).toBe(true);
  expect(h.deleted).toEqual([]);

  mend();
  store('one');
  const { invalidateCache } = await import('../../src/bot/modules/plugin-runtime/runtime/store');
  invalidateCache();
  hooks.syncFromStore(client);
  expect(names(module)).toEqual(['one']);
  expect(module.commandsUnknown).toBe(false);
  await load();
  expect(h.deleted).toEqual(['two']);
});

it('a plugin list that was read and dropped a command: that command is deleted', async () => {
  store('one', 'two');
  await load();
  store('one');
  await load();
  expect(h.deleted).toEqual(['two']);
});
