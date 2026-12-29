import fs from 'fs';
import os from 'os';
import path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// NB117: a module's settings panel opens whatever its schema holds, a pop-up saves only what the operator changed, a
// setting key may hold underscores, and an error reply fits a Discord message. The panel is driven as the bot drives
// it: a press takes the custom id the panel drew, a submit answers the pop-up that press opened; data files in memory.
const files = vi.hoisted(() => new Map<string, any>());
/** The data layer refuses every write and delete while this is on. */
const refusing = vi.hoisted(() => ({ on: false }));
/** The next numbers a pop-up's mark is made of; a random one when this is empty. */
const marks = vi.hoisted(() => [] as number[]);
vi.mock('crypto', async importOriginal => {
  const real = await importOriginal<typeof import('crypto')>();
  return { ...real, randomInt: (max: number) => marks.shift() ?? real.randomInt(max) };
});
vi.mock('../../src/bot/internalSetup/utils/dataManager', async importOriginal => {
  const key = (o: any) => `${o.scope === 'global' ? 'global' : o.guildId}/${o.category}`;
  const copy = (value: any) => JSON.parse(JSON.stringify(value));
  return {
    ...(await importOriginal<object>()),
    loadData: (_name: string, o: any, fallback: any) => (files.has(key(o)) ? copy(files.get(key(o))) : fallback),
    saveData: (_name: string, o: any, data: any) => { if (!refusing.on) files.set(key(o), copy(data)); return !refusing.on; },
    deleteDataOutcome: (_name: string, o: any) => (refusing.on ? 'refused' : files.delete(key(o)) ? 'deleted' : 'absent'),
  };
});
// Who may open a panel on the web is s4PanelChecks.test.ts's; here any user may, so each test has a viewer of its own.
vi.mock('../../src/bot/internalSetup/utils/panel/panelPermissions', async importOriginal => ({
  ...(await importOriginal<object>()), webMemberRefusal: async () => null, checkPanelPermissions: () => true,
}));

import { isComponentEmoji } from '../../src/bot/internalSetup/utils/emojiHandler';
import { parseButtonCustomId, parseDropdownCustomId, parseModalCustomId } from '../../src/bot/internalSetup/utils/panel/panelCustomIds';
import { PanelWebUIAdapter } from '../../src/bot/internalSetup/utils/panel/panelWebUIAdapter';
import { buildWebModalFields } from '../../src/bot/internalSetup/utils/panel/webModalFields';
import { ChannelType, Collection } from 'discord.js';
import { getPremiumManager } from '../../src/bot/internalSetup/utils/premiumManager';
import { CUSTOM_COLOR } from '../../src/bot/internalSetup/utils/settings/settingsBuilder';
import { evaluateConditions } from '../../src/bot/internalSetup/utils/settings/settingsValidation';
import { loadSchemaFromPath, registerSettingsSchema, unregisterSettingsSchema } from '../../src/bot/internalSetup/utils/settings/settingsDiscovery';
import { createAllSettingsPanels } from '../../src/bot/internalSetup/utils/settings/settingsPanelFactory';
import { handleSettingsButton } from '../../src/bot/internalSetup/utils/settings/settingsHandlers';
import { savedMark } from '../../src/bot/internalSetup/utils/settings/settingsStorage';

const MODULE = 'nb117mod';
const GUILD = '700000000000000001';
const EMOJI = '800000000000000001';
const GONE_EMOJI = '800000000000000002';
const client = {
  emojis: { cache: new Map([[EMOJI, { available: true }], [GONE_EMOJI, { available: false }]]) },
  guilds: { cache: new Map(), fetch: async () => undefined }, users: { cache: new Map(), fetch: async () => undefined },
} as any;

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
  const row = (action: string) => parts.filter(p => new RegExp(`_btn_${action}([0-9A-F]{12})?_`).test(p.custom_id));
  return { texts, all: texts.join('\n'), sectionList: parts.find(p => p.type === 3), row };
}

let user = 0;
let dir: string;
beforeEach(() => {
  files.clear();
  refusing.on = false;
  marks.length = 0;
  user += 1;
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nb117-'));
});
afterEach(() => {
  unregisterSettingsSchema(MODULE);
  fs.rmSync(dir, { recursive: true, force: true });
  vi.restoreAllMocks();
});

/** The panel of a schema file on disk, with the presses, menu picks and submits an operator makes. */
function open(schemaJson: unknown, scope: 'guild' | 'system' = 'guild', category = 'cat') {
  const file = path.join(dir, 'settingsSchema.json');
  fs.writeFileSync(file, JSON.stringify(schemaJson));
  const schema = loadSchemaFromPath(file)!;
  registerSettingsSchema(MODULE, schema);
  const panels = createAllSettingsPanels([{ name: MODULE, displayName: 'Mod', category, path: dir, schema }]);
  const panel = panels.find(p => p.panelScope === scope)!;
  const errors: string[] = [];
  const notices: string[] = [];
  const heard = (response: any) => {
    if (response?.notification) notices.push(response.notification.message);
    return response;
  };
  const context = (fields?: unknown): any => ({
    client, guildId: GUILD, userId: `u${user}`,
    interaction: { fields, deferUpdate: async () => {}, followUp: async (m: any) => { errors.push(m.content); } },
  });
  const show = async () => look(await panel.callback(context()));
  const press = async (customId: string): Promise<any> => heard(await panel.handleButton!(context(), parseButtonCustomId(customId)!.buttonId));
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
    return look(heard(await panel.handleModal!(context(fields), parseModalCustomId(modal.custom_id)!.modalId)));
  };
  /** Presses Save when the panel offers it: Discord takes no press on a disabled button. */
  const save = async () => {
    const button = (await show()).row('save')[0];
    if (!button.disabled) await press(button.custom_id);
  };
  /** Opens the pop-up, submits it with the changes, saves, and gives what the server's file then holds. */
  const edit = async (action: string, changes: Record<string, unknown> = {}) => {
    await submit(await popUp(action), changes);
    await save();
    return files.get(`${scope === 'system' ? 'global' : GUILD}/${MODULE}`);
  };
  return { panel, errors, notices, show, press, pick, popUp, submit, save, edit };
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
    expect(view.texts.slice(0, 2)).toEqual(['## Mod Settings\n-# Configure module settings', '**string**\n_Not set_']);
  });

  it('with a section that holds no settings beside one that does: opens the empty one without calling the module empty', async () => {
    const sections = [{ id: 'main', name: 'Main', order: 0 }, { id: 'empty', name: 'Empty', order: 1 }];
    const rig = open(schemaOf({ a: def('string') }, { sections }));
    const view = look(await rig.pick((await rig.show()).sectionList.custom_id, ['empty']));
    expect(view.texts).toContain('**Empty**');
    expect(view.row('edit')).toHaveLength(0);
    expect(view.all).not.toContain('no settings to show');
  });

  it('writes a space for a backtick or a line end in a name it quotes', async () => {
    const view = await open(schemaOf({ a: def('string') }, { sections: [{ id: 'main', name: 'Main', order: 0 }, { name: 'Two`marks\nhere', order: 1 }] })).show();
    expect(view.all).toContain(`Section \`Two marks here\` of module \`${MODULE}\` is not in the section list`);
  });

  it.each([
    ['no color saved', undefined, CUSTOM_COLOR, ''],
    ['a saved preset', '0x3498DB', '0x3498DB', ''],
    ['a saved color of its own', '#aabbcc', CUSTOM_COLOR, '#AABBCC'],
  ])('with %s: its color pop-up has the one matching choice picked and the hex field to go with it', async (_name, color, picked, hex) => {
    if (color) saved({ c: color });
    const [presets, custom] = (await open(schemaOf({ c: def('color') })).popUp('edit')).components;
    expect(presets.component.options.filter((o: any) => o.default).map((o: any) => o.value)).toEqual([picked]);
    expect(custom.components[0].value).toBe(hex);
  });

  it('with a section and a setting that are null: names the section, logs the setting, shows the rest', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const view = await open(schemaOf({ a: def('string'), gone: null }, { sections: [{ id: 'main', name: 'Main', order: 0 }, null] })).show();
    expect(view.row('edit')).toHaveLength(1);
    expect(view.all).toContain('Section number 2 of module');
    expect(log.mock.calls[0][0]).toContain('[SettingsDiscovery] Setting "gone"');
  });

  it('with a section of the same id as an earlier one: lists the first by order and names the other', async () => {
    const sections = [
      { id: 'main', name: 'Late', order: 2 }, { id: 'main', name: 'Early', order: 0 }, { id: 'b', name: 'B', order: 1 }, { id: 'b', name: 'Again', order: 3 },
    ];
    const view = await open(schemaOf({ a: def('string') }, { sections })).show();
    expect(view.sectionList.options.map((o: any) => [o.value, o.label])).toEqual([['main', 'Early'], ['b', 'B']]);
    expect(view.all).toContain(`\n2 sections of module \`${MODULE}\` cannot be picked, because an earlier section has the same id: \`Late, Again\`.`);
    expect(view.row('edit')).toHaveLength(1);
  });

  it.each(['select', 'multiSelect'])('with two options of one value in a %s: its pop-up lists the first and the panel names the other', async type => {
    const options = [{ label: 'One', value: 'x' }, { label: 'Two', value: 'x' }, ...numbered(24, n => ({ label: `O${n}`, value: `o${n}` }))];
    const rig = open(schemaOf({ a: def(type, { options }) }));
    const view = await rig.show();
    expect(view.all).toContain(`\n1 option of setting \`a\` of module \`${MODULE}\` cannot be picked, because an earlier option has the same value: \`Two\`.`);
    expect(view.all).not.toContain('holds at most');
    const menu = (await rig.popUp('edit')).components[0].component;
    expect(menu.options.map((o: any) => o.label)).toEqual(['One', ...numbered(24, n => `O${n}`)]);
    expect((await open(schemaOf({ a: def('multiSelect', { options }) }), 'system').show()).all).not.toContain('cannot be picked');
  });

  it('with conditions that are not conditions: shows the setting and leaves it enabled', async () => {
    const rule = { field: 'on', operator: 'equals', value: true };
    for (const bad of ['on', 5, true, [], [rule], {}, { field: 'on' }, { field: 5, operator: 'isEmpty' }, { field: 'on', operator: 'is' }, { all: 'on' }, { any: 5 }, { all: ['on', 5] }, { all: [], any: 'on' }]) {
      const view = await open(schemaOf({ on: def('boolean', { order: 1 }), a: def('string', { conditions: { show: bad, disable: bad } }) })).show();
      expect(view.row('edit').map((button: any) => button.disabled)).toEqual([false]);
    }
  });

  it('a group skips members that are not conditions, and readable conditions work as before', () => {
    const [yes, no] = [true, false].map(value => ({ field: 'on', operator: 'equals', value }) as any);
    const met = (condition: any) => {
      const { visible, disabled } = evaluateConditions({ show: condition, disable: condition }, { on: true });
      expect(disabled).toBe(visible);
      return visible;
    };
    for (const condition of [yes, { all: [yes, 'x'] }, { any: [no, yes] }, { all: 'x', any: [yes] }, { all: [] }, { all: null, any: [] }, { all: [{ any: [yes] }] }]) expect(met(condition)).toBe(true);
    for (const condition of [no, { all: [yes, no] }, { any: [no, 'x'] }, { all: [no], any: [yes] }]) expect(met(condition)).toBe(false);
  });

  it.each([
    [[ChannelType.GuildVoice, 99, 'GuildText', null, ChannelType.GuildText], [ChannelType.GuildVoice, ChannelType.GuildText]],
    [[99, 'GuildText'], []], ['GuildText', []], [5, []], [[], []], [undefined, [ChannelType.GuildText]], [null, [ChannelType.GuildText]],
  ])('with channelTypes %j: its pop-up offers %j', async (channelTypes, offered) => {
    for (const type of ['channel', 'multiChannel']) {
      const menu = (await open(schemaOf({ a: def(type, { channelTypes }) })).popUp('edit')).components[0].component;
      expect(menu.channel_types).toEqual(offered);
    }
  });

  it('writes a section title without a space after its asterisks, with and without an icon', async () => {
    const title = async (icon?: string) => (await open(schemaOf({ a: def('string') }, { sections: [{ id: 'main', name: 'Main', icon, order: 0 }] })).show()).texts;
    expect(await title()).toContain('**Main**');
    expect(await title('\u{1F3A8}')).toContain('**\u{1F3A8} Main**');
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
    expect(rig.notices).toEqual(['**multiSelect**: Select at most 3 item(s)']);
  });

  it('a saved value gone from the schema that would take effect over the schema limit is named in the refusal', async () => {
    const definition = def('multiSelect', { options: OPTIONS, validation: { maxItems: 2 } });
    saved({ m: ['old', 'a'] });
    const rig = open(schemaOf({ m: definition }));
    expect(await rig.edit('edit', { value: ['a', 'b'] })).toEqual({ m: ['old', 'a'] });
    expect(rig.notices).toEqual(['**multiSelect**: Select at most 2 item(s), counting 1 saved value the pop-up cannot list: `old`. Change the list with Upload to remove it.']);
    expect(await rig.edit('edit', { value: ['a', 'b', 'c'] })).toEqual({ m: ['old', 'a'] });
    expect(rig.notices[1]).toBe('**multiSelect**: Select at most 2 item(s)');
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

  const changed = (label: string) => `The saved value or the limit of "${label}" changed after this pop-up was opened. Nothing was recorded; open it again.`;
  const unknown = (label: string) => `The panel does not know what this pop-up showed for "${label}". It may have been opened long ago, before the bot restarted or by someone else. Nothing was recorded; open it again.`;
  const [ID1, ID2, ID3] = ['900000000000000001', '900000000000000002', '900000000000000003'];
  it.each([
    ['number', {}, 5, 6, { value: '8' }, 'Value: 8'],
    ['string', {}, 'one', 'two', { value: 'three' }, 'Value: three'],
    ['select', { options: OPTIONS }, 'a', 'b', { value: ['c'] }, ''],
    ['multiSelect', { options: OPTIONS }, ['a'], ['a', 'b'], { value: ['c'] }, ''],
    ['channel', {}, ID1, ID2, { value: [ID3] }, ''],
    ['multiChannel', {}, [ID1], [ID1, ID2], { value: [ID3] }, ''],
    ['role', {}, ID1, ID2, { value: [ID3] }, ''],
    ['multiRole', {}, [ID1], [ID1, ID2], { value: [ID3] }, ''],
    ['color', {}, '#112233', '#445566', { custom_hex: '#abc' }, 'Custom hex: #abc'],
    ['color', {}, '0xE74C3C', '0x3498DB', { color_preset: ['0x2ECC71'] }, ''],
  ])('a %s saved by someone else while its pop-up was open is not overwritten by a submit, and the answer says so', async (type, extra, before, newer, changes, sent) => {
    saved({ v: before });
    const rig = open(schemaOf({ v: def(type, extra) }));
    const modal = await rig.popUp('edit');
    saved({ v: newer });
    await rig.submit(modal);
    expect(rig.notices).toEqual([changed(type)]);
    expect((await rig.show()).row('save')[0].disabled).toBe(true);
    await rig.save();
    expect(files.get(`${GUILD}/${MODULE}`)).toEqual({ v: newer });
    saved({ v: before });
    const again = await rig.popUp('edit');
    saved({ v: newer });
    await rig.submit(again, changes);
    expect(rig.notices[1]).toBe(changed(type) + (sent && `\nYou sent:\n${sent}`));
    await rig.save();
    expect(files.get(`${GUILD}/${MODULE}`)).toEqual({ v: newer });
    expect(await rig.edit('edit', changes)).not.toEqual({ v: newer });
  });

  const guildFile = () => files.get(`${GUILD}/${MODULE}`);
  const globalFile = () => files.get(`global/${MODULE}`);
  const dropped = (label: string, text: string) =>
    `Not saved: "${label}". The saved value or the limit changed after this change was made, so it was dropped. The panel shows what is saved now.\nThe dropped change:\n"${label}": ${text}`;

  it('a submit after the limit changed records nothing, unchanged or not', async () => {
    global({ _hardLimits: { n: { max: 100 } } });
    saved({ n: 500 });
    const rig = open(schemaOf({ n: def('number') }));
    const modal = await rig.popUp('edit');
    global({ _hardLimits: { n: { max: 200 } } });
    await rig.submit(modal);
    await rig.submit(modal, { value: '60' });
    expect(rig.notices).toEqual([changed('number'), `${changed('number')}\nYou sent:\nValue: 60`]);
    await rig.save();
    expect(guildFile()).toEqual({ n: 500 });
  });

  it('a list whose limit was lowered while its pop-up was open keeps every entry', async () => {
    global({ _hardLimits: { m: { maxItems: 3 } } });
    saved({ m: ['a', 'b', 'c'] });
    const rig = open(schemaOf({ m: def('multiSelect', { options: OPTIONS }) }));
    const modal = await rig.popUp('edit');
    global({ _hardLimits: { m: { maxItems: 1 } } });
    await rig.submit(modal, { value: ['a'] });
    await rig.save();
    expect(rig.notices).toEqual([changed('multiSelect')]);
    expect(guildFile()).toEqual({ m: ['a', 'b', 'c'] });
  });

  it.each([
    ['value', { n: 6, _hardLimits: { n: { min: 1, max: 10 } } }],
    ['limit', { n: 5, _hardLimits: { n: { min: 2, max: 20 } } }],
  ])('the System pop-up writes neither its value nor its limits over a newer %s', async (_what, newer) => {
    global({ n: 5, _hardLimits: { n: { min: 1, max: 10 } } });
    const rig = open(schemaOf({ n: def('number') }), 'system');
    const modal = await rig.popUp('sysedit');
    global(newer);
    await rig.submit(modal);
    await rig.submit(modal, { value: '7', hard_max: '30' });
    expect(rig.notices).toEqual([changed('number'), `${changed('number')}\nYou sent:\nValue: 7\nHard Limit Max: 30`]);
    await rig.save();
    expect(globalFile()).toEqual(newer);
  });

  it('the System pop-up submitted unchanged writes nothing, and a new value and limit from one submit are both saved', async () => {
    const before = { n: 5, _hardLimits: { n: { min: 1, max: 10 } } };
    global(before);
    const rig = open(schemaOf({ n: def('number') }), 'system');
    expect(await rig.edit('sysedit')).toEqual(before);
    expect(await rig.edit('sysedit', { value: '7', hard_max: '30' })).toEqual({ n: 7, _hardLimits: { n: { min: 1, max: 30 } } });
    await rig.submit(await rig.popUp('sysedit'), { value: '8' });
    expect(await rig.edit('sysedit', { hard_max: '40' })).toEqual({ n: 8, _hardLimits: { n: { min: 1, max: 40 } } });
    expect(rig.notices).toEqual([]);
  });

  it('a pop-up opened before a restart is refused, and its text is repeated when it is short', async () => {
    saved({ n: 5, t: 'one' });
    const schema = schemaOf({ n: def('number'), t: def('string', { order: 1 }) });
    const first = open(schema);
    const modal = await first.popUp('edit');
    const text = (await first.press((await first.show()).row('edit')[1].custom_id)).modal.toJSON();
    const limits = await open(schema, 'system').popUp('sysedit');
    user += 1;
    const rig = open(schema);
    await rig.submit(modal, { value: '7' });
    await rig.submit(text, { value: 'x'.repeat(701) });
    expect(rig.notices).toEqual([
      `${unknown('number')}\nYou sent:\nValue: 7`,
      `${unknown('string')}\nYou sent:\nValue: 701 characters, too long to repeat here`,
    ]);
    expect((await rig.show()).row('save')[0].disabled).toBe(true);
    await rig.save();
    const system = open(schema, 'system');
    await system.submit(limits, { hard_max: '9' });
    expect(system.notices).toEqual([`${unknown('number')}\nYou sent:\nHard Limit Max: 9`]);
    expect(guildFile()).toEqual({ n: 5, t: 'one' });
    expect(globalFile()).toBeUndefined();
  });

  it('Save leaves out a change whose saved value or limit changed after it was made, names it and saves the others', async () => {
    const schema = schemaOf({ n: def('number', { label: 'Count' }), t: def('string', { order: 1 }) });
    for (const [newer, limits] of [[{ n: 6, t: 'one' }, {}], [{ n: 5, t: 'one' }, { _hardLimits: { n: { max: 9 } } }]] as const) {
      global({});
      saved({ n: 5, t: 'one' });
      const rig = open(schema);
      const [count, text] = (await rig.show()).row('edit').map((button: any) => button.custom_id);
      await rig.submit((await rig.press(count)).modal.toJSON(), { value: '7' });
      await rig.submit((await rig.press(text)).modal.toJSON(), { value: 'two' });
      saved(newer);
      global(limits);
      await rig.save();
      expect(guildFile()).toEqual({ n: newer.n, t: 'two' });
      expect(rig.notices).toEqual([dropped('Count', '7')]);
      expect((await rig.show()).row('save')[0].disabled).toBe(true);
      expect(await rig.edit('edit', { value: '8' })).toEqual({ n: 8, t: 'two' });
    }
  });

  it('a toggle and a list left behind by a newer value are named with what they held', async () => {
    saved({ b: false, r: [] });
    const rig = open(schemaOf({ b: def('boolean'), r: def('multiRole', { order: 1 }) }));
    const button = async (action: string) => (await rig.show()).row(action)[0].custom_id;
    await rig.press(await button('on'));
    await rig.submit(await rig.popUp('edit'), { value: [ID1, ID2] });
    saved({ b: true, r: [ID3] });
    await rig.save();
    expect(rig.notices).toEqual(['Not saved: "boolean", "multiRole". The saved value or the limit changed after these changes were made, so they were dropped. The panel shows what is saved now.\n'
      + `The dropped changes:\n"boolean": Enabled\n"multiRole": <@&${ID1}>, <@&${ID2}>`]);
    expect(guildFile()).toEqual({ b: true, r: [ID3] });
    await rig.press(await button('off'));
    await rig.save();
    expect(guildFile()).toEqual({ b: false, r: [ID3] });
  });

  it('Edit, toggle and a refused submit do not carry a change over to a newer value', async () => {
    const schema = schemaOf({ n: def('number'), b: def('boolean', { order: 1 }) });
    saved({ n: 5, b: false });
    const rig = open(schema);
    await rig.submit(await rig.popUp('edit'), { value: '7' });
    const toggle = (await rig.show()).row('on')[0].custom_id;
    await rig.press(toggle);
    saved({ n: 6, b: true });
    expect((await rig.press((await rig.show()).row('edit')[0].custom_id)).modal).toBeUndefined();
    await rig.press(toggle);
    expect(rig.notices).toEqual([dropped('number', '7'), dropped('boolean', 'Enabled')]);
    expect((await rig.popUp('edit')).components[0].components[0].value).toBe('6');

    await rig.submit(await rig.popUp('edit'), { value: '7' });
    const modal = await rig.popUp('edit');
    saved({ n: 9, b: true });
    await rig.submit(modal, { value: '8' });
    expect(rig.notices[2]).toBe(`${changed('number')}\nYou sent:\nValue: 8\n${dropped('number', '7')}`);
    await rig.save();
    expect(guildFile()).toEqual({ n: 9, b: true });
  });

  it('the System panel drops a change of a value whose limit someone else changed', async () => {
    global({ n: 5 });
    const rig = open(schemaOf({ n: def('number') }), 'system');
    await rig.submit(await rig.popUp('sysedit'), { value: '7' });
    global({ n: 5, _hardLimits: { n: { max: 6 } } });
    expect((await rig.press((await rig.show()).row('sysedit')[0].custom_id)).modal).toBeUndefined();
    expect(rig.notices).toEqual([dropped('number', '7')]);
    expect(globalFile()).toEqual({ n: 5, _hardLimits: { n: { max: 6 } } });
  });

  it('two openings of one pop-up are each compared with what they showed', async () => {
    saved({ n: 5 });
    const rig = open(schemaOf({ n: def('number') }));
    const early = await rig.popUp('edit');
    saved({ n: 6 });
    const late = await rig.popUp('edit');
    expect(early.custom_id).not.toBe(late.custom_id);
    await rig.submit(early, { value: '7' });
    expect(rig.notices).toHaveLength(1);
    await rig.submit(late, { value: '8' });
    await rig.save();
    expect(rig.notices).toHaveLength(1);
    expect(guildFile()).toEqual({ n: 8 });
  });

  it.each(['category', 'cat', 'c', `${MODULE}_wxyz`])('an opening has its own id and memory at the longest key the panel shows, in the category %s', async category => {
    const base = `panel_settings_${MODULE}_modal_edit__${MODULE}_${category}`.length;
    const room = 100 - base - Math.max(0, 4 - category.length);
    const key = 'k'.repeat(room);
    saved({ [key]: 'one' });
    const rig = open(schemaOf({ [key]: def('string') }), 'guild', category);
    const early = await rig.popUp('edit');
    saved({ [key]: 'newer' });
    const late = await rig.popUp('edit');
    for (const modal of [early, late]) expect(modal.custom_id).toMatch(/^(?=.{100}$).*_edit[0-9A-Z]{4}_k/);
    expect(early.custom_id).not.toBe(late.custom_id);
    await rig.submit(early);
    await rig.save();
    expect(rig.notices).toEqual([changed('string')]);
    expect(guildFile()).toEqual({ [key]: 'newer' });
    await rig.submit(late, { value: 'two' });
    await rig.save();
    expect(rig.notices).toHaveLength(1);
    expect(guildFile()).toEqual({ [key]: 'two' });

    const view = await open(schemaOf({ [`${key}k`]: def('string') }), 'guild', category).show();
    expect(view.row('edit')).toHaveLength(0);
    expect(view.all).toContain(`Shorten the key to at most ${room} characters`);
  });

  it('only the last 25 openings are remembered', async () => {
    saved({ n: 5 });
    const rig = open(schemaOf({ n: def('number') }));
    const modals: any[] = [];
    for (let i = 0; i < 26; i++) modals.push(await rig.popUp('edit'));
    await rig.submit(modals[0], { value: '7' });
    expect(rig.notices).toEqual([`${unknown('number')}\nYou sent:\nValue: 7`]);
    await rig.submit(modals[1], { value: '8' });
    await rig.save();
    expect(guildFile()).toEqual({ n: 8 });
  });

  it('a web submit is matched to the pop-up it was opened as, and a refusal reaches the web panel', async () => {
    saved({ n: 5 });
    const { panel } = open(schemaOf({ n: def('number') }));
    const adapter = new PanelWebUIAdapter(client, new Map([[panel.id, panel]]) as never, {} as never);
    const press = (id: string) => adapter.handleWebUIButton(panel.id, id, 'web-ui-owner', GUILD);
    const openPopUp = async () => parseModalCustomId(((await press(`edit_n_${MODULE}_cat`)).data as any).modal.customId)!.modalId;
    const send = async (modalId: string, value: string) =>
      (await adapter.handleWebUIModal(panel.id, modalId, { value, _type_value: 4 }, 'web-ui-owner', GUILD)).data?.notification?.message;
    const early = await openPopUp();
    expect(await send(await openPopUp(), '7')).toBeUndefined();
    await press(`save_${MODULE}_cat`);
    expect(guildFile()).toEqual({ n: 7 });
    expect(await send(early, '8')).toBe(`${changed('number')}\nYou sent:\nValue: 8`);
    await press(`save_${MODULE}_cat`);
    expect(guildFile()).toEqual({ n: 7 });
  });

  it("the console's submit without a pop-up is based on the value saved at that moment", async () => {
    global({ _hardLimits: { n: { max: 100 } } });
    saved({ n: 5 });
    const rig = open(schemaOf({ n: def('number') }));
    const adapter = new PanelWebUIAdapter(client, new Map([[rig.panel.id, rig.panel]]) as never, {} as never);
    const OWNER = 'web-ui-owner';
    const send = (modalId: string, fields: Record<string, unknown>) => adapter.handleWebUIModal(rig.panel.id, modalId, fields, OWNER, GUILD);
    const save = () => adapter.handleWebUIButton(rig.panel.id, `save_${MODULE}_cat`, OWNER, GUILD);
    expect(await send(`edit_n_${MODULE}_cat`, { value: '7' })).toMatchObject({ success: true });
    saved({ n: 6 });
    const second = await send(`edit_n_${MODULE}_cat`, { value: '8' });
    expect(second.data?.notification?.message).toBe(dropped('number', '7'));
    expect((await save()).data?.notification).toBeUndefined();
    expect(guildFile()).toEqual({ n: 8 });

    const typed = await send(`edit_n_${MODULE}_cat`, { value: '9', _type_value: 4 });
    expect(typed.data?.notification?.message).toBe(`${unknown('number')}\nYou sent:\nValue: 9`);
    await save();
    expect(guildFile()).toEqual({ n: 8 });
  });

  /** The console's calls: the adapter's methods with fields that carry no type. */
  const consoleOf = (panel: any) => {
    const adapter = new PanelWebUIAdapter(client, new Map([[panel.id, panel]]) as never, {} as never);
    return {
      modal: async (modalId: string, fields: Record<string, unknown>) => {
        const answer = await adapter.handleWebUIModal(panel.id, modalId, fields, 'web-ui-owner', GUILD);
        expect(answer.success).toBe(true);
        return answer.data?.notification?.message;
      },
      save: () => adapter.handleWebUIButton(panel.id, `save_${MODULE}_cat`, 'web-ui-owner', GUILD),
    };
  };

  it("a field the console's submit leaves out stays as it is, and an empty one it sends clears the limit", async () => {
    const limits = { n: { min: 1, max: 10 } };
    global({ n: 5, _hardLimits: limits });
    const smdb = consoleOf(open(schemaOf({ n: def('number') }), 'system').panel);
    const id = `sysedit_n_${MODULE}_cat`;
    expect(await smdb.modal(id, { value: '7' })).toBeUndefined();
    expect(globalFile()).toEqual({ n: 5, _hardLimits: limits });
    await smdb.save();
    expect(globalFile()).toEqual({ n: 7, _hardLimits: limits });
    await smdb.modal(id, { hard_max: '20' });
    expect(globalFile()).toEqual({ n: 7, _hardLimits: { n: { min: 1, max: 20 } } });
    await smdb.modal(id, { hard_max: '' });
    expect(globalFile()).toEqual({ n: 7, _hardLimits: { n: { min: 1 } } });
  });

  it.each([
    ['edit', def('string'), 'one', 'value'], ['edit', def('number'), 5, 'value'],
    ['select', def('select', { options: OPTIONS }), 'a', 'value'], ['multiselect', def('multiSelect', { options: OPTIONS }), ['a'], 'value'],
    ['multirole', def('multiRole'), [ID1], 'value'], ['color', def('color'), '#112233', 'color_preset, custom_hex'],
  ])("a console's %s submit with none of the pop-up's fields records nothing and names them", async (action, definition, value, names) => {
    saved({ v: value });
    const rig = open(schemaOf({ v: definition }));
    const smdb = consoleOf(rig.panel);
    for (const fields of [{}, { valeu: 'x' }]) {
      expect(await smdb.modal(`${action}_v_${MODULE}_cat`, fields)).toBe(`Nothing was recorded: the submit holds no field of this pop-up. Its fields: ${names}.`);
    }
    await smdb.save();
    expect(guildFile()).toEqual({ v: value });
  });

  it("the console sets a multiSelect to several values, to one and to none", async () => {
    const smdb = consoleOf(open(schemaOf({ m: def('multiSelect', { options: OPTIONS }) })).panel);
    for (const [value, stored] of [[['a', 'b'], ['a', 'b']], ['c', ['c']], [[], []]]) {
      expect(await smdb.modal(`multiselect_m_${MODULE}_cat`, { value })).toBeUndefined();
      await smdb.save();
      expect(guildFile()).toEqual({ m: stored });
    }
  });

  it("a limit saved from an older pop-up does not renew an unsaved value made on another saved value", async () => {
    global({ n: 5 });
    const rig = open(schemaOf({ n: def('number') }), 'system');
    const first = await rig.popUp('sysedit');
    global({ n: 6 });
    await rig.submit(await rig.popUp('sysedit'), { value: '7' });
    global({ n: 5 });
    await rig.submit(first, { hard_max: '20' });
    expect(rig.notices).toEqual([]);
    await rig.save();
    expect(globalFile()).toEqual({ n: 5, _hardLimits: { n: { max: 20 } } });
    expect(rig.notices).toEqual([dropped('number', '7')]);
  });

  it.each([['channel', ID1, null], ['multiChannel', [ID1], []], ['role', ID1, null], ['multiRole', [ID1], []]])(
    "an empty text the console sends for a %s empties it, and a number or null does not", async (type, value, emptied) => {
      saved({ v: value });
      const smdb = consoleOf(open(schemaOf({ v: def(type as string) })).panel);
      const id = `${(type as string).toLowerCase()}_v_${MODULE}_cat`;
      for (const sent of [0, 900000000000000, [900000000000000]]) {
        expect(await smdb.modal(id, { value: sent })).toBe(`"${type}": an id must be sent as text, in quotes; the value was not changed.`);
      }
      expect(await smdb.modal(id, { value: null })).toBe('Nothing was recorded: the submit holds no field of this pop-up. Its fields: value.');
      await smdb.save();
      expect(guildFile()).toEqual({ v: value });
      expect(await smdb.modal(id, { value: '' })).toBeUndefined();
      await smdb.save();
      expect(guildFile()).toEqual({ v: emptied });
    });

  it('a number or a boolean the console sends is read as its text, and null as a field left out', async () => {
    global({ n: 5, b: true, t: 'x', _hardLimits: { n: { min: -5, max: 10 } } });
    const schema = schemaOf({ n: def('number'), b: def('boolean'), t: def('string'), s: def('select', { options: [{ label: 'Zero', value: '0' }] }) });
    const system = consoleOf(open(schema, 'system').panel);
    expect(await system.modal(`sysedit_n_${MODULE}_cat`, { hard_max: 0, hard_min: null })).toBeUndefined();
    expect(globalFile()._hardLimits).toEqual({ n: { min: -5, max: 0 } });
    global({ n: 5, b: true, t: 'x' });
    const guild = consoleOf(open(schema).panel);
    for (const [id, value] of [['edit_n', 7], ['edit_b', false], ['edit_t', false], ['select_s', 0]]) {
      expect(await guild.modal(`${id}_${MODULE}_cat`, { value })).toBeUndefined();
    }
    await guild.save();
    expect(guildFile()).toEqual({ n: 7, b: false, t: 'false', s: '0' });
  });

  it.each([true, false, undefined])('an on/off setting saved as %s takes only true and false from the console, in any letter case', async before => {
    const stored = before === undefined ? { n: 1 } : { b: before };
    saved(stored);
    const smdb = consoleOf(open(schemaOf({ b: def('boolean', { label: 'Flag' }), n: def('number') })).panel);
    const id = `edit_b_${MODULE}_cat`;
    for (const [value, read] of [[1, '"1"'], [0, '"0"'], ['', 'an empty text'], ['yes', '"yes"']]) {
      expect(await smdb.modal(id, { value })).toBe(`"Flag": ${read} is neither true nor false; the value was not changed.`);
    }
    await smdb.save();
    expect(guildFile()).toEqual(stored);
    for (const [value, taken] of [['TRUE', true], ['false', false], [true, true], ['False', false]]) {
      expect(await smdb.modal(id, { value })).toBeUndefined();
      await smdb.save();
      expect(guildFile().b).toBe(taken);
    }
  });

  it('a number the console sends for a text setting is refused on both panels, and the text in quotes is taken whole', async () => {
    const reason = 'a number must be sent as text, in quotes, or it can lose digits; the value was not changed';
    const schema = schemaOf({ t: def('string') });
    saved({ t: 'x' });
    global({ t: 'x' });
    const guild = consoleOf(open(schema).panel);
    const system = consoleOf(open(schema, 'system').panel);
    for (const value of [900000000000000000, 1.5, 0]) {
      expect(await guild.modal(`edit_t_${MODULE}_cat`, { value })).toBe(`"string": ${reason}.`);
      expect(await system.modal(`sysedit_t_${MODULE}_cat`, { value })).toBe(`Value: ${reason}`);
    }
    await guild.save();
    await system.save();
    expect([guildFile(), globalFile()]).toEqual([{ t: 'x' }, { t: 'x' }]);
    expect(await guild.modal(`edit_t_${MODULE}_cat`, { value: '900000000000000001' })).toBeUndefined();
    expect(await system.modal(`sysedit_t_${MODULE}_cat`, { value: '1.10' })).toBeUndefined();
    await guild.save();
    await system.save();
    expect([guildFile(), globalFile()]).toEqual([{ t: '900000000000000001' }, { t: '1.10' }]);
  });

  it.each([
    ['select', 'a', 'b'], ['multiSelect', ['a'], 'b'], ['channel', ID1, ID2], ['multiChannel', [ID1], ID2],
    ['role', ID1, ID2], ['multiRole', [ID1], ID2], ['color', '#112233', '#445566'],
  ])("the console's edit submit for a %s is refused and names the id that takes its value", async (type, value, sent) => {
    saved({ v: value });
    const smdb = consoleOf(open(schemaOf({ v: def(type as string, { options: OPTIONS }) })).panel);
    const own = `${(type as string).toLowerCase()}_v_${MODULE}_cat`;
    const fields = type === 'color' ? 'color_preset, custom_hex' : 'value';
    expect(await smdb.modal(`edit_v_${MODULE}_cat`, { value: sent }))
      .toBe(`Nothing was recorded: a ${type} setting takes its value through ${own}, not through edit. Its fields: ${fields}.`);
    await smdb.save();
    expect(guildFile()).toEqual({ v: value });
    expect(await smdb.modal(own, { [type === 'color' ? 'custom_hex' : 'value']: sent })).toBeUndefined();
    await smdb.save();
    expect(guildFile()).not.toEqual({ v: value });
  });

  it.each<[string, string, unknown, unknown, string]>([
    ['select', 'role', ID1, 900000000000000000, 'role'], ['multiselect', 'multiRole', [ID1], [900000000000000000], 'multirole'], ['select', 'string', 'x', 1.1, 'edit'],
    ['role', 'boolean', true, '', 'edit'], ['select', 'boolean', true, 'yes', 'edit'], ['sysedit', 'boolean', true, 'false', 'edit'], ['color', 'number', 5, '7', 'edit'],
  ])("the console's %s submit for a %s is refused and names the id of its own type", async (action, type, value, sent, own) => {
    saved({ v: value });
    const smdb = consoleOf(open(schemaOf({ v: def(type) })).panel);
    expect(await smdb.modal(`${action}_v_${MODULE}_cat`, { value: sent }))
      .toBe(`Nothing was recorded: a ${type} setting takes its value through ${own}_v_${MODULE}_cat, not through ${action}. Its fields: value.`);
    await smdb.save();
    expect(guildFile()).toEqual({ v: value });
  });

  it("a value refused in the console's submit and one refused in Discord both come back with their reason", async () => {
    global({ _hardLimits: { n: { max: 10 } } });
    saved({ n: 5, c: '#112233' });
    const schema = schemaOf({ n: def('number', { label: 'Count' }), c: def('color') });
    const smdb = consoleOf(open(schema).panel);
    const id = `edit_n_${MODULE}_cat`;
    expect(await smdb.modal(id, { value: '10m' })).toBe('"Count": "10m" is not a number (allowed up to 10); the value was not changed.');
    const over = '"Count": "11" refused: Value must be at most 10 (allowed up to 10); the value was not changed.';
    expect(await smdb.modal(id, { value: '11' })).toBe(over);
    expect(await smdb.modal(`color_c_${MODULE}_cat`, { custom_hex: 'red' })).toBe('Invalid hex color format');
    await smdb.modal(id, { value: '7' });
    saved({ n: 6, c: '#112233' });
    expect(await smdb.modal(id, { value: '11' })).toBe(`${over}\n${dropped('Count', '7')}`);
    await smdb.save();
    expect(guildFile()).toEqual({ n: 6, c: '#112233' });
    const system = consoleOf(open(schema, 'system').panel);
    expect(await system.modal(`sysedit_n_${MODULE}_cat`, { hard_max: '9x' })).toBe('Hard Limit Max: "9x" is not a number\nHard limits were not changed.');
    expect(globalFile()).toEqual({ _hardLimits: { n: { max: 10 } } });

    const rig = open(schema);
    await rig.submit(await rig.popUp('edit'), { value: '10m' });
    expect(rig.notices).toEqual(['**Count**: "10m" is not a number (allowed up to 10); the value was not changed.']);
  });

  it('the module button does what its label offered when the module was switched after it was drawn', async () => {
    const schema = schemaOf({ n: def('number') });
    for (const enabled of [true, false]) {
      global({ _moduleEnabled: enabled });
      const rig = open(schema, 'system');
      const button = (await rig.show()).row(enabled ? 'modoff' : 'modon')[0];
      expect(button.label).toBe(enabled ? 'Module: Enabled' : 'Module: Disabled');
      global({ _moduleEnabled: !enabled, n: 1 });
      const drawn = look(await rig.press(button.custom_id));
      expect(drawn.row(enabled ? 'modon' : 'modoff')).toHaveLength(1);
      expect(globalFile()).toEqual({ _moduleEnabled: !enabled, n: 1 });
      global({ _moduleEnabled: enabled });
      await rig.press(button.custom_id);
      await rig.press(button.custom_id);
      expect(globalFile()._moduleEnabled ?? true).toBe(!enabled);
      await rig.press(`panel_settings_global_${MODULE}_btn_modtoggle_${MODULE}_cat`);
      expect(globalFile()._moduleEnabled ?? true).toBe(enabled);
    }
  });

  it('Save on a panel whose unsaved change was forgotten says that nothing was saved', async () => {
    saved({ n: 5 });
    const schema = schemaOf({ n: def('number') });
    const before = open(schema);
    await before.submit(await before.popUp('edit'), { value: '7' });
    const button = (await before.show()).row('save')[0].custom_id;
    user += 1;
    const rig = open(schema);
    await rig.press(button);
    expect(rig.notices).toEqual(['Nothing was saved: this panel holds no unsaved changes. Changes made before the bot restarted, or left for more than 30 minutes, are forgotten.']);
    expect(guildFile()).toEqual({ n: 5 });
  });

  it.each(['guild', 'system'] as const)('an on/off button on the %s panel does what it said when the value changed after it was drawn', async scope => {
    const store = (values: Record<string, unknown>) => (scope === 'guild' ? saved(values) : global(values));
    const file = () => (scope === 'guild' ? guildFile() : globalFile());
    for (const [drawn, action, newer] of [[false, 'on', true], [true, 'off', false]] as const) {
      store({ b: drawn });
      const rig = open(schemaOf({ b: def('boolean') }), scope);
      const button = (await rig.show()).row(action)[0];
      expect(button.label).toBe(action === 'on' ? 'Enable' : 'Disable');
      store({ b: newer });
      await rig.press(button.custom_id);
      expect((await rig.show()).row('save')[0].disabled).toBe(true);
      expect(file()).toEqual({ b: newer });
      store({ b: drawn });
      await rig.press(button.custom_id);
      await rig.press(button.custom_id);
      await rig.save();
      expect(file()).toEqual({ b: newer });
    }
  });

  it('an on/off button posted with the older id still turns the value over', async () => {
    saved({ b: false });
    const rig = open(schemaOf({ b: def('boolean') }));
    await rig.press(`panel_settings_${MODULE}_btn_toggle_b_${MODULE}_cat`);
    await rig.save();
    expect(guildFile()).toEqual({ b: true });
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

  it('two openings that draw the same mark still get ids of their own', async () => {
    saved({ n: 5 });
    marks.push(7, 7, 8);
    const rig = open(schemaOf({ n: def('number') }));
    const early = await rig.popUp('edit');
    saved({ n: 6 });
    const late = await rig.popUp('edit');
    expect(late.custom_id).not.toBe(early.custom_id);
    await rig.submit(early, { value: '7' });
    expect(rig.notices).toEqual([`${changed('number')}\nYou sent:\nValue: 7`]);
  });

  it.each<[string, unknown, string[], unknown, string]>([
    ['channel', ID1, [ID2], ID3, `<#${ID2}>`], ['multiChannel', [ID1], [ID1, ID2], [ID3], `<#${ID1}>, <#${ID2}>`],
    ['role', ID1, [ID2], ID3, `<@&${ID2}>`], ['channel', ID1, [], ID3, '(empty)'],
  ])('a dropped change of a %s from %j to %j is named as Discord shows it', async (type, before, picked, newer, text) => {
    saved({ v: before });
    const rig = open(schemaOf({ v: def(type) }));
    await rig.submit(await rig.popUp('edit'), { value: picked });
    saved({ v: newer });
    await rig.save();
    expect(rig.notices).toEqual([dropped(type, text)]);
  });

  it('a dropped change that turned a setting off is named as Disabled', async () => {
    saved({ b: true });
    const rig = open(schemaOf({ b: def('boolean') }));
    await rig.press((await rig.show()).row('off')[0].custom_id);
    saved({ b: false });
    await rig.save();
    expect(rig.notices).toEqual([dropped('boolean', 'Disabled')]);
  });

  it('two dropped texts share the room: one of 350 characters is repeated and one of 351 is counted', async () => {
    saved({ a: 'x', b: 'x' });
    const rig = open(schemaOf({ a: def('string', { label: 'One' }), b: def('string', { label: 'Two', order: 1 }) }));
    const buttons = (await rig.show()).row('edit').map((button: any) => button.custom_id);
    for (const [i, length] of [351, 350].entries()) await rig.submit((await rig.press(buttons[i])).modal.toJSON(), { value: 'y'.repeat(length) });
    saved({ a: 'z', b: 'z' });
    await rig.save();
    expect(rig.notices).toHaveLength(1);
    expect(rig.notices[0].split('\n').slice(1)).toEqual(['The dropped changes:', '"One": 351 characters, too long to repeat here', `"Two": ${'y'.repeat(350)}`]);
  });

  it('an unsaved change of a setting that a module update removed is dropped by its key', async () => {
    saved({ n: 5 });
    const before = open(schemaOf({ n: def('number'), t: def('string', { order: 1 }) }));
    await before.submit(await before.popUp('edit'), { value: '7' });
    const updated = open(schemaOf({ t: def('string') }));
    await updated.save();
    expect(updated.notices).toEqual([dropped('n', '7')]);
    expect(guildFile()).toEqual({ n: 5 });
  });

  it('a saved text with bare carriage returns stays as saved when the field gives back line feeds', async () => {
    saved({ t: 'one\rtwo' });
    expect(await open(schemaOf({ t: def('string', { multiline: true }) })).edit('edit', { value: 'one\ntwo' })).toEqual({ t: 'one\rtwo' });
  });

  it('a text that reads as the same number is still a changed text', async () => {
    saved({ t: '5' });
    expect(await open(schemaOf({ t: def('string') })).edit('edit', { value: '5.0' })).toEqual({ t: '5.0' });
  });

  it('a refused submit repeats an emptied text as empty', async () => {
    saved({ t: 'one' });
    const rig = open(schemaOf({ t: def('string') }));
    const modal = await rig.popUp('edit');
    saved({ t: 'two' });
    await rig.submit(modal, { value: '' });
    expect(rig.notices).toEqual([`${changed('string')}\nYou sent:\nValue: (empty)`]);
  });

  it('a refused System submit repeats the changed limit alone, without the spaces around it', async () => {
    const limits = { _hardLimits: { n: { max: 10 } } };
    global({ n: 5, ...limits });
    const rig = open(schemaOf({ n: def('number') }), 'system');
    const modal = await rig.popUp('sysedit');
    global({ n: 6, ...limits });
    await rig.submit(modal, { value: '', hard_max: ' 30 ' });
    expect(rig.notices).toEqual([`${changed('number')}\nYou sent:\nHard Limit Max: 30`]);
  });

  it('a refused color submit repeats a changed hex without the spaces around it, and not the hex it showed', async () => {
    saved({ c: '#aabbcc' });
    const rig = open(schemaOf({ c: def('color') }));
    const modal = await rig.popUp('edit');
    saved({ c: '#445566' });
    await rig.submit(modal);
    await rig.submit(modal, { custom_hex: ' #abc ' });
    expect(rig.notices).toEqual([changed('color'), `${changed('color')}\nYou sent:\nCustom hex: #abc`]);
  });

  it.each(['multiSelect', 'multiChannel', 'multiRole'])("the console's System submit for a %s with no field names its two limits", async type => {
    const smdb = consoleOf(open(schemaOf({ v: def(type, { options: OPTIONS }) }), 'system').panel);
    expect(await smdb.modal(`sysedit_v_${MODULE}_cat`, {})).toBe('Nothing was recorded: the submit holds no field of this pop-up. Its fields: hard_min_items, hard_max_items.');
  });

  it('more roles than the hard limit allows are refused at Save', async () => {
    global({ _hardLimits: { r: { maxItems: 1 } } });
    saved({ r: [ID1] });
    const rig = open(schemaOf({ r: def('multiRole') }));
    expect(await rig.edit('edit', { value: [ID2, ID3] })).toEqual({ r: [ID1] });
    expect(rig.notices).toEqual(['**multiRole**: Select at most 1 item(s)']);
  });

  it('two saved values the pop-up cannot list are both named in the refusal', async () => {
    saved({ m: ['old', 'old2', 'a'] });
    const rig = open(schemaOf({ m: def('multiSelect', { options: OPTIONS, validation: { maxItems: 3 } }) }));
    expect(await rig.edit('edit', { value: ['a', 'b'] })).toEqual({ m: ['old', 'old2', 'a'] });
    expect(rig.notices).toEqual(['**multiSelect**: Select at most 3 item(s), counting 2 saved values the pop-up cannot list: `old, old2`. Change the list with Upload to remove them.']);
  });

  it('an entry the limit hid is saved once when it is picked again', async () => {
    global({ _hardLimits: { m: { maxItems: 2 } } });
    saved({ m: ['a', 'b', 'c'] });
    expect(await open(schemaOf({ m: def('multiSelect', { options: OPTIONS }) })).edit('edit', { value: ['a', 'c'] })).toEqual({ m: ['a', 'c'] });
  });

  it('a number over its limit is repeated without the spaces around it', async () => {
    global({ _hardLimits: { n: { max: 10 } } });
    const rig = open(schemaOf({ n: def('number') }));
    await rig.submit(await rig.popUp('edit'), { value: ' 11 ' });
    expect(rig.notices).toEqual(['**number**: "11" refused: Value must be at most 10 (allowed up to 10); the value was not changed.']);
  });

  it("the console's System submit takes a JSON number for a number setting", async () => {
    global({ n: 5 });
    const smdb = consoleOf(open(schemaOf({ n: def('number') }), 'system').panel);
    expect(await smdb.modal(`sysedit_n_${MODULE}_cat`, { value: 7 })).toBeUndefined();
    await smdb.save();
    expect(globalFile()).toEqual({ n: 7 });
  });

  it.each([['number', 5], ['string', 'one']])('a System submit whose value of a %s holds only spaces leaves the value', async (type, value) => {
    global({ v: value });
    const rig = open(schemaOf({ v: def(type as string) }), 'system');
    expect(await rig.edit('sysedit', { value: '  ' })).toEqual({ v: value });
    expect(rig.notices).toEqual([]);
  });

  it('a saved limit that is no whole number does not refuse a System submit that leaves it alone', async () => {
    const limits = { _hardLimits: { n: { max: 10.5 } } };
    global({ n: 5, ...limits });
    const rig = open(schemaOf({ n: def('number', { validation: { integer: true } }) }), 'system');
    expect(await rig.edit('sysedit', { value: '7' })).toEqual({ n: 7, ...limits });
    expect(rig.notices).toEqual([]);
  });

  it('a hard limit that could not be written is told and leaves the saved one', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const before = { n: 5, _hardLimits: { n: { max: 10 } } };
    global(before);
    const rig = open(schemaOf({ n: def('number') }), 'system');
    const modal = await rig.popUp('sysedit');
    refusing.on = true;
    await rig.submit(modal, { hard_max: '20' });
    expect(rig.notices).toEqual(['Hard limits not saved: the settings could not be written now; try again shortly.']);
    expect(globalFile()).toEqual(before);
  });

  it("a list the console sends for a one-choice setting counts by its first entry, so the choice in effect is not copied into the server", async () => {
    global({ s: 'a' });
    const smdb = consoleOf(open(schemaOf({ s: def('select', { options: OPTIONS }) })).panel);
    expect(await smdb.modal(`select_s_${MODULE}_cat`, { value: ['a', 'b'] })).toBeUndefined();
    await smdb.save();
    expect(guildFile()).toBeUndefined();
  });

  it('an older pop-up submitted unchanged does not take back a change made after it opened', async () => {
    saved({ r: [ID1] });
    const rig = open(schemaOf({ r: def('multiRole') }));
    const early = await rig.popUp('edit');
    await rig.submit(await rig.popUp('edit'), { value: [ID2] });
    await rig.submit(early);
    await rig.save();
    expect(guildFile()).toEqual({ r: [ID2] });
  });

  it('a saved lower case hex keeps its form when its pop-up is submitted unchanged or with spaces around it', async () => {
    for (const changes of [{}, { custom_hex: ' #AABBCC ' }]) {
      saved({ c: '#aabbcc' });
      expect(await open(schemaOf({ c: def('color') })).edit('edit', changes)).toEqual({ c: '#aabbcc' });
    }
  });

  it('a color submit with neither a preset nor a hex asks for a hex', async () => {
    saved({ c: '#112233' });
    const rig = open(schemaOf({ c: def('color') }));
    await rig.submit(await rig.popUp('edit'), { color_preset: [], custom_hex: '' });
    expect(rig.notices).toEqual(['Please enter a custom hex value']);
  });

  it.each([['select', 'b'], ['role', ID2]])("a %s the console sets as this person's first action on the panel is there for Save", async (type, value) => {
    const { panel } = open(schemaOf({ v: def(type, { options: OPTIONS }) }));
    const adapter = new PanelWebUIAdapter(client, new Map([[panel.id, panel]]) as never, {} as never);
    await adapter.handleWebUIModal(panel.id, `${type}_v_${MODULE}_cat`, { value }, `u${user}`, GUILD);
    await adapter.handleWebUIButton(panel.id, `save_${MODULE}_cat`, `u${user}`, GUILD);
    expect(guildFile()).toEqual({ v: value });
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
    await rig.press((await rig.show()).row('on')[0].custom_id);
    await rig.save();
    expect(files.get(`${GUILD}/${MODULE}`)).toEqual({ [KEY]: true });
    expect(await open(schemaOf({ [KEY]: def('multiRole') }), 'system').edit('sysedit', { hard_max_items: '4' })).toEqual({ _hardLimits: { [KEY]: { maxItems: 4 } } });
  });

  it('a menu other than the section list is refused and records nothing', async () => {
    const rig = open(schemaOf({ [KEY]: def('select', { options: OPTIONS }) }));
    const answer = await rig.pick(`panel_settings_${MODULE}_dropdown_select_${KEY}_${MODULE}_cat`, ['b']);
    expect(answer.notification!.message).toBe('Unknown menu: select');
    expect(look(answer).all).toContain('Mod Settings');
    expect((await rig.show()).row('save')[0].disabled).toBe(true);
    await rig.save();
    expect(files.size).toBe(0);
  });

  it('ids posted before a category change find their setting, and never a shorter key', async () => {
    const rig = open(schemaOf({ max: def('string'), max_items: def('string') }));
    const title = async (key: string) => (await rig.press(`panel_settings_${MODULE}_btn_edit_${key}_${MODULE}_old_cat`)).modal?.toJSON().custom_id;
    expect(await title('max')).toMatch(/_edit[0-9A-Z]{4}_max_nb117mod_cat$/);
    expect(await title('max_items')).toMatch(/_edit[0-9A-Z]{4}_max_items_nb117mod_cat$/);
    const gone = await rig.press(`panel_settings_${MODULE}_btn_edit_max_gone_${MODULE}_cat`);
    expect(gone.notification.message).toBe('Setting "max_gone" not found.');
    expect(look(gone).all).toContain('Mod Settings');
    for (const action of ['toggle', 'on', 'off', 'sysedit']) {
      expect((await rig.press(`panel_settings_${MODULE}_btn_${action}_max_gone_${MODULE}_cat`)).notification.message).toBe('Setting "max_gone" not found.');
    }
  });

  it('a pop-up for a setting that is gone writes nothing', async () => {
    const rig = open(schemaOf({ max: def('string') }));
    const answers = ['edit', 'sysedit', 'select', 'multiselect', 'channel', 'multirole', 'color'].map(action =>
      rig.submit({ custom_id: `panel_settings_${MODULE}_modal_${action}_max_gone_${MODULE}_cat`, components: [] }));
    for (const answer of await Promise.all(answers)) expect(answer.all).toContain('Mod Settings');
    expect(rig.notices).toEqual(answers.map(() => 'Setting "max_gone" not found.'));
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
  it('built from many long labels is cut to the 2000 characters of a message, its sign included', async () => {
    const OPTIONS = ['a', 'b'].map(value => ({ label: value, value }));
    const settings = Object.fromEntries(numbered(6, n => [`n${n}`, def('multiSelect', { label: `${n}${'l'.repeat(500)}`, order: n, options: OPTIONS, validation: { maxItems: 1 } })]) as Array<[string, unknown]>);
    const rig = open(schemaOf(settings));
    for (const button of (await rig.show()).row('edit')) await rig.submit((await rig.press(button.custom_id)).modal.toJSON(), { value: ['a', 'b'] });
    await rig.save();
    expect(rig.notices).toHaveLength(1);
    expect(rig.notices[0]).toHaveLength(1998);
    expect(rig.notices[0].endsWith('...')).toBe(true);
    expect(files.has(`${GUILD}/${MODULE}`)).toBe(false);
  });
});

describe('NB134: Reset All, Upload, Save and the module button', () => {
  const guildFile = () => files.get(`${GUILD}/${MODULE}`);
  const globalFile = () => files.get(`global/${MODULE}`);
  const NOW = 'the settings could not be written now (the data is not ready or the database is unavailable)';
  const schema = schemaOf({ n: def('number', { label: 'Count' }), t: def('string', { label: 'Title', order: 1 }) });
  const WAYS = ['Discord', 'web', 'console'] as const;
  type Way = typeof WAYS[number];

  /** One viewer's presses and submits by one way in; every answer is the drawn panel with its message. */
  function viewer(scope: 'guild' | 'system', way: Way, who = `u${user}`) {
    const { panel } = open(schema, scope);
    const adapter = new PanelWebUIAdapter(client, new Map([[panel.id, panel]]) as never, {} as never);
    const followUps: unknown[] = [];
    const context = (fields?: unknown): any => ({
      client, guildId: GUILD, userId: who,
      interaction: { fields, deferUpdate: async () => {}, followUp: async (m: unknown) => { followUps.push(m); } },
    });
    /** The view this viewer looks at; a pop-up opens over it. */
    let view = '';
    const seen = (answer: any) => {
      if (!answer.modal) view = JSON.stringify(answer);
      return answer;
    };
    const show = async () => { seen(await panel.callback(context())); };
    /** Presses the button as this viewer's view drew it. */
    const press = async (action: string): Promise<any> => {
      const mark = new RegExp(`_btn_${action}([0-9A-F]{12})_`).exec(view)?.[1] ?? '';
      const id = `${action}${mark}_${MODULE}_cat`;
      if (way === 'Discord') return seen(await panel.handleButton!(context(), id));
      const answer = await adapter.handleWebUIButton(panel.id, `panel_${panel.id}_btn_${id}`, who, GUILD);
      expect(answer.success).toBe(true);
      return seen(answer.data);
    };
    const idOf = (opened: any) => parseModalCustomId(way === 'Discord' ? opened.modal.toJSON().custom_id : opened.modal.customId)!.modalId;
    const submit = async (modalId: string, fields: Record<string, unknown>): Promise<any> => {
      if (way === 'Discord') return seen(await panel.handleModal!(context(await buildWebModalFields(fields, client, null)), modalId));
      const answer = await adapter.handleWebUIModal(panel.id, modalId, fields, who, GUILD);
      expect(answer.success).toBe(true);
      return seen(answer.data);
    };
    const text = (id: string, value: string) => (way === 'console' ? { [id]: value } : { [id]: value, [`_type_${id}`]: 4 });
    const upload = (settings: unknown) => {
      const body = JSON.stringify(settings);
      return way === 'console' ? { _file_json_file: body } : { _type_json_file: 19, _file_json_file: Buffer.from(body).toString('base64'), _filename_json_file: 'x.json' };
    };
    /** Opens the pop-up as this way does (the console has none) and gives the id its submit goes to. */
    const opened = async (action: string) => (way === 'console' ? `${action}_${MODULE}_cat` : idOf(await press(action)));
    const change = async (value: string) => submit(await opened(`${scope === 'guild' ? 'edit' : 'sysedit'}_n`), text('value', value));
    const reset = async (typed = 'RESET') => submit(await opened('reset'), text('confirm_text', typed));
    const send = async (settings: unknown) => submit(await opened('upload'), upload(settings));
    return { show, press, idOf, submit, text, upload, opened, change, reset, send, followUps };
  }

  const reason = (answer: any) => answer?.notification?.message;
  const drawnPanel = (answer: any) => expect(JSON.stringify(answer)).toContain('Mod Settings');

  it.each(WAYS)('%s: each refused write draws the panel with its reason and leaves what is saved', async way => {
    for (const scope of ['guild', 'system'] as const) {
      saved({ n: 5 });
      global({ n: 6 });
      const v = viewer(scope, way);
      await v.show();
      const resetId = await v.opened('reset');
      const uploadId = await v.opened('upload');
      await v.change('7');
      const uploadWithChange = await v.opened('upload');
      refusing.on = true;
      const answers = {
        save: await v.press('save'),
        reset: await v.submit(resetId, v.text('confirm_text', 'reset')),
        cancelled: await v.submit(resetId, v.text('confirm_text', 'no')),
        told: await v.submit(uploadId, v.upload({ n: 9 })),
        upload: await v.submit(uploadWithChange, v.upload({ n: 9 })),
      };
      for (const answer of Object.values(answers)) drawnPanel(answer);
      expect(reason(answers.save)).toBe(`Save not applied: ${NOW}; your changes are kept, try again shortly.`);
      expect(reason(answers.reset)).toBe('Reset not applied: the settings could not be deleted now (the data is not ready or the database is unavailable); nothing was changed, try again shortly.');
      expect(reason(answers.cancelled)).toBe('Reset cancelled. Type RESET to confirm.');
      expect(reason(answers.told)).toContain('an upload drops them');
      expect(reason(answers.upload)).toBe(`Upload not applied: ${NOW}; nothing was changed, try again shortly.`);
      expect([guildFile(), globalFile()]).toEqual([{ n: 5 }, { n: 6 }]);
      expect(v.followUps).toEqual([]);
      refusing.on = false;
      user += 1;
    }
  });

  it.each(WAYS)('%s: a refused value names the setting as that way shows it, and an unsaved one stays', async way => {
    saved({ n: 5 });
    const v = viewer('guild', way);
    await v.show();
    await v.change('7');
    const answer = await v.change('10m');
    drawnPanel(answer);
    expect(reason(answer)).toBe(`${way === 'Discord' ? '**Count**' : '"Count"'}: "10m" is not a number; the value was not changed.`);
    await v.press('save');
    expect(guildFile()).toEqual({ n: 7 });
  });

  it.each(WAYS)('%s: the module button says why a refused switch did not turn', async way => {
    for (const [enabled, action, word] of [[true, 'modoff', 'off'], [false, 'modon', 'on']] as const) {
      global({ _moduleEnabled: enabled });
      const v = viewer('system', way);
      await v.show();
      refusing.on = true;
      const answer = await v.press(action);
      drawnPanel(answer);
      expect(reason(answer)).toBe(`Module not turned ${word}: the switch could not be written now (the data is not ready or the database is unavailable); nothing was changed, try again shortly.`);
      expect(globalFile()).toEqual({ _moduleEnabled: enabled });
      refusing.on = false;
      expect(reason(await v.press(action))).toBeUndefined();
      expect(globalFile()._moduleEnabled ?? true).toBe(!enabled);
    }
  });

  it.each(WAYS)('%s: a file that cannot be used draws the panel with the reason', async way => {
    saved({ n: 5 });
    const v = viewer('guild', way);
    await v.show();
    for (const [file, why] of [[[], /^Upload not applied: /], [{}, /holds no settings; nothing was changed\.$/], [{ x: 1 }, /none of the keys could be restored .*: x; nothing was changed\.$/]] as const) {
      const answer = await v.send(file);
      drawnPanel(answer);
      expect(reason(answer)).toMatch(why);
    }
    const none = await v.submit(await v.opened('upload'), way === 'console' ? {} : { _type_json_file: 19 });
    drawnPanel(none);
    expect(reason(none)).toBe('No file uploaded. Please select a JSON file.');
    expect(guildFile()).toEqual({ n: 5 });
    expect(reason(await v.send({ n: 8, x: 1 }))).toBe('Upload applied, but these keys were not restored (no matching setting, or the value is invalid): x');
    expect(guildFile()).toEqual({ n: 8 });
  });

  const BUTTONS = [['reset', 'Reset All', 'Reset'], ['upload', 'Upload', 'Upload']] as const;

  it.each(BUTTONS)('%s is not opened over a value another person saved after the panel was drawn', async (action, label, noun) => {
    for (const way of ['Discord', 'web'] as const) {
      for (const scope of ['guild', 'system'] as const) {
        const store = scope === 'guild' ? saved : global;
        store({ n: 5 });
        const v = viewer(scope, way);
        await v.show();
        store({ n: 6 });
        const answer = await v.press(action);
        expect(answer.modal).toBeUndefined();
        drawnPanel(answer);
        expect(reason(answer)).toBe(`${noun} not applied: the saved value of "Count" changed after this panel was drawn. The panel shows what is saved now; press ${label} again.`);
        expect((await v.press(action)).modal).toBeDefined();
        user += 1;
      }
    }
  });

  it.each(BUTTONS)('%s submitted over a value saved after its pop-up opened changes nothing and names the setting', async (action, label, noun) => {
    for (const way of ['Discord', 'web'] as const) {
      for (const scope of ['guild', 'system'] as const) {
        const store = scope === 'guild' ? saved : global;
        const file = scope === 'guild' ? guildFile : globalFile;
        store({ n: 5 });
        const v = viewer(scope, way);
        await v.show();
        const id = await v.opened(action);
        store({ n: 6, t: 'new' });
        const answer = await v.submit(id, action === 'reset' ? v.text('confirm_text', 'RESET') : v.upload({ n: 9 }));
        drawnPanel(answer);
        const names = action === 'reset' ? '"Count", "Title"' : '"Count"';
        expect(reason(answer)).toBe(`${noun} not applied: the saved value of ${names} changed after this pop-up was opened. The panel shows what is saved now; press ${label} again.`);
        expect(file()).toEqual({ n: 6, t: 'new' });
        const second = action === 'reset' ? await v.reset() : await v.send({ n: 9 });
        expect(reason(second)).toBeUndefined();
        expect(file() ?? {}).toEqual(action === 'reset' ? {} : { n: 9, t: 'new' });
        user += 1;
      }
    }
  });

  it('an upload goes on when only a setting its file does not hold changed meanwhile', async () => {
    saved({ n: 5, t: 'one' });
    const v = viewer('guild', 'Discord');
    await v.show();
    const id = await v.opened('upload');
    saved({ n: 5, t: 'two' });
    expect(reason(await v.submit(id, v.upload({ n: 9 })))).toBeUndefined();
    expect(guildFile()).toEqual({ n: 9, t: 'two' });
  });

  it.each(BUTTONS)('%s on a panel the bot does not remember drawing, or from a pop-up it does not remember opening, is refused', async (action, label, noun) => {
    saved({ n: 5 });
    const first = viewer('guild', 'Discord');
    await first.show();
    const id = await first.opened(action);
    user += 1;
    const v = viewer('guild', 'Discord');
    const unknown = (when: string) => `${noun} not applied: the bot does not know what was saved when ${when}. That may be long ago, before the bot restarted or by someone else. The panel shows what is saved now; press ${label} again.`;
    expect(reason(await v.submit(id, action === 'reset' ? v.text('confirm_text', 'RESET') : v.upload({ n: 9 })))).toBe(unknown('this pop-up was opened'));
    user += 1;
    const other = viewer('guild', 'Discord');
    expect(reason(await other.press(action))).toBe(unknown('this panel was drawn'));
    expect(guildFile()).toEqual({ n: 5 });
  });

  it("two people with the panel open: one's Reset All is refused after the other's Save", async () => {
    saved({ n: 5 });
    const [ann, bob] = [viewer('guild', 'web', 'ann134'), viewer('guild', 'web', 'bob134')];
    await ann.show();
    await bob.show();
    await bob.change('7');
    expect(reason(await bob.press('save'))).toBeUndefined();
    expect(reason(await ann.press('reset'))).toContain('"Count" changed after this panel was drawn');
    expect(guildFile()).toEqual({ n: 7 });
  });

  it.each(BUTTONS)('%s compares with the view it is pressed on, when one person has the panel open twice', async (action, label, noun) => {
    for (const way of ['Discord', 'web'] as const) {
      for (const scope of ['guild', 'system'] as const) {
        const store = scope === 'guild' ? saved : global;
        store({ n: 5 });
        const [older, newer] = [viewer(scope, way, 'web-ui-owner'), viewer(scope, way, 'web-ui-owner')];
        await older.show();
        store({ n: 6 });
        await newer.show();
        const answer = await older.press(action);
        expect(answer.modal).toBeUndefined();
        expect(reason(answer)).toBe(`${noun} not applied: the saved value of "Count" changed after this panel was drawn. The panel shows what is saved now; press ${label} again.`);
        expect((await newer.press(action)).modal).toBeDefined();
        expect((await older.press(action)).modal).toBeDefined();
      }
    }
  });

  it.each(BUTTONS)('%s after a restart opens when what is saved is what the panel shows, and is refused when it is not', async (action, label, noun) => {
    saved({ n: 5, t: 'x' });
    const press = async (id: string): Promise<any> => handleSettingsButton({
      context: { client, guildId: GUILD, userId: 'u' }, moduleName: MODULE, category: 'cat', schema, defaultSection: 'main', panelId: 'p',
      getState: () => ({ currentSection: 'main', currentPage: 0, pendingChanges: {} }), setState: () => undefined, getDrawn: () => undefined, render: () => ({}),
    } as any, `${id}_${MODULE}_cat`);
    expect((await press(`${action}${savedMark({ t: 'x', n: 5 })}`)).modal).toBeDefined();
    const answer = await press(`${action}${savedMark({ t: 'x', n: 4 })}`);
    expect(answer.modal).toBeUndefined();
    expect(reason(answer)).toBe(`${noun} not applied: the saved values changed after this panel was drawn. The panel shows what is saved now; press ${label} again.`);
  });

  it('the Reset All and Upload ids of a module with a long name fit Discord and still work', async () => {
    saved({ n: 5 });
    const rig = open(schema, 'guild', 'c'.repeat(100 - `panel_settings_${MODULE}_btn_download_${MODULE}_`.length));
    const view = await rig.show();
    for (const action of ['reset', 'upload']) {
      const id = view.row(action)[0].custom_id;
      expect(id).toHaveLength(100);
      expect((await rig.press(id)).modal).toBeDefined();
    }
  });

  it("the console's Reset All and Upload are based on what is saved at that moment", async () => {
    saved({ n: 5 });
    const v = viewer('guild', 'console');
    await v.show();
    saved({ n: 6 });
    expect(reason(await v.send({ n: 9 }))).toBeUndefined();
    expect(guildFile()).toEqual({ n: 9 });
    expect(reason(await v.reset())).toBeUndefined();
    expect(guildFile()).toBeUndefined();
  });

  it('an Upload pop-up opened over unsaved changes says that they are dropped, and drops them', async () => {
    for (const way of ['Discord', 'web'] as const) {
      saved({ n: 5 });
      const v = viewer('guild', way);
      await v.show();
      expect(JSON.stringify((await v.press('upload')).modal)).not.toContain('unsaved');
      await v.change('7');
      const pop = await v.press('upload');
      expect(JSON.stringify(pop.modal)).toContain('This panel holds unsaved changes to \\"Count\\". They are dropped when the upload is applied. To keep them, close this and press Save first.');
      expect(reason(await v.submit(v.idOf(pop), v.upload({ t: 'x' })))).toBeUndefined();
      expect(guildFile()).toEqual({ n: 5, t: 'x' });
      expect(reason(await v.press('save'))).toContain('holds no unsaved changes');
      user += 1;
    }
  });

  it('an upload never drops unsaved changes nobody was told about: they are kept, and named first', async () => {
    const told = (again: string) => `Upload not applied: this panel holds unsaved changes to "Count", and an upload drops them. Save them first, or ${again} again to drop them.`;
    saved({ n: 5 });
    const v = viewer('guild', 'Discord');
    await v.show();
    const early = await v.opened('upload');
    await v.change('7');
    expect(reason(await v.submit(early, v.upload({ t: 'x' })))).toBe(told('press Upload'));
    await v.press('save');
    expect(guildFile()).toEqual({ n: 7 });

    user += 1;
    const smdb = viewer('guild', 'console');
    await smdb.change('8');
    expect(reason(await smdb.send({ t: 'x' }))).toBe(told('send the upload'));
    await smdb.change('9');
    expect(reason(await smdb.send({ t: 'x' }))).toBe(told('send the upload'));
    expect(guildFile()).toEqual({ n: 7 });
    expect(reason(await smdb.send({ t: 'x' }))).toBeUndefined();
    expect(guildFile()).toEqual({ n: 7, t: 'x' });
  });

  it.each<[string, string, Record<string, unknown>, unknown, string]>([
    ['edit', 'string', { value: ['a'] }, 'x', 'value takes one value, not a list'], ['edit', 'number', { value: { a: 1 } }, 5, 'value takes one value, not an object'],
    ['edit', 'boolean', { value: [true] }, true, 'value takes one value, not a list'], ['sysedit', 'number', { hard_max: [9] }, 5, 'hard_max takes one value, not a list'],
    ['color', 'color', { custom_hex: ['#abc'] }, '#112233', 'custom_hex takes one value, not a list'],
    ['select', 'select', { value: { a: 1 } }, 'a', 'value takes a text or a list of texts, not an object'],
    ['multiselect', 'multiSelect', { value: ['a', ['b']] }, ['a'], 'value takes a text or a list of texts, not a list that holds a list'],
  ])("the console's %s submit of a list or an object for a %s names the setting and records nothing", async (action, type, fields, value, wrong) => {
    global({ v: value });
    const { panel } = open(schemaOf({ v: def(type, { label: 'Thing', options: [{ label: 'A', value: 'a' }] }) }), 'system');
    const adapter = new PanelWebUIAdapter(client, new Map([[panel.id, panel]]) as never, {} as never);
    const answer = await adapter.handleWebUIModal(panel.id, `${action}_v_${MODULE}_cat`, fields, `u${user}`);
    expect(answer.success).toBe(true);
    expect(answer.data?.notification?.message).toBe(`Nothing was recorded for "Thing": the field ${wrong}.`);
    await adapter.handleWebUIButton(panel.id, `save_${MODULE}_cat`, `u${user}`);
    expect(globalFile()).toEqual({ v: value });
  });

  it('an Edit the web panel cannot open is explained to its presser, and the other viewers keep the panel', async () => {
    const ids = numbered(26, n => String(900000000000000000n + BigInt(n)));
    saved({ long: 'x'.repeat(4001), roles: ids });
    const { panel } = open(schemaOf({ long: def('string', { label: 'Long' }), roles: def('multiRole', { label: 'Roles', order: 1 }) }));
    const adapter = new PanelWebUIAdapter(client, new Map([[panel.id, panel]]) as never, {} as never);
    for (const [id, why] of [['edit_long', '"Long" is longer than Discord can edit (at most 4000 characters). Change it with Upload.'],
      ['edit_roles', '"Roles" holds more entries than Discord can edit (at most 25). Change it with Upload.'], ['edit_gone', 'Setting "gone" not found.'], ['fly', 'Unknown action: fly']]) {
      const answer = await adapter.handleWebUIButton(panel.id, `${id}_${MODULE}_cat`, `u${user}`, GUILD);
      expect(reason(answer.data)).toBe(why);
      drawnPanel(answer.data);
      drawnPanel(answer.liveUpdate!.response);
    }
  });

  it("a list sent as the console's confirmation of Reset All cancels it", async () => {
    saved({ n: 5 });
    const v = viewer('guild', 'console');
    expect(reason(await v.submit(`reset_${MODULE}_cat`, { confirm_text: ['RESET'] }))).toBe('Reset cancelled. Type RESET to confirm.');
    expect(guildFile()).toEqual({ n: 5 });
  });

  it("an upload names each key it did not restore, whether it took others or none", async () => {
    saved({ n: 5 });
    const v = viewer('guild', 'Discord');
    await v.show();
    expect(reason(await v.send({ x: 1, y: 2 }))).toBe('Upload not applied: none of the keys could be restored (no matching setting, or the value is invalid): x, y; nothing was changed.');
    expect(reason(await v.send({ n: 8, x: 1, y: 2 }))).toBe('Upload applied, but these keys were not restored (no matching setting, or the value is invalid): x, y');
    expect(guildFile()).toEqual({ n: 8 });
  });

  it('an upload refused in the web panel over unsaved changes tells the console nothing: its own upload is refused first too', async () => {
    saved({ n: 5 });
    const web = viewer('guild', 'web', 'web-ui-owner');
    await web.show();
    const early = await web.opened('upload');
    await web.change('7');
    const smdb = viewer('guild', 'console', 'web-ui-owner');
    expect(reason(await web.submit(early, web.upload({ t: 'x' })))).toContain('press Upload again to drop them');
    expect(reason(await smdb.send({ t: 'x' }))).toContain('send the upload again to drop them');
    expect(guildFile()).toEqual({ n: 5 });
  });
});

describe('NB164: what a press or a submit answers', () => {
  const guildFile = () => files.get(`${GUILD}/${MODULE}`);
  const PRESS_AGAIN = 'The panel shows what is saved now; press Reset All again.';
  const context = (interaction: unknown): any => ({ client, guildId: GUILD, userId: `u${user}`, interaction });

  it.each([[10, ''], [11, ' and 1 more']])('%i changed settings are named up to the tenth, and the rest are counted', async (count, rest) => {
    const all = (value: number) => Object.fromEntries(numbered(count, n => [`a${n}`, value]) as Array<[string, number]>);
    saved(all(1));
    const rig = open(schemaOf(Object.fromEntries(numbered(count, n => [`a${n}`, def('number', { label: `A${n}`, order: n })]) as Array<[string, unknown]>)));
    const button = (await rig.show()).row('reset')[0].custom_id;
    saved(all(2));
    await rig.press(button);
    expect(rig.notices).toEqual([`Reset not applied: the saved value of ${numbered(10, n => `"A${n}"`).join(', ')}${rest} changed after this panel was drawn. ${PRESS_AGAIN}`]);
  });

  it('a pick in the section list shows that section with no message, and a pick without a list id is refused', async () => {
    const sections = [{ id: 'main', name: 'Main', order: 0 }, { id: 'b', name: 'Second', order: 1 }];
    const rig = open(schemaOf({ a: def('string'), z: def('string', { section: 'b' }) }, { sections }));
    const answer = await rig.pick((await rig.show()).sectionList.custom_id, ['b']);
    expect(answer.notification).toBeUndefined();
    expect(look(answer).texts).toContain('**Second**');
    const refused = await rig.panel.handleDropdown!(context({}), ['main'], undefined);
    expect(refused.notification!.message).toBe('Missing dropdown ID');
    expect(look(refused).texts).toContain('**Second**');
  });

  it('an on/off press after the module\'s schema is gone says that the settings could not be loaded', async () => {
    const rig = open(schemaOf({ b: def('boolean') }));
    const button = (await rig.show()).row('on')[0].custom_id;
    unregisterSettingsSchema(MODULE);
    await rig.press(button);
    expect(rig.notices).toEqual(['Failed to load settings.']);
  });

  it('a Save names each refused value and each dropped change on a line of its own', async () => {
    const options = ['a', 'b'].map(value => ({ label: value, value }));
    const list = (label: string, order: number) => def('multiSelect', { label, order, options, validation: { maxItems: 1 } });
    saved({ n: 5 });
    const rig = open(schemaOf({ n: def('number', { label: 'Count' }), one: list('One', 1), two: list('Two', 2) }));
    const [n, one, two] = (await rig.show()).row('edit').map((button: any) => button.custom_id);
    await rig.submit((await rig.press(n)).modal.toJSON(), { value: '7' });
    for (const id of [one, two]) await rig.submit((await rig.press(id)).modal.toJSON(), { value: ['a', 'b'] });
    saved({ n: 6 });
    await rig.save();
    expect(rig.notices).toHaveLength(1);
    const lines = rig.notices[0].split('\n');
    expect(lines).toHaveLength(5);
    expect(lines[0]).toMatch(/^\*\*One\*\*: \S/);
    expect(lines[1]).toBe(lines[0].replace('One', 'Two'));
    expect(lines[2]).toMatch(/^Not saved: "Count"\. /);
    expect(lines.slice(3)).toEqual(['The dropped change:', '"Count": 7']);
    expect(guildFile()).toEqual({ n: 6 });
  });

  it('a change that a newer value overtook at a refused Save is saved once that value is taken back', async () => {
    saved({ n: 5 });
    const rig = open(schemaOf({ n: def('number'), t: def('string', { order: 1 }) }));
    for (const [button, value] of [[0, '7'], [1, 'mine']] as const) await rig.submit((await rig.press((await rig.show()).row('edit')[button].custom_id)).modal.toJSON(), { value });
    saved({ n: 6 });
    refusing.on = true;
    await rig.save();
    refusing.on = false;
    saved({ n: 5 });
    await rig.save();
    expect(rig.notices).toEqual([expect.stringContaining('Save not applied: ')]);
    expect(guildFile()).toEqual({ n: 7, t: 'mine' });
  });

  it('Download sends the saved values as a file to the presser, and says so where nothing can be sent', async () => {
    saved({ n: 5 });
    const rig = open(schemaOf({ n: def('number') }));
    const sent: any[] = [];
    const interaction = { deferReply: async () => {}, followUp: async (message: unknown) => { sent.push(message); } };
    expect(await rig.panel.handleButton!(context(interaction), `download_${MODULE}_cat`)).toBeNull();
    expect(sent).toHaveLength(1);
    const [file] = sent[0].files;
    expect([file.name, JSON.parse(file.attachment.toString('utf8'))]).toEqual([`${MODULE}_settings_${GUILD}.json`, { n: 5 }]);
    const answer = await rig.panel.handleButton!(context(undefined), `download_${MODULE}_cat`);
    expect(answer!.notification!.message).toBe('Cannot send download in this context.');
  });

  it('a module switch that fails with an error gives its reason', async () => {
    const rig = open(schemaOf({ n: def('number') }), 'system');
    const button = (await rig.show()).row('modoff')[0].custom_id;
    vi.spyOn(getPremiumManager(), 'setGlobalModuleConfig').mockImplementation(() => { throw new Error('the disk is full'); });
    await rig.press(button);
    expect(rig.notices).toEqual(['Module not turned off: the disk is full']);
  });

  it('a refused number is repeated without the spaces around it', async () => {
    const rig = open(schemaOf({ n: def('number', { label: 'Count' }) }));
    await rig.submit(await rig.popUp('edit'), { value: ' 10m ' });
    expect(rig.notices).toEqual(['**Count**: "10m" is not a number; the value was not changed.']);
  });

  it('a color pick that is no color, and Custom without a hex, are refused', async () => {
    const rig = open(schemaOf({ c: def('color') }));
    await rig.submit(await rig.popUp('edit'), { color_preset: ['teal'], custom_hex: '' });
    await rig.submit(await rig.popUp('edit'), { color_preset: [CUSTOM_COLOR], custom_hex: '' });
    expect(rig.notices).toEqual(['Invalid preset color; the value was not changed', 'Please enter a custom hex value']);
    expect((await rig.show()).row('save')[0].disabled).toBe(true);
  });

  it("an empty entry in the console's list of roles is not called an object", async () => {
    const { panel } = open(schemaOf({ r: def('multiRole', { label: 'Roles' }) }));
    const adapter = new PanelWebUIAdapter(client, new Map([[panel.id, panel]]) as never, {} as never);
    const answer = await adapter.handleWebUIModal(panel.id, `multirole_r_${MODULE}_cat`, { value: [null] }, `u${user}`, GUILD);
    expect(answer.data!.notification!.message).toBe('"Roles": an id must be sent as text, in quotes; the value was not changed.');
  });

  it('a submit of a pop-up the panel does not have is refused by name', async () => {
    const answer = await open(schemaOf({ n: def('number') })).panel.handleModal!(context({}), `fly_${MODULE}_cat`);
    expect(answer.notification!.message).toBe('Unknown modal action: fly');
  });

  it.each([
    ['has no address', {}, async () => new Response('{"n":9}'), 'Upload not applied: the bot could not open the file; nothing was changed.'],
    ['is gone from Discord', { url: 'https://cdn/x.json' }, async () => new Response('{"n":9}', { status: 404 }), 'Upload not applied: the bot could not download the file; nothing was changed.'],
    ['cannot be reached', { url: 'https://cdn/x.json' }, async () => { throw new Error('connect timed out'); }, 'Upload failed: connect timed out'],
    ['fails without an error', { url: 'https://cdn/x.json' }, async () => { throw undefined; }, 'Upload failed: Unknown error'],
  ])('an uploaded file that %s changes nothing and says why', async (_name, file, answerOf, why) => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    vi.spyOn(globalThis, 'fetch').mockImplementation(answerOf);
    saved({ n: 5 });
    const rig = open(schemaOf({ n: def('number') }));
    const modal = (await rig.press((await rig.show()).row('upload')[0].custom_id)).modal.toJSON();
    const fields = { getUploadedFiles: () => new Collection([['1', file]]) };
    const answer = await rig.panel.handleModal!(context({ fields }), parseModalCustomId(modal.custom_id)!.modalId);
    expect(answer.notification!.message).toBe(why);
    expect(guildFile()).toEqual({ n: 5 });
  });

  it('a module name whose buttons fit Discord but whose pop-ups do not leaves out Reset All and Upload, and says so', async () => {
    const view = await open(schemaOf({}), 'guild', 'c'.repeat(99 - `panel_settings_${MODULE}_btn_reset_${MODULE}_`.length)).show();
    for (const action of ['reset', 'upload', 'download']) expect(view.row(action)).toEqual([]);
    expect(view.row('save')).toHaveLength(1);
    expect(view.all).toContain('is too long for Discord, so this panel is missing the page buttons, the "Reset All" button, the "Upload" button, the "Download" button. Shorten the module\'s name.');
  });
});
