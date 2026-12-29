import { describe, expect, it, vi } from 'vitest';

// NB116: a schema's texts are cut to Discord's limits, and a key, id or value Discord cannot carry is left out and
// named in the panel, so no text length can keep a module's settings from opening.
const store = vi.hoisted(() => ({ values: {} as Record<string, unknown>, merged: {} as Record<string, unknown>, caps: [] as unknown[] }));
vi.mock('../../src/bot/internalSetup/utils/settings/settingsStorage', async importOriginal => {
  const real = await importOriginal<typeof import('../../src/bot/internalSetup/utils/settings/settingsStorage')>();
  return {
    ...real,
    loadModuleSettings: () => ({ values: store.values, sources: {}, schema: {}, ...store.merged }),
    getMergedHardLimits: () => ({}),
    loadHardLimits: () => ({}),
    saveHardLimit: (...args: unknown[]) => { store.caps.push(args); return true; },
  };
});

import {
  buildChannelEditModal, buildColorEditModal, buildEditModal, buildErrorPanel, buildRoleEditModal, buildSelectEditModal,
  buildSettingsPanel, buildSystemMultiSelectEditModal, buildSystemNumberEditModal, buildSystemStringEditModal, buildUploadModal,
} from '../../src/bot/internalSetup/utils/settings/settingsBuilder';
import { buildSettingComponent } from '../../src/bot/internalSetup/utils/settings/settingComponents';
import { handleSettingsButton, handleSettingsModal, type SettingsPanelState } from '../../src/bot/internalSetup/utils/settings/settingsHandlers';
import { cutText, sharedTextLimit } from '../../src/bot/internalSetup/utils/settings/settingsText';
import { createV2Response } from '../../src/bot/internalSetup/utils/panel/v2';
import { countV2Components, injectReturnButtonIfNeeded } from '../../src/bot/internalSetup/utils/panel/panelResponseUtils';

const run = (length: number) => 'abcdefghij'.repeat(Math.ceil(length / 10)).slice(0, length);
const cutTo = (text: string, limit: number) => `${text.slice(0, limit - 3)}...`;

function expectCut(actual: string, full: string, limit: number) {
  expect(actual).toHaveLength(limit);
  expect(actual).toBe(cutTo(full, limit));
}

const def = (type: string, extra: Record<string, unknown> = {}) =>
  ({ type, label: type, section: 'main', order: 0, default: null, ...extra }) as any;

function walk(node: any, visit: (node: any) => void): void {
  if (Array.isArray(node)) { node.forEach(item => walk(item, visit)); return; }
  if (!node || typeof node !== 'object') return;
  if (typeof node.type === 'number') visit(node);
  Object.values(node).forEach(value => walk(value, visit));
}

function panel(schema: any, extra: Record<string, unknown> = {}) {
  const containers = buildSettingsPanel({
    schema, settings: { values: {}, sources: {} } as any, currentSection: 'main', currentPage: 0,
    moduleName: 'mod', category: 'cat', panelId: 'settings_mod', ...extra,
  } as any);
  const json: any = containers.map(c => c.toJSON());
  const texts: string[] = [];
  const ids: string[] = [];
  let sectionSelect: any;
  walk(json, node => {
    if (node.type === 10) texts.push(node.content);
    if (node.custom_id) ids.push(node.custom_id);
    if (node.type === 3) sectionSelect = node;
  });
  return { containers, texts, ids, sectionSelect, header: texts[0], buttons: ids.filter(id => /_btn_(edit|sysedit|on|off)_/.test(id)) };
}

const schemaOf = (settings: Record<string, any>, sections: any[] = [{ id: 'main', name: 'Main', order: 0 }]) =>
  ({ id: 's', version: '1', name: 'Mod', description: 'About', scope: 'both', sections, settings }) as any;

const modalJson = (modal: { toJSON(): any }) => {
  const json = modal.toJSON();
  const labels = json.components.filter((c: any) => c.type === 18);
  const inputs = json.components.filter((c: any) => c.type === 1).map((c: any) => c.components[0]);
  return { title: json.title as string, id: json.custom_id as string, labels, inputs };
};

describe('cutText', () => {
  it('cuts to the limit with three dots and leaves a text at the limit alone', () => {
    expectCut(cutText(run(101), 100), run(101), 100);
    expect(cutText(run(100), 100)).toBe(run(100));
  });

  it('does not cut a surrogate pair in half', () => {
    const text = `${'a'.repeat(96)}\u{1F3A8}${'b'.repeat(20)}`;
    expect(cutText(text, 100)).toBe(`${'a'.repeat(96)}...`);
    expect(cutText(`${'a'.repeat(95)}\u{1F3A8}${'b'.repeat(20)}`, 100)).toBe(`${'a'.repeat(95)}\u{1F3A8}...`);
  });

  it('shares a total among texts and cuts only the longest', () => {
    expect(sharedTextLimit([10, 20], 100)).toBe(100);
    expect(sharedTextLimit([10, 500, 500], 100)).toBe(45);
  });
});

describe('the section list', () => {
  const sections = (description: string, name: string) => [
    { id: 'main', name: 'Main', description, order: 0 },
    { id: 'second', name, order: 1 },
  ];

  it('cuts a section description of 178 characters and a section name over 100', () => {
    const { sectionSelect } = panel(schemaOf({}, sections(run(178), run(130))));
    expectCut(sectionSelect.options[0].description, run(178), 100);
    expectCut(sectionSelect.options[1].label, run(130), 100);
  });

  it('leaves a description and a name of exactly 100 as they are', () => {
    const { sectionSelect } = panel(schemaOf({}, sections(run(100), run(100))));
    expect(sectionSelect.options[0].description).toBe(run(100));
    expect(sectionSelect.options[1].label).toBe(run(100));
  });

  it('leaves out a section whose id is over 100 and names it', () => {
    const id = `sec${run(98)}`;
    const p = panel(schemaOf({}, [...sections('d', 'Second'), { id, name: 'Third', order: 2 }]));
    expect(p.sectionSelect.options.map((o: any) => o.value)).toEqual(['main', 'second']);
    expect(p.header).toContain(`Section \`${cutTo(id, 100)}\` of module \`mod\` is not in the section list: its id is too long for Discord. Shorten the id to at most 100 characters`);
    expect(panel(schemaOf({}, [...sections('d', 'Second'), { id: run(100), name: 'Third', order: 2 }])).sectionSelect.options).toHaveLength(3);
  });
});

describe('the setting rows', () => {
  const row = (definition: any, value: unknown = null) => {
    const [section] = buildSettingComponent({
      panelId: 'p', settingKey: 'k', definition, value, source: 'default', defaultValue: null, moduleName: 'mod', category: 'cat',
    } as any);
    return (section.toJSON() as any).components[0].content as string;
  };

  it('keep descriptions of 101 and 300 characters whole', () => {
    for (const length of [101, 300]) expect(row(def('string', { description: run(length) }))).toContain(`\n-# ${run(length)}`);
  });

  it('cut the whole row to 4000 for a description of 4100, and not at exactly 4000', () => {
    const start = '**string**\n_Not set_\n-# ';
    expectCut(row(def('string', { description: run(4100) })), start + run(4100), 4000);
    const exact = run(4000 - start.length);
    expect(row(def('string', { description: exact }))).toBe(start + exact);
  });

  it('all appear for every type, and the texts of the message stay within 4000 together', () => {
    const settings = Object.fromEntries(['string', 'number', 'select', 'multiRole', 'channel', 'color'].map((type, i) =>
      [type, def(type, { order: i, description: run([101, 300, 4100][i % 3]), options: [{ label: 'A', value: 'a' }] })]));
    for (const isSystemPanel of [false, true]) {
      const p = panel(schemaOf(settings), { isDirty: true, isSystemPanel });
      expect(p.buttons).toHaveLength(isSystemPanel ? 5 : 6);
      expect(p.texts.join('').length).toBeLessThanOrEqual(4000);
      expect(p.texts.join('').length).toBeGreaterThan(3900);
      expect(p.texts.some(text => text.endsWith(`-# ${run(300)}`))).toBe(true);
    }
  });

  it('a header and a section name of any length do not keep the panel closed', () => {
    const schema = schemaOf({ a: def('string') }, [{ id: 'main', name: run(5000), order: 0 }]);
    const p = panel({ ...schema, name: run(5000), description: run(5000) });
    expect(p.texts.join('').length).toBeLessThanOrEqual(4000);
    expect(p.buttons).toEqual(['panel_settings_mod_btn_edit_a_mod_cat']);
  });

  it('preview the first 30 characters of a saved string and do not halve an emoji there', () => {
    expect(row(def('string'), run(60))).toContain(`\n\`${run(30)}...\``);
    expect(row(def('string'), `${run(29)}\u{1F3A8}${run(30)}`)).toContain(`\n\`${run(29)}...\``);
  });

  it('a saved string over 4000 opens the panel', () => {
    expect(panel(schemaOf({ a: def('string') }), { settings: { values: { a: run(4100) }, sources: {} } }).buttons).toHaveLength(1);
  });
});

describe('a setting key too long for its custom ids', () => {
  const POPUPS: Record<string, (key: string) => { toJSON(): any }> = {
    string: k => buildEditModal('settings_mod', k, 'mod', 'cat', def('string'), ''),
    number: k => buildEditModal('settings_mod', k, 'mod', 'cat', def('number'), 1),
    select: k => buildSelectEditModal('settings_mod', k, 'mod', 'cat', def('select', { options: [{ label: 'A', value: 'a' }] }), 'a'),
    multiSelect: k => buildSelectEditModal('settings_mod', k, 'mod', 'cat', def('multiSelect', { options: [{ label: 'A', value: 'a' }] }), []),
    channel: k => buildChannelEditModal('settings_mod', k, 'mod', 'cat', def('channel'), null),
    multiChannel: k => buildChannelEditModal('settings_mod', k, 'mod', 'cat', def('multiChannel'), []),
    role: k => buildRoleEditModal('settings_mod', k, 'mod', 'cat', def('role'), null),
    multiRole: k => buildRoleEditModal('settings_mod', k, 'mod', 'cat', def('multiRole'), []),
    color: k => buildColorEditModal('settings_mod', k, 'mod', 'cat', def('color'), ''),
  };

  // The 4 characters that mark an opening replace the 3 of the category 'cat' and need one more
  const MARK = 1;

  it.each(Object.keys(POPUPS))('a %s row stays while its pop-up id fits and is left out and named one character later', type => {
    const base = modalJson(POPUPS[type]('')).id.length + MARK;
    const longest = run(100 - base);
    const setting = def(type, { options: [{ label: 'A', value: 'a' }] });
    expect(modalJson(POPUPS[type](longest)).id).toHaveLength(100 - MARK);
    expect(panel(schemaOf({ [longest]: setting })).buttons).toHaveLength(1);

    const p = panel(schemaOf({ [`${longest}x`]: setting, near: def('string', { order: 1 }) }));
    expect(p.buttons).toEqual(['panel_settings_mod_btn_edit_near_mod_cat']);
    expect(p.header).toContain(`\nSetting \`${longest}x\` of module \`mod\` is not shown: its key is too long for Discord. Shorten the key to at most ${100 - base} characters in the module's settingsSchema.json.`);
  });

  it('an on/off row stays while the id that turns it off fits and is left out one character later, on or off', () => {
    const longest = run(100 - 'panel_settings_mod_btn_off__mod_cat'.length);
    const shown = (key: string, value: boolean) =>
      panel(schemaOf({ [key]: def('boolean') }), { settings: { values: { [key]: value }, sources: {} } });
    expect(shown(longest, true).buttons).toEqual([`panel_settings_mod_btn_off_${longest}_mod_cat`]);
    expect(shown(longest, false).buttons).toEqual([`panel_settings_mod_btn_on_${longest}_mod_cat`]);
    for (const value of [true, false]) {
      const p = shown(`${longest}x`, value);
      expect(p.buttons).toEqual([]);
      expect(p.header).toContain(`\nSetting \`${longest}x\` of module \`mod\` is not shown: its key is too long for Discord. Shorten the key to at most ${longest.length} characters in the module's settingsSchema.json.`);
    }
  });

  it('counts the System pop-up id on the System panel', () => {
    const popup = (key: string) => buildSystemStringEditModal('settings_mod', key, 'mod', 'cat', def('string'), '', {}, undefined);
    const longest = run(100 - MARK - modalJson(popup('')).id.length);
    expect(modalJson(popup(longest)).id).toHaveLength(100 - MARK);
    expect(panel(schemaOf({ [longest]: def('string') }), { isSystemPanel: true }).buttons).toHaveLength(1);
    expect(panel(schemaOf({ [`${longest}x`]: def('string') }), { isSystemPanel: true }).buttons).toHaveLength(0);
  });

  it('many such keys keep the message within 4000 and are counted', () => {
    const settings = Object.fromEntries(Array.from({ length: 60 }, (_, i) => [`${i}_${run(150)}`, def('string', { order: i })]));
    settings.near = def('string', { description: run(4100) });
    const p = panel(schemaOf(settings));
    expect(p.header).toContain('\n55 more problems of this kind are not listed here.');
    expect(p.texts.join('').length).toBeLessThanOrEqual(4000);
    expect(p.buttons).toHaveLength(1);
  });

  it('a full System page with a notice still fits 40 components', () => {
    const settings = Object.fromEntries(Array.from({ length: 12 }, (_, i) => [`s${i}`, def('string', { order: i })]));
    settings[run(150)] = def('string');
    const sections = [{ id: 'main', name: 'Main', order: 0 }, { id: 'b', name: 'B', order: 1 }];
    for (const isSystemPanel of [false, true]) {
      const p = panel(schemaOf(settings, sections), { isDirty: true, isSystemPanel });
      const accessMethod = isSystemPanel ? 'system_panel' : 'guild_panel';
      const response = injectReturnButtonIfNeeded(createV2Response(p.containers), { accessMethod } as any);
      expect(p.header).toContain('is not shown');
      expect(countV2Components(response.components as any[])).toBeLessThanOrEqual(40);
      expect(JSON.stringify((response.components as any[]).map(c => c.toJSON()))).toContain('is not shown');
    }
  });
});

describe('a module name too long for the custom ids', () => {
  it('opens and names what is missing', () => {
    const moduleName = run(100);
    const sections = [{ id: 'main', name: 'Main', order: 0 }, { id: 'b', name: 'B', order: 1 }];
    const p = panel(schemaOf({ a: def('string') }, sections), { moduleName, panelId: `settings_global_${moduleName}`, isSystemPanel: true });
    expect(p.ids).toEqual([]);
    expect(p.header).toContain(`The name of module \`${moduleName}\` is too long for Discord, so this panel is missing the section list, the page buttons, the "Save" button, the "Reset All" button, the "Upload" button, the "Download" button, the "Module: Enabled" button. Shorten the module's name.`);
    expect(p.header).toContain("Setting `a` of module");
    expect(p.header).toContain("the module's name is too long for Discord and leaves no room for the key");
  });

  it('leaves out only the controls that do not fit', () => {
    const moduleName = run(27);
    const p = panel(schemaOf({ a: def('boolean') }), { moduleName, category: 'cat', panelId: `settings_global_${moduleName}`, isSystemPanel: true });
    expect(p.header).toBe('## Mod Settings\n-# About');
    const named = (length: number, category: string, moduleEnabled = true) => {
      const name = run(length);
      return panel(schemaOf({ a: def('boolean') }), { moduleName: name, category, panelId: `settings_global_${name}`, isSystemPanel: true, moduleEnabled });
    };
    const q = named(30, 'cat');
    expect(q.header).toContain('missing the page buttons. Shorten');
    expect(q.ids.some(id => id.includes('_btn_modoff_'))).toBe(true);
    const r = named(32, 'cat');
    expect(r.header).toContain('missing the page buttons, the "Reset All" button, the "Upload" button, the "Download" button, the "Module: Enabled" button. Shorten');
    expect(r.ids.some(id => id.includes('_btn_save_'))).toBe(true);
    // 100 characters for the id that turns the module on, 101 for the one that turns it off
    const s = named(31, 'cats', false);
    expect(s.header).toContain('the "Module: Disabled" button. Shorten');
    expect(s.ids.some(id => id.includes('_btn_mod'))).toBe(false);
  });
});

describe('the pop-ups', () => {
  const long = { label: run(60), placeholder: run(170), description: run(300) };
  const exact = { label: run(45), placeholder: run(150), description: run(100) };

  const PICKERS: Array<[string, (extra: Record<string, unknown>) => { toJSON(): any }]> = [
    ['select', extra => buildSelectEditModal('p', 'k', 'm', 'c', def('select', { options: [{ label: 'A', value: 'a' }], ...extra }), null)],
    ['channel', extra => buildChannelEditModal('p', 'k', 'm', 'c', def('channel', extra), null)],
    ['multiRole', extra => buildRoleEditModal('p', 'k', 'm', 'c', def('multiRole', extra), ['1'])],
  ];

  it.each(PICKERS)('%s cuts its title, label, description and placeholder', (_type, build) => {
    const { title, labels } = modalJson(build(long));
    expectCut(title, `Edit ${long.label}`, 45);
    expectCut(labels[0].label, long.label, 45);
    expectCut(labels[0].description, long.description, 100);
    expectCut(labels[0].component.placeholder, long.placeholder, 150);
  });

  it.each(PICKERS)('%s takes descriptions of 101 and 4100 characters', (_type, build) => {
    for (const length of [101, 4100]) expectCut(modalJson(build({ description: run(length) })).labels[0].description, run(length), 100);
  });

  it.each(PICKERS)('%s keeps texts at exactly their limit', (_type, build) => {
    const { labels } = modalJson(build(exact));
    expect(labels[0]).toMatchObject({ label: exact.label, description: exact.description, component: { placeholder: exact.placeholder } });
  });

  it('a text pop-up cuts its label, placeholder and a saved value over 4000', () => {
    const { title, inputs } = modalJson(buildEditModal('p', 'k', 'm', 'c', def('string', long), run(4100)));
    expectCut(title, `Edit ${long.label}`, 45);
    expectCut(inputs[0].label, long.label, 45);
    expectCut(inputs[0].placeholder, long.placeholder, 100);
    expectCut(inputs[0].value, run(4100), 4000);
    const same = modalJson(buildEditModal('p', 'k', 'm', 'c', def('string', { label: run(45), placeholder: run(100) }), run(4000)));
    expect(same.inputs[0]).toMatchObject({ label: run(45), placeholder: run(100), value: run(4000) });
  });

  it('the System pop-ups cut theirs', () => {
    const text = modalJson(buildSystemStringEditModal('p', 'k', 'm', 'c', def('string', long), 'v', {}, undefined));
    expectCut(text.title, `System: ${long.label}`, 45);
    expectCut(text.inputs[0].placeholder, long.placeholder, 100);

    const max = Number.MAX_SAFE_INTEGER;
    const number = modalJson(buildSystemNumberEditModal('p', 'k', 'm', 'c', def('number', long), 1, { max }, { max, absoluteMax: max }));
    expectCut(number.title, `System: ${long.label}`, 45);
    expectCut(number.inputs[0].placeholder, long.placeholder, 100);
    expectCut(number.inputs[2].label, `Hard Limit: Maximum (Schema: ${max})`, 45);
    expect(number.inputs[2].value).toBe(String(max));

    const list = modalJson(buildSystemMultiSelectEditModal('p', 'k', 'm', 'c', def('multiSelect', long), {}, { maxItems: max }));
    expectCut(list.title, `System: ${long.label}`, 45);
    expectCut(list.inputs[1].label, `Hard Limit: Max Items (Schema: ${max})`, 45);
  });

  it('a color pop-up cuts a saved value to the 8 characters its input takes', () => {
    const { title, inputs } = modalJson(buildColorEditModal('p', 'k', 'm', 'c', def('color', long), '0X123456789'));
    expectCut(title, `Edit ${long.label}`, 45);
    expect(inputs[0]).toMatchObject({ value: '0X123...', max_length: 8 });
    expect(modalJson(buildColorEditModal('p', 'k', 'm', 'c', def('color'), '0X123456')).inputs[0].value).toBe('0X123456');
  });

  it('the upload title and an error text are cut', () => {
    expectCut(modalJson(buildUploadModal('p', 'm', 'c', run(60))).title, `Upload ${run(60)} Settings`, 45);
    expectCut((buildErrorPanel(run(4100))[0].toJSON() as any).components[0].content, `## Error\n${run(4100)}`, 4000);
  });

  it('an upload pop-up built without unsaved changes holds the file field alone', () => {
    expect(modalJson(buildUploadModal('p', 'm', 'c', 'Mod')).labels).toHaveLength(1);
    expect((buildUploadModal('p', 'm', 'c', 'Mod').toJSON() as any).components).toHaveLength(1);
  });

  it('a panel built without a mark has plain, enabled Reset All and Upload buttons, and Save waits for a change', () => {
    const row = (panel(schemaOf({ a: def('string') })).containers[0].toJSON() as any).components.at(-1).components;
    expect(row.map((b: any) => [b.custom_id, b.disabled])).toEqual([
      ['panel_settings_mod_btn_save_mod_cat', true], ['panel_settings_mod_btn_reset_mod_cat', false],
      ['panel_settings_mod_btn_upload_mod_cat', false], ['panel_settings_mod_btn_download_mod_cat', false],
    ]);
  });
});

describe('select options', () => {
  const tooLong = `opt${run(98)}`;
  const options = [
    { label: run(120), value: run(100), description: run(140) },
    { label: run(100), value: 'b', description: run(100) },
    { label: 'Gone', value: tooLong },
  ];
  const listed = (definition: any, value: unknown) =>
    modalJson(buildSelectEditModal('p', 'k', 'm', 'c', definition, value)).labels[0].component;

  it('cut a label and a description over 100 and leave out a value over 100', () => {
    const select = listed(def('multiSelect', { options }), ['b', tooLong]);
    expect(select.options.map((o: any) => o.value)).toEqual([run(100), 'b']);
    expectCut(select.options[0].label, run(120), 100);
    expectCut(select.options[0].description, run(140), 100);
    expect(select.options[1]).toMatchObject({ label: run(100), description: run(100), default: true });
    expect(select.max_values).toBe(2);
  });

  it('the panel keeps the row and names the option', () => {
    const p = panel(schemaOf({ pick: def('select', { options }), near: def('string', { order: 1 }) }));
    expect(p.buttons).toHaveLength(2);
    expect(p.header).toContain(`\nOption \`${cutTo(tooLong, 100)}\` of setting \`pick\` of module \`mod\` cannot be picked: its value is too long for Discord. Shorten the value to at most 100 characters in the module's settingsSchema.json.`);
  });

  it('an option without a usable value is left out and named with its reason', () => {
    const odd = [{ label: 'A', value: 'a' }, { label: 'None', value: null }, { label: 'Five', value: 5 }, { label: 'Blank', value: '' }, 'bare', null];
    const p = panel(schemaOf({ pick: def('select', { options: odd }), near: def('string', { order: 1 }) }));
    expect(p.buttons).toHaveLength(2);
    const line = (name: string, problem: string) =>
      `\nOption ${name} of setting \`pick\` of module \`mod\` cannot be picked: its value is ${problem}. Give it a text value of 1 to 100 characters in the module's settingsSchema.json.`;
    for (const [name, problem] of [['`None`', 'missing'], ['`Five`', 'not text'], ['`Blank`', 'empty'], ['`bare`', 'missing'], ['number 6', 'missing']]) {
      expect(p.header).toContain(line(name, problem));
    }
    expect(listed(def('select', { options: odd }), null).options.map((o: any) => o.value)).toEqual(['a']);
  });

  it.each([['an object', { a: 'Option A' }], ['a text', 'a,b'], ['missing', undefined], ['empty', []]])(
    'options that are %s turn Edit off and are named, and the panel opens', (_name, list) => {
      const settings = { pick: def('select', { options: list }), many: def('multiSelect', { options: list, order: 1 }), near: def('string', { order: 2 }) };
      const notice = (key: string) =>
        `\nSetting \`${key}\` of module \`mod\` cannot be edited: it has no list of options to pick from. Write its options as a list in the module's settingsSchema.json.`;
      const edits = (p: ReturnType<typeof panel>) => {
        const off: Record<string, boolean> = {};
        walk(p.containers.map(c => c.toJSON()), node => { if (/_btn_(sys)?edit_/.test(node.custom_id)) off[node.custom_id.split('_')[5]] = !!node.disabled; });
        return off;
      };
      const guild = panel(schemaOf(settings));
      expect(edits(guild)).toEqual({ pick: true, many: true, near: false });
      expect(guild.header).toContain(notice('pick'));
      expect(guild.header).toContain(notice('many'));
      const system = panel(schemaOf(settings), { isSystemPanel: true });
      expect(edits(system)).toEqual({ pick: true, many: false, near: false });
      expect(system.header).not.toContain(notice('many'));
    });

  it('a label and a description that are not text show as text', () => {
    const p = panel(schemaOf({ pick: def('string') }, [{ id: 'main', name: 7, description: 8, order: 0 }, { id: 'b', name: 'B', order: 1 }]));
    expect(p.sectionSelect.options[0]).toMatchObject({ label: '7', description: '8' });
    expect(listed(def('select', { options: [{ label: 5, value: 'a', description: 6 }] }), null).options[0]).toMatchObject({ label: '5', description: '6' });
  });

  it('Edit is off when no option can be listed', () => {
    const disabled = (list: any[]) => {
      const [section] = buildSettingComponent({ panelId: 'p', settingKey: 'k', definition: def('select', { options: list }), value: null, source: 'default', defaultValue: null } as any);
      return (section.toJSON() as any).accessory.disabled;
    };
    expect(disabled([options[2]])).toBe(true);
    expect(disabled(options)).toBe(false);
  });
});

describe('empty names', () => {
  it('a section without a name shows its id, and one without an id is left out and named', () => {
    const p = panel(schemaOf({ a: def('string', { label: '' }) }, [
      { id: 'main', name: '', order: 0 }, { id: 'b', name: 'B', order: 1 }, { id: '', name: 'Lost', order: 2 }, { name: 'Gone', order: 3 }, { order: 4 },
    ]));
    expect(p.header).toContain('Section number 5 of module `mod` is not in the section list: its id is missing.');
    expect(p.sectionSelect.options.map((o: any) => o.label)).toEqual(['main', 'B']);
    expect(p.header).toContain('Section `Lost` of module `mod` is not in the section list: its id is empty.');
    expect(p.header).toContain('Section `Gone` of module `mod` is not in the section list: its id is missing.');
    expect(p.texts).toContain('**a**\n_Not set_');
  });

  it('a pop-up title shows the key where a label is missing', () => {
    const none = (type: string) => def(type, { label: undefined, options: [{ label: 'A', value: 'a' }] });
    const titles = [
      buildEditModal('p', 'k', 'm', 'c', none('string'), ''), buildSelectEditModal('p', 'k', 'm', 'c', none('select'), null),
      buildChannelEditModal('p', 'k', 'm', 'c', none('channel'), null), buildRoleEditModal('p', 'k', 'm', 'c', none('role'), null),
      buildColorEditModal('p', 'k', 'm', 'c', none('color'), ''), buildSystemStringEditModal('p', 'k', 'm', 'c', none('string'), '', {}, undefined),
      buildSystemNumberEditModal('p', 'k', 'm', 'c', none('number'), 1, {}, undefined), buildSystemMultiSelectEditModal('p', 'k', 'm', 'c', none('multiSelect'), {}, undefined),
    ].map(modal => modalJson(modal).title);
    expect(titles).toEqual([...Array(5).fill('Edit k'), ...Array(3).fill('System: k')]);
  });

  it('a pop-up shows the key and the option value where a label is empty', () => {
    const options = [{ label: '', value: 'a' }];
    expect(modalJson(buildEditModal('p', 'k', 'm', 'c', def('string', { label: '' }), '')).inputs[0].label).toBe('k');
    const select = modalJson(buildSelectEditModal('p', 'k', 'm', 'c', def('select', { label: '', options }), null)).labels[0];
    expect(select.label).toBe('k');
    expect(select.component.options[0].label).toBe('a');
    expect(modalJson(buildChannelEditModal('p', 'k', 'm', 'c', def('channel', { label: '' }), null)).labels[0].label).toBe('k');
    expect(modalJson(buildRoleEditModal('p', 'k', 'm', 'c', def('role', { label: '' }), null)).labels[0].label).toBe('k');
  });
});

describe('a pop-up that could not show everything does not change what it left out', () => {
  function rig(definition: any, saved: unknown, submitted: { caps?: Record<string, string>; picks?: string[] }, guildId: string | null = 'g') {
    store.values = { k: saved };
    store.merged = {};
    store.caps = [];
    const state: SettingsPanelState = { currentSection: 'main', currentPage: 0, pendingChanges: {} };
    const fields = {
      getTextInputValue: (id: string) => submitted.caps?.[id] ?? '',
      getStringSelectValues: () => submitted.picks,
    };
    const ctx: any = {
      context: { interaction: { fields, deferUpdate: async () => {}, followUp: async () => {} }, guildId, userId: 'u' },
      moduleName: 'm', category: 'c', schema: schemaOf({ k: definition }), panelId: 'p', defaultSection: 'main',
      getState: () => state, setState: () => {}, render: () => ({ content: 'view' }),
    };
    return { ctx, state };
  }

  const modalIdOf = (opened: any) => opened.modal.toJSON().custom_id.slice('panel_p_modal_'.length);

  it('Edit does not open on a saved text over 4000 and says why; a text of 4000 opens whole', async () => {
    const { ctx, state } = rig(def('string'), run(4001), {});
    const refused: any = await handleSettingsButton(ctx, 'edit_k_m_c');
    expect(refused.modal).toBeUndefined();
    expect(refused.content).toBe('view');
    expect(refused.notification.message)
      .toBe('**string** is longer than Discord can edit (at most 4000 characters). Change it with Upload.');
    expect(state.pendingChanges).toEqual({});

    const opened: any = await handleSettingsButton(rig(def('string'), run(4000), {}).ctx, 'edit_k_m_c');
    expect(modalJson(opened.modal).inputs[0].value).toBe(run(4000));
  });

  it('the System pop-up leaves a value over 4000 out, says why, and its submit records only the hard limits', async () => {
    const { ctx, state } = rig(def('string'), run(4001), { caps: { hard_max_length: '5000' } }, null);
    const opened: any = await handleSettingsButton(ctx, 'sysedit_k_m_c');
    expect(modalJson(opened.modal).inputs.map((input: any) => input.custom_id)).toEqual(['hard_min_length', 'hard_max_length']);
    expect(opened.modal.toJSON().components[0]).toEqual({
      type: 10,
      content: 'The default value is longer than Discord can edit (at most 4000 characters), so it is not shown here. Change it with Upload.',
    });
    await handleSettingsModal(ctx, modalIdOf(opened));
    expect(state.pendingChanges).toEqual({});
    expect(store.caps).toEqual([['m', 'k', { maxLength: 5000 }]]);

    const whole: any = await handleSettingsButton(rig(def('string'), run(4000), {}, null).ctx, 'sysedit_k_m_c');
    expect(modalJson(whole.modal).inputs[0]).toMatchObject({ custom_id: 'value', value: run(4000) });
  });

  const shorten = (stored: string, limit: number, source: string) => {
    store.merged = { sources: { k: source }, clamped: { k: { stored, effective: stored.slice(0, limit) } } };
  };

  it('the System pop-up leaves out a text its hard limit shortened, and clearing the limit records no value', async () => {
    const { ctx, state } = rig(def('string'), run(3000), { caps: { hard_max_length: '' } }, null);
    shorten(run(5000), 3000, 'global');
    const opened: any = await handleSettingsButton(ctx, 'sysedit_k_m_c');
    const inputs = modalJson(opened.modal).inputs;
    expect(inputs.map((input: any) => input.custom_id)).toEqual(['hard_min_length', 'hard_max_length']);
    expect(opened.modal.toJSON().components[0].content)
      .toBe('The default value is longer than its hard limit of 3000 characters, so it is not shown here. Change it with Upload.');
    ctx.context.interaction.fields.getTextInputValue = (id: string) => {
      const input = inputs.find((i: any) => i.custom_id === id);
      if (!input) throw new Error('no such field');
      return input.value;
    };
    await handleSettingsModal(ctx, modalIdOf(opened));
    expect(state.pendingChanges).toEqual({});

    state.pendingChanges.k = 'typed';
    state.bases = new Map([['k', { saved: run(5000), limit: {} }]]);
    const pending: any = await handleSettingsButton(ctx, 'sysedit_k_m_c');
    expect(modalJson(pending.modal).inputs[0]).toMatchObject({ custom_id: 'value', value: 'typed' });
  });

  it("Edit does not open on a guild's own text that a limit shortened; an inherited or a pending text opens", async () => {
    const { ctx, state } = rig(def('string'), run(3000), {});
    shorten(run(5000), 3000, 'guild');
    const refused: any = await handleSettingsButton(ctx, 'edit_k_m_c');
    expect(refused.modal).toBeUndefined();
    expect(refused.content).toBe('view');
    expect(refused.notification.message)
      .toBe('**string** is saved with 5000 characters, more than its limit of 3000. An edit here would lose the rest. Change it with Upload.');

    state.pendingChanges.k = 'typed';
    state.bases = new Map([['k', { saved: run(5000), limit: {} }]]);
    expect(modalJson((await handleSettingsButton(ctx, 'edit_k_m_c') as any).modal).inputs[0].value).toBe('typed');

    const inherited = rig(def('string'), run(3000), {});
    shorten(run(5000), 3000, 'global');
    expect(modalJson((await handleSettingsButton(inherited.ctx, 'edit_k_m_c') as any).modal).inputs[0].value).toBe(run(3000));
  });

  it('a multi pick does not keep a value that is not text', async () => {
    const definition = def('multiSelect', { options: [{ label: 'A', value: 'a' }, { label: 'Five', value: 5 }], default: [5] });
    const { ctx, state } = rig(definition, [5], { picks: ['a'] });
    ctx.context.withoutPopUp = true;
    await handleSettingsModal(ctx, 'multiselect_k_m_c');
    expect(state.pendingChanges).toEqual({ k: ['a'] });
  });

  it('a multi pick keeps a saved option the schema wrote as a bare text', async () => {
    const definition = def('multiSelect', { options: [{ label: 'A', value: 'a' }, 'bare'] });
    const { ctx, state } = rig(definition, ['bare'], { picks: ['a'] });
    ctx.context.withoutPopUp = true;
    await handleSettingsModal(ctx, 'multiselect_k_m_c');
    expect(state.pendingChanges).toEqual({ k: ['a', 'bare'] });
  });

  it('a multi pick keeps a saved option that was left out, and adds none that was not saved', async () => {
    const long = run(101);
    const definition = def('multiSelect', { options: [{ label: 'A', value: 'a' }, { label: 'L', value: long }, { label: 'M', value: `${long}m` }] });
    const { ctx, state } = rig(definition, ['a', long], { picks: [] });
    ctx.context.withoutPopUp = true;
    await handleSettingsModal(ctx, 'multiselect_k_m_c');
    expect(state.pendingChanges).toEqual({ k: [long] });
  });
});
