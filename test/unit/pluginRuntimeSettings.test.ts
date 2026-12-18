import { beforeEach, describe, expect, it, vi } from 'vitest';

import { getCatalog } from '../../src/bot/modules/plugin-runtime/engine/catalog';
import { RunHost, runTrigger } from '../../src/bot/modules/plugin-runtime/engine/executor';
import { idsIn, settingData, settingsModuleName } from '../../src/bot/modules/plugin-runtime/engine/settings';
import { OutMessage, PluginDef, SettingValues } from '../../src/bot/modules/plugin-runtime/engine/types';
import { validatePlugin } from '../../src/bot/modules/plugin-runtime/engine/validate';

// Settings per server: {setting.x} values, who may start a trigger, the schema for the bot's
// settings system, its settings panel and storage (data files faked in memory).

const state = vi.hoisted(() => ({ plugins: [] as any[], files: new Map<string, any>() }));

vi.mock('../../src/bot/modules/plugin-runtime/runtime/store', () => ({
  listPlugins: () => state.plugins,
  getPlugin: (id: string) => state.plugins.find(p => p.id === id),
  listRecords: () => [],
  readVar: () => 0,
  changeVar: () => 0,
  addRecord: () => { throw new Error('not used'); },
  changeRecord: () => null,
  removeRecord: () => false,
}));

vi.mock('../../src/bot/internalSetup/utils/dataManager', async importOriginal => {
  const key = (name: string, o: any) => `${o.scope === 'global' ? 'global' : o.guildId}/${o.category}/${name}`;
  return {
    ...(await importOriginal<object>()),
    loadData: (name: string, o: any, fallback: any) => (state.files.has(key(name, o)) ? JSON.parse(JSON.stringify(state.files.get(key(name, o)))) : fallback),
    saveData: (name: string, o: any, data: any) => { state.files.set(key(name, o), JSON.parse(JSON.stringify(data))); return true; },
    deleteDataOutcome: (name: string, o: any) => { state.files.delete(key(name, o)); return 'deleted'; },
  };
});

import { schemaFor, settingsFor, settingsPanelId } from '../../src/bot/modules/plugin-runtime/runtime/settings';
import { syncPanels } from '../../src/bot/modules/plugin-runtime/runtime/panels';
import { buildCommand, signatureOf } from '../../src/bot/modules/plugin-runtime/runtime/commands';
import { saveModuleSettings } from '../../src/bot/internalSetup/utils/settings/settingsStorage';
import { getSettingsSchema } from '../../src/bot/internalSetup/utils/settings/settingsDiscovery';

const ROLE = '111111111111111111';
const ROLE2 = '222222222222222222';
const CHANNEL = '333333333333333333';
const USER = '444444444444444444';

function welcome(): PluginDef {
  const t = getCatalog().templates.find(x => x.key === 'welcome');
  const result = validatePlugin(JSON.parse(JSON.stringify(t!.plugin)));
  expect(result.errors).toEqual([]);
  return result.plugin;
}

function host(values: SettingValues, opts: { roles?: string[]; perms?: string[] } = {}) {
  const seen = { replies: [] as OutMessage[], sent: [] as Array<{ channelId: string; msg: OutMessage }>, added: [] as string[] };
  const h: RunHost = {
    reply: async m => { seen.replies.push(m); return true; },
    send: async (channelId, msg) => { seen.sent.push({ channelId, msg }); },
    dm: async () => {},
    addRole: async (_u, roleId) => { seen.added.push(roleId); },
    removeRole: async () => {},
    hasRole: async (_u, roleId) => (opts.roles ?? []).includes(roleId),
    getVar: async () => 0,
    updateVar: async () => 0,
    sleep: async () => {},
    settings: async () => values,
    hasPermission: async (_u, p) => (opts.perms ?? []).includes(p),
  };
  return { h, seen };
}

const data = { user: `<@${USER}>`, 'user.id': USER, 'server.name': 'Test server', 'server.memberCount': '12', 'channel.id': '999999999999999999' };

describe('setting values', () => {
  it('formats each type and falls back to the default', () => {
    const plugin = {
      settings: [
        { id: 'a', type: 'text', label: 'A', default: 'hi' },
        { id: 'b', type: 'texts', label: 'B', default: 'one\n\n two \nthree' },
        { id: 'c', type: 'toggle', label: 'C' },
        { id: 'd', type: 'color', label: 'D', default: '#00ff00' },
        { id: 'e', type: 'roles', label: 'E' },
        { id: 'f', type: 'channel', label: 'F' },
        { id: 'g', type: 'choice', label: 'G', options: [{ value: 'x', label: 'X' }, { value: 'y', label: 'Y' }] },
        { id: 'h', type: 'number', label: 'H', min: 3 },
      ],
    } as unknown as PluginDef;
    const out = settingData(plugin, { e: [ROLE, ROLE2], f: CHANNEL, c: true }, () => 0.5);
    expect(out).toMatchObject({
      'setting.a': 'hi', 'setting.b': 'two', 'setting.c': 'yes', 'setting.d': '#00FF00',
      'setting.e': `<@&${ROLE}> <@&${ROLE2}>`, 'setting.e.count': '2', 'setting.f': `<#${CHANNEL}>`, 'setting.g': 'x', 'setting.h': '3',
    });
    expect(idsIn(out['setting.e'])).toEqual([ROLE, ROLE2]);
    expect(idsIn(`<@!${USER}>, ${ROLE}`)).toEqual([USER, ROLE]);
  });

  it('keeps the settings module name short enough for the settings panel custom ids', () => {
    const name = settingsModuleName('a'.repeat(32));
    expect(name).toMatch(/^plg-[a-z0-9]{7}$/);
    expect(settingsModuleName('a'.repeat(32))).toBe(name);
    expect(settingsModuleName('welcome')).not.toBe(name);
    // The longest settings custom id: panel_<panelId>_modal_multichannel_<key>_<module>_<category>.
    const longest = `panel_settings_${name}_modal_multichannel_${'k'.repeat(16)}_${name}_Plugins`;
    expect(longest.length).toBeLessThanOrEqual(100);
  });
});

describe('checking settings', () => {
  it('reports bad settings, unknown setting values and a role check on a non-role setting', () => {
    const r = validatePlugin({
      id: 'demo', name: 'Demo', variables: [],
      settings: [
        { id: 'Bad_Id', type: 'text', label: 'Bad' },
        { id: 'pick', type: 'choice', label: 'Pick', options: [] },
        { id: 'num', type: 'number', label: 'Num', min: 5, max: 2, default: 'x' },
        { id: 'tint', type: 'color', label: 'Tint' },
      ],
      triggers: [{
        id: 'go', type: 'slashCommand', name: 'go', description: 'Go', access: { rolesSetting: 'num' },
        actions: [{ type: 'reply', content: '{setting.nope}', embeds: [{ description: 'x', color: '{setting.tint}' }] }],
      }],
    });
    const messages = r.errors.map(e => e.message);
    expect(messages).toContain('A setting id is 1 to 16 lowercase letters, digits or dashes');
    expect(messages).toContain('A choice needs at least one option');
    expect(messages).toContain('The lowest value is above the highest');
    expect(messages).toContain('The default of "Num" does not fit a number setting');
    expect(messages).toContain('Setting "Num" is not a role or a role list, so it cannot say who may use this');
    expect(messages.some(m => /color/i.test(m))).toBe(false);
    expect(r.warnings.map(w => w.message)).toContain('{setting.nope} is not a setting of this plugin; add it under Settings');
  });
});

describe('running with settings', () => {
  it('greets in the channel, with the texts, colour and role a server set', async () => {
    const plugin = welcome();
    const { h, seen } = host({ channel: CHANNEL, role: ROLE, color: '0xFF0000', texts: 'Hello {user}, welcome to {server.name}' });
    const result = await runTrigger({ plugin, trigger: plugin.triggers[0], data, userId: USER }, h);
    expect(result.error).toBeUndefined();
    expect(seen.sent).toHaveLength(1);
    expect(seen.sent[0].channelId).toBe(CHANNEL);
    expect(seen.sent[0].msg.embeds![0]).toMatchObject({ description: `Hello <@${USER}>, welcome to Test server`, color: 0xff0000 });
    expect(seen.added).toEqual([ROLE]);
  });

  it('uses the defaults and the welcome channel when the server set nothing', async () => {
    const plugin = welcome();
    const { h, seen } = host({});
    await runTrigger({ plugin, trigger: plugin.triggers[0], data, userId: USER }, h);
    expect(seen.sent[0].channelId).toBe('999999999999999999');
    expect(seen.sent[0].msg.embeds![0].color).toBe(0x57f287);
    expect(seen.sent[0].msg.embeds![0].description).toContain(`<@${USER}>`);
    expect(seen.added).toEqual([]);
  });

  it('lets only members with the permission or a role from the setting start a trigger', async () => {
    const plugin = validatePlugin({
      id: 'demo', name: 'Demo', variables: [],
      settings: [{ id: 'staff', type: 'roles', label: 'Staff' }],
      triggers: [
        { id: 'go', type: 'slashCommand', name: 'go', description: 'Go', access: { rolesSetting: 'staff', deny: 'Staff only, {user}.' }, actions: [{ type: 'reply', content: 'done' }] },
        { id: 'mod', type: 'slashCommand', name: 'mod', description: 'Mod', access: { permission: 'manageGuild' }, actions: [{ type: 'reply', content: 'done' }] },
        { id: 'word', type: 'message', mode: 'contains', text: 'hi', access: { roles: [ROLE2] }, actions: [{ type: 'reply', content: 'done' }] },
      ],
    }).plugin;
    const run = async (i: number, values: SettingValues, opts: { roles?: string[]; perms?: string[] }) => {
      const { h, seen } = host(values, opts);
      const result = await runTrigger({ plugin, trigger: plugin.triggers[i], data, userId: USER }, h);
      return { result, replies: seen.replies };
    };
    const refused = await run(0, { staff: [ROLE] }, {});
    expect(refused.replies).toEqual([{ content: `Staff only, <@${USER}>.`, ephemeral: true }]);
    expect(refused.result.log[0]).toMatch(/^Not started/);
    expect((await run(0, { staff: [ROLE] }, { roles: [ROLE] })).replies[0].content).toBe('done');
    expect((await run(0, {}, {})).replies[0].content).toBe('done');
    expect((await run(1, {}, {})).replies[0]).toEqual({ content: 'You are not allowed to use this.', ephemeral: true });
    expect((await run(1, {}, { perms: ['manageGuild'] })).replies[0].content).toBe('done');
    expect((await run(2, {}, {})).replies).toEqual([]);
  });
});

describe('settings in the bot settings system', () => {
  beforeEach(() => {
    state.files.clear();
    state.plugins = [welcome()];
  });

  it('builds a schema with a section per group and the bot setting types', () => {
    const schema = schemaFor(state.plugins[0]);
    expect(schema.id).toBe(settingsModuleName('welcome'));
    expect(schema.scope).toBe('guild');
    expect(schema.sections.map(s => [s.id, s.name])).toEqual([['general', 'General'], ['group1', 'Roles']]);
    expect(schema.settings.channel).toMatchObject({ type: 'channel', default: null, section: 'general' });
    expect(schema.settings.texts).toMatchObject({ type: 'string', multiline: true });
    expect(schema.settings.color).toMatchObject({ type: 'color', default: '0x57F287' });
    expect(schema.settings.role).toMatchObject({ type: 'role', section: 'group1' });
  });

  it('registers a settings panel, stores a server value and reads it back for runs', async () => {
    const panels = new Map<string, any>();
    const client = { guilds: { cache: new Map() }, panelManager: { registerPanel: (p: any) => panels.set(p.id, p), unregisterPanel: (id: string) => panels.delete(id) } } as any;
    const { registered } = syncPanels(client);
    const id = settingsPanelId('welcome');
    expect(registered).toContain(id);
    const panel = panels.get(id);
    expect(panel.category).toBe('Settings');
    expect(panel.name).toBe('Welcome Settings');
    const shown = await panel.callback({ guildId: 'g1', userId: USER, client });
    expect(JSON.stringify(shown)).toContain('Welcome channel');

    expect(settingsFor('welcome', 'g1').role).toBeNull();
    expect(saveModuleSettings(settingsModuleName('welcome'), { role: ROLE }, 'g1')).toBe(true);
    expect(settingsFor('welcome', 'g1').role).toBe(ROLE);
    expect(settingsFor('welcome', 'g2').role).toBeNull();

    state.plugins = [];
    expect(syncPanels(client).removed).toContain(id);
    expect(getSettingsSchema(settingsModuleName('welcome'))).toBeNull();
  });
});

describe('who may use a slash command', () => {
  it('hides the command from members without the permission and changes its signature', () => {
    const plugin = { id: 'acc', name: 'Acc', version: 1, flows: [], triggers: [] } as unknown as PluginDef;
    const open = buildCommand(plugin, { id: 't1', type: 'slashCommand', name: 'open', description: 'Open', flow: 'f' } as any);
    const locked = buildCommand(plugin, { id: 't1', type: 'slashCommand', name: 'open', description: 'Open', flow: 'f', access: { permission: 'manageGuild' } } as any);
    expect(open.permissionsRequired).toBeUndefined();
    expect(locked.permissionsRequired).toEqual(['ManageGuild']);
    expect(signatureOf(open)).not.toBe(signatureOf(locked));
  });
});
