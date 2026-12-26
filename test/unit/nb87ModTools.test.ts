import path from 'path';
import { fileURLToPath } from 'url';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  ApplicationCommandType,
  ApplicationIntegrationType,
  Collection,
  InteractionContextType,
  MessageContextMenuCommandInteraction,
  ModalBuilder,
  PermissionsBitField,
  type Client,
} from 'discord.js';

const h = vi.hoisted(() => {
  process.env.GUILD_ID = 'g-test';
  return { local: [] as any[] };
});

vi.mock('../../src/bot/internalSetup/utils/getLocalCommands', () => ({ default: () => h.local }));
vi.mock('../../src/bot/internalSetup/utils/dataManager', async orig => ({
  ...(await orig<any>()),
  loadGlobalData: () => ({ guildId: 'g-test' }),
  saveGlobalData: () => true,
}));

import registerCommands from '../../src/bot/internalSetup/events/clientReady/registerCommands';
import handleCommands from '../../src/bot/internalSetup/events/interactionCreate/handleCommands';
import buttonEvent from '../../src/bot/internalSetup/events/interactionCreate/buttonHandler';
import dropdownEvent from '../../src/bot/internalSetup/events/interactionCreate/dropdownHandler';
import { getPanelManager } from '../../src/bot/internalSetup/utils/panelManager';
import { registerPanelButtonHandler } from '../../src/bot/internalSetup/utils/panel/panelButtonHandler';
import { registerPanelDropdownHandler } from '../../src/bot/internalSetup/utils/panel/panelDropdownHandler';
import modToolsPanel from '../../src/bot/internalSetup/panels/modTools';
import { forgetTargets, MOD_TOOLS_TEXTS } from '../../src/bot/internalSetup/utils/modTools';
import { clearLoadFailures, recordLoadFailure } from '../../src/bot/internalSetup/utils/loadFailures';
import { toggleCommand } from '../../src/bot/internalSetup/utils/ipcToggleHandler';
import { unloadModuleFromMemory } from '../../src/bot/internalSetup/utils/moduleReloader';
import { getModuleRegistry } from '../../src/bot/internalSetup/utils/moduleRegistry';
import { dataPath } from '../../src/utils/dataRoot';
import fs from 'fs';

// Loaded by a path the test tsconfig does not follow: the command files use export =, which it does not take.
const EXAMPLES = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'src', 'bot', 'modules', 'examples', 'commands');
const loadExample = async (name: string): Promise<any> => {
  const m: any = await import(/* @vite-ignore */ path.join(EXAMPLES, name));
  return m.default ?? m;
};

const MSG = ApplicationCommandType.Message;
const USR = ApplicationCommandType.User;
const TEST_GUILD = 'g-test';
const OTHER_GUILD = 'g-other';
const MEMBER = '222222222222222222';
const TARGET_MSG = '333333333333333333';
const TARGET_USER = '444444444444444444';
const STAFF = new PermissionsBitField([PermissionsBitField.Flags.ManageMessages]);
const STAFF_ROLES = new PermissionsBitField([PermissionsBitField.Flags.ManageMessages, PermissionsBitField.Flags.ManageRoles]);

let ran: Array<{ name: string; interaction: any }> = [];
let warns: string[] = [], faults: string[] = [];

function tool(name: string, type: number, extra: Record<string, unknown> = {}): any {
  return {
    name, type, staffTool: true, testOnly: false,
    callback: async (_c: Client, interaction: any) => {
      ran.push({ name, interaction });
      await interaction.reply({ content: `ran ${name}` });
    },
    ...extra,
  };
}

function fakeApp(existing: { global?: any[]; guild?: any[] } = {}) {
  let seq = 0;
  const lists = { global: [...(existing.global ?? [])], guild: [...(existing.guild ?? [])] };
  const log: string[] = [];
  const created: Array<{ scope: string; data: any }> = [];
  const listOf = (guildId?: string) => (guildId ? lists.guild : lists.global);
  const commands = {
    fetch: vi.fn(async (opts?: any) => new Collection(listOf(opts?.guildId).map(c => [c.id, c] as [string, any]))),
    create: vi.fn(async (data: any, guildId?: string) => {
      const entry = { ...data, id: `new-${++seq}` };
      listOf(guildId).push(entry);
      created.push({ scope: guildId ? 'guild' : 'global', data });
      log.push(`create ${guildId ? 'guild' : 'global'} ${data.name}/${data.type}`);
      return entry;
    }),
    edit: vi.fn(async (id: string, data: any, guildId?: string) => {
      log.push(`edit ${guildId ? 'guild' : 'global'} ${id}`);
      return { ...data, id };
    }),
    delete: vi.fn(async (id: string, guildId?: string) => {
      const list = listOf(guildId);
      const at = list.findIndex(c => c.id === id);
      log.push(`delete ${guildId ? 'guild' : 'global'} ${list[at]?.name}/${list[at]?.type}`);
      if (at >= 0) list.splice(at, 1);
    }),
  };
  const client: any = { application: { commands }, guilds: { cache: new Map() } };
  return { client, created, log, lists };
}

describe('registration of the Mod Tools entries', () => {
  beforeEach(() => {
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    vi.spyOn(console, 'debug').mockImplementation(() => undefined);
    [warns, faults] = [[], []];
    for (const [level, lines] of [['warn', warns], ['error', faults]] as const) vi.spyOn(console, level).mockImplementation((...a: unknown[]) => { lines.push(a.map(String).join(' ')); });
  });
  afterEach(() => vi.restoreAllMocks());

  it('mixed: one global entry per type with Manage Messages, no staff tool as its own entry', async () => {
    h.local = [
      tool('Ping Message', MSG),
      tool('Send Reply', MSG, { testOnly: true }),
      tool('Ping User', USR),
      { name: 'Bonk User', type: USR, callback: () => undefined },
    ];
    const { client, created } = fakeApp();
    await registerCommands(client, { runOrphanCleanup: false });
    const names = created.map(c => `${c.scope} ${c.data.name}/${c.data.type}`).sort();
    expect(names).toEqual(['global Bonk User/2', 'global Mod Tools/2', 'global Mod Tools/3']);
    for (const c of created.filter(c => c.data.name === 'Mod Tools')) {
      expect(c.data.default_member_permissions).toBe(String(PermissionsBitField.Flags.ManageMessages));
      expect(c.data.staffTool).toBeUndefined();
      expect(c.data._modToolsEntry).toBeUndefined();
    }
  });

  it('every staff tool testOnly: the entry is in the test server only', async () => {
    h.local = [tool('Send Reply', MSG, { testOnly: true }), tool('Edit Role Assignment', MSG, { testOnly: true })];
    const { client, created } = fakeApp();
    await registerCommands(client, { runOrphanCleanup: false });
    expect(created.map(c => `${c.scope} ${c.data.name}/${c.data.type}`)).toEqual(['guild Mod Tools/3']);
  });

  it('a staff tool own entry and a Mod Tools entry in the wrong list go with Auto Cleanup off, and the sweep keeps the entry', async () => {
    h.local = [tool('Ping Message', MSG)];
    const { client, log, lists } = fakeApp({
      global: [{ id: 'old-ping', name: 'Ping Message', type: MSG }],
      guild: [{ id: 'old-group', name: 'Mod Tools', type: MSG }, { id: 'old-user-group', name: 'Mod Tools', type: USR }],
    });
    await registerCommands(client);
    expect(log).toContain('delete global Ping Message/3');
    expect(log).toContain('delete guild Mod Tools/3');
    expect(log).toContain('delete guild Mod Tools/2');
    expect(lists.global.map(c => `${c.name}/${c.type}`)).toEqual(['Mod Tools/3']);
    expect(lists.guild).toEqual([]);
  });

  it('no entry is deleted while a module failed to load or in a hot reload', async () => {
    h.local = [tool('Ping Message', MSG)];
    const existing = () => ({
      global: [{ id: 'old-ping', name: 'Ping Message', type: MSG }],
      guild: [{ id: 'old-group', name: 'Mod Tools', type: MSG }],
    });
    recordLoadFailure('moderation');
    try {
      const failed = fakeApp(existing());
      await registerCommands(failed.client);
      expect(failed.log.filter(l => l.startsWith('delete'))).toEqual([]);
    } finally {
      clearLoadFailures();
    }
    const hot = fakeApp(existing());
    await registerCommands(hot.client, { runOrphanCleanup: false });
    expect(hot.log.filter(l => l.startsWith('delete'))).toEqual([]);
  });

  it('a changed layout in the same list edits the entry in place', async () => {
    h.local = [tool('Ping Message', MSG)];
    const { client, log, lists } = fakeApp({ global: [{ id: 'group-1', name: 'Mod Tools', type: MSG, defaultMemberPermissions: null }] });
    await registerCommands(client);
    expect(log).toEqual(['edit global group-1']);
    expect(lists.global.map(c => c.id)).toEqual(['group-1']);
  });

  it('a staff tool switched off then on creates no entry of its own', async () => {
    h.local = [tool('Ping Message', MSG), tool('Send Reply', MSG)];
    const { client, log, lists } = fakeApp({ global: [{ id: 'group-1', name: 'Mod Tools', type: MSG, defaultMemberPermissions: String(PermissionsBitField.Flags.ManageMessages), contexts: [InteractionContextType.Guild], integrationTypes: [ApplicationIntegrationType.GuildInstall] }] });
    expect((await toggleCommand(client, '_internal', 'Ping Message', false)).success).toBe(true);
    expect((await toggleCommand(client, '_internal', 'Ping Message', true)).success).toBe(true);
    expect(log.filter(l => l.includes('Ping Message'))).toEqual([]);
    expect(log.filter(l => l.startsWith('create') || l.startsWith('delete'))).toEqual([]);
    expect(lists.global.map(c => `${c.name}/${c.type}`)).toEqual(['Mod Tools/3']);
  });

  it('switching the only staff tool of a type off removes its Mod Tools entry under the gates, and on brings it back', async () => {
    h.local = [tool('Ping Message', MSG), tool('Ping User', USR)];
    const { client, log, lists } = fakeApp({ global: [{ id: 'group-1', name: 'Mod Tools', type: MSG }, { id: 'group-2', name: 'Mod Tools', type: USR }] });
    recordLoadFailure('moderation');
    try {
      expect((await toggleCommand(client, '_internal', 'Ping Message', false)).success).toBe(true);
      expect(log.filter(l => l.startsWith('delete'))).toEqual([]);
    } finally {
      clearLoadFailures();
    }
    await toggleCommand(client, '_internal', 'Ping Message', false);
    expect(log.filter(l => l.startsWith('delete'))).toEqual(['delete global Mod Tools/3']);
    await toggleCommand(client, '_internal', 'Ping Message', true);
    expect(log.filter(l => l.startsWith('create'))).toEqual(['create global Mod Tools/3']);
    expect(lists.global.map(c => `${c.name}/${c.type}`).sort()).toEqual(['Mod Tools/2', 'Mod Tools/3']);
  });

  it('NB154: the entry goes with the last tool that is on, two of one name counted apart', async () => {
    const file = dataPath('global', 'appstore', 'component-config.json');
    h.local = [tool('Ping', MSG, { _moduleName: 'a' }), tool('Ping', MSG, { _moduleName: 'b' })];
    const { client, lists } = fakeApp();
    fs.mkdirSync(path.dirname(file), { recursive: true });
    try {
      fs.writeFileSync(file, JSON.stringify({ 'a:command:Ping': false }));
      await registerCommands(client, { runOrphanCleanup: false });
      expect(lists.global.map(c => c.name)).toEqual(['Mod Tools']);
      expect((await toggleCommand(client, 'a', 'Ping', false)).success).toBe(true);
      expect(lists.global.map(c => c.name)).toEqual(['Mod Tools']);
      expect((await toggleCommand(client, 'b', 'Ping', false)).success).toBe(true);
      expect(lists.global).toEqual([]);
    } finally {
      fs.rmSync(file, { force: true });
    }
  });

  it('a module command named Mod Tools switched off and on is not created', async () => {
    h.local = [{ name: 'Mod Tools', type: MSG, callback: () => undefined }];
    const { client, log } = fakeApp();
    expect((await toggleCommand(client, '_internal', 'Mod Tools', false)).success).toBe(true);
    expect((await toggleCommand(client, '_internal', 'Mod Tools', true)).success).toBe(false);
    expect(log.filter(l => l.startsWith('create'))).toEqual([]);
  });

  it('a command with permissionsRequired switched off and on gets the default_member_permissions registration gives it', async () => {
    const cmd = { name: 'Bonk User', type: USR, permissionsRequired: [PermissionsBitField.Flags.ManageRoles], callback: () => undefined };
    h.local = [cmd];
    const full = fakeApp();
    await registerCommands(full.client, { runOrphanCleanup: false });
    const fromRegistration = full.created.find(c => c.data.name === 'Bonk User')!.data;
    const { client, created } = fakeApp();
    expect((await toggleCommand(client, '_internal', 'Bonk User', false)).success).toBe(true);
    expect((await toggleCommand(client, '_internal', 'Bonk User', true)).success).toBe(true);
    expect(created.map(c => c.data)).toEqual([fromRegistration]);
    expect(fromRegistration.default_member_permissions).toBe(String(PermissionsBitField.Flags.ManageRoles));
  });

  it('a refused create of the Mod Tools entry makes the toggle answer failure', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    h.local = [tool('Ping Message', MSG)];
    const { client } = fakeApp();
    client.application.commands.create = vi.fn(async () => { throw Object.assign(new Error('Missing Access'), { code: 50001 }); });
    const answer = await toggleCommand(client, '_internal', 'Ping Message', true);
    expect(answer.success).toBe(false);
    expect(answer.error).toBe('The Mod Tools entry on Discord was not updated for "Ping Message" (see the bot log)');
  });

  it('a kept global Mod Tools entry stops a test-server one of its type', async () => {
    h.local = [tool('Send Reply', MSG, { testOnly: true })];
    const { client, log, lists } = fakeApp({ global: [{ id: 'group-1', name: 'Mod Tools', type: MSG }] });
    recordLoadFailure('moderation');
    try {
      await registerCommands(client);
    } finally {
      clearLoadFailures();
    }
    expect(log.filter(l => l.startsWith('create') || l.startsWith('delete'))).toEqual([]);
    expect(lists.global.map(c => c.id)).toEqual(['group-1']);
    expect(lists.guild).toEqual([]);
  });

  it('the kept line names the real reason', async () => {
    h.local = [tool('Ping Message', MSG)];
    const logs: string[] = [];
    vi.mocked(console.log).mockImplementation((...a: unknown[]) => { logs.push(a.map(String).join(' ')); });
    const existing = () => ({ global: [{ id: 'old-ping', name: 'Ping Message', type: MSG }] });
    await registerCommands(fakeApp(existing()).client, { runOrphanCleanup: false });
    await registerCommands(fakeApp(existing()).client, { runOrphanCleanup: false, context: 'plugin' });
    const kept = logs.filter(l => l.startsWith('[ModTools] Kept'));
    expect(kept).toHaveLength(2);
    expect(kept[0]).toContain('a module was hot reloaded');
    expect(kept[1]).toContain('a Plugin Studio publish');
  });

  it('the entries are for servers only', async () => {
    h.local = [tool('Ping Message', MSG), tool('Ping User', USR)];
    const { client, created } = fakeApp();
    await registerCommands(client, { runOrphanCleanup: false });
    for (const c of created) {
      expect(c.data.contexts).toEqual([InteractionContextType.Guild]);
      expect(c.data.integration_types).toEqual([ApplicationIntegrationType.GuildInstall]);
    }
  });

  it('a module command named Mod Tools is skipped with an error line', async () => {
    h.local = [{ name: 'Mod Tools', type: MSG, callback: () => undefined }];
    const { client, created } = fakeApp();
    await registerCommands(client, { runOrphanCleanup: false });
    expect(created).toEqual([]);
    expect(faults.some(w => w.startsWith('[ModTools]') && w.includes('Mod Tools'))).toBe(true);
  });

  it('the examples Ping commands are in the staff group', async () => {
    const pingMessage = await loadExample('pingMessage.ts');
    const pingUser = await loadExample('pingUser.ts');
    expect(pingMessage.staffTool).toBe(true);
    expect(pingUser.staffTool).toBe(true);
    h.local = [pingMessage, pingUser];
    const { client, created } = fakeApp();
    await registerCommands(client, { runOrphanCleanup: false });
    expect(created.map(c => `${c.scope} ${c.data.name}/${c.data.type}`).sort()).toEqual(['global Mod Tools/2', 'global Mod Tools/3']);
  });
});

const client = {
  buttonHandlers: new Map(),
  dropdownHandlers: new Map(),
  modalHandlers: new Map(),
  guilds: { cache: new Map() },
  users: { cache: new Map(), fetch: async (id: string) => ({ id, tag: 'fetched' }) },
  ws: { ping: 1 },
} as unknown as Client & Record<string, any>;

let panelMessage: any;
let fetchMessage: (id: string) => Promise<any>;

function walk(response: any) {
  const ids: string[] = [];
  const options: string[] = [];
  const texts: string[] = [];
  let selects = 0;
  const visit = (c: any) => {
    if (!c || typeof c !== 'object') return;
    if (c.type === 2 && c.custom_id) ids.push(c.custom_id);
    if (c.type === 3) { selects++; ids.push(c.custom_id); for (const o of c.options || []) options.push(o.value); }
    if (c.type === 10) texts.push(c.content);
    for (const x of c.components || []) visit(x);
  };
  for (const c of response?.components || []) visit(typeof c.toJSON === 'function' ? c.toJSON() : c);
  return { ids, options, texts, selects };
}

const targetMessage = { id: TARGET_MSG, content: 'hello', author: { id: 'author' } };

function entry(type: number, opts: { perms?: PermissionsBitField; guildId?: string | null } = {}) {
  const answers: any[] = [];
  const i: any = {
    answers,
    commandName: 'Mod Tools',
    commandType: type,
    targetId: type === MSG ? TARGET_MSG : TARGET_USER,
    targetMessage: type === MSG ? targetMessage : undefined,
    targetUser: type === USR ? { id: TARGET_USER, tag: 'target' } : undefined,
    targetMember: type === USR ? { id: TARGET_USER } : undefined,
    user: { id: MEMBER },
    guildId: 'guildId' in opts ? opts.guildId : TEST_GUILD,
    memberPermissions: opts.perms ?? STAFF,
    deferred: false,
    replied: false,
    isChatInputCommand: () => false,
    isContextMenuCommand: () => true,
    deferReply: async (r: any) => { i.deferred = true; answers.push({ kind: 'deferReply', r }); },
    editReply: async (r: any) => { answers.push({ kind: 'editReply', r }); panelMessage.components = (r.components || []).map((c: any) => (typeof c.toJSON === 'function' ? c.toJSON() : c)); },
    reply: async (r: any) => { i.replied = true; answers.push({ kind: 'reply', r }); },
  };
  return i;
}

async function open(type: number, opts: { perms?: PermissionsBitField; guildId?: string | null } = {}) {
  const i = entry(type, opts);
  await handleCommands(client, i);
  const shown = i.answers.find((a: any) => a.kind === 'editReply')?.r;
  return { i, shown, ...walk(shown) };
}

function press(customId: string, opts: { perms?: PermissionsBitField; guildId?: string; values?: string[] } = {}) {
  const calls: string[] = [];
  const i: any = {
    calls,
    customId,
    user: { id: MEMBER, tag: 'm' },
    guildId: opts.guildId ?? TEST_GUILD,
    guild: { members: { fetch: async (id: string) => ({ id }) } },
    member: null,
    memberPermissions: opts.perms ?? STAFF,
    client,
    message: panelMessage,
    channel: { messages: { fetch: (id: string) => fetchMessage(id) } },
    createdTimestamp: Date.now(),
    deferred: false,
    replied: false,
    inGuild: () => true,
    isButton: () => !opts.values,
    isAnySelectMenu: () => !!opts.values,
    isModalSubmit: () => false,
    values: opts.values,
    componentType: opts.values ? 3 : 2,
    update: async (r: any) => { calls.push('update'); i.replied = true; i.shown = r; },
    deferUpdate: async () => { calls.push('deferUpdate'); i.deferred = true; },
    editReply: async (r: any) => { calls.push('editReply'); i.shown = r; },
    reply: async (r: any) => { calls.push('reply'); i.replied = true; i.replied_with = r; },
    deferReply: async () => { calls.push('deferReply'); i.deferred = true; },
    followUp: async (r: any) => { calls.push('followUp'); i.followed = r; },
    showModal: async () => { calls.push('showModal'); i.replied = true; },
  };
  return i;
}

async function pressButton(customId: string, opts: { perms?: PermissionsBitField; guildId?: string } = {}) {
  const i = press(customId, opts);
  await buttonEvent(client, i);
  return i;
}

async function pick(customId: string, value: string, opts: { perms?: PermissionsBitField } = {}) {
  const i = press(customId, { ...opts, values: [value] });
  await dropdownEvent(client, i);
  return i;
}

const run = (name: string) => `panel_mod_tools_btn_run_m_${TARGET_MSG}_${name}`;

beforeAll(() => {
  const manager = getPanelManager(client);
  manager.registerPanel(modToolsPanel);
  registerPanelButtonHandler(client, manager.handleButtonInteraction.bind(manager), (client as any).panels);
  registerPanelDropdownHandler(client, manager.handleDropdownInteraction.bind(manager), (client as any).panels);
});

beforeEach(() => {
  ran = [];
  warns = [];
  panelMessage = { id: `pm-${Math.random()}`, components: [] };
  fetchMessage = async (id: string) => ({ id, content: 'fetched', author: { id: 'author' } });
  forgetTargets();
  vi.spyOn(console, 'log').mockImplementation(() => undefined);
  vi.spyOn(console, 'warn').mockImplementation((...a: unknown[]) => { warns.push(a.map(String).join(' ')); });
});
afterEach(() => vi.restoreAllMocks());

describe('the chooser', () => {
  it('up to 5 tools: one row of buttons, private to the member', async () => {
    h.local = ['A', 'B', 'C'].map(n => tool(`Tool ${n}`, MSG));
    const { i, ids, selects, texts } = await open(MSG);
    expect(i.answers[0].kind).toBe('deferReply');
    expect(i.answers[0].r.flags & 64).toBe(64);
    expect(ids).toEqual([run('Tool A'), run('Tool B'), run('Tool C')]);
    expect(selects).toBe(0);
    expect(texts).toContain(MOD_TOOLS_TEXTS.pick(true));
  });

  it('6 to 25 tools: one dropdown', async () => {
    h.local = Array.from({ length: 6 }, (_, n) => tool(`Tool ${n}`, MSG));
    const { ids, selects, options } = await open(MSG);
    expect(selects).toBe(1);
    expect(ids).toEqual([`panel_mod_tools_dropdown_run_m_${TARGET_MSG}`]);
    expect(options).toHaveLength(6);
  });

  it('more than 25 tools: a paged list with its dropdown and the pagination controls', async () => {
    h.local = Array.from({ length: 26 }, (_, n) => tool(`Tool ${String(n).padStart(2, '0')}`, MSG));
    const first = await open(MSG);
    expect(first.selects).toBe(1);
    expect(first.options).toEqual(Array.from({ length: 10 }, (_, n) => `Tool ${String(n).padStart(2, '0')}`));
    const next = first.ids.find(id => id.includes('_next_'))!;
    expect(next).toBe(`panel_mod_tools_btn_pg_m_${TARGET_MSG}_next_0`);
    const paged = await pressButton(next);
    const second = walk(paged.shown);
    expect(second.options[0]).toBe('Tool 10');
    expect(second.options).toHaveLength(10);
  });

  it('the fits function: true listed, false left out, a throw left out with one tagged line', async () => {
    h.local = [
      tool('Fits', MSG, { fitsTarget: async (_c: Client, x: any) => x.targetMessage.id === TARGET_MSG }),
      tool('Does not', MSG, { fitsTarget: () => false }),
      tool('Throws', MSG, { fitsTarget: async () => { throw new Error('store down'); } }),
    ];
    const { ids } = await open(MSG);
    expect(ids).toEqual([run('Fits')]);
    expect(warns.filter(w => w.startsWith('[ModTools]') && w.includes('"Throws"'))).toHaveLength(1);
  });

  it('NB154: two modules with a tool of one name: with one switched off, the list and a press give the other', async () => {
    const file = dataPath('global', 'appstore', 'component-config.json');
    const of = (module: string) => tool('Report: spam', MSG, { _moduleName: module, callback: async () => { ran.push({ name: module, interaction: null }); } });
    h.local = [of('a'), of('b')];
    fs.mkdirSync(path.dirname(file), { recursive: true });
    try {
      for (const [off, runs] of [['a', 'b'], ['b', 'a']]) {
        ran = [];
        fs.writeFileSync(file, JSON.stringify({ [`${off}:command:Report: spam`]: false }));
        expect((await open(MSG)).ids).toEqual([run('Report: spam')]);
        await pressButton(run('Report: spam'));
        expect(ran.map(r => r.name)).toEqual([runs]);
      }
    } finally {
      fs.rmSync(file, { force: true });
    }
  });

  it('a tool is listed only for a member with its own permissions, and checked again at the press', async () => {
    h.local = [tool('Ping', MSG), tool('Edit Roles', MSG, { permissionsRequired: [PermissionsBitField.Flags.ManageRoles] })];
    expect((await open(MSG)).ids).toEqual([run('Ping')]);
    expect((await open(MSG, { perms: STAFF_ROLES })).ids).toEqual([run('Edit Roles'), run('Ping')]);
    const refused = await pressButton(run('Edit Roles'));
    expect(ran).toEqual([]);
    expect(refused.replied_with.content).toBe(MOD_TOOLS_TEXTS.noRights);
  });

  it('a testOnly tool is listed in the test server only', async () => {
    h.local = [tool('Global', MSG), tool('Test', MSG, { testOnly: true })];
    expect((await open(MSG)).ids).toEqual([run('Global'), run('Test')]);
    expect((await open(MSG, { guildId: OTHER_GUILD })).ids).toEqual([run('Global')]);
  });

  it('a press in a DM gets the servers-only text', async () => {
    h.local = [tool('Ping', MSG)];
    const { ids, texts } = await open(MSG, { guildId: null });
    expect(ids).toEqual([]);
    expect(texts).toContain('Mod Tools works in servers only.');
  });

  it('the no-tool texts', async () => {
    h.local = [tool('Never', MSG, { fitsTarget: () => false }), tool('Never U', USR, { fitsTarget: () => false })];
    const m = await open(MSG);
    expect(m.texts).toContain('No tool fits this message.');
    expect(m.ids).toEqual([]);
    const u = await open(USR);
    expect(u.texts).toContain('No tool fits this member.');
  });
});

describe('a picked tool', () => {
  it('runs unchanged with the right-clicked target, and its answer lands on the press', async () => {
    h.local = [tool('Ping', MSG)];
    await open(MSG);
    const p = await pressButton(run('Ping'));
    expect(ran).toHaveLength(1);
    const seen = ran[0].interaction;
    expect(seen.commandName).toBe('Ping');
    expect(seen.targetMessage).toBe(targetMessage);
    expect(seen.isMessageContextMenuCommand()).toBe(true);
    expect(seen.isButton()).toBe(false);
    expect(seen instanceof MessageContextMenuCommandInteraction).toBe(true);
    expect(p.calls).toEqual(['reply']);
    expect(p.replied_with.content).toBe('ran Ping');
  });

  it('a tool picked from the dropdown runs the same way', async () => {
    h.local = Array.from({ length: 6 }, (_, n) => tool(`Tool ${n}`, MSG));
    await open(MSG);
    const p = await pick(`panel_mod_tools_dropdown_run_m_${TARGET_MSG}`, 'Tool 4');
    expect(ran.map(r => r.name)).toEqual(['Tool 4']);
    expect(p.calls).toEqual(['reply']);
  });

  it('a tool that opens a pop-up gets the press as its first answer', async () => {
    h.local = [tool('Send Reply', MSG, {
      callback: async (_c: Client, interaction: any) => {
        ran.push({ name: 'Send Reply', interaction });
        await interaction.showModal(new ModalBuilder().setCustomId('reply_modal').setTitle('Reply'));
      },
    })];
    await open(MSG);
    const p = await pressButton(run('Send Reply'));
    expect(p.calls).toEqual(['showModal']);
  });

  it('a user tool gets the member that was right-clicked', async () => {
    h.local = [tool('Ping User', USR)];
    const { ids } = await open(USR);
    expect(ids).toEqual([`panel_mod_tools_btn_run_u_${TARGET_USER}_Ping User`]);
    await pressButton(ids[0]);
    expect(ran[0].interaction.targetUser.id).toBe(TARGET_USER);
    expect(ran[0].interaction.isUserContextMenuCommand()).toBe(true);
  });

  it('the target is fetched again when the store lost it, and a failed fetch says the list is out of date', async () => {
    h.local = [tool('Ping', MSG)];
    await open(MSG);
    forgetTargets();
    await pressButton(run('Ping'));
    expect(ran[0].interaction.targetMessage.content).toBe('fetched');
    forgetTargets();
    ran = [];
    fetchMessage = async () => { throw Object.assign(new Error('Unknown Message'), { code: 10008 }); };
    const p = await pressButton(run('Ping'));
    expect(ran).toEqual([]);
    expect(p.replied_with.content).toBe(MOD_TOOLS_TEXTS.outOfDate);
  });

  it('NB125: a tool whose module is reloaded while the target is fetched runs as the new copy, and one that is gone says so', async () => {
    const after = (tools: any[]) => async (id: string) => { h.local = tools; return { id, content: 'fetched', author: { id: 'author' } }; };
    h.local = [tool('Ping', MSG)];
    await open(MSG);
    forgetTargets();
    fetchMessage = after([tool('Ping', MSG, { callback: async (_c: Client, interaction: any) => { ran.push({ name: 'new Ping', interaction }); await interaction.reply({ content: 'new' }); } })]);
    expect((await pressButton(run('Ping'))).replied_with.content).toBe('new');
    expect(ran.map(r => r.name)).toEqual(['new Ping']);
    ran = [];
    forgetTargets();
    fetchMessage = after([]);
    expect((await pressButton(run('Ping'))).replied_with.content).toBe(MOD_TOOLS_TEXTS.gone);
    h.local = [tool('Ping', MSG)];
    forgetTargets();
    fetchMessage = after([tool('Ping', MSG, { permissionsRequired: [PermissionsBitField.Flags.ManageRoles] })]);
    expect((await pressButton(run('Ping'))).replied_with.content).toBe(MOD_TOOLS_TEXTS.noRights);
    expect(ran).toEqual([]);
  });

  it('a testOnly tool is refused at the press outside the test server by the gate of the Apps menu', async () => {
    h.local = [tool('Test', MSG, { testOnly: true })];
    await open(MSG);
    const p = await pressButton(run('Test'), { guildId: OTHER_GUILD });
    expect(ran).toEqual([]);
    expect(p.replied_with.content).toBe('This command cannot be run here.');
  });
});

describe('the lookup by name and type', () => {
  it('a message and a user command of one name each run for their own type', async () => {
    const hits: string[] = [];
    h.local = [
      { name: 'Same', type: MSG, callback: () => { hits.push('message'); } },
      { name: 'Same', type: USR, callback: () => { hits.push('user'); } },
    ];
    const asUser: any = { commandName: 'Same', commandType: USR, user: { id: MEMBER }, guildId: TEST_GUILD, isChatInputCommand: () => false, isContextMenuCommand: () => true, reply: async () => undefined };
    await handleCommands(client, asUser);
    const asMessage: any = { ...asUser, commandType: MSG };
    await handleCommands(client, asMessage);
    expect(hits).toEqual(['user', 'message']);
  });
});

describe('fix round 4: the Mod Tools note and the reloader', () => {
  beforeEach(() => {
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    vi.spyOn(console, 'debug').mockImplementation(() => undefined);
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
  });
  afterEach(() => vi.restoreAllMocks());

  it('a Mod Tools create that Discord refuses gives its own note and not the disabled one', async () => {
    h.local = [tool('Ping Message', MSG)];
    const { client } = fakeApp();
    const create = client.application.commands.create;
    client.application.commands.create = vi.fn(async (data: any, guildId?: string) => {
      if (data.name === 'Mod Tools') throw Object.assign(new Error('refused'), { code: 50035 });
      return create(data, guildId);
    });
    const result = await registerCommands(client, { runOrphanCleanup: false });
    expect(result?.note).toBe('the Mod Tools entry could not be created or updated (see the bot log)');
    expect(result?.note).not.toContain('disabled');
    expect(result?.failed).toBe(1);
  });

  it('unloading a module that declares a command named Mod Tools leaves the bot entry', async () => {
    const file = dataPath('global', 'appstore', 'config.json');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const before = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : null;
    fs.writeFileSync(file, JSON.stringify({ autoCleanup: true }));
    try {
      h.local = [tool('Ping Message', MSG)];
      const { client, log, lists } = fakeApp({ global: [{ id: 'group-1', name: 'Mod Tools', type: MSG }, { id: 'old-1', name: 'Old', type: USR }] });
      getModuleRegistry().register({
        manifest: { name: 'nb87mod' }, path: path.join(process.env.DATA_DIR as string, 'nb87mod'),
        commands: [{ name: 'Mod Tools', type: MSG, callback: () => undefined }, { name: 'Old', type: USR, callback: () => undefined }],
        panels: [], exports: new Map(), importedFiles: [], events: new Map(),
      } as any);
      expect((await unloadModuleFromMemory(client, 'nb87mod')).success).toBe(true);
      expect(log.filter(l => l.startsWith('delete'))).toEqual(['delete global Old/2']);
      expect(lists.global.map(c => c.id)).toEqual(['group-1']);
    } finally {
      if (before === null) fs.rmSync(file, { force: true }); else fs.writeFileSync(file, before);
    }
  });
});

describe('NB94: the switch-off asks registration, and a failed stale delete has its own note', () => {
  beforeEach(() => {
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    vi.spyOn(console, 'debug').mockImplementation(() => undefined);
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
  });
  afterEach(() => vi.restoreAllMocks());

  it('switching off a module User command named Mod Tools leaves the bot Mod Tools User entry', async () => {
    h.local = [tool('Ping User', USR), { name: 'Mod Tools', type: USR, callback: () => undefined }];
    const { client, log, lists } = fakeApp({ global: [{ id: 'group-u', name: 'Mod Tools', type: USR }] });
    const answer: any = await toggleCommand(client, '_internal', 'Mod Tools', false);
    expect(answer.success).toBe(true);
    expect(answer.message).toBe('Command "Mod Tools" is switched off; registration skips it, so it has no Discord entry of its own');
    expect(log.filter(l => l.startsWith('delete'))).toEqual([]);
    expect(lists.global.map(c => c.id)).toEqual(['group-u']);
  });

  it('switching off a ChatInput command with no description leaves the entry of the same name', async () => {
    h.local = [{ name: 'stats', type: ApplicationCommandType.ChatInput, callback: () => undefined }];
    const { client, log } = fakeApp({ global: [{ id: 'stats-1', name: 'stats', type: ApplicationCommandType.ChatInput }] });
    expect((await toggleCommand(client, '_internal', 'stats', false)).success).toBe(true);
    expect(log.filter(l => l.startsWith('delete'))).toEqual([]);
  });

  it('switching off an ordinary command deletes its entry', async () => {
    h.local = [{ name: 'Bonk User', type: USR, callback: () => undefined }];
    const { client, log } = fakeApp({ global: [{ id: 'bonk-1', name: 'Bonk User', type: USR }] });
    expect((await toggleCommand(client, '_internal', 'Bonk User', false)).success).toBe(true);
    expect(log.filter(l => l.startsWith('delete'))).toEqual(['delete global Bonk User/2']);
  });

  it('a failed delete of a stale staff entry gives the delete note and not the create note', async () => {
    h.local = [tool('Ping Message', MSG)];
    const { client } = fakeApp({ global: [{ id: 'old-ping', name: 'Ping Message', type: MSG }] });
    const del = client.application.commands.delete;
    client.application.commands.delete = vi.fn(async (id: string, guildId?: string) => {
      if (id === 'old-ping') throw Object.assign(new Error('refused'), { code: 50001 });
      return del(id, guildId);
    });
    const result = await registerCommands(client, { runOrphanCleanup: true });
    expect(result?.note).toContain('1 stale Mod Tools entr(ies) could not be deleted (see the bot log)');
    expect(result?.note).not.toContain('could not be created or updated');
    expect(result?.failed).toBeGreaterThanOrEqual(1);
  });

  it('a failed create gives the create note and not the delete note', async () => {
    h.local = [tool('Ping Message', MSG)];
    const { client } = fakeApp();
    client.application.commands.create = vi.fn(async () => { throw Object.assign(new Error('refused'), { code: 50035 }); });
    const result = await registerCommands(client, { runOrphanCleanup: false });
    expect(result?.note).toContain('the Mod Tools entry could not be created or updated (see the bot log)');
    expect(result?.note).not.toContain('could not be deleted');
  });
});
