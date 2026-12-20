import { describe, expect, it } from 'vitest';

import { formCustomId, menuCustomId, parseButtonCustomId, parseLocalCustomId, RunHost, runTrigger } from '../../src/bot/modules/plugin-runtime/engine/executor';
import { FORM_PREFIX, MENU_PREFIX } from '../../src/bot/modules/plugin-runtime/engine/limits';
import { OutForm, OutMessage, PluginDef, Trigger } from '../../src/bot/modules/plugin-runtime/engine/types';
import { validatePlugin } from '../../src/bot/modules/plugin-runtime/engine/validate';

// Plugin dropdown menus and forms: checked by validatePlugin, rendered by runTrigger.

function host(canOpenForm = true) {
  const replies: OutMessage[] = [];
  const forms: OutForm[] = [];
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
    showForm: async f => { forms.push(f); return canOpenForm; },
  };
  return { h, replies, forms };
}

const base = (triggers: unknown[]) => ({ formatVersion: 1, id: 'demo', name: 'Demo', description: '', enabled: true, variables: [], triggers });

const feedbackForm = {
  id: 'fb-form', type: 'form', formId: 'feedback', title: 'Feedback about {server.name}',
  fields: [
    { id: 'topic', label: 'Topic', style: 'short', placeholder: 'What is it about?' },
    { id: 'details', label: 'Details', style: 'paragraph', required: false, minLength: 5, maxLength: 500 },
  ],
  actions: [{ type: 'reply', content: 'Got {form.topic}' }],
};

const ok = (input: unknown): PluginDef => {
  const r = validatePlugin(input);
  if (!r.ok) throw new Error(JSON.stringify(r.errors));
  return r.plugin;
};

const run = (p: PluginDef, id: string, h: RunHost, data: Record<string, string> = {}) =>
  runTrigger({ plugin: p, trigger: p.triggers.find(t => t.id === id) as Trigger, data, userId: '111' }, h);

describe('plugin forms', () => {
  it('opens a form with rendered title and fields, then runs its trigger with the answers', async () => {
    const p = ok(base([{ id: 'cmd', type: 'slashCommand', name: 'fb', description: 'Feedback', actions: [{ type: 'showForm', formId: 'feedback' }] }, feedbackForm]));
    const { h, forms, replies } = host();
    const r = await run(p, 'cmd', h, { 'server.name': 'Cookie Club' });
    expect(r.ok).toBe(true);
    expect(forms).toHaveLength(1);
    expect(forms[0].customId).toBe(formCustomId('demo', 'feedback'));
    expect(forms[0].title).toBe('Feedback about Cookie Club');
    expect(forms[0].fields.map(f => [f.id, f.style, f.required])).toEqual([['topic', 'short', true], ['details', 'paragraph', false]]);
    expect(forms[0].fields[1]).toMatchObject({ minLength: 5, maxLength: 500 });

    const sent = await run(p, 'fb-form', h, { 'form.topic': 'Emoji' });
    expect(sent.ok).toBe(true);
    expect(replies[0].content).toBe('Got Emoji');
  });

  it('fails the run with a clear reason when Discord would refuse the form', async () => {
    const p = ok(base([{ id: 'cmd', type: 'slashCommand', name: 'fb', description: 'Feedback', actions: [{ type: 'showForm', formId: 'feedback' }] }, feedbackForm]));
    const r = await run(p, 'cmd', host(false).h);
    expect(r.ok).toBe(false);
    expect(r.error).toMatch(/first answer/);
  });

  it('refuses forms that Discord or the runtime cannot handle', () => {
    const r = validatePlugin(base([
      { id: 'join', type: 'memberJoin', actions: [{ type: 'showForm', formId: 'feedback' }] },
      { id: 'cmd', type: 'slashCommand', name: 'x', description: 'x', actions: [{ type: 'showForm', formId: 'missing' }] },
      { ...feedbackForm, actions: [{ type: 'showForm', formId: 'feedback' }] },
      { id: 'big', type: 'form', formId: 'big', title: 'Big', fields: [1, 2, 3, 4, 5, 6].map(i => ({ id: `f${i}`, label: `F${i}` })), actions: [] },
      { id: 'dupe', type: 'form', formId: 'big', title: '', fields: [], actions: [] },
    ]));
    const messages = r.errors.map(e => e.message);
    expect(messages).toContain('Only a command, button, menu or panel button can open a form');
    expect(messages).toContain('Form "missing" is not defined; add a "Form submitted" trigger for it');
    expect(messages).toContain('A form cannot open another form');
    expect(messages).toContain('Discord allows at most 5 fields in a form');
    expect(messages).toContain('Two forms share a name');
    expect(messages).toContain('Give the form a title');
    expect(messages).toContain('A form needs at least one field');
  });

  it('warns when a form comes after a reply', () => {
    const r = validatePlugin(base([
      { id: 'cmd', type: 'slashCommand', name: 'x', description: 'x', actions: [{ type: 'reply', content: 'hi' }, { type: 'showForm', formId: 'feedback' }] },
      feedbackForm,
    ]));
    expect(r.ok).toBe(true);
    expect(r.warnings.map(w => w.message)).toContain('Open a form must come before any Reply or Wait, or Discord will refuse it');
  });
});

describe('plugin dropdown menus', () => {
  const menuPlugin = (choices: unknown[], extra: Record<string, unknown> = {}) => base([
    {
      id: 'cmd', type: 'slashCommand', name: 'pick', description: 'Pick',
      actions: [{ type: 'reply', content: 'Pick one', menu: { menuId: 'colors', placeholder: 'Pick for {user.name}', choices, ...extra } }],
    },
    { id: 'pick', type: 'menu', menuId: 'colors', actions: [{ type: 'reply', content: 'You picked {menu.label} ({menu.value})' }] },
  ]);

  it('renders the menu with its custom id, choices and pick count', async () => {
    const p = ok(menuPlugin([{ label: 'Red', value: 'red' }, { label: 'Blue', value: 'blue', description: 'Calm' }, { label: 'Same as label' }], { maxPick: 9 }));
    const { h, replies } = host();
    await run(p, 'cmd', h, { 'user.name': 'Maya' });
    const menu = replies[0].rows![0].menu!;
    expect(menu.customId).toBe(menuCustomId('demo', 'colors'));
    expect(menu.placeholder).toBe('Pick for Maya');
    expect(menu.choices).toEqual([
      { label: 'Red', value: 'red', description: undefined },
      { label: 'Blue', value: 'blue', description: 'Calm' },
      { label: 'Same as label', value: 'Same as label', description: undefined },
    ]);
    expect(menu.maxPick).toBe(3);

    await run(p, 'pick', h, { 'menu.value': 'red', 'menu.label': 'Red' });
    expect(replies[1].content).toBe('You picked Red (red)');
  });

  it('checks choices and warns about a menu nothing listens to', () => {
    const empty = validatePlugin(menuPlugin([]));
    expect(empty.errors.map(e => e.message)).toContain('A menu needs at least one choice');
    const dupes = validatePlugin(menuPlugin([{ label: 'A', value: 'x' }, { label: 'B', value: 'x' }]));
    expect(dupes.errors.map(e => e.message)).toContain('Two menu choices share a value');
    const tooMany = validatePlugin(menuPlugin(Array.from({ length: 26 }, (_, i) => ({ label: `C${i}` }))));
    expect(tooMany.errors.map(e => e.message)).toContain('At most 25 choices in a menu');

    const lonely = validatePlugin(base([{ id: 'cmd', type: 'slashCommand', name: 'pick', description: 'Pick', actions: [{ type: 'reply', content: 'x', menu: { menuId: 'nobody', choices: [{ label: 'A' }] } }] }]));
    expect(lonely.ok).toBe(true);
    expect(lonely.warnings.map(w => w.message)).toContain('Menu "nobody" has no menu trigger, so picking a choice does nothing');
  });
});

describe('custom ids', () => {
  it('keeps button, menu and form ids apart and under Discord\'s 100 characters', () => {
    const id = 'a'.repeat(32);
    expect(menuCustomId(id, id).length).toBeLessThanOrEqual(100);
    expect(formCustomId(id, id).length).toBeLessThanOrEqual(100);
    expect(parseLocalCustomId(menuCustomId('demo', 'colors'), MENU_PREFIX)).toEqual({ pluginId: 'demo', localId: 'colors' });
    expect(parseLocalCustomId(formCustomId('demo', 'feedback'), FORM_PREFIX)).toEqual({ pluginId: 'demo', localId: 'feedback' });
    expect(parseLocalCustomId(menuCustomId('demo', 'colors'), FORM_PREFIX)).toBeNull();
    expect(parseButtonCustomId(menuCustomId('demo', 'colors'))).toBeNull();
    expect(parseButtonCustomId(formCustomId('demo', 'feedback'))).toBeNull();
  });
});
