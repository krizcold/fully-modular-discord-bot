import { ComponentType, InteractionResponseType, InteractionType } from 'discord.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// NB144 (1): an answer of a plugin panel that concerns one member (a missing role, a wait, a form to fix, a failed run,
// a notice alone) goes to that member only. The plugin's own panel is pressed through the real web UI adapter and the
// real Discord handlers behind the real reply gate; the store of plugins is in memory.
const state = vi.hoisted(() => ({ plugins: [] as any[], waits: new Map<string, number>() }));
vi.mock('../../src/bot/modules/plugin-runtime/runtime/store', () => ({
  MODULE_NAME: 'plugin-runtime',
  listPlugins: () => state.plugins,
  getPlugin: (id: string) => state.plugins.find(p => p.id === id),
}));
vi.mock('../../src/bot/modules/plugin-runtime/runtime/timers', async importOriginal => ({
  ...(await importOriginal<object>()),
  readWait: (_plugin: string, _guild: string, key: string) => state.waits.get(key),
  setWait: (_plugin: string, _guild: string, key: string, until: number) => { state.waits.set(key, until); },
}));
vi.mock('../../src/bot/modules/plugin-runtime/runtime/drafts', () => ({ readDraft: () => undefined, setDraft: () => undefined, clearDraft: () => undefined }));

import buttonEvent from '../../src/bot/internalSetup/events/interactionCreate/buttonHandler';
import dropdownEvent from '../../src/bot/internalSetup/events/interactionCreate/dropdownHandler';
import modalEvent from '../../src/bot/internalSetup/events/interactionCreate/modalSubmitHandler';
import { isPanelView } from '../../src/bot/internalSetup/fleet/panelLive';
import { registerPanelButtonHandler } from '../../src/bot/internalSetup/utils/panel/panelButtonHandler';
import { registerPanelDropdownHandler } from '../../src/bot/internalSetup/utils/panel/panelDropdownHandler';
import { registerPanelModalHandler } from '../../src/bot/internalSetup/utils/panel/panelModalHandler';
import * as storage from '../../src/bot/internalSetup/utils/panel/persistentPanelStorage';
import { PanelWebUIAdapter } from '../../src/bot/internalSetup/utils/panel/panelWebUIAdapter';
import { PanelManager } from '../../src/bot/internalSetup/utils/panelManager';
import { validatePlugin } from '../../src/bot/modules/plugin-runtime/engine/validate';
import { formModalCustomId, listDropdownCustomId, panelButtonCustomId } from '../../src/bot/modules/plugin-runtime/engine/panels';
import { syncPanels } from '../../src/bot/modules/plugin-runtime/runtime/panels';
import { callbackType, EPHEMERAL, rawButton, rig, textOf, user, V2, type WireCall } from '../helpers/gateRig';

const GUILD = '333333333333333333';
const ROLE = '111111111111111111';
const KEY = 'plg-desk-desk';

const button = (id: string, actions: object[], more: object = {}) => ({ id, type: 'panelButton', panelId: 'desk', buttonId: id, actions, ...more });
function plugin(panel: object = {}, triggers: object[] = []) {
  const made = validatePlugin({
    formatVersion: 1, id: 'desk', name: 'Desk', description: '', enabled: true, variables: [], settings: [{ id: 'staff', type: 'roles', label: 'Staff' }],
    panels: [{ id: 'desk', name: 'Desk', description: '', access: { permission: 'none' }, ...panel }],
    triggers: [
      { id: 'open', type: 'panelOpened', panelId: 'desk', actions: [{ type: 'showPage', content: 'Welcome' }] },
      button('page', [{ type: 'showPage', content: 'Second page' }, { type: 'notify', kind: 'info', text: 'Turned' }]),
      button('notice', [{ type: 'notify', kind: 'success', text: 'Thanks', title: 'Sent' }]),
      button('wait', [{ type: 'cooldown', name: 'daily', duration: '1h', per: 'member' }, { type: 'showPage', content: 'Claimed' }]),
      button('waitown', [{ type: 'cooldown', name: 'daily', duration: '1h', per: 'member', else: [{ type: 'notify', kind: 'info', text: 'Tomorrow' }] }]),
      button('waitreply', [{ type: 'cooldown', name: 'daily', duration: '1h', per: 'member', else: [{ type: 'reply', ephemeral: true, content: 'Later' }] }]),
      button('waitstop', [{ type: 'cooldown', name: 'daily', duration: '1h', per: 'member', else: [{ type: 'log', text: 'early' }, { type: 'stop' }] }]),
      button('staff', [{ type: 'showPage', content: 'Staff only' }], { access: { roles: [ROLE], deny: 'For staff.' } }),
      button('bye', [{ type: 'notify', kind: 'success', text: 'All done' }, { type: 'closePanel' }]),
      button('broken', [{ type: 'showForm', formId: 'gone' }]),
      { id: 'send', type: 'form', formId: 'send', title: 'Send', fields: [{ id: 'a', label: 'A', required: false }], actions: [{ type: 'returnForm', problem: 'Too short.' }] },
      ...triggers,
    ],
  });
  return made.plugin as any;
}

const member = (roles: string[]) => ({
  displayName: 'M', displayAvatarURL: () => '', permissions: { has: () => true }, roles: { cache: new Map(roles.map(r => [r, {}])) },
});
let roles: string[] = [];
let live: any[] = [];
let originalSend: typeof process.send;

beforeEach(() => {
  for (const level of ['log', 'warn', 'error'] as const) vi.spyOn(console, level).mockImplementation(() => undefined);
  state.plugins = [plugin()];
  state.waits.clear();
  roles = [];
  live = [];
  originalSend = process.send;
  process.send = ((message: any, ...rest: unknown[]) => {
    if (message?.type === 'panel:live_update') { live.push(message.data); return true; }
    return originalSend ? (originalSend as (...a: unknown[]) => boolean).call(process, message, ...rest) : true;
  }) as typeof process.send;
});
afterEach(() => {
  process.send = originalSend;
  vi.restoreAllMocks();
});

const guild = () => ({
  id: GUILD, name: 'Server', memberCount: 2, iconURL: () => null, available: true, ownerId: '1',
  channels: { cache: new Map() }, roles: { cache: new Map() },
  members: { cache: new Map(), me: null, fetch: async () => member(roles) },
});

/** Presses that a viewer named `who` makes in the web panel; each gives the answer, its live update included. */
function web(who = 'web-ui-owner') {
  const client: any = {
    guilds: { cache: new Map([[GUILD, guild()]]), fetch: async () => guild() }, users: { cache: new Map(), fetch: async () => undefined },
    user: { id: '1', username: 'Bot', displayAvatarURL: () => '' }, ws: { ping: 1 },
  };
  const panels = new Map<string, any>();
  client.panelManager = { registerPanel: (p: any) => panels.set(p.id, p), unregisterPanel: (id: string) => panels.delete(id) };
  syncPanels(client);
  const adapter = new PanelWebUIAdapter(client, panels, {} as never);
  return {
    panel: panels.get(KEY),
    open: () => adapter.executePanelForWebUI(KEY, who, GUILD),
    press: (id: string, value?: string) => adapter.handleWebUIButton(KEY, panelButtonCustomId(KEY, id, value), who, GUILD),
    pick: () => adapter.handleWebUIDropdown(KEY, ['0'], who, GUILD, listDropdownCustomId(KEY, 0)),
    submit: (form = 'send') => adapter.handleWebUIModal(KEY, formModalCustomId(KEY, form).split('_modal_')[1], { a: 'x' }, who, GUILD),
  };
}

const alone = (type: string, message: string, title?: string) => ({ success: true, data: { panelUnchanged: true, notification: { type, message, title } } });
const FAILED = 'This panel ran into a problem. The bot owner can see why in Plugin Studio.';

describe('NB144: a press in the web panel', () => {
  it('that puts a page on the panel is still shown to every viewer', async () => {
    const answer: any = await web().press('page');
    expect(JSON.stringify(answer.data)).toContain('Second page');
    expect(answer.data.notification.message).toBe('Turned');
    expect(answer.liveUpdate.response).toBe(answer.data);
  });

  it('that gives only a notice sends the notice to the presser and changes no view', async () => {
    expect(await web().press('notice')).toEqual(alone('success', 'Thanks', 'Sent'));
  });

  it('that closes the panel sends the presser back to the list with its notice', async () => {
    expect(await web().press('bye')).toEqual({ success: true, data: { returnToPanelList: true, notification: { type: 'success', message: 'All done' } } });
  });

  it('that must wait tells the presser how long, whatever the plugin shows meanwhile', async () => {
    const at = web();
    expect(JSON.stringify(await at.press('wait'))).toContain('Claimed');
    expect(await at.press('wait')).toEqual(alone('warning', expect.stringMatching(/^You can use this again in (1 hour|59 minutes.*)\.$/) as never));
    expect(await at.press('waitown')).toEqual(alone('info', 'Tomorrow'));
    expect(await at.press('waitreply')).toEqual(alone('warning', expect.stringContaining('You can use this again in') as never));
    expect(await at.press('waitstop')).toEqual(alone('warning', expect.stringContaining('You can use this again in') as never));
  });

  it('that must wait after the run drew a page or gave a notice still tells the presser how long', async () => {
    const wait = { type: 'cooldown', name: 'late', duration: '1h', per: 'member' };
    state.plugins = [plugin({}, [
      button('pagewait', [{ type: 'showPage', content: 'Your reward' }, wait]),
      button('noticewait', [{ type: 'notify', kind: 'info', text: 'Checking' }, wait]),
    ])];
    const at = web();
    expect((await at.press('pagewait') as any).data.notification).toBeUndefined();
    const left = expect.stringMatching(/^You can use this again in (1 hour|59 minutes.*)\.$/);
    const again: any = await at.press('pagewait');
    expect(JSON.stringify(again.liveUpdate.response)).toContain('Your reward');
    expect(again.data.notification).toMatchObject({ type: 'warning', message: left });
    expect(await at.press('noticewait')).toEqual(alone('warning', left as never));
  });

  it('by a member without the button\'s role is refused to that member', async () => {
    expect(await web().press('staff')).toEqual(alone('warning', 'For staff.'));
  });

  it('by a member without the panel\'s role is refused to that member, and goes on for one who holds it', async () => {
    state.plugins = [plugin({ access: { permission: 'none', roles: [ROLE], rolesSetting: 'staff' } })];
    const at = web('42');
    const refused = alone('error', 'You need one of the roles this panel is for to open it.');
    expect(await at.press('page')).toEqual(refused);
    expect(await at.submit()).toEqual(refused);
    expect(await at.pick()).toEqual(refused);
    roles = [ROLE];
    expect((await at.press('page') as any).liveUpdate).toBeDefined();
  });

  it('whose run fails, and a form that goes back or is not active, are told to the presser', async () => {
    const at = web();
    expect(await at.press('broken')).toEqual(alone('error', FAILED));
    expect((await at.submit()).data).toMatchObject({ panelUnchanged: true, notification: { type: 'warning', title: 'Please check your answers' } });
    expect(await at.submit('gone')).toEqual(alone('error', 'This form is not active right now.'));
  });

  it('on a plugin that was turned off changes the panel for every viewer', async () => {
    const at = web();
    state.plugins[0].enabled = false;
    const answer: any = await at.press('page');
    expect(JSON.stringify(answer.liveUpdate.response)).toContain('This panel is not available right now');
  });

  it('opening the panel shows the refusal, since the member has no panel yet', async () => {
    state.plugins = [plugin({ access: { permission: 'none', roles: [ROLE], rolesSetting: 'staff' } })];
    const answer: any = await web('42').open();
    expect(JSON.stringify(answer.data)).toContain('You need one of the roles');
    expect(answer.data.notification).toBeUndefined();
  });

  it('an answer that leaves the panel is no view for the other machines\' web panels', () => {
    expect(isPanelView({ panelUnchanged: true, notification: {} })).toBe(false);
    expect(isPanelView({ content: 'View' })).toBe(true);
  });
});

let ids = 0;
/** One member at one message of the panel in Discord: each press gives the calls it sent. */
function discord(flags: number, memberRoles: string[] = []) {
  const { client, wire, emit } = rig();
  Object.assign(client, { buttonHandlers: new Map(), dropdownHandlers: new Map(), modalHandlers: new Map() });
  const g = guild();
  const own = member(memberRoles);
  client.guilds.cache.set(GUILD, { ...g, members: { ...g.members, _add: () => own } } as never);
  const manager = new PanelManager(client);
  syncPanels(client);
  const panels = client.panels;
  registerPanelButtonHandler(client, (c, id) => manager.handleButtonInteraction(c, id), panels);
  registerPanelDropdownHandler(client, (c, values, id) => manager.handleDropdownInteraction(c, values, id), panels);
  registerPanelModalHandler(client, (c, id) => manager.handleModalInteraction(c, id), panels);
  const send = async (type: InteractionType, data: object, event: unknown, fromMessage = true): Promise<WireCall[]> => {
    const from = wire.length;
    const { message, ...raw } = rawButton(`op-${++ids}`, V2 | flags);
    const { error } = await emit({ ...raw, ...(fromMessage ? { message } : {}), guild_id: GUILD, member: { user, roles: memberRoles, permissions: '0' }, type, data }, i => (event as any)(client, i));
    expect(error).toBeUndefined();
    return wire.slice(from);
  };
  /** Opens the panel from one of its own buttons, as the panel system does, in a channel whose sends are recorded. */
  const open = async (post: unknown): Promise<any> => {
    client.channels.cache.set('600', { id: '600', send: post, isTextBased: () => true, messages: { _add: (m: any) => m } } as never);
    let answer: any;
    const { error } = await emit({ ...rawButton(`op-${++ids}`, V2), channel: { id: '600' }, guild_id: GUILD, member: { user, roles: memberRoles, permissions: '0' }, data: { custom_id: panelButtonCustomId(KEY, 'x'), component_type: ComponentType.Button } },
      async i => { answer = await manager.handlePanelInteraction({ client, interaction: i, panelId: KEY, userId: user.id, guildId: GUILD, accessMethod: 'guild_panel' }); });
    expect(error).toBeUndefined();
    return answer;
  };
  return {
    manager,
    open,
    press: (id: string) => send(InteractionType.MessageComponent, { custom_id: panelButtonCustomId(KEY, id), component_type: ComponentType.Button }, buttonEvent),
    pick: () => send(InteractionType.MessageComponent, { custom_id: listDropdownCustomId(KEY, 0), component_type: ComponentType.StringSelect, values: ['0'] }, dropdownEvent),
    submit: (form = 'send', fromMessage = true) => send(InteractionType.ModalSubmit, { custom_id: formModalCustomId(KEY, form), components: [{ type: ComponentType.ActionRow, components: [{ type: ComponentType.TextInput, custom_id: 'a', value: 'x' }] }] }, modalEvent, fromMessage),
  };
}

/** The press is acknowledged and the presser alone reads the text; no message is edited. */
function expectOnlyTold(calls: WireCall[], text: string) {
  expect(calls.map(c => [c.method, callbackType(c)])).toEqual([['post', InteractionResponseType.DeferredMessageUpdate], ['post', undefined]]);
  expect(textOf(calls[1])).toContain(text);
  expect(calls[1].body.flags & EPHEMERAL).toBe(EPHEMERAL);
}

describe('NB144: a press in Discord', () => {
  it.each([['a panel of the member\'s own', false], ['a panel posted for everyone', true]])('on %s: a refusal and a failed run are told, and the message stays', async (_label, persistent) => {
    const stored = vi.spyOn(storage, 'getPersistentPanel');
    state.plugins = [plugin({ persistent })];
    const at = discord(persistent ? 0 : EPHEMERAL);
    expectOnlyTold(await at.press('staff'), 'For staff.');
    expectOnlyTold(await at.press('broken'), FAILED);
    expectOnlyTold(await at.press('notice'), 'Thanks');
    expectOnlyTold(await at.submit(), 'Please check your answers');
    state.plugins = [plugin({ persistent, access: { permission: 'none', rolesSetting: 'staff', roles: [ROLE] } })];
    expectOnlyTold(await at.pick(), 'You need one of the roles');
    expect(stored).not.toHaveBeenCalled();
  });

  it.each([['of the member\'s own', false], ['posted for everyone', true]])('on a panel %s with fixed roles: the panel system\'s refusal is told, and the message stays', async (_label, persistent) => {
    state.plugins = [plugin({ persistent, access: { permission: 'none', roles: [ROLE] } })];
    const at = discord(persistent ? 0 : EPHEMERAL);
    for (const calls of [await at.press('page'), await at.pick(), await at.submit()]) expectOnlyTold(calls, '\u274C **Access Denied**\nYou do not have permission to use this panel.');
  });

  it("whose pop-up came from a command, with no message to keep, gets the panel system's refusal as the reply", async () => {
    state.plugins = [plugin({ access: { permission: 'none', roles: [ROLE] } })];
    const calls = await discord(EPHEMERAL).submit('send', false);
    expect(calls.map(callbackType)).toEqual([InteractionResponseType.ChannelMessageWithSource]);
    const reply = JSON.stringify(calls[0].body);
    expect(reply).toContain('\u274C Access Denied');
    expect(reply).toContain('You do not have permission to use this panel.');
  });

  it('whose text is longer than a plain message holds reaches the presser whole', async () => {
    const long = `${'x'.repeat(1990)} the end.`;
    const title = 'T'.repeat(256);
    state.plugins = [plugin({}, [
      button('long', [{ type: 'notify', kind: 'info', text: long, title }]),
      { id: 'longform', type: 'form', formId: 'longform', title: 'Send', fields: [{ id: 'a', label: 'A', required: false }], actions: [{ type: 'returnForm', problem: long }] },
    ])];
    const at = discord(EPHEMERAL);
    for (const [calls, parts] of [[await at.press('long'), [title, long]], [await at.submit('longform'), ['Please check your answers', long, 'Open the form again to fix your answers.']]] as const) {
      expect(calls.map(c => [c.method, callbackType(c)])).toEqual([['post', InteractionResponseType.DeferredMessageUpdate], ['post', undefined]]);
      const { body } = calls[1];
      expect((body.content ?? '').length).toBeLessThanOrEqual(2000);
      expect(body.flags & (EPHEMERAL | V2)).toBe(EPHEMERAL | V2);
      expect(body.components).toHaveLength(1);
      expect(body.components[0].type).toBe(ComponentType.TextDisplay);
      expect(body.components[0].content.length).toBeLessThanOrEqual(4000);
      for (const part of parts) expect(body.components[0].content).toContain(part);
    }
  });

  it('NB167: that sends a form holding the Close the panel block tells its notice and deletes the panel', async () => {
    state.plugins = [plugin({}, [{
      id: 'last', type: 'form', formId: 'last', title: 'Last', fields: [{ id: 'a', label: 'A', required: false }],
      actions: [{ type: 'notify', kind: 'success', text: 'All done' }, { type: 'closePanel' }],
    }])];
    const calls = await discord(EPHEMERAL).submit('last');
    expect(calls.map(c => [c.method, callbackType(c)])).toEqual([['post', InteractionResponseType.DeferredMessageUpdate], ['post', undefined], ['delete', undefined]]);
    expect(textOf(calls[1])).toContain('All done');
  });

  it('that puts a page on the member\'s own panel still edits it', async () => {
    const calls = await discord(EPHEMERAL).press('page');
    expect(calls.map(c => c.method)).toEqual(['post', 'patch', 'post']);
    expect(JSON.stringify(calls[1].body)).toContain('Second page');
  });

  it('a page put on a panel posted for everyone still reaches its message', async () => {
    const stored = vi.spyOn(storage, 'getPersistentPanel').mockResolvedValue(null as never);
    state.plugins = [plugin({ persistent: true })];
    await discord(0).press('page');
    expect(stored).toHaveBeenCalled();
  });
});

describe('NB144: opening a panel that is posted for everyone', () => {
  const closed = { persistent: true, access: { permission: 'none', roles: [ROLE], rolesSetting: 'staff' } };
  const contextOf = (send: unknown) => ({
    channel: { send, isTextBased: () => true }, guild: guild(), guildId: GUILD, user: { id: '42' }, member: {}, message: { id: '500' }, customId: `panel_${KEY}_x`,
  });

  it('through the panel system posts the panel for one who may open it, and nothing for one who may not', async () => {
    state.plugins = [plugin(closed)];
    const send = vi.fn(async () => null);
    const at = discord(0);
    expect(JSON.stringify(await at.open(send))).toContain('You need one of the roles');
    expect(send).not.toHaveBeenCalled();
    roles = [ROLE];
    expect(JSON.stringify(await at.open(send))).toContain('Welcome');
    expect(send).toHaveBeenCalledTimes(1);
  });

  /** A shared panel whose opening runs these actions. */
  const opening = (actions: object[]) => validatePlugin({ ...plugin({ persistent: true }), triggers: [{ id: 'open', type: 'panelOpened', panelId: 'desk', actions }] }).plugin as any;

  it('whose opening gives only a notice posts the panel with that text', async () => {
    state.plugins = [opening([{ type: 'notify', kind: 'info', text: 'Closed today' }])];
    const send = vi.fn(async (_message: any) => null);
    await discord(0).open(send);
    expect(send).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(send.mock.calls[0][0].components)).toContain('Closed today');
  });

  it('whose opening must wait for one member posts nothing and tells that member how long', async () => {
    state.plugins = [opening([{ type: 'cooldown', name: 'open', duration: '1h', per: 'member' }, { type: 'showPage', content: 'Welcome' }])];
    const send = vi.fn(async () => null);
    const at = discord(0);
    expect(JSON.stringify(await at.open(send))).toContain('Welcome');
    expect(JSON.stringify(await at.open(send))).toContain('You can use this again in');
    expect(send).toHaveBeenCalledTimes(1);
  });

  it('is what posts it: a panel of the member\'s own is shown to the member and posted to no channel', async () => {
    const send = vi.fn(async () => null);
    expect(JSON.stringify(await discord(EPHEMERAL).open(send))).toContain('Welcome');
    expect(send).not.toHaveBeenCalled();
  });

  it('by a member it refuses posts nothing: the member alone gets the refusal', async () => {
    state.plugins = [plugin(closed)];
    const { manager } = discord(0);
    const { handlePersistentWarningButton } = await import('../../src/bot/internalSetup/utils/panel/persistentPanelWarning');
    const panelManager = await import('../../src/bot/internalSetup/utils/panelManager');
    panelManager.getPanelManager(manager.getClient()).registerPanel(manager.getPanel(KEY)!);
    const send = vi.fn();
    const editReply = vi.fn(async (_answer: any) => undefined);
    await handlePersistentWarningButton({ ...contextOf(send), client: manager.getClient(), deferUpdate: async () => undefined, editReply, deleteReply: async () => undefined } as never, KEY);
    expect(send).not.toHaveBeenCalled();
    expect(editReply).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(editReply.mock.calls[0][0].components)).toContain('You need one of the roles');
  });
});
