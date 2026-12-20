import { describe, expect, it } from 'vitest';
import fs from 'fs';
import path from 'path';

import { getCatalog, TEMPLATES } from '../../src/bot/modules/plugin-runtime/engine/catalog';
import { buttonCustomId, messageMatches, parseButtonCustomId, RunHost, runTrigger } from '../../src/bot/modules/plugin-runtime/engine/executor';
import { LIMITS } from '../../src/bot/modules/plugin-runtime/engine/limits';
import { renderTemplate } from '../../src/bot/modules/plugin-runtime/engine/template';
import { OutMessage, PluginDef, Trigger, VariableDef } from '../../src/bot/modules/plugin-runtime/engine/types';
import { validatePlugin } from '../../src/bot/modules/plugin-runtime/engine/validate';

// The Plugin Studio engine: plugins are data, checked by validatePlugin and run by runTrigger against a host.

function fakeHost(roles: Record<string, string[]> = {}) {
  const replies: OutMessage[] = [];
  const sent: Array<{ channelId: string; message: OutMessage }> = [];
  const dms: Array<{ userId: string; message: OutMessage }> = [];
  const vars = new Map<string, string | number>();
  const slept: number[] = [];
  const key = (def: VariableDef, userId: string) => `${def.scope}:${def.scope === 'user' ? userId : ''}:${def.name}`;
  const host: RunHost = {
    reply: async m => { replies.push(m); return true; },
    send: async (channelId, message) => { sent.push({ channelId, message }); },
    dm: async (userId, message) => { dms.push({ userId, message }); },
    addRole: async (userId, roleId) => { (roles[userId] = roles[userId] || []).push(roleId); },
    removeRole: async (userId, roleId) => { roles[userId] = (roles[userId] || []).filter(r => r !== roleId); },
    hasRole: async (userId, roleId) => (roles[userId] || []).includes(roleId),
    getVar: async (def, userId) => vars.get(key(def, userId)) ?? def.default,
    updateVar: async (def, userId, change) => {
      const next = change(vars.get(key(def, userId)) ?? def.default);
      vars.set(key(def, userId), next);
      return next;
    },
    sleep: async ms => { slept.push(ms); },
  };
  return { host, replies, sent, dms, vars, slept, roles };
}

function plugin(triggers: unknown[], variables: unknown[] = []): PluginDef {
  const result = validatePlugin({ formatVersion: 1, id: 'test-plugin', name: 'Test', description: '', enabled: true, variables, triggers });
  if (!result.ok || !result.plugin) throw new Error(JSON.stringify(result.errors));
  return result.plugin;
}

const run = (p: PluginDef, triggerId: string, host: RunHost, data: Record<string, string> = {}) =>
  runTrigger({ plugin: p, trigger: p.triggers.find(t => t.id === triggerId) as Trigger, data, userId: '111' }, host);

describe('validatePlugin', () => {
  it('accepts every starter template that has an id', () => {
    for (const t of TEMPLATES) {
      if (!t.plugin.id) continue;
      const result = validatePlugin(t.plugin);
      expect(result.errors).toEqual([]);
      expect(result.ok).toBe(true);
    }
  });

  it('refuses a bad id, a bad command name and duplicate trigger ids', () => {
    const result = validatePlugin({
      formatVersion: 1, id: 'Bad Id', name: 'x', description: '', enabled: true, variables: [],
      triggers: [
        { id: 'a', type: 'slashCommand', name: 'Has Space', description: 'd', actions: [] },
        { id: 'a', type: 'memberJoin', actions: [] },
      ],
    });
    expect(result.ok).toBe(false);
    const paths = result.errors.map(e => e.path);
    expect(paths).toContain('id');
    expect(result.errors.some(e => e.path === 'triggers[0].name')).toBe(true);
    expect(result.errors).toContainEqual({ path: 'triggers', message: 'Two triggers share an id' });
  });

  it('refuses a variable that is used but not declared', () => {
    const result = validatePlugin({
      formatVersion: 1, id: 'p', name: 'p', description: '', enabled: true, variables: [],
      triggers: [{ id: 'c', type: 'slashCommand', name: 'c', description: 'd', actions: [{ type: 'setVariable', name: 'coins', op: 'add', value: '1' }] }],
    });
    expect(result.ok).toBe(false);
  });

  it('refuses a regex that does not compile', () => {
    const result = validatePlugin({
      formatVersion: 1, id: 'p', name: 'p', description: '', enabled: true, variables: [],
      triggers: [{ id: 'm', type: 'message', mode: 'regex', text: '([a-z', actions: [{ type: 'reply', content: 'x' }] }],
    });
    expect(result.ok).toBe(false);
  });

  it('makes slash commands test-server only unless told otherwise', () => {
    const p = plugin([{ id: 'c', type: 'slashCommand', name: 'c', description: 'd', actions: [] }]);
    expect((p.triggers[0] as { testOnly?: boolean }).testOnly).toBe(true);
  });

  it('warns about a button that no trigger answers', () => {
    const result = validatePlugin({
      formatVersion: 1, id: 'p', name: 'p', description: '', enabled: true, variables: [],
      triggers: [{ id: 'c', type: 'slashCommand', name: 'c', description: 'd', actions: [{ type: 'reply', content: 'x', buttons: [{ label: 'Go', style: 'primary', buttonId: 'go' }] }] }],
    });
    expect(result.ok).toBe(true);
    expect(result.warnings.length).toBeGreaterThan(0);
  });

  it('refuses blocks nested deeper than the limit', () => {
    let actions: unknown[] = [{ type: 'reply', content: 'deep' }];
    for (let i = 0; i < LIMITS.nestingMax + 1; i++) actions = [{ type: 'if', left: '1', op: 'equals', right: '1', then: actions }];
    const result = validatePlugin({
      formatVersion: 1, id: 'p', name: 'p', description: '', enabled: true, variables: [],
      triggers: [{ id: 'c', type: 'slashCommand', name: 'c', description: 'd', actions }],
    });
    expect(result.ok).toBe(false);
  });
});

describe('renderTemplate', () => {
  it('fills known placeholders and leaves unknown ones as written', async () => {
    expect(await renderTemplate('Hi {user.name}, {nope}', { 'user.name': 'Ana' })).toBe('Hi Ana, {nope}');
  });

  it('rolls {random:a-b} inside the range', async () => {
    expect(await renderTemplate('{random:1-6}', {}, undefined, () => 0)).toBe('1');
    expect(await renderTemplate('{random:1-6}', {}, undefined, () => 0.9999)).toBe('6');
  });

  it('reads {var.x} through the resolver', async () => {
    expect(await renderTemplate('{var.coins} coins', {}, async n => (n === 'coins' ? '5' : undefined))).toBe('5 coins');
  });
});

describe('runTrigger', () => {
  it('replies with placeholders filled and branches on an option', async () => {
    const p = plugin(TEMPLATES.find(t => t.key === 'hello')!.plugin.triggers as unknown[]);
    const a = fakeHost();
    await run(p, 'hello-cmd', a.host, { user: '<@111>', 'option.who': '' });
    expect(a.replies[0].content).toBe('Hello <@111>!');
    const b = fakeHost();
    await run(p, 'hello-cmd', b.host, { user: '<@111>', 'option.who': '<@222>' });
    expect(b.replies[0].content).toBe('<@111> says hello to <@222>!');
  });

  it('counts a user variable across runs and gives buttons plugin-scoped ids', async () => {
    const tpl = TEMPLATES.find(t => t.key === 'counter')!.plugin;
    const p = plugin(tpl.triggers as unknown[], tpl.variables as unknown[]);
    const h = fakeHost();
    await run(p, 'cookie-cmd', h.host);
    expect(h.replies[0].rows?.[0].buttons?.[0].customId).toBe(buttonCustomId('test-plugin', 'take'));
    await run(p, 'take-btn', h.host);
    await run(p, 'take-btn', h.host);
    expect(h.replies[2].content).toBe('Yum! You now have 2 cookies.');
  });

  it('stops at the step limit instead of running forever', async () => {
    const actions = Array.from({ length: LIMITS.blocksPerListMax }, () => ({ type: 'log', text: 'x' }));
    const nested = Array.from({ length: 5 }, () => ({ type: 'if', left: '1', op: 'equals', right: '1', then: actions }));
    const p = plugin([{ id: 'c', type: 'slashCommand', name: 'c', description: 'd', actions: nested }]);
    const result = await run(p, 'c', fakeHost().host);
    expect(result.ok).toBe(false);
    expect(result.steps).toBeLessThanOrEqual(LIMITS.stepsPerRunMax + 1);
  });

  it('caps waits and stops quietly on a stop block', async () => {
    const p = plugin([{ id: 'c', type: 'slashCommand', name: 'c', description: 'd', actions: [
      { type: 'wait', seconds: 3 },
      { type: 'stop' },
      { type: 'reply', content: 'never' },
    ] }]);
    const h = fakeHost();
    const result = await run(p, 'c', h.host);
    expect(result.ok).toBe(true);
    expect(h.slept).toEqual([3000]);
    expect(h.replies).toHaveLength(0);
  });

  it('stops a run whose waits pass 30 seconds in all', async () => {
    const p = plugin([{ id: 'c', type: 'slashCommand', name: 'c', description: 'd', actions: [
      ...Array.from({ length: 4 }, () => ({ type: 'wait', seconds: 10 })),
      { type: 'reply', content: 'never' },
    ] }]);
    const h = fakeHost();
    const result = await run(p, 'c', h.host);
    expect(h.slept).toEqual([10000, 10000, 10000]);
    expect(result.ok).toBe(false);
    expect(result.error).toBe(`waits add up to more than ${LIMITS.waitTotalSecondsMax} seconds`);
    expect(h.replies).toHaveLength(0);
  });

  it('cuts one wait to the most a wait may be', async () => {
    const p = plugin([{ id: 'c', type: 'slashCommand', name: 'c', description: 'd', actions: [{ type: 'wait', seconds: 5 }] }]);
    (p.triggers[0] as any).actions[0].seconds = 25;
    const h = fakeHost();
    await run(p, 'c', h.host);
    expect(h.slept).toEqual([LIMITS.waitSecondsMax * 1000]);
  });

  it('checks roles from a mention and adds a role', async () => {
    const p = plugin([{ id: 'c', type: 'slashCommand', name: 'c', description: 'd', actions: [
      { type: 'if', left: '{user}', op: 'hasRole', right: '999', then: [{ type: 'reply', content: 'member' }], else: [{ type: 'addRole', roleId: '999' }, { type: 'reply', content: 'added' }] },
    ] }]);
    const h = fakeHost();
    await run(p, 'c', h.host, { user: '<@111>' });
    expect(h.replies[0].content).toBe('added');
    await run(p, 'c', h.host, { user: '<@111>' });
    expect(h.replies[1].content).toBe('member');
  });

  it('keeps a random pick in a temp value', async () => {
    const p = plugin([{ id: 'c', type: 'slashCommand', name: 'c', description: 'd', actions: [
      { type: 'randomChoice', name: 'pick', choices: ['only'] },
      { type: 'reply', content: 'got {temp.pick}' },
    ] }]);
    const h = fakeHost();
    await run(p, 'c', h.host);
    expect(h.replies[0].content).toBe('got only');
  });
});

describe('helpers', () => {
  it('parses only button ids this module made', () => {
    expect(parseButtonCustomId('plg_my-plugin_claim')).toEqual({ pluginId: 'my-plugin', buttonId: 'claim' });
    expect(parseButtonCustomId('other_my-plugin_claim')).toBe(null);
  });

  it('matches message triggers by mode and letter case', () => {
    expect(messageMatches({ mode: 'contains', text: 'Morning' }, 'good morning all')).toBe(true);
    expect(messageMatches({ mode: 'contains', text: 'Morning', caseSensitive: true }, 'good morning all')).toBe(false);
    expect(messageMatches({ mode: 'equals', text: 'hi' }, 'hi there')).toBe(false);
    expect(messageMatches({ mode: 'startsWith', text: '!roll' }, '!roll 2')).toBe(true);
    expect(messageMatches({ mode: 'regex', text: '^\\d+$' }, '42')).toBe(true);
  });

  it('describes every block and trigger it accepts', () => {
    const catalog = getCatalog();
    expect(catalog.blocks.length).toBeGreaterThan(5);
    expect(catalog.triggers.map(t => t.type).sort()).toEqual(['botStarted', 'button', 'channelDeleted', 'contextMenu', 'form', 'memberJoin', 'memberLeave', 'memberUpdate', 'menu', 'message', 'messageDeleted', 'panelButton', 'panelOpened', 'reaction', 'schedule', 'slashCommand', 'timer']);
  });
});

describe('editor data', () => {
  it('refuses plugin ids that the Web-UI routes use', () => {
    for (const id of ['catalog', 'guild-info']) {
      const result = validatePlugin({ ...(TEMPLATES[0].plugin as object), id, name: 'Clash' });
      expect(result.ok).toBe(false);
      expect(result.errors.map(e => e.message).join(' ')).toContain('reserved');
    }
  });

  it('gives templates command names that no other template or built-in command uses', () => {
    const names = TEMPLATES.flatMap(t => ((t.plugin as unknown as PluginDef).triggers || []))
      .filter((t): t is Extract<Trigger, { type: 'slashCommand' }> => t.type === 'slashCommand')
      .map(t => t.name);
    expect(new Set(names).size).toBe(names.length);
    for (const builtIn of ['ping', 'ping-button', 'dropdown-example', 'modal-example']) expect(names).not.toContain(builtIn);
  });

  it('only uses field kinds the editor knows how to draw', () => {
    const panel = fs.readFileSync(path.join(__dirname, '../../src/webui/public/components/PluginStudioPanel.jsx'), 'utf8');
    const drawn = new Set([...panel.matchAll(/case '([a-z]+)':/g)].map(m => m[1]).concat('blocks'));
    const catalog = getCatalog();
    for (const entry of [...catalog.triggers, ...catalog.blocks]) {
      for (const field of entry.fields) expect(drawn.has(field.kind), `${entry.type}.${field.key} uses ${field.kind}`).toBe(true);
    }
  });

  it('describes every placeholder for the Insert menu and the preview', () => {
    for (const p of getCatalog().placeholders) {
      expect(p.label && p.group && p.meaning).toBeTruthy();
      expect(typeof p.sample).toBe('string');
      expect(p.token.startsWith('{')).toBe(false);
    }
  });
});
