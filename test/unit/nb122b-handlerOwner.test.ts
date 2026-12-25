import { EventEmitter } from 'events';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { ApplicationCommandType, Message } from 'discord.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// NB122: a handler belongs to the module whose code registers it, whichever way and whenever that code runs, and an
// unload takes away exactly the module's own handlers. Module folders on the disk through the real loader, reloader,
// registry and panel manager; each file of a folder calls the code a case gives its module.

const h = vi.hoisted(() => ({ manifests: [] as string[] }));

vi.mock('dotenv/config', () => ({}));
vi.mock('../../src/utils/envLoader', async orig => ({ ...(await orig<any>()), loadCredentials: () => ({}) }));
vi.mock('../../src/bot/internalSetup/utils/pathHelpers', async orig => ({ ...(await orig<any>()), findModuleManifests: () => h.manifests }));
vi.mock('../../src/bot/internalSetup/utils/commandUtils', async orig => ({ ...(await orig<any>()), reRegisterSlashCommands: async () => undefined }));
vi.mock('../../src/bot/internalSetup/utils/settings/settingsDiscovery', async orig => ({ ...(await orig<any>()), getModulesWithSettings: () => [] }));

import { _resetBootModules, loadModules, registerModuleComponents, runInitializers, runModuleLoadHooks } from '../../src/bot/internalSetup/clientInitializer';
import dispatchAutocomplete from '../../src/bot/internalSetup/events/interactionCreate/autocompleteHandler';
import dispatchButton, { registerButtonHandler } from '../../src/bot/internalSetup/events/interactionCreate/buttonHandler';
import dispatchMenu, { registerDropdownHandler } from '../../src/bot/internalSetup/events/interactionCreate/dropdownHandler';
import dispatchCommand from '../../src/bot/internalSetup/events/interactionCreate/handleCommands';
import dispatchModal, { registerModalHandler } from '../../src/bot/internalSetup/events/interactionCreate/modalSubmitHandler';
import dispatchReaction, { registerReactionHandler } from '../../src/bot/internalSetup/events/messageReactionAdd/reactionHandler';
import dispatchRemoved, { registerReactionRemoveHandler } from '../../src/bot/internalSetup/events/messageReactionRemove/reactionRemoveHandler';
import modToolsPanel from '../../src/bot/internalSetup/panels/modTools';
import { setupToggleIPCHandlers } from '../../src/bot/internalSetup/utils/ipcToggleHandler';
import { _resetModuleCrashes } from '../../src/bot/internalSetup/utils/moduleCrashes';
import { getModuleEventManager } from '../../src/bot/internalSetup/utils/moduleEventManager';
import { createHandlerMaps } from '../../src/bot/internalSetup/utils/moduleHandlers';
import { noteClientReady, runReadyHooks } from '../../src/bot/internalSetup/utils/moduleHooks';
import { getModuleRegistry, resetModuleRegistry } from '../../src/bot/internalSetup/utils/moduleRegistry';
import { loadModuleUnmarked } from '../../src/bot/internalSetup/utils/moduleReloader';
import { handlePersistentWarningButton } from '../../src/bot/internalSetup/utils/panel/persistentPanelWarning';
import { getPanelManager } from '../../src/bot/internalSetup/utils/panelManager';

type Register = (client: any) => unknown;
/** What a module's files do; each is called with what the framework hands the file. */
interface Code {
  imported?: () => unknown;
  requiredIntents?: () => unknown;
  initialize?: Register;
  callback?: Register;
  autocomplete?: Register;
  /** Makes the command a staff tool for messages. */
  fitsTarget?: Register;
  onLoad?: Register;
  onReady?: Register;
  onUnload?: Register;
  event?: Register;
  panel?: Record<string, unknown>;
}

const events = new EventEmitter();
// The panel manager keeps the first client it gets, so the file has one client and each case new handler maps.
const client: any = {
  options: { intents: 0 }, user: { id: 'bot' }, isReady: () => true,
  guilds: { cache: new Map(), fetch: async () => undefined }, users: { fetch: async () => undefined, cache: new Map() },
  on: (event: string, fn: (...a: any[]) => void) => { events.on(event, fn); return client; },
  removeListener: (event: string, fn: (...a: any[]) => void) => { events.removeListener(event, fn); return client; },
};

let root = '';
let ran: string[];
let logs: string[];
let code: Record<string, Code>;

const noop = async () => undefined;
const button = (id: string): Register => c => registerButtonHandler(c, id, noop, { timeoutMs: null });
const removed = (label: string, message = 'msg'): Register => c => registerReactionRemoveHandler(c, message, 'x', async () => { ran.push(label); });
const all = (...registers: Register[]): Register => c => { for (const register of registers) register(c); };

function folder(name: string): void {
  const dir = path.join(root, name);
  const mine = `(globalThis as any).__nb122b['${name}']`;
  const files: Record<string, string> = {
    'module.json': JSON.stringify({ name, displayName: name, version: '1.0.0', description: 'd', author: 'a', category: 'misc' }),
    'commands/cmd.ts': `${mine}.imported?.();
export default {
  name: '${name}-cmd', description: 'd',
  initialize: (c: any) => ${mine}.initialize?.(c),
  callback: async (c: any) => ${mine}.callback?.(c),
  autocomplete: async (c: any) => ${mine}.autocomplete?.(c),${code[name].fitsTarget ? `
  type: ${ApplicationCommandType.Message}, staffTool: true, fitsTarget: async (c: any) => ${mine}.fitsTarget(c),` : ''}
};\n`,
    'hooks.ts': ['onLoad', 'onReady', 'onUnload'].map(hook => `export const ${hook} = (ctx: any) => ${mine}.${hook}?.(ctx.client);\n`).join('')
      + `export const requiredIntents = async () => { await ${mine}.requiredIntents?.(); return []; };\n`,
  };
  if (code[name].event) files['events/messageCreate/on.ts'] = `export default (c: any) => ${mine}.event?.(c);\n`;
  if (code[name].panel) files['panels/main.ts'] = `export default { id: '${name}_panel', name: '${name}', description: 'd', callback: async () => ({ content: 'View' }), ...${mine}.panel };\n`;
  for (const [file, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
    fs.writeFileSync(path.join(dir, file), text);
  }
  if (!h.manifests.includes(path.join(dir, 'module.json'))) h.manifests.push(path.join(dir, 'module.json'));
}

async function hotLoad(name: string, parts: Code): Promise<void> {
  code[name] = parts;
  folder(name);
  expect(await loadModuleUnmarked(client, name)).toMatchObject({ success: true });
}

/** The modules loaded and started in runBot's order. */
async function boot(modules: Record<string, Code>): Promise<void> {
  for (const [name, parts] of Object.entries(modules)) {
    code[name] = parts;
    folder(name);
  }
  await loadModules();
  await runModuleLoadHooks(client);
  registerModuleComponents(client);
  for (const module of getModuleRegistry().getAllModules()) for (const panel of module.panels) getPanelManager().registerPanel(panel);
  noteClientReady(client);
  await runReadyHooks(client);
  await runInitializers(client);
}

const unload = (name: string) => getModuleRegistry().unloadModule(name);
const ownerOf = (kind: string, id: string) => client[kind].get(id)?._moduleName;
const removedOwners = (message = 'msg') => client.reactionRemoveHandlers.get(message)?.map((info: any) => info._moduleName);

const reaction = (message: string) => [{ partial: false, message: { id: message, guildId: 'g' }, emoji: { id: null, name: 'x' } }, { partial: false, bot: false, id: 'u' }] as [any, any];

/** Which handlers answer when a reaction is taken off the message. */
async function answers(message = 'msg'): Promise<string[]> {
  ran = [];
  await dispatchRemoved(client, ...reaction(message));
  return ran;
}

/** A promise and the call that ends it. */
function gate(): { passed: Promise<void>; open: () => void } {
  let open!: () => void;
  const passed = new Promise<void>(resolve => { open = resolve; });
  return { passed, open };
}

beforeEach(() => {
  vi.stubEnv('NODE_ENV', 'development');
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'nb122b-'));
  h.manifests = [];
  ran = [];
  logs = [];
  code = {};
  (globalThis as any).__nb122b = code;
  events.removeAllListeners();
  createHandlerMaps(client);
  _resetModuleCrashes();
  _resetBootModules();
  resetModuleRegistry();
  getModuleRegistry().setClient(client);
  getModuleEventManager().setClient(client);
  getPanelManager(client);
  vi.spyOn(console, 'log').mockImplementation((...a: unknown[]) => { logs.push(a.map(String).join(' ')); });
  vi.spyOn(console, 'warn').mockImplementation(() => undefined);
});
afterEach(async () => {
  for (const module of getModuleRegistry().getAllModules()) await unload(module.manifest.name);
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  _resetModuleCrashes();
  _resetBootModules();
  resetModuleRegistry();
  delete (globalThis as any).__nb122b;
  fs.rmSync(root, { recursive: true, force: true });
});

/** The maps with one handler per id: what it is, the map, the id and how a module registers it. */
const SINGLE_KINDS: Array<[string, string, string, Register]> = [
  ['button', 'buttonHandlers', 'one', button('one')],
  ['modal', 'modalHandlers', 'one', c => registerModalHandler(c, 'one', noop)],
  ['menu', 'dropdownHandlers', 'one', c => registerDropdownHandler(c, 'one', noop)],
  ['reaction', 'reactionHandlers', 'one_x', c => registerReactionHandler(c, 'one', 'x', noop)],
];

const LOADS: Array<[string, (register: Register) => Code]> = [
  ['onLoad', register => ({ onLoad: register })],
  ['onReady', register => ({ onReady: register })],
  ['initialize of a command', register => ({ initialize: register })],
  ['initialize of a panel', register => ({ panel: { initialize: register } })],
];

const WAYS = LOADS.flatMap(([what, parts]): Array<[string, (modules: Record<string, Register>) => Promise<void>]> => [
  [`${what} at a start`, modules => boot(Object.fromEntries(Object.entries(modules).map(([name, register]) => [name, parts(register)])))],
  [`${what} at a hot load`, async modules => { for (const [name, register] of Object.entries(modules)) await hotLoad(name, parts(register)); }],
]);

describe.each(WAYS)('two modules on one id, registered in %s', (_way, load) => {
  it.each([['a', 'b'], ['b', 'a']])('removed reactions of one message: the unload of %s leaves the handler of %s answering and takes its own', async (gone, stays) => {
    await load({ a: removed('a'), b: removed('b') });
    expect(await answers()).toEqual(['a', 'b']);
    expect(removedOwners()).toEqual(['a', 'b']);
    await unload(gone);
    expect(await answers()).toEqual([stays]);
    await unload(stays);
    expect(client.reactionRemoveHandlers.has('msg')).toBe(false);
  });

  it('an id of each kind that b took over from a: the unload of a leaves it, the unload of b takes it', async () => {
    const every = all(...SINGLE_KINDS.map(([, , , register]) => register));
    await load({ a: every, b: every });
    for (const [, kind, id] of SINGLE_KINDS) expect(ownerOf(kind, id), kind).toBe('b');
    await unload('a');
    for (const [, kind, id] of SINGLE_KINDS) expect(ownerOf(kind, id), kind).toBe('b');
    await unload('b');
    for (const [, kind, id] of SINGLE_KINDS) expect(client[kind].has(id), kind).toBe(false);
  });
});

describe('the unload of a module', () => {
  it.each(SINGLE_KINDS)('takes its own %s and leaves the one the framework registered', async (_what, kind, id, register) => {
    register(client);
    const framework = client[kind].get(id);
    await hotLoad('a', { initialize: button('a_button') });
    await unload('a');
    expect(client[kind].get(id)).toBe(framework);
    await hotLoad('a', { initialize: register });
    expect(ownerOf(kind, id)).toBe('a');
    await unload('a');
    expect(client[kind].has(id)).toBe(false);
  });

  it('leaves the framework\'s removed reaction on a message it shares, and counts every handler it takes', async () => {
    removed('framework')(client);
    const both = all(button('one'), removed('a'));
    await hotLoad('a', { initialize: both, onReady: both });
    expect(await answers()).toEqual(['framework', 'a', 'a']);
    await unload('a');
    expect(logs).toContain('[ModuleRegistry] Unloaded a: 0 listeners, 0 panels, 1 interaction handlers, 2 reaction handlers removed');
    expect(await answers()).toEqual(['framework']);
  });

  it('takes what its onUnload registers', async () => {
    await hotLoad('a', { onUnload: button('parting') });
    await unload('a');
    expect(logs.some(line => line.includes('Registered button handler for customId/prefix: parting'))).toBe(true);
    expect(client.buttonHandlers.has('parting')).toBe(false);
  });
});

describe('a reload', () => {
  it('of either module on one message leaves each handler answering once', async () => {
    await hotLoad('a', { initialize: removed('a') });
    await hotLoad('b', { initialize: removed('b') });
    await hotLoad('b', { initialize: removed('b again') });
    expect(await answers()).toEqual(['a', 'b again']);
    await hotLoad('a', { initialize: removed('a again') });
    expect(await answers()).toEqual(['b again', 'a again']);
  });

  it('takes a removed reaction that a command registered after the load', async () => {
    await hotLoad('a', { callback: removed('from the command') });
    await command('a');
    expect(await answers()).toEqual(['from the command']);
    await hotLoad('a', { initialize: removed('a again') });
    expect(await answers()).toEqual(['a again']);
  });
});

describe('two loads that overlap', () => {
  /** Loads x with a register before and after a wait, and y whole during that wait. */
  async function overlap(hook: 'onLoad' | 'initialize', y: Code): Promise<void> {
    const reached = gate();
    const wait = gate();
    const loading = hotLoad('x', { [hook]: async (c: any) => {
      all(button('x_early'), removed('x early'))(c);
      reached.open();
      await wait.passed;
      all(button('x_late'), button('taken'), removed('x late'))(c);
    } });
    await reached.passed;
    await hotLoad('y', y);
    wait.open();
    await loading;
  }
  const y: Code = { initialize: all(button('y_own'), button('taken'), removed('y')) };

  it.each(['onLoad', 'initialize'] as const)('while the %s of one waits: each handler belongs to the module that registered it, before and after the wait', async hook => {
    await overlap(hook, y);
    expect([...client.buttonHandlers].map(([id, info]) => [id, info._moduleName])).toEqual([['x_early', 'x'], ['y_own', 'y'], ['taken', 'x'], ['x_late', 'x']]);
    expect(removedOwners()).toEqual(['x', 'y', 'x']);
    await unload('x');
    expect([...client.buttonHandlers.keys()]).toEqual(['y_own']);
    expect(await answers()).toEqual(['y']);
    await unload('y');
    expect(client.buttonHandlers.size).toBe(0);
    expect(client.reactionRemoveHandlers.size).toBe(0);
  });

  it('the module that loaded meanwhile, unloaded first, leaves the handlers of the one that waited', async () => {
    await overlap('onLoad', y);
    await unload('y');
    expect([...client.buttonHandlers.keys()].sort()).toEqual(['taken', 'x_early', 'x_late']);
    expect(await answers()).toEqual(['x early', 'x late']);
  });
});

describe('two modules whose code overlaps at a start of the bot', () => {
  it('what the initialize of one left running still registers for its own module while the next one\'s waits', async () => {
    const wait = gate();
    const done = gate();
    await boot({
      a: { initialize: c => { void wait.passed.then(() => { button('a_late')(c); done.open(); }); } },
      b: { initialize: async c => { wait.open(); await done.passed; button('b_own')(c); } },
    });
    expect([ownerOf('buttonHandlers', 'a_late'), ownerOf('buttonHandlers', 'b_own')]).toEqual(['a', 'b']);
  });
});

const chat = (name: string, more: Record<string, unknown> = {}): any => ({
  isChatInputCommand: () => true, isContextMenuCommand: () => false, commandName: `${name}-cmd`, guildId: null, user: { id: 'u' }, ...more,
});
const command = (name: string) => dispatchCommand(client, chat(name));
const component = (customId: string): any => ({
  isButton: () => true, isAnySelectMenu: () => true, isModalSubmit: () => true, inGuild: () => false,
  customId, guildId: null, user: { id: 'u' }, createdTimestamp: 0, message: { id: 'm', createdTimestamp: 0 },
});
const context = (): any => ({ client, interaction: {}, panelId: 'a_panel', userId: 'u', guildId: null, accessMethod: 'direct_command' });
const OWNER = 'web-ui-owner';
const VIEW = { content: 'View' };
/** A panel whose `part` registers. */
const panelThat = (part: string, more: Record<string, unknown> = {}): Code => ({ panel: { [part]: async () => { late(client); return VIEW; }, ...more } });

/** What module a registers once it runs: a button of its own, a button that b holds, and a removed reaction on b's message. */
const late: Register = all(button('late'), button('held'), removed('a'));

async function openPersistent(): Promise<void> {
  const posted = Object.assign(Object.create(Message.prototype), { id: 'posted', channelId: 'c' });
  await handlePersistentWarningButton({
    client, user: { id: 'u' }, guildId: '900000000000000001', message: { id: 'warning' }, channel: { send: async () => posted },
    deferUpdate: noop, deleteReply: noop, editReply: noop,
  } as any, 'a_panel');
}

/** Each way the framework calls into a module that is loaded: the module and what makes its code run. */
const RUNS: Array<[string, Code, () => unknown]> = [
  ['its command', { callback: late }, () => command('a')],
  ['the autocomplete of its command', { autocomplete: late }, () => dispatchAutocomplete(client, chat('a', { isAutocomplete: () => true, respond: noop }))],
  ['the check of its staff tool for the Mod Tools list', { fitsTarget: late }, () => modToolsPanel.callback({ ...context(), interaction: {
    commandType: ApplicationCommandType.Message, targetId: 't', targetMessage: { id: 't' }, guildId: 'g', user: { id: 'u' },
  } })],
  ['its event handler',{ event: late }, () => { events.emit('messageCreate', {}); return vi.waitFor(() => expect(client.buttonHandlers.has('late')).toBe(true)); }],
  ['its button', { initialize: c => registerButtonHandler(c, 'go', async () => { late(c); }, { timeoutMs: null }) }, () => dispatchButton(client, component('go'))],
  ['its menu', { initialize: c => registerDropdownHandler(c, 'go', async () => { late(c); }, null) }, () => dispatchMenu(client, component('go'))],
  ['its modal', { initialize: c => registerModalHandler(c, 'go', async () => { late(c); }) }, () => dispatchModal(client, component('go'))],
  ['its reaction', { initialize: c => registerReactionHandler(c, 'go', 'x', async () => { late(c); }) }, () => dispatchReaction(client, ...reaction('go'))],
  ['its removed reaction', { initialize: c => registerReactionRemoveHandler(c, 'go', 'x', async () => { late(c); }) }, () => dispatchRemoved(client, ...reaction('go'))],
  ['its panel', panelThat('callback'), () => getPanelManager().handlePanelInteraction(context())],
  ['a button of its panel', panelThat('handleButton'), () => getPanelManager().handleButtonInteraction(context(), 'go')],
  ['a button of its persistent panel', panelThat('handleButton', { persistent: true }), () => getPanelManager().handleButtonInteraction(context(), 'go')],
  ['a menu of its panel', panelThat('handleDropdown'), () => getPanelManager().handleDropdownInteraction(context(), ['v'])],
  ['a modal of its panel', panelThat('handleModal'), () => getPanelManager().handleModalInteraction(context(), 'go')],
  ['a modal of its persistent panel', panelThat('handleModal', { persistent: true }), () => getPanelManager().handleModalInteraction(context(), 'go')],
  ['its panel in the web UI', panelThat('callback'), () => getPanelManager().executePanelForWebUI('a_panel', OWNER)],
  ['a button of its panel in the web UI', panelThat('handleButton'), () => getPanelManager().handleWebUIButton('a_panel', 'go', OWNER)],
  ['a menu of its panel in the web UI', panelThat('handleDropdown'), () => getPanelManager().handleWebUIDropdown('a_panel', ['v'], OWNER)],
  ['a modal of its panel in the web UI', panelThat('handleModal'), () => getPanelManager().handleWebUIModal('a_panel', 'go', {}, OWNER)],
  ['its persistent panel, opened from the warning', panelThat('callback', { persistent: true }), openPersistent],
  ['onPersistentCreated of its panel', panelThat('onPersistentCreated', { persistent: true }), openPersistent],
];

describe('a handler registered while a loaded module runs', () => {
  it.each(RUNS)('in %s: belongs to it, also on an id another module holds, and goes with it', async (_what, parts, run) => {
    await hotLoad('b', { initialize: all(button('held'), removed('b')) });
    await hotLoad('a', parts);
    expect(ownerOf('buttonHandlers', 'held')).toBe('b');
    await run();
    expect([ownerOf('buttonHandlers', 'late'), ownerOf('buttonHandlers', 'held'), removedOwners()]).toEqual(['a', 'a', ['b', 'a']]);

    await unload('b');
    expect([ownerOf('buttonHandlers', 'late'), ownerOf('buttonHandlers', 'held'), removedOwners()]).toEqual(['a', 'a', ['a']]);
    await unload('a');
    expect([...client.buttonHandlers.keys()]).toEqual([]);
    expect(client.reactionRemoveHandlers.has('msg')).toBe(false);
  });

  it('in the button of another module\'s panel in the web UI: belongs to the module of the button', async () => {
    await hotLoad('a', { initialize: c => registerButtonHandler(c, 'go', async () => { button('late')(c); }, { timeoutMs: null }) });
    await hotLoad('b', { panel: { handleButton: async () => null } });
    await getPanelManager().handleWebUIButton('b_panel', 'go', OWNER);
    expect(ownerOf('buttonHandlers', 'late')).toBe('a');
  });

  it('in a command that another module calls: belongs to the module of the command', async () => {
    const { default: getLocalCommands } = await import('../../src/bot/internalSetup/utils/getLocalCommands');
    await hotLoad('a', { callback: button('late') });
    await hotLoad('b', { callback: c => getLocalCommands().find((cmd: any) => cmd.name === 'a-cmd').callback(c, {}) });
    await command('b');
    expect(ownerOf('buttonHandlers', 'late')).toBe('a');
  });

  it.each<[string, (arm: () => void) => Code]>([
    ['onLoad', arm => ({ onLoad: arm })],
    ['a file as it is imported', arm => ({ imported: arm })],
  ])('in a timer set by %s: belongs to it and goes with it', async (_what, parts) => {
    const fired = gate();
    await hotLoad('a', parts(() => { setTimeout(() => { button('late')(client); fired.open(); }, 5); }));
    await fired.passed;
    expect(ownerOf('buttonHandlers', 'late')).toBe('a');
    await unload('a');
    expect(client.buttonHandlers.has('late')).toBe(false);
  });

  it('in a timer set by requiredIntents: belongs to it', async () => {
    const fired = gate();
    await boot({ a: { requiredIntents: () => { setTimeout(() => { button('late')(client); fired.open(); }, 5); } } });
    await fired.passed;
    expect(ownerOf('buttonHandlers', 'late')).toBe('a');
  });
});

describe('a module panel switched off and on', () => {
  it('leaves the handlers its initialize registers again with the module, and they go with it', async () => {
    await hotLoad('a', { panel: { initialize: all(button('one'), removed('a')) } });
    const answered = new Map<string, any>();
    const original = process.send;
    const listeners = process.listeners('message');
    try {
      (process as any).send = (message: any) => { answered.set(message.requestId, message.data); return true; };
      setupToggleIPCHandlers(client);
      for (const enabled of [false, true]) {
        process.emit('message' as any, { type: 'component:toggle', requestId: String(enabled), data: { module: 'a', componentType: 'panel', name: 'a_panel', enabled } } as any, undefined as any);
        await vi.waitFor(() => expect(answered.get(String(enabled))).toEqual({ success: true }));
      }
    } finally {
      (process as any).send = original;
      for (const listener of process.listeners('message')) if (!listeners.includes(listener)) process.removeListener('message', listener as any);
    }
    expect(logs.filter(line => line.includes('Registered button handler for customId/prefix: one'))).toHaveLength(2);
    expect(ownerOf('buttonHandlers', 'one')).toBe('a');
    await unload('a');
    expect(client.buttonHandlers.has('one')).toBe(false);
    expect(client.reactionRemoveHandlers.has('msg')).toBe(false);
  });
});
