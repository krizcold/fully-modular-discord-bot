import path from 'path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { heldApi, mount, settle } from '../helpers/jsxRig';

// NB110 in the App Store tab (AppStorePanel.jsx): a module card's Update shows the answer of an update that waits for
// the bot's restart, and an open tab stops saying that a version waits once the restarted bot has loaded it.

const FILE = path.join(__dirname, '../../src/webui/public/components/AppStorePanel.jsx');
const NEEDS = 'Needs the GuildVoiceStates gateway intent this session did not request; restart the bot to load it.';
const LINE = `m 2.0.0 is not loaded on ALPHA yet: ${NEEDS}`;
const MODULE = { name: 'm', version: '2.0.0', repoId: 'r1' };

afterEach(() => { vi.useRealTimers(); });

function globals() {
  const held = heldApi();
  const toasts: unknown[][] = [];
  const handlers = new Map<string, (data?: unknown) => void>();
  return {
    held, toasts, handlers,
    names: {
      api: held.api,
      showToast: (...args: unknown[]) => { toasts.push(args); },
      wsClient: { on: (event: string, fn: (data?: unknown) => void) => { handlers.set(event, fn); return () => handlers.delete(event); } },
      window: { location: { hash: '' }, addEventListener: () => undefined, removeEventListener: () => undefined },
    },
  };
}

type Globals = ReturnType<typeof globals>;

async function answer(g: Globals, url: string, value: unknown): Promise<void> {
  const call = g.held.calls.find(c => c.url === url && !c.done);
  if (!call) throw new Error(`no open call of ${url}`);
  call.answer(value);
  await settle();
}

/** Answers the switch the page asked for, whose body is exactly `body`. */
async function switched(g: Globals, body: object): Promise<void> {
  const call = g.held.calls.find(c => c.method === 'PUT' && c.url === '/appstore/components' && !c.done)!;
  expect(call.body).toEqual(body);
  call.answer({ success: true });
  await settle();
}

const asked = (g: Globals, url: string) => g.held.calls.filter(c => c.url === url).length;

it.each([
  [{ installedVersion: '1.0.0', availableVersion: '1.0.0', installedCommit: 'b111216', availableCommit: '5c81bf7', change: '1.0.0 (b111216 to 5c81bf7)' }, '1.0.0 (b111216 to 5c81bf7)'],
  [{ installedVersion: '1.0.0', availableVersion: '2.0.0', installedCommit: 'b111216', availableCommit: '5c81bf7' }, '1.0.0 → 2.0.0 (b111216 → 5c81bf7)'],
])('NB151: the card of a module with an update names what changes: %j', async (update, line) => {
  const g = globals();
  const view = mount(FILE, 'ModulesView', {
    modules: [MODULE], installed: { m: { name: 'm', version: '1.0.0', loaded: true } }, installJobs: {}, ownJobIds: new Set(), onJobQueued: () => undefined,
    categories: ['all'], categoryFilter: 'all', onCategoryChange: () => undefined, onSelectModule: () => undefined, onModuleChanged: () => undefined, repositories: [{ id: 'r1' }], tiers: {},
  }, g.names);
  view.button(/^Check Updates$/).props.onClick();
  await answer(g, '/update/check-all', { success: true, modules: { updates: [{ moduleName: 'm', hasUpdate: true, ...update }] } });
  expect(view.all(el => el.type === 'p').map(view.text)).toContain(line);
});

describe("the Update button of a module's card", () => {
  async function updated(result: unknown) {
    const g = globals();
    const onModuleChanged = vi.fn();
    const view = mount(FILE, 'ModulesView', {
      modules: [MODULE], installed: { m: { name: 'm', version: '1.0.0', loaded: true } }, installJobs: {}, ownJobIds: new Set(), onJobQueued: () => undefined,
      categories: ['all'], categoryFilter: 'all', onCategoryChange: () => undefined, onSelectModule: () => undefined, onModuleChanged, repositories: [{ id: 'r1' }], tiers: {},
    }, g.names);
    view.button(/^Check Updates$/).props.onClick();
    await answer(g, '/update/check-all', { success: true, modules: { updates: [{ moduleName: 'm', hasUpdate: true, installedVersion: '1.0.0', availableVersion: '2.0.0' }] } });
    view.button(/^Update$/).props.onClick({ stopPropagation: () => undefined });
    await answer(g, '/update/module-and-reload/m', result);
    return { g, onModuleChanged, button: view.button(/^Update$/) };
  }

  it('an update that waits: its text in a sticky warning, no update offered any more, the list read again', async () => {
    const text = `m 2.0.0 was updated. It is not loaded on this machine yet: ${NEEDS}`;
    const r = await updated({ success: false, download: { success: true }, reload: null, message: text });
    expect(r.g.toasts).toEqual([[text, 'warning', { sticky: true }]]);
    expect(r.button).toBeUndefined();
    expect(r.onModuleChanged).toHaveBeenCalledTimes(1);
  });

  it('an update that was not stored: its error, and the update stays offered', async () => {
    const r = await updated({ success: false, download: { success: false }, reload: null, error: 'the database did not answer' });
    expect(r.g.toasts).toEqual([['the database did not answer', 'warning', { sticky: true }]]);
    expect(r.button).toBeDefined();
    expect(r.onModuleChanged).not.toHaveBeenCalled();
  });

  it('NB133: an applied update of which a part did not load: its message in a sticky warning', async () => {
    const r = await updated({ success: true, download: { success: true }, reload: null, message: 'Updated and reloaded m. NOTE', note: 'NOTE' });
    expect(r.g.toasts).toEqual([['Updated and reloaded m. NOTE', 'warning', { sticky: true }]]);
    expect(r.button).toBeUndefined();
  });

  it('an applied update shows no toast, as before (guard)', async () => {
    const r = await updated({ success: true, download: { success: true }, reload: null, message: 'Updated and reloaded m' });
    expect(r.g.toasts).toEqual([]);
    expect(r.button).toBeUndefined();
    expect(r.onModuleChanged).toHaveBeenCalledTimes(1);
  });
});

describe('NB131: a listed module whose files are missing', () => {
  const show = (component: string, props: Record<string, unknown>) => {
    const g = globals();
    return { g, view: mount(FILE, component, { module: MODULE, jobs: [], ownJobIds: new Set(), onJobQueued: () => undefined, tiers: {}, ...props }, g.names) };
  };
  const entry = (filesMissing: boolean) => ({ name: 'm', version: '1.0.0', loaded: false, ...(filesMissing ? { filesMissing: true } : {}) });

  it('its card says so and installs it again, beside the uninstall; with its files in place it offers no install', async () => {
    const { g, view } = show('ModuleCard', { installed: true, installedEntry: entry(true), updateInfo: { hasUpdate: true } });
    expect(view.text(view.tree!)).toContain('FILES MISSING');
    expect(view.text(view.tree!)).not.toContain('NEEDS RESTART');
    expect(view.button(/^Update$/)).toBeUndefined();
    expect(view.button(/^Uninstall$/)).toBeDefined();
    view.button(/^Install$/).props.onClick({ stopPropagation: () => undefined });
    await settle();
    expect(asked(g, '/appstore/modules/m/install')).toBe(1);
    const whole = show('ModuleCard', { installed: true, installedEntry: entry(false) }).view;
    expect(whole.text(whole.tree!)).toContain('NEEDS RESTART');
    expect(whole.button(/^Install$/)).toBeUndefined();
  });

  it('its page offers the install too', () => {
    expect(show('ModuleDetailView', { installed: entry(true) }).view.button(/^Install Module$/)).toBeDefined();
    expect(show('ModuleDetailView', { installed: entry(false) }).view.button(/^Install Module$/)).toBeUndefined();
  });
});

describe('an open tab while a version waits for the restart', () => {
  const waiting = [{ module: 'm', version: '2.0.0', machine: 'ALPHA', error: NEEDS, waiting: true }];
  const bundle = (moduleFailures: unknown[]) => ({ success: true, modules: [MODULE], installed: [{ name: 'm', version: '2.0.0', loaded: false }], moduleFailures, repositories: [{ id: 'r1' }] });
  const tick = async () => { await vi.advanceTimersByTimeAsync(10_000); await settle(); };

  async function open(moduleFailures: unknown[]) {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    const g = globals();
    const page = mount(FILE, 'AppStorePanel', {}, g.names);
    await answer(g, '/appstore/bundle', bundle(moduleFailures));
    return { g, shows: (line: string) => page.text(page.tree!).includes(line), page };
  }

  it("reads the list again after 'bot:startup' until the version loaded, through a read that fails, then stops", async () => {
    const { g, shows } = await open(waiting);
    expect(shows(LINE)).toBe(true);
    g.handlers.get('bot:startup')!();
    await answer(g, '/appstore/bundle', bundle(waiting));
    expect(shows(LINE)).toBe(true);
    await tick();
    await answer(g, '/appstore/installed', { success: true, modules: [], moduleFailuresUnread: 'connect ECONNREFUSED' });
    await tick();
    g.held.calls.find(c => c.url === '/appstore/installed' && !c.done)!.fail('the bot is starting');
    await settle();
    await tick();
    await answer(g, '/appstore/installed', { success: true, modules: [{ name: 'm', version: '2.0.0', loaded: true }], moduleFailures: [] });
    expect(shows(LINE)).toBe(false);
    expect(shows('INSTALLED')).toBe(true);
    const reads = asked(g, '/appstore/installed');
    await tick();
    expect(asked(g, '/appstore/installed')).toBe(reads);
  });

  it('a version that failed to load starts no such reads (guard)', async () => {
    const { g } = await open([{ module: 'm', version: '2.0.0', machine: 'ALPHA', error: 'boom' }]);
    await tick();
    expect(asked(g, '/appstore/installed')).toBe(0);
  });
});

describe("NB133: a switch in the Components list", () => {
  const COMPONENTS = { success: true, modules: [{ name: 'mod', displayName: 'Mod', category: 'fun', commands: [{ name: 'ask', enabled: true }], events: [{ name: 'messageCreate', enabled: true, handlerCount: 1 }], panels: [{ id: 'main', name: 'Main', enabled: true }] }] };

  it.each([['command', 0, 'ask'], ['event', 1, 'messageCreate'], ['panel', 2, 'main']])("shows the bot's own text for a %s: why it failed, its message, or nothing more", async (type, at, name) => {
    const g = globals();
    const said: string[] = [];
    const view = mount(FILE, 'CommandsView', { showSuccess: (text: string) => said.push(`ok ${text}`), setError: (text: string) => said.push(`error ${text}`) }, g.names);
    await answer(g, '/appstore/components', COMPONENTS);
    view.all(el => el.type === 'div' && typeof el.props.onClick === 'function')[0].props.onClick();
    await settle();
    const press = async (outcome: unknown) => {
      said.length = 0;
      view.all(el => el.type === 'input')[at as number].props.onChange();
      await switched(g, { module: 'mod', type, name, enabled: false });
      // NB141: told before the list is read again, which waits for the bot.
      expect(said).toEqual([`ok ${name} disabled`]);
      await answer(g, '/appstore/components', COMPONENTS);
      expect(said).toEqual([`ok ${name} disabled`]);
      await answer(g, `/appstore/components/switch?module=mod&type=${type}&name=${name}`, outcome);
    };
    await press({ success: false, error: 'Module mod not loaded' });
    expect(said).toEqual([`ok ${name} disabled`, 'error Module mod not loaded']);
    await press({ success: true, message: 'left for the next registration' });
    expect(said).toEqual([`ok ${name} disabled`, 'ok left for the next registration']);
    await press({ success: true });
    expect(said).toEqual([`ok ${name} disabled`]);
  });
});

describe('NB141: the Components list and a bot that gives no list', () => {
  const part = (name: string) => ({ name, displayName: name === '_internal' ? 'Internal' : 'Mod', category: 'fun', commands: [{ name: `${name}-cmd`, enabled: true }], events: [], panels: [] });
  const UNREAD = "The commands, events and panels of the bot's modules can't be shown. The bot is not running.";
  const INTERNAL_ONLY = { success: true, modules: [part('_internal')], modulesUnread: UNREAD };
  const WHOLE = { success: true, modules: [part('_internal'), part('mod')], notLoaded: [] };

  async function open(first: unknown) {
    const g = globals();
    const told: string[] = [];
    const view = mount(FILE, 'CommandsView', { showSuccess: () => undefined, setError: () => undefined }, {
      ...g.names,
      answerLost: () => true,
      showChangeFailure: (_err: unknown, done: string, look: string) => told.push(`${done}. ${look}`),
      ReadFailed: ({ text, onRetry }: any) => ({ type: 'button', props: { onClick: onRetry }, children: [text] }),
    });
    await answer(g, '/appstore/components', first);
    return { g, told, view, text: () => view.text(view.tree!) };
  }

  it('says why, shows the internal parts, and Try again brings the modules', async () => {
    const { g, view, text } = await open(INTERNAL_ONLY);
    expect(view.all(el => el.props.text === UNREAD || view.text(el) === UNREAD).length).toBeGreaterThan(0);
    expect(text()).toContain('/_internal-cmd');
    const notice = view.all(el => typeof el.props.onRetry === 'function' || (el.type === 'button' && typeof el.props.onClick === 'function'))[0];
    void (notice.props.onRetry ?? notice.props.onClick)();
    await answer(g, '/appstore/components', WHOLE);
    expect(text()).toContain('Mod');
    expect(text()).not.toContain("can't be shown");
  });

  it('names the installed modules the bot has not loaded', async () => {
    const { text } = await open({ ...WHOLE, notLoaded: [{ name: 'a', displayName: 'Alpha' }, { name: 'b', displayName: 'Bravo', filesMissing: true }] });
    expect(text()).toMatch(/Alpha\s*Installed, but the bot has not loaded it: nothing to switch/);
    expect(text()).toMatch(/Bravo\s*Installed, but its files are missing: nothing to switch/);
  });

  it.each([
    ['without the module', INTERNAL_ONLY, 'mod-cmd was disabled. This list was read again after that, but without the parts of mod, so it does not show what is stored.'],
    ['with it', WHOLE, 'mod-cmd was disabled. This list was read again after that: its switch shows what is stored.'],
  ])('a switch whose answer was lost, and a list read again %s', async (_when, again, line) => {
    const { g, told, view } = await open(WHOLE);
    view.all(el => el.type === 'div' && typeof el.props.onClick === 'function')[1].props.onClick();
    await settle();
    view.all(el => el.type === 'input')[1].props.onChange();
    g.held.calls.find(c => c.method === 'PUT' && c.url === '/appstore/components' && !c.done)!.fail('Failed to fetch');
    await settle();
    await answer(g, '/appstore/components', again);
    expect(told).toEqual([line]);
  });

  it.each([
    ['Report?', 'Report%3F'],
    ['Report #1', 'Report%20%231'],
    ['In/Out', 'In%2FOut'],
    ['100% sure', '100%25%20sure'],
    ['Back\\slash & more', 'Back%5Cslash%20%26%20more'],
    ['Report: spam', 'Report%3A%20spam'],
  ])('the switch of a command named %s asks for that name whole, and so does the read of its outcome', async (name, sent) => {
    const list = { success: true, modules: [{ ...part('my mod'), commands: [{ name, enabled: true }] }], notLoaded: [] };
    const { g, view } = await open(list);
    view.all(el => el.type === 'div' && typeof el.props.onClick === 'function')[0].props.onClick();
    await settle();
    view.all(el => el.type === 'input')[0].props.onChange();
    await switched(g, { module: 'my mod', type: 'command', name, enabled: false });
    await answer(g, '/appstore/components', list);
    expect(asked(g, `/appstore/components/switch?module=my%20mod&type=command&name=${sent}`)).toBe(1);
  });
});

describe('NB133: the Dev Modules tab', () => {
  const DEV = path.join(__dirname, '../../src/webui/public/components/DevModulesPanel.jsx');

  it('a reload with a note: a warning that carries it', async () => {
    const g = globals();
    const view = mount(DEV, 'DevModulesPanel', {}, g.names);
    await answer(g, '/devmodules/list', { success: true, repos: [{ name: 'r', modules: [{ name: 'm', displayName: 'M', version: '1.0.0', loaded: true }] }] });
    if (!view.button(/^Reload$/)) {
      view.all(el => el.type === 'div' && typeof el.props.onClick === 'function')[0].props.onClick();
      await settle();
    }
    view.button(/^Reload$/).props.onClick({ stopPropagation: () => undefined });
    await answer(g, '/devmodules/m/reload', { success: true, moduleName: 'm', duration: 1500, note: 'NOTE.' });
    expect(g.toasts).toEqual([['m reloaded (1.5s). NOTE.', 'warning']]);
    view.button(/^Reload All/i).props.onClick({ stopPropagation: () => undefined });
    await answer(g, '/devmodules/reload-all', { success: true, reloaded: ['m'], failed: [], notes: [{ moduleName: 'm', note: 'NOTE.' }] });
    expect(g.toasts[1][0]).toMatch(/\. NOTE\.$/);
    expect(g.toasts[1][1]).toBe('warning');
  });
});
