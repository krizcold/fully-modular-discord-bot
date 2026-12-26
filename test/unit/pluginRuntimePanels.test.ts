import { describe, expect, it } from 'vitest';

import { getCatalog } from '../../src/bot/modules/plugin-runtime/engine/catalog';
import { PanelOutput, RunHost, runTrigger } from '../../src/bot/modules/plugin-runtime/engine/executor';
import {
  formModalCustomId, listDropdownCustomId, listPanelId, panelButtonCustomId, panelKey, parseFormModal, parseListDropdown, parsePanelPress, plainLabel,
} from '../../src/bot/modules/plugin-runtime/engine/panels';
import { upgradeLegacyPanel } from '../../src/bot/modules/plugin-runtime/engine/panelUpgrade';
import { NotifyKind, OutList, OutMessage, PluginDef, StoredRecord } from '../../src/bot/modules/plugin-runtime/engine/types';
import { validatePlugin } from '../../src/bot/modules/plugin-runtime/engine/validate';

// Plugin panels in Build: panel triggers, page, list and notice blocks, custom ids, and the round 5 format upgraded on load.

function suggestions(): PluginDef {
  const t = getCatalog().templates.find(x => x.key === 'suggestions');
  const result = validatePlugin(JSON.parse(JSON.stringify(t!.plugin)));
  expect(result.errors).toEqual([]);
  return result.plugin!;
}

function ideas(n: number): StoredRecord[] {
  return Array.from({ length: n }, (_, i) => ({
    id: i + 1, createdAt: '2026-12-17T00:00:00.000Z', by: String(100 + i), values: { idea: `Idea ${i + 1}`, from: String(100 + i), votes: (i * 7) % 5 },
  }));
}

function panelHost(records: StoredRecord[]) {
  const shown = { pages: [] as OutMessage[], lists: [] as OutList[], notices: [] as Array<{ kind: NotifyKind; text: string; title?: string }>, stopped: [] as string[], closed: false, opened: [] as string[] };
  const store = { records };
  const panel: PanelOutput = {
    page: m => shown.pages.push(m),
    list: l => shown.lists.push(l),
    notify: (kind, text, title) => shown.notices.push({ kind, text, title }),
    stopped: text => { shown.stopped.push(text); },
    close: () => { shown.closed = true; },
    buttonId: (id, value) => panelButtonCustomId('plg-suggestions-ideas', id, value),
    open: async id => { shown.opened.push(id); },
  };
  const h: RunHost = {
    reply: async () => true,
    send: async () => {},
    dm: async () => {},
    addRole: async () => {},
    removeRole: async () => {},
    hasRole: async () => false,
    getVar: async def => def.default,
    updateVar: async (def, _u, change) => change(def.default),
    sleep: async () => {},
    records: {
      list: async () => store.records,
      add: async () => { throw new Error('not used'); },
      change: async () => null,
      remove: async (_c, id) => {
        const before = store.records.length;
        store.records = store.records.filter(r => r.id !== id);
        return store.records.length !== before;
      },
    },
    panel,
  };
  return { h, shown, store };
}

const run = (plugin: PluginDef, triggerId: string, h: RunHost, data: Record<string, string> = {}, redraw = false) =>
  runTrigger({ plugin, trigger: plugin.triggers.find(t => t.id === triggerId)!, data: { user: '<@9>', 'user.id': '9', ...data }, userId: '9', redraw }, h);

function textOf(m: OutMessage): string {
  const out: string[] = [];
  const visit = (x: any) => {
    if (!x || typeof x !== 'object') return;
    if (typeof x.content === 'string') out.push(x.content);
    if (typeof x.label === 'string') out.push(`[${x.label}]`);
    for (const v of Object.values(x)) if (Array.isArray(v)) v.forEach(visit); else if (v && typeof v === 'object') visit(v);
  };
  visit(m);
  return out.join('\n');
}

describe('plugin panels', () => {
  it('the suggestion template builds its panel from panel triggers and flows', () => {
    const plugin = suggestions();
    expect(plugin.panels).toEqual([expect.objectContaining({ id: 'ideas', name: 'Suggestions', category: 'Plugins', access: { permission: 'manageGuild' } })]);
    expect(plugin.panels![0].pages).toBeUndefined();
    const panelTriggers = plugin.triggers.filter(t => t.type === 'panelOpened' || t.type === 'panelButton').map(t => t.id);
    expect(panelTriggers).toEqual(['ideas-open', 'ideas-back', 'idea-open', 'idea-remove-btn']);
  });

  it('builds custom ids that the panel system splits back into presses', () => {
    const key = panelKey('suggestions', 'ideas');
    expect(key).toBe('plg-suggestions-ideas');
    const button = panelButtonCustomId(key, 'remove', '12');
    expect(button).toBe('panel_plg-suggestions-ideas_btn_b:remove:12');
    const after = (id: string, token: string) => id.split('_').slice(id.split('_').indexOf(token) + 1).join('_');
    expect(parsePanelPress(after(button, 'btn'))).toEqual({ kind: 'button', buttonId: 'remove', value: '12' });
    expect(panelButtonCustomId(key, 'list', 'not allowed!')).toBe('panel_plg-suggestions-ideas_btn_b:list');

    const list = listPanelId(key, 3, '7');
    const next = `panel_${list}_btn_list_d_next_0`;
    expect(parsePanelPress(after(next, 'btn'))).toEqual({ kind: 'listPage', trigger: 3, value: '7', page: 1, view: 'detailed' });
    expect(parsePanelPress('l:3_btn_list_c_prev_2')).toEqual({ kind: 'listPage', trigger: 3, value: undefined, page: 1, view: 'compact' });
    expect(parsePanelPress('l:0_btn_list_toggle_detailed')).toEqual({ kind: 'listToggle', trigger: 0, value: undefined, view: 'compact' });
    expect(parsePanelPress('l:0_btn_list_d_edit_4')).toEqual({ kind: 'listOpen', trigger: 0, value: undefined, index: 4 });
    expect(parsePanelPress('nonsense')).toBeNull();

    const longKey = panelKey('a'.repeat(25), 'b'.repeat(25));
    const longList = listPanelId(longKey, 12, 'x'.repeat(25));
    expect(`panel_${longList}_btn_list_d_toggle_detailed`.length).toBeLessThanOrEqual(100);
    expect(longList.endsWith('_btn_l:12')).toBe(true);

    expect(parseListDropdown(listDropdownCustomId(key, 2, '9').split('_dropdown_')[1])).toEqual({ trigger: 2, value: '9' });
    expect(parseFormModal(formModalCustomId(key, 'feedback').split('_modal_')[1])).toBe('feedback');
    expect(plainLabel('**#3** __bold__')).toBe('#3 bold');
  });

  it('draws the list page and opens one record from a list press', async () => {
    const plugin = suggestions();
    const { h, shown } = panelHost(ideas(7));
    const opened = await run(plugin, 'ideas-open', h);
    expect(opened.ok).toBe(true);
    expect(textOf(shown.pages[0])).toContain('## Suggestions\n7 ideas, most votes first.');
    const list = shown.lists[0];
    expect(list).toMatchObject({ view: 'both', openButton: 'open', openLabel: 'Open' });
    expect(list.items).toHaveLength(7);
    expect(list.items[0].line).toMatch(/^\*\*#\d+\*\* Idea \d+\n-# 4 votes, from <@\d+>$/);

    const { h: h2, shown: s2 } = panelHost(ideas(7));
    await run(plugin, 'idea-open', h2, { 'button.value': '3' });
    const page = textOf(s2.pages[0]);
    expect(page).toContain('## Idea #3');
    expect(page).toContain('[Remove idea]');
    expect(JSON.stringify(s2.pages[0])).toContain('b:remove:3');

    const { h: h3, shown: s3 } = panelHost(ideas(2));
    await run(plugin, 'idea-open', h3, { 'button.value': '99' });
    expect(textOf(s3.pages[0])).toContain('That idea is not in the list any more.');
  });

  it('removes a record with a notice, and a redraw changes nothing', async () => {
    const plugin = suggestions();
    const { h, shown, store } = panelHost(ideas(4));
    await run(plugin, 'idea-remove-btn', h, { 'button.value': '2' });
    expect(store.records.map(r => r.id)).toEqual([1, 3, 4]);
    expect(shown.notices).toEqual([{ kind: 'success', text: 'Idea #2 is gone.', title: 'Removed' }]);
    expect(shown.lists[0].items).toHaveLength(3);

    const again = panelHost(ideas(4));
    await run(plugin, 'idea-remove-btn', again.h, { 'button.value': '2' }, true);
    expect(again.store.records).toHaveLength(4);
    expect(again.shown.notices).toEqual([]);
    expect(again.shown.lists[0].items).toHaveLength(4);
  });

  it('NB144: hands a wait and a refused trigger to the panel for the member alone, and replies elsewhere as before', async () => {
    const { h, shown } = panelHost([]);
    const replies: OutMessage[] = [];
    h.reply = async m => { replies.push(m); return true; };
    h.waits = { until: async () => Date.now() + 600_000, set: async () => undefined };
    const plugin = suggestions();
    const add = (id: string, actions: object[], more: object = {}) => plugin.triggers.push({ id, type: 'panelButton', panelId: 'ideas', buttonId: id, actions, ...more } as any);
    add('wait', [{ type: 'cooldown', name: 'w', duration: '1h', per: 'member' }]);
    add('own', [{ type: 'cooldown', name: 'w', duration: '1h', per: 'member', else: [{ type: 'notify', kind: 'info', text: 'Wait' }] }]);
    add('staff', [{ type: 'showPage', content: 'x' }], { access: { roles: ['5'] } });
    await run(plugin, 'wait', h);
    await run(plugin, 'own', h);
    await run(plugin, 'staff', h);
    const waiting = expect.stringMatching(/^You can use this again in (10|9) minutes[^<]*\.$/);
    expect(shown.stopped).toEqual([waiting, waiting, 'You are not allowed to use this.']);
    expect(shown.notices.map(n => n.text)).toEqual([waiting, 'Wait']);
    expect(replies).toEqual([]);

    const { panel: _drop, ...noPanel } = h;
    await run(plugin, 'wait', noPanel as RunHost);
    await run(plugin, 'staff', noPanel as RunHost);
    expect(replies.map(r => r.content)).toEqual([expect.stringMatching(/^You can use this again <t:\d+:R>\.$/), 'You are not allowed to use this.']);
  });

  it('refuses panel blocks outside a panel, and closes or opens panels from one', async () => {
    const plugin = validatePlugin({
      ...(JSON.parse(JSON.stringify(getCatalog().templates.find(x => x.key === 'suggestions')!.plugin))),
    }).plugin!;
    plugin.triggers.push({ id: 'close', type: 'panelButton', panelId: 'ideas', buttonId: 'close', actions: [{ type: 'notify', kind: 'info', text: 'Bye' }, { type: 'closePanel' }] } as any);
    const { h, shown } = panelHost([]);
    await run(plugin, 'close', h);
    expect(shown.closed).toBe(true);
    expect(shown.notices[0].text).toBe('Bye');

    const { panel: _drop, ...noPanel } = h;
    const outside = await runTrigger({ plugin, trigger: { id: 'x', type: 'slashCommand', name: 'x', description: 'x', options: [], testOnly: true, actions: [{ type: 'showPage', content: 'Hi' }] } as any, data: {}, userId: '9' }, noPanel as RunHost);
    expect(outside.ok).toBe(false);
    expect(outside.error).toContain('only works in a flow started from a panel');

    const opener = { ...noPanel, openPanel: async (id: string) => id === 'ideas' } as RunHost;
    const open = await runTrigger({ plugin, trigger: { id: 'y', type: 'slashCommand', name: 'y', description: 'y', options: [], testOnly: true, actions: [{ type: 'openPanel', panelId: 'ideas' }] } as any, data: {}, userId: '9' }, opener);
    expect(open.ok).toBe(true);
  });

  it('checks panel triggers, blocks and buttons', () => {
    const base = JSON.parse(JSON.stringify(getCatalog().templates.find(x => x.key === 'suggestions')!.plugin));
    const bad = JSON.parse(JSON.stringify(base));
    bad.triggers.push({ id: 'ghost', type: 'panelButton', panelId: 'nope', buttonId: 'x', actions: [{ type: 'closePanel' }] });
    bad.triggers.push({ id: 'twice', type: 'panelOpened', panelId: 'ideas', actions: [{ type: 'showPage', content: 'Hi' }] });
    bad.triggers.push({ id: 'dup', type: 'panelButton', panelId: 'ideas', buttonId: 'open', actions: [{ type: 'showPage', content: 'Hi' }] });
    bad.triggers.push({ id: 'cmd', type: 'slashCommand', name: 'peek', description: 'Peek', options: [], testOnly: true, actions: [{ type: 'showPage', content: 'Hi' }, { type: 'openPanel', panelId: 'zzz' }] });
    bad.triggers.push({ id: 'say', type: 'panelButton', panelId: 'ideas', buttonId: 'say', actions: [{ type: 'reply', content: 'Hi' }] });
    bad.triggers.push({ id: 'menu', type: 'panelButton', panelId: 'ideas', buttonId: 'menu', actions: [{ type: 'showPage', content: 'Pick', rows: [{ menu: { menuId: 'm', choices: [{ label: 'A', value: 'a' }] } }] }] });
    bad.panels.push({ id: 'lonely', name: 'Lonely', description: '' });
    const messages = validatePlugin(bad).errors.map(e => e.message).join('\n');
    expect(messages).toMatch(/panel "nope"/i);
    expect(messages).toMatch(/already has a Panel opened trigger/);
    expect(messages).toMatch(/"open"/);
    expect(messages).toMatch(/needs a Panel opened trigger/);
    expect(messages).toMatch(/Show panel page/);
    expect(messages).toMatch(/"zzz"/);
    expect(messages.toLowerCase()).toContain('menu');

    const noTarget = JSON.parse(JSON.stringify(base));
    noTarget.triggers = noTarget.triggers.filter((t: any) => t.id !== 'idea-open');
    const warned = validatePlugin(noTarget);
    expect(warned.errors).toEqual([]);
    expect(warned.warnings.map(w => w.message).join('\n')).toMatch(/"open"/);

    const access = JSON.parse(JSON.stringify(base));
    access.panels[0].access = { permission: 'banana', roles: ['not-an-id'] };
    expect(validatePlugin(access).errors.length).toBeGreaterThan(0);
  });

  it('turns a round 5 panel with pages into triggers and flows', () => {
    const legacy = {
      formatVersion: 1, id: 'old', name: 'Old', description: '', enabled: true, variables: [],
      collections: [{ name: 'ideas', fields: [{ name: 'idea', type: 'text' }, { name: 'votes', type: 'number' }] }],
      panels: [{
        id: 'ideas', name: 'Ideas', description: '',
        pages: [
          { id: 'all', title: 'All ideas', text: '', buttons: [], list: { collection: 'ideas', match: [], sort: 'newest', item: '#{record.id} {record.idea}', openPage: 'idea' } },
          { id: 'idea', title: 'Idea #{record.id}', text: '{record.idea}', buttons: [{ label: 'Remove', style: 'danger', action: 'removeRecord' }, { label: 'Back', style: 'secondary', action: 'back' }] },
        ],
      }],
      triggers: [],
    };
    const up = upgradeLegacyPanel(legacy.panels[0] as any);
    expect(up.triggers.map((t: any) => t.type)).toContain('panelOpened');
    const result = validatePlugin(JSON.parse(JSON.stringify(legacy)));
    expect(result.errors).toEqual([]);
    const plugin = result.plugin!;
    expect(plugin.panels![0].pages).toBeUndefined();
    expect(plugin.triggers.some(t => t.type === 'panelOpened' && t.panelId === 'ideas')).toBe(true);
    expect((plugin.flows ?? []).length).toBeGreaterThanOrEqual(2);
  });
});
