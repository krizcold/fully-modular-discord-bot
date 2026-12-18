import { describe, expect, it } from 'vitest';

import { notifyList, RunHost, runTrigger } from '../../src/bot/modules/plugin-runtime/engine/executor';
import { LIMITS } from '../../src/bot/modules/plugin-runtime/engine/limits';
import { OutMessage, PluginDef, Trigger } from '../../src/bot/modules/plugin-runtime/engine/types';
import { validatePlugin } from '../../src/bot/modules/plugin-runtime/engine/validate';
import { allowedMentionsOf, toPayload } from '../../src/bot/modules/plugin-runtime/runtime/discordHost';

// Who a message notifies: every member it mentions, no one, or only the members and roles listed.

const A = '111111111111111111';
const B = '222222222222222222';
const R = '333333333333333333';

function host() {
  const sent: OutMessage[] = [];
  const h: RunHost = {
    reply: async m => { sent.push(m); return true; },
    send: async (_c, m) => { sent.push(m); return undefined; },
    dm: async () => undefined,
    addRole: async () => undefined,
    removeRole: async () => undefined,
    hasRole: async () => false,
    getVar: async def => def.default,
    updateVar: async (def, _u, change) => change(def.default),
    sleep: async () => undefined,
  };
  return { h, sent };
}

const plugin = (actions: unknown[]) => validatePlugin({
  formatVersion: 1, id: 'demo', name: 'Demo', description: '', enabled: true, variables: [], collections: [],
  triggers: [{ id: 'go', type: 'slashCommand', name: 'go', description: 'Go', options: [], actions }],
});
const ok = (actions: unknown[]): PluginDef => {
  const r = plugin(actions);
  if (!r.ok) throw new Error(JSON.stringify(r.errors));
  return r.plugin;
};
const run = (p: PluginDef, h: RunHost) =>
  runTrigger({ plugin: p, trigger: p.triggers[0] as Trigger, data: { user: `<@${A}>`, 'user.id': A, 'option.friend': `<@${B}>` }, userId: A }, h);

describe('chosen mentions', () => {
  it('reads members and roles from mentions and ids, once each', () => {
    expect(notifyList(`<@${A}>, <@!${B}> ${A} and <@&${R}>`)).toEqual({ users: [A, B], roles: [R] });
    expect(notifyList(`${B}`)).toEqual({ users: [B], roles: [] });
    expect(notifyList('@everyone 12345 <#444444444444444444>')).toEqual({ users: [], roles: [] });
    const many = Array.from({ length: LIMITS.notifyMax + 10 }, (_, i) => `<@${String(100000000000000000n + BigInt(i))}>`).join(' ');
    expect(notifyList(many).users).toHaveLength(LIMITS.notifyMax);
  });

  it('gives each message who it may notify, with inserted values filled in', async () => {
    const p = ok([
      { type: 'reply', content: 'Hi {user} and {option.friend}' },
      { type: 'reply', content: 'Hi {user} and {option.friend}', notify: 'none' },
      { type: 'sendMessage', channelId: '1', content: 'Hi {user} and {option.friend}', notify: 'chosen', notifyWho: `{option.friend} <@&${R}>` },
    ]);
    const t = host();
    await run(p, t.h);
    expect(t.sent.map(m => m.mentions)).toEqual([undefined, 'none', { users: [B], roles: [R] }]);
    expect(t.sent[2].content).toBe(`Hi <@${A}> and <@${B}>`);
  });

  it('turns that into what Discord takes, never with @everyone', () => {
    expect(allowedMentionsOf({ content: 'x' })).toEqual({ parse: ['users'] });
    expect(allowedMentionsOf({ content: 'x', mentions: 'none' })).toEqual({ parse: [] });
    expect(allowedMentionsOf({ content: 'x', mentions: { users: [A], roles: [R] } })).toEqual({ parse: [], users: [A], roles: [R] });
    expect((toPayload({} as any, null, { content: 'x', mentions: { users: [B], roles: [] } }) as any).allowedMentions).toEqual({ parse: [], users: [B], roles: [] });
    expect((toPayload({} as any, null, { parts: [{ type: 'text', content: 'x' }], mentions: 'none' }) as any).allowedMentions).toEqual({ parse: [] });
  });

  it('keeps the setting only when it changes something, and warns about an empty list', () => {
    const r = plugin([
      { type: 'reply', content: 'a', notify: 'mentioned' },
      { type: 'reply', content: 'b', notify: 'chosen', notifyWho: '' },
      { type: 'reply', content: 'c', notify: 'sometimes' },
      { type: 'reply', layout: 'modern', parts: [{ type: 'text', content: 'd' }], notify: 'none' },
    ]);
    expect(r.ok).toBe(true);
    const acts = (r as any).plugin.triggers[0].actions;
    expect(acts.map((a: any) => a.notify)).toEqual([undefined, 'chosen', undefined, 'none']);
    expect(r.warnings.map(w => w.message)).toContain('No one is listed to notify, so no one is; list members or roles, or pick No one');
  });
});
