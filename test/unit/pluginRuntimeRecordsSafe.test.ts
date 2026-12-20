import { describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({ files: new Map<string, any>() }));

vi.mock('../../src/bot/internalSetup/utils/dataManager', async importOriginal => ({
  ...(await importOriginal<object>()),
  loadModuleData: (name: string, guild: string, _m: string, fallback: any) => (state.files.has(`${guild}/${name}`) ? JSON.parse(JSON.stringify(state.files.get(`${guild}/${name}`))) : fallback),
  updateModuleData: (name: string, guild: string, _m: string, fallback: any, change: (c: any) => any) => {
    const key = `${guild}/${name}`;
    state.files.set(key, JSON.parse(JSON.stringify(change(state.files.has(key) ? JSON.parse(JSON.stringify(state.files.get(key))) : fallback))));
    return { outcome: 'saved' };
  },
}));

import { TEMPLATES } from '../../src/bot/modules/plugin-runtime/engine/catalog';
import { pickRecords, RecordHost, RunHost, runTrigger, sortRecords } from '../../src/bot/modules/plugin-runtime/engine/executor';
import { LIMITS } from '../../src/bot/modules/plugin-runtime/engine/limits';
import { OutMessage, PluginDef, StoredRecord, Trigger } from '../../src/bot/modules/plugin-runtime/engine/types';
import { validatePlugin } from '../../src/bot/modules/plugin-runtime/engine/validate';
import { addRecord, addRecordUnless, changeManyRecords, changeRecord, listRecords, removeRecord } from '../../src/bot/modules/plugin-runtime/runtime/store';

// Random draws, ties, and record changes that hold up when two runs land at the same moment.

/** Records kept by the real store, the way a server keeps them, one save at a time. */
function storeRecords(guild: string, pluginId = 'demo'): RecordHost {
  return {
    async list(c) { return listRecords(pluginId, guild, c); },
    async add(c, by, values) { return addRecord(pluginId, guild, c, by, values); },
    async change(c, id, change) { return changeRecord(pluginId, guild, c, id, change); },
    async remove(c, id) { return removeRecord(pluginId, guild, c, id); },
    async changeMany(c, keep, change) { return changeManyRecords(pluginId, guild, c, keep, change); },
    async addUnless(c, by, values, clash) { return addRecordUnless(pluginId, guild, c, by, values, clash); },
  };
}

/** The same records without the one-save methods, so runs fall back to looking first and changing after. */
function plainRecords(guild: string, pluginId = 'demo'): RecordHost {
  const { changeMany: _m, addUnless: _u, ...rest } = storeRecords(guild, pluginId);
  return rest;
}

let guilds = 0;
const newGuild = () => `g${++guilds}`;

function host(records: RecordHost, random?: () => number) {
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
    showForm: async () => true,
    records,
    ...(random ? { random } : {}),
  };
  return { h, replies };
}

const ok = (input: unknown): PluginDef => {
  const r = validatePlugin(input);
  if (!r.ok) throw new Error(JSON.stringify(r.errors));
  return r.plugin;
};

const base = (actions: unknown[], collections: unknown[]) => ({
  formatVersion: 1, id: 'demo', name: 'Demo', description: '', enabled: true, variables: [], collections,
  triggers: [{ id: 'go', type: 'slashCommand', name: 'go', description: 'Go', options: [], actions }],
});
const scores = [{ name: 'scores', fields: [{ name: 'member', type: 'user' }, { name: 'points', type: 'number' }] }];
const run = (p: PluginDef, h: RunHost, id = 'go', userId = '111', data: Record<string, string> = {}) =>
  runTrigger({ plugin: p, trigger: p.triggers.find(t => t.id === id) as Trigger, data: { user: `<@${userId}>`, 'user.id': userId, ...data }, userId }, h);

const rec = (id: number, points: number): StoredRecord => ({ id, createdAt: '2026-12-18T00:00:00.000Z', by: '111', values: { points } });

/** Returns the numbers given in turn, then 0. */
const sequence = (...values: number[]) => () => values.shift() ?? 0;

describe('random order and ties', () => {
  it('shuffles with the run\'s random numbers and keeps every record once', () => {
    const list = [1, 2, 3, 4].map(i => rec(i, 0));
    expect(sortRecords([...list], 'random', undefined, () => 0).map(r => r.id)).toEqual([2, 3, 4, 1]);
    expect(sortRecords([...list], 'random', undefined, () => 0.999).map(r => r.id)).toEqual([1, 2, 3, 4]);
    for (let n = 0; n < 20; n++) {
      expect(sortRecords([...list], 'random').map(r => r.id).sort()).toEqual([1, 2, 3, 4]);
    }
  });

  it('gives tied records the same place and brings in the ones level with the last shown', () => {
    const list = sortRecords([rec(1, 8), rec(2, 10), rec(3, 5), rec(4, 8), rec(5, 8)], 'highest', 'points');
    expect(pickRecords(list, 2, 'highest', 'points').map(x => [x.record.id, x.rank])).toEqual([[2, 1], [1, 2]]);
    expect(pickRecords(list, 2, 'highest', 'points', true).map(x => [x.record.id, x.rank])).toEqual([[2, 1], [1, 2], [4, 2], [5, 2]]);
    expect(pickRecords(list, 1, 'highest', 'points', true).map(x => x.record.id)).toEqual([2]);
    expect(pickRecords(list, 3, 'newest', 'points', true).map(x => x.rank)).toEqual([1, 2, 3]);
    const many = Array.from({ length: LIMITS.findLimitMax + 5 }, (_, i) => rec(i + 1, 7));
    expect(pickRecords(many, 1, 'lowest', 'points', true)).toHaveLength(LIMITS.findLimitMax);
  });

  it('runs a top list with ties and places', async () => {
    const g = newGuild();
    const records = storeRecords(g);
    for (const [m, pts] of [['1', 30], ['2', 20], ['3', 20], ['4', 10]] as const) await records.add('scores', m, { member: m, points: pts });
    const p = ok(base([
      {
        type: 'findRecords', collection: 'scores', match: [], sort: 'highest', sortBy: 'points', limit: 2, ties: true,
        then: [{ type: 'addText', name: 'top', value: '{record.rank}. {record.member} {record.points}', separator: 'line' }],
      },
      { type: 'reply', content: '{temp.top}' },
    ], scores));
    const t = host(records);
    await run(p, t.h);
    expect(t.replies[0].content).toBe('1. <@1> 30\n2. <@2> 20\n2. <@3> 20');
  });

  it('draws giveaway winners with the host\'s random numbers', async () => {
    const p = ok(JSON.parse(JSON.stringify(TEMPLATES.find(t => t.key === 'giveaway')!.plugin)));
    const g = newGuild();
    const records = storeRecords(g, 'giveaway');
    for (const m of ['1', '2', '3', '4', '5']) {
      const t = host(records);
      await run(p, t.h, 'enter-btn', m);
      expect(t.replies[0].content).toBe(`You are in, <@${m}>. Good luck!`);
    }
    const t = host(records, sequence(0, 0, 0, 0));
    await run(p, t.h, 'draw-cmd');
    expect(t.replies[0].content).toBe('**The winners are**\n1. <@2>\n2. <@3>\n3. <@4>\nOut of 5 entries. Congratulations!');
    const empty = host(storeRecords(newGuild(), 'giveaway'));
    await run(p, empty.h, 'draw-cmd');
    expect(empty.replies[0].content).toBe('No one has entered yet.');
  });

  it('uses the host\'s random numbers for random choices, math and inserted random numbers', async () => {
    const p = ok(base([
      { type: 'randomChoice', name: 'pick', choices: ['a', 'b', 'c'] },
      { type: 'math', name: 'roll', left: '1', op: 'random', right: '6' },
      { type: 'reply', content: '{temp.pick} {temp.roll} {random:1-10}' },
    ], []));
    const low = host(storeRecords(newGuild()), () => 0);
    await run(p, low.h);
    expect(low.replies[0].content).toBe('a 1 1');
    const high = host(storeRecords(newGuild()), () => 0.99);
    await run(p, high.h);
    expect(high.replies[0].content).toBe('c 6 10');
  });
});

describe('adding only when nothing matches', () => {
  const plugin = () => ok(base([
    {
      type: 'addRecord', collection: 'scores', values: { member: '{user.id}', points: '1' },
      unless: [{ field: 'member', op: 'equals', value: '{user.id}' }],
      else: [{ type: 'reply', content: 'Already in as #{record.id}' }, { type: 'stop' }],
    },
    { type: 'reply', content: 'Added #{record.id}' },
  ], scores));

  for (const [name, make] of [['in one save', storeRecords], ['by looking first', plainRecords]] as const) {
    it(`adds once and then runs Already there with the record that matched (${name})`, async () => {
      const records = make(newGuild());
      const p = plugin();
      const first = host(records);
      await run(p, first.h);
      const second = host(records);
      await run(p, second.h);
      const other = host(records);
      await run(p, other.h, 'go', '222');
      expect([first.replies[0].content, second.replies[0].content, other.replies[0].content]).toEqual(['Added #1', 'Already in as #1', 'Added #2']);
      expect(second.replies).toHaveLength(1);
    });
  }

  it('lets only one of two presses at the same moment in', async () => {
    const records = storeRecords(newGuild());
    const p = plugin();
    const a = host(records);
    const b = host(records);
    await Promise.all([run(p, a.h), run(p, b.h)]);
    expect((await records.list('scores'))).toHaveLength(1);
    expect([a.replies[0].content, b.replies[0].content].sort()).toEqual(['Added #1', 'Already in as #1']);
  });

  it('refuses a full list in the store', () => {
    const g = newGuild();
    state.files.set(`${g}/records-demo.json`, { lists: { scores: { next: LIMITS.recordsMax + 1, items: Array.from({ length: LIMITS.recordsMax }, (_, i) => rec(i + 1, 0)) } } });
    expect(() => addRecordUnless('demo', g, 'scores', '1', { points: 1 }, () => false)).toThrow(/is full/);
    expect(addRecordUnless('demo', g, 'scores', '1', { points: 1 }, r => r.id === 3)).toEqual({ existing: expect.objectContaining({ id: 3 }) });
  });
});

describe('changes with a limit', () => {
  const signup = () => ok(JSON.parse(JSON.stringify(TEMPLATES.find(t => t.key === 'event-signup')!.plugin)));
  const formRun = (p: PluginDef, h: RunHost, userId: string, event: string) =>
    runTrigger({
      plugin: p, trigger: p.triggers.find(t => t.id === 'signup-form') as Trigger, data: { user: `<@${userId}>`, 'user.id': userId }, userId,
      form: { answers: { event: [event], guests: '', friend: [], agree: true } },
    }, h);

  it('gives the last seat to one of two members who sign up at the same moment', async () => {
    const p = signup();
    const records = storeRecords(newGuild(), 'events');
    await records.add('events', '1', { name: 'Quiz', seats: 1, taken: 0 });
    const a = host(records);
    const b = host(records);
    await Promise.all([formRun(p, a.h, '111', '1'), formRun(p, b.h, '222', '1')]);
    expect((await records.list('events'))[0].values.taken).toBe(1);
    expect(await records.list('signups')).toHaveLength(1);
    expect([a.replies[0].content, b.replies[0].content].sort()).toEqual(['**Quiz** is full. Please pick another event.', 'You are signed up for **Quiz**. See you there, <@111>!'].sort());
  });

  it('gives the seat back when the member had already signed up', async () => {
    const p = signup();
    const records = storeRecords(newGuild(), 'events');
    await records.add('events', '1', { name: 'Quiz', seats: 5, taken: 0 });
    await formRun(p, host(records).h, '111', '1');
    const again = host(records);
    await formRun(p, again.h, '111', '1');
    expect(again.replies[0].content).toBe('You are already signed up for **Quiz**.');
    expect((await records.list('events'))[0].values.taken).toBe(1);
    expect(await records.list('signups')).toHaveLength(1);
  });

  it('stops at the lowest value, runs Can\'t change, and notes a missing record without one', async () => {
    const records = storeRecords(newGuild());
    await records.add('scores', '1', { member: '1', points: 2 });
    const p = ok(base([
      { type: 'changeRecord', collection: 'scores', recordId: '{input.id}', field: 'points', op: 'subtract', value: '{input.by}', min: '0', else: [{ type: 'reply', content: 'Only {record.points} left' }] },
      { type: 'changeRecord', collection: 'scores', recordId: '9', field: 'points', op: 'add', value: '1' },
    ], scores));
    const t = host(records);
    await run(p, t.h, 'go', '111', { 'input.id': '1', 'input.by': '2' });
    expect((await records.list('scores'))[0].values.points).toBe(0);
    expect(t.replies).toHaveLength(0);
    const r = await run(p, t.h, 'go', '111', { 'input.id': '1', 'input.by': '1' });
    expect(t.replies[0].content).toBe('Only 0 left');
    expect(r.log).toContain('No record #9 in "scores" to change');
    const none = host(records);
    await run(p, none.h, 'go', '111', { 'input.id': '5', 'input.by': '1' });
    expect(none.replies[0].content).toBe('Only {record.points} left');
  });
});

describe('changing every match', () => {
  const plugin = () => ok(base([
    { type: 'changeRecords', collection: 'scores', match: [{ field: 'points', op: 'lessThan', value: '{input.below}' }], field: 'points', op: 'add', value: '5' },
    { type: 'reply', content: 'Changed {found.count}' },
  ], scores));

  for (const [name, make] of [['in one save', storeRecords], ['one by one', plainRecords]] as const) {
    it(`changes every record that passes the filters (${name})`, async () => {
      const records = make(newGuild());
      for (const pts of [1, 4, 9]) await records.add('scores', '1', { member: '1', points: pts });
      const t = host(records);
      await run(plugin(), t.h, 'go', '111', { 'input.below': '5' });
      expect(t.replies[0].content).toBe('Changed 2');
      expect((await records.list('scores')).map(r => r.values.points)).toEqual([6, 9, 9]);
    });
  }

  it('does not lose an add when two runs change the same records at once', async () => {
    const records = storeRecords(newGuild());
    await records.add('scores', '1', { member: '1', points: 0 });
    const p = plugin();
    await Promise.all(Array.from({ length: 5 }, () => run(p, host(records).h, 'go', '111', { 'input.below': '100' })));
    expect((await records.list('scores'))[0].values.points).toBe(25);
  });
});

describe('checks on the new options', () => {
  it('reserves rank, warns about paths that never run and checks limits and fields', () => {
    const bad = validatePlugin(base([
      { type: 'addRecord', collection: 'scores', values: {}, else: [{ type: 'reply', content: 'x' }] },
      { type: 'changeRecord', collection: 'scores', field: 'points', op: 'add', value: '1', max: 'lots', min: '' },
      { type: 'changeRecord', collection: 'scores', field: 'points', op: 'add', value: '1', max: '1', min: '5' },
      { type: 'changeRecords', collection: 'scores', match: [], field: 'member', op: 'add', value: '1' },
      { type: 'changeRecords', collection: 'scores', match: [{ field: 'nope', op: 'equals', value: '1' }], field: 'points', op: 'set', value: '1' },
      { type: 'addRecord', collection: 'scores', values: {}, unless: [{ field: 'gone', op: 'equals', value: '1' }] },
    ], [{ name: 'scores', fields: [{ name: 'member', type: 'user' }, { name: 'points', type: 'number' }, { name: 'rank', type: 'number' }] }]));
    const errors = bad.errors.map(e => e.message);
    expect(errors).toEqual(expect.arrayContaining([
      'A limit is a number or an inserted value',
      'Only a number field can be added to or taken away from; "member" is not one',
      'List "scores" has no field "nope"',
      'List "scores" has no field "gone"',
    ]));
    expect(errors.some(m => /rank/.test(m))).toBe(true);
    expect(bad.warnings.map(w => w.message)).toEqual(expect.arrayContaining([
      'The Already there path never runs; add a rule under Only when no record matches',
      'The lowest it can go is above the highest, so nothing can change',
      'With no filter, every record in the list changes',
    ]));
  });

  it('keeps ties only for a number order and drops limits on a plain set', () => {
    const p = ok(base([
      { type: 'findRecords', collection: 'scores', match: [], sort: 'random', limit: 2, ties: true, then: [] },
      { type: 'findRecords', collection: 'scores', match: [], sort: 'lowest', sortBy: 'points', limit: 2, ties: true, then: [] },
      { type: 'changeRecord', collection: 'scores', field: 'points', op: 'set', value: '1', max: '3', min: '0' },
    ], scores));
    const [a, b, c] = p.triggers[0].actions as any[];
    expect([a.sort, a.ties, b.ties]).toEqual(['random', undefined, true]);
    expect([c.max, c.min]).toEqual([undefined, undefined]);
  });

  it('keeps every template free of problems', () => {
    for (const key of ['poll', 'event-signup', 'giveaway']) {
      const r = validatePlugin(TEMPLATES.find(t => t.key === key)!.plugin);
      expect([key, r.errors, r.warnings]).toEqual([key, [], []]);
    }
  });
});
