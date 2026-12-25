import { beforeEach, describe, expect, it, vi } from 'vitest';

// NB88 data-4: every node installs the plugin commands again when the shared plugins or published commands change,
// on the 60 second sync, and only then.

const state = vi.hoisted(() => ({ signature: 'a', installs: 0, panelSyncs: 0, menu: null as ((client: unknown, interaction: unknown) => Promise<void>) | null }));

vi.mock('../../src/bot/modules/plugin-runtime/runtime/store', () => ({
  MODULE_NAME: 'plugin-runtime',
  invalidateCache: () => undefined,
  recordsSignature: () => state.signature,
}));
vi.mock('../../src/bot/modules/plugin-runtime/runtime/commands', () => ({
  installCommands: () => { state.installs++; return { installed: [], skipped: [] }; },
}));
vi.mock('../../src/bot/modules/plugin-runtime/runtime/panels', () => ({
  syncPanels: () => { state.panelSyncs++; },
  dropPanels: () => undefined,
}));
vi.mock('../../src/bot/modules/plugin-runtime/runtime/dispatch', () => ({}));
vi.mock('../../src/bot/modules/plugin-runtime/runtime/ipc', () => ({ setupPluginIpc: () => undefined, teardownPluginIpc: () => undefined }));
vi.mock('../../src/bot/modules/plugin-runtime/runtime/intents', () => ({ intentsForLogin: async () => [] }));
vi.mock('../../src/bot/modules/plugin-runtime/runtime/timers', () => ({ startClock: () => undefined, stopClock: () => undefined }));
vi.mock('../../src/bot/internalSetup/events/interactionCreate/buttonHandler', () => ({ registerButtonHandler: () => undefined }));
vi.mock('../../src/bot/internalSetup/events/interactionCreate/dropdownHandler', () => ({
  registerDropdownHandler: (_client: unknown, _prefix: string, handler: typeof state.menu) => { state.menu = handler; },
}));
vi.mock('../../src/bot/internalSetup/events/interactionCreate/modalSubmitHandler', () => ({ registerModalHandler: () => undefined }));

import { onLoad, onUnload, syncFromStore } from '../../src/bot/modules/plugin-runtime/hooks';
import { unknownInteraction } from '../helpers/lostAnswer';

const client = { isReady: () => false, buttonHandlers: new Map(), dropdownHandlers: new Map(), modalHandlers: new Map() } as never;

beforeEach(() => {
  state.signature = 'a';
  state.installs = 0;
  state.panelSyncs = 0;
});

describe('data-4: plugin changes another node saved', () => {
  it('installs the commands again when the records change, and only syncs panels when they did not', async () => {
    await onLoad({ client } as never);
    await onUnload({ client } as never);
    expect(state.installs).toBe(1);
    syncFromStore(client);
    expect(state.installs).toBe(1);
    expect(state.panelSyncs).toBe(2);
    state.signature = 'b';
    syncFromStore(client);
    expect(state.installs).toBe(2);
    syncFromStore(client);
    expect(state.installs).toBe(2);
  });
});

it('NB123: a menu that is no plugin menu logs its lost acknowledgment and the handler ends', async () => {
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  await onLoad({ client } as never);
  await onUnload({ client } as never);
  await state.menu!(client, { isStringSelectMenu: () => false, isAnySelectMenu: () => true, customId: 'x', deferUpdate: async () => { throw unknownInteraction(); } });
  expect(warn.mock.calls).toEqual([['[Interaction] Discord refused the answer to an interaction (dropdown unregistered): Unknown interaction (10062)']]);
  warn.mockRestore();
});
