import { beforeEach, describe, expect, it, vi } from 'vitest';

import { getCatalog } from '../../src/bot/modules/plugin-runtime/engine/catalog';
import { StoredRecord } from '../../src/bot/modules/plugin-runtime/engine/types';
import { validatePlugin } from '../../src/bot/modules/plugin-runtime/engine/validate';

// runtime/panels.ts: plugin panels registered with the panel system and drawn with listUtils, store faked.

const state = vi.hoisted(() => ({ plugins: [] as any[], records: [] as any[] }));

vi.mock('../../src/bot/modules/plugin-runtime/runtime/store', () => ({
  listPlugins: () => state.plugins,
  getPlugin: (id: string) => state.plugins.find(p => p.id === id),
  listRecords: () => state.records,
  readVar: () => 0,
  removeRecord: (_p: string, _g: string, _c: string, id: number) => {
    const before = state.records.length;
    state.records = state.records.filter((r: StoredRecord) => r.id !== id);
    return state.records.length !== before;
  },
}));

import { dropPanels, panelKey, syncPanels } from '../../src/bot/modules/plugin-runtime/runtime/panels';

function fakeClient() {
  const panels = new Map<string, any>();
  return {
    panels,
    client: {
      guilds: { cache: new Map([['g1', { id: 'g1', name: 'Test server', memberCount: 5, members: { cache: new Map(), me: null } }]]) },
      users: { cache: new Map() },
      user: { username: 'Bot' },
      panelManager: {
        registerPanel: (p: any) => panels.set(p.id, p),
        unregisterPanel: (id: string) => panels.delete(id),
      },
    } as any,
  };
}

function texts(response: any): string {
  const out: string[] = [];
  const walk = (c: any) => {
    const j = typeof c?.toJSON === 'function' ? c.toJSON() : c;
    const visit = (x: any) => {
      if (!x || typeof x !== 'object') return;
      if (typeof x.content === 'string') out.push(x.content);
      if (typeof x.label === 'string') out.push(`[${x.label}]`);
      for (const v of Object.values(x)) if (Array.isArray(v)) v.forEach(visit); else if (v && typeof v === 'object') visit(v);
    };
    visit(j);
  };
  (response.components ?? []).forEach(walk);
  return out.join('\n');
}

function ids(response: any): string[] {
  const out: string[] = [];
  const visit = (x: any) => {
    if (!x || typeof x !== 'object') return;
    if (typeof x.custom_id === 'string') out.push(x.custom_id);
    for (const v of Object.values(x)) if (Array.isArray(v)) v.forEach(visit); else if (v && typeof v === 'object') visit(v);
  };
  (response.components ?? []).forEach((c: any) => visit(c.toJSON()));
  return out;
}

describe('plugin panels in the panel system', () => {
  beforeEach(() => {
    const t = getCatalog().templates.find(x => x.key === 'suggestions')!;
    state.plugins = [validatePlugin(JSON.parse(JSON.stringify(t.plugin))).plugin];
    state.records = Array.from({ length: 7 }, (_, i) => ({ id: i + 1, createdAt: '', by: '1', values: { idea: `Idea ${i + 1}`, from: '5', votes: i } }));
  });

  it('registers, opens, pages, opens a record and removes it after asking', async () => {
    const { client, panels } = fakeClient();
    expect(syncPanels(client).registered).toEqual(['plg-suggestions-ideas']);
    const panel = panels.get(panelKey('suggestions', 'ideas'));
    expect(panel).toMatchObject({ name: 'Suggestions', category: 'Plugins', showInAdminPanel: true });
    const ctx = { client, interaction: null, panelId: panel.id, userId: '9', guildId: 'g1', accessMethod: 'web_ui' };

    const home = await panel.callback(ctx);
    const homeText = texts(home);
    expect(homeText).toContain('## Suggestions\n7 ideas, most votes first.');
    expect(homeText).toContain('**#7** Idea 7');
    expect(homeText).toContain('Page 1 of 2');
    const homeIds = ids(home);
    expect(homeIds).toContain('panel_plg-suggestions-ideas_btn_list_d_next_0');
    expect(homeIds).toContain('panel_plg-suggestions-ideas_btn_list_d_edit_0');
    for (const id of homeIds) expect(id.length).toBeLessThanOrEqual(100);

    const page2 = await panel.handleButton(ctx, 'list_d_next_0');
    expect(texts(page2)).toContain('Page 2 of 2');
    expect(texts(page2)).toContain('**#2** Idea 2');

    const open = await panel.handleButton(ctx, 'list_d_edit_0');
    expect(texts(open)).toContain('## Idea #7');
    const remove = ids(open).find(id => id.includes('_btn_b1_0_'))!;
    const ask = await panel.handleButton(ctx, remove.split('_btn_')[1]);
    expect(texts(ask)).toContain('Remove record #7? This cannot be undone.');
    const yes = ids(ask).find(id => id.includes('_btn_x'))!;
    const done = await panel.handleButton(ctx, yes.split('_btn_')[1]);
    expect(texts(done)).toContain('Removed record #7.');
    expect(state.records.map((r: StoredRecord) => r.id)).not.toContain(7);

    const compact = await panel.handleButton(ctx, 'list_d_toggle_detailed');
    expect(ids(compact)).toContain('panel_plg-suggestions-ideas_dropdown_select');
    const picked = await panel.handleDropdown(ctx, ['1']);
    expect(texts(picked)).toContain('## Idea #5');
  });

  it('drops panels of plugins that are off or gone, and answers a stale panel politely', async () => {
    const { client, panels } = fakeClient();
    syncPanels(client);
    const panel = panels.get('plg-suggestions-ideas');
    state.plugins[0].enabled = false;
    expect(syncPanels(client).removed).toEqual(['plg-suggestions-ideas']);
    expect(panels.size).toBe(0);
    const stale = await panel.callback({ client, interaction: null, panelId: panel.id, userId: '9', guildId: 'g1', accessMethod: 'web_ui' });
    expect(texts(stale)).toContain('This panel is not available right now');
    state.plugins[0].enabled = true;
    syncPanels(client);
    expect(syncPanels(client).registered).toEqual([]);
    dropPanels(client);
    expect(panels.size).toBe(0);
  });
});
