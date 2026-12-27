import { afterEach, beforeEach, expect, it, vi } from 'vitest';

// NB161, P3: the Update panel in Discord names the modules that wait for one compile once their files are stored, and
// shows the answer of every update that did not just load.

const api = vi.hoisted(() => ({
  all: vi.fn(),
  one: vi.fn(),
  check: vi.fn(),
  system: vi.fn(async () => ({ success: true })),
  stamp: vi.fn(async () => true),
  reload: vi.fn(),
  reloads: vi.fn(),
  views: [] as any[],
  failDraw: false,
}));

vi.mock('../../src/bot/internalSetup/utils/moduleReloader', () => ({ reloadModule: api.reload, reloadModules: api.reloads }));

vi.mock('../../src/bot/internalSetup/utils/botManagerAPI', async orig => ({
  ...(await orig<object>()),
  checkForAllBotUpdates: api.check,
  refreshLastUpdate: async () => undefined,
  requestSystemUpdate: api.system,
  triggerAllModuleUpdates: api.all,
  triggerModuleUpdate: api.one,
}));
vi.mock('../../src/bot/internalSetup/utils/panel/persistentPanelStorage', async orig => ({
  ...(await orig<object>()),
  updatePersistentPanelState: api.stamp,
  getAllPersistentPanels: async () => [],
}));
vi.mock('../../src/bot/internalSetup/utils/panel/persistentPanelResponse', async orig => ({
  ...(await orig<object>()),
  updatePanelDynamic: async (_context: unknown, _id: string, view: unknown) => {
    if (api.failDraw) throw new Error('Unknown Message');
    api.views.push(JSON.parse(JSON.stringify(view)));
    return true;
  },
}));

import updateManagerPanel from '../../src/bot/internalSetup/panels/updateManager';

const check = () => ({
  success: true, lastChecked: '2026-12-27T00:00:00.000Z', baseCode: { checked: true, hasUpdates: false },
  modules: { checked: true, hasUpdates: false, totalInstalled: 7, updatesAvailable: 0, updates: [], errors: [] },
  summary: { totalUpdatesAvailable: 0, hasAnyUpdates: false },
});
let errors: string[];
let n = 0;
const press = async (button: string, client: unknown = null) => {
  n += 1;
  return JSON.parse(JSON.stringify(await updateManagerPanel.handleButton!({
    client, interaction: { message: { id: `m${n}` } }, panelId: 'update_manager', userId: 'u1', guildId: 'g1', accessMethod: 'direct_command', navigationStack: [],
  } as never, button)));
};

function textsOf(view: any): string[] {
  const out: string[] = [];
  const walk = (node: any): void => {
    if (typeof node?.content === 'string') out.push(node.content);
    if (node && typeof node === 'object') Object.values(node).forEach(walk);
  };
  walk(view);
  return out;
}
const lengthOf = (view: any) => textsOf(view).join('').length;
const stampedAs = (state: string) => vi.waitFor(() => expect(api.stamp.mock.calls.map((c: any[]) => c[1])).toContain(state));

const NAMES = ['a', 'b', 'c', 'd', 'e', 'f', 'g'];
const WAITING = 'Updating 7 modules: a, b, c, d, e, f, g. Their new files are stored. They wait for one compile together, then each is loaded in turn. No restart required.';
const FAILED = 'b 2.0.0 was updated, but it failed to load on this machine (boom), so this machine keeps the previous version.';
const update = (name: string, text: string | null) => ({ moduleName: name, oldVersion: '1.0.0', newVersion: '2.0.0', applied: { outcome: text ? 'failed' : 'applied', text } });
const bulk = (names: string[], texts: Record<string, string>) => async (onStored?: (modules: string[]) => void) => {
  if (names.length > 1) onStored?.(names);
  return { success: true, totalAttempted: names.length, totalUpdated: names.length, updated: names.map(name => update(name, texts[name] ?? null)), failed: [], skipped: [], checkErrors: [] };
};

beforeEach(() => {
  errors = [];
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation((...args) => { errors.push(args.join(' ')); });
  api.views = [];
  api.failDraw = false;
  api.check.mockReset().mockImplementation(async () => check());
  api.stamp.mockClear();
});
afterEach(() => { vi.restoreAllMocks(); });

it('Update Modules: the names once the files are stored, and at the end the answer of the one that failed', async () => {
  api.all.mockImplementation(bulk(NAMES, { b: FAILED }));
  expect(textsOf(await press('update_modules')).join('\n')).toContain('Updating modules via hot-reload...\nNo restart required.');
  await stampedAs('modules_updated');
  expect(api.views).toHaveLength(2);
  expect(textsOf(api.views[0]).join('\n')).toContain(WAITING);
  expect(textsOf(api.views[1])).toContain(FAILED);
  expect(textsOf(api.views[1]).join('\n')).not.toContain('They wait for one compile');
});

it('Update Everything: the same names, and the answer follows the count', async () => {
  api.all.mockImplementation(bulk(NAMES, { b: FAILED }));
  await press('update_everything');
  await stampedAs('update_triggered');
  expect(textsOf(api.views[0]).join('\n')).toContain(WAITING.replace(' No restart required.', ''));
  expect(textsOf(api.views[0]).join('\n')).not.toContain('No restart required');
  await vi.waitFor(() => expect(api.views.length).toBeGreaterThan(1));
  expect(textsOf(api.views.at(-1))).toContain(`7 module(s) updated.\n${FAILED}`);
});

it("one update: today's text only, and nothing at the end when it loaded", async () => {
  api.all.mockImplementation(bulk(['a'], {}));
  await press('update_modules');
  await stampedAs('modules_updated');
  expect(api.views).toHaveLength(1);
  expect(textsOf(api.views[0]).join('\n')).not.toMatch(/a 2\.0\.0|wait for one compile/);
});

it("a single module's update that ends badly shows its answer, and the next press clears it", async () => {
  api.one.mockResolvedValue({ success: true, ...update('b', FAILED) });
  await press('update_module_b');
  await stampedAs('module_updated');
  expect(textsOf(api.views[0])).toContain(FAILED);
  api.stamp.mockClear();
  api.one.mockResolvedValue({ success: true, ...update('b', null) });
  expect(textsOf(await press('update_module_b'))).not.toContain(FAILED);
  await stampedAs('module_updated');
  expect(textsOf(api.views[1])).not.toContain(FAILED);
});

const FAILURES = [
  { moduleName: 'c', error: 'Repository r1 not found' },
  { moduleName: 'd', error: 'd was not updated: the disk is full' },
  { moduleName: 'e', error: "Can't confirm whether e was updated.", unconfirmed: true },
];
const SAID = ['Failed to update c: Repository r1 not found', 'd was not updated: the disk is full', "Can't confirm whether e was updated."];

it.each([['update_modules', 'modules_updated', ''], ['update_everything', 'update_triggered', '1 module(s) updated.\n']])('%s: the updates that could not be stored are shown after the answers', async (button, state, count) => {
  api.all.mockImplementation(async () => ({ ...(await bulk(['b'], { b: FAILED })()), failed: FAILURES }));
  await press(button);
  await stampedAs(state);
  await vi.waitFor(() => expect(textsOf(api.views.at(-1))).toContain(`${count}${[FAILED, ...SAID].join('\n')}`));
});

it('the whole press failed: the panel says so without a module name', async () => {
  api.all.mockResolvedValue({ totalUpdated: 0, updated: [], failed: [{ moduleName: '*', error: 'installed.json could not be read' }], skipped: [], checkErrors: [] });
  await press('update_everything');
  await vi.waitFor(() => expect(textsOf(api.views.at(-1))).toContain('Failed to update the modules: installed.json could not be read'));
});

it.each(FAILURES.map((failure, i) => [SAID[i], failure] as const))('one module that could not be stored: %s', async (said, { moduleName, ...failure }) => {
  api.one.mockResolvedValue({ success: false, ...failure });
  await press(`update_module_${moduleName}`);
  await stampedAs('module_updated');
  expect(textsOf(api.views[0])).toContain(said);
});

it('a bot that keeps its data in files: a reload that failed is shown, for one module and for all', async () => {
  const boom = 'a was not updated: its new files did not load (boom). The version from before is back and runs.';
  api.one.mockResolvedValue({ success: true, moduleName: 'a', newVersion: '2.0.0' });
  api.reload.mockResolvedValueOnce({ success: false, moduleName: 'a', error: boom });
  await press('update_module_a', {});
  await stampedAs('module_updated');
  expect(textsOf(api.views[0])).toContain(boom);

  api.all.mockResolvedValue({ totalUpdated: 2, updated: ['a', 'b'].map(moduleName => ({ moduleName, oldVersion: '1.0.0', newVersion: '2.0.0' })), failed: [], skipped: [], checkErrors: [] });
  api.reloads.mockResolvedValueOnce({ success: false, reloaded: [], failed: [{ moduleName: 'a', error: boom }, { moduleName: 'b', error: 'Module manifest not found' }] });
  await press('update_modules', {});
  await stampedAs('modules_updated');
  expect(textsOf(api.views[1])).toContain(`${boom}\nHot-reload failed for b: Module manifest not found`);
});

it('Update Everything: the log has every answer whole, as after Update Modules', async () => {
  api.all.mockImplementation(async () => ({ ...(await bulk(['b'], { b: FAILED })()), failed: FAILURES }));
  await press('update_everything');
  await stampedAs('update_triggered');
  expect(vi.mocked(console.warn).mock.calls.map(c => c[0])).toEqual([`[UpdateManagerPanel] ${FAILED}`]);
  expect(errors).toEqual(SAID.map(text => `[UpdateManagerPanel] ${text}`));
});

const stored = (...names: string[]) => ({ totalUpdated: names.length, updated: names.map(moduleName => ({ moduleName, oldVersion: '1.0.0', newVersion: '2.0.0', listUnconfirmed: undefined as string | undefined })), failed: [], skipped: [], checkErrors: [] });

it("a bot that keeps its data in files: a list that can't be confirmed is shown, for one module and for all", async () => {
  const text = "Module a is updated, but the list of installed modules can't be confirmed as saved.";
  api.one.mockResolvedValue({ success: true, moduleName: 'a', newVersion: '2.0.0', listUnconfirmed: text });
  await press('update_module_a');
  await stampedAs('module_updated');
  expect(textsOf(api.views[0])).toContain(text);

  const result = stored('a', 'b');
  result.updated[0].listUnconfirmed = text;
  api.all.mockResolvedValue(result);
  await press('update_modules');
  await stampedAs('modules_updated');
  expect(textsOf(api.views[1])).toContain(text);
});

it("a reload that throws: the panel and the log can't confirm the load, for one module and for all", async () => {
  api.one.mockResolvedValue({ success: true, moduleName: 'a', newVersion: '2.0.0' });
  api.reload.mockRejectedValueOnce(new Error('boom'));
  await press('update_module_a', {});
  await stampedAs('module_updated');
  const one = "Can't confirm whether the new files of a were loaded: boom";
  expect(textsOf(api.views[0])).toContain(one);

  api.all.mockResolvedValue(stored('a', 'b'));
  api.reloads.mockRejectedValueOnce(new Error('boom'));
  await press('update_modules', {});
  await stampedAs('modules_updated');
  const both = "Can't confirm whether the new files of a, b were loaded: boom";
  expect(textsOf(api.views[1])).toContain(both);
  expect(errors).toEqual([one, both].map(text => `[UpdateManagerPanel] ${text}`));
});

it('Update Everything: the list is the one read after the modules, and none when it could not be read', async () => {
  const listOf = (count: number) => ({ ...check(), modules: { ...check().modules, hasUpdates: count > 0, updatesAvailable: count, updates: [] }, summary: { totalUpdatesAvailable: count, hasAnyUpdates: count > 0 } });
  api.all.mockImplementation(bulk([], {}));
  api.check.mockResolvedValueOnce(listOf(7));
  await press('check_updates');
  await vi.waitFor(() => expect(textsOf(api.views.at(-1)).join('\n')).toContain('Updates available: 7'));

  api.all.mockImplementation(async () => { api.check.mockResolvedValueOnce(listOf(2)); return bulk(['a'], {})(); });
  await press('update_everything');
  await stampedAs('update_triggered');
  await vi.waitFor(() => expect(textsOf(api.views.at(-1)).join('\n')).toContain('Updates available: 2'));

  api.stamp.mockClear();
  api.all.mockImplementation(async () => { api.check.mockResolvedValueOnce(null); return bulk(['a'], {})(); });
  await press('update_everything');
  await stampedAs('update_triggered');
  await vi.waitFor(() => expect(textsOf(api.views.at(-1)).join('\n')).toContain('Not checked yet'));
});

it.each([
  ['refused, files', { success: false, error: 'busy' }, true],
  ['refused, Postgres', { success: false, error: 'busy' }, false],
  ['started, files', { success: true }, true],
])('Update Everything, the system update %s: stored files that wait for a restart are named when none comes', async (_what, system, files) => {
  const waits = 'The new files of a, b are stored; the bot loads them at its next restart.';
  if (files) api.all.mockResolvedValue(stored('a', 'b'));
  else api.all.mockImplementation(bulk(['a', 'b'], {}));
  api.system.mockResolvedValueOnce(system as never);
  await press('update_everything');
  await stampedAs(system.success ? 'update_triggered' : 'update_error');
  await vi.waitFor(() => expect(textsOf(api.views.at(-1)).join('\n')).toContain('2 module(s) updated.'), { timeout: 8_000 });
  expect(textsOf(api.views.at(-1)).join('\n').includes(waits)).toBe(files && !system.success);
});

it('long names and long answers: every view stays under 4000 characters, and the answers are cut at 1000', async () => {
  const names = Array.from({ length: 90 }, (_, i) => `module-with-a-long-name-${i}`);
  api.all.mockImplementation(bulk(names, Object.fromEntries(names.map(name => [name, `${name} ${'x'.repeat(60)}`]))));
  await press('update_modules');
  await stampedAs('modules_updated');
  expect(api.views.map(lengthOf).every(length => length <= 4000)).toBe(true);
  expect(textsOf(api.views[0]).join('\n')).toMatch(/\.\.\.\. Their new files are stored\. They wait for one compile together/);
  const notice = textsOf(api.views[1]).find(text => text.startsWith('module-with-a-long-name-0 '))!;
  expect(notice).toHaveLength(1000);
});

it('the names cannot be drawn: the log says so and the press goes on', async () => {
  api.all.mockImplementation(async (onStored: (modules: string[]) => void) => {
    api.failDraw = true;
    const result = await bulk(NAMES, {})(onStored);
    await vi.waitFor(() => expect(errors.join('\n')).toContain('[UpdateManagerPanel] The names of the stored modules could not be shown:'));
    api.failDraw = false;
    return result;
  });
  await press('update_modules');
  await stampedAs('modules_updated');
  expect(api.views).toHaveLength(1);
});
