import { describe, expect, it, vi } from 'vitest';

import { PanelOutput, RunHost, runTrigger } from '../../src/bot/modules/plugin-runtime/engine/executor';
import { textProblem } from '../../src/bot/modules/plugin-runtime/engine/forms';
import { calculate } from '../../src/bot/modules/plugin-runtime/engine/math';
import { panelButtonCustomId, panelKey } from '../../src/bot/modules/plugin-runtime/engine/panels';
import { FormFieldDef, NotifyKind, OutMessage, PluginDef, StoredRecord } from '../../src/bot/modules/plugin-runtime/engine/types';
import { validatePlugin } from '../../src/bot/modules/plugin-runtime/engine/validate';

// NB88 fixes in the engine: one number reader, panel button room, list buttons rendered once, the upgraded
// remove flow, upgraded panels past the caps, https links, and random with no whole number in range.

const state = vi.hoisted(() => ({ plugins: [] as any[], picked: {} as Record<string, unknown> }));

vi.mock('../../src/bot/modules/plugin-runtime/runtime/store', () => ({
  MODULE_NAME: 'plugin-runtime',
  listPlugins: () => state.plugins,
  getPlugin: (id: string) => state.plugins.find(p => p.id === id),
}));
vi.mock('../../src/bot/modules/plugin-runtime/runtime/settings', async importOriginal => ({
  ...(await importOriginal<object>()),
  settingsFor: () => state.picked,
}));

import { syncPanels } from '../../src/bot/modules/plugin-runtime/runtime/panels';

function host(records: StoredRecord[] = [], panelKeyName?: string) {
  const replies: OutMessage[] = [];
  const notices: Array<{ kind: NotifyKind; text: string }> = [];
  const pages: OutMessage[] = [];
  const store = { records };
  let next = 100;
  const panel: PanelOutput | undefined = panelKeyName ? {
    page: m => { pages.push(m); },
    list: () => undefined,
    notify: (kind, text) => { notices.push({ kind, text }); },
    stopped: () => undefined,
    close: () => undefined,
    buttonId: (id, value) => panelButtonCustomId(panelKeyName, id, value),
    open: async () => undefined,
  } : undefined;
  const h: RunHost = {
    reply: async m => { replies.push(m); return true; },
    send: async () => undefined,
    dm: async () => undefined,
    addRole: async () => undefined,
    removeRole: async () => undefined,
    hasRole: async () => false,
    getVar: async def => def.default,
    updateVar: async (def, _u, change) => change(def.default),
    sleep: async () => undefined,
    records: {
      list: async () => [...store.records],
      add: async (_c, by, values) => { const r = { id: next++, createdAt: '', by, values }; store.records.push(r); return r; },
      change: async () => null,
      remove: async (_c, id) => {
        const before = store.records.length;
        store.records = store.records.filter(r => r.id !== id);
        return store.records.length !== before;
      },
    },
    ...(panel ? { panel } : {}),
  };
  return { h, replies, notices, pages, store };
}

const ok = (input: unknown): PluginDef => {
  const r = validatePlugin(input);
  if (!r.ok) throw new Error(JSON.stringify(r.errors));
  return r.plugin;
};

const run = (p: PluginDef, id: string, h: RunHost, data: Record<string, string> = {}) =>
  runTrigger({ plugin: p, trigger: p.triggers.find(t => t.id === id)!, data: { user: '<@111>', 'user.id': '111', ...data }, userId: '111' }, h);

const field = (check: string): FormFieldDef => ({ id: 'x', label: 'X', style: 'short', check } as FormFieldDef);

describe('numbers', () => {
  it('the form check accepts only what the blocks read as a number', async () => {
    expect(textProblem(field('number'), '1,5')).toBe('needs a number, not "1,5"');
    expect(textProblem(field('whole'), '1,000')).toBeNull();
    expect(textProblem(field('number'), '0x10')).toBe('needs a number, not "0x10"');
    const p = ok({
      formatVersion: 1, id: 'n', name: 'n', description: '', enabled: true, variables: [],
      collections: [{ name: 'buys', fields: [{ name: 'qty', type: 'number' }] }],
      triggers: [{ id: 'c', type: 'slashCommand', name: 'c', description: 'd', actions: [
        { type: 'addRecord', collection: 'buys', values: { qty: '{option.qty}' } },
        { type: 'if', left: '{option.qty}', op: 'greaterThan', right: '999', then: [{ type: 'reply', content: 'big {record.qty}' }], else: [{ type: 'reply', content: 'small' }] },
      ] }],
    });
    const t = host();
    const r = await run(p, 'c', t.h, { 'option.qty': '1,000' });
    expect(r.ok).toBe(true);
    expect(t.store.records[0].values.qty).toBe(1000);
    expect(t.replies[0].content).toBe('big 1000');
  });

  it('random gives nothing when no whole number lies between the bounds', () => {
    expect(calculate('random', '1.2', '1.8')).toEqual({ value: '', note: 'no whole number lies between 1.2 and 1.8, so the result is empty' });
    expect(calculate('random', '1', '3', undefined, () => 0.99).value).toBe('3');
  });
});

describe('form links', () => {
  it('asks for https', () => {
    expect(textProblem(field('link'), 'http://example.com/a.png')).toBe('needs a web link starting with https://, not "http://example.com/a.png"');
    expect(textProblem(field('link'), 'https://example.com/a.png')).toBeNull();
  });
});

describe('buttons from a saved list', () => {
  it('show what a member saved as written', async () => {
    const p = ok({
      formatVersion: 1, id: 'l', name: 'l', description: '', enabled: true, variables: [],
      collections: [{ name: 'ideas', fields: [{ name: 'name', type: 'text' }] }],
      triggers: [
        { id: 'c', type: 'slashCommand', name: 'c', description: 'd', actions: [
          { type: 'reply', content: 'Pick', rows: [{ listButtons: { collection: 'ideas', label: '{record.name}', buttonId: 'go', style: 'primary', sort: 'oldest' } }] },
        ] },
        { id: 'b', type: 'button', buttonId: 'go', actions: [{ type: 'reply', content: '{button.value}' }] },
      ],
    });
    const t = host([{ id: 7, createdAt: '', by: '5', values: { name: '{user} {user.id}' } }]);
    await run(p, 'c', t.h);
    expect(t.replies[0].rows![0].buttons!.map(b => [b.label, b.customId])).toEqual([['{user} {user.id}', 'plg_l_go_7']]);
  });
});

const longPlugin = 'p'.repeat(25);
const longPanel = 'q'.repeat(25);
const longButton = 'b'.repeat(32);

function panelPlugin(buttonId: string) {
  return {
    formatVersion: 1, id: longPlugin, name: 'Long', description: '', enabled: true, variables: [],
    panels: [{ id: longPanel, name: 'Desk', description: '' }],
    triggers: [
      { id: 'open', type: 'panelOpened', panelId: longPanel, actions: [{ type: 'showPage', content: 'Hi', rows: [{ buttons: [{ label: 'Go', style: 'primary', buttonId, value: '{user.id}' }] }] }] },
      { id: 'go', type: 'panelButton', panelId: longPanel, buttonId, actions: [{ type: 'notify', kind: 'info', text: '{button.value}' }] },
    ],
  };
}

describe('panel button room', () => {
  it('warns at save when a carried value cannot fit, and logs it when one is dropped', async () => {
    const tight = validatePlugin(panelPlugin(longButton));
    expect(tight.warnings.map(w => w.message)).toContain(`Panel button "${longButton}" may lose the value it carries on panel "Desk": Discord takes 100 characters for the plugin id, panel id, button id and value together. Shorten the button id or the panel id.`);
    expect(validatePlugin(panelPlugin('go')).warnings.map(w => w.message).join('\n')).not.toMatch(/may lose the value/);
    const t = host([], panelKey(longPlugin, longPanel));
    const r = await run(tight.plugin, 'open', t.h, { 'user.id': '400000000000000004' });
    expect(r.log).toContain(`Button "${longButton}" was shown without its value "400000000000000004": the plugin, panel and button ids leave no room for it in Discord's 100 characters`);
  });
});

const legacyPanel = {
  id: 'ideas', name: 'Ideas', description: '',
  pages: [
    { id: 'all', title: 'All ideas', text: '', buttons: [], list: { collection: 'ideas', match: [], sort: 'newest', item: '#{record.id} {record.idea}', openPage: 'idea' } },
    { id: 'idea', title: 'Idea #{record.id}', text: '{record.idea}', buttons: [{ label: 'Remove', style: 'danger', action: 'removeRecord' }, { label: 'Back', style: 'secondary', action: 'back' }] },
  ],
};

function legacy(ownTriggers: number) {
  return {
    formatVersion: 1, id: 'old', name: 'Old', description: '', enabled: true, variables: [],
    collections: [{ name: 'ideas', fields: [{ name: 'idea', type: 'text' }] }],
    panels: [JSON.parse(JSON.stringify(legacyPanel))],
    triggers: Array.from({ length: ownTriggers }, (_, i) => ({ id: `j${i}`, type: 'memberJoin', actions: [{ type: 'log', text: 'x' }] })),
  };
}

describe('an upgraded old panel', () => {
  it('says the record was removed only when it was', async () => {
    const p = ok(legacy(0));
    const t = host([{ id: 5, createdAt: '', by: '1', values: { idea: 'Tea' } }], panelKey('old', 'ideas'));
    await run(p, 'p-ideas-rm-yes', t.h, { 'button.value': '5' });
    expect(t.store.records).toEqual([]);
    expect(t.notices).toEqual([{ kind: 'success', text: 'Removed record #5.' }]);
    await run(p, 'p-ideas-rm-yes', t.h, { 'button.value': '5' });
    expect(t.notices[1]).toEqual({ kind: 'warning', text: 'That record is not in "ideas" any more, so nothing was removed.' });
  });

  const saveTwice = (input: unknown) => {
    const first = validatePlugin(input);
    const second = validatePlugin(JSON.parse(JSON.stringify(first.plugin)));
    return { first, second };
  };

  it('changes to the new format when it fits, and saves again as it is', () => {
    const { first, second } = saveTwice(legacy(20));
    expect(first.errors).toEqual([]);
    expect(first.plugin.triggers).toHaveLength(25);
    expect(first.plugin.triggers.map(t => t.id)).toEqual(expect.arrayContaining(['j19', 'p-ideas-rm-ask', 'p-ideas-rm-yes', 'p-ideas-open']));
    expect(second.errors).toEqual([]);
    expect(second.plugin.triggers).toHaveLength(25);
  });

  it('stays in the old format when it does not fit, says what to remove, and saves again', () => {
    const { first, second } = saveTwice(legacy(24));
    const warning = 'Panel "Ideas" is in an old format and shows nothing until it changes to the new one, which needs 5 triggers and 4 flows. A plugin can have 25 triggers and 25 flows, so remove 4 triggers from this plugin and save it; the panel changes on that save.';
    for (const r of [first, second]) {
      expect(r.errors).toEqual([]);
      expect(r.plugin.triggers).toHaveLength(24);
      expect(r.plugin.panels![0].pages).toHaveLength(2);
      expect(r.warnings.map(w => w.message)).toContain(warning);
    }
    expect(validatePlugin(legacy(26)).errors).toContainEqual({ path: 'triggers', message: 'At most 25 triggers' });
  });
});

describe('a panel open to a role setting', () => {
  const STAFF = '111111111111111111';
  const HELPER = '222222222222222222';
  const GUILD = '333333333333333333';
  const plugin = (access: object) => ok({
    formatVersion: 1, id: 'desk', name: 'Desk', description: '', enabled: true, variables: [],
    settings: [{ id: 'staff', type: 'roles', label: 'Staff roles' }],
    panels: [{ id: 'desk', name: 'Desk', description: '', access }],
    triggers: [{ id: 'open', type: 'panelOpened', panelId: 'desk', actions: [{ type: 'showPage', content: 'Hi' }] }],
  });
  const fakeClient = (roles: string[], fetchError?: Error) => {
    const panels = new Map<string, any>();
    const member = { displayName: 'Sam', displayAvatarURL: () => 'm.png', roles: { cache: new Map(roles.map(r => [r, {}])) } };
    const fetch = async () => { if (fetchError) throw fetchError; return member; };
    const guild = { id: GUILD, name: 'Server', memberCount: 2, iconURL: () => null, channels: { cache: new Map() }, roles: { cache: new Map() }, members: { me: null, cache: new Map(), fetch } };
    const client = {
      guilds: { cache: new Map([[GUILD, guild]]) }, users: { cache: new Map() }, ws: { ping: 5 },
      user: { id: '1', username: 'Bot', displayAvatarURL: () => 'b.png' },
      panelManager: { registerPanel: (o: any) => panels.set(o.id, o), unregisterPanel: (id: string) => panels.delete(id) },
    } as any;
    return { client, panels };
  };
  const registered = (p: PluginDef, roles: string[] = [], fetchError?: Error) => {
    const { client, panels } = fakeClient(roles, fetchError);
    state.plugins = [p];
    syncPanels(client);
    return { panel: panels.get(panelKey('desk', 'desk')), client };
  };
  const text = (r: any) => JSON.stringify(r, (_k, v) => (v && typeof v.toJSON === 'function' ? v.toJSON() : v));

  it('gives the panel system no fixed roles to refuse by, and lets a member with a picked role in', async () => {
    state.picked = { staff: [HELPER] };
    expect(registered(plugin({ permission: 'none', roles: [STAFF] })).panel.allowedRoles).toEqual([STAFF]);
    const { panel, client } = registered(plugin({ permission: 'none', roles: [STAFF], rolesSetting: 'staff' }), [HELPER]);
    expect(panel.allowedRoles).toBeUndefined();
    const shown = await panel.callback({ client, interaction: null, panelId: panel.id, userId: '444444444444444444', guildId: GUILD, accessMethod: 'discord' });
    expect(text(shown)).toContain('Hi');
  });

  it("refuses a member site visitor who holds none of the roles, and lets the socket's owner and a dev on the devs' site in", async () => {
    state.picked = { staff: [HELPER] };
    const { panel, client } = registered(plugin({ permission: 'none', roles: [STAFF], rolesSetting: 'staff' }), []);
    const shown = await panel.callback({ client, interaction: null, panelId: panel.id, userId: '444444444444444444', guildId: GUILD, accessMethod: 'web_ui' });
    expect(text(shown)).toContain('You need one of the roles this panel is for to open it.');
    const owner = await panel.callback({ client, interaction: null, panelId: panel.id, userId: 'web-ui-owner', guildId: GUILD, accessMethod: 'web_ui' });
    expect(text(owner)).toContain('Hi');
    const onDevSite = await panel.callback({ client, interaction: null, panelId: panel.id, userId: '444444444444444444', guildId: GUILD, accessMethod: 'web_ui', fromDevSite: true });
    expect(text(onDevSite)).toContain('Hi');
  });

  it('says it cannot confirm the roles when the member read fails, and that the account is not a member when Discord says so', async () => {
    state.picked = { staff: [HELPER] };
    const access = { permission: 'none', roles: [STAFF], rolesSetting: 'staff' };
    for (const accessMethod of ['web_ui', 'discord']) {
      const failed = registered(plugin(access), [], new Error('no answer from Discord'));
      const shown = await failed.panel.callback({ client: failed.client, interaction: null, panelId: failed.panel.id, userId: '444444444444444444', guildId: GUILD, accessMethod });
      expect(text(shown)).toContain("Can't confirm your permissions in this server: the bot could not read your membership there (no answer from Discord). Nothing was run; try again in a moment.");
      expect(text(shown)).not.toContain('You need one of the roles');
      const gone = registered(plugin(access), [], Object.assign(new Error('Unknown Member'), { code: 10007 }));
      const left = await gone.panel.callback({ client: gone.client, interaction: null, panelId: gone.panel.id, userId: '444444444444444444', guildId: GUILD, accessMethod });
      expect(text(left)).toContain('Your Discord account is not a member of this server; nothing was run.');
    }
  });
});
