import { describe, expect, it } from 'vitest';

import { getCatalog } from '../../src/bot/modules/plugin-runtime/engine/catalog';
import { PlanRequest, RecordHost, RunHost, runTrigger } from '../../src/bot/modules/plugin-runtime/engine/executor';
import { looksLikeMessageRef, messageLink, readMessageRef, sentData } from '../../src/bot/modules/plugin-runtime/engine/message';
import { MessageRef, OutMessage, PluginDef, StoredRecord } from '../../src/bot/modules/plugin-runtime/engine/types';
import { validatePlugin } from '../../src/bot/modules/plugin-runtime/engine/validate';
import { editPayload, withoutButtons } from '../../src/bot/modules/plugin-runtime/runtime/discordHost';

const USER = '444444444444444444';
const OTHER = '555555555555555555';
const GUILD = '222222222222222222';
const CHANNEL = '333333333333333333';
const SENT = '666666666666666666';
const BUTTON_MSG = '777777777777777777';
const data = { user: `<@${USER}>`, 'user.id': USER, 'channel.id': CHANNEL, 'server.id': GUILD };
const link = (m: string, c = CHANNEL, g = GUILD) => `https://discord.com/channels/${g}/${c}/${m}`;

interface Call { kind: string; ref?: MessageRef; message?: OutMessage; ping?: boolean }

function host(opts: { refs?: boolean } = {}) {
  const replies: OutMessage[] = [];
  const sends: Array<{ channelId: string; message: OutMessage }> = [];
  const calls: Call[] = [];
  const plans: PlanRequest[] = [];
  const items = new Map<string, StoredRecord[]>();
  let next = 900000000000000000n;
  const nextRef = (channelId: string): MessageRef => ({ channelId, messageId: String(next++) });
  const records: RecordHost = {
    async list(c) { return [...(items.get(c) ?? [])]; },
    async add(c, by, values) {
      const list = items.get(c) ?? [];
      const r = { id: list.length + 1, createdAt: '', by, values };
      items.set(c, [...list, r]);
      return r;
    },
    async change(c, id, change) {
      const r = (items.get(c) ?? []).find(x => x.id === id);
      if (!r) return null;
      r.values = change({ ...r.values });
      return r;
    },
    async remove() { return false; },
  };
  const h: RunHost = {
    reply: async m => { replies.push(m); return opts.refs === false ? true : nextRef(CHANNEL); },
    send: async (channelId, m) => { sends.push({ channelId, message: m }); return opts.refs === false ? undefined : nextRef(channelId); },
    dm: async () => {},
    addRole: async () => {},
    removeRole: async () => {},
    hasRole: async () => false,
    getVar: async () => 0,
    updateVar: async () => 0,
    sleep: async () => {},
    now: () => 1_797_600_000_000,
    records,
    timers: { async plan(r) { plans.push(r); }, async cancel() { return 0; } },
    messages: {
      async edit(ref, message) { calls.push({ kind: 'edit', ref, message }); },
      async replyTo(ref, message, ping) { calls.push({ kind: 'replyTo', ref, message, ping }); return nextRef(ref.channelId); },
      async remove(ref) { calls.push({ kind: 'remove', ref }); },
      async removeButtons(ref) { calls.push({ kind: 'removeButtons', ref }); },
    },
  };
  return { h, replies, sends, calls, plans, items };
}

function plugin(actions: unknown[], triggerType = 'slashCommand'): PluginDef {
  const trigger = triggerType === 'button'
    ? { id: 'go', type: 'button', buttonId: 'go', actions }
    : { id: 'go', type: 'slashCommand', name: 'go', description: 'Go', actions };
  const result = validatePlugin({ id: 'later', name: 'Later', variables: [], triggers: [trigger] });
  expect(result.errors).toEqual([]);
  return result.plugin;
}

async function run(p: PluginDef, made: ReturnType<typeof host>, extra: Record<string, string> = {}) {
  return runTrigger({ plugin: p, trigger: p.triggers[0], data: { ...data, ...extra }, userId: USER }, made.h);
}

describe('message links', () => {
  it('reads a copied link, a channel and message pair, and a bare id in this channel', () => {
    expect(readMessageRef(link(SENT), CHANNEL)).toEqual({ guildId: GUILD, channelId: CHANNEL, messageId: SENT });
    expect(readMessageRef(`<https://ptb.discord.com/channels/${GUILD}/${CHANNEL}/${SENT}>`, '')).toEqual({ guildId: GUILD, channelId: CHANNEL, messageId: SENT });
    expect(readMessageRef(`${CHANNEL}/${SENT}`, '')).toEqual({ channelId: CHANNEL, messageId: SENT });
    expect(readMessageRef(`${CHANNEL}-${SENT}`, '')).toEqual({ channelId: CHANNEL, messageId: SENT });
    expect(readMessageRef(SENT, CHANNEL)).toEqual({ channelId: CHANNEL, messageId: SENT });
    expect(readMessageRef(SENT, '')).toBeNull();
    expect(readMessageRef('the poll', CHANNEL)).toBeNull();
    expect(readMessageRef(`https://example.com/channels/${GUILD}/${CHANNEL}/${SENT}`, CHANNEL)).toBeNull();
    expect(looksLikeMessageRef(SENT)).toBe(true);
    expect(looksLikeMessageRef('soon')).toBe(false);
  });

  it('gives a kept message as a link, an id and a channel', () => {
    expect(messageLink(GUILD, { channelId: CHANNEL, messageId: SENT })).toBe(link(SENT));
    expect(sentData('temp.post', GUILD, { channelId: CHANNEL, messageId: SENT })).toEqual({ 'temp.post': link(SENT), 'temp.post.id': SENT, 'temp.post.channel': CHANNEL });
    expect(sentData('temp.post', GUILD, null)).toEqual({ 'temp.post': '', 'temp.post.id': '', 'temp.post.channel': '' });
  });
});

describe('keeping and changing messages', () => {
  it('keeps a sent message and changes, answers, strips and deletes it', async () => {
    const p = plugin([
      { type: 'sendMessage', channelId: '{channel.id}', content: 'Counting...', keepAs: 'post' },
      { type: 'editMessage', target: '{temp.post}', content: 'Done: {temp.post.id}' },
      { type: 'replyToMessage', target: '{temp.post}', content: 'See above', ping: true, keepAs: 'answer' },
      { type: 'removeButtons', target: '{temp.post.channel}/{temp.post.id}' },
      { type: 'deleteMessage', target: '{temp.answer}' },
    ]);
    const made = host();
    const r = await run(p, made);
    expect(r.ok).toBe(true);
    expect(made.sends[0].message.keep).toBe(true);
    const post = { channelId: CHANNEL, messageId: '900000000000000000' };
    expect(made.calls.map(c => c.kind)).toEqual(['edit', 'replyTo', 'removeButtons', 'remove']);
    expect(made.calls[0]).toMatchObject({ ref: post, message: { content: 'Done: 900000000000000000' } });
    expect(made.calls[1]).toMatchObject({ ref: post, ping: true });
    expect(made.calls[2].ref).toEqual(post);
    expect(made.calls[3].ref).toEqual({ channelId: CHANNEL, messageId: '900000000000000001' });
  });

  it('keeps a reply, but not one only they can see', async () => {
    const p = plugin([
      { type: 'reply', content: 'Hi', keepAs: 'hi' },
      { type: 'reply', ephemeral: true, content: 'Secret', keepAs: 'secret' },
      { type: 'log', text: '[{temp.hi.id}] [{temp.secret}]' },
    ]);
    const made = host();
    const r = await run(p, made);
    expect(made.replies[0].keep).toBe(true);
    expect(made.replies[1].keep).toBeUndefined();
    expect(r.log).toContain('[900000000000000000] [{temp.secret}]');
    expect(r.log.some(l => l.includes('Not kept as secret'))).toBe(true);
  });

  it('notes when the host cannot tell where a message went', async () => {
    const p = plugin([{ type: 'sendMessage', channelId: '{channel.id}', content: 'x', keepAs: 'post' }, { type: 'log', text: '[{temp.post}]' }]);
    const r = await run(p, host({ refs: false }));
    expect(r.log).toContain('[]');
    expect(r.log.some(l => l.includes('Not kept as post'))).toBe(true);
  });

  it('changes the message a button is on', async () => {
    const p = plugin([{ type: 'removeButtons', target: '{message.link}' }, { type: 'log', text: '{message.link}' }], 'button');
    const made = host();
    const r = await run(p, made, { 'message.id': BUTTON_MSG, 'button.value': '' });
    expect(r.ok).toBe(true);
    expect(made.calls[0].ref).toEqual({ channelId: CHANNEL, messageId: BUTTON_MSG });
    expect(r.log).toContain(link(BUTTON_MSG));
  });

  it('refuses a message in another server, and text that is not a message', async () => {
    const away = await run(plugin([{ type: 'deleteMessage', target: link(SENT, CHANNEL, OTHER) }]), host());
    expect(away.ok).toBe(false);
    expect(away.error).toContain('another server');
    const junk = await run(plugin([{ type: 'setTemp', name: 'x', value: 'soon' }, { type: 'editMessage', target: '{temp.x}', content: 'y' }]), host());
    expect(junk.ok).toBe(false);
    expect(junk.error).toContain('"soon" is not a message link');
  });
});

describe('checking message blocks', () => {
  it('flags a missing or wrong message, a bad name, and this message where there is none', () => {
    const r = validatePlugin({
      id: 'x', name: 'X', variables: [],
      triggers: [{
        id: 'go', type: 'slashCommand', name: 'go', description: 'Go',
        actions: [
          { type: 'editMessage', target: '', content: 'a' },
          { type: 'deleteMessage', target: 'the poll' },
          { type: 'removeButtons', target: '{message.link}' },
          { type: 'sendMessage', channelId: '{channel.id}', content: 'b', keepAs: '9lives' },
          { type: 'reply', ephemeral: true, content: 'c', keepAs: 'c' },
        ],
      }],
    });
    const errors = r.errors.map(e => `${e.path}: ${e.message}`);
    expect(errors.some(e => e.startsWith('triggers[0].actions[0].target: Pick a message'))).toBe(true);
    expect(errors.some(e => e.startsWith('triggers[0].actions[1].target: "the poll" is not a message link'))).toBe(true);
    expect(errors.some(e => e.startsWith('triggers[0]: This trigger has no message of its own'))).toBe(true);
    expect(errors.some(e => e.startsWith('triggers[0].actions[3].keepAs'))).toBe(true);
    expect(r.warnings.some(w => w.path === 'triggers[0].actions[4].keepAs')).toBe(true);
  });

  it('lets a button use the message it is on, and a redraw change nothing', async () => {
    const r = validatePlugin({ id: 'x', name: 'X', variables: [], triggers: [{ id: 'b', type: 'button', buttonId: 'b', actions: [{ type: 'editMessage', target: '{message.link}', content: 'ok' }] }] });
    expect(r.errors).toEqual([]);
    const made = host();
    await runTrigger({ plugin: r.plugin, trigger: r.plugin.triggers[0], data: { ...data, 'message.id': BUTTON_MSG }, userId: USER, redraw: true }, made.h);
    expect(made.calls).toEqual([]);
  });
});

describe('the poll template', () => {
  it('posts a poll, counts votes once each in its message, and closes it', async () => {
    const tpl = getCatalog().templates.find(t => t.key === 'poll')!;
    const checked = validatePlugin(JSON.parse(JSON.stringify(tpl.plugin)));
    expect(checked.errors).toEqual([]);
    expect(checked.warnings).toEqual([]);
    const p = checked.plugin;
    const made = host();
    const cmd = p.triggers.find(t => t.id === 'poll-cmd')!;
    const started = await runTrigger({ plugin: p, trigger: cmd, data: { ...data, 'option.question': 'Pizza?', 'option.minutes': '30' }, userId: USER }, made.h);
    expect(started.ok).toBe(true);
    expect(made.replies[0].content).toContain('**Pizza?**');
    const poll = made.items.get('polls')![0];
    expect(poll.values.post).toBe(link('900000000000000000'));
    expect(made.plans[0]).toMatchObject({ timerId: 'close', value: '1', at: (1_797_600_000 + 1800) * 1000 });

    const yes = p.triggers.find(t => t.id === 'yes-btn')!;
    const press = (who: string) => runTrigger({ plugin: p, trigger: yes, data: { ...data, 'user.id': who, 'button.value': '1', 'message.id': '900000000000000000' }, userId: who }, made.h);
    await press(USER);
    expect(made.calls[0]).toMatchObject({ kind: 'edit', ref: { channelId: CHANNEL, messageId: '900000000000000000' } });
    expect(made.calls[0].message!.content).toContain('Yes: 1, No: 0');
    await press(USER);
    expect(made.replies[made.replies.length - 1].content).toBe('You already voted in this poll.');
    await press(OTHER);
    expect(made.calls[made.calls.length - 1].message!.content).toContain('Yes: 2, No: 0');

    const close = p.triggers.find(t => t.id === 'close-time')!;
    const closed = await runTrigger({ plugin: p, trigger: close, data: { ...data, 'timer.value': '1' }, userId: USER }, made.h);
    expect(closed.ok).toBe(true);
    const last = made.calls.slice(-2);
    expect(last.map(c => c.kind)).toEqual(['edit', 'replyTo']);
    expect(last[0].message!.content).toContain('This poll is closed.');
    expect(last[0].message!.rows ?? []).toEqual([]);
    expect(last[1].message!.content).toBe('The poll is closed: 2 yes and 0 no.');
  });

  it('takes the Catch button off when the fish gets away', async () => {
    const tpl = getCatalog().templates.find(t => t.key === 'reminders')!;
    const p = validatePlugin(JSON.parse(JSON.stringify(tpl.plugin))).plugin;
    const made = host();
    await runTrigger({ plugin: p, trigger: p.triggers.find(t => t.id === 'fish-cmd')!, data, userId: USER }, made.h);
    expect(made.plans[0]).toMatchObject({ timerId: 'escaped', value: link('900000000000000000') });
    await runTrigger({ plugin: p, trigger: p.triggers.find(t => t.id === 'escaped-time')!, data: { ...data, 'timer.value': made.plans[0].value }, userId: USER }, made.h);
    expect(made.calls.map(c => c.kind)).toEqual(['removeButtons', 'replyTo']);
  });
});

describe('the Discord side of changing messages', () => {
  it('keeps text and pictures when it takes the buttons off a modern message', () => {
    const json = [
      { type: 10, content: 'Hello' },
      { type: 1, components: [{ type: 2, label: 'Go' }] },
      { type: 9, components: [{ type: 10, content: 'Row' }], accessory: { type: 2, label: 'Open' } },
      { type: 9, components: [{ type: 10, content: 'Pic' }], accessory: { type: 11, media: { url: 'x' } } },
      { type: 17, components: [{ type: 10, content: 'Inside' }, { type: 1, components: [] }] },
    ];
    expect(withoutButtons(json)).toEqual([
      { type: 10, content: 'Hello' },
      { type: 10, content: 'Row' },
      { type: 9, components: [{ type: 10, content: 'Pic' }], accessory: { type: 11, media: { url: 'x' } } },
      { type: 17, components: [{ type: 10, content: 'Inside' }] },
    ]);
  });

  it('clears what a classic edit leaves out', () => {
    expect(editPayload({ content: 'New' })).toEqual({ content: 'New', embeds: [], components: [], allowedMentions: undefined });
  });
});
