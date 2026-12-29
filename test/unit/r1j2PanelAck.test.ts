import { ActionRowBuilder, ComponentType, DiscordAPIError, InteractionResponseType, ModalBuilder, TextInputBuilder, TextInputStyle, type Client } from 'discord.js';
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest';
vi.mock('../../src/bot/internalSetup/utils/dataManager', async orig => (await import('../helpers/longConfirm')).longConfirm(await orig<any>()));

import { answerWrites, truthText } from '../../src/bot/internalSetup/utils/dataBackends/replyGate';
import { saveData, saveDataOutcome } from '../../src/bot/internalSetup/utils/dataManager';
import buttonEvent from '../../src/bot/internalSetup/events/interactionCreate/buttonHandler';
import dropdownEvent from '../../src/bot/internalSetup/events/interactionCreate/dropdownHandler';
import modalEvent from '../../src/bot/internalSetup/events/interactionCreate/modalSubmitHandler';
import { registerPanelButtonHandler } from '../../src/bot/internalSetup/utils/panel/panelButtonHandler';
import { registerPanelDropdownHandler } from '../../src/bot/internalSetup/utils/panel/panelDropdownHandler';
import { registerPanelModalHandler } from '../../src/bot/internalSetup/utils/panel/panelModalHandler';
import { handlerName, parseButtonCustomId, parseDropdownCustomId, parseModalCustomId } from '../../src/bot/internalSetup/utils/panel/panelCustomIds';
import { PanelManager } from '../../src/bot/internalSetup/utils/panelManager';
import type { PanelContext, PanelOptions, PanelResponse } from '../../src/bot/types/panelTypes';
import { callbackType, EPHEMERAL, notReadyGuild, rawButton, rawModal, rig, storeGuild, textOf } from '../helpers/gateRig';
import { fakeClock } from '../helpers/readinessRig';

// R13-J9 (notes/BT.md, "R1-J2 design sheet (L0): final, after the re-read", and review round 1's D8): the panel
// button, dropdown and modal handlers acknowledge at the interaction's emit plus 2.5 s, the window they had before the
// hold, with the reply gate's rule for the kind, so a slow handler never meets "This interaction failed" and never
// sends a second acknowledgement.

const LATE_MODAL = 'This took too long to open its form; please try again.';

let warn: MockInstance;
let error: MockInstance;
beforeEach(() => {
  warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
  vi.spyOn(console, 'log').mockImplementation(() => undefined);
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
let ids = 0;
const nextId = () => `ack-${++ids}`;

function panelClient() {
  const r = rig();
  const client = r.client as Client & Record<string, unknown>;
  client.buttonHandlers = new Map();
  client.dropdownHandlers = new Map();
  client.modalHandlers = new Map();
  return r;
}
const button = () => ({ ...rawButton(nextId()), data: { custom_id: 'panel_p_btn_go', component_type: ComponentType.Button } });
const select = () => ({ ...rawButton(nextId()), data: { custom_id: 'panel_p_dropdown_d', component_type: ComponentType.StringSelect, values: ['a'] } });
const modal = (fromMessage: boolean) => ({ ...rawModal(nextId(), fromMessage), data: { custom_id: 'panel_p_modal_m', components: [] } });
const form = () => new ModalBuilder().setCustomId('panel_p_modal_f').setTitle('Form').addComponents(
  new ActionRowBuilder<TextInputBuilder>().addComponents(new TextInputBuilder().setCustomId('t').setLabel('T').setStyle(TextInputStyle.Short)),
);

describe('NB137: the log lines of a press', () => {
  const ID = '123456789012345678';
  const said = () => [warn, error, console.log as unknown as MockInstance].flatMap(spy => spy.mock.calls.map(call => String(call[0])));
  const raws: Record<string, () => any> = {
    button: () => ({ ...button(), data: { custom_id: `panel_p_btn_view_${ID}`, component_type: ComponentType.Button } }),
    dropdown: () => ({ ...select(), data: { custom_id: `panel_p_dropdown_view_${ID}`, component_type: ComponentType.StringSelect, values: [ID] } }),
    modal: () => ({ ...modal(true), data: { custom_id: `panel_p_modal_view_${ID}`, components: [] } }),
  };
  const HANDLERS = {
    button: ['PanelButtonHandler', registerPanelButtonHandler, buttonEvent], dropdown: ['PanelDropdownHandler', registerPanelDropdownHandler, dropdownEvent],
    modal: ['PanelModalHandler', registerPanelModalHandler, modalEvent],
  } as const;
  const panels = new Map([['p', { id: 'p', _moduleName: 'mod' }]]);

  it.each([
    ['button', async () => ({ content: 'View' }), 'Button handled successfully: '], ['button', async () => null, 'No response from button handler: '],
    ['button', async () => { throw new Error('broken'); }, 'Error handling button '], ['button', async () => ({ modal: form() }), 'Modal shown for button: '],
    ['dropdown', async () => ({ content: 'View' }), 'Dropdown handled successfully: '], ['dropdown', async () => { throw new Error('broken'); }, 'Error handling dropdown '],
    ['dropdown', async () => null, 'No response from dropdown handler: '], ['modal', async () => null, 'No response from modal handler: '],
    ['modal', async () => ({ content: 'View' }), 'Modal handled successfully: '], ['modal', async () => { throw new Error('broken'); }, 'Error handling modal '],
  ] as Array<[keyof typeof HANDLERS, () => Promise<any>, string]>)('a %s: panel, handler and module are named, and no id is (%#)', async (kind, handler, end) => {
    const { client, emit } = panelClient();
    const [tag, register, event] = HANDLERS[kind];
    (register as any)(client, handler, panels);
    await emit(raws[kind](), i => (event as any)(client, i));
    const lines = said().filter(line => line.startsWith(`[${tag}]`));
    expect(lines.some(line => line.startsWith(`[${tag}] Handling ${kind}: p/view (module mod)`))).toBe(true);
    expect(lines.some(line => line.startsWith(`[${tag}] ${end}p/view (module mod)`))).toBe(true);
    expect(said().join('\n')).not.toContain(ID);
  });

  it('an id out of the panel format is logged without what follows its first word', () => {
    for (const parse of [parseButtonCustomId, parseDropdownCustomId, parseModalCustomId]) {
      expect(parse(`view_${ID}`)).toBeNull();
      expect(parse(`panel_p_x_${ID}`)).toBeNull();
    }
    expect(said()).toEqual([
      '[PanelButtonHandler] Invalid panel button format: view', "[PanelButtonHandler] No 'btn' found or no button ID after 'btn'",
      '[PanelDropdownHandler] Invalid panel dropdown format: view', "[PanelDropdownHandler] No 'dropdown' found or no dropdown ID after 'dropdown'",
      '[PanelModalHandler] Invalid panel modal format: view', "[PanelModalHandler] No 'modal' found or no modal ID after 'modal'",
    ]);
  });

  it.each([
    ['persistent_warning_cancel', 'cancel', ['post', 'delete'], undefined],
    [`persistent_warning_x_${ID}`, 'the id is malformed', ['post'], 'The interaction id is malformed.'],
    ['persistent_warning_dn_gone', 'gone', ['post'], 'No panel registered for id `gone`.'],
  ] as const)('a press of %s on the warning before a shared panel is logged as %s and answered', async (id, name, methods, text) => {
    const { client, wire, emit } = panelClient();
    registerPanelButtonHandler(client, async () => null, panels);
    expect((await emit({ ...button(), data: { custom_id: id, component_type: ComponentType.Button } }, i => buttonEvent(client, i))).error).toBeUndefined();
    expect(said().filter(line => line.includes('Handling persistent warning button'))).toEqual([`[PanelButtonHandler] Handling persistent warning button: ${name}`]);
    expect(wire.map(c => c.method)).toEqual(methods);
    if (text) expect(JSON.stringify(wire[0].body)).toContain(text);
  });

  it.each([
    ['button that closes its panel', 'button', { closePanel: true }, 'callback'], ['button', 'button', { content: 'View' }, 'patch'],
    ['dropdown', 'dropdown', { content: 'View' }, 'callback'], ['modal', 'modal', { content: 'View' }, 'patch'],
  ] as const)('a %s whose message to the member is refused by Discord says so in the log', async (_what, kind, answer, last) => {
    const { client, control, emit } = panelClient();
    const [tag, register, event] = HANDLERS[kind];
    (register as any)(client, async () => ({ ...answer, notification: { type: 'info', message: 'Told' } }), panels);
    const refused = new DiscordAPIError({ code: 50035, message: 'Invalid Form Body' }, 50035, 400, 'POST', '/webhooks', {});
    control.onSend = call => { if (last === 'patch' ? call.method === 'patch' : call.route.includes('/callback')) control.failNext = refused; };
    await emit(raws[kind](), i => (event as any)(client, i));
    expect(error.mock.calls).toEqual([[`[${tag}] Failed to send notification:`, refused]]);
  });

  it('a message of exactly the 2000 characters a plain message holds is sent as one', async () => {
    const { client, wire, emit } = panelClient();
    const text = `\u2139\uFE0F ${'x'.repeat(1997)}`;
    expect(text).toHaveLength(2000);
    registerPanelButtonHandler(client, async () => ({ content: 'View', notification: { type: 'info', message: 'x'.repeat(1997) } }) as never, panels);
    await emit(button(), i => buttonEvent(client, i));
    expect(wire[wire.length - 1].body.content).toBe(text);
  });

  it.each([['view_1', 'view'], ['editX3QZ_n_mod_cat', 'edit'], [ID, 'unnamed'], ['_x', 'unnamed'], ['addRole_1', 'addRole'], ['resetABCDEF012345_mod_cat', 'reset']])('%s is logged as %s', (id, name) => {
    expect(handlerName(id)).toBe(name);
  });

  it.each([
    ['confirm_leave_1', 'confirm_leave'], ['confirm_leave', 'confirm_leave'], ['confirm_leave_all_1', 'confirm_leave_all'],
    ['confirm_leaver_1', 'confirm'], ['confirm_john_1', 'confirm'],
  ])('%s of a panel that declares its names is logged as %s', (id, name) => {
    expect(handlerName(id, ['confirm_leave', 'confirm_leave_all'])).toBe(name);
  });

  it('a panel answer with a message edits the view and then tells the member', async () => {
    const { client, wire, emit } = panelClient();
    registerPanelButtonHandler(client, async () => ({ content: 'View', notification: { type: 'error', message: 'Save not applied' } }) as never, panels);
    await emit(button(), i => buttonEvent(client, i));
    expect(wire.map(textOf).filter(Boolean)).toEqual(['View', '\u274C Save not applied']);
    expect(wire[wire.length - 1].body.flags & EPHEMERAL).toBe(EPHEMERAL);
  });
});

describe('NB167: null and closePanel from each handler', () => {
  const NOTICE = { type: 'success', message: 'All done' } as const;
  const TOLD = '\u2705 All done';
  const { DeferredMessageUpdate: UPDATE, DeferredChannelMessageWithSource: THINKING, ChannelMessageWithSource: REPLY } = InteractionResponseType;
  const KINDS = {
    button: [registerPanelButtonHandler, buttonEvent, button, 'PanelButtonHandler'], menu: [registerPanelDropdownHandler, dropdownEvent, select, 'PanelDropdownHandler'],
    'pop-up': [registerPanelModalHandler, modalEvent, () => modal(true), 'PanelModalHandler'],
    'pop-up with no message': [registerPanelModalHandler, modalEvent, () => modal(false), 'PanelModalHandler'],
  } as const;
  type Kind = keyof typeof KINDS;
  const PRESSES = ['button', 'menu', 'pop-up'] as const;
  const COMMAND = 'pop-up with no message';
  const ORIGINAL = '/messages/%40original';

  /** One press whose handler answers so: every call as [method, callback type, text], a delete with what it deletes. */
  function press(kind: Kind, answer: (interaction: any) => Promise<any>) {
    const r = panelClient();
    const [register, event, raw] = KINDS[kind];
    (register as any)(r.client, (context: any) => answer(context.interaction), new Map());
    const done = r.emit(raw(), i => (event as any)(r.client, i));
    const calls = () => r.wire.map(c => (c.method === 'delete' ? ['delete', c.route.endsWith(ORIGINAL)] : [c.method, callbackType(c), textOf(c)]));
    return { ...r, done, calls };
  }

  it.each(PRESSES.flatMap(kind => [[kind, null], [kind, undefined]] as const))('a %s whose handler answers %s is acknowledged, and nothing is sent', async (kind, answer) => {
    const at = press(kind, async () => answer);
    expect((await at.done).error).toBeUndefined();
    expect(at.calls()).toEqual([['post', UPDATE, undefined]]);
    expect(error).not.toHaveBeenCalled();
  });

  it.each([...PRESSES, COMMAND] as const)('a %s whose handler replied itself and answers null gets nothing more', async kind => {
    const at = press(kind, async i => { await i.reply({ content: 'Mine', flags: EPHEMERAL }); return null; });
    await at.done;
    expect(at.calls()).toEqual([['post', REPLY, 'Mine']]);
    expect(error).not.toHaveBeenCalled();
  });

  it('null from a pop-up with no message leaves no reply behind', async () => {
    const at = press(COMMAND, async () => null);
    await at.done;
    expect(at.calls()).toEqual([['post', THINKING, undefined], ['delete', true]]);
    expect(at.wire[0].body.data.flags & EPHEMERAL).toBe(EPHEMERAL);
    expect(error).not.toHaveBeenCalled();
  });

  it('null from a slow pop-up with no message removes the reply the acknowledgement left, unless the handler filled it', async () => {
    fakeClock();
    for (const fills of [false, true]) {
      const at = press(COMMAND, async i => {
        await sleep(2800);
        if (fills) await i.editReply('Mine');
        return null;
      });
      await vi.advanceTimersByTimeAsync(3000);
      await at.done;
      expect(at.calls()).toEqual([['post', THINKING, undefined], fills ? ['patch', undefined, 'Mine'] : ['delete', true]]);
    }
  });

  it('null from a pop-up with no message keeps a reply the handler deferred itself', async () => {
    const at = press(COMMAND, async i => { await i.deferReply(); return null; });
    await at.done;
    expect(at.calls()).toEqual([['post', THINKING, undefined]]);
  });

  it('an empty reply that cannot be removed is logged, and the member is told no failure', async () => {
    const at = press(COMMAND, async () => null);
    const refused = new Error('no');
    at.control.onSend = () => { at.control.failNext = refused; };
    await at.done;
    expect(at.calls()).toEqual([['post', THINKING, undefined]]);
    expect(error.mock.calls).toEqual([['[PanelModalHandler] Failed to remove the empty reply:', refused]]);
  });

  it.each([...PRESSES, COMMAND] as const)('a %s whose handler answers null after a write that was not saved tells the member that once, and it stays', async kind => {
    for (const replies of [false, true]) {
      const at = press(kind, async i => {
        saveDataOutcome('x.json', notReadyGuild(), { v: 1 });
        if (replies) await i.reply({ content: 'Saved', flags: EPHEMERAL });
        return null;
      });
      expect((await at.done).error).toBeUndefined();
      expect(at.calls().map(call => call[2]).filter(Boolean)).toEqual([truthText('not-ready', false)]);
      const told = at.wire[at.wire.length - 1].body;
      expect((told.data ?? told).flags & EPHEMERAL).toBe(EPHEMERAL);
      expect(at.wire.some(c => c.method === 'delete')).toBe(false);
    }
    const lines = (console.log as unknown as MockInstance).mock.calls.map(call => String(call[0]));
    expect(lines.filter(line => line.startsWith(`[${KINDS[kind][3]}]`) && line.includes('ran, but its writes are not confirmed: '))).toHaveLength(2);
    expect(error.mock.calls.filter(call => String(call[0]).startsWith('[Panel'))).toEqual([]);
  });

  it.each([...PRESSES, COMMAND] as const)('a %s whose handler answers null waits for its write, and once it is saved nothing is shown', async kind => {
    fakeClock();
    const { store, options } = await storeGuild();
    store.holding = true;
    const at = press(kind, async () => { saveData('x.json', options, { v: 1 }); return null; });
    await vi.advanceTimersByTimeAsync(2600);
    expect(at.calls()).toEqual([['post', kind === COMMAND ? THINKING : UPDATE, undefined]]);
    store.release();
    await vi.advanceTimersByTimeAsync(1000);
    expect((await at.done).error).toBeUndefined();
    expect(at.calls()).toEqual(kind === COMMAND ? [['post', THINKING, undefined], ['delete', true]] : [['post', UPDATE, undefined]]);
    expect(error).not.toHaveBeenCalled();
  });

  it.each(PRESSES)('a %s that closes the panel tells its notice, then deletes the panel; a silent one only deletes it', async kind => {
    for (const silent of [false, true]) {
      const at = press(kind, async () => ({ closePanel: true, notification: { ...NOTICE, silent } }));
      await at.done;
      expect(at.calls()).toEqual([['post', UPDATE, undefined], ...(silent ? [] : [['post', undefined, TOLD]]), ['delete', true]]);
      if (!silent) expect(at.wire[1].body.flags & EPHEMERAL).toBe(EPHEMERAL);
    }
    expect(error).not.toHaveBeenCalled();
  });

  it('a pop-up with no message that closes has no panel to delete: its notice is the reply, and a silent one leaves none', async () => {
    for (const silent of [false, true]) {
      const at = press(COMMAND, async () => ({ closePanel: true, notification: { ...NOTICE, silent } }));
      await at.done;
      expect(at.calls()).toEqual([['post', THINKING, undefined], silent ? ['delete', true] : ['post', undefined, TOLD]]);
      expect(at.wire[0].body.data.flags & EPHEMERAL).toBe(EPHEMERAL);
    }
    expect(error).not.toHaveBeenCalled();
  });

  it.each(PRESSES)('a %s whose panel Discord does not delete says so in the log alone', async kind => {
    const at = press(kind, async () => ({ closePanel: true }));
    const refused = new Error('no');
    at.control.onSend = () => { at.control.failNext = refused; };
    await at.done;
    expect(at.calls()).toEqual([['post', UPDATE, undefined]]);
    expect(error.mock.calls).toEqual([[`[${KINDS[kind][3]}] Failed to delete panel:`, refused]]);
  });

  it.each(['menu', 'pop-up', COMMAND] as const)('a %s that closes with a write that was not saved tells that, and the panel stays', async kind => {
    for (const silent of [false, true]) {
      const at = press(kind, async () => {
        saveDataOutcome('x.json', notReadyGuild(), { v: 1 });
        return { closePanel: true, notification: { ...NOTICE, silent } };
      });
      await at.done;
      expect(at.calls().map(call => call[2]).filter(Boolean)).toEqual([truthText('not-ready', false)]);
      expect(at.wire.some(c => c.method === 'delete')).toBe(false);
    }
  });

  // The types on the left are part of the case: module code uses a menu's and a pop-up's result without a null check.
  it('the panel manager passes null on from each handler without an error', async () => {
    const nothing = null as unknown as PanelResponse;
    const own: PanelOptions = {
      id: 'own', name: 'Own', description: '', callback: async () => ({ content: 'View' }),
      handleButton: async () => null, handleDropdown: async () => nothing, handleModal: async () => nothing,
    };
    const manager = new PanelManager({} as Client);
    manager.registerPanel(own);
    const context: PanelContext = { client: {} as Client, interaction: null, panelId: 'own', userId: 'web-ui-owner', accessMethod: 'web_ui' };
    const fromMenu: PanelResponse = await own.handleDropdown!(context, ['a']);
    const fromPopUp: PanelResponse = await own.handleModal!(context, 'm');
    const menu: PanelResponse = await manager.handleDropdownInteraction(context, ['a']);
    const others = [await manager.handleButtonInteraction(context, 'go'), await manager.handleModalInteraction(context, 'm')];
    expect([fromMenu, fromPopUp, menu, ...others]).toEqual([null, null, null, null, null]);
    expect(error).not.toHaveBeenCalled();
  });
});

describe('the panel button', () => {
  it('a slow handler is acknowledged at the emit plus 2.5 s, then edits its view', async () => {
    fakeClock();
    const { client, wire, emit } = panelClient();
    registerPanelButtonHandler(client, async () => { await sleep(2800); return { content: 'View' } as never; }, new Map());
    const done = emit(button(), i => buttonEvent(client, i));
    await vi.advanceTimersByTimeAsync(2490);
    expect(wire).toEqual([]);
    await vi.advanceTimersByTimeAsync(20);
    expect(wire.map(callbackType)).toEqual([InteractionResponseType.DeferredMessageUpdate]);
    await vi.advanceTimersByTimeAsync(1000);
    expect((await done).error).toBeUndefined();
    expect(wire.map(c => [c.method, textOf(c)])).toEqual([['post', undefined], ['patch', 'View']]);
    expect(error).not.toHaveBeenCalled();
  });

  it('a handler that replied itself and runs past the deadline gets no acknowledgement on top', async () => {
    fakeClock();
    const { client, wire, emit } = panelClient();
    registerPanelButtonHandler(client, async context => {
      await (context.interaction as any).reply({ content: 'Working', flags: EPHEMERAL });
      await sleep(2500);
      return null;
    }, new Map());
    const done = emit(button(), i => buttonEvent(client, i));
    await vi.advanceTimersByTimeAsync(3000);
    expect((await done).error).toBeUndefined();
    expect(wire.map(c => [callbackType(c), textOf(c)])).toEqual([[InteractionResponseType.ChannelMessageWithSource, 'Working']]);
    expect(error).not.toHaveBeenCalled();
  });

  it('a modal returned before the deadline is shown', async () => {
    fakeClock();
    const { client, wire, emit } = panelClient();
    registerPanelButtonHandler(client, async () => { await sleep(1000); return { modal: form() } as never; }, new Map());
    const done = emit(button(), i => buttonEvent(client, i));
    await vi.advanceTimersByTimeAsync(1500);
    await done;
    expect(wire.map(callbackType)).toEqual([InteractionResponseType.Modal]);
  });

  it('a modal returned past the reply gate\'s ACK_MS but before the deadline is shown, as before the hold', async () => {
    fakeClock();
    const { client, wire, emit } = panelClient();
    registerPanelButtonHandler(client, async () => { await sleep(2200); return { modal: form() } as never; }, new Map());
    const done = emit(button(), i => buttonEvent(client, i));
    await vi.advanceTimersByTimeAsync(2400);
    await done;
    expect(wire.map(callbackType)).toEqual([InteractionResponseType.Modal]);
  });

  it('a modal returned after the deadline gets the follow-up, not silence', async () => {
    fakeClock();
    const { client, wire, emit } = panelClient();
    registerPanelButtonHandler(client, async () => { await sleep(2700); return { modal: form() } as never; }, new Map());
    const done = emit(button(), i => buttonEvent(client, i));
    await vi.advanceTimersByTimeAsync(3000);
    await done;
    expect(wire.map(callbackType)[0]).toBe(InteractionResponseType.DeferredMessageUpdate);
    expect(wire.slice(1).map(textOf)).toEqual([LATE_MODAL]);
    expect(wire[1].body.flags & EPHEMERAL).toBe(EPHEMERAL);
    expect(warn.mock.calls.map(c => String(c[0]))).toContain('[PanelButtonHandler] Cannot show modal after deferring for: p/go');
  });

  it('a late modal whose follow-up fails logs that the member could not be told, not an error', async () => {
    fakeClock();
    const { client, wire, control, emit } = panelClient();
    registerPanelButtonHandler(client, async () => { await sleep(2700); return { modal: form() } as never; }, new Map());
    const done = emit(button(), i => buttonEvent(client, i));
    setTimeout(() => {
      control.failNext = new DiscordAPIError({ code: 50035, message: 'Invalid Form Body' }, 50035, 400, 'POST', '/webhooks', {});
    }, 2600);
    await vi.advanceTimersByTimeAsync(3500);
    expect((await done).error).toBeUndefined();
    expect(wire.map(callbackType)).toEqual([InteractionResponseType.DeferredMessageUpdate]);
    expect(warn.mock.calls.map(c => String(c[0]))).toContain('[PanelButtonHandler] Could not tell the member the form came too late:');
    expect(error).not.toHaveBeenCalled();
  });

  it('a press held before its handler is acknowledged at the emit plus 2.5 s, not 2.5 s after the handler starts', async () => {
    fakeClock();
    const { client, wire, emit } = panelClient();
    registerPanelButtonHandler(client, async () => { await sleep(2000); return { content: 'View' } as never; }, new Map());
    const done = emit(button(), async i => { await sleep(1000); return buttonEvent(client, i); });
    await vi.advanceTimersByTimeAsync(2490);
    expect(wire).toEqual([]);
    await vi.advanceTimersByTimeAsync(20);
    expect(wire.map(callbackType)).toEqual([InteractionResponseType.DeferredMessageUpdate]);
    await vi.advanceTimersByTimeAsync(1000);
    expect((await done).error).toBeUndefined();
    expect(wire.map(c => [c.method, textOf(c)])).toEqual([['post', undefined], ['patch', 'View']]);
  });

  it('an acknowledgement refused for another reason is the handler\'s error, not "acknowledged too late"', async () => {
    fakeClock();
    const { client, control, emit } = panelClient();
    registerPanelButtonHandler(client, async () => { await sleep(2800); return { content: 'View' } as never; }, new Map());
    const done = emit(button(), i => buttonEvent(client, i));
    setTimeout(() => {
      control.failNext = new DiscordAPIError({ code: 50035, message: 'Invalid Form Body' }, 50035, 400, 'POST', '/callback', {});
    }, 2490);
    await vi.advanceTimersByTimeAsync(4000);
    await done;
    expect(error.mock.calls.map(c => String(c[0])).some(line => line.startsWith('[PanelButtonHandler] Error handling button'))).toBe(true);
    expect(warn.mock.calls.map(c => String(c[0])).some(line => line.includes('acknowledged too late'))).toBe(false);
  });

  it('an acknowledgement Discord answers as too late logs that the action ran, not an error', async () => {
    fakeClock();
    const { client, wire, control, emit } = panelClient();
    let acted = false;
    registerPanelButtonHandler(client, async () => { await sleep(2800); acted = true; return { content: 'View' } as never; }, new Map());
    const done = emit(button(), i => buttonEvent(client, i));
    setTimeout(() => {
      control.failNext = new DiscordAPIError({ code: 10062, message: 'Unknown interaction' }, 10062, 404, 'POST', '/callback', {});
    }, 2490);
    await vi.advanceTimersByTimeAsync(4000);
    await done;
    expect(acted).toBe(true);
    expect(wire).toEqual([]);
    expect(warn.mock.calls.map(c => String(c[0])).some(line => line.includes('acknowledged too late; the action ran'))).toBe(true);
    expect(error).not.toHaveBeenCalled();
  });

  for (const at of [2490, 2500, 2510]) {
    it(`the reply gate's own acknowledgement called at ${at} ms, beside the auto-defer at 2500, sends one acknowledgement`, async () => {
      fakeClock();
      const { client, wire, control, emit } = panelClient();
      const { store, options } = await storeGuild();
      store.holding = true;
      control.delayMs = 50;
      let answered: boolean | undefined;
      registerPanelButtonHandler(client, async context => {
        saveData('x.json', options, { v: 1 });
        await sleep(at);
        answered = await answerWrites(context.interaction);
        return { content: 'View' } as never;
      }, new Map());
      const done = emit(button(), i => buttonEvent(client, i));
      await vi.advanceTimersByTimeAsync(2600);
      expect(wire.map(callbackType)).toEqual([InteractionResponseType.DeferredMessageUpdate]);
      store.release();
      await vi.advanceTimersByTimeAsync(1000);
      expect((await done).error).toBeUndefined();
      expect(answered).toBe(true);
      expect(wire.filter(c => c.route.includes('/callback'))).toHaveLength(1);
      expect(error).not.toHaveBeenCalled();
    });
  }

  it('the auto-defer coming due while the reply gate\'s own acknowledgement is on the wire sends no second one', async () => {
    fakeClock();
    const { client, wire, control, emit } = panelClient();
    const { options } = await storeGuild();
    control.delayMs = 2600;
    let answered: boolean | undefined;
    registerPanelButtonHandler(client, async context => {
      saveData('x.json', options, { v: 1 });
      answered = await answerWrites(context.interaction);
      return { content: 'View' } as never;
    }, new Map());
    // The write lands at the flush debounce, so the gate acknowledges long before the deadline, and its call is still
    // out at 2500, when the auto-defer comes due.
    const done = emit(button(), i => buttonEvent(client, i));
    await vi.advanceTimersByTimeAsync(1500);
    expect(wire.map(callbackType)).toEqual([InteractionResponseType.DeferredMessageUpdate]);
    await vi.advanceTimersByTimeAsync(5000);
    expect((await done).error).toBeUndefined();
    expect(answered).toBe(true);
    expect(wire.filter(c => c.route.includes('/callback')).map(callbackType)).toEqual([InteractionResponseType.DeferredMessageUpdate]);
    expect(error).not.toHaveBeenCalled();
  });
});

describe('the panel dropdown', () => {
  it('a slow handler is acknowledged as an update at the deadline, then edits its view', async () => {
    fakeClock();
    const { client, wire, emit } = panelClient();
    registerPanelDropdownHandler(client, async () => { await sleep(2800); return { content: 'View' } as never; }, new Map());
    const done = emit(select(), i => dropdownEvent(client, i));
    await vi.advanceTimersByTimeAsync(2490);
    expect(wire).toEqual([]);
    await vi.advanceTimersByTimeAsync(20);
    expect(wire.map(callbackType)).toEqual([InteractionResponseType.DeferredMessageUpdate]);
    await vi.advanceTimersByTimeAsync(1000);
    await done;
    expect(wire.map(c => [c.method, textOf(c)])).toEqual([['post', undefined], ['patch', 'View']]);
  });

  it('a modal returned before the deadline is shown', async () => {
    fakeClock();
    const { client, wire, emit } = panelClient();
    registerPanelDropdownHandler(client, async () => { await sleep(500); return { modal: form() } as never; }, new Map());
    const done = emit(select(), i => dropdownEvent(client, i));
    await vi.advanceTimersByTimeAsync(1000);
    await done;
    expect(wire.map(callbackType)).toEqual([InteractionResponseType.Modal]);
    expect((console.log as unknown as MockInstance).mock.calls.map(c => String(c[0]))).toContain('[PanelDropdownHandler] Modal shown for dropdown: p/d');
  });

  it('a handler that acknowledged the press itself and answers its member alone gets no second acknowledgement', async () => {
    const { client, wire, emit } = panelClient();
    registerPanelDropdownHandler(client, async context => {
      await (context.interaction as any).deferUpdate();
      return { content: 'View', onlyPresser: { type: 'info', message: 'For you' } } as never;
    }, new Map());
    await emit(select(), i => dropdownEvent(client, i));
    expect(wire.map(c => [callbackType(c), textOf(c)])).toEqual([[InteractionResponseType.DeferredMessageUpdate, undefined], [undefined, '\u2139\uFE0F For you']]);
    expect(error).not.toHaveBeenCalled();
  });

  it('a modal returned after the deadline gets the follow-up, not a second response', async () => {
    fakeClock();
    const { client, wire, emit } = panelClient();
    registerPanelDropdownHandler(client, async () => { await sleep(2700); return { modal: form() } as never; }, new Map());
    const done = emit(select(), i => dropdownEvent(client, i));
    await vi.advanceTimersByTimeAsync(3000);
    await done;
    expect(wire.map(callbackType)[0]).toBe(InteractionResponseType.DeferredMessageUpdate);
    expect(wire.slice(1).map(textOf)).toEqual([LATE_MODAL]);
    expect(warn.mock.calls.map(c => String(c[0]))).toContain('[PanelDropdownHandler] Cannot show modal after deferring for: p/d');
    expect(error).not.toHaveBeenCalled();
  });

  it('an acknowledgement Discord answers as too late logs that the action ran', async () => {
    fakeClock();
    const { client, wire, control, emit } = panelClient();
    let acted = false;
    registerPanelDropdownHandler(client, async () => { await sleep(2800); acted = true; return { content: 'View' } as never; }, new Map());
    const done = emit(select(), i => dropdownEvent(client, i));
    setTimeout(() => {
      control.failNext = new DiscordAPIError({ code: 10062, message: 'Unknown interaction' }, 10062, 404, 'POST', '/callback', {});
    }, 2490);
    await vi.advanceTimersByTimeAsync(4000);
    await done;
    expect(acted).toBe(true);
    expect(wire).toEqual([]);
    expect(warn.mock.calls.map(c => String(c[0]))).toContain('[PanelDropdownHandler] p/d acknowledged too late; the action ran');
    expect(error).not.toHaveBeenCalled();
  });
});

describe('the panel modal', () => {
  it('one submitted from a message is acknowledged as an update at the deadline', async () => {
    fakeClock();
    const { client, wire, emit } = panelClient();
    registerPanelModalHandler(client, async () => { await sleep(2800); return { content: 'Done' } as never; }, new Map());
    const done = emit(modal(true), i => modalEvent(client, i));
    await vi.advanceTimersByTimeAsync(2490);
    expect(wire).toEqual([]);
    await vi.advanceTimersByTimeAsync(20);
    expect(wire.map(callbackType)).toEqual([InteractionResponseType.DeferredMessageUpdate]);
    await vi.advanceTimersByTimeAsync(1000);
    await done;
    expect(wire.map(c => c.method)).toEqual(['post', 'patch']);
  });

  it('one submitted from a slash command is acknowledged as an ephemeral reply, then edited', async () => {
    fakeClock();
    const { client, wire, emit } = panelClient();
    registerPanelModalHandler(client, async () => { await sleep(2800); return { content: 'Done' } as never; }, new Map());
    const done = emit(modal(false), i => modalEvent(client, i));
    await vi.advanceTimersByTimeAsync(2490);
    expect(wire).toEqual([]);
    await vi.advanceTimersByTimeAsync(20);
    expect(wire.map(callbackType)).toEqual([InteractionResponseType.DeferredChannelMessageWithSource]);
    expect(wire[0].body.data.flags & EPHEMERAL).toBe(EPHEMERAL);
    await vi.advanceTimersByTimeAsync(1000);
    await done;
    expect(wire.map(c => [c.method, textOf(c)])).toEqual([['post', undefined], ['patch', 'Done']]);
  });

  it('an acknowledgement Discord answers as too late logs that the action ran', async () => {
    fakeClock();
    const { client, wire, control, emit } = panelClient();
    let acted = false;
    registerPanelModalHandler(client, async () => { await sleep(2800); acted = true; return { content: 'Done' } as never; }, new Map());
    const done = emit(modal(true), i => modalEvent(client, i));
    setTimeout(() => {
      control.failNext = new DiscordAPIError({ code: 10062, message: 'Unknown interaction' }, 10062, 404, 'POST', '/callback', {});
    }, 2490);
    await vi.advanceTimersByTimeAsync(4000);
    await done;
    expect(acted).toBe(true);
    expect(wire).toEqual([]);
    expect(warn.mock.calls.map(c => String(c[0]))).toContain('[PanelModalHandler] p/m acknowledged too late; the action ran');
    expect(error).not.toHaveBeenCalled();
  });
});
