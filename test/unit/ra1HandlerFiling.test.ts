import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// clientInitializer.ts's runInitializers runs each module's initializers as that module: the handlers they register are
// named after it, handlers registered before the turn keep no name, and the module's unload takes its own only.

const h = vi.hoisted(() => ({ modules: [] as any[] }));

vi.mock('dotenv/config', () => ({}));
vi.mock('../../src/utils/envLoader', async orig => ({ ...(await orig<any>()), loadCredentials: () => ({}) }));
vi.mock('../../src/bot/internalSetup/utils/moduleLoader', async orig => {
  const { getModuleRegistry } = await import('../../src/bot/internalSetup/utils/moduleRegistry');
  return {
    ...(await orig<any>()),
    ModuleLoader: class {
      async loadAllModules() {
        for (const m of h.modules) getModuleRegistry().register(m);
        return h.modules;
      }
    },
  };
});

import type { Client } from 'discord.js';
import { _resetBootModules, loadModules, registerModuleComponents, runInitializers } from '../../src/bot/internalSetup/clientInitializer';
import { registerButtonHandler } from '../../src/bot/internalSetup/events/interactionCreate/buttonHandler';
import { registerDropdownHandler } from '../../src/bot/internalSetup/events/interactionCreate/dropdownHandler';
import { registerModalHandler } from '../../src/bot/internalSetup/events/interactionCreate/modalSubmitHandler';
import { registerReactionHandler } from '../../src/bot/internalSetup/events/messageReactionAdd/reactionHandler';
import { registerReactionRemoveHandler } from '../../src/bot/internalSetup/events/messageReactionRemove/reactionRemoveHandler';
import { createHandlerMaps, dropModuleHandlers } from '../../src/bot/internalSetup/utils/moduleHandlers';
import { resetModuleRegistry } from '../../src/bot/internalSetup/utils/moduleRegistry';

const noop = async () => undefined;

/** Each map, how one id is registered in it, and the key that id gets. */
const KINDS: Array<[string, (client: any, id: string) => void, (id: string) => string]> = [
  ['buttonHandlers', (c, id) => registerButtonHandler(c, id, noop), id => id],
  ['modalHandlers', (c, id) => registerModalHandler(c, id, noop), id => id],
  ['dropdownHandlers', (c, id) => registerDropdownHandler(c, id, noop), id => id],
  ['reactionHandlers', (c, id) => registerReactionHandler(c, id, 'x', noop), id => `${id}_x`],
  ['reactionRemoveHandlers', (c, id) => { for (const emoji of ['x', 'y']) registerReactionRemoveHandler(c, id, emoji, noop); }, id => id],
];

function fakeModule(name: string, initialize: (client: any) => unknown) {
  return {
    manifest: { name, version: '1.0.0', displayName: name, description: 'a test module', author: 'a', category: 'misc' },
    path: `/modules/${name}`, events: new Map(), panels: [], exports: new Map(), initialized: false, importedFiles: [],
    commands: [{ name: `${name}-cmd`, initialize }],
  } as any;
}

const fakeClient = (): any => ({ options: { intents: 0 }, on: () => undefined });
/** The names on the handlers of each id of a map. */
const names = (client: any, kind: string) => Object.fromEntries([...client[kind]].map(([id, info]) => [id, [info].flat().map((i: any) => i._moduleName)]));

async function boot(client: any, ...modules: any[]): Promise<void> {
  h.modules = modules;
  await loadModules();
  registerModuleComponents(client as Client);
  await runInitializers(client as Client);
}

beforeEach(() => {
  resetModuleRegistry();
  _resetBootModules();
  vi.spyOn(console, 'log').mockImplementation(() => undefined);
});
afterEach(() => {
  vi.restoreAllMocks();
  resetModuleRegistry();
  _resetBootModules();
});

describe('the handlers a module registers in its turn', () => {
  it.each(KINDS)('%s: the new ones are named after the module and leave with it; older ones stay, with no name', async (kind, register, key) => {
    const client = fakeClient();
    createHandlerMaps(client);
    register(client, 'old');
    const count = kind === 'reactionRemoveHandlers' ? 2 : 1;
    await boot(client, fakeModule('alpha', c => register(c, 'new')));
    expect(names(client, kind)).toEqual({ [key('old')]: Array(count).fill(undefined), [key('new')]: Array(count).fill('alpha') });

    const { interactions, reactions } = dropModuleHandlers(client, 'alpha');
    expect(interactions + reactions).toBe(count);
    expect([...client[kind].keys()]).toEqual([key('old')]);
  });

  it.each(KINDS)('%s: a client with no map gets one, and the handler is named after the module', async (kind, register, key) => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const client = fakeClient();
    await boot(client, fakeModule('gamma', c => register(c, 'one')));
    expect([...new Set(names(client, kind)[key('one')])]).toEqual(['gamma']);
  });

  it('a client with no maps at all has nothing to take', () => {
    expect(dropModuleHandlers(fakeClient(), 'alpha')).toEqual({ interactions: 0, reactions: 0 });
  });
});
