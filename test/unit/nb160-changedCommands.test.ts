import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ApplicationCommand, ApplicationCommandType, Client, ClientApplication, PermissionsBitField } from 'discord.js';

// NB160: a command is sent to Discord only when what Discord holds differs from what the bot wants, and one edit ends
// the difference. discord.js is the installed one; only its REST calls are answered here, as Discord answers them.

const h = vi.hoisted(() => {
  process.env.GUILD_ID = '900000000000000001';
  return { local: [] as any[] };
});

vi.mock('../../src/bot/internalSetup/utils/getLocalCommands', () => ({ default: () => h.local }));
vi.mock('../../src/bot/internalSetup/utils/dataManager', async orig => ({
  ...(await orig<any>()),
  loadGlobalData: () => ({ guildId: process.env.GUILD_ID }),
  saveGlobalData: () => true,
}));

import registerCommands, { registerOneCommand, syncModTools } from '../../src/bot/internalSetup/events/clientReady/registerCommands';
import areCommandsDifferent from '../../src/bot/internalSetup/utils/areCommandsDifferent';
import { commandPayload } from '../../src/bot/internalSetup/utils/commandPayload';
import { holdsAsSent } from '../../src/bot/modules/plugin-runtime/runtime/commands';

const BOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'src', 'bot');
const FILES = ['internalSetup/commands', 'modules/examples/commands'].flatMap(dir =>
  fs.readdirSync(path.join(BOT, dir)).filter(f => f.endsWith('.ts')).map(f => `${dir}/${f}`));
const loadCommand = async (file: string): Promise<any> => {
  const m: any = await import(/* @vite-ignore */ path.join(BOT, file));
  return m.default ?? m;
};

const GLOBAL_ONLY = ['integration_types', 'contexts', 'dm_permission'];
const ADMIN = [PermissionsBitField.Flags.Administrator];
const callback = () => undefined;

/** Options as Discord gives them back: a false required or autocomplete is missing, channel types come in its own order. */
const heldOptions = (options: any[]): any[] => options.map(o => {
  const held = { ...o };
  if (!held.required) delete held.required;
  if (!held.autocomplete) delete held.autocomplete;
  if (held.channel_types) held.channel_types = [...held.channel_types].reverse();
  if (held.options) held.options = heldOptions(held.options);
  return held;
});

/** Discord's side of the command endpoints, by the answers measured on 2026-12-27, for an app that a person can install too. */
function fakeDiscord() {
  const held = new Map<string, any>();
  const edits: any[] = [];
  const reads: string[] = [];
  let made = 0;

  const take = (command: any, body: any, server: boolean): void => {
    const sent = JSON.parse(JSON.stringify(body));
    for (const key of ['name', 'description', 'nsfw', 'default_member_permissions', 'name_localizations', 'description_localizations']) {
      if (key in sent) command[key] = sent[key];
    }
    if (sent.options) command.options = heldOptions(sent.options);
    if (server) return;
    if (sent.integration_types) command.integration_types = sent.integration_types;
    if ('contexts' in sent) {
      command.contexts = sent.contexts;
      command.dm_permission = sent.contexts === null || sent.contexts.includes(1);
    }
    if ('dm_permission' in sent && command.contexts === null) command.dm_permission = sent.dm_permission;
  };
  const answer = (command: any, localized: boolean): any => {
    const { server: _s, ...raw } = structuredClone(command);
    if (raw.options.length === 0) delete raw.options;
    if (!localized) { delete raw.name_localizations; delete raw.description_localizations; }
    return raw;
  };
  const isServer = (route: string): boolean => route.includes('/guilds/');

  const client: any = new Client({ intents: [] });
  client.application = new (ClientApplication as any)(client, { id: '11' });
  client.rest.get = async (route: string, options: any = {}) => {
    const query = String(options.query ?? '');
    reads.push(query);
    return [...held.values()].filter(c => c.server === isServer(route)).map(c => answer(c, query.includes('with_localizations=true')));
  };
  client.rest.post = async (route: string, { body }: any) => {
    const server = isServer(route);
    const id = `10${++made}`;
    const command: any = {
      id, application_id: '11', type: body.type ?? 1, description: '', nsfw: false, default_member_permissions: null,
      name_localizations: null, description_localizations: null, options: [], server,
      ...(server ? {} : { contexts: null, dm_permission: true, integration_types: [0, 1] }),
    };
    take(command, body, server);
    held.set(id, command);
    return answer(command, true);
  };
  client.rest.patch = async (route: string, { body }: any) => {
    const command = held.get(route.split('/').pop() as string);
    edits.push(JSON.parse(JSON.stringify(body)));
    take(command, body, isServer(route));
    return answer(command, true);
  };
  client.rest.delete = async (route: string) => { held.delete(route.split('/').pop() as string); };
  return { client: client as Client, held, edits, reads, only: () => { expect(held.size).toBe(1); return structuredClone([...held.values()][0]); } };
}

/** Registers the commands and answers how many edits that made. */
async function register(discord: ReturnType<typeof fakeDiscord>, ...commands: any[]): Promise<number> {
  h.local = commands;
  const before = discord.edits.length;
  expect(await registerCommands(discord.client, { runOrphanCleanup: false })).not.toBeNull();
  return discord.edits.length - before;
}

let printed: string[] = [];
beforeEach(() => {
  printed = [];
  for (const level of ['log', 'warn', 'error', 'debug'] as const) {
    vi.spyOn(console, level).mockImplementation((...a: unknown[]) => { printed.push(a.map(String).join(' ')); });
  }
});
afterEach(() => { vi.restoreAllMocks(); });

const real = (raw: object, guildId?: string): ApplicationCommand =>
  new (ApplicationCommand as any)(fakeDiscord().client, { id: '1', application_id: '11', type: 1, name: 'x', description: 'X', ...raw }, null, guildId);

describe('what Discord returned on 2026-12-27', () => {
  it('a permission is compared by its bits', () => {
    const command = { name: 'x', description: 'X', contexts: [0], permissionsRequired: ADMIN, callback };
    const raw = { contexts: [0], dm_permission: false, integration_types: [0], nsfw: false };
    expect(areCommandsDifferent(real({ ...raw, default_member_permissions: '8' }), commandPayload(command))).toBe(false);
    expect(areCommandsDifferent(real({ ...raw, default_member_permissions: '16' }), commandPayload(command))).toBe(true);
    expect(areCommandsDifferent(real({ ...raw, default_member_permissions: null }), commandPayload(command))).toBe(true);
  });

  it('a permission that does not exist leaves the command to administrators alone, says so, and is no difference afterwards', () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const payload = commandPayload({ name: 'x', description: 'X', testOnly: true, permissionsRequired: ['ManagGuild'], callback });
    expect(payload.default_member_permissions).toBe('0');
    expect(error.mock.calls.map(call => call.join(' '))).toEqual([expect.stringMatching(/^\[registerCommands\] The permissions of the command "x" could not be read \(.*ManagGuild.*\), so only administrators can use it until its module names permissions that exist$/)]);
    expect(areCommandsDifferent(real({ description: '[TEST] X', default_member_permissions: '0', nsfw: false }, '900000000000000001'), payload)).toBe(false);
    expect(areCommandsDifferent(real({ description: '[TEST] X', default_member_permissions: null, nsfw: false }, '900000000000000001'), payload)).toBe(true);
    error.mockRestore();
  });

  it('a command of one server neither carries nor compares contexts, dm_permission and integration_types', () => {
    const payload = commandPayload({ name: 'x', description: 'X', testOnly: true, dm_permission: false, contexts: [0], integration_types: [1], callback });
    expect(Object.keys(payload).filter(key => GLOBAL_ONLY.includes(key))).toEqual([]);
    expect(areCommandsDifferent(real({ description: '[TEST] X', default_member_permissions: null, nsfw: false }, '900000000000000001'), payload)).toBe(false);
  });

  it('a global command with the install contexts of the application is set to servers once, and stays usable in DMs', async () => {
    const discord = fakeDiscord();
    const command = { name: 'x', description: 'X', callback };
    await register(discord, command);
    const [id, entry] = [...discord.held][0];
    discord.held.set(id, { ...entry, integration_types: [0, 1] });
    expect(await register(discord, command)).toBe(1);
    expect(discord.only()).toMatchObject({ integration_types: [0], contexts: null, dm_permission: true });
    expect(await register(discord, command)).toBe(0);
  });

  it('a plugin command with a permission is recognised as held', () => {
    const command: any = { name: 'x', description: 'X', testOnly: true, options: [], contexts: [0], permissionsRequired: ['ManageGuild'], callback };
    const raw = { description: '[TEST] X', nsfw: false };
    expect(holdsAsSent(real({ ...raw, default_member_permissions: '32' }) as any, command)).toBe(true);
    expect(holdsAsSent(real({ ...raw, default_member_permissions: null }) as any, command)).toBe(false);
    expect(holdsAsSent(real({ ...raw, default_member_permissions: '32', name_localizations: { fr: 'y' } }) as any, command)).toBe(false);
  });
});

describe('the commands of the framework and of the bundled modules', () => {
  it.each(FILES)('%s: created, or edited from another state, it does not differ afterwards', async file => {
    const { staffTool: _s, ...command } = await loadCommand(file);
    const discord = fakeDiscord();
    await register(discord, command);
    expect(discord.held.size).toBe(1);
    expect(await register(discord, command)).toBe(0);
    const [id, entry] = [...discord.held][0];
    discord.held.set(id, {
      ...entry, nsfw: true, default_member_permissions: '2', name_localizations: { fr: 'autre' },
      ...(entry.type === 1 ? { description: 'Other', options: [{ type: 3, name: 'other', description: 'Other' }], description_localizations: { fr: 'Autre' } } : {}),
      ...(entry.server ? {} : { contexts: [0, 1, 2], dm_permission: true, integration_types: [0, 1] }),
    });
    expect(await register(discord, command)).toBe(1);
    expect(discord.held.get(id)).toEqual(entry);
    expect(await register(discord, command)).toBe(0);
  });

  it('a second registration of all of them, Mod Tools entries included, makes no edit and says none', async () => {
    const discord = fakeDiscord();
    const commands = await Promise.all(FILES.map(loadCommand));
    await register(discord, ...commands);
    expect([...discord.held.values()].filter(c => c.name === 'Mod Tools').map(c => c.type).sort()).toEqual([2, 3]);
    printed = [];
    expect(await register(discord, ...commands)).toBe(0);
    expect(printed.filter(l => /^(Edited|Registered) /.test(l))).toEqual([]);
  });
});

describe('a change of one field', () => {
  const base = { name: 'x', description: 'X', callback };
  const inServer = { ...base, testOnly: true };
  const menu = { name: 'x', type: ApplicationCommandType.User, callback };
  const text = { type: 3, name: 'text', description: 'A text' };
  const other = { type: 3, name: 'other', description: 'Another' };
  const withOptions = (...options: any[]) => ({ ...base, options });
  const choices = [{ name: 'a', value: 'a' }, { name: 'b', value: 'b' }];
  const pick = { ...text, choices };
  const sub = (...options: any[]) => withOptions({ type: 2, name: 'group', description: 'G', options: [{ type: 1, name: 'sub', description: 'S', options }] });

  const cases: Array<[string, any, any]> = [
    ...([['global', base], ['server', inServer]] as const).flatMap(([place, command]): Array<[string, any, any]> => [
      [`${place}: description`, command, { ...command, description: 'Y' }],
      [`${place}: permissionsRequired`, command, { ...command, permissionsRequired: ADMIN }],
      [`${place}: nsfw`, command, { ...command, nsfw: true }],
      [`${place}: name_localizations`, command, { ...command, name_localizations: { fr: 'y' } }],
      [`${place}: description_localizations`, command, { ...command, description_localizations: { fr: 'Y' } }],
      [`${place}: options`, command, { ...command, options: [text] }],
    ]),
    ['right-click: permissionsRequired', menu, { ...menu, permissionsRequired: ADMIN }],
    ['right-click: name_localizations', menu, { ...menu, name_localizations: { fr: 'y' } }],
    ['integration_types', base, { ...base, integration_types: [0, 1] }],
    ['contexts', base, { ...base, contexts: [0] }],
    ['contexts, every one named', base, { ...base, contexts: [0, 1, 2] }],
    ['dm_permission', base, { ...base, dm_permission: false }],
    ['contexts in place of dm_permission', { ...base, dm_permission: false }, { ...base, contexts: [0] }],
    ['a text of a localization', { ...base, name_localizations: { fr: 'y' } }, { ...base, name_localizations: { fr: 'z' } }],
    ['option description', withOptions(text), withOptions({ ...text, description: 'Other' })],
    ['option type', withOptions(text), withOptions({ ...text, type: 4 })],
    ['option required', withOptions(text), withOptions({ ...text, required: true })],
    ['option autocomplete', withOptions(text), withOptions({ ...text, autocomplete: true })],
    ['option min_value', withOptions({ ...text, type: 4 }), withOptions({ ...text, type: 4, min_value: 0 })],
    ['option max_value', withOptions({ ...text, type: 4 }), withOptions({ ...text, type: 4, max_value: 9 })],
    ['option min_length', withOptions(text), withOptions({ ...text, min_length: 2 })],
    ['option max_length', withOptions(text), withOptions({ ...text, max_length: 9 })],
    ['option channel_types', withOptions({ ...text, type: 7 }), withOptions({ ...text, type: 7, channel_types: [0, 5] })],
    ['option file_types', withOptions({ ...text, type: 11 }), withOptions({ ...text, type: 11, file_types: ['image'] })],
    ['option name_localizations', withOptions(text), withOptions({ ...text, name_localizations: { fr: 'texte' } })],
    ['option description_localizations', withOptions(text), withOptions({ ...text, description_localizations: { fr: 'Un texte' } })],
    ['option choices', withOptions(text), withOptions(pick)],
    ['order of the options', withOptions(text, other), withOptions(other, text)],
    ['order of the choices', withOptions(pick), withOptions({ ...text, choices: [...choices].reverse() })],
    ['value of a choice', withOptions(pick), withOptions({ ...text, choices: [choices[0], { name: 'b', value: 'c' }] })],
    ['name_localizations of a choice', withOptions(pick), withOptions({ ...text, choices: [choices[0], { ...choices[1], name_localizations: { fr: 'bé' } }] })],
    ['an option of a subcommand', sub(text), sub({ ...text, max_length: 9 })],
  ];

  it.each(cases)('%s: sent once, and taking it back brings Discord back with one edit', async (_what, before, after) => {
    const discord = fakeDiscord();
    await register(discord, before);
    const first = discord.only();
    expect(await register(discord, before)).toBe(0);
    printed = [];
    expect(await register(discord, after)).toBe(1);
    expect(printed.filter(l => l.startsWith('Edited '))).toEqual([`Edited ${before.testOnly ? 'local' : 'global'} command: x (Type: ${before.type ? 'User' : 'ChatInput'})`]);
    expect(discord.only()).not.toEqual(first);
    expect(await register(discord, after)).toBe(0);
    expect(await register(discord, before)).toBe(1);
    expect(discord.only()).toEqual(first);
    expect(await register(discord, before)).toBe(0);
  });
});

describe('two ways to write the same command', () => {
  const base = { name: 'x', description: 'X', callback };
  const snake = {
    type: 3, name: 'text', description: 'A text', min_length: 1, max_length: 5, min_value: 1, max_value: 5, channel_types: [0, 5], file_types: ['image'],
    name_localizations: { fr: 'texte' }, description_localizations: { fr: 'Un texte' }, choices: [{ name: 'a', value: 'a', name_localizations: { fr: 'à' } }],
  };
  const camel = {
    type: 3, name: 'text', description: 'A text', minLength: 1, maxLength: 5, minValue: 1, maxValue: 5, channelTypes: [5, 0], fileTypes: ['image'],
    nameLocalizations: { fr: 'texte' }, descriptionLocalizations: { fr: 'Un texte' }, choices: [{ name: 'a', value: 'a', nameLocalizations: { fr: 'à' } }],
  };
  const bare = { type: 3, name: 'text', description: 'A text' };
  const same: Array<[string, any, any]> = [
    ['snake_case and camelCase options', { ...base, options: [snake] }, { ...base, options: [camel] }],
    ['an option with its defaults written out', { ...base, options: [bare] }, { ...base, options: [{ ...bare, required: false, autocomplete: false, choices: [], channel_types: [] }] }],
    ['snake_case and camelCase fields', { ...base, name_localizations: { fr: 'y' }, description_localizations: { fr: 'Y' }, dm_permission: false, integration_types: [0, 1] },
      { ...base, nameLocalizations: { fr: 'y' }, descriptionLocalizations: { fr: 'Y' }, dmPermission: false, integrationTypes: [1, 0] }],
    ['permissionsRequired and defaultMemberPermissions', { ...base, permissionsRequired: ADMIN }, { ...base, defaultMemberPermissions: '8' }],
    ['contexts in another order', { ...base, contexts: [0, 1] }, { ...base, contexts: [1, 0] }],
    ['contexts with a dm_permission beside them', { ...base, contexts: [0, 1] }, { ...base, contexts: [0, 1], dm_permission: false }],
    ['a locale without a text', { ...base, name_localizations: { fr: 'y' } }, { ...base, name_localizations: { fr: 'y', de: null } }],
  ];
  it.each(same)('%s: no edit', async (_what, one, two) => {
    const discord = fakeDiscord();
    await register(discord, one);
    expect(await register(discord, two)).toBe(0);
    const reversed = fakeDiscord();
    await register(reversed, two);
    expect(await register(reversed, one)).toBe(0);
  });
});

describe('the other two ways to a registration', () => {
  it('a command switched on is compared with its localizations', async () => {
    const discord = fakeDiscord();
    for (const testOnly of [true, false]) {
      const command = { name: 'x', description: 'X', testOnly, name_localizations: { fr: 'y' }, callback };
      expect(await registerOneCommand(discord.client, command)).toEqual({ success: true });
      discord.client.application!.commands.cache.clear(); // as after a restart
      expect(await registerOneCommand(discord.client, command)).toEqual({ success: true });
    }
    expect(discord.held.size).toBe(2);
    expect(discord.edits).toEqual([]);
  });

  it('a Mod Tools entry with a localization that is not the bot\'s is brought back once', async () => {
    const tool = { name: 'Tool', type: ApplicationCommandType.Message, staffTool: true, testOnly: false, callback };
    for (const testOnly of [true, false]) {
      const discord = fakeDiscord();
      h.local = [{ ...tool, testOnly }];
      const sync = () => syncModTools(discord.client, ApplicationCommandType.Message, tool, true);
      expect(await sync()).toEqual({ ok: true });
      expect(await sync()).toEqual({ ok: true });
      expect(discord.edits).toEqual([]);
      const [id, entry] = [...discord.held][0];
      discord.held.set(id, { ...entry, name_localizations: { fr: 'Outils' } });
      expect(await sync()).toEqual({ ok: true });
      expect(discord.edits.length).toBe(1);
      expect(discord.only()).toEqual(entry);
    }
  });
});
