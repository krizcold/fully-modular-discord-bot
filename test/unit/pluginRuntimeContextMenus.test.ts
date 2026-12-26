import { describe, expect, it, vi } from 'vitest';
import { ApplicationCommandType } from 'discord.js';

import { getCatalog } from '../../src/bot/modules/plugin-runtime/engine/catalog';
import { RunHost, runTrigger } from '../../src/bot/modules/plugin-runtime/engine/executor';
import { checkInputs, triggerGives } from '../../src/bot/modules/plugin-runtime/engine/flows';
import { OutMessage, PluginDef, StoredRecord, Trigger } from '../../src/bot/modules/plugin-runtime/engine/types';
import { validatePlugin } from '../../src/bot/modules/plugin-runtime/engine/validate';

// Right-click commands on a message or a member: what the editor may save, what goes to Discord,
// which placeholders they give, and a run of the quote book template.

const state = vi.hoisted(() => ({ plugins: [] as any[], published: [] as any[], elsewhere: [] as any[], own: { manifest: { name: 'plugin-runtime' }, commands: [] as any[] } }));

vi.mock('../../src/bot/modules/plugin-runtime/runtime/store', () => ({
  MODULE_NAME: 'plugin-runtime',
  listPlugins: () => state.plugins,
  pluginListRead: () => true,
  getPlugin: (id: string) => state.plugins.find(p => p.id === id),
  getPublished: () => state.published,
  setPublished: async () => ({ ok: true }),
}));

vi.mock('../../src/bot/internalSetup/utils/moduleRegistry', () => ({
  getModuleRegistry: () => ({
    getAllModules: () => [state.own, { manifest: { name: 'examples' }, commands: state.elsewhere }],
    getModule: (name: string) => (name === 'plugin-runtime' ? state.own : undefined),
  }),
}));

import { buildCommand, buildContextMenu, collectCommands, commandLabel, installCommands, signatureOf, unpublishedChanges } from '../../src/bot/modules/plugin-runtime/runtime/commands';
import { targetData } from '../../src/bot/modules/plugin-runtime/runtime/dispatch';

const USER = '444444444444444444';
const AUTHOR = '555555555555555555';

function plugin(triggers: unknown[], extra: object = {}): ReturnType<typeof validatePlugin> {
  return validatePlugin({ formatVersion: 1, id: 'menus', name: 'Menus', description: '', enabled: true, variables: [], triggers, ...extra });
}

const menu = (id: string, name: string, target = 'message', more: object = {}) => ({ id, type: 'contextMenu', name, target, actions: [{ type: 'reply', content: 'ok' }], ...more });

function quoteBook(): PluginDef {
  const t = getCatalog().templates.find(x => x.key === 'quotes');
  const result = validatePlugin(JSON.parse(JSON.stringify(t!.plugin)));
  expect(result.errors).toEqual([]);
  expect(result.warnings).toEqual([]);
  return result.plugin;
}

function host() {
  const seen = { replies: [] as OutMessage[] };
  const rows: StoredRecord[] = [];
  const h: RunHost = {
    reply: async m => { seen.replies.push(m); return true; },
    send: async () => {},
    dm: async () => {},
    addRole: async () => {},
    removeRole: async () => {},
    hasRole: async () => false,
    getVar: async () => 0,
    updateVar: async () => 0,
    sleep: async () => {},
    records: {
      list: async () => rows,
      add: async (_c, by, values) => { const r = { id: rows.length + 1, createdAt: new Date().toISOString(), by, values }; rows.push(r); return r; },
      change: async () => null,
      remove: async () => false,
    },
  };
  return { h, seen, rows };
}

describe('right-click commands in the editor', () => {
  it('keeps capitals and spaces, tidies spaces and defaults to messages', () => {
    const r = plugin([{ ...menu('a', '  Save   as quote ', 'nonsense') }]);
    expect(r.errors).toEqual([]);
    expect(r.plugin.triggers[0]).toMatchObject({ type: 'contextMenu', name: 'Save as quote', target: 'message', testOnly: true });
  });

  it('refuses a name Discord does not take', () => {
    expect(plugin([menu('a', '')]).errors.map(e => e.message)).toContain("A right-click command's name is 1 to 32 letters, numbers, spaces, - _ or '");
    expect(plugin([menu('a', 'Save/quote')]).errors).toHaveLength(1);
    expect(plugin([menu('a', 'x'.repeat(33))]).errors).toHaveLength(1);
  });

  it('allows 15 of each kind and one name per command', () => {
    const upTo = (n: number) => Array.from({ length: n }, (_, i) => i + 1);
    const fifteen = upTo(15).map(n => menu(`m${n}`, `Message ${n}`));
    expect(plugin([...fifteen, ...upTo(15).map(n => menu(`u${n}`, `Member ${n}`, 'user'))]).errors.map(e => e.message)).not.toContain('Discord takes at most 15 right-click commands on messages');
    expect(plugin([...fifteen, ...upTo(15).map(n => menu(`u${n}`, `Member ${n}`, 'user'))]).errors.map(e => e.message)).not.toContain('Discord takes at most 15 right-click commands on members');
    expect(plugin([...fifteen, menu('m16', 'Message 16')]).errors.map(e => e.message)).toContain('Discord takes at most 15 right-click commands on messages');
    const clash = plugin([menu('a', 'hello'), { id: 'b', type: 'slashCommand', name: 'hello', description: 'Hi', actions: [{ type: 'reply', content: 'hi' }] }]);
    expect(clash.errors.map(e => e.message)).toContain('Two commands share a name');
  });

  it('may open a form or a panel', () => {
    const r = plugin([
      { ...menu('a', 'Report'), actions: [{ type: 'showForm', formId: 'why' }] },
      { id: 'f', type: 'form', formId: 'why', title: 'Why', fields: [{ id: 'reason', label: 'Reason', style: 'short' }], actions: [{ type: 'reply', content: 'thanks' }] },
    ]);
    expect(r.errors).toEqual([]);
  });

  it('gives the target, and the message only on a message', () => {
    const onMessage = { type: 'contextMenu', target: 'message' } as unknown as Trigger;
    const onMember = { type: 'contextMenu', target: 'user' } as unknown as Trigger;
    const slash = { type: 'slashCommand', options: [] } as unknown as Trigger;
    expect(triggerGives(onMember, { kind: 'target', name: 'name' })).toBe(true);
    expect(triggerGives(slash, { kind: 'target', name: '' })).toBe(false);
    expect(triggerGives(onMessage, { kind: 'message', name: 'content' })).toBe(true);
    expect(triggerGives(onMember, { kind: 'message', name: 'content' })).toBe(false);
    const flow = { id: 'f', name: 'F', inputs: [{ name: 'who', type: 'user' }], actions: [] } as any;
    expect(checkInputs({ ...onMember, fill: { who: { from: 'target' } } } as any, flow)[0].status).toBe('ok');
    expect(checkInputs({ ...slash, fill: { who: { from: 'target' } } } as any, flow)[0].status).toBe('unavailable');
  });

  it('warns when a flow uses the target and a slash command starts it', () => {
    const r = plugin(
      [menu('a', 'Thank', 'user', { flow: 'thanks', actions: [] }), { id: 's', type: 'slashCommand', name: 'thanks', description: 'Thanks', flow: 'thanks', actions: [] }],
      { flows: [{ id: 'thanks', name: 'Thanks', inputs: [], actions: [{ type: 'reply', content: 'Thanks, {target}!' }] }] },
    );
    expect(r.warnings.map(w => w.message)).toContain('Flow "Thanks" uses {target}, which this trigger does not give; make it an input so every trigger can fill it');
  });
});

describe('right-click commands on Discord', () => {
  it('sends a menu command with its type and no description or options', () => {
    const p = plugin([menu('a', 'Save as quote', 'message', { access: { permission: 'manageMessages' } }), menu('b', 'Thank', 'user', { testOnly: false })]).plugin;
    const onMessage = buildContextMenu(p, p.triggers[0] as any);
    const onMember = buildContextMenu(p, p.triggers[1] as any);
    expect(onMessage).toMatchObject({ name: 'Save as quote', type: ApplicationCommandType.Message, testOnly: true, permissionsRequired: ['ManageMessages'] });
    expect(onMember).toMatchObject({ type: ApplicationCommandType.User, testOnly: false });
    expect(Object.keys(onMessage)).not.toContain('description');
    expect(Object.keys(onMessage)).not.toContain('options');
    expect(Object.keys(onMessage)).not.toContain('__pluginCommand');
    expect(signatureOf(onMessage)).not.toBe(signatureOf(onMember));
  });

  it('keeps the slash command signature as it was', () => {
    const p = plugin([{ id: 's', type: 'slashCommand', name: 'hi', description: 'Hi', actions: [{ type: 'reply', content: 'hi' }] }]).plugin;
    expect(signatureOf(buildCommand(p, p.triggers[0] as any))).toBe(JSON.stringify(['Hi', true, [], null]));
  });

  it('names commands for the owner', () => {
    expect(commandLabel('hi')).toBe('/hi');
    expect(commandLabel('Thank', 'user')).toBe('"Thank" (right-click on members)');
  });

  it('skips a name another plugin already took, whatever its kind', () => {
    const a = { ...plugin([{ id: 's', type: 'slashCommand', name: 'thank', description: 'Thanks', actions: [{ type: 'reply', content: 'hi' }] }]).plugin, id: 'a' };
    const b = { ...plugin([menu('m', 'thank', 'user')]).plugin, id: 'b' };
    const { commands, skipped } = collectCommands([a, b]);
    expect(commands).toHaveLength(1);
    expect(skipped).toEqual(['"thank" (right-click on members) in b is already used by another plugin']);
  });

  it('leaves off a menu command when other modules use up the 15 slots', () => {
    state.plugins = [plugin([menu('a', 'Save as quote'), menu('b', 'Thank', 'user')]).plugin];
    state.elsewhere = Array.from({ length: 15 }, (_, i) => ({ name: `Ping ${i + 1}`, type: ApplicationCommandType.Message, testOnly: true }));
    state.own.commands = [];
    const { installed, skipped } = installCommands();
    expect(installed.map(c => c.name)).toEqual(['Thank']);
    expect(skipped[0]).toBe('"Save as quote" (right-click on messages) was left off: Discord takes at most 15 right-click commands on messages in the test server');
    state.elsewhere = [];
  });

  it('counts the staff tools of other modules as one Mod Tools entry', () => {
    state.plugins = [plugin([menu('a', 'Save as quote')]).plugin];
    state.elsewhere = [
      ...Array.from({ length: 13 }, (_, i) => ({ name: `Ping ${i + 1}`, type: ApplicationCommandType.Message, testOnly: true })),
      ...Array.from({ length: 4 }, (_, i) => ({ name: `Tool ${i + 1}`, type: ApplicationCommandType.Message, testOnly: true, staffTool: true })),
    ];
    state.own.commands = [];
    const { installed, skipped } = installCommands();
    expect(skipped).toEqual([]);
    expect(installed.map(c => c.name)).toEqual(['Save as quote']);
    state.elsewhere = [];
  });

  it('refuses a right-click command named Mod Tools, and a stored one is not installed', () => {
    const refused = plugin([menu('a', 'Mod Tools')]);
    expect(refused.errors.map(e => e.message)).toContain('"Mod Tools" is reserved for the bot\'s staff tools; pick another name');
    state.plugins = [{ ...plugin([menu('a', 'Save as quote')]).plugin, triggers: [{ ...refused.plugin.triggers[0] }] }];
    state.elsewhere = [];
    state.own.commands = [];
    const { installed, skipped } = installCommands();
    expect(installed).toEqual([]);
    expect(skipped).toEqual(['"Mod Tools" (right-click on messages) was left off: "Mod Tools" is reserved for the bot\'s staff tools']);
  });

  it('lists new and removed menu commands apart from slash commands of the same name', () => {
    state.plugins = [quoteBook()];
    state.published = [{ name: 'quote', testOnly: true, pluginId: 'quotes', signature: 'x' }, { name: 'Old one', testOnly: true, pluginId: 'quotes', kind: 'user' }];
    const changes = unpublishedChanges();
    expect(changes).toContain('"Save as quote" (right-click on messages) is new');
    expect(changes).toContain('/quote has a new description or options');
    expect(changes).toContain('"Old one" (right-click on members) was removed');
    state.published = [];
  });
});

describe('a right-click run', () => {
  it('reads who was right-clicked and the message', () => {
    const author = { id: AUTHOR, username: 'sam_01', globalName: 'Sam', displayAvatarURL: () => 'https://cdn.example/sam.png' };
    const onMessage: any = {
      isUserContextMenuCommand: () => false,
      isMessageContextMenuCommand: () => true,
      targetMessage: { id: '666666666666666666', content: 'a fine line', author, member: { displayName: 'Sammy', displayAvatarURL: () => 'https://cdn.example/sammy.png' } },
    };
    expect(targetData(onMessage)).toEqual({
      'target': `<@${AUTHOR}>`, 'target.id': AUTHOR, 'target.name': 'Sammy', 'target.avatar': 'https://cdn.example/sammy.png',
      'message.id': '666666666666666666', 'message.content': 'a fine line',
    });
    const onMember: any = { isUserContextMenuCommand: () => true, isMessageContextMenuCommand: () => false, targetUser: author, targetMember: null };
    expect(targetData(onMember)).toEqual({ 'target': `<@${AUTHOR}>`, 'target.id': AUTHOR, 'target.name': 'Sam', 'target.avatar': 'https://cdn.example/sam.png' });
  });

  it('saves a quote once and turns away an empty message', async () => {
    const p = quoteBook();
    const save = p.triggers.find(t => t.type === 'contextMenu')!;
    const { h, seen, rows } = host();
    const data = { 'user.id': USER, 'target': `<@${AUTHOR}>`, 'target.id': AUTHOR, 'target.name': 'Sam', 'message.content': 'a fine line' };
    await runTrigger({ plugin: p, trigger: save, data, userId: USER }, h);
    await runTrigger({ plugin: p, trigger: save, data, userId: USER }, h);
    await runTrigger({ plugin: p, trigger: save, data: { ...data, 'message.content': '' }, userId: USER }, h);
    expect(rows.map(r => r.values)).toEqual([{ text: 'a fine line', author: AUTHOR }]);
    expect(seen.replies.map(r => r.content)).toEqual(['Saved quote number 1 by Sam.', 'That quote is already saved as number 1.', 'That message has no text to save.']);
  });
});
