import { describe, expect, it } from 'vitest';

import { getCatalog } from '../../src/bot/modules/plugin-runtime/engine/catalog';
import { PlanRequest, RecordHost, RunHost, runTrigger } from '../../src/bot/modules/plugin-runtime/engine/executor';
import { LIMITS } from '../../src/bot/modules/plugin-runtime/engine/limits';
import { formatDuration, readDuration, readTime, timeData } from '../../src/bot/modules/plugin-runtime/engine/time';
import { OutMessage, PluginDef, StoredRecord } from '../../src/bot/modules/plugin-runtime/engine/types';
import { validatePlugin } from '../../src/bot/modules/plugin-runtime/engine/validate';

const USER = '444444444444444444';
const ROLE = '111111111111111111';
const CHANNEL = '333333333333333333';
const NOW = 1_797_600_000;
const data = { user: `<@${USER}>`, 'user.id': USER, 'channel.id': CHANNEL };

function host(roles: string[] = []) {
  const replies: OutMessage[] = [];
  const plans: PlanRequest[] = [];
  const waits = new Map<string, number>();
  const items: StoredRecord[] = [];
  const records: RecordHost = {
    async list() { return [...items]; },
    async add(_c, by, values) {
      const r = { id: items.length + 1, createdAt: '', by, values };
      items.push(r);
      return r;
    },
    async change() { return null; },
    async remove() { return false; },
  };
  const h: RunHost = {
    reply: async m => { replies.push(m); return true; },
    send: async () => {},
    dm: async () => {},
    addRole: async () => {},
    removeRole: async () => {},
    hasRole: async (_u, r) => roles.includes(r),
    getVar: async () => 0,
    updateVar: async () => 0,
    sleep: async () => {},
    now: () => NOW * 1000,
    records,
    timers: {
      async plan(request) { plans.push(request); },
      async cancel(timerId, value) {
        const before = plans.length;
        for (let i = plans.length - 1; i >= 0; i--) if (plans[i].timerId === timerId && (value === undefined || plans[i].value === value)) plans.splice(i, 1);
        return before - plans.length;
      },
    },
    waits: {
      async until(key) { return waits.get(key); },
      async set(key, until) { waits.set(key, until); },
    },
  };
  return { h, replies, plans, waits, items };
}

function plugin(actions: unknown[], extra: Record<string, unknown> = {}): PluginDef {
  const result = validatePlugin({
    id: 'clock', name: 'Clock', variables: [],
    triggers: [
      { id: 'go', type: 'slashCommand', name: 'go', description: 'Go', actions },
      { id: 'later', type: 'timer', timerId: 'later', actions: [{ type: 'log', text: 'later ran' }] },
    ],
    ...extra,
  });
  expect(result.errors).toEqual([]);
  return result.plugin;
}

async function run(actions: unknown[], made = host(), extra: Record<string, unknown> = {}) {
  const p = plugin(actions, extra);
  const result = await runTrigger({ plugin: p, trigger: p.triggers[0], data: { ...data }, userId: USER }, made.h);
  return { result, text: made.replies.map(r => r.content ?? '').join('|'), ...made };
}

describe('lengths of time and times', () => {
  it('reads what people type', () => {
    expect(readDuration('90s')).toBe(90);
    expect(readDuration('1.5h')).toBe(5400);
    expect(readDuration('1h 30m')).toBe(5400);
    expect(readDuration('2 hours and 5 minutes')).toBe(7500);
    expect(readDuration('1 day, 2 hours')).toBe(93600);
    expect(readDuration('2w')).toBe(1_209_600);
    expect(readDuration('1,5h')).toBe(5400);
    expect(readDuration('10')).toBe(600);
    expect(readDuration('soon')).toBeNull();
    expect(readDuration('10 apples')).toBeNull();
    expect(readDuration('5m later')).toBeNull();
    expect(readDuration('')).toBeNull();
  });

  it('writes the two largest parts of a length', () => {
    expect(formatDuration(0)).toBe('0 seconds');
    expect(formatDuration(1)).toBe('1 second');
    expect(formatDuration(65)).toBe('1 minute 5 seconds');
    expect(formatDuration(7500)).toBe('2 hours 5 minutes');
    expect(formatDuration(93_784)).toBe('1 day 2 hours');
  });

  it('reads times as markup, Unix seconds, relative words and dated text with a zone', () => {
    expect(readTime(`<t:${NOW}:R>`, 0)).toBe(NOW);
    expect(readTime(`<t:${NOW}>`, 0)).toBe(NOW);
    expect(readTime(String(NOW), 0)).toBe(NOW);
    expect(readTime(String(NOW * 1000), 0)).toBe(NOW);
    expect(readTime('now', NOW)).toBe(NOW);
    expect(readTime('in 2h', NOW)).toBe(NOW + 7200);
    expect(readTime('10m ago', NOW)).toBe(NOW - 600);
    expect(readTime('2026-12-25T18:00-03:00', 0)).toBe(Date.parse('2026-12-25T21:00:00Z') / 1000);
    expect(readTime('2026-12-25 18:00Z', 0)).toBe(Date.parse('2026-12-25T18:00:00Z') / 1000);
    expect(readTime('2026-12-25 18:00', 0)).toBeNull();
    expect(readTime('tomorrow', NOW)).toBeNull();
    expect(timeData('x', NOW)).toEqual({ x: `<t:${NOW}:f>`, 'x.relative': `<t:${NOW}:R>`, 'x.date': `<t:${NOW}:D>`, 'x.clock': `<t:${NOW}:t>`, 'x.unix': String(NOW) });
  });
});

describe('Work out a time', () => {
  it('fills {now} values from the host clock', async () => {
    const { text } = await run([{ type: 'reply', content: '{now}|{now.unix}|{now.date}' }]);
    expect(text).toBe(`<t:${NOW}:f>|${NOW}|<t:${NOW}:D>`);
  });

  it('moves a time, reads one and measures between two', async () => {
    const { text } = await run([
      { type: 'time', name: 'ends', op: 'later', from: '', amount: '1h 30m' },
      { type: 'time', name: 'start', op: 'earlier', from: '{temp.ends}', amount: '2h' },
      { type: 'time', name: 'gap', op: 'between', from: '{temp.start}', to: '{temp.ends}' },
      { type: 'time', name: 'same', op: 'read', from: '{temp.ends.unix}' },
      { type: 'reply', content: '{temp.ends.relative}|{temp.start.unix}|{temp.gap}|{temp.gap.seconds}|{temp.same}' },
    ]);
    expect(text).toBe(`<t:${NOW + 5400}:R>|${NOW - 1800}|2 hours|7200|<t:${NOW + 5400}:f>`);
  });

  it('leaves the result empty and notes why when a value is not a time', async () => {
    const { result, text } = await run([
      { type: 'setTemp', name: 'typed', value: 'soon' },
      { type: 'time', name: 'ends', op: 'later', from: '', amount: '{temp.typed}' },
      { type: 'reply', content: '[{temp.ends}][{temp.ends.unix}]' },
    ]);
    expect(text).toBe('[][]');
    expect(result.log.join(' ')).toContain('"soon" is not a length of time');
  });

  it('keeps times in a time field and finds records by them', async () => {
    const made = host();
    const { text, items } = await run([
      { type: 'addRecord', collection: 'due', values: { about: 'tea', at: 'in 2h' } },
      { type: 'addRecord', collection: 'due', values: { about: 'old', at: '1h ago' } },
      { type: 'countRecords', collection: 'due', match: [{ field: 'at', op: 'greaterThan', value: 'now' }], name: 'ahead' },
      { type: 'reply', content: '{record.at.relative} {temp.ahead}' },
    ], made, { collections: [{ name: 'due', fields: [{ name: 'about', type: 'text' }, { name: 'at', type: 'time' }] }] });
    expect(items[0].values.at).toBe(NOW + 7200);
    expect(text).toBe(`<t:${NOW - 3600}:R> 1`);
  });
});

describe('planned runs', () => {
  it('plans a run with the member, channel and a carried value', async () => {
    const { plans, text } = await run([
      { type: 'planRun', timerId: 'later', when: 'after', after: '10m', value: 'abc' },
      { type: 'reply', content: '{plan.time.relative}' },
    ]);
    expect(plans).toEqual([{ timerId: 'later', at: (NOW + 600) * 1000, value: 'abc', userId: USER, channelId: CHANNEL }]);
    expect(text).toBe(`<t:${NOW + 600}:R>`);
  });

  it('plans at a time, no sooner than the shortest wait, and refuses one too far ahead', async () => {
    const soon = await run([{ type: 'planRun', timerId: 'later', when: 'at', at: '{now.unix}' }]);
    expect(soon.plans[0].at).toBe((NOW + LIMITS.planDelayMinSeconds) * 1000);
    expect(soon.result.log.join(' ')).toContain('the soonest it may run');
    const far = await run([{ type: 'setTemp', name: 'x', value: '100d' }, { type: 'planRun', timerId: 'later', when: 'after', after: '{temp.x}' }]);
    expect(far.result.ok).toBe(false);
    expect(far.result.error).toContain('more than the 90 days allowed');
  });

  it('cancels planned runs and counts them, so a late press can tell', async () => {
    const made = host();
    const { text } = await run([
      { type: 'planRun', timerId: 'later', when: 'after', after: '15s', value: 'a' },
      { type: 'planRun', timerId: 'later', when: 'after', after: '15s', value: 'b' },
      { type: 'cancelRun', timerId: 'later', value: 'a' },
      { type: 'reply', content: '{cancelled.count}' },
      { type: 'cancelRun', timerId: 'later', value: 'a' },
      { type: 'reply', content: '{cancelled.count}' },
    ], made);
    expect(text).toBe('1|0');
    expect(made.plans.map(p => p.value)).toEqual(['b']);
  });

  it('gives a Planned time reached trigger its carried value as a flow input', async () => {
    const result = validatePlugin({
      id: 'carry', name: 'Carry', variables: [],
      flows: [{ id: 'f', name: 'F', inputs: [{ name: 'which', type: 'text' }], actions: [{ type: 'log', text: 'got {input.which}' }] }],
      triggers: [{ id: 't', type: 'timer', timerId: 'end', flow: 'f', fill: { which: { from: 'carried' } } }],
    });
    expect(result.errors).toEqual([]);
    expect(result.warnings).toEqual([]);
    const { h } = host();
    const out = await runTrigger({ plugin: result.plugin, trigger: result.plugin.triggers[0], data: { 'timer.value': '7' }, userId: USER }, h);
    expect(out.log).toEqual(['got 7']);
  });
});

describe('Wait between uses', () => {
  const daily = (extra: Record<string, unknown> = {}) => [
    { type: 'cooldown', name: 'daily', duration: '1d', per: 'member', ...extra },
    { type: 'reply', content: 'claimed' },
  ];

  it('lets a member through once per wait and then runs While waiting', async () => {
    const made = host();
    const first = await run(daily({ else: [{ type: 'reply', ephemeral: true, content: 'back {cooldown.ready}, {cooldown.left} left' }] }), made);
    expect(first.text).toBe('claimed');
    expect(made.waits.get(`daily:${USER}`)).toBe((NOW + 86400) * 1000);
    made.replies.length = 0;
    const again = await run(daily({ else: [{ type: 'reply', ephemeral: true, content: 'back {cooldown.ready}, {cooldown.left} left' }] }), made);
    expect(again.text).toBe(`back <t:${NOW + 86400}:R>, 1 day left`);
    expect(again.result.log).toContain('Stopped');
  });

  it('tells the member when they can use it again when While waiting is empty', async () => {
    const made = host();
    made.waits.set(`daily:${USER}`, (NOW + 90) * 1000);
    const { text, replies } = await run(daily(), made);
    expect(text).toBe(`You can use this again <t:${NOW + 90}:R>.`);
    expect(replies[0].ephemeral).toBe(true);
  });

  it('gives members with a listed role the shorter wait', async () => {
    const made = host([ROLE]);
    await run(daily({ shorterRoles: ROLE, shorterDuration: '12h' }), made);
    expect(made.waits.get(`daily:${USER}`)).toBe((NOW + 43200) * 1000);
    const other = host();
    await run(daily({ shorterRoles: ROLE, shorterDuration: '12h' }), other);
    expect(other.waits.get(`daily:${USER}`)).toBe((NOW + 86400) * 1000);
  });

  it('shares one wait across the server when asked', async () => {
    const made = host();
    await run([{ type: 'cooldown', name: 'drop', duration: '5m', per: 'server' }], made);
    expect([...made.waits.keys()]).toEqual(['drop:server']);
  });

  it('fails clearly per member in a run no member started', async () => {
    const p = plugin([{ type: 'cooldown', name: 'x', duration: '5m', per: 'member' }]);
    const { h } = host();
    const out = await runTrigger({ plugin: p, trigger: p.triggers[0], data: {}, userId: '' }, h);
    expect(out.ok).toBe(false);
    expect(out.error).toContain('needs a member');
  });
});

describe('checking time triggers and blocks', () => {
  const check = (triggers: unknown[], flows: unknown[] = []) => validatePlugin({ id: 'tc', name: 'TC', variables: [], flows, triggers });
  const messages = (list: Array<{ message: string }>) => list.map(x => x.message).join(' | ');

  it('reads Every N minutes and Planned time reached triggers', () => {
    const r = check([
      { id: 'a', type: 'schedule', minutes: 60, actions: [{ type: 'log', text: 'x' }] },
      { id: 'b', type: 'timer', timerId: 'end', actions: [{ type: 'log', text: 'x' }] },
    ]);
    expect(r.errors).toEqual([]);
    expect(r.plugin.triggers.map(t => t.type)).toEqual(['schedule', 'timer']);
  });

  it('refuses a round under 5 minutes, two timers with one name and unknown runs', () => {
    const r = check([
      { id: 'a', type: 'schedule', minutes: 2, actions: [{ type: 'log', text: 'x' }] },
      { id: 'b', type: 'timer', timerId: 'end', actions: [{ type: 'log', text: 'x' }] },
      { id: 'c', type: 'timer', timerId: 'end', actions: [{ type: 'planRun', timerId: 'nope', when: 'after', after: '5m' }] },
    ]);
    const text = messages(r.errors);
    expect(text).toContain('Every 5 to 10080 minutes');
    expect(text).toContain('Two Planned time reached triggers share a name');
    expect(text).toContain('No Planned time reached trigger is named "nope"');
  });

  it('warns about replies and drops access on time triggers', () => {
    const r = check([{ id: 'a', type: 'timer', timerId: 'end', access: { permission: 'manageGuild' }, actions: [{ type: 'reply', content: 'hi' }] }]);
    expect(r.errors).toEqual([]);
    expect(messages(r.warnings)).toContain('A run that time starts has nothing to reply to; use Send message instead');
    expect(messages(r.warnings)).toContain('Who may use it does not apply');
    expect(r.plugin.triggers[0].access).toBeUndefined();
  });

  it('refuses a direct message or a wait per member in a round, which has no member', () => {
    const r = check([{ id: 'a', type: 'schedule', minutes: 10, actions: [{ type: 'sendDM', content: 'x' }, { type: 'cooldown', name: 'w', duration: '1h', per: 'member' }] }]);
    expect(messages(r.errors)).toContain('no member to send a direct message to');
    expect(messages(r.errors)).toContain('its wait must be for the whole server');
  });

  it('checks written lengths and times', () => {
    const r = check([{
      id: 'a', type: 'slashCommand', name: 'a', description: 'a', actions: [
        { type: 'time', name: 'x', op: 'later', from: 'tomorrow', amount: 'a while' },
        { type: 'planRun', timerId: 'end', when: 'after', after: '100d' },
        { type: 'cooldown', name: 'c', duration: '31d', per: 'member', shorterRoles: ROLE, shorterDuration: '40d' },
      ],
    }, { id: 'b', type: 'timer', timerId: 'end', actions: [{ type: 'log', text: 'x' }] }]);
    const text = messages(r.errors);
    expect(text).toContain('"tomorrow" is not a time');
    expect(text).toContain('"a while" is not a length of time');
    expect(text).toContain('at most 90 days ahead');
    expect(text).toContain('A wait is at most 30 days');
    expect(messages(r.warnings)).toContain('The shorter wait is not shorter than the wait');
  });

  it('describes every new block and trigger in the catalog, and the time template runs its parts', async () => {
    const catalog = getCatalog();
    for (const type of ['time', 'planRun', 'cancelRun', 'cooldown']) expect(catalog.blocks.some(b => b.type === type)).toBe(true);
    for (const type of ['timer', 'schedule']) expect(catalog.triggers.some(t => t.type === type)).toBe(true);
    const tpl = catalog.templates.find(t => t.key === 'reminders')!;
    const checked = validatePlugin(JSON.parse(JSON.stringify(tpl.plugin)));
    expect(checked.errors).toEqual([]);
    expect(checked.warnings).toEqual([]);
    const p = checked.plugin;
    const made = host();
    const remind = p.triggers.find(t => t.id === 'remind-cmd')!;
    await runTrigger({ plugin: p, trigger: remind, data: { ...data, 'option.in': '2h', 'option.about': 'tea' }, userId: USER }, made.h);
    expect(made.plans).toEqual([{ timerId: 'remind', at: (NOW + 7200) * 1000, value: '1', userId: USER, channelId: CHANNEL }]);
    expect(made.replies[0].content).toBe(`I will remind you <t:${NOW + 7200}:R>: tea`);
    const bad = host();
    await runTrigger({ plugin: p, trigger: remind, data: { ...data, 'option.in': 'later', 'option.about': 'x' }, userId: USER }, bad.h);
    expect(bad.replies[0].content).toContain('"later" is not a length of time');
    expect(bad.plans).toEqual([]);
  });
});
