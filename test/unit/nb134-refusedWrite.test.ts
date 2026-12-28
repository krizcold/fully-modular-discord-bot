import { ComponentType, InteractionResponseType, InteractionType } from 'discord.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import buttonEvent from '../../src/bot/internalSetup/events/interactionCreate/buttonHandler';
import dropdownEvent from '../../src/bot/internalSetup/events/interactionCreate/dropdownHandler';
import modalEvent from '../../src/bot/internalSetup/events/interactionCreate/modalSubmitHandler';
import { truthText } from '../../src/bot/internalSetup/utils/dataBackends/replyGate';
import { loadData, saveData, saveDataOutcome } from '../../src/bot/internalSetup/utils/dataManager';
import { registerPanelButtonHandler } from '../../src/bot/internalSetup/utils/panel/panelButtonHandler';
import { registerPanelDropdownHandler } from '../../src/bot/internalSetup/utils/panel/panelDropdownHandler';
import { registerPanelModalHandler } from '../../src/bot/internalSetup/utils/panel/panelModalHandler';
import { registerSettingsSchema, unregisterSettingsSchema } from '../../src/bot/internalSetup/utils/settings/settingsDiscovery';
import { createSettingsPanel } from '../../src/bot/internalSetup/utils/settings/settingsPanelFactory';
import { freezeGuildWrites, unfreezeGuildWrites } from '../helpers/freezeGuild';
import { callbackType, EPHEMERAL, notReadyGuild, rawButton, rig, storeGuild, textOf, V2, type WireCall } from '../helpers/gateRig';

// NB134: a press in Discord whose write the data layer refuses, through the real reply gate and the panels' own Discord
// handlers. The calls to Discord are pinned in order: the press is acknowledged, the presser alone reads the reason, and
// the message with the panel, its buttons and its unsaved changes is not edited, whether others see it or not.

const MODULE = 'nb134mod';
const PANEL = `settings_${MODULE}`;
const schema: any = {
  id: 's', version: '1', name: 'Mod', scope: 'guild', sections: [{ id: 'main', name: 'Main', order: 0 }],
  settings: { n: { type: 'number', label: 'Count', section: 'main', order: 0, default: null }, t: { type: 'string', label: 'Title', section: 'main', order: 1, default: null } },
};
const MESSAGES = [['an ephemeral message', EPHEMERAL], ['a message others see', 0]] as const;

beforeEach(() => {
  for (const level of ['log', 'warn', 'error'] as const) vi.spyOn(console, level).mockImplementation(() => undefined);
  registerSettingsSchema(MODULE, schema);
});
afterEach(() => {
  unregisterSettingsSchema(MODULE);
  vi.restoreAllMocks();
});

let ids = 0;

/** One person at one panel message: each press and submit gives the calls it sent to Discord. */
function seat(flags: number, guildId: string, handlers: { id: string } & Record<string, any>) {
  const { client, wire, emit } = rig();
  Object.assign(client, { buttonHandlers: new Map(), dropdownHandlers: new Map(), modalHandlers: new Map() });
  const panels = new Map([[handlers.id, handlers]]);
  registerPanelButtonHandler(client, (context, id) => handlers.handleButton(context, id), panels);
  registerPanelDropdownHandler(client, (context, values, id) => handlers.handleDropdown(context, values, id), panels);
  registerPanelModalHandler(client, (context, id) => handlers.handleModal(context, id), panels);
  const send = async (type: InteractionType, data: object, event: unknown): Promise<WireCall[]> => {
    const from = wire.length;
    const { error } = await emit({ ...rawButton(`rw-${++ids}`, V2 | flags), guild_id: guildId, type, data }, i => (event as any)(client, i));
    expect(error).toBeUndefined();
    return wire.slice(from);
  };
  return {
    press: (id: string) => send(InteractionType.MessageComponent, { custom_id: `panel_${handlers.id}_btn_${id}`, component_type: ComponentType.Button }, buttonEvent),
    pick: (id: string) => send(InteractionType.MessageComponent, { custom_id: `panel_${handlers.id}_dropdown_${id}`, component_type: ComponentType.StringSelect, values: ['a'] }, dropdownEvent),
    submit: (customId: string, fields: Record<string, string>) => send(InteractionType.ModalSubmit, {
      custom_id: customId, components: Object.entries(fields).map(([custom_id, value]) => ({ type: ComponentType.ActionRow, components: [{ type: ComponentType.TextInput, custom_id, value }] })),
    }, modalEvent),
  };
}

const settingsSeat = (flags: number, guildId: string) => seat(flags, guildId,
  createSettingsPanel({ moduleInfo: { name: MODULE, displayName: 'Mod', category: 'cat', path: '', schema } as never, panelScope: 'guild' }) as never);
type Seat = ReturnType<typeof settingsSeat>;

const drawn = (calls: WireCall[]) => JSON.stringify(calls[calls.length - 1].body);
const change = async (at: Seat, key: string, value: string) => {
  const [opened] = await at.press(`edit_${key}_${MODULE}_cat`);
  expect(callbackType(opened)).toBe(InteractionResponseType.Modal);
  return at.submit(opened.body.data.custom_id, { value });
};

/** The calls of a press that was refused: the acknowledgement, then the reason for the presser alone, and no edit. */
function expectOnlyTold(calls: WireCall[], text: string) {
  expect(calls.map(c => [c.method, callbackType(c), textOf(c)])).toEqual([
    ['post', InteractionResponseType.DeferredMessageUpdate, undefined],
    ['post', undefined, text],
  ]);
  expect(calls[1].route).not.toContain('/messages');
  expect(calls[1].body.flags & EPHEMERAL).toBe(EPHEMERAL);
}

const optionsOf = (guildId: string) => ({ guildId, category: MODULE });
const savedIn = (guildId: string) => loadData<any>('settings.json', optionsOf(guildId), {});

describe.each(MESSAGES)('NB134: a refused write from a settings panel on %s', (_label, flags) => {
  it('Save: the reason is told, the panel stays, and the kept change is saved by the next press', async () => {
    const { guildId } = await storeGuild();
    const at = settingsSeat(flags, guildId);
    expect(drawn(await change(at, 'n', '7'))).toContain('7');
    freezeGuildWrites(guildId);
    expectOnlyTold(await at.press(`save_${MODULE}_cat`), truthText('frozen', false));
    unfreezeGuildWrites(guildId);
    const again = await at.press(`save_${MODULE}_cat`);
    expect(again.map(c => c.method)).toEqual(['post', 'patch']);
    expect(drawn(again)).toContain('Mod Settings');
    expect(savedIn(guildId)).toEqual({ n: 7 });
  });

  it('Reset All: the reason is told, the panel and its unsaved change stay, and nothing is deleted', async () => {
    const { guildId } = await storeGuild();
    const at = settingsSeat(flags, guildId);
    await change(at, 'n', '5');
    const panel = drawn(await at.press(`save_${MODULE}_cat`));
    const mark = /_btn_(reset[0-9A-F]{12})_/.exec(panel)![1];
    await change(at, 't', 'kept');
    const [opened] = await at.press(`${mark}_${MODULE}_cat`);
    freezeGuildWrites(guildId);
    expectOnlyTold(await at.submit(opened.body.data.custom_id, { confirm_text: 'RESET' }), truthText('frozen', false));
    unfreezeGuildWrites(guildId);
    expect(savedIn(guildId)).toEqual({ n: 5 });
    await at.press(`save_${MODULE}_cat`);
    expect(savedIn(guildId)).toEqual({ n: 5, t: 'kept' });
  });

  it('a refused Save does not lose the changes a newer saved value overtook: the next Save names them', async () => {
    const { guildId } = await storeGuild();
    const at = settingsSeat(flags, guildId);
    await change(at, 'n', '7');
    await change(at, 't', 'mine');
    saveData('settings.json', optionsOf(guildId), { n: 6 });
    freezeGuildWrites(guildId);
    expectOnlyTold(await at.press(`save_${MODULE}_cat`), truthText('frozen', false));
    unfreezeGuildWrites(guildId);
    const again = await at.press(`save_${MODULE}_cat`);
    expect(again.map(c => c.method)).toEqual(['post', 'patch', 'post']);
    expect(textOf(again[2])).toContain('Not saved: "Count".');
    expect(textOf(again[2])).toContain('"Count": 7');
    expect(savedIn(guildId)).toEqual({ n: 6, t: 'mine' });
  });
});

describe.each(MESSAGES)('NB134: any panel on %s', (_label, flags) => {
  const answers = {
    'with a message': { content: 'Done', notification: { type: 'success', message: 'Saved' } },
    'without one': { content: 'Done' },
  };
  it.each(Object.entries(answers))('a button and a pop-up whose write was refused tell the reason and leave the panel, for an answer %s', async (_name, answer) => {
    const refusing = async () => { saveDataOutcome('x.json', notReadyGuild(), { v: 1 }); return answer; };
    const at = seat(flags, '1', { id: 'p', handleButton: refusing, handleModal: refusing });
    expectOnlyTold(await at.press('go'), truthText('not-ready', false));
    expectOnlyTold(await at.submit('panel_p_modal_m', {}), truthText('not-ready', false));
  });

  it('a menu whose write was refused answers with the reason alone', async () => {
    const at = seat(flags, '1', { id: 'p', handleDropdown: async () => { saveDataOutcome('x.json', notReadyGuild(), { v: 1 }); return answers['with a message']; } });
    const calls = await at.pick('d');
    expect(calls.map(c => [c.method, callbackType(c), textOf(c)])).toEqual([['post', InteractionResponseType.ChannelMessageWithSource, truthText('not-ready', false)]]);
    expect(calls[0].body.data.flags & EPHEMERAL).toBe(EPHEMERAL);
  });

  it('a write the store took and could not commit is told the same way', async () => {
    const { store, options } = await storeGuild();
    store.mode = 'unavailable';
    const at = seat(flags, '1', { id: 'p', handleButton: async () => { saveData('x.json', options, { v: 1 }); return answers['without one']; } });
    expectOnlyTold(await at.press('go'), truthText('held', false));
  });
});

it('NB134: a refused press of a persistent panel is told once and is not logged as handled', async () => {
  const at = seat(0, '1', { id: 'p', persistent: true, handleButton: async () => { saveDataOutcome('x.json', notReadyGuild(), { v: 1 }); return { content: 'Done' }; } });
  expectOnlyTold(await at.press('go'), truthText('not-ready', false));
  const lines = vi.mocked(console.log).mock.calls.map(c => String(c[0])).filter(l => /Button ran, but|handled successfully/.test(l));
  expect(lines).toEqual([expect.stringContaining('Button ran, but its writes are not confirmed: ')]);
});

it.each([
  ['menu', 'PanelDropdownHandler] Dropdown', 'p/d', (at: Seat) => at.pick('d')], ['pop-up', 'PanelModalHandler] Modal', 'p/m', (at: Seat) => at.submit('panel_p_modal_m', {})],
] as const)('NB134: a %s whose write was refused is logged as not confirmed and not as handled', async (_kind, head, site, act) => {
  const refusing = async () => { saveDataOutcome('x.json', notReadyGuild(), { v: 1 }); return { content: 'Done', notification: { type: 'success', message: 'Saved' } }; };
  const calls = await act(seat(0, '1', { id: 'p', handleDropdown: refusing, handleModal: refusing }));
  expect(calls.map(textOf).filter(Boolean)).toEqual([truthText('not-ready', false)]);
  const lines = vi.mocked(console.log).mock.calls.map(c => String(c[0])).filter(l => /ran, but|handled successfully/.test(l));
  expect(lines).toEqual([`[${head} ran, but its writes are not confirmed: ${site}`]);
});

it("NB134: a menu's answer shows its view, then its message to the one who picked", async () => {
  const at = seat(0, '1', { id: 'p', handleDropdown: async () => ({ content: 'View', notification: { type: 'info', message: 'That record is gone' } }) });
  const calls = await at.pick('d');
  expect(calls.map(c => [callbackType(c), textOf(c)])).toEqual([[InteractionResponseType.UpdateMessage, 'View'], [undefined, '\u2139\uFE0F That record is gone']]);
  expect(calls[1].body.flags & EPHEMERAL).toBe(EPHEMERAL);
});
