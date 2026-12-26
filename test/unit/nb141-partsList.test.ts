import { EventEmitter } from 'events';
import fs from 'fs';
import path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// NB141: the list of parts to switch (GET /api/appstore/components) shows the parts of every module the bot process has
// loaded, as that process answers them. The real route and the real BotManager stand in front of a fake child whose
// messages go to the bot's real handler (ipcToggleHandler.ts) and the real module registry.

const h = vi.hoisted(() => ({
  store: {} as Record<string, any>,
  safety: { recordCrash: () => undefined, isInSafeMode: () => false, getStatus: () => ({}), validateHealth: () => () => undefined },
}));
vi.mock('../../src/utils/updateSafety', () => ({ getSafetyManager: () => h.safety }));
vi.mock('child_process', async orig => {
  const actual = await orig<typeof import('child_process')>();
  const { fakeFork } = await import('../helpers/forkMock');
  const fork = vi.fn(() => fakeFork());
  return { ...actual, fork, default: { ...actual, fork } };
});
vi.mock('../../src/bot/internalSetup/utils/appStoreManager', async orig => ({ ...(await orig<any>()), getAppStoreManager: () => h.store }));

import { setupToggleIPCHandlers } from '../../src/bot/internalSetup/utils/ipcToggleHandler';
import { getModuleEventManager } from '../../src/bot/internalSetup/utils/moduleEventManager';
import { getModuleRegistry, resetModuleRegistry } from '../../src/bot/internalSetup/utils/moduleRegistry';
import { getModulesDir } from '../../src/bot/internalSetup/utils/pathHelpers';
import { dataPath } from '../../src/utils/dataRoot';
import { BotManager } from '../../src/webui/botManager';
import { createAppStoreRoutes } from '../../src/webui/routes/appstore';
import { forks } from '../helpers/forkMock';
import { answering, exitChild, freshWriterLock, quiet, resetForks, sentTo, startedWith } from '../helpers/nb10Rig';

const CONFIG = dataPath('global', 'appstore', 'component-config.json');
const CANT = "The commands, events and panels of the bot's modules can't be shown. ";
const hadSend = process.send;
let listenersBefore: Function[] = [];
let handled = 0;

const loaded = (name: string, over: Record<string, unknown> = {}): any => ({
  manifest: { name, displayName: name.toUpperCase(), category: 'fun', version: '1.0.0' }, path: path.join('nowhere', name),
  commands: [], events: new Map(), panels: [], exports: new Map(), initialized: true, importedFiles: [], ...over,
});

const PAT = () => loaded('pat', {
  commands: [
    { name: 'pat', description: 'Pats a member', testOnly: true, callback: () => undefined, options: [{ name: 'who', description: 'The member', type: 6, required: true }] },
    { name: 'Pat them', type: 2, devOnly: true },
  ],
  events: new Map([['messageCreate', [() => { handled++; }, () => undefined]]]),
  panels: [{ id: 'pat_panel', name: 'Pat panel', description: 'Counts pats', panelScope: 'system', callback: () => undefined }, { id: 'bare' }],
});

function writeConfig(config: object): void {
  fs.mkdirSync(path.dirname(CONFIG), { recursive: true });
  fs.writeFileSync(CONFIG, JSON.stringify(config));
}

async function call(router: any, method: 'get' | 'put', route: string, params: object = {}, body: object = {}): Promise<{ status: number; body: any }> {
  const layer = router.stack.find((l: any) => l.route?.path === route && l.route.methods[method]);
  const out = { status: 200, body: undefined as any };
  const res: any = { status: (code: number) => { out.status = code; return res; }, json: (b: unknown) => { out.body = JSON.parse(JSON.stringify(b)); return res; } };
  await layer.route.stack[0].handle({ params, body, query: {} }, res);
  return out;
}

const list = (router: any) => call(router, 'get', '/components');

/** The child's channel ends at the bot's handlers in this process, and their answers go back over it, as JSON both ways. */
function join(child: any, client: any = {}): void {
  child.send = vi.fn((message: unknown) => { process.emit('message' as any, JSON.parse(JSON.stringify(message)) as any, undefined as any); return true; });
  (process as any).send = (message: unknown) => { child.emit('message', JSON.parse(JSON.stringify(message))); return true; };
  setupToggleIPCHandlers(client);
}

async function running(client?: any) {
  const { manager, child } = await startedWith([{ stage: 'guild' }]);
  join(child, client);
  return { child, router: createAppStoreRoutes(manager) as any };
}

beforeEach(() => {
  resetForks();
  freshWriterLock('webui');
  resetModuleRegistry();
  listenersBefore = process.listeners('message');
  handled = 0;
  h.store = { getInstalledModules: () => [], filesMissing: () => false };
  writeConfig({});
  vi.stubEnv('NODE_ENV', 'development'); // the internal parts are read from .ts files
  quiet();
  vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
  vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
});

afterEach(() => {
  vi.useRealTimers();
  for (const child of forks.children) if (child.exitCode === null) exitChild(child, 0);
  for (const l of process.listeners('message')) if (!listenersBefore.includes(l)) process.off('message', l as any);
  (process as any).send = hadSend;
  fs.rmSync(CONFIG, { force: true });
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe('NB141 the list names the parts of the modules the bot runs', () => {
  it('every command, event and panel of each loaded module, with its marks, after the internal ones', async () => {
    const { router } = await running();
    getModuleRegistry().register(PAT());
    getModuleRegistry().register(loaded('radio', { manifest: { name: 'radio' }, commands: [{ name: 'play' }] }));
    writeConfig({ 'pat:command:Pat them': false, 'pat:panel:bare': false, 'radio:event:messageCreate': false });
    const { status, body } = await list(router);
    expect(status).toBe(200);
    expect(Object.keys(body).sort()).toEqual(['modules', 'notLoaded', 'success']);
    expect(body.modules.map((m: any) => m.name)).toEqual(['_internal', 'pat', 'radio']);
    expect(body.modules[0].events.map((e: any) => e.name)).toContain('clientReady');
    expect(body.modules[1]).toEqual({
      name: 'pat', displayName: 'PAT', category: 'fun',
      commands: [
        { name: 'pat', description: 'Pats a member', type: 'ChatInput', testOnly: true, devOnly: false, enabled: true, options: [{ name: 'who', description: 'The member', type: 'User', required: true }] },
        { name: 'Pat them', description: '', type: 2, testOnly: false, devOnly: true, enabled: false, options: [] },
      ],
      events: [{ name: 'messageCreate', handlerCount: 2, enabled: true }],
      panels: [
        { name: 'Pat panel', id: 'pat_panel', description: 'Counts pats', scope: 'system', enabled: true },
        { name: 'bare', id: 'bare', description: '', scope: 'guild', enabled: false },
      ],
    });
    expect(body.modules[2]).toMatchObject({ displayName: 'radio', category: 'misc', commands: [{ name: 'play', enabled: true }] });
  });

  it('list, switch an event off, list again, switch it on: the list and the bot agree each time', async () => {
    const client = new EventEmitter();
    const { router } = await running(client);
    const module = PAT();
    getModuleRegistry().register(module);
    const events = getModuleEventManager();
    events.setClient(client as any);
    for (const handler of module.events.get('messageCreate')) events.registerListener('pat', 'messageCreate', handler);
    const shown = async () => (await list(router)).body.modules.find((m: any) => m.name === 'pat').events[0].enabled;
    const params = { module: 'pat', type: 'event', name: 'messageCreate' };
    const press = async (enabled: boolean) => {
      expect((await call(router, 'put', '/components/:module/:type/:name', params, { enabled })).body).toMatchObject({ success: true, changed: true });
      const seen = await shown();
      const outcome = call(router, 'get', '/components/:module/:type/:name/switch', params);
      await vi.advanceTimersByTimeAsync(1500);
      expect((await outcome).body).toEqual({ success: true });
      return [seen, await shown(), client.listenerCount('messageCreate')];
    };
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    expect([await shown(), client.listenerCount('messageCreate')]).toEqual([true, 2]);
    expect(await press(false)).toEqual([false, false, 0]);
    client.emit('messageCreate', {});
    expect(handled).toBe(0);
    expect(await press(true)).toEqual([true, true, 2]);
    events.removeEventListeners('pat', 'messageCreate');
  });

  it('a module unloaded or loaded since the last read is gone from the next one, or in it', async () => {
    const { router } = await running();
    getModuleRegistry().register(PAT());
    const names = async () => (await list(router)).body.modules.map((m: any) => m.name);
    expect(await names()).toEqual(['_internal', 'pat']);
    getModuleRegistry().unregister('pat');
    getModuleRegistry().register(loaded('radio'));
    expect(await names()).toEqual(['_internal', 'radio']);
  });

  it('30 modules of 40 commands with 10 options each arrive whole', async () => {
    const { router } = await running();
    const options = Array.from({ length: 10 }, (_, i) => ({ name: `o${i}`, description: 'x'.repeat(100), type: 3 }));
    for (let m = 0; m < 30; m++) getModuleRegistry().register(loaded(`m${m}`, { commands: Array.from({ length: 40 }, (_, c) => ({ name: `c${c}`, description: 'y'.repeat(100), options })) }));
    const { body } = await list(router);
    expect(body.modules.slice(1).map((m: any) => m.commands.filter((c: any) => c.options.length === 10).length)).toEqual(Array(30).fill(40));
  });

  it('names an installed module the bot has not loaded, and one whose files are missing', async () => {
    const own = JSON.parse(fs.readFileSync(path.join(getModulesDir(), 'plugin-runtime', 'module.json'), 'utf8')).displayName;
    expect(own).not.toBe('plugin-runtime');
    h.store = { getInstalledModules: () => ['pat', 'plugin-runtime', 'gone'].map(name => ({ name, version: '1.0.0' })), filesMissing: (name: string) => name === 'gone' };
    const { router } = await running();
    getModuleRegistry().register(PAT());
    const { body } = await list(router);
    expect(body.notLoaded).toEqual([{ name: 'plugin-runtime', displayName: own }, { name: 'gone', displayName: 'gone', filesMissing: true }]);
    expect(body.modules.map((m: any) => m.name)).toEqual(['_internal', 'pat']);
  });
});

describe('NB141 a bot that gives no list is told as such', () => {
  const told = async (router: any) => {
    const { status, body } = await list(router);
    expect(status).toBe(200);
    expect(Object.keys(body).sort()).toEqual(['modules', 'modulesUnread', 'success']);
    expect(body.modules.map((m: any) => m.name)).toEqual(['_internal']);
    expect(body.modulesUnread.startsWith(CANT)).toBe(true);
    return body.modulesUnread.slice(CANT.length);
  };

  beforeEach(() => { h.store.getInstalledModules = () => [{ name: 'pat', version: '1.0.0' }]; });

  it('not running', async () => {
    expect(await told(createAppStoreRoutes(new BotManager()))).toBe('The bot is not running.');
  });

  it('starting: nothing is sent before it can take requests', async () => {
    const { manager, child } = await startedWith([{ stage: 'shared' }]);
    expect(await told(createAppStoreRoutes(manager))).toBe('The bot is starting and cannot take requests yet; nothing was sent to it. Try again in a moment.');
    expect(sentTo(child, 'component:list')).toEqual([]);
  });

  it('silent for 15 seconds', async () => {
    const { manager, child } = await startedWith([{ stage: 'guild' }]);
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    answering(child, () => undefined);
    let settled = false;
    const answer = told(createAppStoreRoutes(manager)).finally(() => { settled = true; });
    await vi.advanceTimersByTimeAsync(14_990);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(20);
    expect(await answer).toBe('The bot did not answer within 15 seconds.');
  });

  it('stopped between the request and its answer', async () => {
    const { manager, child } = await startedWith([{ stage: 'guild' }]);
    answering(child, () => undefined);
    const answer = told(createAppStoreRoutes(manager));
    await vi.waitFor(() => expect(sentTo(child, 'component:list')).toHaveLength(1));
    exitChild(child, 1);
    expect(await answer).toBe('The bot stopped before it answered.');
  });

  it.each([
    [{ success: false, error: 'the bot is in maintenance' }, 'The bot could not list them: the bot is in maintenance.'],
    [{ success: true }, 'The bot could not list them: it answered without a list.'],
  ])('answering %j', async (reply, text) => {
    const { manager, child } = await startedWith([{ stage: 'guild' }]);
    answering(child, () => reply);
    expect(await told(createAppStoreRoutes(manager))).toBe(text);
  });

  it('a channel that takes no message', async () => {
    const { manager, child } = await startedWith([{ stage: 'guild' }]);
    child.send = () => { throw new Error('Channel closed'); };
    expect(await told(createAppStoreRoutes(manager))).toBe('The bot could not be asked: Channel closed.');
  });

  it('failing while it builds the list', async () => {
    const { router } = await running();
    vi.spyOn(getModuleRegistry(), 'getAllModules').mockImplementation(() => { throw new Error('registry broken'); });
    expect(await told(router)).toBe('The bot could not list them: registry broken.');
  });
});
