import { describe, expect, it, vi } from 'vitest';

vi.mock('../../src/bot/modules/plugin-runtime/runtime/store', () => ({}));
vi.mock('../../src/bot/internalSetup/utils/emojiHandler', () => ({ resolveEmojisInText: (s: string) => s }));

import { MessageFlags } from 'discord.js';
import { getCatalog } from '../../src/bot/modules/plugin-runtime/engine/catalog';
import { buttonCustomId, RunHost, runTrigger } from '../../src/bot/modules/plugin-runtime/engine/executor';
import { LIMITS } from '../../src/bot/modules/plugin-runtime/engine/limits';
import { countComponents } from '../../src/bot/modules/plugin-runtime/engine/message';
import { OutMessage, PluginDef } from '../../src/bot/modules/plugin-runtime/engine/types';
import { validatePlugin } from '../../src/bot/modules/plugin-runtime/engine/validate';
import { toPayload } from '../../src/bot/modules/plugin-runtime/runtime/discordHost';

// Messages: rows of buttons and menus, several embeds with every embed part, and the modern layout.

function host() {
  const replies: OutMessage[] = [];
  const dms: OutMessage[] = [];
  const h: RunHost = {
    reply: async m => { replies.push(m); return true; },
    send: async () => {},
    dm: async (_u, m) => { dms.push(m); },
    addRole: async () => {},
    removeRole: async () => {},
    hasRole: async () => false,
    getVar: async def => def.default,
    updateVar: async (def, _u, change) => change(def.default),
    sleep: async () => {},
  };
  return { h, replies, dms };
}

function plugin(block: Record<string, unknown>): any {
  return {
    formatVersion: 1, id: 'msgs', name: 'Messages', description: '', enabled: true, variables: [],
    triggers: [
      { id: 'cmd', type: 'slashCommand', name: 'show', description: 'Show it', options: [], actions: [{ type: 'reply', ...block }] },
      { id: 'btn', type: 'button', buttonId: 'pick', actions: [{ type: 'reply', content: '{button.value}' }] },
      { id: 'menu', type: 'menu', menuId: 'colors', actions: [{ type: 'reply', content: '{menu.value}' }] },
    ],
  };
}

const button = (value: string, label = value) => ({ label, style: 'primary', buttonId: 'pick', value });
const menu = { menuId: 'colors', choices: [{ label: 'Red', value: 'red' }, { label: 'Blue', value: 'blue' }] };

async function run(raw: any) {
  const result = validatePlugin(raw);
  const { h, replies, dms } = host();
  const out = await runTrigger({ plugin: result.plugin as PluginDef, trigger: result.plugin.triggers[0], data: { 'user.name': 'Maya', 'user.id': '1' }, userId: '1' } as any, h);
  return { result, out, replies, dms };
}

describe('plugin messages', () => {
  it('reads the older single embed, button list and menu as embeds and rows', () => {
    const result = validatePlugin(plugin({ content: 'Hi', embed: { title: 'T' }, buttons: [button('a')], menu }));
    expect(result.errors).toEqual([]);
    const block = result.plugin.triggers[0].actions![0] as any;
    expect(block.embeds).toEqual([{ title: 'T' }]);
    expect(block.rows).toEqual([{ buttons: [button('a')] }, { menu: { ...menu, placeholder: undefined, maxPick: 1, choices: menu.choices.map(c => ({ ...c, description: undefined })) } }]);
    expect(block.embed).toBeUndefined();
    expect(block.buttons).toBeUndefined();
    expect(block.menu).toBeUndefined();
  });

  it('sends up to five rows, each with its own buttons or a menu', async () => {
    const rows = [
      { buttons: [button('a'), button('b'), button('c'), button('d'), button('e')] },
      { buttons: [button('f')] },
      { menu },
    ];
    const { result, replies } = await run(plugin({ content: 'Pick', rows }));
    expect(result.errors).toEqual([]);
    expect(replies[0].rows!.map(r => (r.menu ? 'menu' : r.buttons!.length))).toEqual([5, 1, 'menu']);
    expect(replies[0].rows![1].buttons![0].customId).toBe(buttonCustomId('msgs', 'pick', 'f'));
  });

  it('refuses a sixth row, a sixth button in a row and two identical buttons', () => {
    const six = Array.from({ length: 6 }, (_, i) => ({ buttons: [button(`r${i}`)] }));
    expect(validatePlugin(plugin({ content: 'x', rows: six })).errors.map(e => e.message)).toContain(`At most ${LIMITS.rowsMax} rows under a message`);
    const wide = [{ buttons: ['a', 'b', 'c', 'd', 'e', 'f'].map(v => button(v)) }];
    expect(validatePlugin(plugin({ content: 'x', rows: wide })).errors.map(e => e.message)).toContain(`At most ${LIMITS.buttonsMax} buttons in a row`);
    const twins = [{ buttons: [button('same', 'One')] }, { buttons: [button('same', 'Two')] }];
    expect(validatePlugin(plugin({ content: 'x', rows: twins })).errors[0].message).toMatch(/carry the same value/);
  });

  it('renders every part of an embed, and up to ten embeds', async () => {
    const full = {
      title: 'Hello {user.name}', url: 'https://example.com', description: 'Body', color: '#ff0000',
      author: 'Team', authorIconUrl: 'https://example.com/a.png', thumbnailUrl: 'https://example.com/t.png', imageUrl: 'https://example.com/i.png',
      footer: 'Foot', footerIconUrl: 'https://example.com/f.png', timestamp: true,
      fields: [{ name: 'One', value: '1', inline: true }, { name: 'Two', value: '2' }],
    };
    const { result, replies } = await run(plugin({ embeds: [full, { description: 'Second' }] }));
    expect(result.errors).toEqual([]);
    const [e1, e2] = replies[0].embeds!;
    expect(e1).toEqual({
      title: 'Hello Maya', url: 'https://example.com', description: 'Body', color: 0xff0000,
      author: { name: 'Team', iconUrl: 'https://example.com/a.png', url: undefined },
      thumbnailUrl: 'https://example.com/t.png', imageUrl: 'https://example.com/i.png',
      footer: { text: 'Foot', iconUrl: 'https://example.com/f.png' }, timestamp: true,
      fields: [{ name: 'One', value: '1', inline: true }, { name: 'Two', value: '2', inline: false }],
    });
    expect(e2.description).toBe('Second');
    const eleven = Array.from({ length: 11 }, (_, i) => ({ title: `E${i}` }));
    expect(validatePlugin(plugin({ embeds: eleven })).errors.map(e => e.message)).toContain(`At most ${LIMITS.embedsMax} embeds in a message`);
    const long = Array.from({ length: 2 }, () => ({ description: 'x'.repeat(3500) }));
    expect(validatePlugin(plugin({ embeds: long })).errors[0].message).toMatch(/Discord allows 6000 across a message/);
  });

  it('builds the modern layout: boxes, sections, a gallery and rows', async () => {
    const parts = [
      { type: 'text', content: '# Hi {user.name}' },
      { type: 'container', color: '#00ff00', parts: [
        { type: 'section', content: 'With a picture', thumbnailUrl: 'https://example.com/t.png' },
        { type: 'section', content: 'With a button', button: button('s') },
        { type: 'section', content: 'With nothing beside it' },
        { type: 'separator', large: true },
        { type: 'gallery', images: [{ url: 'https://example.com/1.png' }, { url: 'https://example.com/2.png', description: 'Two' }] },
      ] },
      { type: 'row', buttons: [button('r')] },
    ];
    const { result, replies } = await run(plugin({ layout: 'modern', parts }));
    expect(result.errors).toEqual([]);
    const out = replies[0];
    expect(out.content).toBeUndefined();
    expect(out.parts!.map(p => p.type)).toEqual(['text', 'container', 'row']);
    const box = out.parts![1] as any;
    expect(box.color).toBe(0x00ff00);
    expect(box.parts.map((p: any) => p.type)).toEqual(['section', 'section', 'text', 'separator', 'gallery']);
    expect(box.parts[1].button.customId).toBe(buttonCustomId('msgs', 'pick', 's'));
    expect(box.parts[3]).toEqual({ type: 'separator', divider: true, large: true });

    const payload = toPayload({} as any, null, out) as any;
    expect(payload.flags).toBe(MessageFlags.IsComponentsV2);
    expect(payload.content).toBeUndefined();
    expect(payload.components.map((c: any) => c.toJSON().type)).toEqual([10, 17, 1]);
  });

  it('holds the modern layout to Discord limits', () => {
    const nested = [{ type: 'container', parts: [{ type: 'container', parts: [{ type: 'text', content: 'x' }] }] }];
    expect(validatePlugin(plugin({ layout: 'modern', parts: nested })).errors.map(e => e.message)).toContain('A box cannot hold another box');
    const many = Array.from({ length: 41 }, () => ({ type: 'text', content: 'x' }));
    expect(countComponents(many as any)).toBe(41);
    expect(validatePlugin(plugin({ layout: 'modern', parts: many })).errors[0].message).toBe('This message uses 41 pieces; Discord allows 40');
    const wordy = [{ type: 'text', content: 'x'.repeat(4001) }];
    expect(validatePlugin(plugin({ layout: 'modern', parts: wordy })).errors[0].message).toMatch(/4001 characters of text/);
    expect(validatePlugin(plugin({ layout: 'modern', parts: [] })).errors[0].message).toMatch(/The message is empty/);
  });

  it('leaves only link buttons on a DM, in both layouts', () => {
    const classic = toPayload({} as any, null, { content: 'x', rows: [{ buttons: [{ label: 'A', style: 'primary', customId: 'c' }, { label: 'L', style: 'link', url: 'https://example.com' }] }, { menu: { customId: 'm', choices: [{ label: 'a', value: 'a' }], maxPick: 1 } }] }, { dm: true }) as any;
    expect(classic.components.length).toBe(1);
    expect(classic.components[0].toJSON().components.map((c: any) => c.label)).toEqual(['L']);
    const modern = toPayload({} as any, null, { parts: [{ type: 'section', content: 'Hi', button: { label: 'A', style: 'primary', customId: 'c' } }] }, { dm: true }) as any;
    expect(modern.components[0].toJSON().type).toBe(10);
  });

  it('keeps every template valid in the new format', () => {
    for (const t of getCatalog().templates.filter(x => x.key !== 'blank')) {
      const result = validatePlugin(t.plugin);
      expect(result.errors, t.key).toEqual([]);
    }
  });
});
