import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ApplicationCommandType, PermissionsBitField } from 'discord.js';

import { validatePlugin } from '../../src/bot/modules/plugin-runtime/engine/validate';

// NB88 data-2 and data-3: Publish commands lists and records only the commands Discord holds after the sync, and keeps a
// stale command whose delete failed so the next publish tries it again.

interface Held { id: string; name: string; type: ApplicationCommandType; description?: string; options?: any[] }

const state = vi.hoisted(() => ({
  plugins: [] as any[],
  published: [] as any[],
  saved: null as any[] | null,
  own: { manifest: { name: 'plugin-runtime' }, commands: [] as any[] },
  global: [] as Held[],
  test: [] as Held[],
  synced: { sweep: 'none', deleted: 0 } as object | null,
  deleteFails: false,
  testRefused: false,
  deleted: [] as string[],
  fetched: [] as any[],
}));

vi.mock('../../src/bot/modules/plugin-runtime/runtime/store', () => ({
  MODULE_NAME: 'plugin-runtime',
  listPlugins: () => state.plugins,
  pluginListRead: () => true,
  getPlugin: (id: string) => state.plugins.find(p => p.id === id),
  getPublished: () => state.published,
  setPublished: async (commands: any[]) => { state.saved = commands; state.published = commands; return { ok: true }; },
}));

vi.mock('../../src/bot/internalSetup/utils/moduleRegistry', () => ({
  getModuleRegistry: () => ({
    getAllModules: () => [state.own],
    getModule: (name: string) => (name === 'plugin-runtime' ? state.own : undefined),
  }),
}));

vi.mock('../../src/bot/internalSetup/utils/commandUtils', () => ({
  reRegisterSlashCommands: async () => state.synced,
}));

const listOf = (items: Held[]) => ({ values: () => items.values() });

vi.mock('../../src/bot/internalSetup/utils/clientApplication', () => ({
  resolveClientApplication: async () => ({
    commands: {
      fetch: async (opts?: { guildId?: string }) => {
        state.fetched.push(opts);
        if (opts?.guildId && state.testRefused) throw new Error('Missing Access');
        return listOf(opts?.guildId ? state.test : state.global);
      },
      delete: async (id: string) => {
        if (state.deleteFails) throw new Error('rate limited');
        state.deleted.push(id);
        state.global = state.global.filter(c => c.id !== id);
        state.test = state.test.filter(c => c.id !== id);
      },
    },
  }),
}));

import { publishCommands, unpublishedChanges } from '../../src/bot/modules/plugin-runtime/runtime/commands';

const slash = (name: string, testOnly = true) => ({ id: `t-${name}`, type: 'slashCommand', name, description: `About ${name}`, testOnly, options: [], actions: [{ type: 'reply', content: 'ok' }] });
const plugin = (id: string, triggers: unknown[]) => {
  const r = validatePlugin({ formatVersion: 1, id, name: id, description: '', enabled: true, variables: [], triggers });
  if (!r.ok) throw new Error(JSON.stringify(r.errors));
  return r.plugin;
};
const held = (name: string, testOnly = true, more: Partial<Held> & { defaultMemberPermissions?: unknown } = {}): Held =>
  ({ id: `d-${name}`, name, type: ApplicationCommandType.ChatInput, description: testOnly ? `[TEST] About ${name}` : `About ${name}`, options: [], defaultMemberPermissions: null, ...(testOnly ? {} : { contexts: [0] }), ...more }) as Held;
const opt = (name: string) => ({ name, description: `The ${name}`, type: 'string', required: false });
const heldOpt = (name: string) => ({ name, description: `The ${name}`, type: 3, required: false });

beforeEach(() => {
  process.env.GUILD_ID = '900000000000000001';
  state.plugins = [];
  state.published = [];
  state.saved = null;
  state.own.commands = [];
  state.global = [];
  state.test = [];
  state.synced = { sweep: 'none', deleted: 0 };
  state.deleteFails = false;
  state.testRefused = false;
  state.deleted = [];
  state.fetched = [];
});

describe('the bot\'s Mod Tools entry', () => {
  it('a plugin removal leaves the bot\'s Mod Tools entry on Discord', async () => {
    state.published = [{ name: 'Mod Tools', testOnly: true, pluginId: 'p', kind: 'message' }];
    state.test = [{ id: 'bot-mod-tools', name: 'Mod Tools', type: ApplicationCommandType.Message }];
    const result = await publishCommands({} as never);
    expect(state.deleted).toEqual([]);
    expect(result.removed).toEqual([]);
    expect(state.test.map(c => c.id)).toEqual(['bot-mod-tools']);
  });
});

describe('data-2: what Discord holds after the sync', () => {
  it('lists and records only commands Discord holds, and names the rest as skipped', async () => {
    state.plugins = [plugin('p', [slash('hello'), slash('quote')])];
    state.test = [held('hello')];
    const result = await publishCommands({} as never);
    expect(result.ok).toBe(true);
    expect(result.registered).toEqual(['/hello']);
    expect(result.skipped.some(s => s.startsWith('/quote is not on Discord'))).toBe(true);
    expect(state.saved!.map(c => c.name)).toEqual(['hello']);
    expect(unpublishedChanges()).toEqual(['/quote is new']);
  });

  it('keeps a command with an edit Discord did not take as still to publish', async () => {
    state.plugins = [plugin('p', [slash('hello')])];
    state.test = [{ ...held('hello'), description: '[TEST] An older text' }];
    const result = await publishCommands({} as never);
    expect(result.registered).toEqual([]);
    expect(unpublishedChanges()).toEqual(['/hello has a new description or options']);
  });

  it('keeps a command whose options Discord holds in another order as still to publish, as registerCommands does', async () => {
    state.plugins = [plugin('p', [{ ...slash('pick'), options: [opt('alpha'), opt('beta')] }])];
    state.test = [held('pick', true, { options: [heldOpt('beta'), heldOpt('alpha')] })];
    const result = await publishCommands({} as never);
    expect(result.registered).toEqual([]);
    expect(unpublishedChanges()).toEqual(['/pick has a new description or options']);
    state.test = [held('pick', true, { options: [heldOpt('alpha'), heldOpt('beta')] })];
    expect((await publishCommands({} as never)).registered).toEqual(['/pick']);
    expect(unpublishedChanges()).toEqual([]);
  });

  it('counts a command with a permission as published once Discord holds it, and reads both lists with their localizations', async () => {
    state.plugins = [plugin('p', [{ ...slash('mod'), access: { permission: 'manageGuild' } }])];
    state.test = [held('mod', true, { defaultMemberPermissions: new PermissionsBitField('ManageGuild') })];
    const result = await publishCommands({} as never);
    expect(result.registered).toEqual(['/mod']);
    expect(unpublishedChanges()).toEqual([]);
    expect(state.fetched).toEqual([{ withLocalizations: true }, { guildId: '900000000000000001', withLocalizations: true }]);
  });

  it('keeps a permission or an option text Discord did not take as still to publish', async () => {
    state.plugins = [plugin('p', [{ ...slash('mod'), access: { permission: 'manageGuild' } }, { ...slash('ask'), options: [opt('q')] }])];
    state.test = [held('mod'), held('ask', true, { options: [{ ...heldOpt('q'), description: 'Older text' }] })];
    const result = await publishCommands({} as never);
    expect(result.registered).toEqual([]);
    expect(unpublishedChanges()).toEqual(['/mod has a new description or options', '/ask has a new description or options']);
  });

  it('answers a failure when Discord refused the sync, also with no plugin commands left', async () => {
    state.synced = null;
    const result = await publishCommands({} as never);
    expect(result.ok).toBe(false);
    expect(state.saved).toBeNull();
  });
});

describe('a publish while the test server\'s command list cannot be read', () => {
  const reason = 'the bot is not in the server set as GUILD_ID yet; invite the bot to it';
  beforeEach(() => {
    state.testRefused = true;
    state.synced = { sweep: 'off', deleted: 0, serverUnread: reason };
  });

  it('records the global commands Discord holds and says why the test-server one was not sent', async () => {
    state.plugins = [plugin('p', [slash('everywhere', false), slash('here')])];
    state.global = [held('everywhere', false)];
    const result = await publishCommands({} as never);
    expect(result.ok).toBe(true);
    expect(result.registered).toEqual(['/everywhere']);
    expect(result.skipped).toEqual([`/here was not sent to Discord: ${reason}. After that, publish again.`]);
    expect(state.saved!.map(c => c.name)).toEqual(['everywhere']);
    expect(unpublishedChanges()).toEqual(['/here is new']);
  });

  it('keeps the record of test-server commands published before, and of ones still to remove', async () => {
    state.plugins = [plugin('p', [slash('here')])];
    state.published = [
      { name: 'here', testOnly: true, pluginId: 'p', signature: 'old' },
      { name: 'gone', testOnly: true, pluginId: 'p', signature: 'x' },
    ];
    const result = await publishCommands({} as never);
    expect(result.removed).toEqual([]);
    expect(result.skipped).toContain(`/gone was not removed from Discord: ${reason}. After that, publish again.`);
    expect(state.saved).toEqual([
      { name: 'here', testOnly: true, pluginId: 'p', signature: 'old' },
      { name: 'gone', testOnly: true, pluginId: 'p', signature: 'x', removing: true },
    ]);
  });
});

describe('data-3: a stale command whose delete failed', () => {
  it('stays in the record as still to remove, and the next publish deletes it', async () => {
    state.published = [{ name: 'old', testOnly: true, pluginId: 'gone', signature: 'x' }];
    state.test = [held('old')];
    state.deleteFails = true;
    const first = await publishCommands({} as never);
    expect(first.ok).toBe(true);
    expect(first.removed).toEqual([]);
    expect(first.skipped.some(s => s.startsWith('/old is still on Discord'))).toBe(true);
    expect(state.saved).toEqual([{ name: 'old', testOnly: true, pluginId: 'gone', signature: 'x', removing: true }]);
    expect(unpublishedChanges()).toEqual(['/old was removed and is still on Discord']);
    state.deleteFails = false;
    const second = await publishCommands({} as never);
    expect(second.removed).toEqual(['/old']);
    expect(state.saved).toEqual([]);
    expect(unpublishedChanges()).toEqual([]);
  });
});
