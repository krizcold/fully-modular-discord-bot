import { describe, expect, it } from 'vitest';

import { getCatalog } from '../../src/bot/modules/plugin-runtime/engine/catalog';
import {
  buildPageView, dropdownButtonId, firstState, listRecordsFor, PanelState, plainLabel, resolvePanelButton,
} from '../../src/bot/modules/plugin-runtime/engine/panels';
import { PanelDef, PluginDef, StoredRecord } from '../../src/bot/modules/plugin-runtime/engine/types';
import { validatePlugin } from '../../src/bot/modules/plugin-runtime/engine/validate';

// Plugin panels: checked by validatePlugin, shown and navigated by engine/panels.ts without Discord.

function suggestions(): PluginDef {
  const t = getCatalog().templates.find(x => x.key === 'suggestions');
  const result = validatePlugin(JSON.parse(JSON.stringify(t!.plugin)));
  expect(result.errors).toEqual([]);
  return result.plugin!;
}

function ideas(n: number): StoredRecord[] {
  return Array.from({ length: n }, (_, i) => ({
    id: i + 1, createdAt: '2026-12-17T00:00:00.000Z', by: '1', values: { idea: `Idea ${i + 1}`, from: String(100 + i), votes: (i * 7) % 5 },
  }));
}

const base = { user: '<@9>', 'user.id': '9', 'server.name': 'Test server' };

describe('plugin panels', () => {
  it('the suggestion template has a valid panel with a list and a detail page', () => {
    const plugin = suggestions();
    expect(plugin.panels).toHaveLength(1);
    expect(plugin.panels![0].pages.map(p => p.id)).toEqual(['all', 'idea']);
  });

  it('checks pages, lists and buttons', () => {
    const plugin = suggestions();
    const bad = JSON.parse(JSON.stringify(plugin));
    bad.panels[0].pages[0].list.collection = 'nope';
    bad.panels[0].pages[0].list.openPage = 'missing';
    bad.panels[0].pages[1].buttons.push({ label: 'Go', style: 'primary', action: 'page', page: 'zzz' });
    bad.panels.push({ id: 'two', name: 'Two', pages: [{ id: 'a', title: 'A', text: '', buttons: [{ label: 'Remove', action: 'removeRecord' }] }] });
    bad.panels.push({ id: 'Two_', name: '', pages: [] });
    const messages = validatePlugin(bad).errors.map(e => e.message);
    expect(messages).toContain('List "nope" is not declared; add it under Saved lists');
    expect(messages).toContain('The list opens page "missing", which this panel does not have');
    expect(messages).toContain('Button "Go" opens page "zzz", which this panel does not have');
    expect(messages).toContain('Button "Remove" removes a record, so it belongs on the page a list item opens');
    expect(messages).toContain('A panel id must be 1 to 16 lowercase letters, digits or dashes');
    expect(messages).toContain('Give the panel a name');
    const two = JSON.parse(JSON.stringify(plugin));
    two.panels[0].pages[1].list = { collection: 'ideas', item: 'x' };
    two.panels[0].pages[0].list.openPage = undefined;
    expect(validatePlugin(two).errors.map(e => e.message)).toContain('A panel shows one list; make a second panel for another list');
  });

  it('plugins saved before panels still load', () => {
    const plugin = suggestions();
    const old = JSON.parse(JSON.stringify(plugin));
    delete old.panels;
    expect(validatePlugin(old).plugin!.panels).toEqual([]);
  });

  it('a list page shows every record in order, with the lines filled in', async () => {
    const plugin = suggestions();
    const panel = plugin.panels![0];
    const view = await buildPageView({ plugin, panel, state: firstState(), records: () => ideas(12), base });
    expect(view.title).toBe('Suggestions');
    expect(view.text).toBe('12 ideas, most votes first.');
    expect(view.list!.items).toHaveLength(12);
    expect(view.list!.canOpen).toBe(true);
    const votes = view.list!.items.map(i => ideas(12).find(r => r.id === i.id)!.values.votes as number);
    expect([...votes].sort((a, b) => b - a)).toEqual(votes);
    expect(view.list!.items[0].line).toMatch(/^\*\*#\d+\*\* Idea \d+\n-# \d votes, from <@1\d\d>$/);
    expect(view.list!.items[0].label).not.toMatch(/[*#]{2}/);
  });

  it('opens a record, shows it, asks before removing it and goes back to the same page of the list', async () => {
    const plugin = suggestions();
    const panel = plugin.panels![0];
    let records = ideas(12);
    const order = async (s: PanelState) => (await listRecordsFor(plugin, panel.pages[0], () => records, base)).map(r => r.id);

    const next = await resolvePanelButton(panel, 'list_d_next_0', firstState(), order);
    expect(next).toEqual({ type: 'show', state: { page: 0, listPage: 1, view: 'detailed' } });

    const ids = await order(firstState());
    const open = await resolvePanelButton(panel, 'list_d_edit_6', firstState(), order);
    expect(open).toEqual({ type: 'show', state: { page: 1, listPage: 1, view: 'detailed', record: ids[6] } });

    const detail = await buildPageView({ plugin, panel, state: (open as any).state, records: () => records, base });
    expect(detail.title).toBe(`Idea #${ids[6]}`);
    expect(detail.text).toContain(`Idea ${ids[6]}`);
    expect(detail.buttons.map(b => b.label)).toEqual(['Remove idea', 'Back to the list']);

    const ask = await resolvePanelButton(panel, detail.buttons[0].id, firstState(), order);
    expect(ask).toMatchObject({ type: 'show', state: { page: 1, record: ids[6], confirmRemove: true } });
    const confirm = await buildPageView({ plugin, panel, state: (ask as any).state, records: () => records, base });
    expect(confirm.notice).toBe(`Remove record #${ids[6]}? This cannot be undone.`);
    expect(confirm.buttons.map(b => b.label)).toEqual([`Remove #${ids[6]}`, 'Keep it']);

    const keep = await resolvePanelButton(panel, confirm.buttons[1].id, firstState(), order);
    expect(keep).toMatchObject({ type: 'show', state: { page: 1, record: ids[6] } });
    const remove = await resolvePanelButton(panel, confirm.buttons[0].id, firstState(), order);
    expect(remove).toEqual({ type: 'remove', collection: 'ideas', record: ids[6], state: { page: 0, listPage: 1, view: 'detailed' } });

    const back = await resolvePanelButton(panel, detail.buttons[1].id, firstState(), order);
    expect(back).toEqual({ type: 'show', state: { page: 0, listPage: 1, view: 'detailed' } });

    records = records.filter(r => r.id !== ids[6]);
    const gone = await buildPageView({ plugin, panel, state: (open as any).state, records: () => records, base });
    expect(gone.notice).toBe(`Record #${ids[6]} is not in "ideas" any more.`);
    expect(gone.buttons.map(b => b.label)).toEqual(['Back to the list']);
  });

  it('switches views and opens from the compact dropdown', async () => {
    const plugin = suggestions();
    const panel = plugin.panels![0];
    const order = async () => (await listRecordsFor(plugin, panel.pages[0], () => ideas(30), base)).map(r => r.id);
    expect(await resolvePanelButton(panel, 'list_d_toggle_detailed', firstState(), order)).toEqual({ type: 'show', state: { page: 0, listPage: 0, view: 'compact' } });
    const picked = await resolvePanelButton(panel, dropdownButtonId('20')!, firstState(), order);
    expect(picked).toMatchObject({ type: 'show', state: { page: 1, listPage: 1, view: 'compact' } });
    expect(await resolvePanelButton(panel, 'list_d_edit_99', firstState(), order)).toMatchObject({ type: 'show', state: { page: 0 }, notice: 'That record is gone; here is the list again.' });
    expect(dropdownButtonId('nope')).toBeNull();
  });

  it('page buttons move between pages and unknown ids go home', async () => {
    const panel: PanelDef = {
      id: 'home', name: 'Home', description: '',
      pages: [
        { id: 'start', title: 'Hi {user}', text: 'Welcome to {server.name}', buttons: [{ label: 'Help', style: 'primary', action: 'page', page: 'help' }] },
        { id: 'help', title: 'Help', text: '', buttons: [{ label: 'Back', style: 'secondary', action: 'back' }] },
      ],
    };
    const plugin = { ...suggestions(), panels: [panel] };
    const start = await buildPageView({ plugin, panel, state: firstState(), records: () => [], base });
    expect(start.title).toBe('Hi <@9>');
    expect(start.text).toBe('Welcome to Test server');
    expect(start.list).toBeUndefined();
    const go = await resolvePanelButton(panel, start.buttons[0].id, firstState(), async () => []);
    expect(go).toEqual({ type: 'show', state: { page: 1, listPage: 0, view: 'detailed', record: undefined } });
    const help = await buildPageView({ plugin, panel, state: (go as any).state, records: () => [], base });
    expect(await resolvePanelButton(panel, help.buttons[0].id, firstState(), async () => [])).toEqual({ type: 'show', state: firstState() });
    expect(await resolvePanelButton(panel, 'something_else', firstState(), async () => [])).toBeNull();
  });

  it('plain labels drop markdown for dropdowns', () => {
    expect(plainLabel('**#3** Big ||secret|| `x` \\*star\\*')).toBe('#3 Big secret x *star*');
  });
});
