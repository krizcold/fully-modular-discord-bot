import fs from 'fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * While verdict or press is set, the storage's answer reaches the one who waits for a verdict, or a press that reads an
 * earlier write, only after it; atPress counts the presses that wait there. seen reads each write a panel follows again,
 * and judging holds the verdicts not given yet.
 */
const late = vi.hoisted(() => ({
  verdict: null as Promise<void> | null, press: null as Promise<void> | null, atPress: 0,
  seen: [] as Array<() => Promise<string>>, judging: new Set<object>(),
}));
vi.mock('../../src/bot/internalSetup/utils/dataManager', async importOriginal => {
  const real = await importOriginal<typeof import('../../src/bot/internalSetup/utils/dataManager')>();
  return {
    ...real,
    confirmWrite: async (...args: Parameters<typeof real.confirmWrite>) => {
      const press = args[1] === 0;
      const wait = press ? late.press : late.verdict;
      late.seen.push(() => real.confirmWrite(args[0], 0));
      const { judging } = late;
      if (!press) judging.add(args);
      try {
        const answer = await real.confirmWrite(...args);
        if (press && wait) late.atPress += 1;
        await wait;
        return answer;
      } finally {
        judging.delete(args);
      }
    },
  };
});
vi.mock('../../src/bot/internalSetup/utils/payment/paymentRegistry', () => ({
  getPaymentRegistry: () => ({ on: () => undefined, off: () => undefined, get: () => undefined }),
}));

import { _setConfirmWindowForTests, truthText } from '../../src/bot/internalSetup/utils/dataBackends/replyGate';
import { getWorkingSet } from '../../src/bot/internalSetup/utils/dataBackends/workingSet';
import { currentLedger, openLedger, runInLedger, runSealed } from '../../src/bot/internalSetup/utils/dataBackends/writeLedger';
import * as dm from '../../src/bot/internalSetup/utils/dataManager';
import { buildWebModalFields } from '../../src/bot/internalSetup/utils/panel/webModalFields';
import { resetPremiumManager } from '../../src/bot/internalSetup/utils/premiumManager';
import { registerSettingsSchema, unregisterSettingsSchema } from '../../src/bot/internalSetup/utils/settings/settingsDiscovery';
import { withLateAnswer } from '../../src/bot/internalSetup/utils/settings/settingsHandlers';
import { createSettingsPanel } from '../../src/bot/internalSetup/utils/settings/settingsPanelFactory';
import { _resetRowQueue } from '../../src/bot/internalSetup/utils/sharedStore';
import { dataPath } from '../../src/utils/dataRoot';
import type { GuildFlushBatch } from '../../src/bot/internalSetup/utils/dataBackends/backend';
import { setBackendKind } from '../helpers/backendKind';
import { tokenFor, type FakeStore } from '../helpers/fakeStore';
import { freshGuild, storeGuild, tick } from '../helpers/gateRig';
import { scriptedBackend } from '../helpers/scriptedPg';
import { sharedRows } from '../helpers/sharedRows';

// NB164: what a settings panel tells about a Save, Reset All or Upload the storage had not confirmed when it was
// answered, and which writes it waits for. The panel is pressed directly, over a scripted store.

const MODULE = 'nb164mod';
const schema: any = {
  id: 's', version: '1', name: 'Mod', scope: 'both', sections: [{ id: 'main', name: 'Main', order: 0 }],
  settings: { n: { type: 'number', label: 'Count', section: 'main', order: 0, default: null }, t: { type: 'string', label: 'Title', section: 'main', order: 1, default: null } },
};
const PENDING_MS = 60;

beforeEach(() => {
  for (const level of ['log', 'warn', 'error'] as const) vi.spyOn(console, level).mockImplementation(() => undefined);
  registerSettingsSchema(MODULE, schema);
});
afterEach(() => {
  late.verdict = null;
  late.press = null;
  late.atPress = 0;
  late.seen = [];
  late.judging = new Set();
  _setConfirmWindowForTests(null);
  unregisterSettingsSchema(MODULE);
  vi.restoreAllMocks();
});

const optionsOf = (guildId: string, category = MODULE) => ({ guildId, category });
const told = (answer: any) => answer.notification?.message;
/** Whether the drawn panel offers Save, so it holds unsaved changes. */
const holdsChanges = (answer: any) => {
  const buttons = answer.components.flatMap((c: any) => c.toJSON().components).flatMap((row: any) => row.components ?? []);
  const save = buttons.find((b: any) => b.custom_id?.includes('_btn_save_'));
  expect(save, 'the Save button').toBeDefined();
  return !save.disabled;
};

/** Runs a press as the bot does: its writes are recorded in a ledger of its own, or in the one of the action it is part of. */
const recorded = (run: () => Promise<any>): Promise<any> => (currentLedger() ? run() : runSealed('panel', null, MODULE, run));

/** Waits until the storage gave its last word on every write a panel follows. */
const answered = () => vi.waitFor(async () => {
  for (const read of late.seen) expect(['pending', 'held']).not.toContain(await read());
});

/** Waits until every Save, Reset All and Upload was judged, its window over or its write answered. */
async function judged() {
  await vi.waitFor(() => expect(late.judging.size).toBe(0));
  await tick();
}

/** A gate that opens when it is told to. */
function gate() {
  let open = () => {};
  const shut = new Promise<void>(resolve => { open = resolve; });
  return { shut, open };
}

let users = 0;
/** One member at the panel of a server, or of the settings every server shares. */
function seat(guildId: string, scope: 'guild' | 'system' = 'guild', shape = schema, userId = `nb164-${++users}`) {
  const panel = createSettingsPanel({ moduleInfo: { name: MODULE, displayName: 'Mod', category: 'cat', path: '', schema: shape } as never, panelScope: scope });
  const context = (extra: object = {}): any => ({ client: { emojis: { cache: new Map() } }, guildId, userId, interaction: {}, ...extra });
  const press = (id: string): Promise<any> => recorded(() => panel.handleButton!(context(), `${id}_${MODULE}_cat`));
  const submit = (modalId: string, fields: Record<string, unknown>): Promise<any> => recorded(async () =>
    panel.handleModal!(context({ interaction: { fields: await buildWebModalFields(fields, {} as never, null) } }), modalId));
  /** A submit the console sends without the pop-up. */
  const console = (action: string, fields: Record<string, unknown>): Promise<any> => recorded(async () =>
    panel.handleModal!(context({ withoutPopUp: true, sentFields: Object.keys(fields), interaction: { fields: await buildWebModalFields(fields, {} as never, null) } }), `${action}_${MODULE}_cat`));
  /** Opens the pop-up of a setting and gives what submits it. */
  const popUp = async (key: string) => {
    const opened = await press(`edit_${key}`);
    expect(opened.modal, told(opened)).toBeDefined();
    return (value: string) => submit(opened.modal.toJSON().custom_id.split('_modal_')[1], { value, _type_value: 4 });
  };
  const change = async (key: string, value: string) => (await popUp(key))(value);
  const open = (accessMethod?: string): Promise<any> => recorded(async () => panel.callback(context({ accessMethod })));
  return { userId, press, console, popUp, change, open, save: () => press('save') };
}

/** A server whose stored settings are `values`, and a member at its panel. */
async function server(values?: Record<string, unknown>) {
  const made = await storeGuild();
  if (values) {
    dm.saveData('settings.json', optionsOf(made.guildId), values);
    await dm.flushGuild(made.guildId);
  }
  const stored = () => JSON.parse(made.store.docs.get(`${made.guildId}|${MODULE}/settings.json`) ?? 'null');
  return { ...made, stored, at: seat(made.guildId) };
}

/** Lets the window of a write pass that the store keeps on the wire. */
async function unconfirmed(store: FakeStore, act: () => Promise<any>) {
  store.holding = true;
  _setConfirmWindowForTests(PENDING_MS);
  const answer = await act();
  await judged();
  _setConfirmWindowForTests(null);
  return answer;
}

/** The store answers what is on the wire, and what comes after. */
async function release(store: FakeStore, mode: FakeStore['mode'] = 'commit') {
  store.mode = mode;
  store.holding = false;
  store.release();
  await answered();
}

const WENT = (what: string) => `${what}, which was not confirmed earlier, went through.`;
const REFUSED = (what: string) => `${what}, which was not confirmed earlier: ${truthText('deposed', false)}`;

describe('NB164: a write that ended after its answer', () => {
  it('a Reset All with nothing unsaved that is refused later is told by its name, with no word of unsaved changes', async () => {
    const { store, at } = await server({ n: 1 });
    await unconfirmed(store, () => at.console('reset', { confirm_text: 'RESET' }));
    await release(store, 'deposed');
    expect(told(await at.press('nav'))).toBe(REFUSED('The reset'));
    expect(told(await at.press('nav'))).toBeUndefined();
  });

  it('an Upload that lands later is told by its name', async () => {
    const { store, stored, at } = await server({ n: 1 });
    await unconfirmed(store, () => at.console('upload', { _file_json_file: '{"n":4}' }));
    await release(store);
    expect(told(await at.press('nav'))).toBe(WENT('The upload'));
    expect(stored()).toEqual({ n: 4 });
  });

  it('a refused Save of two changes says that unsaved changes remain when one of them was dropped meanwhile', async () => {
    const { guildId, store, at } = await server({ n: 1 });
    await at.change('n', '7');
    await at.change('t', 'mine');
    await unconfirmed(store, () => at.save());
    dm.saveData('settings.json', optionsOf(guildId), { n: 9 });
    expect(told(await at.press('edit_n'))).toContain('Not saved: "Count".');
    await release(store, 'deposed');
    expect(told(await at.press('nav'))).toBe(`${REFUSED('The save of "Count", "Title"')} The unsaved changes are still in this panel.`);
  });

  it('a Save refused in time was told by its own answer, so the next press does not tell it again', async () => {
    const { store, at } = await server({ n: 1 });
    await at.change('n', '7');
    store.mode = 'deposed';
    await at.save();
    await judged();
    const next = await at.press('nav');
    expect(told(next)).toBeUndefined();
    expect(holdsChanges(next)).toBe(true);
  });

  it.each([['landed', 'commit', false], ['was refused', 'deposed', true]] as const)(
    'a press that finds the write %s before its own answer went out tells nothing about it', async (_name, mode, unsaved) => {
      const { store, at } = await server({ n: 1 });
      await at.change('n', '7');
      const verdict = gate();
      late.verdict = verdict.shut;
      store.mode = mode;
      await at.save();
      await answered();
      late.verdict = null;
      const next = await at.press('nav');
      expect(told(next)).toBeUndefined();
      expect(holdsChanges(next)).toBe(unsaved);
      verdict.open();
      await judged();
      expect(told(await at.press('nav'))).toBeUndefined();
    });

  it('two presses that read the same late write tell its end once', async () => {
    const { store, at } = await server({ n: 1 });
    await at.change('n', '7');
    await unconfirmed(store, () => at.save());
    await release(store);
    const slow = gate();
    late.press = slow.shut;
    const first = at.press('nav');
    await vi.waitFor(() => expect(late.atPress).toBe(1));
    late.press = null;
    expect(told(await at.press('nav'))).toBe(WENT('The save of "Count"'));
    slow.open();
    expect(told(await first)).toBeUndefined();
  });

  it('a second Save that waits is still followed when the first one lands', async () => {
    const { store, stored, at } = await server({ n: 1 });
    await at.change('n', '7');
    store.holding = true;
    const sent = store.flushesSent;
    await at.save();
    await vi.waitFor(() => expect(store.flushesSent).toBe(sent + 1));
    await at.change('n', '8');
    _setConfirmWindowForTests(PENDING_MS * 3);
    await at.save();
    store.release();
    await judged();
    expect(stored()).toEqual({ n: 7 });
    _setConfirmWindowForTests(null);
    await release(store);
    const next = await at.press('nav');
    expect(told(next)).toBe(WENT('The save of "Count"'));
    expect(holdsChanges(next)).toBe(false);
    expect(stored()).toEqual({ n: 8 });
  });

  it('a change that a confirmed Save left out and named is gone from the panel', async () => {
    const { guildId, stored, at } = await server({ n: 1 });
    await at.change('n', '7');
    await at.change('t', 'mine');
    dm.saveData('settings.json', optionsOf(guildId), { n: 9 });
    expect(told(await at.save())).toContain('Not saved: "Count".');
    await judged();
    expect(stored()).toEqual({ n: 9, t: 'mine' });
    expect(holdsChanges(await at.press('nav'))).toBe(false);
  });

  it('an Edit opened after a refusal, before the refused value is undone, does not cost the change', async () => {
    const { guildId, store, stored, at } = await server({ n: 1 });
    await at.change('n', '7');
    store.mode = 'deposed';
    await at.save();
    await judged();
    expect((await at.press('edit_n')).modal).toBeDefined();
    store.mode = 'commit';
    expect(await getWorkingSet()!.hydrate(guildId, tokenFor())).toBe('ready');
    expect(dm.loadData('settings.json', optionsOf(guildId), null)).toEqual({ n: 1 });
    expect(told(await at.save())).toBeUndefined();
    await vi.waitFor(() => expect(stored()).toEqual({ n: 7 }));
  });

  it('a change is dropped and named when another member saved the value of an earlier refused Save', async () => {
    const { guildId, store, at } = await server({ n: 1 });
    const others = (value: number) => dm.saveData('settings.json', optionsOf(guildId), { n: value });
    const submitOld = await at.popUp('n');
    await at.change('n', '7');
    store.mode = 'deposed';
    await at.save();
    await judged();
    store.mode = 'commit';
    expect(await getWorkingSet()!.hydrate(guildId, tokenFor())).toBe('ready');
    others(5);
    expect(told(await at.press('edit_n'))).toContain('Not saved: "Count".');
    await at.change('n', '6');
    others(1);
    expect(told(await at.save())).toContain('Not saved: "Count".');
    expect(holdsChanges(await submitOld('8'))).toBe(true);
    others(7);
    expect(told(await at.save())).toContain('Not saved: "Count".');
  });

  /** The member saves each value before the store answered any; it then refuses them, or takes the first and refuses the rest. */
  async function refusedSaves(values: number[], firstLands = false) {
    const made = await server({ n: 1 });
    const { guildId, store, at } = made;
    for (const value of values) {
      await at.change('n', String(value));
      await unconfirmed(store, () => at.save());
    }
    if (firstLands) {
      store.release();
      await vi.waitFor(() => expect(made.stored()).toEqual({ n: values[0] }));
    }
    await release(store, 'deposed');
    store.mode = 'commit';
    const undo = async () => expect(await getWorkingSet()!.hydrate(guildId, tokenFor())).toBe('ready');
    const others = async (value: number) => {
      dm.saveData('settings.json', optionsOf(guildId), { n: value });
      await dm.flushGuild(guildId);
    };
    return { ...made, undo, others };
  }

  it.each([['one refused Save', [7], 7], ['two refused Saves, the first one\'s value', [7, 8], 7], ['two refused Saves, the second one\'s value', [7, 8], 8]] as const)(
    'after %s, a value another member saves before the next press is not written over', async (_name, values, theirs) => {
      const { guildId, stored, at, undo, others } = await refusedSaves([...values]);
      await undo();
      await others(theirs);
      const answer = await at.save();
      await dm.flushGuild(guildId);
      expect(stored()).toEqual({ n: theirs });
      expect(told(answer)).toContain('Not saved: "Count".');
      expect(told(answer)).toContain(`"Count": ${values[values.length - 1]}`);
    });

  it.each([[[7]], [[7, 8]]])('after the refused Saves of %j, the same member alone saves the last value with no word of a change', async values => {
    const { stored, at, undo } = await refusedSaves(values);
    await undo();
    expect(told(await at.save())).toBeUndefined();
    await vi.waitFor(() => expect(stored()).toEqual({ n: values[values.length - 1] }));
  });

  it('after a refused Save, another value saved by the same member is the one that ends in the store', async () => {
    const { stored, at, undo } = await refusedSaves([7]);
    expect((await at.press('edit_n')).modal).toBeDefined();
    await undo();
    await at.change('n', '9');
    expect(told(await at.save())).toBeUndefined();
    await vi.waitFor(() => expect(stored()).toEqual({ n: 9 }));
    expect(holdsChanges(await at.press('nav'))).toBe(false);
  });

  it('a press before the refused value is undone does not hide what another member saves after it', async () => {
    const { stored, at, undo, others } = await refusedSaves([7]);
    await at.change('n', '8');
    await undo();
    await others(7);
    expect(told(await at.save())).toContain('Not saved: "Count".');
    expect(stored()).toEqual({ n: 7 });
  });

  it('a Save that landed before the refused one is what its change goes back to', async () => {
    const { stored, at, undo } = await refusedSaves([7, 8], true);
    await undo();
    expect(stored()).toEqual({ n: 7 });
    expect(told(await at.save())).toBeUndefined();
    await vi.waitFor(() => expect(stored()).toEqual({ n: 8 }));
  });

  it('a Save that landed before the refused one does not hide that another member saved the refused value', async () => {
    const { stored, at, undo, others } = await refusedSaves([7, 8], true);
    await undo();
    await others(8);
    expect(told(await at.save())).toContain('Not saved: "Count".');
    expect(stored()).toEqual({ n: 8 });
  });

  it.each([['only typed', false], ['saved too', true]] as const)(
    'a change made on another member\'s value that is refused along with it, %s, is dropped and named', async (_name, savedToo) => {
      const { guildId, store, stored, at } = await server({ n: 1 });
      await at.change('n', '7');
      await unconfirmed(store, () => at.save());
      dm.saveData('settings.json', optionsOf(guildId), { n: 5 });
      expect(told(await at.press('edit_n'))).toContain('Not saved: "Count".');
      await at.change('n', '8');
      if (savedToo) await unconfirmed(store, () => at.save());
      await release(store, 'deposed');
      store.mode = 'commit';
      expect(await getWorkingSet()!.hydrate(guildId, tokenFor())).toBe('ready');
      expect(told(await at.save())).toContain('Not saved: "Count".');
      expect(stored()).toEqual({ n: 1 });
    });

  const CHANGED = 'The saved value or the limit of "Count" changed after this pop-up was opened. Nothing was recorded; open it again.\nYou sent:\nValue: 9';

  it.each([['with nothing between', false], ['with another member\'s value and a second Save between', true]] as const)(
    'a pop-up opened on a value that is refused does not write over the same value of another member, %s', async (_name, between) => {
      const { guildId, store, stored, at } = await server({ n: 1 });
      const others = (value: number) => dm.saveData('settings.json', optionsOf(guildId), { n: value });
      await at.change('n', '7');
      await unconfirmed(store, () => at.save());
      const submit = await at.popUp('n');
      if (between) {
        others(5);
        expect(told(await at.press('edit_n'))).toContain('Not saved: "Count".');
        await at.change('n', '8');
        await unconfirmed(store, () => at.save());
      }
      await release(store, 'deposed');
      store.mode = 'commit';
      expect(await getWorkingSet()!.hydrate(guildId, tokenFor())).toBe('ready');
      others(7);
      expect(told(await submit('9'))).toContain(CHANGED);
      await at.save();
      await dm.flushGuild(guildId);
      expect(stored()).toEqual({ n: 7 });
    });

  it.each([['confirmed', false], ['not confirmed yet', true]] as const)(
    'a pop-up opened on a value that is refused is taken once the same member saved that value again, %s', async (_name, waits) => {
      const { store, stored, at, undo } = await refusedSaves([7]);
      const submit = await at.popUp('n');
      await undo();
      if (waits) await unconfirmed(store, () => at.save());
      else {
        expect(told(await at.save())).toBeUndefined();
        await judged();
        expect(stored()).toEqual({ n: 7 });
      }
      const answer = await submit('9');
      expect(told(answer)).toBeUndefined();
      expect(holdsChanges(answer)).toBe(true);
      if (waits) await release(store);
      expect(told(await at.save()) ?? '').not.toContain('Not saved');
      await vi.waitFor(() => expect(stored()).toEqual({ n: 9 }));
    });

  it('a pop-up opened on a value that is refused twice does not write over the same value of another member', async () => {
    const { store, stored, at, undo, others } = await refusedSaves([7]);
    const submit = await at.popUp('n');
    await undo();
    await unconfirmed(store, () => at.save());
    await release(store, 'deposed');
    store.mode = 'commit';
    await undo();
    await others(7);
    expect(told(await submit('9'))).toContain(CHANGED);
    expect(stored()).toEqual({ n: 7 });
  });

  it('a pop-up opened after a second Save, of another setting, is still known to show the first one\'s refused value', async () => {
    const { guildId, store, stored, at } = await server({ n: 1 });
    await at.change('n', '7');
    await unconfirmed(store, () => at.save());
    await at.change('t', 'mine');
    await unconfirmed(store, () => at.save());
    expect(dm.loadData('settings.json', optionsOf(guildId), null)).toEqual({ n: 7, t: 'mine' });
    const submit = await at.popUp('n');
    await release(store, 'deposed');
    store.mode = 'commit';
    expect(await getWorkingSet()!.hydrate(guildId, tokenFor())).toBe('ready');
    dm.saveData('settings.json', optionsOf(guildId), { n: 7 });
    await dm.flushGuild(guildId);
    expect(told(await submit('9'))).toContain(CHANGED);
    expect(stored()).toEqual({ n: 7 });
  });

  it('a pop-up opened on another member\'s value is taken when that value is saved again after a refused Save of it', async () => {
    const { guildId, store, at } = await server({ n: 7 });
    const others = (value: number) => dm.saveData('settings.json', optionsOf(guildId), { n: value });
    const submit = await at.popUp('n');
    others(1);
    await at.change('n', '7');
    await unconfirmed(store, () => at.save());
    await release(store, 'deposed');
    store.mode = 'commit';
    expect(await getWorkingSet()!.hydrate(guildId, tokenFor())).toBe('ready');
    others(7);
    const answer = await submit('9');
    expect(told(answer) ?? '').not.toContain('Nothing was recorded');
    expect(holdsChanges(answer)).toBe(true);
  });

  it('a pop-up opened on the value the refusal left is taken', async () => {
    const { stored, at, undo } = await refusedSaves([7, 1]);
    const submit = await at.popUp('n');
    await undo();
    expect(told(await submit('9')) ?? '').not.toContain('Nothing was recorded');
    expect(told(await at.save())).toBeUndefined();
    await vi.waitFor(() => expect(stored()).toEqual({ n: 9 }));
  });

  it('a module that gained a setting between two refused Saves leaves the panel working', async () => {
    const { guildId, store, stored, at } = await server({ n: 1 });
    await at.change('n', '7');
    await unconfirmed(store, () => at.save());
    const updated = { ...schema, settings: { ...schema.settings, m: { type: 'number', label: 'More', section: 'main', order: 2, default: null } } };
    registerSettingsSchema(MODULE, updated);
    const after = seat(guildId, 'guild', updated, at.userId);
    await after.change('m', '3');
    await unconfirmed(store, () => after.save());
    await release(store, 'deposed');
    store.mode = 'commit';
    expect(await getWorkingSet()!.hydrate(guildId, tokenFor())).toBe('ready');
    expect(holdsChanges(await after.press('nav'))).toBe(true);
    expect(told(await after.save())).toBeUndefined();
    await vi.waitFor(() => expect(stored()).toEqual({ n: 7, m: 3 }));
  });

  it('a Save of unknown fate that did land does not make the member\'s own value someone else\'s', async () => {
    const { guildId, store, stored, at } = await server({ n: 1 });
    await at.change('n', '7');
    store.checkMode = 'unknown';
    store.mode = 'landed-unanswered';
    _setConfirmWindowForTests(PENDING_MS);
    await at.save();
    await judged();
    _setConfirmWindowForTests(null);
    getWorkingSet()!.evict(guildId);
    store.mode = 'commit';
    expect(await getWorkingSet()!.hydrate(guildId, tokenFor())).toBe('ready');
    expect(stored()).toEqual({ n: 7 });
    expect(told(await at.press('nav'))).toBe(`The save of "Count", which was not confirmed earlier: ${truthText('unavailable', false)} The unsaved changes are still in this panel.`);
    expect(told(await at.save())).toBeUndefined();
    expect(stored()).toEqual({ n: 7 });
  });

  it('is told by the web panel as it opens, and by the next press in Discord', async () => {
    for (const web of [true, false]) {
      const { store, at } = await server({ n: 1 });
      await at.change('n', '7');
      await unconfirmed(store, () => at.save());
      await release(store);
      expect(told(await at.open(web ? 'web_ui' : 'guild_panel'))).toBe(web ? WENT('The save of "Count"') : undefined);
      expect(told(await at.press('nav'))).toBe(web ? undefined : WENT('The save of "Count"'));
    }
  });

  it('is cut to the 2000 characters of a message, its sign included, alone and before the answer of the press', () => {
    const state = () => ({ currentSection: 'main', currentPage: 0, pendingChanges: {}, late: { type: 'error' as const, message: 'x'.repeat(3000) } });
    for (const answer of [{}, { notification: { type: 'error' as const, message: 'own' } }]) {
      expect(told(withLateAnswer(state(), answer))).toBe(`${'x'.repeat(1995)}...`);
    }
  });
});

describe('NB164: a Save waits for its own write alone', () => {
  /** A second server on the same store, whose flushes stay on the wire. */
  async function slowServer(store: FakeStore) {
    const guildId = freshGuild();
    expect(await getWorkingSet()!.hydrate(guildId, tokenFor())).toBe('ready');
    const flush = store.flushGuild.bind(store);
    const wire = gate();
    store.flushGuild = async (id: string, batch: GuildFlushBatch, token) => {
      if (id !== guildId) return flush(id, batch, token);
      await wire.shut;
      const others = store.mode;
      store.mode = 'commit';
      const answer = flush(id, batch, token);
      store.mode = others;
      return answer;
    };
    return { guildId, release: wire.open };
  }

  /** Presses Save in an action that wrote a document first. */
  const saveAfter = (at: ReturnType<typeof seat>, otherGuild: string) => runInLedger(openLedger('panel'), 'other', async () => {
    dm.saveData('other.json', optionsOf(otherGuild, 'other'), { v: 1 });
    await at.save();
  });

  it('an earlier write of the same action that is not confirmed does not keep the saved change in the panel', async () => {
    const { store, stored, at } = await server();
    const other = await slowServer(store);
    await at.change('n', '7');
    await saveAfter(at, other.guildId);
    await vi.waitFor(() => expect(stored()).toEqual({ n: 7 }));
    const next = await at.press('nav');
    expect(told(next)).toBeUndefined();
    expect(holdsChanges(next)).toBe(false);
    other.release();
  });

  it('an earlier write to another server with the same number does not pass for the Save: a refused one keeps the change', async () => {
    const { store, stored, at } = await server();
    const other = await slowServer(store);
    await at.change('n', '7');
    store.mode = 'deposed';
    await saveAfter(at, other.guildId);
    await judged();
    expect(stored()).toBeNull();
    expect(holdsChanges(await at.press('nav'))).toBe(true);
    other.release();
  });

  it('an earlier write to the same server does not pass for the Save: an unconfirmed one keeps the change', async () => {
    const { guildId, store, at } = await server();
    await at.change('n', '7');
    await unconfirmed(store, () => saveAfter(at, guildId));
    expect(holdsChanges(await at.press('nav'))).toBe(true);
    await release(store);
    expect(told(await at.press('nav'))).toBe(WENT('The save of "Count"'));
  });

  describe('a global Reset All that cleans up a paid tier too', () => {
    const SETTINGS = `global/${MODULE}/settings.json`;
    const TIERS = 'global/premium-tiers.json';
    const text = (value: unknown) => JSON.stringify(value, null, 2);
    /** A tier that turns the module off, though the shared settings have it on: the reset takes that out of the tier. */
    const tiers = (label: string) => text({
      tiers: {
        free: { displayName: 'Free', priority: 0, overrides: {}, offerings: [] },
        gold: { displayName: label, priority: 10, overrides: { [MODULE]: { _moduleEnabled: false } }, offerings: [] },
      },
      subscriptions: {}, messages: {}, providerAccountLinks: {}, activatedProviders: {}, migrations: [], migrationSilencePolicy: 'cancel',
    });
    let rows: ReturnType<typeof sharedRows>;
    let pg: ReturnType<typeof scriptedBackend>;
    let releaseTiers: () => void;

    /** The rows of the main database, where the write of the tiers waits until releaseTiers. */
    beforeEach(async () => {
      fs.rmSync(dataPath('global'), { recursive: true, force: true });
      setBackendKind('postgres');
      _resetRowQueue();
      resetPremiumManager();
      rows = sharedRows();
      pg = scriptedBackend(rows.answer);
      dm.setGuildDataBackend(pg.backend);
      fs.mkdirSync(dataPath('global', MODULE), { recursive: true });
      for (const [key, body] of [[SETTINGS, text({ n: 1 })], [TIERS, tiers('Gold')]]) {
        rows.put(key, body);
        mirror(key);
      }
      const wire = gate();
      releaseTiers = wire.open;
      rows.fault = (_sql, params) => (params?.[0] === TIERS ? wire.shut.then(() => undefined) : undefined);
      _setConfirmWindowForTests(PENDING_MS);
    });
    afterEach(async () => {
      releaseTiers();
      resetPremiumManager();
      dm.setGuildDataBackend(null);
      _resetRowQueue();
      await pg.backend.stop();
      fs.rmSync(dataPath('global'), { recursive: true, force: true });
    });

    /** Writes this machine's file of a stored row, as the mirror pass does. */
    const mirror = (key: string) => fs.writeFileSync(dataPath(...key.split('/')), rows.docs.get(key)!.body);
    const row = (key: string) => JSON.parse(rows.docs.get(key)!.body.toString('utf8'));
    const shared = () => dm.loadData('settings.json', { scope: 'global', category: MODULE }, null);
    async function reset(at: ReturnType<typeof seat>) {
      await at.console('reset', { confirm_text: 'RESET' });
      await judged();
    }

    it('is not over while the write of the tier is unconfirmed', async () => {
      const at = seat('1', 'system');
      await reset(at);
      expect(row(SETTINGS)).toEqual({});
      expect(told(await at.press('nav'))).toBeUndefined();
      releaseTiers();
      await answered();
      expect(row(TIERS).tiers.gold.overrides).toEqual({});
      expect(told(await at.press('nav'))).toBe(WENT('The reset'));
    });

    it('did not go through when the write of the tier was refused', async () => {
      const at = seat('1', 'system');
      await reset(at);
      rows.put(TIERS, tiers('Gold Plus'));
      releaseTiers();
      await answered();
      expect(told(await at.press('nav'))).toBe(`The reset, which was not confirmed earlier: ${truthText('changed-elsewhere', true, { machine: 'BRAVO', at: rows.clock.now })}`);
    });

    it.each([['after an Edit', true], ['with no press between', false]] as const)('a reset refused for the settings, its tier still unconfirmed: a change does not replace what someone else saves next, %s', async (_name, pressed) => {
      const at = seat('1', 'system');
      await at.change('n', '7');
      rows.put(SETTINGS, text({ n: 1, t: 'theirs' }));
      await reset(at);
      expect(shared()).toEqual({ n: 1 });
      mirror(SETTINGS);
      if (pressed) expect((await at.press('edit_n')).modal).toBeDefined();
      dm.saveData('settings.json', { scope: 'global', category: MODULE }, { t: 'theirs' });
      expect(told(await at.save())).toContain('Not saved: "Count".');
      expect(shared()).toEqual({ t: 'theirs' });
    });
  });
});
