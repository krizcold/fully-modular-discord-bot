import fs from 'fs';
import { ComponentType, InteractionResponseType, InteractionType } from 'discord.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import buttonEvent from '../../src/bot/internalSetup/events/interactionCreate/buttonHandler';
import modalEvent from '../../src/bot/internalSetup/events/interactionCreate/modalSubmitHandler';
import { _setConfirmWindowForTests, truthText } from '../../src/bot/internalSetup/utils/dataBackends/replyGate';
import { getWorkingSet } from '../../src/bot/internalSetup/utils/dataBackends/workingSet';
import * as dm from '../../src/bot/internalSetup/utils/dataManager';
import { runPanelAction } from '../../src/bot/internalSetup/utils/ipcPanelHandler';
import { registerPanelButtonHandler } from '../../src/bot/internalSetup/utils/panel/panelButtonHandler';
import { registerPanelModalHandler } from '../../src/bot/internalSetup/utils/panel/panelModalHandler';
import { PanelWebUIAdapter } from '../../src/bot/internalSetup/utils/panel/panelWebUIAdapter';
import { registerSettingsSchema, unregisterSettingsSchema } from '../../src/bot/internalSetup/utils/settings/settingsDiscovery';
import { createSettingsPanel } from '../../src/bot/internalSetup/utils/settings/settingsPanelFactory';
import { _resetRowQueue } from '../../src/bot/internalSetup/utils/sharedStore';
import { dataPath } from '../../src/utils/dataRoot';
import { setBackendKind } from '../helpers/backendKind';
import { tokenFor } from '../helpers/fakeStore';
import { callbackType, EPHEMERAL, rawButton, rig, storeGuild, textOf, tick, V2, type WireCall } from '../helpers/gateRig';
import { scriptedBackend } from '../helpers/scriptedPg';
import { sharedRows } from '../helpers/sharedRows';

// NB144 (2): a Save the storage accepts and refuses later keeps the member's changes in the panel, and the next Save
// sends them. The panel is pressed through the real Discord handlers and reply gate over a scripted store.

const MODULE = 'nb144mod';
const PANEL = `settings_${MODULE}`;
const schema: any = {
  id: 's', version: '1', name: 'Mod', scope: 'both', sections: [{ id: 'main', name: 'Main', order: 0 }],
  settings: { n: { type: 'number', label: 'Count', section: 'main', order: 0, default: null }, t: { type: 'string', label: 'Title', section: 'main', order: 1, default: null } },
};
const panelOf = (scope: 'guild' | 'system' = 'guild') => createSettingsPanel({ moduleInfo: { name: MODULE, displayName: 'Mod', category: 'cat', path: '', schema } as never, panelScope: scope });

beforeEach(() => {
  for (const level of ['log', 'warn', 'error'] as const) vi.spyOn(console, level).mockImplementation(() => undefined);
  registerSettingsSchema(MODULE, schema);
});
afterEach(() => {
  _setConfirmWindowForTests(null);
  unregisterSettingsSchema(MODULE);
  vi.restoreAllMocks();
});

let ids = 0;
/** One member at the server's settings panel in Discord: each press and submit gives the calls it sent. */
function seat(guildId: string, userId = '13') {
  const { client, wire, emit } = rig();
  Object.assign(client, { buttonHandlers: new Map(), modalHandlers: new Map() });
  const panel = panelOf();
  const panels = new Map([[panel.id, panel]]);
  registerPanelButtonHandler(client, (context, id) => panel.handleButton!(context, id), panels);
  registerPanelModalHandler(client, (context, id) => panel.handleModal!(context, id), panels);
  const send = async (type: InteractionType, data: object, event: unknown): Promise<WireCall[]> => {
    const from = wire.length;
    const raw = rawButton(`lr-${++ids}`, V2 | EPHEMERAL);
    const { error } = await emit({ ...raw, user: { ...raw.user, id: userId }, guild_id: guildId, type, data }, i => (event as any)(client, i));
    expect(error).toBeUndefined();
    return wire.slice(from);
  };
  const press = (id: string) => send(InteractionType.MessageComponent, { custom_id: `panel_${PANEL}_btn_${id}_${MODULE}_cat`, component_type: ComponentType.Button }, buttonEvent);
  const submit = (customId: string, fields: Record<string, string>) => send(InteractionType.ModalSubmit, {
    custom_id: customId, components: Object.entries(fields).map(([custom_id, value]) => ({ type: ComponentType.ActionRow, components: [{ type: ComponentType.TextInput, custom_id, value }] })),
  }, modalEvent);
  const change = async (key: string, value: string) => {
    const [opened] = await press(`edit_${key}`);
    expect(callbackType(opened)).toBe(InteractionResponseType.Modal);
    return submit(opened.body.data.custom_id, { value });
  };
  return { press, submit, change, save: () => press('save') };
}

const optionsOf = (guildId: string) => ({ guildId, category: MODULE });
const drawn = (calls: WireCall[]) => JSON.stringify(calls.find(c => c.method === 'patch')?.body ?? null);
const told = (calls: WireCall[]) => calls.filter(c => c.method === 'post' && callbackType(c) === undefined).map(textOf);
/** Whether the drawn panel offers Save, so it holds unsaved changes. */
const holdsChanges = (calls: WireCall[]) => {
  const at = drawn(calls);
  const button = /\{[^{}]*"custom_id":"[^"]*_btn_save_[^{}]*\}/.exec(at)?.[0];
  expect(button, 'the Save button').toBeDefined();
  return !/"disabled":true/.test(button!);
};

/** A server whose stored settings are `values`, on a scripted store. */
async function server(values: Record<string, unknown> = {}) {
  const made = await storeGuild();
  dm.saveData('settings.json', optionsOf(made.guildId), values);
  await dm.flushGuild(made.guildId);
  const stored = () => JSON.parse(made.store.docs.get(`${made.guildId}|${MODULE}/settings.json`)!);
  expect(stored()).toEqual(values);
  return { ...made, stored };
}

describe('NB144: a Save the storage refuses after it accepted it', () => {
  it('a store that cannot commit: the reason is told, the changes stay unsaved, and the next Save stores them', async () => {
    const { guildId, store, stored } = await server({ n: 1 });
    const at = seat(guildId);
    await at.change('n', '7');
    store.mode = 'unavailable';
    const refused = await at.save();
    expect(told(refused)).toEqual([truthText('held', false)]);
    expect(drawn(refused)).toBe('null');
    expect(holdsChanges(await at.press('nav'))).toBe(true);
    expect(stored()).toEqual({ n: 1 });

    store.mode = 'commit';
    const again = await at.save();
    expect(told(again)).toEqual([]);
    expect(holdsChanges(again)).toBe(false);
    expect(stored()).toEqual({ n: 7 });
    expect(told(await at.save())).toEqual([expect.stringContaining('this panel holds no unsaved changes')]);
  });

  it('Save pressed again and again while the store cannot commit: the member\'s own value is not taken for someone else\'s', async () => {
    const { guildId, store, stored } = await server({ n: 1 });
    const at = seat(guildId);
    await at.change('n', '7');
    store.mode = 'unavailable';
    for (let i = 0; i < 4; i++) expect(told(await at.save())).toEqual([truthText('held', false)]);
    expect(callbackType((await at.press('edit_n'))[0])).toBe(InteractionResponseType.Modal);
    store.mode = 'commit';
    const last = await at.save();
    expect(told(last).join()).not.toContain('Not saved');
    expect(holdsChanges(last)).toBe(false);
    expect(stored()).toEqual({ n: 7 });
  });

  it('two unconfirmed Saves that the store then refuses for good keep the change, and the next Save stores it', async () => {
    const { guildId, store, stored } = await server({ n: 1 });
    const at = seat(guildId);
    await at.change('n', '7');
    store.mode = 'unavailable';
    for (let i = 0; i < 2; i++) expect(told(await at.save())).toEqual([truthText('held', false)]);
    await at.change('n', '8');
    store.mode = 'deposed';
    await dm.flushGuild(guildId).catch(() => undefined);
    await tick(40);
    const next = await at.press('nav');
    expect(told(next)).toEqual([expect.stringContaining(`${truthText('deposed', false)} The unsaved changes are still in this panel.`)]);
    expect(holdsChanges(next)).toBe(true);

    store.mode = 'commit';
    expect(await getWorkingSet()!.hydrate(guildId, tokenFor())).toBe('ready');
    expect(dm.loadData('settings.json', optionsOf(guildId), null)).toEqual({ n: 1 });
    const again = await at.save();
    expect(told(again)).toEqual([]);
    expect(holdsChanges(again)).toBe(false);
    expect(stored()).toEqual({ n: 8 });
  });

  it('a refused Save, then two that the store cannot commit: the change made between them is still the member\'s own', async () => {
    const { guildId, store, stored } = await server({ n: 1 });
    const at = seat(guildId);
    await at.change('n', '7');
    store.mode = 'unavailable';
    await at.save();
    await at.change('n', '8');
    store.mode = 'deposed';
    await dm.flushGuild(guildId).catch(() => undefined);
    await tick(40);
    store.mode = 'commit';
    expect(await getWorkingSet()!.hydrate(guildId, tokenFor())).toBe('ready');
    expect(dm.loadData('settings.json', optionsOf(guildId), null)).toEqual({ n: 1 });
    store.mode = 'unavailable';
    for (let i = 0; i < 2; i++) expect(told(await at.save()).join()).toContain(truthText('held', false));
    store.mode = 'commit';
    const last = await at.save();
    expect(told(last).join()).not.toContain('Not saved');
    expect(holdsChanges(last)).toBe(false);
    expect(stored()).toEqual({ n: 8 });
  });

  it('after a refused Save, a value that another member saves is not written over, also when it is the one that was refused', async () => {
    const { guildId, store, stored } = await server({ n: 1 });
    const [one, two] = [seat(guildId, '21'), seat(guildId, '22')];
    await one.change('n', '7');
    store.mode = 'unavailable';
    await one.save();
    store.mode = 'deposed';
    await dm.flushGuild(guildId).catch(() => undefined);
    await tick(40);
    store.mode = 'commit';
    expect(await getWorkingSet()!.hydrate(guildId, tokenFor())).toBe('ready');
    await one.press('nav');
    await one.change('n', '8');
    await two.change('n', '7');
    await two.save();
    expect(stored()).toEqual({ n: 7 });
    expect(told(await one.save())).toEqual([expect.stringContaining('Not saved: "Count".')]);
    expect(stored()).toEqual({ n: 7 });
  });

  it('a value someone else saved between two unconfirmed Saves is still not written over', async () => {
    const { guildId, store, stored } = await server({ n: 1 });
    const at = seat(guildId);
    await at.change('n', '7');
    await at.change('t', 'mine');
    store.mode = 'unavailable';
    await at.save();
    dm.saveData('settings.json', optionsOf(guildId), { n: 9 });
    for (let i = 0; i < 2; i++) expect(told(await at.save())).toEqual([truthText('held', false)]);
    store.mode = 'commit';
    expect(told(await at.save())).toEqual([expect.stringContaining('Not saved: "Count".')]);
    expect(stored()).toEqual({ n: 9, t: 'mine' });
  });

  it('a confirmed Save leaves no change behind', async () => {
    const { guildId, stored } = await server();
    const at = seat(guildId);
    await at.change('n', '7');
    expect(holdsChanges(await at.save())).toBe(false);
    expect(stored()).toEqual({ n: 7 });
    expect(holdsChanges(await at.press('nav'))).toBe(false);
  });

  it('two members: the refusal of one neither drops nor saves the other\'s changes', async () => {
    const { guildId, store, stored } = await server();
    const [one, two] = [seat(guildId, '21'), seat(guildId, '22')];
    await one.change('n', '7');
    await two.change('t', 'theirs');
    store.mode = 'unavailable';
    await one.save();
    expect(holdsChanges(await two.press('nav'))).toBe(true);
    store.mode = 'commit';
    await one.save();
    expect(stored()).toEqual({ n: 7 });
    await two.save();
    expect(stored()).toEqual({ n: 7, t: 'theirs' });
  });

  it('a value someone else saved meanwhile is not written over: the change is dropped and named', async () => {
    const { guildId, store, stored } = await server({ n: 1 });
    const at = seat(guildId);
    await at.change('n', '7');
    await at.change('t', 'mine');
    store.mode = 'unavailable';
    await at.save();
    store.mode = 'commit';
    dm.saveData('settings.json', optionsOf(guildId), { n: 9 });
    const again = await at.save();
    expect(told(again)).toEqual([expect.stringContaining('Not saved: "Count".')]);
    expect(told(again)[0]).toContain('"Count": 7');
    expect(stored()).toEqual({ n: 9, t: 'mine' });
  });

  it('the changes a Save left out are named by the next one when its own answer never came', async () => {
    const { guildId, store, stored } = await server({ n: 1 });
    const at = seat(guildId);
    await at.change('n', '7');
    await at.change('t', 'mine');
    dm.saveData('settings.json', optionsOf(guildId), { n: 9 });
    store.mode = 'unavailable';
    expect(told(await at.save())).toEqual([truthText('held', false)]);
    store.mode = 'commit';
    await dm.flushGuild(guildId);
    await tick(20);
    expect(stored()).toEqual({ n: 9, t: 'mine' });
    const next = await at.save();
    expect(told(next)[0]).toContain('The save of "Title", which was not confirmed earlier, went through.');
    expect(told(next)[0]).toContain('"Count": 7');
  });
});

describe('NB144: a Save that is not confirmed in time', () => {
  const unconfirmed = async (values: Record<string, unknown> = { n: 1 }) => {
    const made = await server(values);
    const at = seat(made.guildId);
    await at.change('n', '7');
    made.store.holding = true;
    _setConfirmWindowForTests(60);
    expect(told(await at.save())).toEqual([truthText('pending', false)]);
    // The panel's own reading of the write ends within a poll of the gate's.
    await tick(60);
    _setConfirmWindowForTests(null);
    return { ...made, at };
  };

  it('and lands later: the next press says so, and the panel holds nothing unsaved', async () => {
    const { store, stored, at } = await unconfirmed();
    expect(holdsChanges(await at.press('nav'))).toBe(true);
    store.holding = false;
    store.release();
    await tick(40);
    const next = await at.save();
    expect(told(next)).toEqual(['\u2705 The save of "Count", which was not confirmed earlier, went through.']);
    expect(holdsChanges(next)).toBe(false);
    expect(stored()).toEqual({ n: 7 });
  });

  it('and is refused later: the next press gives the reason once, and the changes stay', async () => {
    const { store, at } = await unconfirmed();
    store.mode = 'deposed';
    store.holding = false;
    store.release();
    await tick(40);
    const next = await at.press('nav');
    expect(told(next)).toEqual([expect.stringContaining(`The save of "Count", which was not confirmed earlier: ${truthText('deposed', false)} The unsaved changes are still in this panel.`)]);
    expect(holdsChanges(next)).toBe(true);
    expect(told(await at.press('nav'))).toEqual([]);
  });

  it('a change made again meanwhile stays when the first one lands', async () => {
    const { guildId, store, stored, at } = await unconfirmed();
    await at.change('n', '8');
    store.holding = false;
    store.release();
    await tick(40);
    expect(holdsChanges(await at.press('nav'))).toBe(true);
    await at.save();
    await dm.flushGuild(guildId);
    expect(stored()).toEqual({ n: 8 });
  });
});

it('NB144: a Reset All the storage refuses later keeps the unsaved changes, and one it confirms drops them', async () => {
  const { guildId, store } = await server({ n: 1 });
  const at = seat(guildId);
  await at.change('t', 'kept');
  const open = async () => {
    const mark = /_btn_(reset[0-9A-F]{12})_/.exec(drawn(await at.press('nav')))![1];
    return (await at.press(mark))[0].body.data.custom_id;
  };
  const reset = await open();
  store.mode = 'unavailable';
  expect(told(await at.submit(reset, { confirm_text: 'RESET' }))).toEqual([truthText('held', false)]);
  expect(holdsChanges(await at.press('nav'))).toBe(true);
  store.mode = 'commit';
  await dm.flushGuild(guildId);
  expect(holdsChanges(await at.press('nav'))).toBe(false);
});

describe('NB144: the web panel and the shared settings', () => {
  let rows: ReturnType<typeof sharedRows>;
  let shared: ReturnType<typeof scriptedBackend>;
  const KEY = `global/${MODULE}/settings.json`;
  const text = (value: unknown) => JSON.stringify(value, null, 2);
  beforeEach(() => {
    _resetRowQueue();
    fs.rmSync(dataPath('global', MODULE), { recursive: true, force: true });
    fs.rmSync(dataPath('.shared-mirror.json'), { force: true });
    setBackendKind('postgres');
    rows = sharedRows();
    shared = scriptedBackend(rows.answer);
    dm.setGuildDataBackend(shared.backend);
  });
  afterEach(async () => {
    dm.setGuildDataBackend(null);
    _resetRowQueue();
    await shared.backend.stop();
  });

  /** The owner's web panel over the settings every server shares, `{ n: 1 }` in store and an unsaved 7 for Count. */
  async function owner() {
    dm.saveData('settings.json', { scope: 'global', category: MODULE }, { n: 1 });
    await dm.flushAll();
    const panel = panelOf('system');
    const client: any = { guilds: { cache: new Map() }, users: { fetch: async () => undefined }, emojis: { cache: new Map() } };
    const adapter = new PanelWebUIAdapter(client, new Map([[panel.id, panel]]), {} as never);
    const manager = {
      getPanel: () => panel, handleWebUIButton: (...a: any[]) => (adapter.handleWebUIButton as any)(...a), handleWebUIModal: (...a: any[]) => (adapter.handleWebUIModal as any)(...a),
    };
    const who = { panelId: panel.id, userId: 'web-ui-owner' };
    const press = (id: string) => runPanelAction('panel:button', { ...who, buttonId: `panel_${panel.id}_btn_${id}_${MODULE}_cat` }, manager);
    const change = async (value: string) => {
      const opened = await press('sysedit_n');
      return runPanelAction('panel:modal', { ...who, modalId: opened.data.modal.customId.split('_modal_')[1], fields: { value, _type_value: 4 } }, manager);
    };
    await change('7');
    return { press, change };
  }
  const changedByBravo = () => {
    rows.clock.now = new Date('2026-12-25T10:00:00.000Z');
    rows.put(KEY, text({ n: 1, t: 'bravo' }));
  };
  /** The other machine's version arrives, as the mirror's applier brings it. */
  const bravoArrives = () => fs.writeFileSync(dataPath('global', MODULE, 'settings.json'), text({ n: 1, t: 'bravo' }));
  const inStore = () => JSON.parse(String(rows.docs.get(KEY)!.body));

  it('a Save another machine\'s change overtook answers why, keeps the change, and the next Save tries it again', async () => {
    const { press } = await owner();
    changedByBravo();
    const refused = await press('save');
    expect(refused).toMatchObject({ success: false, ran: true, truth: 'changed-elsewhere' });
    expect(refused.error).toContain('this data was changed on BRAVO at 2026-12-25T10:00:00.000Z after the action read it, so its changes were not saved');

    bravoArrives();
    const again = await press('save');
    expect(again.success).toBe(true);
    expect(again.data.notification).toBeUndefined();
    expect(inStore()).toEqual({ n: 7, t: 'bravo' });
  });

  it('a change made on a Save that is refused after that stays, and the next Save stores it', async () => {
    const { press, change } = await owner();
    changedByBravo();
    let open = () => {};
    const gate = new Promise<void>(resolve => { open = resolve; });
    rows.fault = (sql => (/pg_advisory_xact_lock/.test(sql) ? gate.then(() => undefined) : undefined)) as typeof rows.fault;
    _setConfirmWindowForTests(60);
    expect(await press('save')).toMatchObject({ success: false, truth: 'pending', pending: true });
    await tick(60);
    _setConfirmWindowForTests(null);
    await change('8');
    open();
    await dm.flushAll();
    bravoArrives();

    const next = await press('nav');
    expect(next.data.notification).toMatchObject({ type: 'error', message: expect.stringContaining('This data was changed on BRAVO') });
    const saved = await press('save');
    expect(saved.data.notification).toBeUndefined();
    expect(inStore()).toEqual({ n: 8, t: 'bravo' });
  });
});
