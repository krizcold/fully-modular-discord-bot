import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// NB161 W1, the bot's side: `module:apply-all` hands the web UI's changes on in one call, and answers in their order.

const applier = vi.hoisted(() => ({ calls: [] as any[], answer: [] as any[], boom: null as Error | null }));
vi.mock('../../src/bot/internalSetup/utils/moduleApply', () => ({
  applyModuleChange: async () => { throw new Error('the list was not applied together'); },
  applyModuleChanges: async (changes: any[]) => {
    applier.calls.push(changes);
    if (applier.boom) throw applier.boom;
    return applier.answer;
  },
}));
vi.mock('../../src/bot/internalSetup/utils/moduleReloader', () => ({ reloadModule: vi.fn(), reloadModules: vi.fn(), unloadModuleFromMemory: vi.fn() }));

import { setupReloadIPCHandlers } from '../../src/bot/internalSetup/utils/ipcReloadHandler';
import { _resetMaintenance, maintenanceIpcRefusal } from '../../src/bot/internalSetup/utils/maintenance';
import { setMaintenanceGate } from '../../src/bot/internalSetup/utils/maintenanceGate';

let sent: any[] = [];
let hadSend: typeof process.send;
let listenersBefore: Function[] = [];

beforeEach(() => {
  _resetMaintenance();
  Object.assign(applier, { calls: [], answer: [], boom: null });
  sent = [];
  hadSend = process.send;
  (process as any).send = (message: unknown) => { sent.push(message); return true; };
  listenersBefore = process.listeners('message');
  vi.spyOn(console, 'log').mockImplementation(() => undefined);
  setupReloadIPCHandlers({} as any);
});
afterEach(() => {
  for (const listener of process.listeners('message')) {
    if (!listenersBefore.includes(listener)) process.off('message', listener as any);
  }
  (process as any).send = hadSend;
  _resetMaintenance();
  vi.restoreAllMocks();
});

async function applyAll(changes: object[]): Promise<any> {
  process.emit('message' as any, { type: 'module:apply-all', requestId: 'r1', data: { changes } } as any);
  await vi.waitFor(() => expect(sent).toHaveLength(1), { interval: 2 });
  return sent[0].data;
}

const CHANGES = [
  { module: 'a', to: 's1', staged: 'D:/stage/a', tag: '1:ALPHA', version: '2.0.0', updatedBy: 'web', reason: 'update' },
  { module: 'b', to: 's2', staged: null, reason: 'bogus' },
  { module: 'c', to: 's3', reason: 'update' },
];

describe('module:apply-all', () => {
  it('one call with every change, and a rejected one among good ones is answered in its place', async () => {
    const applied = { outcome: 'applied', reason: null, error: null, loaded: true };
    applier.answer = [{ status: 'fulfilled', value: applied }, { status: 'rejected', reason: new Error('boom in b') }, { status: 'fulfilled', value: applied }];
    expect(await applyAll(CHANGES)).toEqual({ results: [applied, { success: false, error: 'boom in b' }, applied] });
    expect(applier.calls).toEqual([[
      { module: 'a', to: 's1', source: 'D:/stage/a', displaced: 'backups', reason: 'update', tag: '1:ALPHA', version: '2.0.0', updatedBy: 'web' },
      { module: 'b', to: 's2', source: 'rows', displaced: 'backups', reason: 'remote', tag: null, version: null, updatedBy: null },
      { module: 'c', to: 's3', source: 'rows', displaced: 'backups', reason: 'update', tag: null, version: null, updatedBy: null },
    ]]);
  });

  it('a throw of the whole call is one refusal', async () => {
    applier.boom = new Error('the disk is gone');
    expect(await applyAll(CHANGES)).toEqual({ success: false, error: 'the disk is gone' });
  });

  it('is refused with the maintenance flag while the gate is closed, and nothing is applied', async () => {
    setMaintenanceGate({ cause: 'hook', message: 'down' });
    expect(maintenanceIpcRefusal('module:apply-all')).toEqual(maintenanceIpcRefusal('module:apply'));
    expect(await applyAll(CHANGES)).toMatchObject({ success: false, maintenance: true });
    expect(applier.calls).toEqual([]);
  });
});
