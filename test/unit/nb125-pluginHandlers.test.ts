import { afterEach, beforeEach, expect, it, vi } from 'vitest';

// NB125: the unload of plugin-runtime takes the handlers its onLoad registered and leaves one that another module
// registered on the same id since. Its real hooks, the real register functions and the real registry.

vi.mock('../../src/bot/modules/plugin-runtime/runtime/store', () => ({ MODULE_NAME: 'plugin-runtime', invalidateCache: () => undefined, recordsSignature: () => 'a' }));
vi.mock('../../src/bot/modules/plugin-runtime/runtime/commands', () => ({ installCommands: () => ({ installed: [], skipped: [] }) }));
vi.mock('../../src/bot/modules/plugin-runtime/runtime/panels', () => ({ syncPanels: () => undefined, dropPanels: () => undefined }));
vi.mock('../../src/bot/modules/plugin-runtime/runtime/dispatch', () => ({}));
vi.mock('../../src/bot/modules/plugin-runtime/runtime/ipc', () => ({ setupPluginIpc: () => undefined, teardownPluginIpc: () => undefined }));
vi.mock('../../src/bot/modules/plugin-runtime/runtime/intents', () => ({ intentsForLogin: async () => [] }));
vi.mock('../../src/bot/modules/plugin-runtime/runtime/timers', () => ({ startClock: () => undefined, stopClock: () => undefined }));

import { registerButtonHandler } from '../../src/bot/internalSetup/events/interactionCreate/buttonHandler';
import { registerDropdownHandler } from '../../src/bot/internalSetup/events/interactionCreate/dropdownHandler';
import { registerModalHandler } from '../../src/bot/internalSetup/events/interactionCreate/modalSubmitHandler';
import { createHandlerMaps, runAsModule } from '../../src/bot/internalSetup/utils/moduleHandlers';
import { runLoadHooks } from '../../src/bot/internalSetup/utils/moduleHooks';
import { getModuleRegistry, resetModuleRegistry } from '../../src/bot/internalSetup/utils/moduleRegistry';
import { BUTTON_PREFIX, DRAFT_PREFIX, FORM_PREFIX, MENU_PREFIX } from '../../src/bot/modules/plugin-runtime/engine/limits';
import * as hooks from '../../src/bot/modules/plugin-runtime/hooks';

const noop = async () => undefined;
const KINDS = ['buttonHandlers', 'dropdownHandlers', 'modalHandlers'];
const PREFIXES = [BUTTON_PREFIX, DRAFT_PREFIX, MENU_PREFIX, FORM_PREFIX];
let client: any;
const owners = () => KINDS.flatMap(kind => [...client[kind]].map(([id, info]: any) => [id, info._moduleName]));

beforeEach(async () => {
  for (const level of ['log', 'warn'] as const) vi.spyOn(console, level).mockImplementation(() => undefined);
  client = { isReady: () => false };
  createHandlerMaps(client);
  resetModuleRegistry();
  getModuleRegistry().setClient(client);
  const module = {
    manifest: { name: 'plugin-runtime', version: '1.0.0', displayName: 'Plugins' }, path: '/modules/plugin-runtime',
    events: new Map(), panels: [], exports: new Map(), importedFiles: [], commands: [], hooks,
  } as any;
  getModuleRegistry().register(module);
  await runLoadHooks(client, [module]);
});
afterEach(() => {
  vi.restoreAllMocks();
  resetModuleRegistry();
});

it('its own handlers go', async () => {
  expect(owners()).toEqual(PREFIXES.map(id => [id, 'plugin-runtime']));
  await getModuleRegistry().unloadModule('plugin-runtime');
  expect(owners()).toEqual([]);
});

it('the handlers another module holds on its ids stay', async () => {
  runAsModule('other', () => {
    registerButtonHandler(client, BUTTON_PREFIX, noop);
    registerButtonHandler(client, DRAFT_PREFIX, noop);
    registerDropdownHandler(client, MENU_PREFIX, noop);
    registerModalHandler(client, FORM_PREFIX, noop);
  });
  await getModuleRegistry().unloadModule('plugin-runtime');
  expect(owners()).toEqual(PREFIXES.map(id => [id, 'other']));
});
