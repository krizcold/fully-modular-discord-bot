import { describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({ files: new Map<string, any>() }));

vi.mock('../../src/bot/modules/plugin-runtime/runtime/store', () => ({ MODULE_NAME: 'plugin-runtime' }));
vi.mock('../../src/bot/internalSetup/utils/dataManager', async importOriginal => ({
  ...(await importOriginal<object>()),
  loadModuleData: (name: string, guild: string, _m: string, fallback: any) => (state.files.has(`${guild}/${name}`) ? JSON.parse(JSON.stringify(state.files.get(`${guild}/${name}`))) : fallback),
  updateModuleData: (name: string, guild: string, _m: string, fallback: any, change: (c: any) => any) => {
    const key = `${guild}/${name}`;
    state.files.set(key, JSON.parse(JSON.stringify(change(state.files.has(key) ? state.files.get(key) : fallback))));
    return { outcome: 'saved' };
  },
}));

import { TEMPLATES } from '../../src/bot/modules/plugin-runtime/engine/catalog';
import { buildForm, DraftHost, RecordHost, RunHost, runTrigger } from '../../src/bot/modules/plugin-runtime/engine/executor';
import { checkAnswers, draftCustomId, formData, problemText, textProblem } from '../../src/bot/modules/plugin-runtime/engine/forms';
import { LIMITS } from '../../src/bot/modules/plugin-runtime/engine/limits';
import { FormAnswers, FormFieldDef, OutMessage, PluginDef, StoredRecord, Trigger } from '../../src/bot/modules/plugin-runtime/engine/types';
import { validatePlugin } from '../../src/bot/modules/plugin-runtime/engine/validate';
import { clearDraft, readDraft, setDraft } from '../../src/bot/modules/plugin-runtime/runtime/drafts';
import { modalJson, readAnswers } from '../../src/bot/modules/plugin-runtime/runtime/forms';

// Form fields beyond typed text, choices from saved lists, answer checks and drafts.

function memoryRecords(): RecordHost & { lists: Map<string, StoredRecord[]> } {
  const lists = new Map<string, StoredRecord[]>();
  let next = 1;
  return {
    lists,
    async list(c) { return [...(lists.get(c) ?? [])]; },
    async add(c, by, values) {
      const r = { id: next++, createdAt: '2026-12-18T00:00:00.000Z', by, values };
      lists.set(c, [...(lists.get(c) ?? []), r]);
      return r;
    },
    async change(c, id, change) {
      const r = (lists.get(c) ?? []).find(x => x.id === id);
      if (!r) return null;
      r.values = change({ ...r.values });
      return r;
    },
    async remove() { return false; },
  };
}

function memoryDrafts(): DraftHost & { kept: Map<string, FormAnswers> } {
  const kept = new Map<string, FormAnswers>();
  return {
    kept,
    async get(f, u) { return kept.get(`${f}/${u}`); },
    async set(f, u, a) { kept.set(`${f}/${u}`, a); },
    async clear(f, u) { kept.delete(`${f}/${u}`); },
  };
}

function host(records = memoryRecords(), drafts: DraftHost | undefined = memoryDrafts()) {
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
    drafts,
  };
  return { h, replies, records, drafts: drafts as ReturnType<typeof memoryDrafts> };
}

const ok = (input: unknown): PluginDef => {
  const r = validatePlugin(input);
  if (!r.ok) throw new Error(JSON.stringify(r.errors));
  return r.plugin;
};

const template = () => ok(JSON.parse(JSON.stringify(TEMPLATES.find(t => t.key === 'event-signup')!.plugin)));
const trig = (p: PluginDef, id: string) => p.triggers.find(t => t.id === id) as Trigger;
const run = (p: PluginDef, id: string, h: RunHost, form?: { answers: FormAnswers; names?: Record<string, string> }) =>
  runTrigger({ plugin: p, trigger: trig(p, id), data: { user: '<@111>', 'user.id': '111' }, userId: '111', form }, h);

async function withEvents(h: ReturnType<typeof host>) {
  await h.records.add('events', '1', { name: 'Board games', seats: 2, taken: 0 });
  await h.records.add('events', '1', { name: 'Movie night', seats: 1, taken: 1 });
}

const base = (triggers: unknown[], collections: unknown[] = []) => ({ formatVersion: 1, id: 'demo', name: 'Demo', description: '', enabled: true, variables: [], collections, triggers });
const formTrigger = (fields: unknown[], actions: unknown[] = [{ type: 'reply', content: 'ok' }]) => ({ id: 'f', type: 'form', formId: 'ask', title: 'Ask', fields, actions });

describe('plugin form fields', () => {
  it('builds round buttons from a saved list, and every other kind of field', async () => {
    const p = template();
    const t = host();
    await withEvents(t);
    const form = await buildForm({ plugin: p, trigger: trig(p, 'join-btn'), data: {}, userId: '111' }, t.h, 'signup');
    expect(form.fields.map(f => f.kind)).toEqual(['radio', 'text', 'user', 'tick']);
    expect(form.fields[0].choices).toEqual([
      { label: 'Board games', value: '1', description: '0 of 2 seats taken' },
      { label: 'Movie night', value: '2', description: '1 of 1 seats taken' },
    ]);
    const json = modalJson(form) as any;
    expect(json.components.map((c: any) => [c.type, c.component?.type ?? c.components[0].type])).toEqual([[18, 21], [1, 4], [18, 5], [18, 23]]);
    expect(json.components[0].component).toMatchObject({ custom_id: 'event', required: true });
    expect(json.components[2]).toMatchObject({ label: 'Coming with a member?', description: 'Pick them so we can seat you together' });
    expect(json.components[2].component).toMatchObject({ min_values: 0, max_values: 1, default_values: [] });
  });

  it('turns round buttons with one choice into a menu, and refuses a field with none', async () => {
    const p = template();
    const t = host();
    await t.records.add('events', '1', { name: 'Only one', seats: 3, taken: 0 });
    const form = await buildForm({ plugin: p, trigger: trig(p, 'join-btn'), data: {}, userId: '111' }, t.h, 'signup');
    expect(form.fields[0].kind).toBe('choice');
    await expect(buildForm({ plugin: p, trigger: trig(p, 'join-btn'), data: {}, userId: '111' }, host().h, 'signup')).rejects.toThrow(/the list "events" is empty/);
  });

  it('runs the blocks with the picked labels, and forgets the draft after', async () => {
    const p = template();
    const t = host();
    await withEvents(t);
    await t.drafts.set('signup', '111', { guests: 'two' });
    const r = await run(p, 'signup-form', t.h, { answers: { event: ['1'], guests: '2', friend: ['222222222222222222'], agree: true } });
    expect(r.ok).toBe(true);
    expect(t.replies[0].content).toBe('You are signed up for **Board games**. See you there, <@111>!');
    expect(t.records.lists.get('signups')![0].values).toMatchObject({ event: 1, guests: 2, friend: '222222222222222222' });
    expect(t.records.lists.get('events')![0].values.taken).toBe(1);
    expect(t.drafts.kept.size).toBe(0);
  });

  it('sends the form back with the bot\'s own checks, keeps the answers and fills them in again', async () => {
    const p = template();
    const t = host();
    await withEvents(t);
    const answers = { event: ['1'], guests: '9', friend: [], agree: false };
    const r = await run(p, 'signup-form', t.h, { answers });
    expect(r.ok).toBe(true);
    expect(t.records.lists.get('signups')).toBeUndefined();
    expect(t.replies[0].ephemeral).toBe(true);
    expect(t.replies[0].content).toBe('Some answers need a change:\n**How many guests are you bringing?**: needs a number from 0 to 3\n**I will follow the event rules**: tick this box to go on');
    expect(t.replies[0].rows![0].buttons![0]).toMatchObject({ label: 'Fix my answers', customId: draftCustomId('events', 'signup') });
    expect(t.drafts.kept.get('signup/111')).toEqual(answers);

    const again = await buildForm({ plugin: p, trigger: trig(p, 'join-btn'), data: {}, userId: '111' }, t.h, 'signup');
    expect(again.fields[0].choices!.find(c => c.value === '1')!.picked).toBe(true);
    expect(again.fields[1].value).toBe('9');
    expect(again.fields[3].ticked).toBe(false);
  });

  it('sends the form back from its blocks when the event is full', async () => {
    const p = template();
    const t = host();
    await withEvents(t);
    await run(p, 'signup-form', t.h, { answers: { event: ['2'], guests: '', friend: [], agree: true } });
    expect(t.replies[0].content).toBe('**Movie night** is full. Please pick another event.');
    expect(t.replies[0].rows![0].buttons![0].label).toBe('Fix my answers');
    expect(t.drafts.kept.get('signup/111')).toMatchObject({ event: ['2'], agree: true });
    expect(t.records.lists.get('events')![1].values.taken).toBe(1);
  });

  it('says so in a panel instead of adding a button', async () => {
    const p = template();
    const t = host();
    await withEvents(t);
    const notes: string[] = [];
    t.h.panel = { page: () => undefined, list: () => undefined, notify: (_k: string, text: string, title?: string) => { notes.push(`${title}|${text}`); }, close: () => undefined } as any;
    await run(p, 'signup-form', t.h, { answers: { event: ['2'], guests: '', friend: [], agree: true } });
    expect(t.replies).toHaveLength(0);
    expect(notes[0]).toBe('Please check your answers|**Movie night** is full. Please pick another event.\nOpen the form again to fix your answers.');
  });

  it('shows buttons from a saved list, with {record.*} set for each and put back after', async () => {
    const p = ok(base([
      { id: 'cmd', type: 'slashCommand', name: 'list', description: 'd', options: [], actions: [
        { type: 'addRecord', collection: 'events', values: { name: 'Kept', seats: '1', taken: '0' } },
        { type: 'reply', content: 'Last added: {record.name}', rows: [
          { listButtons: { collection: 'events', label: '{record.name} ({record.seats})', buttonId: 'join', style: 'success', sort: 'oldest' } },
          { menu: { menuId: 'pick', choices: [{ label: 'None', value: 'none' }], fromList: { collection: 'events', label: '{record.name}', match: [{ field: 'seats', op: 'greaterThan', value: '1' }] } } },
        ] },
        { type: 'reply', content: 'Still: {record.name}' },
      ] },
      { id: 'btn', type: 'button', buttonId: 'join', actions: [{ type: 'reply', content: '{button.value}' }] },
      { id: 'menu', type: 'menu', menuId: 'pick', actions: [{ type: 'reply', content: '{menu.value}' }] },
    ], [{ name: 'events', fields: [{ name: 'name', type: 'text' }, { name: 'seats', type: 'number' }, { name: 'taken', type: 'number' }] }]));
    const t = host();
    await t.records.add('events', '1', { name: 'Early', seats: 4, taken: 0 });
    await run(p, 'cmd', t.h);
    const m = t.replies[0];
    expect(m.content).toBe('Last added: Kept');
    expect(m.rows![0].buttons!.map(b => [b.label, b.style])).toEqual([['Early (4)', 'success'], ['Kept (1)', 'success']]);
    expect(m.rows![1].menu!.choices.map(c => [c.label, c.value])).toEqual([['None', 'none'], ['Early', '1']]);
    expect(t.replies[1].content).toBe('Still: Kept');
  });

  it('checks typed answers and words the problems', () => {
    const f = (check: string, extra: Partial<FormFieldDef> = {}) => ({ id: 'x', label: 'X', style: 'short', check, ...extra }) as FormFieldDef;
    expect(textProblem(f('whole'), '2.5')).toBe('needs a whole number, not "2.5"');
    expect(textProblem(f('number', { min: 1 }), '0')).toBe('needs a number of at least 1');
    expect(textProblem(f('number'), 'abc')).toBe('needs a number, not "abc"');
    expect(textProblem(f('duration'), '2h')).toBeNull();
    expect(textProblem(f('duration'), 'soon')).toMatch(/length of time/);
    expect(textProblem(f('link'), 'https://example.com/a')).toBeNull();
    expect(textProblem(f('link'), 'example')).toMatch(/https:\/\//);
    expect(textProblem(f('whole'), '')).toBeNull();
    expect(checkAnswers([{ id: 't', label: 'Agree', style: 'short', kind: 'tick', required: false }], { t: false })).toEqual([]);
    expect(problemText([{ text: 'Full.' }])).toBe('Full.');
  });

  it('gives each kind of answer its values', () => {
    const fields: FormFieldDef[] = [
      { id: 'games', label: 'Games', style: 'short', kind: 'checkboxes', choices: [{ label: 'Chess', value: 'chess' }, { label: 'Go', value: 'go' }] },
      { id: 'who', label: 'Who', style: 'short', kind: 'user' },
      { id: 'ok', label: 'Ok', style: 'short', kind: 'tick' },
      { id: 'note', label: 'Note', style: 'short' },
    ];
    const data = formData(fields, { games: ['chess', 'go'], who: ['222'], ok: true, note: 'hi' }, id => fields.find(f => f.id === id)!.choices ?? [], { 222: 'Lee' });
    expect(data).toEqual({
      'form.games': 'chess, go', 'form.games.label': 'Chess, Go', 'form.games.count': '2',
      'form.who': '<@222>', 'form.who.id': '222', 'form.who.name': 'Lee', 'form.who.count': '1',
      'form.ok': 'yes', 'form.note': 'hi',
    });
  });

  it('reads what Discord sends back for each kind of field', () => {
    const fields: FormFieldDef[] = [
      { id: 'pick', label: 'P', style: 'short', kind: 'radio', choices: [] },
      { id: 'many', label: 'M', style: 'short', kind: 'checkboxes', choices: [] },
      { id: 'ok', label: 'O', style: 'short', kind: 'tick' },
      { id: 'who', label: 'W', style: 'short', kind: 'user' },
      { id: 'old', label: 'T', style: 'short' },
    ];
    const sent = {
      fields: new Map<string, any>([
        ['pick', { value: 'b' }], ['many', { values: ['x', 'y'] }], ['ok', { value: true }],
        ['who', { values: ['333'], members: new Map([['333', { displayName: 'Sam' }]]) }],
      ]),
      getTextInputValue: (id: string) => (id === 'old' ? 'typed' : ''),
    };
    expect(readAnswers(fields, sent)).toEqual({ answers: { pick: ['b'], many: ['x', 'y'], ok: true, who: ['333'], old: 'typed' }, names: { 333: 'Sam' } });
  });

  it('refuses fields that cannot work, and warns about a check on a pick', () => {
    const errors = (fields: unknown[], actions?: unknown[], collections?: unknown[]) => validatePlugin(base([formTrigger(fields, actions)], collections)).errors.map(e => e.message);
    expect(errors([{ id: 'a', label: 'A', kind: 'radio', choices: [{ label: 'One', value: '1' }] }])).toContain('Round buttons need at least 2 choices');
    expect(errors([{ id: 'a', label: 'A', kind: 'slider' }])).toContain('"slider" is not a kind of form field');
    expect(errors([{ id: 'a', label: 'A', kind: 'radio', choices: [], fromList: { collection: 'nope', label: '{record.name}' } }])).toContain('List "nope" is not declared; add it under Saved lists');
    expect(errors([{ id: 'a', label: 'A', kind: 'radio', choices: [], fromList: { collection: 'events', label: '{record.title}' } }], undefined, [{ name: 'events', fields: [{ name: 'name', type: 'text' }] }]))
      .toContain('List "events" has no field "title"');
    expect(errors([{ id: 'a', label: 'A', check: 'whole', min: 5, max: 1 }])).toContain('The smallest answer is more than the largest');
    const picked = validatePlugin(base([formTrigger([{ id: 'a', label: 'A', kind: 'user', check: 'whole' }])]));
    expect(picked.warnings.map(w => w.message)).toContain('Checks are for typed answers, so this one was left off');
    const sendBack = validatePlugin(base([{ id: 'c', type: 'slashCommand', name: 'c', description: 'd', options: [], actions: [{ type: 'returnForm', problem: 'x' }] }]));
    expect(sendBack.errors.map(e => e.message)).toContain('Send the form back only works after a form is sent');
  });

  it('keeps drafts per server for a day, then drops them', () => {
    setDraft('events', 'g1', 'signup', '111', { guests: '9' }, 1000);
    expect(readDraft('events', 'g1', 'signup', '111', 2000)).toEqual({ guests: '9' });
    expect(readDraft('events', 'g2', 'signup', '111', 2000)).toBeUndefined();
    expect(readDraft('events', 'g1', 'signup', '111', 1000 + LIMITS.draftHours * 3600_000)).toBeUndefined();
    clearDraft('events', 'g1', 'signup', '111');
    expect(readDraft('events', 'g1', 'signup', '111', 2000)).toBeUndefined();
  });
});
