import { describe, expect, it } from 'vitest';

import { getCatalog } from '../../src/bot/modules/plugin-runtime/engine/catalog';
import { RunHost, runTrigger } from '../../src/bot/modules/plugin-runtime/engine/executor';
import { calculate, formatNumber, joinText, readNumber } from '../../src/bot/modules/plugin-runtime/engine/math';
import { OutMessage, PluginDef } from '../../src/bot/modules/plugin-runtime/engine/types';
import { validatePlugin } from '../../src/bot/modules/plugin-runtime/engine/validate';

const USER = '444444444444444444';
const data = { user: `<@${USER}>`, 'user.id': USER };

function host() {
  const replies: OutMessage[] = [];
  const h: RunHost = {
    reply: async m => { replies.push(m); return true; },
    send: async () => {},
    dm: async () => {},
    addRole: async () => {},
    removeRole: async () => {},
    hasRole: async () => false,
    getVar: async () => 0,
    updateVar: async () => 0,
    sleep: async () => {},
  };
  return { h, replies };
}

function plugin(actions: unknown[]): PluginDef {
  const result = validatePlugin({ id: 'calc', name: 'Calc', variables: [], triggers: [{ id: 'go', type: 'slashCommand', name: 'go', description: 'Go', actions }] });
  expect(result.errors).toEqual([]);
  return result.plugin;
}

async function run(actions: unknown[], extra: Record<string, string> = {}) {
  const p = plugin(actions);
  const { h, replies } = host();
  const result = await runTrigger({ plugin: p, trigger: p.triggers[0], data: { ...data, ...extra }, userId: USER }, h);
  return { result, text: replies.map(r => r.content ?? '').join('|') };
}

describe('Calculate', () => {
  it('reads numbers and prints results without float noise', () => {
    expect(readNumber(' 12 ')).toBe(12);
    expect(readNumber('1,234.5')).toBe(1234.5);
    expect(readNumber('-.5')).toBe(-0.5);
    expect(readNumber('12 apples')).toBeNull();
    expect(readNumber('')).toBeNull();
    expect(formatNumber(0.1 + 0.2)).toBe('0.3');
    expect(formatNumber(4.5, 2)).toBe('4.50');
    expect(formatNumber(-0)).toBe('0');
  });

  it('works out every operation', () => {
    const v = (op: Parameters<typeof calculate>[0], a: string, b = '', d?: number) => calculate(op, a, b, d, () => 0.5).value;
    expect(v('add', '2', '3')).toBe('5');
    expect(v('subtract', '2', '3')).toBe('-1');
    expect(v('multiply', '2.5', '4')).toBe('10');
    expect(v('divide', '10', '4')).toBe('2.5');
    expect(v('divide', '10', '3', 2)).toBe('3.33');
    expect(v('remainder', '10', '4')).toBe('2');
    expect(v('power', '2', '10')).toBe('1024');
    expect(v('min', '7', '3')).toBe('3');
    expect(v('max', '7', '3')).toBe('7');
    expect(v('random', '1', '6')).toBe('4');
    expect(v('random', '6', '1')).toBe('4');
    expect(v('round', '2.456', '', 1)).toBe('2.5');
    expect(v('round', '2.5')).toBe('3');
    expect(v('floor', '2.9')).toBe('2');
    expect(v('ceil', '2.1')).toBe('3');
    expect(v('abs', '-4')).toBe('4');
  });

  it('notes text that is not a number and gives no number for a division by 0', () => {
    expect(calculate('add', 'apples', '2')).toEqual({ value: '2', note: '"apples" is not a number, so 0 was used' });
    expect(calculate('divide', '2', '0').value).toBe('');
    expect(calculate('power', '10', '999').value).toBe('');
  });

  it('checks fixed numbers when the plugin is saved', () => {
    const result = validatePlugin({
      id: 'calc', name: 'Calc', variables: [], triggers: [{
        id: 'go', type: 'slashCommand', name: 'go', description: 'Go', actions: [
          { type: 'math', name: 'a', left: 'ten', op: 'add', right: '1' },
          { type: 'math', name: 'b', left: '1', op: 'divide', right: '0' },
          { type: 'math', name: 'c', left: '1', op: 'add' },
          { type: 'math', name: 'd', left: '1', op: 'round', decimals: 9 },
          { type: 'repeat', times: '500', then: [{ type: 'log', text: 'x' }] },
          { type: 'repeat', times: '{option.n}', then: [] },
        ],
      }],
    });
    const messages = result.errors.map(e => e.message);
    expect(messages).toContain('"ten" is not a number');
    expect(messages).toContain('Dividing by 0 gives no number');
    expect(messages).toContain('Give the second number (a number or a value)');
    expect(messages).toContain('Decimals must be 0 to 6');
    expect(messages).toContain('Repeat 1 to 50 times');
    expect(result.warnings.map(w => w.message)).toContain('Repeat has no blocks to run; add some under Each time');
  });

  it('keeps its result for later blocks', async () => {
    const { text } = await run([
      { type: 'math', name: 'half', left: '{option.n}', op: 'divide', right: '2' },
      { type: 'reply', content: 'Half is {temp.half}' },
    ], { 'option.n': '9' });
    expect(text).toBe('Half is 4.5');
  });
});

describe('Repeat and Add to a text', () => {
  it('runs its blocks the number of times, with the time number, and builds a text', async () => {
    const { text } = await run([
      { type: 'repeat', times: '3', then: [{ type: 'addText', name: 'line', value: '{loop.number}/{loop.count}', separator: 'comma' }] },
      { type: 'reply', content: '{temp.line}' },
    ]);
    expect(text).toBe('1/3, 2/3, 3/3');
  });

  it('builds a bar with no separator and nests, keeping the outer time number', async () => {
    const { text } = await run([
      {
        type: 'repeat', times: '2', then: [
          { type: 'setTemp', name: 'bar', value: '' },
          { type: 'repeat', times: '{loop.number}', then: [{ type: 'addText', name: 'bar', value: '#', separator: 'none' }] },
          { type: 'addText', name: 'rows', value: '{loop.number} {temp.bar}', separator: 'line' },
        ],
      },
      { type: 'reply', content: '{temp.rows}' },
    ]);
    expect(text).toBe('1 #\n2 ##');
  });

  it('stops at the most times allowed and notes it', async () => {
    const { result, text } = await run([
      { type: 'repeat', times: '{option.n}', then: [{ type: 'math', name: 'n2', left: '{loop.number}', op: 'add', right: '0' }] },
      { type: 'reply', content: '{temp.n2}' },
    ], { 'option.n': '80' });
    expect(text).toBe('50');
    expect(result.log).toContain('Repeat ran 50 times, the most it may, not 80');
  });

  it('runs nothing for 0 or text that is not a number', async () => {
    const { text } = await run([
      { type: 'setTemp', name: 'x', value: '' },
      { type: 'repeat', times: '{option.n}', then: [{ type: 'addText', name: 'x', value: 'a', separator: 'none' }] },
      { type: 'reply', content: '[{temp.x}]' },
    ], { 'option.n': 'lots' });
    expect(text).toBe('[]');
  });

  it('joins pieces only between them', () => {
    expect(joinText('', 'a', 'line')).toBe('a');
    expect(joinText('a', 'b', 'line')).toBe('a\nb');
    expect(joinText('a', '', 'comma')).toBe('a');
    expect(joinText('a', 'b', 'space')).toBe('a b');
  });
});

describe('the Dice roller template', () => {
  it('rolls each die, lists the rolls and adds them up', async () => {
    const t = getCatalog().templates.find(x => x.key === 'dice')!;
    const result = validatePlugin(JSON.parse(JSON.stringify(t.plugin)));
    expect(result.errors).toEqual([]);
    expect(result.warnings).toEqual([]);
    const p = result.plugin;
    const { h, replies } = host();
    const out = await runTrigger({ plugin: p, trigger: p.triggers[0], data: { ...data, 'option.dice': '4', 'option.sides': '6' }, userId: USER }, h);
    expect(out.error).toBeUndefined();
    const m = /rolled 4d6: ((?:\d, ){3}\d)\n\*\*Total: (\d+)\*\*/.exec(replies[0].content ?? '');
    expect(m).not.toBeNull();
    const rolls = m![1].split(', ').map(Number);
    expect(rolls.every(r => r >= 1 && r <= 6)).toBe(true);
    expect(Number(m![2])).toBe(rolls.reduce((a, b) => a + b, 0));
  });
});
