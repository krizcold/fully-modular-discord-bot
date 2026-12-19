import { describe, expect, it, vi } from 'vitest';

import { getCatalog } from '../../src/bot/modules/plugin-runtime/engine/catalog';
import { triggerGives, checkInputs } from '../../src/bot/modules/plugin-runtime/engine/flows';
import { OutMessage, PluginDef, StoredRecord, Trigger } from '../../src/bot/modules/plugin-runtime/engine/types';
import { validatePlugin } from '../../src/bot/modules/plugin-runtime/engine/validate';

// Server event triggers: reactions, deleted messages and channels, members leaving or changing,
// and the bot starting. What the editor may save, which values each gives, and runs through the
// real dispatch with the Discord side faked.

const state = vi.hoisted(() => ({ plugins: [] as any[], sent: [] as Array<{ channelId: string; msg: any }>, rows: [] as any[], settings: {} as Record<string, unknown> }));

vi.mock('../../src/bot/modules/plugin-runtime/runtime/store', () => ({
  MODULE_NAME: 'plugin-runtime',
  listPlugins: () => state.plugins,
  getPlugin: (id: string) => state.plugins.find(p => p.id === id),
}));
vi.mock('../../src/bot/modules/plugin-runtime/runtime/runLog', () => ({ recordRun: () => {} }));
vi.mock('../../src/bot/modules/plugin-runtime/runtime/panels', () => ({ openPanelFor: async () => false }));
vi.mock('../../src/bot/modules/plugin-runtime/runtime/discordHost', () => ({
  toModal: () => ({}),
  emojiReader: () => (raw: string) => (raw === ':star:' ? '\u2b50' : undefined),
  createDiscordHost: () => ({
    state: { answered: false, deferred: false },
    finish: async () => {},
    reply: async () => false,
    send: async (channelId: string, msg: any) => { state.sent.push({ channelId, msg }); return true; },
    dm: async () => {},
    addRole: async () => {},
    removeRole: async () => {},
    hasRole: async () => false,
    getVar: async () => 0,
    updateVar: async () => 0,
    sleep: async () => {},
    settings: async () => state.settings,
    records: {
      list: async () => state.rows,
      add: async (_c: string, by: string, values: any) => { const r: StoredRecord = { id: state.rows.length + 1, createdAt: '', by, values }; state.rows.push(r); return r; },
      change: async () => null,
      remove: async () => false,
    },
  }),
}));

import { emojiMatches, memberChanges, runBotStarted, runChannelDeleted, runMemberUpdate, runMessageDeleted, runReaction } from '../../src/bot/modules/plugin-runtime/runtime/dispatch';
import { neededIntents } from '../../src/bot/modules/plugin-runtime/runtime/intents';

const GUILD = '100000000000000001';
const CHANNEL = '200000000000000002';
const BOARD = '300000000000000003';
const USER = '400000000000000004';
const ROLE = '500000000000000005';

function plugin(triggers: unknown[], extra: object = {}) {
  return validatePlugin({ formatVersion: 1, id: 'events', name: 'Events', description: '', enabled: true, variables: [], triggers, ...extra });
}

function template(key: string): PluginDef {
  const t = getCatalog().templates.find(x => x.key === key);
  const result = validatePlugin(JSON.parse(JSON.stringify(t!.plugin)));
  expect(result.errors).toEqual([]);
  expect(result.warnings).toEqual([]);
  return result.plugin;
}

const send = (content: string) => ({ type: 'sendMessage', channelId: BOARD, content });

function fakeGuild() {
  const channels = new Map([[CHANNEL, { id: CHANNEL, name: 'general' }]]);
  const roles = new Map([[ROLE, { id: ROLE, name: 'Helper' }]]);
  const guild: any = {
    id: GUILD, name: 'Cookie Club', memberCount: 3, iconURL: () => null, systemChannel: null,
    channels: { cache: channels }, roles: { cache: roles },
    members: { me: null, cache: new Map(), fetch: async () => null },
    client: { user: null, ws: { ping: 5 } },
  };
  return guild;
}

function fakeClient(guild = fakeGuild()) {
  return { user: { id: '999999999999999999' }, readyTimestamp: 1, guilds: { cache: new Map([[GUILD, guild]]) } } as any;
}

const user = (bot = false) => ({ id: USER, username: 'sam_01', globalName: 'Sam', bot, partial: false, displayAvatarURL: () => 'u.png' });

function member(roles: string[], nickname: string | null) {
  const guild = fakeGuild();
  return { id: USER, partial: false, nickname, displayName: nickname ?? 'Sam', guild, user: user(), displayAvatarURL: () => 'm.png', roles: { cache: new Map([[GUILD, {}], ...roles.map(r => [r, {}] as [string, object])]) } } as any;
}

function reset(plugins: PluginDef[], settings: Record<string, unknown> = {}) {
  state.plugins = plugins;
  state.sent = [];
  state.rows = [];
  state.settings = settings;
}

describe('event triggers in the editor', () => {
  it('saves each trigger with its defaults', () => {
    const r = plugin([
      { id: 'a', type: 'reaction', emoji: ' \u2b50 ', actions: [send('a')] },
      { id: 'b', type: 'messageDeleted', actions: [send('b')] },
      { id: 'c', type: 'memberUpdate', change: 'nickname', roleId: ROLE, actions: [send('c')] },
      { id: 'd', type: 'memberUpdate', roleId: ROLE, actions: [send('d')] },
      { id: 'e', type: 'memberLeave', actions: [send('e')] },
      { id: 'f', type: 'channelDeleted', actions: [send('f')] },
      { id: 'g', type: 'botStarted', actions: [send('g')] },
    ]);
    expect(r.errors).toEqual([]);
    expect(r.plugin.triggers.map(t => ({ ...t, actions: undefined }))).toEqual([
      { id: 'a', type: 'reaction', change: 'added', emoji: '\u2b50', ignoreBots: true, actions: undefined },
      { id: 'b', type: 'messageDeleted', ignoreBots: true, actions: undefined },
      { id: 'c', type: 'memberUpdate', change: 'nickname', actions: undefined },
      { id: 'd', type: 'memberUpdate', change: 'roleAdded', roleId: ROLE, actions: undefined },
      { id: 'e', type: 'memberLeave', actions: undefined },
      { id: 'f', type: 'channelDeleted', actions: undefined },
      { id: 'g', type: 'botStarted', actions: undefined },
    ]);
  });

  it('leaves off who may use it where no member starts it', () => {
    const r = plugin([{ id: 'f', type: 'channelDeleted', access: { roles: [ROLE] }, actions: [send('f')] }]);
    expect((r.plugin.triggers[0] as any).access).toBeUndefined();
    expect(r.warnings.map(w => w.message)).toContain('Who may use it does not apply to this trigger, since no member starts it, so it was left off');
  });

  it('flags a reply, and a direct message with no member', () => {
    const r = plugin([
      { id: 'a', type: 'reaction', actions: [{ type: 'reply', content: 'hi' }] },
      { id: 'g', type: 'botStarted', actions: [{ type: 'sendDM', userId: '{user.id}', content: 'hi' }] },
    ]);
    expect(r.warnings.map(w => w.message)).toContain('A reaction has nothing to reply to; use Send message or Reply to a message instead');
    expect(r.errors.map(e => e.message)).toContain('This trigger has no member to send a direct message to');
  });

  it('lets a reaction change the message it is on', () => {
    const r = plugin([{ id: 'a', type: 'reaction', actions: [{ type: 'replyToMessage', target: '{message.link}', content: 'Seen' }] }]);
    expect(r.errors).toEqual([]);
  });

  it('gives each trigger its own values', () => {
    const t = (x: object) => x as unknown as Trigger;
    expect(triggerGives(t({ type: 'reaction' }), { kind: 'reaction', name: 'emoji' })).toBe(true);
    expect(triggerGives(t({ type: 'reaction' }), { kind: 'message', name: 'content' })).toBe(true);
    expect(triggerGives(t({ type: 'messageDeleted' }), { kind: 'message', name: 'link' })).toBe(false);
    expect(triggerGives(t({ type: 'memberUpdate', change: 'roleAdded' }), { kind: 'change', name: 'role' })).toBe(true);
    expect(triggerGives(t({ type: 'memberUpdate', change: 'roleAdded' }), { kind: 'change', name: 'before' })).toBe(false);
    expect(triggerGives(t({ type: 'memberUpdate', change: 'nickname' }), { kind: 'change', name: 'after' })).toBe(true);
    const flow = { id: 'f', name: 'F', inputs: [{ name: 'who', type: 'user' }], actions: [] } as any;
    expect(checkInputs(t({ type: 'channelDeleted', fill: { who: { from: 'actor' } } }), flow)[0].status).toBe('unavailable');
    expect(checkInputs(t({ type: 'memberLeave', fill: { who: { from: 'actor' } } }), flow)[0].status).toBe('ok');
  });

  it('asks for Server Members for leave and change triggers', () => {
    const p = plugin([{ id: 'e', type: 'memberLeave', actions: [send('e')] }]).plugin;
    expect(neededIntents([p]).map(n => n.intent)).toEqual(['GuildMembers']);
  });
});

describe('matching', () => {
  it('matches standard and server emojis', () => {
    expect(emojiMatches('', { id: null, name: 'x' })).toBe(true);
    expect(emojiMatches('\u2764\ufe0f', { id: null, name: '\u2764' })).toBe(true);
    expect(emojiMatches('\u2b50', { id: null, name: '\ud83d\udc4d' })).toBe(false);
    expect(emojiMatches('party', { id: '600000000000000006', name: 'party' })).toBe(true);
    expect(emojiMatches(':party:', { id: '600000000000000006', name: 'party' })).toBe(true);
    expect(emojiMatches('<:other:600000000000000007>', { id: '600000000000000006', name: 'other' })).toBe(false);
    expect(emojiMatches('600000000000000006', { id: '600000000000000006', name: 'party' })).toBe(true);
  });

  it('finds roles gained or lost and nickname changes', () => {
    const t = (change: string, roleId?: string) => ({ id: 'x', type: 'memberUpdate', change, roleId, actions: [] } as any);
    const before = { roles: ['1'], nickname: null };
    const after = { roles: ['2'], nickname: 'Sammy' };
    expect(memberChanges(t('roleAdded'), before, after)).toEqual([{ 'change.role': '<@&2>', 'change.role.id': '2' }]);
    expect(memberChanges(t('roleRemoved'), before, after)).toEqual([{ 'change.role': '<@&1>', 'change.role.id': '1' }]);
    expect(memberChanges(t('roleAdded', '3'), before, after)).toEqual([]);
    expect(memberChanges(t('nickname'), before, after)).toEqual([{ 'change.before': '', 'change.after': 'Sammy' }]);
    expect(memberChanges(t('nickname'), before, before)).toEqual([]);
  });
});

describe('runs', () => {
  it('copies a starred message to the board once', async () => {
    reset([template('star-board')], { board: BOARD });
    const client = fakeClient();
    const reaction = { emoji: { id: null, name: '\u2b50' }, message: { id: '700000000000000007', guildId: GUILD, channelId: CHANNEL, partial: false, content: 'a fine line' } } as any;
    await runReaction(client, reaction, user() as any, 'added');
    await runReaction(client, reaction, user() as any, 'added');
    await runReaction(client, reaction, user() as any, 'removed');
    await runReaction(client, { ...reaction, emoji: { id: null, name: '\ud83d\udc4d' } }, user() as any, 'added');
    await runReaction(client, reaction, user(true) as any, 'added');
    state.plugins[0].triggers[0].emoji = ':star:';
    await runReaction(client, { ...reaction, message: { ...reaction.message, id: '700000000000000008' } }, user() as any, 'added');
    expect(state.sent).toHaveLength(2);
    expect(state.sent[1].msg.content).toContain('700000000000000008');
    expect(state.sent[0].channelId).toBe(BOARD);
    expect(state.sent[0].msg.content).toBe(`\u2b50 a fine line\nhttps://discord.com/channels/${GUILD}/${CHANNEL}/700000000000000007`);
    expect(state.sent[0].msg.mentions).toBe('none');
  });

  it('logs role changes and deleted channels', async () => {
    reset([template('member-log')], { log: BOARD });
    const client = fakeClient();
    await runMemberUpdate(client, member([], null), member([ROLE], null));
    await runMemberUpdate(client, member([ROLE], null), member([], null));
    await runMemberUpdate(client, { partial: true } as any, member([ROLE], null));
    await runChannelDeleted(client, { id: CHANNEL, name: 'old-news', guild: client.guilds.cache.get(GUILD), isDMBased: () => false } as any);
    expect(state.sent.map(s => s.msg.content)).toEqual([`<@${USER}> got <@&${ROLE}>.`, `<@${USER}> lost <@&${ROLE}>.`, 'The channel old-news was deleted.']);
  });

  it('passes on what is known of a deleted message', async () => {
    reset([plugin([{ id: 'b', type: 'messageDeleted', actions: [send('Gone: "{message.content}" by {user}')] }]).plugin]);
    const client = fakeClient();
    await runMessageDeleted(client, { id: '1', guildId: GUILD, channelId: CHANNEL, author: user(), content: 'oops' } as any);
    await runMessageDeleted(client, { id: '2', guildId: GUILD, channelId: CHANNEL, author: user(true), content: 'beep' } as any);
    await runMessageDeleted(client, { id: '3', guildId: GUILD, channelId: CHANNEL, author: null, content: null } as any);
    await runMessageDeleted(client, { id: '4', guildId: GUILD, channelId: CHANNEL, author: { id: '999999999999999999' }, content: 'mine' } as any);
    expect(state.sent.map(s => s.msg.content)).toEqual([`Gone: "oops" by <@${USER}>`, 'Gone: "" by ']);
  });

  it('runs Bot started once per login, in every server', async () => {
    reset([plugin([{ id: 'g', type: 'botStarted', actions: [send('Back in {server.name}')] }]).plugin]);
    const client = fakeClient();
    await runBotStarted(client);
    await runBotStarted(client);
    client.readyTimestamp = 2;
    await runBotStarted(client);
    expect(state.sent.map(s => s.msg.content)).toEqual(['Back in Cookie Club', 'Back in Cookie Club']);
  });
});
