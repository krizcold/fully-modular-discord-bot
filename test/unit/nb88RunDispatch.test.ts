import { afterEach, describe, expect, it, vi } from 'vitest';

import { messageMatches, PatternTimeout, regexTimeoutSeam } from '../../src/bot/modules/plugin-runtime/engine/executor';
import { MessageTrigger, PluginDef } from '../../src/bot/modules/plugin-runtime/engine/types';
import { validatePlugin } from '../../src/bot/modules/plugin-runtime/engine/validate';
import { lostLines, unknownInteraction } from '../helpers/lostAnswer';

// NB88 fixes in the dispatch: a slow run defers its interaction in time, a regex trigger has a time bound,
// and Member changed triggers are capped only after they match.

const state = vi.hoisted(() => ({ plugins: [] as any[], runs: [] as any[], openPanel: (async () => false) as (...args: any[]) => Promise<boolean> }));

vi.mock('../../src/bot/modules/plugin-runtime/runtime/store', () => ({
  MODULE_NAME: 'plugin-runtime',
  listPlugins: () => state.plugins,
  getPlugin: (id: string) => state.plugins.find(p => p.id === id),
}));
vi.mock('../../src/bot/modules/plugin-runtime/runtime/runLog', () => ({ recordRun: (pluginId: string, run: any) => { state.runs.push({ pluginId, ...run }); } }));
vi.mock('../../src/bot/modules/plugin-runtime/runtime/panels', () => ({ openPanelFor: (...args: any[]) => state.openPanel(...args) }));

import { patternMatches, runButton, runDraftButton, runForm, runMemberUpdate, runMenu, runSlashCommand } from '../../src/bot/modules/plugin-runtime/runtime/dispatch';

const GUILD = '100000000000000001';
const CHANNEL = '200000000000000002';
const USER = '400000000000000004';
const ROLE = '500000000000000005';

function plugin(id: string, triggers: unknown[]): PluginDef {
  const r = validatePlugin({ formatVersion: 1, id, name: id, description: '', enabled: true, variables: [], triggers });
  if (!r.ok) throw new Error(JSON.stringify(r.errors));
  return r.plugin;
}

function fakeGuild() {
  return {
    id: GUILD, name: 'Cookie Club', memberCount: 3, iconURL: () => null, systemChannel: null,
    channels: { cache: new Map() }, roles: { cache: new Map([[ROLE, { id: ROLE, name: 'Verified' }]]) }, emojis: { cache: new Map() },
    members: { me: null, cache: new Map(), fetch: async () => null },
    client: { user: null, ws: { ping: 5 } },
  } as any;
}

function fakeClient(sendDelayMs: number, sent: string[]) {
  const guild = fakeGuild();
  const channel = {
    id: CHANNEL, guildId: GUILD, isTextBased: () => true,
    send: async (p: any) => { sent.push(p.content); return { channelId: CHANNEL, id: '700000000000000007' }; },
    messages: { fetch: async (id: string) => ({ id, channelId: CHANNEL, author: { id: '999999999999999999' }, flags: { has: () => false }, edit: async (p: any) => { sent.push(`edited ${id}:${p.content}`); } }) },
  };
  const client: any = {
    user: { id: '999999999999999999', username: 'Bot', displayAvatarURL: () => 'b.png' },
    ws: { ping: 5 },
    guilds: { cache: new Map([[GUILD, guild]]) },
    emojis: { cache: new Map() },
    channels: { fetch: () => new Promise(resolve => setTimeout(() => resolve(channel), sendDelayMs)) },
  };
  guild.client = client;
  return { client, guild };
}

function fakeCommand(guild: any) {
  const calls: string[] = [];
  const i: any = {
    deferred: false, replied: false, guild, channel: { id: CHANNEL, name: 'general' },
    user: { id: USER, username: 'sam', globalName: 'Sam', displayAvatarURL: () => 'u.png' },
    member: { displayName: 'Sam', displayAvatarURL: () => 'm.png' },
    options: { get: () => null },
    inCachedGuild: () => true,
    deferReply: async () => { calls.push('deferReply'); i.deferred = true; },
    reply: async () => { calls.push('reply'); if (i.deferred || i.replied) throw new Error('already acknowledged'); i.replied = true; },
    editReply: async (p: any) => { calls.push(`editReply:${p.content}`); return { channelId: CHANNEL, id: '1' }; },
    followUp: async () => { calls.push('followUp'); return { channelId: CHANNEL, id: '2' }; },
    deleteReply: async () => { calls.push('deleteReply'); },
    fetchReply: async () => null,
  };
  return { i, calls };
}

const announce = () => plugin('news', [{ id: 'cmd', type: 'slashCommand', name: 'announce', description: 'd', actions: [
  { type: 'sendMessage', channelId: CHANNEL, content: 'Big news' },
  { type: 'reply', content: 'Done' },
] }]);

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  state.plugins = [];
  state.runs = [];
  state.openPanel = async () => false;
});

const OTHER = '700000000000000009';
const OWN = '700000000000000008';

function fakeButton(guild: any, customId: string) {
  const calls: string[] = [];
  const i: any = {
    customId, deferred: false, replied: false, guild, channel: { id: CHANNEL, name: 'general' },
    user: { id: USER, username: 'sam', globalName: 'Sam', displayAvatarURL: () => 'u.png' },
    member: { displayName: 'Sam', displayAvatarURL: () => 'm.png' },
    message: { id: OWN, channelId: CHANNEL, author: { id: '999999999999999999' }, flags: { has: () => false } },
    inCachedGuild: () => true,
    deferUpdate: async () => { calls.push('deferUpdate'); i.deferred = true; },
    update: async (p: any) => { calls.push(`update:${p.content}`); if (i.deferred || i.replied) throw new Error('already acknowledged'); i.replied = true; },
    editReply: async (p: any) => { calls.push(`editReply:${p.content}`); },
    reply: async () => { calls.push('reply'); i.replied = true; },
    followUp: async () => { calls.push('followUp'); },
    deleteReply: async () => { calls.push('deleteReply'); },
  };
  return { i, calls };
}

describe('NB123: a first answer Discord refused leaves one line, and the handler goes on', () => {
  const lost = async () => { throw unknownInteraction(); };
  const LINE = /^\[Interaction\] Discord refused the answer to an interaction \(.+\): Unknown interaction \(10062\)$/;
  const press = (customId: string, over: Record<string, unknown> = {}) => {
    const { client, guild } = fakeClient(0, []);
    const { i, calls } = fakeButton(guild, customId);
    Object.assign(i, { client: { buttonHandlers: new Map([['plg', {}]]) }, isButton: () => true, ...over });
    return { client, i, calls };
  };

  it.each<[string, (client: any, i: any) => Promise<void>, string]>([
    ['button', runButton, 'plg_gone_b'],
    ['menu', runMenu, 'plgm_gone_m'],
    ['form', runForm, 'plgf_gone_f'],
    ['draft button', runDraftButton, 'plgd_gone_f'],
  ])('a %s of a plugin that is not there', async (_what, run, customId) => {
    const { client, i } = press(customId, { deferUpdate: lost, reply: lost });
    const lines = lostLines();
    await run(client, i);
    expect(lines()).toEqual([expect.stringMatching(LINE)]);
    expect(state.runs).toEqual([]);
  });

  it('a form that could not be opened again, and neither could that be told', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    state.plugins = [plugin('desk', [{ id: 'f', type: 'form', formId: 'ask', title: 'Ask', fields: [{ id: 'q', label: 'Q' }], actions: [{ type: 'reply', content: 'Thanks' }] }])];
    const { client, i } = press('plgd_desk_ask', { showModal: lost, reply: lost });
    const lines = lostLines();
    await runDraftButton(client, i);
    expect(lines()).toEqual([expect.stringMatching(LINE)]);
  });

  it.each([
    ['a button run that answered nothing', 'button'],
    ['a command run that answered nothing', 'command'],
  ])('%s, and the run is recorded', async (_what, kind) => {
    const { client, guild } = fakeClient(0, []);
    const quiet = [{ type: 'sendMessage', channelId: CHANNEL, content: 'x' }];
    const lines = lostLines();
    if (kind === 'button') {
      state.plugins = [plugin('news', [{ id: 'b', type: 'button', buttonId: 'go', actions: quiet }])];
      const { i } = fakeButton(guild, 'plg_news_go');
      i.deferUpdate = lost;
      await runButton(client, i);
    } else {
      state.plugins = [plugin('news', [{ id: 'cmd', type: 'slashCommand', name: 'announce', description: 'd', actions: quiet }])];
      const { i, calls } = fakeCommand(guild);
      i.deferReply = lost;
      await runSlashCommand(client, i, 'news', 'cmd');
      expect(calls).toEqual(['deleteReply']);
    }
    expect(lines()).toEqual([expect.stringMatching(LINE)]);
    expect(state.runs).toEqual([expect.objectContaining({ pluginId: 'news', ok: true })]);
  });

  it('a failed run whose member could not be told, and the run is recorded', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const { client, guild } = fakeClient(0, []);
    client.channels.fetch = async () => null;
    state.plugins = [announce()];
    const { i } = fakeCommand(guild);
    i.reply = lost;
    const lines = lostLines();
    await runSlashCommand(client, i, 'news', 'cmd');
    expect(lines()).toEqual([expect.stringMatching(LINE)]);
    expect(state.runs).toEqual([expect.objectContaining({ pluginId: 'news', ok: false })]);
  });
});

describe('a run whose slow work does not answer the interaction', () => {
  it('defers a command on time while Open a panel runs a slow panel', async () => {
    vi.useFakeTimers();
    const r = validatePlugin({
      formatVersion: 1, id: 'desk', name: 'Desk', description: '', enabled: true, variables: [],
      panels: [{ id: 'desk', name: 'Desk', description: '' }],
      triggers: [
        { id: 'cmd', type: 'slashCommand', name: 'desk', description: 'd', actions: [{ type: 'openPanel', panelId: 'desk' }] },
        { id: 'open', type: 'panelOpened', panelId: 'desk', actions: [{ type: 'showPage', content: 'Hi' }] },
      ],
    });
    expect(r.errors).toEqual([]);
    state.plugins = [r.plugin];
    const { client, guild } = fakeClient(0, []);
    const { i, calls } = fakeCommand(guild);
    state.openPanel = async (_c: any, _p: string, _id: string, interaction: any, inTurn: (a: () => Promise<void>) => Promise<void>) => {
      await new Promise(resolve => setTimeout(resolve, 3500));
      await inTurn(async () => {
        if (interaction.deferred || interaction.replied) await interaction.followUp({});
        else await interaction.reply({});
      });
      return true;
    };
    const done = runSlashCommand(client, i, 'desk', 'cmd');
    await vi.advanceTimersByTimeAsync(2100);
    expect(calls).toEqual(['deferReply']);
    await vi.advanceTimersByTimeAsync(2000);
    await done;
    expect(calls).toEqual(['deferReply', 'followUp', 'deleteReply']);
    expect(state.runs[0]).toMatchObject({ ok: true });
  });

  it('defers a command on time while it edits another message slowly', async () => {
    vi.useFakeTimers();
    state.plugins = [plugin('news', [{ id: 'cmd', type: 'slashCommand', name: 'fix', description: 'd', actions: [
      { type: 'editMessage', target: `https://discord.com/channels/${GUILD}/${CHANNEL}/${OTHER}`, content: 'Fixed' },
      { type: 'reply', content: 'Done' },
    ] }])];
    const sent: string[] = [];
    const { client, guild } = fakeClient(3000, sent);
    const { i, calls } = fakeCommand(guild);
    const done = runSlashCommand(client, i, 'news', 'cmd');
    await vi.advanceTimersByTimeAsync(2100);
    expect(calls).toEqual(['deferReply']);
    await vi.advanceTimersByTimeAsync(2000);
    await done;
    expect(sent).toEqual([`edited ${OTHER}:Fixed`]);
    expect(calls).toEqual(['deferReply', 'editReply:Done']);
  });

  it('edits the button\'s own message through the interaction after an early deferral', async () => {
    vi.useFakeTimers();
    state.plugins = [plugin('news', [{ id: 'b', type: 'button', buttonId: 'go', actions: [
      { type: 'sendMessage', channelId: CHANNEL, content: 'Big news' },
      { type: 'editMessage', target: '{message.link}', content: 'Sent' },
    ] }])];
    const sent: string[] = [];
    const { client, guild } = fakeClient(2500, sent);
    client.channels.fetch = (id: string) => new Promise(resolve => setTimeout(() => resolve(id === CHANNEL ? {
      id: CHANNEL, guildId: GUILD, isTextBased: () => true,
      send: async (p: any) => { sent.push(p.content); return { channelId: CHANNEL, id: '1' }; },
      messages: { fetch: async () => null },
    } : null), 2500));
    const { i, calls } = fakeButton(guild, 'plg_news_go');
    const done = runButton(client, i);
    await vi.advanceTimersByTimeAsync(5000);
    await done;
    expect(calls).toEqual(['deferUpdate', 'editReply:Sent']);
    expect(state.runs[0]).toMatchObject({ ok: true });
  });
});

describe('a command run that is slow before its first reply', () => {
  it('defers the command at 2 seconds and then edits the deferred reply', async () => {
    vi.useFakeTimers();
    state.plugins = [announce()];
    const sent: string[] = [];
    const { client, guild } = fakeClient(2500, sent);
    const { i, calls } = fakeCommand(guild);
    const done = runSlashCommand(client, i, 'news', 'cmd');
    await vi.advanceTimersByTimeAsync(1900);
    expect(calls).toEqual([]);
    await vi.advanceTimersByTimeAsync(200);
    expect(calls).toEqual(['deferReply']);
    await vi.advanceTimersByTimeAsync(1000);
    await done;
    expect(sent).toEqual(['Big news']);
    expect(calls).toEqual(['deferReply', 'editReply:Done']);
    expect(state.runs[0]).toMatchObject({ ok: true });
  });

  it('answers with a plain reply when it replies in time', async () => {
    vi.useFakeTimers();
    state.plugins = [announce()];
    const { client, guild } = fakeClient(100, []);
    const { i, calls } = fakeCommand(guild);
    const done = runSlashCommand(client, i, 'news', 'cmd');
    await vi.advanceTimersByTimeAsync(5000);
    await done;
    expect(calls).toEqual(['reply']);
  });
});

describe('a regex message trigger', () => {
  const evil = 'a'.repeat(24) + '!';

  it('stops a pattern that runs out of time', () => {
    expect(() => messageMatches({ mode: 'regex', text: '(a+)+$' }, evil, 5)).toThrow(PatternTimeout);
    expect(messageMatches({ mode: 'regex', text: '^\\d+$' }, '42')).toBe(true);
    expect(messageMatches({ mode: 'regex', text: '^\\d+$' }, 'x42')).toBe(false);
    expect(messageMatches({ mode: 'regex', text: 'HELLO', caseSensitive: true }, 'hello')).toBe(false);
  });

  it('counts a timeout as no match, logs it and skips the trigger for a while', () => {
    const p = plugin('re', [{ id: 'm', type: 'message', mode: 'regex', text: '(a+)+$', actions: [{ type: 'reply', content: 'x' }] }]);
    const t = p.triggers[0] as MessageTrigger;
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const now = 1_000_000;
    expect(patternMatches(p, t, 'a'.repeat(27) + '!', GUILD, now)).toBe(false);
    expect(error).toHaveBeenCalledWith(expect.stringContaining('[PluginRuntime] re/m: the message pattern ran out of time'));
    expect(state.runs).toHaveLength(1);
    expect(state.runs[0]).toMatchObject({ pluginId: 're', triggerId: 'm', ok: false, guildId: GUILD });
    expect(patternMatches(p, t, 'aaa', GUILD, now + 60_000)).toBe(false);
    expect(patternMatches(p, t, 'aaa', GUILD, now + 11 * 60_000)).toBe(true);
    expect(state.runs).toHaveLength(1);
    error.mockRestore();
  });

  it('a pattern whose first run times out gives the answer of its second run, with no skip', () => {
    const p = plugin('re2', [{ id: 'm', type: 'message', mode: 'regex', text: '^\\d+$', actions: [{ type: 'reply', content: 'x' }] }]);
    const t = p.triggers[0] as MessageTrigger;
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const now = 2_000_000;
    try {
      regexTimeoutSeam.forced = 1;
      expect(messageMatches(t, '42')).toBe(true);
      regexTimeoutSeam.forced = 1;
      expect(messageMatches(t, 'x42')).toBe(false);
      regexTimeoutSeam.forced = 1;
      expect(patternMatches(p, t, '42', GUILD, now)).toBe(true);
      expect(regexTimeoutSeam.forced).toBe(0);
      expect(error).not.toHaveBeenCalled();
      expect(state.runs).toHaveLength(0);
      expect(patternMatches(p, t, '7', GUILD, now + 1)).toBe(true);
    } finally { regexTimeoutSeam.forced = 0; error.mockRestore(); }
  });

  it('two timeouts in a row are a timeout, logged and skipped as before', () => {
    const p = plugin('re3', [{ id: 'm', type: 'message', mode: 'regex', text: '^\\d+$', actions: [{ type: 'reply', content: 'x' }] }]);
    const t = p.triggers[0] as MessageTrigger;
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const now = 3_000_000;
    try {
      regexTimeoutSeam.forced = 2;
      expect(() => messageMatches(t, '42')).toThrow(PatternTimeout);
      regexTimeoutSeam.forced = 2;
      expect(patternMatches(p, t, '42', GUILD, now)).toBe(false);
      expect(error).toHaveBeenCalledWith(expect.stringContaining('[PluginRuntime] re3/m: the message pattern ran out of time'));
      expect(state.runs).toHaveLength(1);
      expect(patternMatches(p, t, '42', GUILD, now + 60_000)).toBe(false);
      expect(patternMatches(p, t, '42', GUILD, now + 11 * 60_000)).toBe(true);
    } finally { regexTimeoutSeam.forced = 0; error.mockRestore(); }
  });
});

describe('Member changed triggers', () => {
  it('runs a role trigger that comes after five nickname triggers', async () => {
    const nick = (n: number) => plugin(`a${n}`, [{ id: 'n', type: 'memberUpdate', change: 'nickname', actions: [{ type: 'log', text: 'x' }] }]);
    state.plugins = [1, 2, 3, 4, 5].map(nick).concat(plugin('f', [{ id: 'r', type: 'memberUpdate', change: 'roleAdded', roleId: ROLE, actions: [{ type: 'log', text: 'got it' }] }]));
    const { client, guild } = fakeClient(0, []);
    const member = (roles: string[]) => ({
      id: USER, partial: false, nickname: null, displayName: 'Sam', guild, user: { id: USER, username: 'sam', displayAvatarURL: () => 'u.png' },
      displayAvatarURL: () => 'm.png', roles: { cache: new Map([[GUILD, {}], ...roles.map(r => [r, {}] as [string, object])]) },
    }) as any;
    await runMemberUpdate(client, member([]), member([ROLE]));
    expect(state.runs.map(r => `${r.pluginId}/${r.triggerId}`)).toEqual(['f/r']);
  });
});
