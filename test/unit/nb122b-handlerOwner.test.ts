import { AsyncResource } from 'async_hooks';
import { EventEmitter } from 'events';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { ApplicationCommandType, Message } from 'discord.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// NB122: a handler belongs to the module whose code registers it, whichever way and whenever that code runs, and an
// unload takes away exactly the module's own handlers. Module folders on the disk through the real loader, reloader,
// registry and panel manager; each file of a folder calls the code a case gives its module.

const h = vi.hoisted(() => ({ manifests: [] as string[], settingsPanel: null as any, eventGate: undefined as Promise<void> | undefined }));

vi.mock('dotenv/config', () => ({}));
vi.mock('../../src/utils/envLoader', async orig => ({ ...(await orig<any>()), loadCredentials: () => ({}) }));
vi.mock('../../src/bot/internalSetup/utils/pathHelpers', async orig => ({ ...(await orig<any>()), findModuleManifests: () => h.manifests }));
vi.mock('../../src/bot/internalSetup/utils/commandUtils', async orig => ({ ...(await orig<any>()), reRegisterSlashCommands: async () => undefined }));
vi.mock('../../src/bot/internalSetup/utils/settings/settingsDiscovery', async orig => ({ ...(await orig<any>()), getModulesWithSettings: () => (h.settingsPanel ? [{ name: 'a' }] : []) }));
vi.mock('../../src/bot/internalSetup/utils/settings/settingsPanelFactory', async orig => ({ ...(await orig<any>()), createAllSettingsPanels: () => [h.settingsPanel] }));

vi.mock('../../src/bot/internalSetup/utils/dataBackends/boot', async orig => {
  const real = await orig<any>();
  return { ...real, gateEventDispatch: async (...args: unknown[]) => { await h.eventGate; return real.gateEventDispatch(...args); } };
});

import { _resetBootModules, loadModules, registerModuleComponents, runInitializers, runModuleLoadHooks } from '../../src/bot/internalSetup/clientInitializer';
import dispatchAutocomplete from '../../src/bot/internalSetup/events/interactionCreate/autocompleteHandler';
import dispatchButton, { registerButtonHandler } from '../../src/bot/internalSetup/events/interactionCreate/buttonHandler';
import dispatchMenu, { registerDropdownHandler } from '../../src/bot/internalSetup/events/interactionCreate/dropdownHandler';
import dispatchCommand from '../../src/bot/internalSetup/events/interactionCreate/handleCommands';
import dispatchModal, { registerModalHandler } from '../../src/bot/internalSetup/events/interactionCreate/modalSubmitHandler';
import dispatchReaction, { registerReactionHandler, unregisterReactionHandler } from '../../src/bot/internalSetup/events/messageReactionAdd/reactionHandler';
import cleanUpDeleted from '../../src/bot/internalSetup/events/messageDelete/reactionCleanup';
import dispatchRemoved, { registerReactionRemoveHandler, unregisterReactionRemoveHandler } from '../../src/bot/internalSetup/events/messageReactionRemove/reactionRemoveHandler';
import modToolsPanel from '../../src/bot/internalSetup/panels/modTools';
import { componentConfigPath } from '../../src/bot/internalSetup/utils/appStoreConfigFile';
import { applyAllDisabledStatesOnBoot, setupToggleIPCHandlers } from '../../src/bot/internalSetup/utils/ipcToggleHandler';
import { _resetModuleCrashes } from '../../src/bot/internalSetup/utils/moduleCrashes';
import { getModuleEventManager } from '../../src/bot/internalSetup/utils/moduleEventManager';
import { createHandlerMaps, runAsModule } from '../../src/bot/internalSetup/utils/moduleHandlers';
import { noteClientReady, runReadyHooks } from '../../src/bot/internalSetup/utils/moduleHooks';
import { getModuleRegistry, resetModuleRegistry } from '../../src/bot/internalSetup/utils/moduleRegistry';
import { loadModuleUnmarked } from '../../src/bot/internalSetup/utils/moduleReloader';
import { setStoppedServingHook } from '../../src/bot/internalSetup/utils/servingGate';
import { PanelLoader } from '../../src/bot/internalSetup/utils/panel/panelLoader';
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
/** Names the command file of each load: vitest imports one path once, so a reload under the same name gets the old copy. */
let loads = 0;

const noop = async () => undefined;
const button = (id: string): Register => c => registerButtonHandler(c, id, noop, { timeoutMs: null });
const removed = (label: string, message = 'msg'): Register => c => registerReactionRemoveHandler(c, message, 'x', async () => { ran.push(label); });
const all = (...registers: Register[]): Register => c => { for (const register of registers) register(c); };

function folder(name: string): void {
  const dir = path.join(root, name);
  const mine = `(globalThis as any).__nb122b['${name}']`;
  const files: Record<string, string> = {
    'module.json': JSON.stringify({ name, displayName: name, version: '1.0.0', description: 'd', author: 'a', category: 'misc' }),
    [`commands/cmd${loads += 1}.ts`]: `const own = ${mine};
own.imported?.();
export default {
  name: '${name}-cmd', description: 'd',
  initialize: (c: any) => own.initialize?.(c),
  callback: async (c: any) => ${mine}.callback?.(c),
  autocomplete: async (c: any) => ${mine}.autocomplete?.(c),${code[name].fitsTarget ? `
  type: ${ApplicationCommandType.Message}, staffTool: true, fitsTarget: async (c: any) => ${mine}.fitsTarget(c),` : ''}
};\n`,
    'hooks.ts': ['onLoad', 'onReady', 'onUnload'].map(hook => `export const ${hook} = (ctx: any) => ${mine}.${hook}?.(ctx.client);\n`).join('')
      + `export const requiredIntents = async () => { await ${mine}.requiredIntents?.(); return []; };\n`,
  };
  if (code[name].event) files['events/messageCreate/on.ts'] = `export default (c: any) => ${mine}.event?.(c);\n`;
  if (code[name].panel) files['panels/main.ts'] = `export default { id: '${name}_panel', name: '${name}', description: 'd', callback: async () => ({ content: 'View' }), ...${mine}.panel };\n`;
  fs.rmSync(path.join(dir, 'commands'), { recursive: true, force: true });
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

/** The modules loaded and started in runBot's order; `connecting` runs before the login. */
async function boot(modules: Record<string, Code>, connecting?: () => Promise<unknown>): Promise<void> {
  for (const [name, parts] of Object.entries(modules)) {
    code[name] = parts;
    folder(name);
  }
  await loadModules();
  await runModuleLoadHooks(client);
  registerModuleComponents(client);
  for (const module of getModuleRegistry().getAllModules()) for (const panel of module.panels) getPanelManager().registerPanel(panel);
  await connecting?.();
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
  h.settingsPanel = null;
  h.eventGate = undefined;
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

describe('NB125: a module changed while the bot still connects', () => {
  it('unloaded: nothing of its commands is on the client after the login, and the module that stays has its own', async () => {
    await boot({ a: { initialize: all(button('a_button'), removed('a')) }, b: { initialize: all(button('b_button'), removed('b')) } }, () => unload('a'));
    expect([...client.buttonHandlers.keys()]).toEqual(['b_button']);
    expect(await answers()).toEqual(['b']);
    expect(logs).toContain('[Initializer] Did not initialize 1 command(s) of a: the module was unloaded before its turn');
  });

  it('reloaded: the initialize of the new copy runs once and the one of the old copy never', async () => {
    const calls: string[] = [];
    await boot(
      { a: { initialize: c => { calls.push('old'); removed('old')(c); } }, b: { initialize: removed('b') } },
      () => hotLoad('a', { initialize: c => { calls.push('new'); removed('new')(c); } }),
    );
    expect(calls).toEqual(['new']);
    expect(await answers()).toEqual(['new', 'b']);
    expect(logs).toContain('[Initializer] Did not initialize 1 command(s) of a: the copy of the module that is loaded now does not hold them');
  });
});

describe('NB125: unregisterReactionRemoveHandler', () => {
  const unregister: Register = c => unregisterReactionRemoveHandler(c, 'msg');

  it('takes every handler of the module that calls it and leaves those of others on the message', async () => {
    removed('framework')(client);
    await hotLoad('a', { initialize: all(removed('a'), removed('a too'), removed('a elsewhere', 'other')), callback: unregister });
    await hotLoad('b', { initialize: removed('b'), callback: unregister });
    await command('a');
    expect(await answers()).toEqual(['framework', 'b']);
    expect(await answers('other')).toEqual(['a elsewhere']);
    await command('b');
    expect(await answers()).toEqual(['framework']);
  });

  it('called from code of no module, takes those of no module', async () => {
    removed('framework')(client);
    await hotLoad('a', { initialize: removed('a') });
    unregister(client);
    expect(await answers()).toEqual(['a']);
  });

  it('a deleted message loses the handlers of every module', async () => {
    removed('framework')(client);
    await hotLoad('a', { initialize: removed('a') });
    await cleanUpDeleted(client, { id: 'msg' } as any);
    expect(client.reactionRemoveHandlers.has('msg')).toBe(false);
  });
});

describe('NB125: unregisterReactionHandler', () => {
  const on = (emoji: string, message = 'msg'): Register => c => registerReactionHandler(c, message, emoji, noop);
  const keys = () => [...client.reactionHandlers.keys()].sort();

  beforeEach(async () => {
    await hotLoad('b', { initialize: all(on('b'), on('b2')) });
    on('framework')(client);
  });

  it('without an emoji, called by a module: takes its own and those of no known owner, and leaves those of others', async () => {
    await hotLoad('a', { initialize: all(on('a'), on('a2'), on('a', 'other')), callback: c => unregisterReactionHandler(c, 'msg') });
    await command('a');
    expect(keys()).toEqual(['msg_b', 'msg_b2', 'other_a']);
  });

  it('with an emoji, called by a module: takes its own or one of no known owner, and leaves the one of another', async () => {
    await hotLoad('a', { initialize: all(on('a'), on('a2')), callback: c => { for (const emoji of ['a', 'b', 'framework']) unregisterReactionHandler(c, 'msg', emoji); } });
    await command('a');
    expect(keys()).toEqual(['msg_a2', 'msg_b', 'msg_b2']);
  });

  it('called from code of no module: takes the one of any module, and without an emoji all of the message', async () => {
    unregisterReactionHandler(client, 'msg', 'b');
    expect(keys()).toEqual(['msg_b2', 'msg_framework']);
    on('x', 'other')(client);
    await cleanUpDeleted(client, { id: 'msg' } as any);
    expect(keys()).toEqual(['other_x']);
  });

  it('called by the new copy of a module: takes the handler an older copy registered', async () => {
    await hotLoad('a', { onLoad: on('a') });
    const old = client.reactionHandlers.get('msg_a');
    await hotLoad('a', { callback: c => unregisterReactionHandler(c, 'msg', 'a') });
    client.reactionHandlers.set('msg_a', old);
    await command('a');
    expect(keys()).toEqual(['msg_b', 'msg_b2', 'msg_framework']);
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

async function openPersistent({ sending, deferUpdate = noop }: { sending?: Promise<void>; deferUpdate?: () => Promise<unknown> } = {}): Promise<void> {
  const posted = Object.assign(Object.create(Message.prototype), { id: 'posted', channelId: 'c' });
  await handlePersistentWarningButton({
    client, user: { id: 'u' }, guildId: '900000000000000001', message: { id: 'warning' }, channel: { send: async () => { await sending; return posted; } },
    deferUpdate, deleteReply: noop, editReply: noop,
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
  ['its persistent panel, opened from the warning', panelThat('callback', { persistent: true }), () => openPersistent()],
  ['onPersistentCreated of its panel', panelThat('onPersistentCreated', { persistent: true }), () => openPersistent()],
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

/** Switches a panel through the web UI's message and gives the answer; `during` runs before the answer is awaited. */
async function switchPanel(enabled: boolean, name = 'a_panel', module = 'a', during?: () => Promise<unknown>): Promise<any> {
  let answer: any;
  const original = process.send;
  const listeners = process.listeners('message');
  try {
    (process as any).send = (message: any) => { answer = message.data; return true; };
    setupToggleIPCHandlers(client);
    process.emit('message' as any, { type: 'component:toggle', requestId: 'r', data: { module, componentType: 'panel', name, enabled } } as any, undefined as any);
    await during?.();
    await vi.waitFor(() => expect(answer).toBeDefined());
    return answer;
  } finally {
    (process as any).send = original;
    for (const listener of process.listeners('message')) if (!listeners.includes(listener)) process.removeListener('message', listener as any);
  }
}

/** Switches a's panel, one state after the other. */
async function toggle(...states: boolean[]): Promise<void> {
  for (const enabled of states) expect(await switchPanel(enabled)).toEqual({ success: true });
}

describe('a module panel switched off and on', () => {
  it('leaves the handlers its initialize registers again with the module, and they go with it', async () => {
    await hotLoad('a', { panel: { initialize: all(button('one'), removed('a')) } });
    await toggle(false, true);
    expect(logs.filter(line => line.includes('Registered button handler for customId/prefix: one'))).toHaveLength(2);
    expect(ownerOf('buttonHandlers', 'one')).toBe('a');
    await unload('a');
    expect(client.buttonHandlers.has('one')).toBe(false);
    expect(client.reactionRemoveHandlers.has('msg')).toBe(false);
  });

  it('NB125: switched off, the handlers of its initialize are gone and the others stay; switched on, each stands once', async () => {
    const every = all(...SINGLE_KINDS.map(([, , , register]) => register));
    await hotLoad('b', { initialize: removed('b') });
    await hotLoad('a', { initialize: all(button('of the command'), removed('command')), panel: { initialize: async (c: any) => {
      removed('panel')(c);
      await Promise.resolve();
      every(c);
    } } });
    expect(await answers()).toEqual(['b', 'panel', 'command']);
    await toggle(false);
    for (const [, kind, id] of SINGLE_KINDS) expect(client[kind].has(id), kind).toBe(false);
    expect(client.buttonHandlers.has('of the command')).toBe(true);
    expect(await answers()).toEqual(['b', 'command']);
    await toggle(true);
    for (const [, kind, id] of SINGLE_KINDS) expect(ownerOf(kind, id), kind).toBe('a');
    expect(await answers()).toEqual(['b', 'command', 'panel']);
    expect(removedOwners()).toEqual(['b', 'a', 'a']);
  });

  it('NB125: switched on while it is on, each of its handlers still stands once', async () => {
    await hotLoad('a', { panel: { initialize: removed('panel') } });
    await toggle(true);
    expect(await answers()).toEqual(['panel']);
  });

  it('NB125: what the panel registers when it is opened stays with the module, since switching it on does not register it again', async () => {
    await hotLoad('a', panelThat('callback'));
    await getPanelManager().handlePanelInteraction(context());
    await toggle(false);
    expect(await answers()).toEqual(['a']);
    await unload('a');
    expect(client.reactionRemoveHandlers.has('msg')).toBe(false);
  });

  it('NB125: a panel of another module that took over the id takes no handler of the first one', async () => {
    await hotLoad('a', { panel: { initialize: removed('a') } });
    await hotLoad('b', { panel: { id: 'a_panel', initialize: removed('b') } });
    // NB154: the switch of a's panel leaves b's, which holds the id now.
    await toggle(false);
    expect(await answers()).toEqual(['a', 'b']);
    expect(await switchPanel(false, 'a_panel', 'b')).toEqual({ success: true });
    expect(await answers()).toEqual(['a']);
  });

  it('NB125: the unload line of a module counts the handlers of its panels', async () => {
    await hotLoad('a', { panel: { initialize: all(button('one'), removed('a')) } });
    await unload('a');
    expect(logs).toContain('[ModuleRegistry] Unloaded a: 0 listeners, 1 panels, 1 interaction handlers, 1 reaction handlers removed');
  });
});

describe('NB125: a panel switched off before its module goes', () => {
  const NOT_FOUND = (id: string) => ({ success: false, error: `Panel ${id} definition not found` });
  const settings = (label: string) => { h.settingsPanel = { id: 'settings_a', name: 'a', description: 'd', callback: noop, initialize: removed(label) }; };

  it('unloaded: switching it on answers that it was not found, and neither the panel nor a handler comes back', async () => {
    await hotLoad('a', { panel: { initialize: all(button('one'), removed('a')) } });
    await toggle(false);
    await unload('a');
    expect(await switchPanel(true)).toEqual(NOT_FOUND('a_panel'));
    expect(getPanelManager().getPanel('a_panel')).toBeUndefined();
    expect(client.buttonHandlers.size).toBe(0);
    expect(await answers()).toEqual([]);
  });

  it('reloaded: switching it on runs the initialize of the new copy', async () => {
    await hotLoad('a', { panel: { name: 'old', initialize: removed('a') } });
    const old = getPanelManager().getPanel('a_panel');
    await toggle(false);
    vi.resetModules();
    await hotLoad('a', { panel: { name: 'new', initialize: removed('a') } });
    await toggle(true);
    const now = getPanelManager().getPanel('a_panel');
    expect(now).not.toBe(old);
    expect(now).toBe(getModuleRegistry().getModule('a')!.panels[0]);
    expect(await answers()).toEqual(['a']);
  });

  it('a settings panel: gone with the module, and the one of the new copy after a reload', async () => {
    settings('old');
    await hotLoad('a', {});
    expect(await switchPanel(false, 'settings_a')).toEqual({ success: true });
    expect(await answers()).toEqual([]);
    settings('new');
    await hotLoad('a', {});
    expect(await switchPanel(true, 'settings_a')).toEqual({ success: true });
    expect(await answers()).toEqual(['new']);
    expect(await switchPanel(false, 'settings_a')).toEqual({ success: true });
    await unload('a');
    expect(await switchPanel(true, 'settings_a')).toEqual(NOT_FOUND('settings_a'));
    expect(await answers()).toEqual([]);
  });

  it('a panel of another module on the same id: the one that comes back is not of the module that went', async () => {
    await hotLoad('a', { panel: { initialize: removed('a') } });
    await hotLoad('b', { panel: { id: 'a_panel', initialize: removed('b') } });
    await toggle(false);
    await unload('b');
    await toggle(true);
    expect(getPanelManager().getPanel('a_panel')).toBe(getModuleRegistry().getModule('a')!.panels[0]);
    expect(await answers()).toEqual(['a']);
  });
});

const standing = () => SINGLE_KINDS.filter(([, kind, id]) => client[kind].has(id)).map(([what]) => what);
const KINDS = SINGLE_KINDS.map(([what]) => what);
const turn = () => new Promise(resolve => setImmediate(resolve));

describe('NB125: code of a module that still waits when its copy goes', () => {
  const every = (label: string) => all(...SINGLE_KINDS.map(([, , , register]) => register), removed(label));
  const REFUSED = '[Modules] A handler of module a was not registered: since the code that registers it began, the module was unloaded or reloaded';
  const refused = () => logs.filter(line => line === REFUSED).length;

  it.each(['initialize', 'onLoad', 'onReady'] as const)('%s, the module unloaded meanwhile: registers none', async hook => {
    const reached = gate();
    const wait = gate();
    const loading = hotLoad('a', { [hook]: async (c: any) => { reached.open(); await wait.passed; every('a')(c); } });
    await reached.passed;
    await unload('a');
    wait.open();
    await loading;
    expect(standing()).toEqual([]);
    expect(await answers()).toEqual([]);
    expect(refused()).toBe(5);
  });

  it.each(['initialize', 'onLoad', 'onReady'] as const)('%s, the module reloaded meanwhile: the handlers of the new copy stand and the old one adds none', async hook => {
    const wait = gate();
    await hotLoad('a', { [hook]: (c: any) => { void wait.passed.then(() => every('old')(c)); } });
    await hotLoad('a', { [hook]: every('new') });
    const mine = SINGLE_KINDS.map(([, kind, id]) => client[kind].get(id));
    wait.open();
    await turn();
    for (const [index, [, kind, id]] of SINGLE_KINDS.entries()) expect(client[kind].get(id), kind).toBe(mine[index]);
    expect(await answers()).toEqual(['new']);
    expect(refused()).toBe(5);
  });

  it('NB140: code its files started, the load failed meanwhile: registers none, also after the next good load', async () => {
    const wait = gate();
    code.a = { imported: () => { void wait.passed.then(() => every('failed')(client)); } };
    folder('a');
    // A file in place of the folder: the load throws after the commands were imported.
    fs.writeFileSync(path.join(root, 'a', 'events'), 'x');
    expect(await loadModuleUnmarked(client, 'a')).toMatchObject({ success: false, notRunning: true });
    fs.rmSync(path.join(root, 'a', 'events'));
    await hotLoad('a', {});
    wait.open();
    await turn();
    expect(standing()).toEqual([]);
    expect(await answers()).toEqual([]);
    expect(refused()).toBe(5);
  });

  it('a command, unloaded or reloaded while it runs: registers none', async () => {
    for (const next of [() => unload('a'), () => hotLoad('a', {})]) {
      const wait = gate();
      await hotLoad('a', { callback: async c => { await wait.passed; every('a')(c); } });
      const running = command('a');
      await turn();
      await next();
      wait.open();
      await running;
      expect(standing()).toEqual([]);
      expect(await answers()).toEqual([]);
    }
    expect(refused()).toBe(10);
  });

  it('a panel whose id another module took: its initialize registers none after the unload, and the other one\'s handlers stay', async () => {
    const wait = gate();
    await hotLoad('a', { panel: { initialize: async (c: any) => { await wait.passed; every('a')(c); } } });
    await hotLoad('b', { panel: { id: 'a_panel', initialize: removed('b') } });
    // The unload of a takes the panel of that id away, whoever holds it; b's is put back so that only a's copy is gone.
    const panel = getPanelManager().getPanel('a_panel')!;
    await unload('a');
    getPanelManager().registerPanel(panel);
    wait.open();
    await turn();
    expect(standing()).toEqual([]);
    expect(await answers()).toEqual(['b']);
  });

  it('a turn that begins after the unload: registers none, and the next copy registers again', async () => {
    await hotLoad('a', {});
    await unload('a');
    runAsModule('a', () => every('a')(client));
    expect(standing()).toEqual([]);
    expect(await answers()).toEqual([]);
    await hotLoad('a', { initialize: every('again') });
    expect(standing()).toEqual(KINDS);
    expect(await answers()).toEqual(['again']);
  });

  it('a module that waits while another one is unloaded and reloaded registers as before', async () => {
    const wait = gate();
    await hotLoad('b', {});
    await hotLoad('a', { onLoad: c => { void wait.passed.then(() => every('a')(c)); } });
    await hotLoad('b', {});
    await unload('b');
    wait.open();
    await turn();
    expect(standing()).toEqual(KINDS);
    expect(await answers()).toEqual(['a']);
    expect(refused()).toBe(0);
  });

  it('what a file of the new copy starts as it is imported, beside the old copy: registers once the new copy is loaded, and no more after its unload', async () => {
    const waits = [gate(), gate()];
    await hotLoad('a', { initialize: every('old') });
    await hotLoad('a', { imported: () => {
      for (const wait of waits) {
        void wait.passed.then(() => every('file')(client));
        runAsModule('a', () => { void wait.passed.then(() => removed('turn in the file')(client)); });
      }
    } });
    expect(standing()).toEqual([]);
    waits[0].open();
    await turn();
    expect(standing()).toEqual(KINDS);
    expect((await answers()).sort()).toEqual(['file', 'turn in the file']);
    expect(refused()).toBe(0);
    await unload('a');
    waits[1].open();
    await turn();
    expect(standing()).toEqual([]);
    expect(await answers()).toEqual([]);
    expect(refused()).toBe(6);
  });

  it('a repeating timer registers while its copy is loaded and no more after a reload', async () => {
    let tick!: () => void;
    await hotLoad('a', { onLoad: c => { tick = AsyncResource.bind(() => every('timer')(c)); } });
    tick();
    expect(standing()).toEqual(KINDS);
    expect(await answers()).toEqual(['timer']);
    await hotLoad('a', {});
    tick();
    expect(standing()).toEqual([]);
    expect(await answers()).toEqual([]);
  });

  it('a module that reloads itself from its own command: the new copy registers', async () => {
    await hotLoad('a', { callback: () => hotLoad('a', { initialize: every('new'), panel: { initialize: button('panel') } }) });
    await command('a');
    expect(standing()).toEqual(KINDS);
    expect(client.buttonHandlers.has('panel')).toBe(true);
    expect(await answers()).toEqual(['new']);
  });
});

describe('NB125: code of an ended copy and the handlers of the new one', () => {
  const every = (label: string) => all(...SINGLE_KINDS.map(([, , , register]) => register), removed(label));
  const mine = () => SINGLE_KINDS.map(([, kind, id]) => client[kind].get(id));
  const NOT_REMOVED = '[Modules] Handlers of module a were not removed: since the code that removes them began, the module was unloaded or reloaded';

  it('a command that takes its handlers off a message and registers them again: those of the new copy stand', async () => {
    const wait = gate();
    const both = (label: string) => all(c => registerReactionHandler(c, 'msg', 'x', noop), removed(label));
    await hotLoad('a', { initialize: both('old'), callback: async c => {
      await wait.passed;
      unregisterReactionHandler(c, 'msg');
      unregisterReactionHandler(c, 'msg', 'x');
      unregisterReactionRemoveHandler(c, 'msg');
      both('old')(c);
    } });
    const running = command('a');
    await turn();
    await hotLoad('a', { initialize: both('new') });
    const added = client.reactionHandlers.get('msg_x');
    wait.open();
    await running;
    expect(client.reactionHandlers.get('msg_x')).toBe(added);
    expect(added).toBeDefined();
    expect(await answers()).toEqual(['new']);
    expect(logs.filter(line => line === NOT_REMOVED)).toHaveLength(3);
  });

  it('the initialize of a panel that was switched off and on meanwhile takes off none of the second run', async () => {
    const wait = gate();
    let runs = 0;
    await hotLoad('a', { panel: { initialize: async (c: any) => {
      runs += 1;
      if (runs === 2) return removed('second')(c);
      await wait.passed;
      unregisterReactionRemoveHandler(c, 'msg');
    } } });
    await toggle(false, true);
    wait.open();
    await turn();
    expect(await answers()).toEqual(['second']);
    expect(logs).toContain('[Panels] Handlers of panel a_panel were not removed: since its initialize began, the panel was switched off, unloaded or registered again');
  });

  it('a web UI button that answers nothing after a reload: the panel it draws again registers as the new copy', async () => {
    const wait = gate();
    // vitest gives a panel file its first copy again, so both loads share this panel.
    let draw = () => undefined as void;
    const parts = { panel: { handleButton: async () => { await wait.passed; return null; }, callback: async () => { draw(); return VIEW; } } };
    await hotLoad('a', parts);
    const running = getPanelManager().handleWebUIButton('a_panel', 'none', OWNER);
    await turn();
    await hotLoad('a', parts);
    draw = () => { button('drawn')(client); };
    wait.open();
    expect(await running).toMatchObject({ success: true });
    expect(ownerOf('buttonHandlers', 'drawn')).toBe('a');
  });

  /** Each call that looks module code up, waits, and then runs it. */
  const WAITS: Array<[string, (wait: Promise<void>) => { parts: Code; run: () => unknown }]> = [
    ['a reaction whose fetch waits', wait => ({
      parts: { initialize: c => registerReactionHandler(c, 'go', 'x', async () => { every('old')(c); }) },
      run: () => { const [full, user] = reaction('go'); return dispatchReaction(client, { ...full, partial: true, fetch: async () => { await wait; return full; } }, user); },
    })],
    ['a removed reaction whose fetch waits', wait => ({
      parts: { initialize: c => registerReactionRemoveHandler(c, 'go', 'x', async () => { every('old')(c); }) },
      run: () => { const [full, user] = reaction('go'); return dispatchRemoved(client, { ...full, partial: true, fetch: async () => { await wait; return full; } }, user); },
    })],
    ['an event whose gate waits', wait => ({
      parts: { event: every('old') },
      run: async () => { h.eventGate = wait; events.emit('messageCreate', {}); await wait; await turn(); },
    })],
    ['a button in the web UI whose user is looked up', wait => ({
      parts: { panel: { handleButton: async () => null }, initialize: c => registerButtonHandler(c, 'go', async () => { every('old')(c); }, { timeoutMs: null }) },
      run: async () => {
        const fetch = client.users.fetch;
        client.users.fetch = async () => { await wait; return undefined; };
        try { await getPanelManager().handleWebUIButton('a_panel', 'go', OWNER); } finally { client.users.fetch = fetch; }
      },
    })],
    ['a persistent panel whose click waits', wait => ({
      parts: { panel: { persistent: true, callback: async () => { every('old')(client); return VIEW; } } },
      run: () => openPersistent({ deferUpdate: () => wait }),
    })],
    ['a persistent panel whose message waits', wait => ({
      parts: { panel: { persistent: true, onPersistentCreated: () => { every('old')(client); } } },
      run: () => openPersistent({ sending: wait }),
    })],
  ];

  it.each(WAITS)('%s across a reload: runs as the old copy and leaves the handlers of the new one', async (_what, make) => {
    const wait = gate();
    const { parts, run } = make(wait.passed);
    await hotLoad('a', parts);
    const running = run();
    await turn();
    await hotLoad('a', { ...parts, initialize: every('new') });
    const added = mine();
    wait.open();
    await running;
    expect(mine()).toEqual(added);
    for (const [index, info] of mine().entries()) expect(info).toBe(added[index]);
    expect(await answers()).toEqual(['new']);
    expect(logs.filter(line => line.startsWith('[Modules] A handler of module a was not registered: '))).toHaveLength(5);
  });
});

describe('NB125: a panel whose async initialize fails or does not end', () => {
  let errors: string[];
  const failing = async () => { await turn(); throw new Error('no channel'); };
  const failed = (id: string) => ({ success: false, switched: true, error: `Panel ${id} is switched on, but its start failed: no channel` });

  beforeEach(() => {
    errors = [];
    vi.spyOn(console, 'error').mockImplementation((...a: unknown[]) => { errors.push(a.map(String).join(' ')); });
  });
  afterEach(() => { vi.useRealTimers(); });

  it('rejects: each start logs it with the panel, and the switch answers why the start failed', async () => {
    await hotLoad('a', { panel: { initialize: failing } });
    await vi.waitFor(() => expect(errors).toEqual(['[PanelManager] Error initializing panel a_panel: Error: no channel']));
    await toggle(false);
    expect(await switchPanel(true)).toEqual(failed('a_panel'));
    expect(errors).toHaveLength(2);
  });

  it.each(['settings', 'system'])('rejects in one of the %s panels at the start of the bot: logged with the panel', async kind => {
    const loader = new PanelLoader(client, getPanelManager().getClient().panels) as any;
    if (kind === 'settings') {
      h.settingsPanel = { id: 'fw_panel', name: 'n', description: 'd', callback: noop, initialize: failing };
      await loader.loadSettingsPanels();
    } else {
      (code as any).fw = { initialize: failing };
      fs.writeFileSync(path.join(root, 'fw.ts'), `export default { id: 'fw_panel', name: 'n', description: 'd', callback: async () => undefined, initialize: (c: any) => (globalThis as any).__nb122b.fw.initialize(c) };\n`);
      await loader.loadPanelsFromDirectory(root, 'system');
    }
    try {
      await vi.waitFor(() => expect(errors).toEqual([`[PanelLoader] Error initializing ${kind === 'settings' ? 'settings ' : ''}panel fw_panel: Error: no channel`]));
      expect(await switchPanel(true, 'fw_panel', '_internal')).toEqual(failed('fw_panel'));
      expect(errors).toHaveLength(1);
    } finally {
      getPanelManager().unregisterPanel('fw_panel');
    }
  });

  it.each<[string, () => unknown]>([['threw', () => { throw new Error('no channel'); }], ['rejected', failing]])('a settings panel that stands again after a reload and whose start %s: switching it on says so', async (_how, initialize) => {
    h.settingsPanel = { id: 'settings_a', name: 'a', description: 'd', callback: noop };
    await hotLoad('a', {});
    expect(await switchPanel(false, 'settings_a')).toEqual({ success: true });
    h.settingsPanel = { ...h.settingsPanel, initialize };
    await hotLoad('a', {});
    expect(await switchPanel(true, 'settings_a')).toEqual(failed('settings_a'));
  });

  it('does not end: the switch waits five seconds and answers that it cannot confirm the start', async () => {
    await hotLoad('a', { panel: { initialize: () => new Promise(() => undefined) } });
    await toggle(false);
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    expect(await switchPanel(true, 'a_panel', 'a', async () => {
      await vi.advanceTimersByTimeAsync(4_999);
      expect(vi.getTimerCount()).toBe(1);
      await vi.advanceTimersByTimeAsync(1);
      expect(vi.getTimerCount()).toBe(0);
    })).toEqual({ success: false, switched: true, error: "Panel a_panel is switched on, but can't confirm its start: it had not finished after 5 seconds" });
  });

  it('its module unloaded while the switch waits: the answer does not say that the panel started', async () => {
    const wait = gate();
    await hotLoad('a', { panel: { initialize: () => wait.passed } });
    await toggle(false);
    const answer = await switchPanel(true, 'a_panel', 'a', async () => { await turn(); await unload('a'); wait.open(); });
    expect(answer).toEqual({ success: false, switched: true, error: 'Panel a_panel was switched on, but it was unloaded or registered again before its start was confirmed' });
  });
});

describe('NB125: a panel whose initialize throws', () => {
  const broken: Code = { panel: { initialize: (c: any) => { button('one')(c); throw new Error('no channel'); } } };
  const FAILED = { success: false, switched: true, error: 'Panel a_panel is switched on, but its start failed: no channel' };

  beforeEach(() => { vi.spyOn(console, 'error').mockImplementation(() => undefined); });

  it('switched on, from the cache and from its module: the answer says that it is on and why its start failed', async () => {
    await hotLoad('a', broken);
    expect(await switchPanel(false)).toEqual({ success: true });
    expect(await switchPanel(true)).toEqual(FAILED);
    expect(getPanelManager().getPanel('a_panel')).toBeDefined();
    expect(await switchPanel(true)).toEqual(FAILED);
    expect(await switchPanel(false)).toEqual({ success: true });
    expect(getPanelManager().getPanel('a_panel')).toBeUndefined();
    expect(client.buttonHandlers.has('one')).toBe(false);
  });
});

describe('NB125: a panel whose initialize still waits', () => {
  const every = all(...SINGLE_KINDS.map(([, , , register]) => register), removed('panel'));

  /** A panel whose initialize registers when `pass` is called; each call ends the earliest run that waits. */
  function waiting(): { parts: Code; pass: () => Promise<void> } {
    const gates: Array<ReturnType<typeof gate>> = [];
    return {
      parts: { panel: { initialize: async (c: any) => {
        const mine = gate();
        gates.push(mine);
        await mine.passed;
        every(c);
      } } },
      pass: async () => {
        gates.shift()!.open();
        await new Promise(resolve => setImmediate(resolve));
      },
    };
  }

  it('registers every kind of handler when it goes on and the panel is still there', async () => {
    const { parts, pass } = waiting();
    await hotLoad('a', parts);
    await pass();
    expect(standing()).toEqual(KINDS);
    expect(await answers()).toEqual(['panel']);
  });

  it('switched off by the file at the start of the bot: registers none, and switched on, each stands once', async () => {
    const { parts, pass } = waiting();
    fs.mkdirSync(path.dirname(componentConfigPath()), { recursive: true });
    fs.writeFileSync(componentConfigPath(), JSON.stringify({ 'a:panel:a_panel': false }));
    try {
      await boot({ a: parts }, async () => applyAllDisabledStatesOnBoot());
    } finally {
      fs.rmSync(componentConfigPath(), { force: true });
    }
    await pass();
    expect(standing()).toEqual([]);
    expect(await answers()).toEqual([]);
    expect(logs.filter(line => line.startsWith('[Panels] A handler of panel a_panel was not registered: '))).toHaveLength(5);
    expect(await switchPanel(true, 'a_panel', 'a', async () => { await turn(); await pass(); })).toEqual({ success: true });
    expect(standing()).toEqual(KINDS);
    expect(await answers()).toEqual(['panel']);
  });

  it.each([['the first run ends first', false], ['the second run ends first', true]])('switched off and on before it goes on, %s: each handler stands once', async (_what, secondFirst) => {
    const opens: Array<() => void> = [];
    await hotLoad('a', { panel: { initialize: async (c: any) => {
      const mine = gate();
      opens.push(mine.open);
      await mine.passed;
      every(c);
    } } });
    await toggle(false);
    expect(await switchPanel(true, 'a_panel', 'a', async () => {
      await turn();
      for (const open of secondFirst ? opens.reverse() : opens) {
        open();
        await turn();
      }
    })).toEqual({ success: true });
    expect(opens).toHaveLength(2);
    expect(standing()).toEqual(KINDS);
    expect(await answers()).toEqual(['panel']);
  });

  it('its module unloaded meanwhile: registers none', async () => {
    const { parts, pass } = waiting();
    await hotLoad('a', parts);
    await unload('a');
    await pass();
    expect(standing()).toEqual([]);
    expect(await answers()).toEqual([]);
  });
});

describe('NB125: a panel of the framework', () => {
  it('switched off and on: it comes back with its handlers', async () => {
    getPanelManager().registerPanel({ id: 'fw_panel', name: 'n', description: 'd', callback: noop, initialize: removed('fw') } as any);
    try {
      expect(await switchPanel(false, 'fw_panel', '_internal')).toEqual({ success: true });
      expect(await answers()).toEqual([]);
      expect(await switchPanel(true, 'fw_panel', '_internal')).toEqual({ success: true });
      expect(await answers()).toEqual(['fw']);
    } finally {
      getPanelManager().unregisterPanel('fw_panel');
    }
  });

  it.each(['settings', 'system'])('loaded with the %s panels at the start: switched off, the handlers of its initialize are gone', async kind => {
    const panels = getPanelManager().getClient().panels;
    const loader = new PanelLoader(client, panels) as any;
    const text = { id: 'fw_panel', name: 'n', description: 'd' };
    if (kind === 'settings') {
      h.settingsPanel = { ...text, callback: noop, initialize: removed('fw') };
      await loader.loadSettingsPanels();
    } else {
      (code as any).fw = { initialize: removed('fw') };
      fs.writeFileSync(path.join(root, 'fw.ts'), `export default { ...${JSON.stringify(text)}, callback: async () => undefined, initialize: (c: any) => (globalThis as any).__nb122b.fw.initialize(c) };\n`);
      await loader.loadPanelsFromDirectory(root, 'system');
    }
    expect(await answers()).toEqual(['fw']);
    getPanelManager().unregisterPanel('fw_panel');
    expect(await answers()).toEqual([]);
  });
});

it('NB125: the initialize of a settings panel runs once at a hot load', async () => {
  let calls = 0;
  h.settingsPanel = { id: 'settings_a', name: 'a', description: 'd', callback: noop, initialize: () => { calls += 1; } };
  await hotLoad('a', {});
  expect(calls).toBe(1);
});

describe('NB133: code of a copy that is gone', () => {
  const panels = getPanelManager;
  const own = (label: string): any => ({ id: 'a_panel', name: label, description: 'd', callback: async () => VIEW, initialize: button(label) });
  const CHANGES: Array<[string, (c: any) => unknown, string, unknown]> = [
    ['registerPanel', () => panels().registerPanel(own('late')), 'registered', 'the module was unloaded or reloaded, or its load failed'],
    ['unregisterPanel', () => panels().unregisterPanel('a_panel'), 'unregistered', false],
  ];
  const line = (done: string) => `[Modules] Panel a_panel was not ${done}: since the code of module a that asked for it began, the module was unloaded or reloaded, or its load failed`;

  it.each(CHANGES)('%s after a reload: the panel of the new copy stands with its handlers, and the call answers that it did nothing', async (_what, change, done, refusal) => {
    const wait = gate();
    const answered: unknown[] = [];
    await hotLoad('a', { onLoad: c => { void wait.passed.then(() => answered.push(change(c))); }, panel: {} });
    await hotLoad('a', { onLoad: () => { panels().registerPanel(own('new')); } });
    const standing = panels().getPanel('a_panel');
    expect(standing?.name).toBe('new');
    wait.open();
    await turn();
    expect(panels().getPanel('a_panel')).toBe(standing);
    expect([client.buttonHandlers.has('new'), client.buttonHandlers.has('late')]).toEqual([true, false]);
    expect(logs).toContain(line(done));
    expect(answered).toEqual([refusal]);
    panels().unregisterPanel('a_panel');
  });

  it.each<[string, () => any]>([
    ['a panel it registered itself', () => own('late')],
    ['a panel of its panels folder', () => getModuleRegistry().getModule('a')!.panels[0]],
  ])('a collector of the old copy that registers %s again after a reload, called in no module: the panel of the new copy stands', async (_what, panelOf) => {
    let mine: any;
    await hotLoad('a', { panel: {}, onLoad: () => {
      mine = panelOf();
      panels().registerPanel(mine);
      events.on('collect', () => panels().registerPanel(mine));
    } });
    events.emit('collect');
    expect(panels().getPanel('a_panel')).toBe(mine);
    vi.resetModules();
    await hotLoad('a', { panel: {}, onLoad: () => { panels().registerPanel(own('new')); } });
    const standing = panels().getPanel('a_panel');
    expect(standing?.name).toBe('new');
    events.emit('collect');
    expect(panels().getPanel('a_panel')).toBe(standing);
    expect([client.buttonHandlers.has('new'), client.buttonHandlers.has('late')]).toEqual([true, false]);
    expect(logs).toContain('[Modules] Panel a_panel was not registered: since it was last registered, its module was unloaded or reloaded');
    panels().unregisterPanel('a_panel');
  });

  it('a panel object that a reload gives again stands for the new copy', async () => {
    await hotLoad('a', { panel: {} });
    const panel = panels().getPanel('a_panel');
    await hotLoad('a', { panel: {} });
    expect(getModuleRegistry().getModule('a')!.panels[0]).toBe(panel);
    expect(panels().getPanel('a_panel')).toBe(panel);
  });

  it('the panel object of an unloaded module that the running code of another module registers: it stands', async () => {
    await hotLoad('a', { panel: {} });
    const panel = panels().getPanel('a_panel')!;
    let change: () => unknown = () => undefined;
    await hotLoad('b', { callback: () => change() });
    await unload('a');
    expect(panels().getPanel('a_panel')).toBeUndefined();
    change = () => panels().registerPanel(panel);
    await command('b');
    expect(panels().getPanel('a_panel')).toBe(panel);
    panels().unregisterPanel('a_panel');
  });

  it('a module whose list of panels has an empty entry: its other panel stands with its handlers, and goes with the module', async () => {
    const panel = own('listed');
    getModuleRegistry().register({ manifest: { name: 'c' }, path: path.join(root, 'c'), commands: [], events: new Map(), panels: [undefined, panel], exports: new Map(), importedFiles: [] } as any);
    panels().registerPanel(panel);
    expect([panels().getPanel('a_panel'), client.buttonHandlers.has('listed')]).toEqual([panel, true]);
    expect(await unload('c')).toBe(true);
    expect([panels().getPanel('a_panel'), client.buttonHandlers.has('listed')]).toEqual([undefined, false]);
  });

  it('registerPanel after an unload registers nothing', async () => {
    const wait = gate();
    await hotLoad('a', { onLoad: () => { void wait.passed.then(() => panels().registerPanel(own('late'))); } });
    await unload('a');
    wait.open();
    await turn();
    expect(panels().getPanel('a_panel')).toBeUndefined();
  });

  it.each(CHANGES)('%s by a version whose load failed, after the next good load: the panel of the good copy stands', async (_what, change) => {
    const wait = gate();
    code.a = { imported: () => { void wait.passed.then(() => change(client)); } };
    folder('a');
    fs.writeFileSync(path.join(root, 'a', 'events'), 'x');
    expect(await loadModuleUnmarked(client, 'a')).toMatchObject({ success: false, notRunning: true });
    fs.rmSync(path.join(root, 'a', 'events'));
    await hotLoad('a', { onLoad: () => { panels().registerPanel(own('good')); } });
    wait.open();
    await turn();
    expect(panels().getPanel('a_panel')?.name).toBe('good');
    expect([client.buttonHandlers.has('good'), client.buttonHandlers.has('late')]).toEqual([true, false]);
    panels().unregisterPanel('a_panel');
  });

  it('code of the copy that runs registers and unregisters a panel as before', async () => {
    let change: (c: any) => unknown = () => undefined;
    await hotLoad('a', { callback: c => change(c) });
    change = CHANGES[0][1];
    await command('a');
    expect(panels().getPanel('a_panel')?.name).toBe('late');
    change = CHANGES[1][1];
    await command('a');
    expect(panels().getPanel('a_panel')).toBeUndefined();
  });

  it('a module that reloads itself from its own command: the panel it no longer has is gone and the new one is there', async () => {
    await hotLoad('a', { panel: {}, callback: () => hotLoad('a', { panel: { id: 'a_second' } }) });
    vi.resetModules();
    await command('a');
    expect(panels().getPanel('a_panel')).toBeUndefined();
    expect(panels().getPanel('a_second')).toBeDefined();
  });

  it('an expired reaction handler whose fetch waits across a reload: the handler of the new copy stays', async () => {
    const wait = gate();
    const until = (endTime: number): Register => c => registerReactionHandler(c, 'go', 'x', noop, { endTime });
    await hotLoad('a', { initialize: until(1) });
    const [full, user] = reaction('go');
    const running = dispatchReaction(client, { ...full, partial: true, fetch: async () => { await wait.passed; return full; } }, user);
    await turn();
    await hotLoad('a', { initialize: until(Date.now() + 3_600_000) });
    const added = client.reactionHandlers.get('go_x');
    wait.open();
    await running;
    expect(added).toBeDefined();
    expect(client.reactionHandlers.get('go_x')).toBe(added);
    client.reactionHandlers.get('go_x').endTime = 1;
    await dispatchReaction(client, ...reaction('go'));
    expect(client.reactionHandlers.has('go_x')).toBe(false);
  });

  it.each<[string, () => unknown]>([['rejects', async () => { throw new Error('no owner'); }], ['throws', () => { throw new Error('no owner'); }]])('an onPersistentCreated that %s is logged with the panel', async (_how, onPersistentCreated) => {
    const errors: string[] = [];
    vi.spyOn(console, 'error').mockImplementation((...a: unknown[]) => { errors.push(a.map(String).join(' ')); });
    await hotLoad('a', { panel: { persistent: true, onPersistentCreated } });
    await openPersistent();
    await turn();
    expect(errors).toEqual(['[PersistentPanelWarning] Error in onPersistentCreated callback for a_panel: Error: no owner']);
  });

  it('onUnload does not run in a process that stopped serving, and the module is unloaded all the same', async () => {
    let runs = 0;
    const parts = { onUnload: () => { runs += 1; } };
    await hotLoad('a', parts);
    setStoppedServingHook(() => true);
    try {
      expect(await unload('a')).toBe(true);
    } finally {
      setStoppedServingHook(null);
    }
    expect([runs, getModuleRegistry().getModule('a')]).toEqual([0, undefined]);
    await hotLoad('a', parts);
    await unload('a');
    expect(runs).toBe(1);
  });
});
