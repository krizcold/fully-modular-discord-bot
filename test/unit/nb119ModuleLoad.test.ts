import fs from 'fs';
import os from 'os';
import path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// NB119: what the real ModuleLoader makes of a module folder at the start of the bot. A panel that an index file of its
// folder exports again is one panel, and the handlers a module's onLoad and onReady register belong to it, so its unload
// takes them off the client.

const h = vi.hoisted(() => ({ manifests: [] as string[] }));

vi.mock('../../src/bot/internalSetup/utils/pathHelpers', async orig => ({ ...(await orig<any>()), findModuleManifests: () => h.manifests }));

import { registerButtonHandler } from '../../src/bot/internalSetup/events/interactionCreate/buttonHandler';
import { registerModalHandler } from '../../src/bot/internalSetup/events/interactionCreate/modalSubmitHandler';
import { registerDropdownHandler } from '../../src/bot/internalSetup/events/interactionCreate/dropdownHandler';
import { registerReactionHandler } from '../../src/bot/internalSetup/events/messageReactionAdd/reactionHandler';
import { createHandlerMaps, dropModuleHandlers } from '../../src/bot/internalSetup/utils/moduleHandlers';
import { runLoadHooks, runReadyHooks } from '../../src/bot/internalSetup/utils/moduleHooks';
import { ModuleLoader } from '../../src/bot/internalSetup/utils/moduleLoader';
import { getModuleRegistry, resetModuleRegistry } from '../../src/bot/internalSetup/utils/moduleRegistry';
import { PanelManager } from '../../src/bot/internalSetup/utils/panelManager';

let root = '';
let errorTagged: string[];

const PANEL = (id: string) => `export default { id: '${id}', name: '${id}', description: 'd', callback: async () => ({ content: 'View' }), initialize: () => { (globalThis as any).__nb119Inits.push('${id}'); } };\n`;
const inits = (): string[] => (globalThis as any).__nb119Inits;

function moduleFolder(name: string, files: Record<string, string>): { manifest: any; dir: string } {
  const dir = path.join(root, name);
  const manifest = { name, displayName: name, version: '1.0.0', description: 'd', author: 'a', category: 'misc' };
  for (const [file, text] of Object.entries({ 'module.json': JSON.stringify(manifest), ...files })) {
    fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
    fs.writeFileSync(path.join(dir, file), text);
  }
  h.manifests.push(path.join(dir, 'module.json'));
  return { manifest, dir };
}

async function registered(name: string, files: Record<string, string>): Promise<string[]> {
  const { manifest, dir } = moduleFolder(name, files);
  const module = await new ModuleLoader().loadModule(manifest, dir);
  const manager = new PanelManager({} as any);
  for (const panel of module.panels) manager.registerPanel(panel);
  return module.panels.map((p: { id: string }) => p.id);
}

beforeEach(() => {
  vi.stubEnv('NODE_ENV', 'development');
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'nb119-'));
  h.manifests = [];
  (globalThis as any).__nb119Inits = [];
  errorTagged = [];
  resetModuleRegistry();
  vi.spyOn(console, 'log').mockImplementation(() => undefined);
  for (const level of ['warn', 'error'] as const) vi.spyOn(console, level).mockImplementation((...a) => { errorTagged.push(a.map(String).join(' ')); });
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  resetModuleRegistry();
  delete (globalThis as any).__nb119Inits;
  fs.rmSync(root, { recursive: true, force: true });
});

describe('the panels of a module folder', () => {
  it('a panel its folder\'s index file exports again is registered and initialized once, with no line tagged as an error', async () => {
    const ids = await registered('nb119a', {
      'panels/main/index.ts': "export { default } from './mainPanel';\n",
      'panels/main/mainPanel.ts': PANEL('nb119a_main'),
      'panels/other.ts': PANEL('nb119a_other'),
    });
    expect(ids).toEqual(['nb119a_main', 'nb119a_other']);
    expect(inits()).toEqual(['nb119a_main', 'nb119a_other']);
    expect(errorTagged).toEqual([]);
  });

  it('two different panels with one id are still said: the second takes the place of the first', async () => {
    await registered('nb119b', { 'panels/one.ts': PANEL('nb119b_main'), 'panels/two.ts': PANEL('nb119b_main') });
    expect(errorTagged).toEqual(["[PanelManager] Panel 'nb119b_main' already registered, overwriting"]);
  });
});

it('NB126: files in a hidden folder, which a cut rollback leaves inside a module, are not loaded', async () => {
  const { manifest, dir } = moduleFolder('hidden', {
    'commands/hi.ts': "export default { name: 'hi', description: 'd', callback: async () => undefined };\n",
    'commands/.old.rollback-old/old.ts': "export default { name: 'old', description: 'd', callback: async () => undefined };\n",
    'events/messageCreate/on.ts': 'export default () => undefined;\n',
    'events/messageCreate/.sub.rollback-new/off.ts': 'export default () => undefined;\n',
    'events/.guildCreate.rollback-old/off.ts': 'export default () => undefined;\n',
  });
  const loaded = await new ModuleLoader().loadModule(manifest, dir);
  expect(loaded.commands.map((c: any) => c.name)).toEqual(['hi']);
  expect([...loaded.events].map(([name, handlers]) => [name, handlers.length])).toEqual([['messageCreate', 1]]);
});

describe('the handlers a load hook registers', () => {
  const ids = (client: any) => ['buttonHandlers', 'modalHandlers', 'dropdownHandlers', 'reactionHandlers'].flatMap(kind => [...client[kind].keys()]);

  async function load(hooks: Record<string, Record<string, (ctx: any) => void>>) {
    for (const name of Object.keys(hooks)) moduleFolder(name, {});
    vi.spyOn(ModuleLoader.prototype, 'loadModule').mockImplementation(async (m: any, p: string) => ({
      manifest: m, path: p, commands: [], events: new Map(), panels: [], exports: new Map(), initialized: false, importedFiles: [], hooks: hooks[m.name],
    }) as any);
    const client: any = {};
    createHandlerMaps(client);
    const loaded = await new ModuleLoader().loadAllModules();
    await runLoadHooks(client, loaded);
    await runReadyHooks(client);
    return { client, loaded };
  }

  it('are named after their own module and leave with it', async () => {
    const noop = async () => undefined;
    const { client, loaded } = await load({
      nb119c: {
        onLoad: ctx => { registerButtonHandler(ctx.client, 'c_button', noop); registerModalHandler(ctx.client, 'c_form', noop); },
        onReady: ctx => { registerDropdownHandler(ctx.client, 'c_menu', noop); registerReactionHandler(ctx.client, 'c', 'x', noop); },
      },
      nb119d: { onLoad: ctx => { registerButtonHandler(ctx.client, 'd_button', noop); } },
    });
    expect(loaded).toHaveLength(2);
    expect(client.buttonHandlers.get('c_button')._moduleName).toBe('nb119c');
    expect(client.modalHandlers.get('c_form')._moduleName).toBe('nb119c');
    expect(client.dropdownHandlers.get('c_menu')._moduleName).toBe('nb119c');
    expect(client.reactionHandlers.get('c_x')._moduleName).toBe('nb119c');
    expect(client.buttonHandlers.get('d_button')._moduleName).toBe('nb119d');
    expect(errorTagged).toEqual([]);

    getModuleRegistry().setClient(client);
    await getModuleRegistry().unloadModule('nb119c');
    expect(ids(client)).toEqual(['d_button']);
  });

  it('a hook that throws after a registration is logged as an error, and what it registered belongs to the module', async () => {
    const { client } = await load({
      nb119e: { onLoad: ctx => { registerButtonHandler(ctx.client, 'e_button', async () => undefined); throw new Error('boom'); } },
    });
    expect(errorTagged).toEqual(['[ModuleLoader] onLoad hook failed for nb119e: Error: boom']);
    expect(dropModuleHandlers(client, 'nb119e')).toEqual({ interactions: 1, reactions: 0 });
    expect(ids(client)).toEqual([]);
  });
});
