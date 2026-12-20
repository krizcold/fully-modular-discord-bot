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
  changeVar: () => 0,
  addRecord: () => { throw new Error('not used'); },
  changeRecord: () => null,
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
      guilds: { cache: new Map([['g1', { id: 'g1', name: 'Test server', memberCount: 5, iconURL: () => null, channels: { cache: new Map() }, roles: { cache: new Map() }, members: { cache: new Map(), me: null, fetch: async () => null } }]]) },
      users: { cache: new Map() },
      user: { id: '1', username: 'Bot', displayAvatarURL: () => 'https://cdn.discordapp.com/embed/avatars/2.png' }, ws: { ping: 40 },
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

  it('registers, opens, pages, opens a record and removes it', async () => {
    const { client, panels } = fakeClient();
    expect(syncPanels(client).registered).toEqual(['plg-suggestions-ideas']);
    const panel = panels.get(panelKey('suggestions', 'ideas'));
    expect(panel).toMatchObject({ name: 'Suggestions', category: 'Plugins', showInAdminPanel: true, adminPanelIcon: '\u{1F4A1}' });
    expect(panel.requiredPermissions).toHaveLength(1);
    const ctx = { client, interaction: null, panelId: panel.id, userId: '9', guildId: 'g1', accessMethod: 'web_ui' };

    const home = await panel.callback(ctx);
    const homeText = texts(home);
    expect(homeText).toContain('## Suggestions\n7 ideas, most votes first.');
    expect(homeText).toMatch(/\*\*#\d+\*\* Idea \d+/);
    expect(homeText).toContain('Page 1 of 2');
    const homeIds = ids(home);
    const next = homeIds.find(id => id.endsWith('_btn_list_d_next_0'))!;
    expect(next).toBeTruthy();
    for (const id of homeIds) expect(id.length).toBeLessThanOrEqual(100);
    const after = (id: string) => id.split('_btn_').slice(1).join('_btn_');

    const page2 = await panel.handleButton(ctx, after(next));
    expect(texts(page2)).toContain('Page 2 of 2');

    const firstOpen = homeIds.find(id => id.endsWith('_btn_list_d_edit_0'))!;
    const open = await panel.handleButton(ctx, after(firstOpen));
    expect(texts(open)).toContain('## Idea #7');
    const remove = ids(open).find(id => id.includes('_btn_b:remove:'))!;
    expect(remove).toBe('panel_plg-suggestions-ideas_btn_b:remove:7');
    const done = await panel.handleButton(ctx, after(remove));
    expect(done.notification).toMatchObject({ type: 'success', message: 'Idea #7 is gone.' });
    expect(state.records.map((r: StoredRecord) => r.id)).not.toContain(7);
    expect(texts(done)).toContain('6 ideas');

    const toggle = ids(done).find(id => id.includes('_toggle_'))!;
    const compact = await panel.handleButton(ctx, after(toggle));
    const dropdown = ids(compact).find(id => id.includes('_dropdown_'))!;
    expect(dropdown).toBeTruthy();
    const picked = await panel.handleDropdown(ctx, ['0'], dropdown.split('_dropdown_')[1]);
    expect(texts(picked)).toContain('## Idea #6');

    const unknown = await panel.handleButton(ctx, 'b:nothing');
    expect(unknown.notification).toMatchObject({ type: 'warning' });
    expect(texts(unknown)).toContain('## Suggestions');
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
