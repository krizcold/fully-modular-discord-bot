import fs from 'fs';
import os from 'os';
import path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// NB117: a module's settings panel opens whatever its schema holds, a pop-up saves only what the operator changed, a
// setting key may hold underscores, and an error reply fits a Discord message. The panel is driven as the bot drives
// it: a press takes the custom id the panel drew, a submit answers the pop-up that press opened; data files in memory.
const files = vi.hoisted(() => new Map<string, any>());
vi.mock('../../src/bot/internalSetup/utils/dataManager', async importOriginal => {
  const key = (o: any) => `${o.scope === 'global' ? 'global' : o.guildId}/${o.category}`;
  const copy = (value: any) => JSON.parse(JSON.stringify(value));
  return {
    ...(await importOriginal<object>()),
    loadData: (_name: string, o: any, fallback: any) => (files.has(key(o)) ? copy(files.get(key(o))) : fallback),
    saveData: (_name: string, o: any, data: any) => { files.set(key(o), copy(data)); return true; },
  };
});

import { isComponentEmoji } from '../../src/bot/internalSetup/utils/emojiHandler';
import { parseButtonCustomId, parseDropdownCustomId, parseModalCustomId } from '../../src/bot/internalSetup/utils/panel/panelCustomIds';
import { buildWebModalFields } from '../../src/bot/internalSetup/utils/panel/webModalFields';
import { loadSchemaFromPath, registerSettingsSchema, unregisterSettingsSchema } from '../../src/bot/internalSetup/utils/settings/settingsDiscovery';
import { createAllSettingsPanels } from '../../src/bot/internalSetup/utils/settings/settingsPanelFactory';

const MODULE = 'nb117mod';
const GUILD = '700000000000000001';
const EMOJI = '800000000000000001';
const GONE_EMOJI = '800000000000000002';
const client = { emojis: { cache: new Map([[EMOJI, { available: true }], [GONE_EMOJI, { available: false }]]) } } as any;

const def = (type: string, extra: Record<string, unknown> = {}) => ({ type, label: type, section: 'main', order: 0, default: null, ...extra });
const schemaOf = (settings: unknown, extra: Record<string, unknown> = {}) =>
  ({ id: 's', version: '1', name: 'Mod', scope: 'both', sections: [{ id: 'main', name: 'Main', order: 0 }], settings, ...extra });
const numbered = (count: number, make: (n: number) => unknown) => Array.from({ length: count }, (_, i) => make(i + 1));

function walk(node: any, visit: (node: any) => void): void {
  if (Array.isArray(node)) { node.forEach(item => walk(item, visit)); return; }
  if (!node || typeof node !== 'object') return;
  if (typeof node.type === 'number') visit(node);
  Object.values(node).forEach(value => walk(value, visit));
}

function look(response: any) {
  const texts: string[] = [];
  const parts: any[] = [];
  walk((response.components ?? []).map((c: any) => c.toJSON()), node => {
    if (node.type === 10) texts.push(node.content);
    if (node.custom_id) parts.push(node);
  });
  const row = (action: string) => parts.filter(p => new RegExp(`_btn_${action}_`).test(p.custom_id));
  return { texts, all: texts.join('\n'), sectionList: parts.find(p => p.type === 3), row };
}

let user = 0;
let dir: string;
beforeEach(() => {
  files.clear();
  user += 1;
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nb117-'));
});
afterEach(() => {
  unregisterSettingsSchema(MODULE);
  fs.rmSync(dir, { recursive: true, force: true });
  vi.restoreAllMocks();
});

/** The panel of a schema file on disk, with the presses, menu picks and submits an operator makes. */
function open(schemaJson: unknown, scope: 'guild' | 'system' = 'guild') {
  const file = path.join(dir, 'settingsSchema.json');
  fs.writeFileSync(file, JSON.stringify(schemaJson));
  const schema = loadSchemaFromPath(file)!;
  registerSettingsSchema(MODULE, schema);
  const panels = createAllSettingsPanels([{ name: MODULE, displayName: 'Mod', category: 'cat', path: dir, schema }]);
  const panel = panels.find(p => p.panelScope === scope)!;
  const errors: string[] = [];
  const context = (fields?: unknown): any => ({
    client, guildId: GUILD, userId: `u${user}`,
    interaction: { fields, deferUpdate: async () => {}, followUp: async (m: any) => { errors.push(m.content); } },
  });
  const show = async () => look(await panel.callback(context()));
  const press = async (customId: string): Promise<any> => panel.handleButton!(context(), parseButtonCustomId(customId)!.buttonId);
  const pick = async (customId: string, values: string[]) => panel.handleDropdown!(context(), values, parseDropdownCustomId(customId)!.dropdownId);
  const popUp = async (action: string) => (await press((await show()).row(action)[0].custom_id)).modal.toJSON();
  const submit = async (modal: any, changes: Record<string, unknown> = {}) => {
    const record: Record<string, unknown> = {};
    for (const row of modal.components) {
      const part = row.component ?? row.components?.[0];
      if (!part) continue;
      record[`_type_${part.custom_id}`] = part.type;
      record[part.custom_id] = part.options ? part.options.filter((o: any) => o.default).map((o: any) => o.value)
        : part.default_values?.map((v: any) => v.id) ?? part.value ?? '';
    }
    const fields = await buildWebModalFields({ ...record, ...changes }, client, null);
    return look(await panel.handleModal!(context(fields), parseModalCustomId(modal.custom_id)!.modalId));
  };
  const save = async () => { await press((await show()).row('save')[0].custom_id); };
  /** Opens the pop-up, submits it with the changes, saves, and gives what the server's file then holds. */
  const edit = async (action: string, changes: Record<string, unknown> = {}) => {
    await submit(await popUp(action), changes);
    await save();
    return files.get(`${scope === 'system' ? 'global' : GUILD}/${MODULE}`);
  };
  return { panel, errors, show, press, pick, popUp, submit, save, edit };
}

const saved = (values: Record<string, unknown>) => files.set(`${GUILD}/${MODULE}`, values);
const global = (values: Record<string, unknown>) => files.set(`global/${MODULE}`, values);

describe('the panel opens', () => {
  it('with 30 sections: lists the first 25 by order and names the other 5 in one line', async () => {
    const sections = numbered(30, n => ({ id: `s${n}`, name: `Part ${n}`, order: 31 - n }));
    const view = await open(schemaOf({ a: def('string', { section: 's1' }) }, { sections })).show();
    expect(view.sectionList.options.map((o: any) => o.value)).toEqual(numbered(25, n => `s${31 - n}`));
    expect(view.all).toContain(`\n5 sections of module \`${MODULE}\` cannot be picked, because the section list holds at most 25: \`Part 5, Part 4, Part 3, Part 2, Part 1\`.`);
    expect(view.row('edit')).toHaveLength(1);
  });

  it('with exactly 25 sections: lists them all and has no such line', async () => {
    const view = await open(schemaOf({}, { sections: numbered(25, n => ({ id: `s${n}`, name: `P${n}`, order: n })) })).show();
    expect(view.sectionList.options).toHaveLength(25);
    expect(view.all).not.toContain('cannot be picked');
  });

  it('counts only sections Discord can take toward the 25, and cuts the names to fit', async () => {
    const sections = [{ name: 'No id', order: 0 }, ...numbered(60, n => ({ id: `s${n}`, name: `Part ${n} ${'x'.repeat(80)}`, order: n }))];
    const view = await open(schemaOf({}, { sections })).show();
    expect(view.sectionList.options).toHaveLength(25);
    const line = view.all.split('\n').find(text => text.startsWith('35 sections'))!;
    expect(line).toMatch(/holds at most 25: `Part 26 x+, .*\.\.\.`\.$/);
    expect(line.length).toBeLessThan(400);
    expect(view.all).toContain('Section `No id`');
  });

  it.each(['select', 'multiSelect'])('with a %s of 27 usable options: its pop-up lists 25 and the panel names 2', async type => {
    const options = [{ label: 'Bad', value: '' }, ...numbered(27, n => ({ label: `Option ${n}`, value: `o${n}` }))];
    const rig = open(schemaOf({ a: def(type, { options }) }));
    expect((await rig.show()).all).toContain(`\n2 options of setting \`a\` of module \`${MODULE}\` cannot be picked, because its list holds at most 25: \`Option 26, Option 27\`.`);
    const menu = (await rig.popUp('edit')).components[0].component;
    expect(menu.options.map((o: any) => o.value)).toEqual(numbered(25, n => `o${n}`));
  });

  it('with one option too many says "1 option", and with 25 says nothing', async () => {
    const options = (count: number) => numbered(count, n => ({ label: `O${n}`, value: `o${n}` }));
    expect((await open(schemaOf({ a: def('select', { options: options(26) }) })).show()).all).toContain('\n1 option of setting `a`');
    expect((await open(schemaOf({ a: def('select', { options: options(25) }) })).show()).all).not.toContain('cannot be picked');
    expect((await open(schemaOf({ a: def('multiSelect', { options: options(26) }) }), 'system').show()).all).not.toContain('cannot be picked');
  });

  it('with section icons Discord refuses: leaves those away and keeps the others', async () => {
    const icons = ['gear', '\u{1F3A8}\u{1F3A8}', '', 7, {}, `<:ok:${GONE_EMOJI}>`, '<:ok:800000000000000009>', '\u{1F3A8}', '\u2699', `<:ok:${EMOJI}>`];
    const sections = icons.map((icon, i) => ({ id: i === 0 ? 'main' : `s${i}`, name: `S${i}`, icon, order: i }));
    const view = await open(schemaOf({ a: def('string') }, { sections })).show();
    expect(view.sectionList.options.map((o: any) => o.emoji?.id ?? o.emoji?.name)).toEqual([...Array(7).fill(undefined), '\u{1F3A8}', '\u2699', EMOJI]);
    expect(view.texts.some(text => text.includes('gear'))).toBe(false);
  });

  it.each([
    ['no sections', { sections: undefined }, 'sections'],
    ['sections that are not a list', { sections: { main: {} } }, 'sections'],
    ['no settings', { settings: undefined }, 'settings'],
    ['settings that are a list', { settings: ['a'] }, 'settings'],
    ['empty settings', { settings: {} }, 'settings'],
    ['neither', { settings: undefined, sections: undefined }, 'settings'],
  ])('with %s on both panels and says the module has no settings to show', async (_name, extra, missing) => {
    for (const scope of ['guild', 'system'] as const) {
      const view = await open(schemaOf({ a: def('string') }, extra), scope).show();
      expect(view.all).toContain(`\nModule \`${MODULE}\` has no settings to show: its settingsSchema.json lists no ${missing}.`);
      expect(view.row('edit')).toHaveLength(0);
    }
  });

  it('with settings but no section list still shows the settings of the default section', async () => {
    const view = await open(schemaOf({ a: def('string', { section: 'general' }) }, { sections: undefined })).show();
    expect(view.row('edit')).toHaveLength(1);
    expect(view.all).not.toContain('no settings to show');
  });

  it('with a section and a setting that are null: names the section, logs the setting, shows the rest', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const view = await open(schemaOf({ a: def('string'), gone: null }, { sections: [{ id: 'main', name: 'Main', order: 0 }, null] })).show();
    expect(view.row('edit')).toHaveLength(1);
    expect(view.all).toContain('Section number 2 of module');
    expect(log.mock.calls[0][0]).toContain('[SettingsDiscovery] Setting "gone"');
  });

  it('takes one standard emoji and refuses digits, words and half a flag', () => {
    for (const good of ['\u{1F3A8}', '\u2716', '1\uFE0F\u20E3', '\u{1F1E6}\u{1F1F7}']) expect(isComponentEmoji(good)).toBe(true);
    for (const bad of ['5', ':gear:', '\u{1F1E6}', ' ', null, undefined, `<:ok:${EMOJI}>`]) expect(isComponentEmoji(bad)).toBe(false);
  });
});

describe('a pop-up saves only what the operator changed', () => {
  const OPTIONS = ['a', 'b', 'c', 'd'].map(value => ({ label: value, value }));

  it('a number over its limit stays saved after an unchanged submit, and after the shown number was typed', async () => {
    for (const changes of [{}, { value: '100' }, { value: ' 100.0 ' }]) {
      global({ _hardLimits: { n: { max: 100 } } });
      saved({ n: 500, other: 'kept' });
      const rig = open(schemaOf({ n: def('number') }));
      expect((await rig.popUp('edit')).components[0].components[0].value).toBe('100');
      expect(await rig.edit('edit', changes)).toEqual({ n: 500, other: 'kept' });
      expect((await rig.show()).row('save')[0].disabled).toBe(true);
    }
  });

  it('a number the operator changed is saved', async () => {
    global({ _hardLimits: { n: { max: 100 } } });
    saved({ n: 500 });
    expect(await open(schemaOf({ n: def('number') })).edit('edit', { value: '40' })).toEqual({ n: 40 });
  });

  it('an unsaved change is still there after its pop-up is submitted again unchanged', async () => {
    saved({ n: 5 });
    const rig = open(schemaOf({ n: def('number') }));
    await rig.submit(await rig.popUp('edit'), { value: '7' });
    expect(await rig.edit('edit')).toEqual({ n: 7 });
  });

  it('the saved number typed over an unsaved one is what is saved', async () => {
    saved({ n: 5 });
    const rig = open(schemaOf({ n: def('number') }));
    await rig.submit(await rig.popUp('edit'), { value: '7' });
    expect(await rig.edit('edit', { value: '5' })).toEqual({ n: 5 });
  });

  it('an inherited number, text, choice, list and color are not copied into the server', async () => {
    global({ n: 9, t: 'hello', s: 'b', m: ['a', 'b'], c: '#112233' });
    const definitions: Record<string, unknown> = {
      n: def('number'), t: def('string'), s: def('select', { options: OPTIONS }), m: def('multiSelect', { options: OPTIONS }), c: def('color'),
    };
    for (const [key, definition] of Object.entries(definitions)) {
      expect(await open(schemaOf({ [key]: definition })).edit('edit')).toBeUndefined();
    }
  });

  it('a text with other line ends than the field gives back stays as saved', async () => {
    saved({ t: 'one\r\ntwo' });
    expect(await open(schemaOf({ t: def('string', { multiline: true }) })).edit('edit', { value: 'one\ntwo' })).toEqual({ t: 'one\r\ntwo' });
    expect(await open(schemaOf({ t: def('string', { multiline: true }) })).edit('edit', { value: '' })).toEqual({ t: '' });
  });

  it('a list over its limit stays saved whole, and a changed one keeps the entries the limit hid', async () => {
    global({ _hardLimits: { m: { maxItems: 2 } } });
    const schema = schemaOf({ m: def('multiSelect', { options: OPTIONS }) });
    for (const changes of [{}, { value: ['b', 'a'] }]) {
      saved({ m: ['a', 'b', 'c'] });
      expect(await open(schema).edit('edit', changes)).toEqual({ m: ['a', 'b', 'c'] });
    }
    expect(await open(schema).edit('edit', { value: ['a', 'd'] })).toEqual({ m: ['a', 'd', 'c'] });
    saved({ m: ['a', 'b', 'c'] });
    expect(await open(schema).edit('edit', { value: [] })).toEqual({ m: [] });
  });

  it('a saved pick past the 25th option, or gone from the schema, is kept and never blocks a deselect', async () => {
    const options = numbered(27, n => ({ label: `o${n}`, value: `o${n}` }));
    const many = schemaOf({ m: def('multiSelect', { options }) });
    saved({ m: ['o1', 'o27', 'old'] });
    expect(await open(many).edit('edit')).toEqual({ m: ['o1', 'o27', 'old'] });
    expect(await open(many).edit('edit', { value: ['o2'] })).toEqual({ m: ['o2', 'o27', 'old'] });
    const one = schemaOf({ s: def('select', { options }) });
    saved({ s: 'o27' });
    expect(await open(one).edit('edit')).toEqual({ s: 'o27' });
    expect(await open(one).edit('edit', { value: ['o3'] })).toEqual({ s: 'o3' });
  });

  it('a color keeps its saved form, as a preset and as a hex', async () => {
    const schema = schemaOf({ c: def('color') });
    for (const value of ['#112233', '0xe74c3c']) {
      saved({ c: value });
      expect(await open(schema).edit('edit')).toEqual({ c: value });
    }
    expect(await open(schema).edit('edit', { color_preset: ['0x3498DB'] })).toEqual({ c: '0x3498DB' });
    expect(await open(schema).edit('edit', { custom_hex: '#abc' })).toEqual({ c: '0xAABBCC' });
  });

  it('a preset picked over a saved custom hex is saved, and a changed hex wins over a picked preset', async () => {
    const schema = schemaOf({ c: def('color') });
    for (const [changes, stored] of [
      [{ color_preset: ['0x3498DB'] }, '0x3498DB'],
      [{ color_preset: ['0x3498DB'], custom_hex: '' }, '0x3498DB'],
      [{ color_preset: ['0x3498DB'], custom_hex: '#abc' }, '0xAABBCC'],
    ] as const) {
      saved({ c: '#112233' });
      const rig = open(schema);
      expect(await rig.edit('edit', changes)).toEqual({ c: stored });
      expect(rig.errors).toEqual([]);
    }
  });

  it('a saved value gone from the schema does not refuse a pick within the hard limit, and more picks than that are', async () => {
    global({ _hardLimits: { m: { maxItems: 3 } } });
    const options = ['x2', 'y', 'z', 'w'].map(value => ({ label: value, value }));
    const schema = schemaOf({ m: def('multiSelect', { options }), n: def('number', { order: 1 }) });
    saved({ m: ['x', 'y', 'z'] });
    const rig = open(schema);
    expect(await rig.edit('edit', { value: ['y', 'z', 'x2'] })).toEqual({ m: ['y', 'z', 'x2', 'x'] });
    expect(rig.errors).toEqual([]);
    expect((await rig.popUp('edit')).components[0].component.options.filter((o: any) => o.default).map((o: any) => o.value)).toEqual(['x2', 'y', 'z']);
    saved({ m: ['x', 'y', 'z'] });
    expect(await rig.edit('edit', { value: ['x2', 'y', 'z', 'w'] })).toEqual({ m: ['x', 'y', 'z'] });
    expect(rig.errors).toEqual(['\u274C **multiSelect**: Select at most 3 item(s)']);
  });

  it('a saved value gone from the schema that would take effect over the schema limit is named in the refusal', async () => {
    const definition = def('multiSelect', { options: OPTIONS, validation: { maxItems: 2 } });
    saved({ m: ['old', 'a'] });
    const rig = open(schemaOf({ m: definition }));
    expect(await rig.edit('edit', { value: ['a', 'b'] })).toEqual({ m: ['old', 'a'] });
    expect(rig.errors).toEqual(['\u274C **multiSelect**: Select at most 2 item(s), counting 1 saved value the pop-up cannot list: `old`. Change the list with Upload to remove it.']);
    expect(await rig.edit('edit', { value: ['a', 'b', 'c'] })).toEqual({ m: ['old', 'a'] });
    expect(rig.errors[1]).toBe('\u274C **multiSelect**: Select at most 2 item(s)');
  });

  it('a list emptied in its pop-up brings no option the limit hid into effect', async () => {
    global({ _hardLimits: { m: { maxItems: 2 } } });
    saved({ m: ['old', 'a', 'b', 'c'] });
    const schema = schemaOf({ m: def('multiSelect', { options: OPTIONS }) });
    expect(await open(schema).edit('edit', { value: [] })).toEqual({ m: ['old'] });
    saved({ m: ['old', 'a', 'b', 'c'] });
    expect(await open(schema).edit('edit', { value: ['d'] })).toEqual({ m: ['d', 'old', 'b', 'c'] });
  });

  it('a list emptied in its pop-up keeps the saved values it could not list, those past the limit too', async () => {
    global({ _hardLimits: { m: { maxItems: 2 } } });
    const schema = schemaOf({ m: def('multiSelect', { options: OPTIONS }) });
    for (const [before, after] of [
      [['old', 'a', 'old2'], ['old', 'old2']],
      [['old', 'a', 'b', 'old2'], ['old', 'old2']],
      [['a', 'b', 'old'], ['old']],
    ]) {
      saved({ m: before });
      expect(await open(schema).edit('edit', { value: [] })).toEqual({ m: after });
    }
  });

  const [ID1, ID2, ID3] = ['900000000000000001', '900000000000000002', '900000000000000003'];
  it.each([
    ['number', {}, 5, 6, { value: '8' }, 8],
    ['string', {}, 'one', 'two', { value: 'three' }, 'three'],
    ['select', { options: OPTIONS }, 'a', 'b', { value: ['c'] }, 'c'],
    ['multiSelect', { options: OPTIONS }, ['a'], ['a', 'b'], { value: ['c'] }, ['c']],
    ['channel', {}, ID1, ID2, { value: [ID3] }, ID3],
    ['multiChannel', {}, [ID1], [ID1, ID2], { value: [ID3] }, [ID3]],
    ['role', {}, ID1, ID2, { value: [ID3] }, ID3],
    ['multiRole', {}, [ID1], [ID1, ID2], { value: [ID3] }, [ID3]],
    ['color', {}, '#112233', '#445566', { custom_hex: '#abc' }, '0xAABBCC'],
    ['color', {}, '0xE74C3C', '0x3498DB', { color_preset: ['0x2ECC71'] }, '0x2ECC71'],
  ])('a %s saved by someone else while its pop-up was open is not overwritten by an unchanged submit', async (type, extra, before, newer, changes, stored) => {
    saved({ v: before });
    const rig = open(schemaOf({ v: def(type, extra) }));
    const modal = await rig.popUp('edit');
    saved({ v: newer });
    await rig.submit(modal);
    expect((await rig.show()).row('save')[0].disabled).toBe(true);
    await rig.save();
    expect(files.get(`${GUILD}/${MODULE}`)).toEqual({ v: newer });
    saved({ v: before });
    const again = await rig.popUp('edit');
    saved({ v: newer });
    await rig.submit(again, changes);
    await rig.save();
    expect(files.get(`${GUILD}/${MODULE}`)).toEqual({ v: stored });
  });

  it('a limit changed while the pop-up was open does not turn the number it showed into a change', async () => {
    global({ _hardLimits: { n: { max: 100 } } });
    saved({ n: 500 });
    const rig = open(schemaOf({ n: def('number') }));
    const modal = await rig.popUp('edit');
    global({ _hardLimits: { n: { max: 200 } } });
    await rig.submit(modal);
    await rig.save();
    expect(files.get(`${GUILD}/${MODULE}`)).toEqual({ n: 500 });
  });

  it('the System pop-up writes only the fields that were changed over a newer value and newer limits', async () => {
    global({ n: 5, _hardLimits: { n: { min: 1, max: 10 } } });
    const rig = open(schemaOf({ n: def('number') }), 'system');
    const modal = await rig.popUp('sysedit');
    const newer = { n: 6, _hardLimits: { n: { min: 2, max: 20 } } };
    global(newer);
    await rig.submit(modal);
    await rig.save();
    expect(files.get(`global/${MODULE}`)).toEqual(newer);
    await rig.submit(modal, { hard_max: '30' });
    await rig.save();
    expect(files.get(`global/${MODULE}`)).toEqual({ n: 6, _hardLimits: { n: { min: 2, max: 30 } } });
  });

  it('a pop-up opened before a restart is compared with the value saved now', async () => {
    saved({ n: 5 });
    const modal = await open(schemaOf({ n: def('number') })).popUp('edit');
    user += 1;
    const rig = open(schemaOf({ n: def('number') }));
    await rig.submit(modal);
    expect((await rig.show()).row('save')[0].disabled).toBe(true);
    await rig.submit(modal, { value: '7' });
    await rig.save();
    expect(files.get(`${GUILD}/${MODULE}`)).toEqual({ n: 7 });
  });

  it.each([['number', 500, '100', { max: 100 }, 'hard_max', 'max'], ['string', 'abcdef', 'abcdef', {}, 'hard_max_length', 'maxLength']])(
    'the System pop-up of a %s saves a changed limit and leaves the value', async (type, value, shown, limits, field, cap) => {
      global({ v: value, _hardLimits: { v: limits } });
      const rig = open(schemaOf({ v: def(type as string) }), 'system');
      const modal = await rig.popUp('sysedit');
      expect(modal.components[0].components[0].value).toBe(shown);
      await rig.submit(modal, { [field as string]: '200' });
      expect((await rig.show()).row('save')[0].disabled).toBe(true);
      expect(files.get(`global/${MODULE}`)).toEqual({ v: value, _hardLimits: { v: { [cap as string]: 200 } } });
      expect((await rig.edit('sysedit', { value: type === 'number' ? '30' : 'new' })).v).toBe(type === 'number' ? 30 : 'new');
    });
});

describe('a setting key with underscores', () => {
  const KEY = `max_${MODULE}_cat_items_`;
  const OPTIONS = ['a', 'b'].map(value => ({ label: value, value }));
  const ROLE = '900000000000000001';

  it.each([
    ['string', {}, { value: 'new' }, 'new'], ['number', {}, { value: '3' }, 3],
    ['select', { options: OPTIONS }, { value: ['b'] }, 'b'], ['multiSelect', { options: OPTIONS }, { value: ['b'] }, ['b']],
    ['channel', {}, { value: [ROLE] }, ROLE], ['multiChannel', {}, { value: [ROLE] }, [ROLE]],
    ['role', {}, { value: [ROLE] }, ROLE], ['multiRole', {}, { value: [ROLE] }, [ROLE]],
    ['color', {}, { custom_hex: '0x123456' }, '0x123456'],
  ])('a %s is edited and saved under its whole key', async (type, extra, changes, value) => {
    const rig = open(schemaOf({ [KEY]: def(type, extra), max: def(type, { ...extra, order: 1 }) }));
    expect(await rig.edit('edit', changes)).toEqual({ [KEY]: value });
  });

  it('a boolean is toggled, and a System limit is saved', async () => {
    const rig = open(schemaOf({ [KEY]: def('boolean') }));
    await rig.press((await rig.show()).row('toggle')[0].custom_id);
    await rig.save();
    expect(files.get(`${GUILD}/${MODULE}`)).toEqual({ [KEY]: true });
    expect(await open(schemaOf({ [KEY]: def('multiRole') }), 'system').edit('sysedit', { hard_max_items: '4' })).toEqual({ _hardLimits: { [KEY]: { maxItems: 4 } } });
  });

  it('a menu pick is recorded under the whole key, and one for an unknown key is refused', async () => {
    const rig = open(schemaOf({ [KEY]: def('select', { options: OPTIONS }) }));
    const id = (key: string) => `panel_settings_${MODULE}_dropdown_select_${key}_${MODULE}_cat`;
    expect(look(await rig.pick(id('max'), ['a'])).all).toContain('Setting "max" not found.');
    await rig.pick(id(KEY), ['b']);
    await rig.save();
    expect(files.get(`${GUILD}/${MODULE}`)).toEqual({ [KEY]: 'b' });
  });

  it('ids posted before a category change find their setting, and never a shorter key', async () => {
    const rig = open(schemaOf({ max: def('string'), max_items: def('string') }));
    const title = async (key: string) => (await rig.press(`panel_settings_${MODULE}_btn_edit_${key}_${MODULE}_old_cat`)).modal?.toJSON().custom_id;
    expect(await title('max')).toContain('_edit_max_nb117mod_');
    expect(await title('max_items')).toContain('_edit_max_items_nb117mod_');
    const gone = await rig.press(`panel_settings_${MODULE}_btn_edit_max_gone_${MODULE}_cat`);
    expect(look(gone).all).toContain('Setting "max_gone" not found.');
    for (const action of ['toggle', 'sysedit']) {
      expect(look(await rig.press(`panel_settings_${MODULE}_btn_${action}_max_gone_${MODULE}_cat`)).all).toContain('Setting "max_gone" not found.');
    }
  });

  it('a pop-up for a setting that is gone writes nothing', async () => {
    const rig = open(schemaOf({ max: def('string') }));
    const answers = ['edit', 'sysedit', 'select', 'multiselect', 'channel', 'multirole', 'color'].map(action =>
      rig.submit({ custom_id: `panel_settings_${MODULE}_modal_${action}_max_gone_${MODULE}_cat`, components: [] }));
    for (const answer of await Promise.all(answers)) expect(answer.all).toContain('Setting "max_gone" not found.');
    await rig.save();
    expect(files.size).toBe(0);
  });

  it('a key with underscores too long for its ids is named in the panel', async () => {
    const key = 'long_key_'.repeat(12);
    const view = await open(schemaOf({ [key]: def('string'), near: def('string') })).show();
    expect(view.row('edit')).toHaveLength(1);
    expect(view.all).toContain('is not shown: its key is too long for Discord. Shorten the key to at most');
  });
});

describe('an error reply', () => {
  it('built from many long labels is cut to the 2000 characters of a message', async () => {
    const settings = Object.fromEntries(numbered(6, n => [`n${n}`, def('number', { label: `${n}${'l'.repeat(500)}`, order: n })]) as Array<[string, unknown]>);
    const rig = open(schemaOf(settings));
    for (const button of (await rig.show()).row('edit')) await rig.submit((await rig.press(button.custom_id)).modal.toJSON(), { value: '50' });
    global({ _hardLimits: Object.fromEntries(Object.keys(settings).map(key => [key, { max: 10 }])) });
    await rig.save();
    expect(rig.errors).toHaveLength(1);
    expect(rig.errors[0]).toHaveLength(2000);
    expect(rig.errors[0].endsWith('...')).toBe(true);
    expect(files.has(`${GUILD}/${MODULE}`)).toBe(false);
  });
});
