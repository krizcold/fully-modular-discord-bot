import { afterAll, describe, expect, it, vi } from 'vitest';

// NB88 data-1 through ipc.ts: plugins:save and plugins:delete pass a save the bot has not confirmed on as pending.

const state = vi.hoisted(() => ({ answer: { ok: true, pending: true } as object, sent: [] as any[], stored: undefined as unknown }));

vi.mock('../../src/bot/modules/plugin-runtime/runtime/store', () => ({
  MODULE_NAME: 'plugin-runtime',
  getPlugin: () => state.stored,
  getPublished: () => [],
  invalidateCache: () => undefined,
  listPlugins: () => [],
  putPlugin: async () => state.answer,
  removePlugin: async () => state.answer,
}));
vi.mock('../../src/bot/modules/plugin-runtime/runtime/commands', () => ({
  commandLabel: (name: string) => `/${name}`,
  namesOwnedElsewhere: () => new Map(),
  publishCommands: async () => ({ ok: true, registered: [], removed: [], skipped: [] }),
  unpublishedChanges: () => [],
}));
vi.mock('../../src/bot/modules/plugin-runtime/runtime/panels', () => ({ syncPanels: () => undefined }));
vi.mock('../../src/bot/modules/plugin-runtime/runtime/intents', () => ({ neededIntents: () => [], portalAllows: () => true, PRIVILEGED: {} }));
vi.mock('../../src/bot/internalSetup/utils/maintenance', () => ({ maintenanceIpcRefusal: () => null }));

import { validatePlugin } from '../../src/bot/modules/plugin-runtime/engine/validate';
import { setupPluginIpc, teardownPluginIpc } from '../../src/bot/modules/plugin-runtime/runtime/ipc';
import { WAIT_MS } from '../helpers/time.mjs';

const hadSend = process.send;
process.send = ((reply: any) => { state.sent.push(reply); return true; }) as typeof process.send;
setupPluginIpc({ options: { intents: 0 } } as never);

afterAll(() => {
  teardownPluginIpc();
  process.send = hadSend;
});

async function ask(type: string, data: object) {
  const requestId = `r${state.sent.length}-${type}`;
  process.emit('message' as never, { type, requestId, data } as never);
  for (const until = Date.now() + WAIT_MS; !state.sent.some(s => s.requestId === requestId) && Date.now() < until;) await new Promise(resolve => setImmediate(resolve));
  return state.sent.find(s => s.requestId === requestId)?.data;
}

const plugin = { formatVersion: 1, id: 'demo', name: 'Demo', description: '', enabled: true, variables: [], triggers: [] };
const PENDING = 'not confirmed as saved yet; reload in a moment to check';

describe('engine-6: opening a plugin', () => {
  it('answers plugins:get with the warning of an old panel that stays in the old format', async () => {
    const panel = {
      id: 'ideas', name: 'Ideas', description: '',
      pages: [
        { id: 'all', title: 'All ideas', text: '', buttons: [], list: { collection: 'ideas', match: [], sort: 'newest', item: '#{record.id} {record.idea}', openPage: 'idea' } },
        { id: 'idea', title: 'Idea #{record.id}', text: '{record.idea}', buttons: [{ label: 'Remove', style: 'danger', action: 'removeRecord' }, { label: 'Back', style: 'secondary', action: 'back' }] },
      ],
    };
    const raw = {
      formatVersion: 1, id: 'old', name: 'Old', description: '', enabled: true, variables: [],
      collections: [{ name: 'ideas', fields: [{ name: 'idea', type: 'text' }] }],
      panels: [panel],
      triggers: Array.from({ length: 24 }, (_, i) => ({ id: `j${i}`, type: 'memberJoin', actions: [{ type: 'log', text: 'x' }] })),
    };
    state.stored = validatePlugin(raw).plugin;
    const reply = await ask('plugins:get', { id: 'old' });
    expect(reply.success).toBe(true);
    expect(reply.warnings.map((w: { message: string }) => w.message)).toContainEqual(expect.stringContaining('Panel "Ideas" is in an old format'));
    state.stored = undefined;
  });
});

describe('data-1: ipc.ts passes a pending save on', () => {
  it('answers a pending save and a pending delete as pending, with the words the config routes use', async () => {
    state.answer = { ok: true, pending: true };
    expect(await ask('plugins:save', { plugin, isNew: true })).toMatchObject({ success: true, pending: true, message: PENDING });
    expect(await ask('plugins:delete', { id: 'demo' })).toMatchObject({ success: true, pending: true, message: PENDING });
  });

  it('answers a confirmed save without pending', async () => {
    state.answer = { ok: true };
    const reply = await ask('plugins:save', { plugin, isNew: true });
    expect(reply.success).toBe(true);
    expect(reply.pending).toBeUndefined();
  });
});
