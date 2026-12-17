import { describe, expect, it } from 'vitest';

import { buttonCustomId, parseButtonCustomId, RunHost, runTrigger } from '../../src/bot/modules/plugin-runtime/engine/executor';
import { checkInputs, resolveInputs, triggerTokensUsed } from '../../src/bot/modules/plugin-runtime/engine/flows';
import { OutMessage, PluginDef, Trigger } from '../../src/bot/modules/plugin-runtime/engine/types';
import { validatePlugin } from '../../src/bot/modules/plugin-runtime/engine/validate';

// Flows: one chain of blocks that several triggers start, with typed inputs each trigger fills.

const MEMBER = '123456789012345678';
const ACTOR = '223456789012345678';
const CHANNEL = '323456789012345678';

function host() {
  const replies: OutMessage[] = [];
  const h: RunHost = {
    reply: async m => { replies.push(m); return true; },
    send: async () => {},
    dm: async () => {},
    addRole: async () => {},
    removeRole: async () => {},
    hasRole: async () => false,
    getVar: async def => def.default,
    updateVar: async (def, _u, change) => change(def.default),
    sleep: async () => {},
    nameOf: async (kind, id) => (kind === 'user' && id === MEMBER ? 'Ana' : undefined),
  };
  return { h, replies };
}

function raw(extra: Record<string, unknown> = {}): any {
  return {
    formatVersion: 1, id: 'warns', name: 'Warns', description: '', enabled: true, variables: [],
    flows: [{
      id: 'warn', name: 'Warn a member', inputs: [{ name: 'member', type: 'user', label: 'Member' }],
      actions: [{ type: 'reply', content: 'Warned {input.member} ({input.member.name})', buttons: [{ label: 'Again', style: 'danger', buttonId: 'again', value: '{input.member.id}' }] }],
    }],
    triggers: [
      { id: 'cmd', type: 'slashCommand', name: 'warn', description: 'Warn', flow: 'warn', options: [{ name: 'member', description: 'Who', type: 'user', required: true }] },
      { id: 'btn', type: 'button', buttonId: 'again', flow: 'warn' },
    ],
    ...extra,
  };
}

describe('flows', () => {
  it('a command fills a same-named input by itself, and a button is warned until it is told what to pass', () => {
    const result = validatePlugin(raw());
    expect(result.errors).toEqual([]);
    expect(result.warnings.map(w => w.path)).toContain('triggers[1].fill.member');
    expect(result.warnings.find(w => w.path === 'triggers[1].fill.member')!.message).toBe('Nothing fills "Member" when this trigger starts it');
    expect(result.warnings.some(w => w.path.startsWith('triggers[0].fill'))).toBe(false);
  });

  it('the button can pass its carried value, the person who pressed it, or a written member', () => {
    for (const fill of [{ from: 'carried' }, { from: 'actor' }, { from: 'value', value: `<@${MEMBER}>` }]) {
      const r = raw();
      r.triggers[1].fill = { member: fill };
      const result = validatePlugin(r);
      expect(result.errors).toEqual([]);
      expect(result.warnings.filter(w => w.path.includes('fill'))).toEqual([]);
    }
  });

  it('refuses a source the trigger cannot give and a source of the wrong kind', () => {
    const r = raw();
    r.triggers[1].fill = { member: { from: 'option', option: 'member' } };
    r.triggers[0].fill = { member: { from: 'here' } };
    const messages = validatePlugin(r).errors.map(e => `${e.path}: ${e.message}`);
    expect(messages).toContain('triggers[1].fill.member: This trigger has no option "member" for "Member"');
    expect(messages).toContain('triggers[0].fill.member: "Member" needs a member, but the channel it happened in is a channel');
  });

  it('a text input takes anything, and a fallback is checked too', () => {
    const p = validatePlugin(raw()).plugin!;
    const t = p.triggers[1] as Trigger;
    t.fill = { member: { from: 'carried', fallback: { from: 'menu' } } };
    expect(checkInputs(t, p.flows![0])[0].status).toBe('unavailable');
    p.flows![0].inputs[0].type = 'text';
    t.fill = { member: { from: 'here' } };
    expect(checkInputs(t, p.flows![0])[0].status).toBe('ok');
  });

  it('warns about trigger-only placeholders in a shared flow and a flow nothing starts', () => {
    const r = raw();
    r.flows[0].actions[0].content = 'Warned {option.member}';
    r.flows.push({ id: 'lonely', name: 'Lonely', inputs: [], actions: [{ type: 'reply', content: 'hi' }] });
    r.triggers[1].fill = { member: { from: 'carried' } };
    const result = validatePlugin(r);
    expect(result.warnings.map(w => w.message)).toContain(
      'Flow "Warn a member" uses {option.member}, which this trigger does not give; make it an input so every trigger can fill it',
    );
    expect(result.warnings.find(w => w.message.startsWith('Flow "Warn a member" uses'))!.path).toBe('triggers[1]');
    expect(result.warnings.map(w => w.message)).toContain('No trigger starts flow "Lonely"');
    expect(triggerTokensUsed(r.flows[0].actions)).toEqual([{ kind: 'option', name: 'member' }]);
  });

  it('a missing flow is an error, block issues point at the flow and are not repeated per trigger', () => {
    const r = raw();
    r.triggers[1].fill = { member: { from: 'carried' } };
    r.flows[0].actions.push({ type: 'setVariable', name: 'nope', value: '1' });
    r.triggers.push({ id: 'ghost', type: 'button', buttonId: 'ghost', flow: 'gone' });
    const result = validatePlugin(r);
    expect(result.errors.map(e => `${e.path}: ${e.message}`)).toContain('triggers[2].flow: Flow "gone" does not exist');
    const notDeclared = result.errors.filter(e => e.message === 'Variable "nope" is not declared');
    expect(notDeclared).toHaveLength(1);
    expect(notDeclared[0].path).toBe('flows[0]');
  });

  it('checks input names, duplicate flow ids, pages and carried values', () => {
    const r = raw({ pages: [{ id: 'mod', name: 'Moderation' }] });
    r.flows[0].inputs.push({ name: 'Bad Name', type: 'text' }, { name: 'member', type: 'text' });
    r.flows.push({ ...r.flows[0], inputs: [] });
    r.flows[0].actions[0].buttons.push({ label: 'Two', style: 'primary', buttonId: 'two', value: 'has spaces' });
    r.triggers[0].page = 'mod';
    r.triggers[1].page = 'nowhere';
    const result = validatePlugin(r);
    const errors = result.errors.map(e => e.message);
    expect(errors).toContain('Input name must be 1 to 32 lowercase letters, digits or _, starting with a letter');
    expect(errors).toContain('Two inputs share a name');
    expect(errors).toContain('Two flows share an id');
    expect(errors).toContain('A carried value must be 1 to 25 letters, digits or dashes');
    expect(result.warnings.map(w => w.message)).toContain('Page "nowhere" does not exist; it shows on the first page');
    expect(result.plugin!.pages).toEqual([{ id: 'mod', name: 'Moderation' }]);
  });

  it('old plugins without flows load unchanged', () => {
    const result = validatePlugin({
      formatVersion: 1, id: 'old', name: 'Old', description: '', enabled: true, variables: [],
      triggers: [{ id: 'c', type: 'slashCommand', name: 'c', description: 'd', actions: [{ type: 'reply', content: 'x' }] }],
    });
    expect(result.ok).toBe(true);
    expect(result.plugin!.flows).toBeUndefined();
    expect(result.plugin!.pages).toBeUndefined();
    expect(result.plugin!.triggers[0].actions).toHaveLength(1);
  });

  it('runs the same flow from the command and from the button', async () => {
    const r = raw();
    r.triggers[1].fill = { member: { from: 'carried', fallback: { from: 'actor' } } };
    const p: PluginDef = validatePlugin(r).plugin!;
    const { h, replies } = host();
    const cmd = await runTrigger({ plugin: p, trigger: p.triggers[0], data: { 'option.member': MEMBER, 'user.id': ACTOR }, userId: ACTOR }, h);
    expect(cmd.ok).toBe(true);
    expect(replies[0].content).toBe(`Warned <@${MEMBER}> (Ana)`);
    expect(replies[0].rows![0].buttons![0].customId).toBe(buttonCustomId('warns', 'again', MEMBER));

    const parsed = parseButtonCustomId(replies[0].rows![0].buttons![0].customId!)!;
    expect(parsed).toEqual({ pluginId: 'warns', buttonId: 'again', value: MEMBER });
    await runTrigger({ plugin: p, trigger: p.triggers[1], data: { 'button.value': parsed.value!, 'user.id': ACTOR }, userId: ACTOR }, h);
    expect(replies[1].content).toBe(`Warned <@${MEMBER}> (Ana)`);

    await runTrigger({ plugin: p, trigger: p.triggers[1], data: { 'button.value': '', 'user.id': ACTOR, 'user.name': 'Bo' }, userId: ACTOR }, h);
    expect(replies[2].content).toBe(`Warned <@${ACTOR}> (Bo)`);
  });

  it('normalizes values by input type', async () => {
    const p = validatePlugin(raw()).plugin!;
    const flow = { ...p.flows![0], inputs: [
      { name: 'n', type: 'number' as const }, { name: 'b', type: 'boolean' as const }, { name: 'c', type: 'channel' as const }, { name: 'u', type: 'user' as const },
    ] };
    const t = { ...p.triggers[1], fill: {
      n: { from: 'value' as const, value: ' 42 ' }, b: { from: 'value' as const, value: 'Yes' },
      c: { from: 'here' as const }, u: { from: 'value' as const, value: 'not a member' },
    } } as Trigger;
    const out = await resolveInputs(t, flow, { 'channel.id': CHANNEL, 'channel.name': 'general' });
    expect(out['input.n']).toBe('42');
    expect(out['input.b']).toBe('true');
    expect(out['input.c']).toBe(`<#${CHANNEL}>`);
    expect(out['input.c.name']).toBe('general');
    expect(out['input.u']).toBe('');
    expect(out['input.u.id']).toBe('');
  });

  it('fails a run whose flow is missing', async () => {
    const p = validatePlugin(raw()).plugin!;
    const t = { ...p.triggers[0], flow: 'gone' } as Trigger;
    const result = await runTrigger({ plugin: p, trigger: t, data: {}, userId: ACTOR }, host().h);
    expect(result.ok).toBe(false);
    expect(result.error).toBe('Flow "gone" is missing');
  });

  it('a carried value that does not fit a custom id is left off', () => {
    expect(buttonCustomId('warns', 'again', 'has spaces')).toBe('plg_warns_again');
    expect(parseButtonCustomId('plg_warns_again')).toEqual({ pluginId: 'warns', buttonId: 'again', value: undefined });
  });
});
