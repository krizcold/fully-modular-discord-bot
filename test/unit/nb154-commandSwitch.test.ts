import fs from 'fs';
import path from 'path';
import { ApplicationCommandType, Collection } from 'discord.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// NB154: the switch of a command acts on the command it names, module and whole name together, at registration, at the
// switch and when the command is used. The commands come from the real module registry and the real getLocalCommands.

vi.hoisted(() => { process.env.GUILD_ID = 'g-test'; });
vi.mock('../../src/bot/internalSetup/utils/dataManager', async orig => ({
  ...(await orig<any>()),
  loadGlobalData: () => ({ guildId: 'g-test' }),
  saveGlobalData: () => true,
}));
vi.mock('../../src/bot/internalSetup/utils/pathHelpers', async orig => ({ ...(await orig<any>()), findModuleManifests: () => [] }));

import registerCommands from '../../src/bot/internalSetup/events/clientReady/registerCommands';
import handleAutocomplete from '../../src/bot/internalSetup/events/interactionCreate/autocompleteHandler';
import handleCommands from '../../src/bot/internalSetup/events/interactionCreate/handleCommands';
import { componentConfigPath } from '../../src/bot/internalSetup/utils/appStoreConfigFile';
import { isCommandRunnable } from '../../src/bot/internalSetup/utils/commandGate';
import { componentKey, parseComponentKey } from '../../src/bot/internalSetup/utils/componentKey';
import { findLocalCommand, handleInvoke } from '../../src/bot/internalSetup/utils/ipcCommandHandler';
import { toggleCommand } from '../../src/bot/internalSetup/utils/ipcToggleHandler';
import { getModuleRegistry, resetModuleRegistry } from '../../src/bot/internalSetup/utils/moduleRegistry';
import { getPanelManager } from '../../src/bot/internalSetup/utils/panelManager';

const USR = ApplicationCommandType.User;
let ran: string[] = [];

function load(name: string, commands: object[]): void {
  getModuleRegistry().register({
    manifest: { name, displayName: name, version: '1.0.0' }, path: path.join('nowhere', name),
    commands: commands.map((c: any) => ({ callback: () => { ran.push(`${name} ${c.name}`); }, ...c })),
    events: new Map(), panels: [], exports: new Map(), initialized: true, importedFiles: [],
  } as any);
}

const pat = (module: string) => ({ name: 'pat', description: `of ${module}`, autocomplete: () => [{ name: module, value: module }] });

function store(config: object | string): void {
  fs.mkdirSync(path.dirname(componentConfigPath()), { recursive: true });
  fs.writeFileSync(componentConfigPath(), typeof config === 'string' ? config : JSON.stringify(config));
}
const off = (...keys: string[]) => store(Object.fromEntries(keys.map(key => [key, false])));

function discord(existing: Array<{ name: string; type?: number; description?: string }> = []) {
  const entries = new Map<string, any>(existing.map((e, i) => [`old-${i}`, { type: 1, options: [], ...e, id: `old-${i}` }]));
  let made = 0;
  const commands = {
    fetch: async (o?: any) => new Collection<string, any>(o?.guildId ? [] : entries),
    create: vi.fn(async (data: any) => { const id = `new-${++made}`; entries.set(id, { type: 1, ...data, id }); }),
    edit: async (id: string, data: any) => { entries.set(id, { type: 1, ...data, id }); },
    delete: vi.fn(async (id: string) => { entries.delete(id); }),
  };
  const client: any = { application: { commands }, guilds: { cache: new Map() } };
  return { client, commands, shown: () => [...entries.values()].map(e => `${e.name}/${e.type}/${e.description ?? ''}`).sort() };
}

async function use(commandName: string, commandType = 1): Promise<string> {
  ran = [];
  const replies: string[] = [];
  await handleCommands({} as any, {
    commandName, commandType, guildId: null, user: { id: 'u1' }, isChatInputCommand: () => commandType === 1, isContextMenuCommand: () => commandType !== 1,
    reply: async (r: any) => { replies.push(r.content); },
  } as any);
  return [...ran, ...replies].join('; ');
}

beforeEach(() => {
  resetModuleRegistry();
  store({});
  for (const level of ['log', 'warn', 'error', 'debug'] as const) vi.spyOn(console, level).mockImplementation(() => undefined);
});
afterEach(() => {
  fs.rmSync(componentConfigPath(), { force: true });
  resetModuleRegistry();
  vi.restoreAllMocks();
});

describe('a key of component-config.json', () => {
  it.each([['a', 'command', 'Report: spam'], ['_internal', 'panel', 'x:event:y'], ['a', 'event', ':'], ['a', 'command', 'two\nlines']] as const)('names %s, %s, %j and is read back whole', (module, type, name) => {
    expect(parseComponentKey(componentKey(module, type, name))).toEqual({ module, type, name });
  });

  it.each(['a:command', 'a:command:', ':command:x', 'a:other:x', 'command'])('%s names no part', key => {
    expect(parseComponentKey(key)).toBeNull();
  });
});

describe('two modules with a command of one name', () => {
  beforeEach(() => { load('a', [pat('a')]); load('b', [pat('b')]); });

  it.each([['a', 'b'], ['b', 'a']])('registration with the one of %s off keeps the entry, for %s', async (gone, stays) => {
    off(`${gone}:command:pat`);
    const { client, commands, shown } = discord([{ name: 'pat', description: `of ${gone}` }]);
    expect(await registerCommands(client, { runOrphanCleanup: false })).toMatchObject({ deleted: 0, failed: 0 });
    expect(commands.delete).not.toHaveBeenCalled();
    expect(shown()).toEqual([`pat/1/of ${stays}`]);
  });

  it('registration with both on leaves the entry of the one a use runs', async () => {
    const { client, shown } = discord();
    for (let i = 0; i < 2; i++) {
      await registerCommands(client, { runOrphanCleanup: false });
      expect(shown()).toEqual(['pat/1/of a']);
    }
    expect(await use('pat')).toBe('a pat');
    const line = '[registerCommands] Did not register "pat" of module b: module a has a command of that name that is on too, and that one runs';
    expect(vi.mocked(console.warn).mock.calls.filter(([text]) => String(text).startsWith('[registerCommands]'))).toEqual([[line], [line]]);
  });

  it('registration with both off deletes the entry', async () => {
    off('a:command:pat', 'b:command:pat');
    const { client, shown } = discord([{ name: 'pat', description: 'of a' }]);
    await registerCommands(client, { runOrphanCleanup: false });
    expect(shown()).toEqual([]);
  });

  it('a use runs the one that is on, and is refused with both off', async () => {
    off('a:command:pat');
    expect(await use('pat')).toBe('b pat');
    off('b:command:pat');
    expect(await use('pat')).toBe('a pat');
    off('a:command:pat', 'b:command:pat');
    expect(await use('pat')).toBe('This command is switched off.');
    off('c:command:pat', '_internal:command:pat');
    expect(await use('pat')).toBe('a pat');
  });

  it('once the file cannot be read, the last applied switches decide in the same way', async () => {
    off('a:command:pat');
    await registerCommands(discord().client, { runOrphanCleanup: false });
    store('{ torn');
    expect(await use('pat')).toBe('b pat');
    expect([{ name: 'pat', _moduleName: 'a' }, { name: 'pat', _moduleName: 'b' }].map(c => isCommandRunnable(c).runnable)).toEqual([false, true]);
  });

  it('the suggestions while typing come from the one that is on', async () => {
    off('a:command:pat');
    const answers: any[] = [];
    await handleAutocomplete({} as any, { isAutocomplete: () => true, commandName: 'pat', guildId: null, user: { id: 'u1' }, responded: false, respond: async (list: any) => { answers.push(list); } } as any);
    expect(answers).toEqual([[{ name: 'b', value: 'b' }]]);
  });

  it('the console runs the one that is on, and says so with none on', async () => {
    const client: any = { isReady: () => true, guilds: { cache: new Map() }, users: { cache: new Map() }, user: { id: 'bot' } };
    vi.spyOn(getPanelManager(client), 'getClient').mockReturnValue(client);
    off('a:command:pat');
    ran = [];
    expect(findLocalCommand('pat')).toMatchObject({ _moduleName: 'b' });
    await handleInvoke({ command: 'pat' });
    expect(ran).toEqual(['b pat']);
    off('a:command:pat', 'b:command:pat');
    expect(await handleInvoke({ command: 'pat' })).toEqual({ success: false, ran: false, error: 'pat is disabled in Components' });
  });

  it('switched off and on one after the other, the entry is always that of the one a use runs', async () => {
    const { client, shown } = discord([{ name: 'pat', description: 'of a' }]);
    off('a:command:pat');
    expect(await toggleCommand(client, 'a', 'pat', false)).toEqual({ success: true, message: 'Command "pat" of module a is switched off; its entry on Discord stays for the command of that name of module b' });
    expect(shown()).toEqual(['pat/1/of b']);
    off('a:command:pat', 'b:command:pat');
    expect(await toggleCommand(client, 'b', 'pat', false)).toEqual({ success: true });
    expect(shown()).toEqual([]);
    off('a:command:pat');
    expect(await toggleCommand(client, 'b', 'pat', true)).toEqual({ success: true });
    expect(shown()).toEqual(['pat/1/of b']);
    off();
    expect(await toggleCommand(client, 'a', 'pat', true)).toEqual({ success: true });
    expect(shown()).toEqual(['pat/1/of a']);
    expect(await toggleCommand(client, 'b', 'pat', true)).toEqual({ success: true, message: 'Command "pat" of module b is switched on, but module a has a command of that name that is on too, and that one runs' });
    expect(shown()).toEqual(['pat/1/of a']);
    expect(await use('pat')).toBe('a pat');
  });

  it('a refusal of Discord while the entry is handed over is told', async () => {
    const { client, commands } = discord();
    commands.create.mockRejectedValue(new Error('refused'));
    off('a:command:pat');
    const answer = await toggleCommand(client, 'a', 'pat', false);
    expect(answer).toEqual({ success: false, error: 'Command "pat" of module a is stored as switched off, but its entry on Discord was not changed to the command of that name of module b: Command "pat" did not reach Discord (see the bot log)' });
  });

  it('a test-server command of the same name has an entry of its own', async () => {
    resetModuleRegistry();
    load('a', [pat('a')]);
    load('b', [{ ...pat('b'), testOnly: true }]);
    off('a:command:pat');
    const { client, shown } = discord([{ name: 'pat', description: 'of a' }]);
    expect(await toggleCommand(client, 'a', 'pat', false)).toEqual({ success: true });
    expect(shown()).toEqual([]);
  });
});

describe('one module with commands of one name and different types', () => {
  const MSG = ApplicationCommandType.Message;
  const both = [{ name: 'Report', type: USR }, { name: 'Report', type: MSG }];

  it('one switch takes both entries off and puts both back', async () => {
    load('a', both);
    const { client, shown } = discord([...both, { name: 'Report', description: 'of another' }]);
    off('a:command:Report');
    expect(await toggleCommand(client, 'a', 'Report', false)).toEqual({ success: true });
    expect(shown()).toEqual(['Report/1/of another']);
    off();
    expect(await toggleCommand(client, 'a', 'Report', true)).toEqual({ success: true });
    expect(shown()).toEqual(['Report/1/of another', 'Report/2/', 'Report/3/']);
  });

  it.each([[USR, MSG, 'members'], [MSG, USR, 'messages']])('a refusal of Discord for type %i is told, and type %i is still switched', async (refused, done, on) => {
    load('a', both);
    const { client, commands, shown } = discord();
    const create = commands.create.getMockImplementation()!;
    commands.create.mockImplementation(async (data: any) => { if (data.type === refused) throw new Error('refused'); return create(data); });
    expect(await toggleCommand(client, 'a', 'Report', true)).toEqual({ success: false, error: `Right-click command on ${on}: Command "Report" did not reach Discord (see the bot log)` });
    expect(shown()).toEqual([`Report/${done}/`]);
  });

  it('the one whose entry another module shares is handed over, the other one is deleted', async () => {
    load('a', both);
    load('b', [{ name: 'Report', type: MSG }]);
    const { client, shown } = discord(both);
    off('a:command:Report');
    expect(await toggleCommand(client, 'a', 'Report', false)).toEqual({ success: true, message: 'Right-click command on messages: Command "Report" of module a is switched off; its entry on Discord stays for the command of that name of module b' });
    expect(shown()).toEqual(['Report/3/']);
  });

  it('a refusal for one and a hand-over for the other are both told', async () => {
    load('a', both);
    load('b', [{ name: 'Report', type: MSG }]);
    const { client, commands, shown } = discord(both);
    commands.delete.mockRejectedValue(new Error('refused'));
    off('a:command:Report');
    expect(await toggleCommand(client, 'a', 'Report', false)).toEqual({ success: false, error: 'Right-click command on members: refused; Right-click command on messages: Command "Report" of module a is switched off; its entry on Discord stays for the command of that name of module b' });
    expect(shown()).toEqual(['Report/2/', 'Report/3/']);
  });

  it('two of one type share an entry, which stays that of the first', async () => {
    load('a', [{ ...pat('a'), description: 'first' }, { ...pat('a'), description: 'second' }]);
    const { client, shown } = discord();
    expect(await toggleCommand(client, 'a', 'pat', true)).toEqual({ success: true });
    expect(shown()).toEqual(['pat/1/first']);
  });
});

describe('a right-click command with a colon in its name', () => {
  beforeEach(() => { load('a', [{ name: 'Report: spam', type: USR }, { name: ' spam', type: USR }]); });

  it('switched off, is unregistered and stays off, and the command named like its end stays on', async () => {
    off('a:command:Report: spam');
    const { client, shown } = discord([{ name: 'Report: spam', type: USR }, { name: ' spam', type: USR }]);
    for (let i = 0; i < 2; i++) {
      await registerCommands(client, { runOrphanCleanup: false });
      expect(shown()).toEqual([' spam/2/']);
    }
    expect(await use('Report: spam', USR)).toBe('This command is switched off.');
    expect(await use(' spam', USR)).toBe('a  spam');
  });

  it('switched off and on by the page', async () => {
    const { client, shown } = discord([{ name: 'Report: spam', type: USR }]);
    off('a:command:Report: spam');
    expect(await toggleCommand(client, 'a', 'Report: spam', false)).toEqual({ success: true });
    expect(shown()).toEqual([]);
    off();
    expect(await toggleCommand(client, 'a', 'Report: spam', true)).toEqual({ success: true });
    expect(shown()).toEqual(['Report: spam/2/']);
  });

  it('an event or a panel with ":command:" in its name switches no command off', async () => {
    off('a:event:x:command: spam', 'a:panel:y:command: spam');
    const { client, shown } = discord();
    await registerCommands(client, { runOrphanCleanup: false });
    expect(shown()).toEqual([' spam/2/', 'Report: spam/2/']);
    expect(await use(' spam', USR)).toBe('a  spam');
  });
});
