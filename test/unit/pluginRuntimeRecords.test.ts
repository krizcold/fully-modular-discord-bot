import { describe, expect, it } from 'vitest';

import { RecordHost, RunHost, runTrigger } from '../../src/bot/modules/plugin-runtime/engine/executor';
import { getCatalog } from '../../src/bot/modules/plugin-runtime/engine/catalog';
import { LIMITS } from '../../src/bot/modules/plugin-runtime/engine/limits';
import { OutMessage, PluginDef, StoredRecord, Trigger } from '../../src/bot/modules/plugin-runtime/engine/types';
import { validatePlugin } from '../../src/bot/modules/plugin-runtime/engine/validate';

// Saved lists (collections of records): checked by validatePlugin, run by runTrigger against an in-memory store.

function memoryRecords(max: number = LIMITS.recordsMax): RecordHost & { lists: Map<string, StoredRecord[]> } {
  const lists = new Map<string, StoredRecord[]>();
  const next = new Map<string, number>();
  return {
    lists,
    async list(c) { return [...(lists.get(c) ?? [])]; },
    async add(c, by, values) {
      const items = lists.get(c) ?? [];
      if (items.length >= max) throw new Error(`list "${c}" is full`);
      const id = next.get(c) ?? 1;
      next.set(c, id + 1);
      const r = { id, createdAt: '2026-12-17T00:00:00.000Z', by, values };
      lists.set(c, [...items, r]);
      return r;
    },
    async change(c, id, change) {
      const items = lists.get(c) ?? [];
      const r = items.find(x => x.id === id);
      if (!r) return null;
      r.values = change({ ...r.values });
      return r;
    },
    async remove(c, id) {
      const items = lists.get(c) ?? [];
      lists.set(c, items.filter(x => x.id !== id));
      return items.length !== (lists.get(c) ?? []).length;
    },
  };
}

function host(records = memoryRecords()) {
  const replies: OutMessage[] = [];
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
    records,
  };
  return { h, replies, records };
}

const tickets = { name: 'tickets', fields: [{ name: 'topic', type: 'text' }, { name: 'owner', type: 'user' }, { name: 'points', type: 'number' }] };
const base = (triggers: unknown[], collections: unknown[] = [tickets]) => ({ formatVersion: 1, id: 'demo', name: 'Demo', description: '', enabled: true, variables: [], collections, triggers });
const cmd = (id: string, actions: unknown[]) => ({ id, type: 'slashCommand', name: id, description: 'd', actions });

const ok = (input: unknown): PluginDef => {
  const r = validatePlugin(input);
  if (!r.ok) throw new Error(JSON.stringify(r.errors));
  return r.plugin;
};

const run = (p: PluginDef, id: string, h: RunHost, data: Record<string, string> = {}, userId = '111') =>
  runTrigger({ plugin: p, trigger: p.triggers.find(t => t.id === id) as Trigger, data, userId }, h);

describe('plugin saved lists', () => {
  it('adds a record and inserts its values right after', async () => {
    const p = ok(base([cmd('open', [
      { type: 'addRecord', collection: 'tickets', values: { topic: '{option.topic}', owner: '{user}' } },
      { type: 'reply', content: '#{record.id} {record.topic} for {record.owner} ({record.points}) by {record.by}' },
    ])]));
    const { h, replies, records } = host();
    const r = await run(p, 'open', h, { 'option.topic': 'Refund', user: '<@111>' });
    expect(r.ok).toBe(true);
    expect(replies[0].content).toBe('#1 Refund for <@111> (0) by <@111>');
    expect(records.lists.get('tickets')?.[0].values).toEqual({ topic: 'Refund', owner: '111' });
  });

  it('finds records with filters and order, runs the blocks once each, and the other blocks when none match', async () => {
    const p = ok(base([cmd('top', [
      { type: 'setTemp', name: 'out', value: '' },
      {
        type: 'findRecords', collection: 'tickets', match: [{ field: 'owner', op: 'equals', value: '{user}' }], sort: 'highest', sortBy: 'points', limit: 2,
        then: [{ type: 'setTemp', name: 'out', value: '{temp.out}|{record.number}:{record.topic}' }],
        else: [{ type: 'reply', content: 'none' }, { type: 'stop' }],
      },
      { type: 'reply', content: '{found.count}{temp.out}' },
    ])]));
    const { h, replies, records } = host();
    for (const [topic, owner, points] of [['a', '111', 3], ['b', '222', 9], ['c', '111', 7], ['d', '111', 1]] as const) {
      await records.add('tickets', owner, { topic, owner, points });
    }
    await run(p, 'top', h, { user: '<@111>' });
    expect(replies[0].content).toBe('3|1:c|2:a');
    await run(p, 'top', h, { user: '<@999>' }, '999');
    expect(replies[1].content).toBe('none');
  });

  it('changes and removes a record by number, and notes a number that is not there', async () => {
    const p = ok(base([
      cmd('bump', [
        { type: 'changeRecord', collection: 'tickets', recordId: '#{option.n}', field: 'points', op: 'add', value: '5' },
        { type: 'reply', content: '{record.topic} {record.points}' },
      ]),
      cmd('drop', [{ type: 'removeRecord', collection: 'tickets', recordId: '{option.n}' }]),
    ]));
    const { h, replies, records } = host();
    await records.add('tickets', '111', { topic: 'x', points: 2 });
    await run(p, 'bump', h, { 'option.n': '1' });
    expect(replies[0].content).toBe('x 7');
    const missing = await run(p, 'drop', h, { 'option.n': '4' });
    expect(missing.ok).toBe(true);
    expect(missing.log[0]).toContain('No record #4');
    await run(p, 'drop', h, { 'option.n': '1' });
    expect(records.lists.get('tickets')).toEqual([]);
  });

  it('counts records into a value for this run', async () => {
    const p = ok(base([cmd('count', [
      { type: 'countRecords', collection: 'tickets', match: [{ field: 'points', op: 'greaterThan', value: '2' }], name: 'big' },
      { type: 'reply', content: '{temp.big}' },
    ])]));
    const { h, replies, records } = host();
    for (const points of [1, 3, 5]) await records.add('tickets', '1', { points });
    await run(p, 'count', h);
    expect(replies[0].content).toBe('2');
  });

  it('stops with a clear error for a text in a number field and for a full list', async () => {
    const p = ok(base([cmd('add', [{ type: 'addRecord', collection: 'tickets', values: { points: '{option.p}' } }])]));
    const bad = await run(p, 'add', host().h, { 'option.p': 'lots' });
    expect(bad.ok).toBe(false);
    expect(bad.error).toContain('"points" needs a number');
    const full = host(memoryRecords(1));
    await run(p, 'add', full.h, { 'option.p': '1' });
    const second = await run(p, 'add', full.h, { 'option.p': '1' });
    expect(second.error).toContain('is full');
  });

  it('refuses unknown lists and fields, adding to a text field and reserved field names', () => {
    const r = validatePlugin(base([cmd('c', [
      { type: 'addRecord', collection: 'nope', values: {} },
      { type: 'addRecord', collection: 'tickets', values: { colour: 'red' } },
      { type: 'changeRecord', collection: 'tickets', recordId: '1', field: 'topic', op: 'add', value: '1' },
      { type: 'findRecords', collection: 'tickets', match: [], sort: 'highest', limit: 5, then: [], else: [] },
    ])], [tickets, { name: 'bad', fields: [{ name: 'id', type: 'text' }] }]));
    const messages = r.errors.map(e => e.message);
    expect(messages).toContain('List "nope" is not declared; add it under Saved lists');
    expect(messages).toContain('List "tickets" has no field "colour"');
    expect(messages.some(m => m.startsWith('Only a number field'))).toBe(true);
    expect(messages).toContain('Pick the field to sort by');
    expect(messages).toContain('"id" is always there; pick another field name');
  });

  it('reads a plugin saved before lists existed', () => {
    const r = validatePlugin({ formatVersion: 1, id: 'old', name: 'Old', description: '', enabled: true, variables: [], triggers: [] });
    expect(r.ok).toBe(true);
    expect(r.plugin.collections).toEqual([]);
  });

  it('offers a suggestion box template that validates and runs', async () => {
    const tpl = getCatalog().templates.find(t => t.key === 'suggestions');
    expect(tpl).toBeTruthy();
    const p = ok(tpl!.plugin);
    const { h, replies } = host();
    await run(p, 'suggest-cmd', h, { 'option.idea': 'Movie night', user: '<@111>' });
    await run(p, 'vote-cmd', h, { 'option.number': '1' });
    await run(p, 'ideas-cmd', h);
    expect(replies.map(m => m.content)).toEqual([
      'Thanks <@111>! Your idea is saved as **#1**.',
      'Voted! Idea #1 has 1 votes now.',
      '**Latest ideas** (1 in all)\n**#1** Movie night (1 votes, from <@111>)',
    ]);
    await run(p, 'vote-cmd', h, { 'option.number': '7' });
    expect(replies[3].content).toBe('There is no idea #7.');
  });
});
