import fs from 'fs';
import path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { dataPath } from '../../src/utils/dataRoot';

// NB6 test 53 (wip-redesign/sheets/NB6.md: decisions 55 and 62; rows 181, 182, 226 and 227; part 9): another machine's
// change to component-config.json, once the applier wrote it, attaches or detaches this machine's events and panels to
// match the set this process last applied; commands are not touched. The event and panel managers are fakes that
// record each call; the hook is reached through the applier's own registry (runSharedAppliedHooks).

const fake = vi.hoisted(() => ({
  calls: [] as string[],
  attached: new Map<string, number>(),
  panels: new Map<string, { id: string; _moduleName: string }>(),
  commandCalls: [] as string[],
  unloaded: false,
  startFailure: undefined as string | undefined,
}));

vi.mock('fs', async orig => (await import('../helpers/forwardingFs')).forwardingFs(await orig<any>()));
vi.mock('../../src/bot/internalSetup/utils/moduleEventManager', () => ({
  getModuleEventManager: () => ({
    hasEventListeners: (m: string, e: string) => (fake.attached.get(`${m}:${e}`) ?? 0) > 0,
    registerListener: (m: string, e: string) => {
      fake.calls.push(`attach ${m}:${e}`);
      fake.attached.set(`${m}:${e}`, (fake.attached.get(`${m}:${e}`) ?? 0) + 1);
    },
    removeEventListeners: (m: string, e: string) => {
      const n = fake.attached.get(`${m}:${e}`) ?? 0;
      fake.calls.push(`detach ${m}:${e}`);
      fake.attached.delete(`${m}:${e}`);
      return n;
    },
  }),
}));
vi.mock('../../src/bot/internalSetup/utils/moduleRegistry', () => ({
  getModuleRegistry: () => ({
    getModule: (name: string) => (name === 'm1' && !fake.unloaded
      ? { manifest: { name: 'm1' }, events: new Map([['messageCreate', [() => undefined]]]), panels: [{ id: 'p1', _moduleName: 'm1' }] }
      : undefined),
  }),
}));
vi.mock('../../src/bot/internalSetup/utils/panelManager', () => ({
  extractModuleNameFromPanel: (panel: { _moduleName?: string }) => panel._moduleName ?? null,
  getPanelManager: () => ({
    getPanel: (id: string) => fake.panels.get(id),
    registerPanel: (def: { id: string; _moduleName: string }) => {
      fake.calls.push(`register ${def.id}`);
      fake.panels.set(def.id, def);
      return fake.startFailure;
    },
    unregisterPanel: (id: string) => {
      fake.calls.push(`unregister ${id}`);
      fake.panels.delete(id);
    },
  }),
}));

const CONFIG = dataPath('global', 'appstore', 'component-config.json');
const KEY = 'global/appstore/component-config.json';
const EVENT = 'm1:event:messageCreate';
const PANEL = 'm1:panel:p1';

type Toggles = typeof import('../../src/bot/internalSetup/utils/ipcToggleHandler');
type Dm = typeof import('../../src/bot/internalSetup/utils/dataManager');
let toggles: Toggles;
let dm: Dm;
let listener: ((message: unknown) => void) | null;
let logs: string[];

/** A client whose command manager records every use: commands are never touched by the hook. */
const client = {
  application: new Proxy({}, { get: (_t, prop) => { fake.commandCalls.push(String(prop)); return undefined; } }),
} as any;

function writeConfig(content: string | object): void {
  fs.mkdirSync(path.dirname(CONFIG), { recursive: true });
  fs.writeFileSync(CONFIG, typeof content === 'string' ? content : JSON.stringify(content));
}

beforeEach(async () => {
  fake.calls = [];
  fake.commandCalls = [];
  fake.unloaded = false;
  fake.startFailure = undefined;
  fake.attached = new Map([['m1:messageCreate', 1]]);
  fake.panels = new Map([['p1', { id: 'p1', _moduleName: 'm1' }]]);
  logs = [];
  for (const level of ['log', 'warn', 'error'] as const) {
    vi.spyOn(console, level).mockImplementation((...args: unknown[]) => { logs.push(args.map(String).join(' ')); });
  }
  fs.rmSync(CONFIG, { force: true });
  vi.resetModules();
  toggles = await import('../../src/bot/internalSetup/utils/ipcToggleHandler');
  dm = await import('../../src/bot/internalSetup/utils/dataManager');
  listener = null;
  const realOn = process.on.bind(process);
  const spy = vi.spyOn(process, 'on').mockImplementation(((event: string, fn: any) => {
    if (event === 'message') {
      listener = fn;
      return process;
    }
    return realOn(event as any, fn);
  }) as any);
  const original = process.send;
  if (!original) (process as any).send = () => true;
  toggles.setupToggleIPCHandlers(client);
  (process as any).send = original;
  spy.mockRestore();
});

afterEach(() => {
  fs.rmSync(CONFIG, { force: true });
  vi.restoreAllMocks();
});

/** The applier wrote the mirror from the row: its hooks run. */
async function applied(content: string | object): Promise<void> {
  writeConfig(content);
  dm.runSharedAppliedHooks(KEY);
  await new Promise(resolve => setTimeout(resolve, 20));
}

describe('row 181: another machine changed component-config.json', () => {
  it('detaches the events and panels it disables and attaches them again once enabled; commands are not touched', async () => {
    writeConfig({});
    toggles.applyAllDisabledStatesOnBoot();
    expect(fake.calls).toEqual([]);
    await applied({ [EVENT]: false, [PANEL]: false, 'm1:command:ping': false });
    expect(fake.calls).toEqual(['detach m1:messageCreate', 'unregister p1']);
    expect(fake.attached.has('m1:messageCreate')).toBe(false);
    expect(fake.panels.has('p1')).toBe(false);
    expect(logs).toContain('[Toggle] Detached 1 listener(s) for m1:messageCreate');
    expect(logs).toContain('[Toggle] Unregistered panel: p1');
    fake.calls = [];
    await applied({ 'm1:command:ping': false });
    expect(fake.calls).toEqual(['attach m1:messageCreate', 'register p1']);
    expect(fake.attached.get('m1:messageCreate')).toBe(1);
    expect(fake.panels.has('p1')).toBe(true);
    expect(fake.commandCalls).toEqual([]);
  });

  it('NB125: the keys of an uninstalled module leave the set, so a later install of it follows the file again', async () => {
    writeConfig({ [EVENT]: false, [PANEL]: false });
    toggles.applyAllDisabledStatesOnBoot();
    fake.unloaded = true;
    fake.calls = [];
    await applied({});
    expect(fake.calls).toEqual([]);
    fake.unloaded = false;
    fake.panels.set('p1', { id: 'p1', _moduleName: 'm1' });
    await applied({ [EVENT]: false, [PANEL]: false });
    expect(fake.calls).toEqual(['detach m1:messageCreate', 'unregister p1']);
  });

  it('NB125: a panel whose start failed counts as switched on: no hook starts it again, and a later switch-off is applied', async () => {
    writeConfig({ [PANEL]: false });
    toggles.applyAllDisabledStatesOnBoot();
    fake.calls = [];
    fake.startFailure = 'no channel';
    await applied({});
    await applied({});
    expect(fake.calls).toEqual(['register p1']);
    await applied({ [PANEL]: false });
    expect(fake.calls).toEqual(['register p1', 'unregister p1']);
  });

  it('NB125: a panel switched on here whose start failed is not started again by the hook of the same change', async () => {
    writeConfig({ [PANEL]: false });
    toggles.applyAllDisabledStatesOnBoot();
    fake.calls = [];
    fake.startFailure = 'no channel';
    const original = process.send;
    (process as any).send = () => true;
    try {
      listener!({ type: 'component:toggle', requestId: 'nb125', data: { module: 'm1', componentType: 'panel', name: 'p1', enabled: true } });
      await new Promise(resolve => setTimeout(resolve, 20));
    } finally {
      (process as any).send = original;
    }
    await applied({});
    expect(fake.calls).toEqual(['register p1']);
  });

  describe.each([
    ['event', 'messageCreate', EVENT, 'detach m1:messageCreate', 'attach m1:messageCreate'], ['panel', 'p1', PANEL, 'unregister p1', 'register p1'],
  ])('NB139: an %s switched on here while its module has no loaded copy', (componentType, name, key, off, on) => {
    beforeEach(() => {
      writeConfig({ [key]: false });
      toggles.applyAllDisabledStatesOnBoot();
      fake.unloaded = true;
    });
    const switchedOnHere = async () => {
      const answers: any[] = [];
      const original = process.send;
      (process as any).send = (message: any) => { answers.push(message.data); return true; };
      try {
        listener!({ type: 'component:toggle', requestId: 'nb139', data: { module: 'm1', componentType, name, enabled: true } });
        await new Promise(resolve => setTimeout(resolve, 20));
      } finally {
        (process as any).send = original;
      }
      expect(answers).toEqual([expect.objectContaining({ success: false })]);
    };
    const loadedAgain = async () => {
      fake.unloaded = false;
      fake.panels.set('p1', { id: 'p1', _moduleName: 'm1' });
      fake.attached.set('m1:messageCreate', 1);
      await toggles.applyComponentToggleState(client, { manifest: { name: 'm1' } } as any);
      fake.calls = [];
    };

    it('the module loads again: a later switch-off from another machine is applied', async () => {
      writeConfig({});
      await switchedOnHere();
      await loadedAgain();
      await applied({ [key]: false });
      expect(fake.calls).toEqual([off]);
    });

    it('another machine switched it off first, and the module loads again as the file says: a later switch-on from there is applied', async () => {
      await applied({ [key]: false, 'm2:event:ready': false });
      await switchedOnHere();
      await loadedAgain();
      await applied({ 'm2:event:ready': false });
      expect(fake.calls).toEqual([on]);
    });
  });

  it('a hook with the set already applied changes nothing', async () => {
    writeConfig({ [EVENT]: false });
    toggles.applyAllDisabledStatesOnBoot();
    fake.calls = [];
    await applied({ [EVENT]: false });
    expect(fake.calls).toEqual([]);
  });

  it('before the boot applied a set, the hook does nothing', async () => {
    await applied({ [EVENT]: false });
    expect(fake.calls).toEqual([]);
  });
});

describe('NB154: another module has a panel with the same id', () => {
  const theirs = { id: 'p1', _moduleName: 'm2' };
  const ask = async (enabled: boolean) => {
    const sent: any[] = [];
    const original = process.send;
    (process as any).send = (message: any) => { sent.push(message.data); return true; };
    try {
      listener!({ type: 'component:toggle', requestId: 'nb154', data: { module: 'm1', componentType: 'panel', name: 'p1', enabled } });
      await vi.waitFor(() => expect(sent).toHaveLength(1));
    } finally {
      (process as any).send = original;
    }
    return sent[0];
  };

  beforeEach(() => { fake.panels = new Map([['p1', theirs]]); });

  it('switched off at the start, by another machine, at a load and from the page: the other panel stays', async () => {
    writeConfig({ [PANEL]: false });
    toggles.applyAllDisabledStatesOnBoot();
    await applied({});
    await applied({ [PANEL]: false });
    await toggles.applyComponentToggleState(client, { manifest: { name: 'm1' } } as any);
    expect(await ask(false)).toEqual({ success: true });
    expect(fake.calls).toEqual([]);
    expect(fake.panels.get('p1')).toBe(theirs);
  });

  it('switched on: the other panel stays, and the answer says why this one is not registered', async () => {
    expect(await ask(true)).toEqual({ success: false, error: 'Panel p1 of module m1 was not registered: module m2 has a panel with that id' });
    expect(fake.panels.get('p1')).toBe(theirs);
  });
});

describe('row 182: the file cannot be read at the hook', () => {
  it('keeps the last applied set, with the existing log', async () => {
    writeConfig({ [EVENT]: false });
    toggles.applyAllDisabledStatesOnBoot();
    fake.calls = [];
    await applied('{ not json');
    expect(fake.calls).toEqual([]);
    expect(logs.some(l => l.startsWith('[Toggle] component-config.json cannot be read, keeping the last applied disabled set: '))).toBe(true);
  });
});

describe('row 226: a reload after the hook applied a set', () => {
  it('writes down what it left off: the hook of that change has nothing to do, and the next one compares with it', async () => {
    writeConfig({ [EVENT]: false });
    toggles.applyAllDisabledStatesOnBoot();
    await applied({});
    expect(fake.attached.get('m1:messageCreate')).toBe(1);
    // The file changes; a reload of the module reads it before the hook runs.
    writeConfig({ [EVENT]: false });
    fake.calls = [];
    await toggles.applyComponentToggleState(client, { manifest: { name: 'm1' } } as any);
    expect(fake.calls).toEqual(['detach m1:messageCreate']);
    fake.calls = [];
    await applied({ [EVENT]: false });
    expect(fake.calls).toEqual([]);
    await applied({});
    expect(fake.calls).toEqual(['attach m1:messageCreate']);
  });
});

describe('row 227: the hook and a local toggle of one key at once', () => {
  it("the hook's toggle runs after the local one, on the key's chain", async () => {
    writeConfig({ [EVENT]: false });
    toggles.applyAllDisabledStatesOnBoot();
    expect(fake.attached.has('m1:messageCreate')).toBe(false);
    expect(listener).not.toBeNull();
    fake.calls = [];
    const replies: unknown[] = [];
    const original = process.send;
    (process as any).send = (msg: any) => { replies.push(msg); return true; };
    try {
      // This machine's operator disables the event while another machine's enable is applied.
      listener!({ type: 'component:toggle', requestId: 'nb6t-1', data: { module: 'm1', componentType: 'event', name: 'messageCreate', enabled: false } });
      writeConfig({});
      dm.runSharedAppliedHooks(KEY);
      await new Promise(resolve => setTimeout(resolve, 20));
    } finally {
      (process as any).send = original;
    }
    expect(replies).toEqual([{ requestId: 'nb6t-1', data: { success: true } }]);
    expect(fake.calls).toEqual(['detach m1:messageCreate', 'attach m1:messageCreate']);
    expect(fake.attached.get('m1:messageCreate')).toBe(1);
  });
});
