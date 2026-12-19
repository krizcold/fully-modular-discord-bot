import { describe, expect, it } from 'vitest';

import { RunHost, runTrigger } from '../../src/bot/modules/plugin-runtime/engine/executor';
import { readDuration } from '../../src/bot/modules/plugin-runtime/engine/time';
import { OutMessage } from '../../src/bot/modules/plugin-runtime/engine/types';
import { validatePlugin } from '../../src/bot/modules/plugin-runtime/engine/validate';
import { emojiReader, toPayload } from '../../src/bot/modules/plugin-runtime/runtime/discordHost';

// Emoji on buttons and menu choices, read by the bot's shared emoji reader, and lengths of time read
// by the bot's shared duration reader.

const USER = '444444444444444444';
const client = { emojis: { cache: new Map() } } as any;

function plugin(actions: unknown[]) {
  const r = validatePlugin({
    formatVersion: 1, id: 'emoji', name: 'Emoji', description: '', enabled: true, variables: [],
    triggers: [
      { id: 'cmd', type: 'slashCommand', name: 'party', description: 'Party', actions },
      { id: 'b', type: 'button', buttonId: 'go', actions: [{ type: 'reply', content: 'ok' }] },
      { id: 'm', type: 'menu', menuId: 'pick', actions: [{ type: 'reply', content: 'ok' }] },
    ],
  });
  expect(r.errors).toEqual([]);
  return r.plugin;
}

async function run(actions: unknown[]): Promise<OutMessage> {
  const p = plugin(actions);
  const replies: OutMessage[] = [];
  const host = {
    reply: async (m: OutMessage) => { replies.push(m); return true; },
    send: async () => {}, dm: async () => {}, addRole: async () => {}, removeRole: async () => {},
    hasRole: async () => false, getVar: async () => 0, updateVar: async () => 0, sleep: async () => {},
  } as unknown as RunHost;
  await runTrigger({ plugin: p, trigger: p.triggers[0], data: { 'user.id': USER }, userId: USER }, host);
  return replies[0];
}

describe('emoji on buttons and menu choices', () => {
  it('keeps the emoji through the editor and the run', async () => {
    const out = await run([{
      type: 'reply', content: 'Pick',
      rows: [
        { buttons: [{ label: 'Go', style: 'primary', buttonId: 'go', emoji: ' :tada: ' }] },
        { menu: { menuId: 'pick', choices: [{ label: 'Red', value: 'red', emoji: '\ud83d\udd34' }, { label: 'Blue', value: 'blue' }] } },
      ],
    }]);
    expect(out.rows![0].buttons![0].emoji).toBe(':tada:');
    expect(out.rows![1].menu!.choices.map(c => c.emoji)).toEqual(['\ud83d\udd34', undefined]);
  });

  it('refuses an emoji field that is too long', () => {
    const r = validatePlugin({
      formatVersion: 1, id: 'emoji', name: 'Emoji', description: '', enabled: true, variables: [],
      triggers: [{ id: 'cmd', type: 'slashCommand', name: 'party', description: 'Party', actions: [{ type: 'reply', content: 'x', rows: [{ buttons: [{ label: 'Go', style: 'link', url: 'https://example.com', emoji: 'x'.repeat(65) }] }] }] }],
    });
    expect(r.errors.map(e => e.path)).toContain('triggers[0].actions[0].rows[0].buttons[0].emoji');
  });

  it('shows only emojis Discord takes', () => {
    const read = emojiReader(client, null);
    expect(read('\ud83c\udf89')).toBe('\ud83c\udf89');
    expect(read(':tada:')).toBe('\ud83c\udf89');
    expect(read('\u2764\ufe0f')).toBe('\u2764\ufe0f');
    expect(read('1\ufe0f\u20e3')).toBe('1\ufe0f\u20e3');
    expect(read('hello world')).toBeUndefined();
    expect(read('nosuchemojiname')).toBeUndefined();
  });

  it('puts a readable emoji on the button and leaves off one that is not', () => {
    const payload: any = toPayload(client, null, {
      rows: [{ buttons: [
        { label: 'Party', style: 'primary', customId: 'a', emoji: ':tada:' },
        { label: 'Word', style: 'primary', customId: 'b', emoji: 'not an emoji' },
      ] }],
    } as OutMessage);
    const [party, word] = payload.components[0].toJSON().components;
    expect(party.emoji).toEqual({ name: '\ud83c\udf89', animated: false });
    expect(word.emoji).toBeUndefined();
  });
});

describe('lengths of time', () => {
  it('reads what every module reads', () => {
    expect(readDuration('90s')).toBe(90);
    expect(readDuration('1.5h')).toBe(5400);
    expect(readDuration('1h 30m')).toBe(5400);
    expect(readDuration('2 hours and 5 minutes')).toBe(7500);
    expect(readDuration('10')).toBe(600);
    expect(readDuration('1w')).toBe(604800);
  });

  it('refuses what the shared reader refuses', () => {
    expect(readDuration('')).toBeNull();
    expect(readDuration('soon')).toBeNull();
    expect(readDuration('5M')).toBeNull();
    expect(readDuration('1h 1h')).toBeNull();
    expect(readDuration('1,000s')).toBeNull();
  });
});
